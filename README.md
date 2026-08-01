# Roadbook

FigJam のカード 1 枚が Notion データベースの 1 レコードに対応する双方向同期ウィジェット。

- カードを書くと Notion にレコードが作られ、編集は Notion に反映される
- **カード同士をコネクタ（矢印）で繋ぐと、Notion の自己リレーション（Blocked by）になる**
- Notion 側で追加・編集したレコードは、同期時に FigJam 上へカードとして生えてくる
- 期限が迫ったカードは色が変わる

矢印 `A ──▶ B` は「B は A に依存している（B が A に blocked されている）」と解釈します。

---

## 構成

```
FigJam widget  ──▶  Cloudflare Worker  ──▶  Notion API
```

Worker を挟む理由は 2 つあります。

1. **CORS。** Figma のサンドボックスは `Origin: null` で通信するため、Notion API を直接叩くと必ず弾かれます。Notion API はブラウザからの直接呼び出しをサポートしていません。認証情報の持ち方に関係なく避けられない制約です。
2. **トークンの秘匿。** Notion のインテグレーショントークンを widget 側に埋めると、ファイルを開ける人が誰でも読み出せてしまいます。

```
roadbook/
├── worker/          Cloudflare Worker（Notion プロキシ）
│   ├── src/
│   │   ├── index.ts   ルーティング・認証・CORS
│   │   ├── users.ts   ユーザー登録簿（KV ルックアップ）
│   │   └── notion.ts  Notion クライアント／スキーマ検出／型変換
│   └── scripts/
│       └── user.mjs   API キーの発行・一覧・失効
├── widget/          FigJam ウィジェット
│   ├── build.mjs    esbuild + manifest.json の生成
│   ├── manifest.template.json
│   └── src/
│       ├── code.tsx   カードの描画とプロパティメニュー
│       ├── sync.ts    双方向同期エンジン（3 者マージ）
│       ├── canvas.ts  ノード走査・コネクタ・配置
│       ├── api.ts     Worker クライアント
│       └── config.ts  Worker URL と設定の保存先
└── shared/types.ts  Worker と widget で共有する型
```

`shared/types.ts` は `worker/src/types.ts` と `widget/src/types.ts` に手でコピーする運用です。ずれていたら CI が落ちます。

## 認証

widget が持つのは **Roadbook API キー** だけで、Notion のトークンは持ちません。

```
widget ──[Authorization: Bearer rbk_...]──▶ Worker ──[Notion トークン]──▶ Notion API
                                              │
                                        USERS (KV)
                            sha256(API キー) → { notionApiKey, ... }
```

Worker は受け取った API キーを SHA-256 でハッシュして KV を引き、見つかったユーザーの Notion トークンで代理アクセスします。KV に入るのはハッシュなので、KV の中身が漏れても API キー自体は復元できません。

この間接参照によって、

- API キーが漏れても KV から 1 件消すだけで失効できる（Notion 側のトークン再発行は不要で、他のユーザーは無傷）
- ユーザーごとに `allowedDatabaseIds` で触れる database を絞れる
- Worker が誰でも使える公開プロキシにならない

---

## セットアップ

### 1. Notion データベースを用意する

以下のプロパティを持つデータベースを作ります。名前は自動検出されるので、下記のいずれかにしておくと設定不要です。タスク名以外はすべて任意で、見つからないプロパティは単に扱われません。

| 用途 | 型 | 名前の例 |
| --- | --- | --- |
| タスク名 | Title | 任意（型で検出） |
| ステータス | Status または Select | `Status` / `ステータス` / `状態` |
| プロジェクト | Select または Relation | `Project` / `プロジェクト` |
| 依存 | **同じ DB を指す Relation** | `Blocked by` / `依存` |
| 期限 | Date | `Due date` / `期限` / `締切` |

依存プロパティは「自分自身の DB を参照する Relation」にしてください。自己リレーションであることを手がかりに自動検出しています。

### 2. Notion インテグレーションを作る

1. <https://www.notion.so/profile/integrations> で内部インテグレーションを作成
2. トークン（`ntn_` で始まる）を控える
3. **対象のデータベースを開き、`···` → 「接続」からインテグレーションを追加する。** これを忘れると 404 になります

### 3. Worker をデプロイする

```bash
cd worker
npm install
npx wrangler login
npx wrangler kv namespace create USERS   # 表示された id を wrangler.jsonc に書く
npx wrangler deploy
```

