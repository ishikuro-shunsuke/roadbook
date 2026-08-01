import {
  Notion,
  NotionError,
  PropertyBuilder,
  loadSchema,
  queryAllTasks,
  toTask,
  type PropertyNameHints,
} from "./notion";
import type { SyncOp, SyncRequest, SyncResponse } from "./types";
import { canAccessDatabase, lookupUser, readApiKey } from "./users";

export interface Env {
  /**
   * ユーザー登録簿。key = sha256(roadbook api key), value = UserRecord。
   * Notion のトークンは Worker 共通の secret ではなく、ここに人ごとに入れる。
   */
  USERS: KVNamespace;
}

/**
 * Figma のサンドボックスは Origin: null で来るため、オリジンでの絞り込みはできない。
 * 代わりに Authorization: Bearer <Roadbook API キー> で認証する。
 */
const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
  "Access-Control-Max-Age": "86400",
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...CORS_HEADERS },
  });

function readHints(url: URL): PropertyNameHints {
  const hints: PropertyNameHints = {};
  const status = url.searchParams.get("status");
  const project = url.searchParams.get("project");
  const blockedBy = url.searchParams.get("blockedBy");
  const dueDate = url.searchParams.get("dueDate");
  if (status) hints.status = status;
  if (project) hints.project = project;
  if (blockedBy) hints.blockedBy = blockedBy;
  if (dueDate) hints.dueDate = dueDate;
  return hints;
}

/**
 * Workers の subrequest 上限は無料プランで 1 リクエストあたり 50。
 * スキーマ取得 + 全件クエリで数本使うので、書き込み op はここで頭打ちにする。
 */
const MAX_OPS_PER_SYNC = 30;

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const url = new URL(request.url);

    if (url.pathname === "/health") {
      return json({ ok: true });
    }

    if (!env.USERS) {
      return json({ error: "Worker に USERS KV がバインドされていません" }, 500);
    }

    // 固定値との一致比較ではなく、ハッシュを鍵にした登録簿の検索で認証する。
    // 見つかったユーザーの Notion トークンで以降のリクエストを代理実行する。
    const user = await lookupUser(env.USERS, readApiKey(request));
    if (!user) {
      return json(
        { error: "認証に失敗しました。Roadbook API キーを確認してください" },
        401
      );
    }

    const databaseId = url.searchParams.get("db");
    if (!databaseId) {
      return json({ error: "クエリパラメータ db (database ID) が必要です" }, 400);
    }

    if (!canAccessDatabase(user, databaseId)) {
      return json({ error: "この API キーではこの database にアクセスできません" }, 403);
    }

    const notion = new Notion(user.notionApiKey);

    try {
      if (url.pathname === "/schema" && request.method === "GET") {
        const schema = await loadSchema(notion, databaseId, readHints(url));
        return json(schema);
      }

      if (url.pathname === "/sync" && request.method === "POST") {
        const body = (await request.json()) as SyncRequest;
        const ops = Array.isArray(body?.ops) ? body.ops : [];

        if (ops.length > MAX_OPS_PER_SYNC) {
          return json(
            {
              error: `1 回の同期で送れる変更は ${MAX_OPS_PER_SYNC} 件までです（${ops.length} 件受信）。分割して送信してください`,
            },
            400
          );
        }

        const schema = await loadSchema(notion, databaseId, readHints(url));
        const properties = new PropertyBuilder(notion, schema);
        const created: Record<string, string> = {};
        const failures: SyncResponse["failures"] = [];

        // 依存関係 (blockedBy) は相手ページが存在している必要があるため、
        // create をすべて済ませてから update を流す 2 パス構成にする。
        const creates = ops.filter((o): o is Extract<SyncOp, { op: "create" }> => o.op === "create");
        const rest = ops.filter((o) => o.op !== "create");

        for (const op of creates) {
          try {
            const page: any = await notion.request("/pages", {
              method: "POST",
              body: JSON.stringify({
                parent: { type: "data_source_id", data_source_id: schema.dataSourceId },
                properties: await properties.build({
                  title: op.title,
                  status: op.status,
                  project: op.project,
                  dueDate: op.dueDate,
                  // 依存は 2 パス目で貼る（相互参照に対応するため）
                }),
              }),
            });
            created[op.localId] = page.id;
          } catch (e) {
            failures.push({ op, message: describe(e) });
          }
        }

        // create したページの依存を貼り直す
        const deferred: SyncOp[] = creates
          .filter((op) => created[op.localId] && op.blockedBy && op.blockedBy.length > 0)
          .map((op) => ({
            op: "update" as const,
            pageId: created[op.localId],
            blockedBy: resolveLocalIds(op.blockedBy!, created),
          }));

        for (const op of [...rest, ...deferred]) {
          try {
            if (op.op === "update") {
              await notion.request(`/pages/${op.pageId}`, {
                method: "PATCH",
                body: JSON.stringify({
                  properties: await properties.build({
                    ...(op.title !== undefined ? { title: op.title } : {}),
                    ...(op.status !== undefined ? { status: op.status } : {}),
                    ...(op.project !== undefined ? { project: op.project } : {}),
                    ...(op.dueDate !== undefined ? { dueDate: op.dueDate } : {}),
                    ...(op.blockedBy !== undefined
                      ? { blockedBy: resolveLocalIds(op.blockedBy, created) }
                      : {}),
                  }),
                }),
              });
            } else if (op.op === "delete") {
              // 2026-03-11 で archived → in_trash にリネームされている
              await notion.request(`/pages/${op.pageId}`, {
                method: "PATCH",
                body: JSON.stringify({ in_trash: true }),
              });
            }
          } catch (e) {
            failures.push({ op, message: describe(e) });
          }
        }

        const tasks = await queryAllTasks(notion, schema);

        const response: SyncResponse = {
          schema,
          tasks,
          created,
          failures,
          serverTime: new Date().toISOString(),
        };
        return json(response);
      }

      return json({ error: `Not found: ${request.method} ${url.pathname}` }, 404);
    } catch (e) {
      if (e instanceof NotionError) {
        return json({ error: e.message, detail: e.body }, e.status === 404 ? 404 : 502);
      }
      return json({ error: describe(e) }, 500);
    }
  },
};

/** 新規作成カード同士が依存し合う場合、localId を採番済み pageId に置き換える */
function resolveLocalIds(ids: string[], created: Record<string, string>): string[] {
  return ids.map((id) => created[id] ?? id).filter((id) => !id.startsWith("local:"));
}

function describe(e: unknown): string {
  if (e instanceof Error) return e.message;
  return String(e);
}
