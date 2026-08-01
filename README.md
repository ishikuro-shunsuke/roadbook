# Roadbook

Two-way sync between FigJam cards and a Notion database. One card is one record.

- Write a card, get a Notion record. Edit either side and they converge.
- Connect two cards with a FigJam connector to create a Notion self-relation (`Blocked by`).
- Cards turn yellow when due tomorrow, red when due today or overdue.

`A ──▶ B` reads as *B is blocked by A*.

> The widget UI is in Japanese.

## How it works

```
FigJam widget ──▶ Cloudflare Worker ──▶ Notion API
```

The Worker is not optional:

- **CORS.** Figma's sandbox sends `Origin: null`, and the Notion API does not support browser calls. The widget can never reach Notion directly.
- **Secrecy.** A Notion token embedded in the widget is readable by anyone who opens the file.

### Auth

The widget only ever holds a Roadbook API key (`rbk_…`). Notion tokens live in Workers KV.

```
widget ──[Bearer rbk_…]──▶ Worker ──[Notion token]──▶ Notion API
                              │
                        USERS (KV)
              sha256(api key) → { notionApiKey, … }
```

Keys are stored hashed, so a KV dump does not reveal them. Revoking a key is one KV delete, and `allowedDatabaseIds` restricts which databases a key may reach.

## Setup

### 1. Notion database

Properties are detected by type and name. Only the title is required; anything missing is ignored.

| Field | Type | Detected names |
| --- | --- | --- |
| Task name | Title | any |
| Status | Status or Select | `Status` / `ステータス` / `状態` |
| Project | Select or Relation | `Project` / `プロジェクト` |
| Depends on | Relation **to the same database** | `Blocked by` / `依存` |
| Due date | Date | `Due date` / `期限` / `締切` |

The dependency property must be a self-relation — that is how it is identified.

### 2. Notion integration

1. Create an internal integration at <https://www.notion.so/profile/integrations>
2. Copy the token (`ntn_…`)
3. Open the database → `···` → **Connections** → add the integration

Skipping step 3 causes 404s on every request.

### 3. Deploy the Worker

```bash
cd worker
npm install
npx wrangler login
npx wrangler kv namespace create USERS   # put the returned id in wrangler.jsonc
npx wrangler deploy
```

### 4. Issue an API key

```bash
npm run user:add -- --label alice --notion-key ntn_xxxxx
```

The key is printed once and stored only as a hash, so losing it means re-issuing. Pass `--db <database id>` (repeatable) to limit which databases the key can reach.

```bash
npm run user:list
npm run user:remove -- --api-key <key>
```

### 5. Build and import the widget

```bash
cd widget
cp .env.example .env      # set WORKER_URL to the deployed Worker
npm install
npm run build
```

`manifest.json` is generated from `manifest.template.json`, with the URL injected into both the manifest and the bundle. `.env` and the generated manifest are gitignored.

In the Figma desktop app, open a FigJam board and choose **Plugins → Development → Import plugin from manifest…**, then pick `widget/manifest.json`.

### 6. Configure the board

Place a card, right-click it, and open **設定** (Settings):

- Notion database ID — the 32 hex characters before `?` in the database URL
- Roadbook API key from step 4

The database ID is stored on the FigJam page and shared with collaborators. The API key is stored per-device in `figma.clientStorage`, so sharing the file does not leak it — but every collaborator needs their own key.

## Usage

Right-click a card for the property menu: status, project, add a card, load an existing Notion record, open in Notion, settings.

Draw dependencies with the FigJam connector tool (`C`). Chip colors follow the Notion option colors; relation-backed projects have no color in Notion and render gray.

**Due dates.** Accepts `2026-08-15` or `8/15` (current year); clearing the field removes the date. Completed cards are never colored.

**Completion.** The checkbox toggles between a done-like status and the first non-done one. Names matching `Done` / `Complete` / `完了` / `済` / `クローズ` count as done, except negations like `未完了` and `Not done`.

## Sync

Editing a card and then deselecting it triggers a sync. Editing without deselecting does not, and selecting an unedited card does nothing.

There is no polling. Widgets run only in response to user interaction, and only on the client that initiated it — so a sync never fans out across collaborators, but pulling Notion-side changes requires editing something.

Each sync is two round trips: read Notion, three-way merge against the last-synced snapshot and push the diff, then write results back to the canvas, clone cards for records that only exist in Notion, and draw connectors for relations.

**Conflicts** are resolved per field against the last-synced value. If only one side changed, that side wins. If both changed, the newer of `localEditedAt` and Notion's `last_edited_time` wins. Notion rounds `last_edited_time` to the minute, so edits within the same minute favor FigJam. See `resolve()` in `widget/src/sync.ts`.

**Property values** are validated against the schema before being sent. Unvalidated names would make Notion create new select options, and would silently clear relations it cannot match.

## Limitations

- FigJam only. `createConnector` is unavailable in Figma Design.
- 30 changes per sync, to stay under the Workers subrequest limit. See `MAX_OPS_PER_SYNC`.
- Requests are serialized and paced for Notion's ~3 req/s limit, so large boards sync slowly.
- Only the first data source of a database is used.
- Relation-backed project dropdowns list the first 200 entries; writes beyond that are resolved by name lookup.

Notion API version `2026-03-11`. Since `2025-09-03` queries go to `/v1/data_sources/{id}/query` rather than using `database_id`, and `archived` is now `in_trash`.

## Development

```bash
cd widget && npm run watch    # esbuild watch
cd worker && npm run dev      # wrangler dev
npm run typecheck             # in either directory
```

Rebuild and select the card in FigJam to hot-reload it; right-click → Widgets → Re-render widget if it does not pick up. Changing `manifest.json` requires re-importing.

`shared/types.ts` is copied to `worker/src/types.ts` and `widget/src/types.ts` by hand. CI fails if they drift.

### CI

`ci.yml` runs typechecks, the copy check, a widget build, and `wrangler deploy --dry-run`. `deploy.yml` deploys the Worker on push to `main`.

| Secret | Where to get it |
| --- | --- |
| `CLOUDFLARE_API_TOKEN` | Cloudflare dashboard → My Profile → API Tokens → *Edit Cloudflare Workers* |
| `CLOUDFLARE_ACCOUNT_ID` | `npx wrangler whoami` |
| `WORKER_URL` | The deployed URL |

`WORKER_URL` is registered so Actions redacts it from logs, which are public on public repositories.