デプロイ後に表示される `https://roadbook.<subdomain>.workers.dev` を控えます。

### 4. ユーザーを登録して API キーを発行する

```bash
npm run user:add -- --label shunsuke --notion-key ntn_xxxxx
```

`rbk_` で始まる API キーが一度だけ表示されるので控えます。KV にはハッシュしか保存されないため、**控え損ねたら再発行するしかありません**。

`--db <database id>` を付けると、そのユーザーが触れる database を限定できます（複数指定可、省略すると制限なし）。

```bash
npm run user:list                          # 登録済みユーザーの一覧
npm run user:remove -- --api-key <キー>    # 失効
```

### 5. widget をビルドしてインポートする

Worker URL は `widget/.env` に書きます。

```bash
cd widget
cp .env.example .env      # WORKER_URL を手順 3 の URL に書き換える
npm install
npm run build
```

ビルド時に `manifest.template.json` から `manifest.json` を生成し、同じ URL を `dist/code.js` にも埋め込みます。URL を書く場所は `.env` 1 箇所だけで、`.env` と生成された `manifest.json` は gitignore されています。

Figma デスクトップアプリで FigJam ボードを開き、メニュー → Plugins → Development → **Import plugin from manifest…** から `widget/manifest.json` を選択します。リソースメニューの Widgets → Development にカードが出ます。

### 6. 設定を入れる

カードを配置し、右クリック（プロパティメニュー）→ **設定** から入力します。

- Notion database ID（DB の URL の `?` より手前、32 桁の 16 進文字列）
- Roadbook API キー = 手順 4 で発行したもの

database ID は FigJam ページに保存され共同編集者にも共有されますが、**API キーは各自の端末にのみ保存されます**（`figma.clientStorage`）。ファイルを共有しても API キーは漏れませんが、共同編集者はそれぞれ自分のキーを入力する必要があります（`npm run user:add` で人数分発行してください）。

---

## 使い方

カードを右クリックするとプロパティメニューが開きます。

| 項目 | 動作 |
| --- | --- |
| ステータス | ドロップダウン。選択肢は Notion のスキーマから取得 |
| プロジェクト | ドロップダウン |
| カードを追加 | 空のカードをカーソル位置に配置 |
| 既存のタスクを読み込む | Notion のレコードを検索して新しいカードとして配置 |
| Notion で開く | 対応するページをブラウザで開く |
| 設定 | 接続設定 |

依存関係は FigJam のコネクタツール（`C` キー）でカード同士を繋ぐだけです。同期すると Notion のリレーションになります。

チップの背景色は Notion 側の選択肢の色をそのまま使います。プロジェクトが Relation の場合は Notion に色の概念が無いためグレーになります。

### 完了の判定

カード上のチェックボックスは、ステータスを完了系の選択肢とそれ以外でトグルします。完了系かどうかは名前で判定し（`Done` / `Complete` / `完了` / `済` / `クローズ` などにマッチ）、`未完了` や `Not done` のような打ち消し表現は完了とみなしません。完了系の選択肢が無ければ最後の選択肢を使います。

### 期限

Notion 側に date プロパティがある場合、カードに期限の入力欄が出ます。`2026-08-15` のほか `8/15`（今年）でも入力でき、内部では `YYYY-MM-DD` に正規化されます。空にすると期限を消します。

| 期限 | カードの色 |
| --- | --- |
| 明日 | 黄 |
| 当日・超過 | 赤 |
| それ以外 | 白 |

完了系のカードには色を付けません。消化済みのタスクでボードが赤くなり続けるのを避けるためです。

### 既存タスクの読み込み

**既存のタスクを読み込む** から、Notion のレコードを検索して新しいカードとして配置できます。選んでも一覧は閉じないので続けて何枚でも置けます。すでにボード上にあるレコードは、同じページを 2 枚のカードが指さないよう選択できません。

---

## 同期の挙動

同期は、**編集したカードの選択を外したときに自動で走ります。** タスク名・期限・ステータス・プロジェクト・チェックボックスのどれを触っても、そのカードから選択が外れた時点でまとめて 1 回だけ同期します。編集していないカードを選んで外しても何も起きません。

**定期的なポーリングはしません。** ウィジェットは「ユーザー操作に反応したときだけ、操作した本人のクライアントで」動く仕様で、タイマーを持てないためです。裏を返すと、共同編集者の人数だけ同期が多重に走ることもありません。Notion 側の変更を取り込むには、どこかのカードを編集して選択を外してください。

