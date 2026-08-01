# FigJam × Notion To Do

FigJam のカード 1 枚が Notion データベースの 1 レコードに対応する双方向同期ウィジェット。

- カードを追加すると Notion にレコードが作られる
- チェックボックスとドロップダウンでステータス／プロジェクトを変更でき、Notion に反映される
- **カード同士をコネクタ（矢印）で繋ぐと、Notion の自己リレーション（Blocked by）になる**
- Notion 側で追加・編集したレコードは、同期時に FigJam 上へカードとして生えてくる

矢印 `A ──▶ B` は「B は A に依存している（B が A に blocked されている）」と解釈します。

---

## 構成

```
FigJam widget  ──▶  Cloudflare Worker  ──▶  Notion API
```

Worker を挟む理由は 2 つあります。

1. **CORS。** Figma のサンドボックスは `Origin: null` で通信するため、Notion API を直接叩くと必ず弾かれます。Notion API はブラウザからの直接呼び出しをサポートしていません。
2. **トークンの秘匿。** Notion のインテグレーショントークンを widget 側に埋めると、ファイルを開ける人が誰でも読み出せてしまいます。Worker に置けば外に出ません。

```
figjam-notion-kanban/
├── worker/          Cloudflare Worker（Notion プロキシ）
│   └── src/
│       ├── index.ts   ルーティング・認証・CORS
│       └── notion.ts  Notion クライアント／スキーマ検出／型変換
├── widget/          FigJam ウィジェット
│   └── src/
│       ├── code.tsx   カードの描画とプロパティメニュー
│       ├── sync.ts    双方向同期エンジン（3 者マージ）
│       ├── canvas.ts  ノード走査・コネクタ・cloneWidget
│       ├── api.ts     Worker クライアント
│       └── config.ts  設定の保存先
└── shared/types.ts  Worker と widget で共有する型
```

---

## セットアップ

### 1. Notion データベースを用意する

以下のプロパティを持つデータベースを作ります。名前は自動検出されるので、下記のいずれかにしておくと設定不要です。

| 用途 | 型 | 名前の例 |
| --- | --- | --- |
| タスク名 | Title | 任意（型で検出） |
| ステータス | Status または Select | `Status` / `ステータス` / `状態` |
| プロジェクト | Select または Relation | `Project` / `プロジェクト` |
| 依存 | **同じ DB を指す Relation** | `Blocked by` / `依存` |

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
npx wrangler secret put NOTION_TOKEN     # 手順 2 のトークン
npx wrangler secret put WIDGET_SECRET    # 好きな長いランダム文字列
npx wrangler deploy
```

デプロイ後に表示される `https://figjam-notion-kanban.<subdomain>.workers.dev` を控えます。

### 4. widget をビルドしてインポートする

```bash
cd widget
npm install
npm run build
```

`widget/manifest.json` の `networkAccess.allowedDomains` を、手順 3 の URL に書き換えます。**ここが一致していないと通信が全て失敗します。**

```json
"allowedDomains": ["https://figjam-notion-kanban.<subdomain>.workers.dev"]
```

FigJam デスクトップアプリで、メニュー → Plugins → Development → **Import widget from manifest…** から `widget/manifest.json` を選択。リソースメニューの Widgets → Development にカードが出ます。

### 5. 設定を入れる

カードを配置し、右クリック（プロパティメニュー）→ **設定** から入力します。

- Worker URL
- Notion database ID（DB の URL の `?` より手前、32 桁の 16 進文字列）
- API キー = 手順 3 の `WIDGET_SECRET`

Worker URL と database ID は FigJam ページに保存され共同編集者にも共有されますが、**API キーは各自の端末にのみ保存されます**（`figma.clientStorage`）。ファイルを共有しても合言葉は漏れませんが、その代わり共同編集者はそれぞれ自分で入力する必要があります。

---

## 使い方

カードを右クリックするとプロパティメニューが開きます。

| 項目 | 動作 |
| --- | --- |
| ステータス | ドロップダウン。選択肢は Notion のスキーマから取得 |
| プロジェクト | ドロップダウン |
| Notion と同期 | ページ上の全カードを双方向同期する |
| カードを追加 | 空のカードを複製して配置 |
| Notion で開く | 対応するページをブラウザで開く |
| 設定 | 接続設定 |

カード上のチェックボックスは、ステータスを完了系の選択肢（`Done` / `完了` / `済` などにマッチするもの、無ければ最後の選択肢）とそれ以外でトグルします。

依存関係は FigJam のコネクタツール（`C` キー）でカード同士を繋ぐだけです。同期すると Notion のリレーションになります。

---

## 同期の挙動

**自動同期はしません。** ウィジェットはファイルを開いている人がいる間しか動かず、常駐プロセスを持てないためです。プロパティメニューの「Notion と同期」を押したときにだけ通信します。

同期は 2 往復で動きます。

1. Notion の現在の状態を取得
2. 前回同期時のスナップショットを基準に 3 者マージし、解決した差分を push
3. push 後の最新状態をカードに書き戻し、Notion にしかないレコードを `cloneWidget` で配置、リレーションに対応するコネクタを `createConnector` で描画

### 競合解決

フィールド単位で「前回同期時の値」を基準に判定します。

- 片側だけが変わっていれば、変わった方を採用
- 両方が変わっていれば、`localEditedAt`（Figma 側の操作時刻）と Notion の `last_edited_time` を比較して新しい方を採用

Notion の `last_edited_time` は分単位に丸められることがあるため、**同一分内の編集は Figma 側が優先されます**（目の前で操作した結果が消える方が驚きが大きいため）。挙動を変えたい場合は `widget/src/sync.ts` の `resolve()` を調整してください。

---

## 制約と既知の限界

- **FigJam 専用。** コネクタ（`createConnector`）は FigJam でのみ利用でき、Figma Design では "not implemented" になります
- **1 回の同期で送れる変更は 30 件まで。** Cloudflare Workers の subrequest 上限（無料プランで 1 リクエストあたり 50）に収めるための制限です。`worker/src/index.ts` の `MAX_OPS_PER_SYNC` で調整できます
- Notion API のレート制限（平均 3 req/秒）に合わせて Worker 側で直列化・ペーシングしています。カードが多いと同期に時間がかかります
- 複数データソースを持つ DB は先頭のデータソースのみを扱います
- プロジェクトが Relation の場合、選択肢は参照先の先頭 200 件までを取得します

### Notion API のバージョンについて

`2026-03-11` を使っています。`2025-09-03` 以降、`database_id` ではなく `data_source_id` を使う必要があり（クエリ先が `/v1/data_sources/{id}/query` に移動）、`2026-03-11` ではさらに `archived` が `in_trash` にリネームされています。古い記事のコードをそのまま持ってくると動きません。

---

## 開発

```bash
cd widget && npm run watch    # esbuild ウォッチ
cd worker && npm run dev      # wrangler dev
```

型チェックは両方のディレクトリで `npm run typecheck`。