選択解除はカードへの操作ではないため、そのままでは widget が動きません。未同期の変更を抱えている間だけ `waitForTask` で widget を生かし、`selectionchange` を待って同期しています（`widget/src/code.tsx` の `useEffect`）。

処理は 2 往復です。

1. Notion の現在の状態を取得する
2. 前回同期時のスナップショットを基準に 3 者マージし、解決した差分を push する
3. push 後の最新状態をカードに書き戻し、Notion にしかないレコードを `cloneWidget` で配置、リレーションに対応するコネクタを `createConnector` で描画する

### 競合解決

フィールド単位で「前回同期時の値」を基準に判定します。

- 片側だけが変わっていれば、変わった方を採用
- 両方が変わっていれば、`localEditedAt`（Figma 側の操作時刻）と Notion の `last_edited_time` を比較して新しい方を採用

Notion の `last_edited_time` は分単位に丸められることがあるため、**同一分内の編集は Figma 側が優先されます**（目の前で操作した結果が消える方が驚きが大きいため）。挙動を変えたい場合は `widget/src/sync.ts` の `resolve()` を調整してください。

### プロパティ値の照合

ステータスとプロジェクトは、Notion へ送る前に必ずそのリクエストで読み直したスキーマと照合します。照合できない値は例外にして、その op だけ失敗させます。未検証の名前をそのまま送ると、select は Notion 側に新しい選択肢が作られ、relation は空配列として既存の紐付けを消してしまうためです。

---

## 制約と既知の限界

- **FigJam 専用。** コネクタ（`createConnector`）は FigJam でのみ利用でき、Figma Design では "not implemented" になります
- **1 回の同期で送れる変更は 30 件まで。** Cloudflare Workers の subrequest 上限（無料プランで 1 リクエストあたり 50）に収めるための制限です。`worker/src/index.ts` の `MAX_OPS_PER_SYNC` で調整できます
- Notion API のレート制限（平均 3 req/秒）に合わせて Worker 側で直列化・ペーシングしています。カードが多いと同期に時間がかかります
- 複数データソースを持つ DB は先頭のデータソースのみを扱います
- プロジェクトが Relation の場合、ドロップダウンに出る選択肢は参照先の先頭 200 件までです。それを超える相手への書き込みは、名前で引き直して解決します

### Notion API のバージョンについて

`2026-03-11` を使っています。`2025-09-03` 以降、`database_id` ではなく `data_source_id` を使う必要があり（クエリ先が `/v1/data_sources/{id}/query` に移動）、`2026-03-11` ではさらに `archived` が `in_trash` にリネームされています。古い記事のコードをそのまま持ってくると動きません。

---

## 開発

```bash
cd widget && npm run watch    # esbuild ウォッチ
cd worker && npm run dev      # wrangler dev
```

型チェックは両方のディレクトリで `npm run typecheck`。

widget を書き換えたら `dist/code.js` をビルドし直し、FigJam 上でカードを選択するとホットリロードされます。反映されないときは右クリック → Widgets → Re-render widget。`manifest.json` 自体を変えた場合は manifest から再インポートが必要です。

### CI

- **ci.yml** — worker / widget の型チェック、`shared/types.ts` のコピー同期の確認、widget のビルド、worker の `--dry-run`
- **deploy.yml** — `main` への push で worker をデプロイ（`worker/` か `shared/` に変更があったときだけ）

デプロイにはリポジトリシークレットが要ります。

| シークレット | 取得元 |
| --- | --- |
| `CLOUDFLARE_API_TOKEN` | Cloudflare ダッシュボード → My Profile → API Tokens。**Edit Cloudflare Workers** テンプレートで作成 |
| `CLOUDFLARE_ACCOUNT_ID` | `npx wrangler whoami` で表示される Account ID |
| `WORKER_URL` | デプロイ先の URL |

`WORKER_URL` はデプロイに使うわけではなく、**ログで伏字にさせるため**に登録しています。`wrangler deploy` はデプロイ先 URL を標準出力に書き、public リポジトリの Actions ログは誰でも読めるためです。Actions は登録済みシークレットと一致する文字列をログから伏せます。

CI 側の widget ビルドは `https://example.invalid` で行います。ビルドが通ることの確認が目的で、成果物は使わないためです。

Notion トークンと Roadbook API キーは KV にあり、デプロイでは触りません。
