import type { BoardSchema, PropertyOption, Task } from "./types";

const NOTION_API = "https://api.notion.com/v1";

/**
 * 2025-09-03 で databases → data_sources への破壊的変更が入っている。
 * 2026-03-11 はさらに archived → in_trash のリネームを含む。
 * 新規実装なので最新に合わせる。
 */
export const NOTION_VERSION = "2026-03-11";

export class NotionError extends Error {
  constructor(public status: number, public body: unknown, message: string) {
    super(message);
    this.name = "NotionError";
  }
}

/**
 * Notion のレート制限は平均 3 req/秒。
 * 1 回の同期で数十リクエスト投げるので、最低間隔を空けて直列化する。
 */
class Pacer {
  private chain: Promise<unknown> = Promise.resolve();
  constructor(private minIntervalMs: number) {}

  run<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.chain.then(fn);
    // 失敗しても後続を止めない
    this.chain = result.then(
      () => sleep(this.minIntervalMs),
      () => sleep(this.minIntervalMs)
    );
    return result;
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class Notion {
  private pacer = new Pacer(340);

  constructor(private token: string) {}

  async request<T = any>(path: string, init: RequestInit = {}, attempt = 0): Promise<T> {
    return this.pacer.run(async () => {
      const res = await fetch(NOTION_API + path, {
        ...init,
        headers: {
          Authorization: `Bearer ${this.token}`,
          "Notion-Version": NOTION_VERSION,
          "Content-Type": "application/json",
          ...((init.headers as Record<string, string>) ?? {}),
        },
      });

      const text = await res.text();
      let body: any = null;
      try {
        body = text ? JSON.parse(text) : null;
      } catch {
        body = text;
      }

      if (res.status === 429 && attempt < 3) {
        const retryAfter = Number(res.headers.get("Retry-After") ?? 1);
        await sleep(Math.min(retryAfter * 1000, 5000));
        return this.request<T>(path, init, attempt + 1);
      }

      if (!res.ok) {
        throw new NotionError(res.status, body, body?.message ?? `Notion API ${res.status}`);
      }
      return body as T;
    });
  }
}

/* ------------------------------------------------------------------ */
/* スキーマ検出                                                        */
/* ------------------------------------------------------------------ */

export interface PropertyNameHints {
  status?: string;
  project?: string;
  blockedBy?: string;
}

const STATUS_PATTERN = /^(status|ステータス|状態|進捗)$/i;
const PROJECT_PATTERN = /^(project|プロジェクト|案件)$/i;
const BLOCKED_PATTERN = /^(blocked ?by|依存|依存元|blocker|前提)$/i;

function findProp(
  properties: Record<string, any>,
  hint: string | undefined,
  pattern: RegExp,
  accept: (p: any) => boolean
): string | null {
  const keys = Object.keys(properties);

  // 1. 明示指定を最優先（完全一致 → 大文字小文字無視）
  if (hint) {
    const exact = keys.find((k) => k === hint) ?? keys.find((k) => k.toLowerCase() === hint.toLowerCase());
    if (exact && accept(properties[exact])) return exact;
    if (exact) {
      throw new Error(`プロパティ "${exact}" の型 (${properties[exact].type}) はこの用途に使えません`);
    }
    throw new Error(`プロパティ "${hint}" が Notion DB に見つかりません`);
  }

  // 2. 名前パターン一致
  const byName = keys.find((k) => pattern.test(k) && accept(properties[k]));
  if (byName) return byName;

  // 3. 型だけで一意に決まるなら採用
  const byType = keys.filter((k) => accept(properties[k]));
  return byType.length === 1 ? byType[0] : null;
}

async function fetchRelationTitles(
  notion: Notion,
  dataSourceId: string,
  titleProp: string
): Promise<PropertyOption[]> {
  const options: PropertyOption[] = [];
  let cursor: string | undefined;
  // 選択肢として出すだけなので 200 件で打ち切る
  for (let i = 0; i < 2; i++) {
    const res: any = await notion.request(`/data_sources/${dataSourceId}/query`, {
      method: "POST",
      body: JSON.stringify({ page_size: 100, start_cursor: cursor }),
    });
    for (const page of res.results ?? []) {
      options.push({ id: page.id, name: plainText(page.properties?.[titleProp]) || "(無題)" });
    }
    if (!res.has_more) break;
    cursor = res.next_cursor;
  }
  return options;
}

export async function loadSchema(
  notion: Notion,
  databaseId: string,
  hints: PropertyNameHints = {}
): Promise<BoardSchema> {
  // Step 1: database → data_sources の探索（2025-09-03 以降で必須）
  const db: any = await notion.request(`/databases/${databaseId}`);
  const first = db.data_sources?.[0];
  if (!first) {
    throw new Error("この database に data source がありません。ID が正しいか、インテグレーションが接続されているか確認してください");
  }
  if (db.data_sources.length > 1) {
    // 複数ソース DB は今回のスコープ外。先頭を使うが警告できるようにしておく
    console.warn(`database ${databaseId} has ${db.data_sources.length} data sources; using the first`);
  }

  const ds: any = await notion.request(`/data_sources/${first.id}`);
  const properties: Record<string, any> = ds.properties ?? {};

  const titleProp = Object.keys(properties).find((k) => properties[k].type === "title");
  if (!titleProp) throw new Error("title プロパティが見つかりません");

  const statusProp = findProp(properties, hints.status, STATUS_PATTERN, (p) =>
    p.type === "status" || p.type === "select"
  );
  const projectProp = findProp(properties, hints.project, PROJECT_PATTERN, (p) =>
    p.type === "select" || (p.type === "relation" && p.relation?.data_source_id !== first.id)
  );
  // 自己リレーション = 同じ data source を指す relation。これで一意に特定できる
  const blockedProp = findProp(properties, hints.blockedBy, BLOCKED_PATTERN, (p) =>
    p.type === "relation" && p.relation?.data_source_id === first.id
  );

  const statusType = statusProp ? (properties[statusProp].type as "status" | "select") : null;
  const projectType = projectProp ? (properties[projectProp].type as "select" | "relation") : null;

  let statusOptions: PropertyOption[] = [];
  if (statusProp && statusType) {
    statusOptions = (properties[statusProp][statusType]?.options ?? []).map((o: any) => ({
      id: o.id,
      name: o.name,
      color: o.color,
    }));
  }

  let projectOptions: PropertyOption[] = [];
  if (projectProp && projectType === "select") {
    projectOptions = (properties[projectProp].select?.options ?? []).map((o: any) => ({
      id: o.id,
      name: o.name,
      color: o.color,
    }));
  } else if (projectProp && projectType === "relation") {
    const relDsId = properties[projectProp].relation?.data_source_id;
    if (relDsId) {
      const relDs: any = await notion.request(`/data_sources/${relDsId}`);
      const relTitle = Object.keys(relDs.properties ?? {}).find(
        (k) => relDs.properties[k].type === "title"
      );
      if (relTitle) projectOptions = await fetchRelationTitles(notion, relDsId, relTitle);
    }
  }

  return {
    databaseId,
    dataSourceId: first.id,
    props: { title: titleProp, status: statusProp, project: projectProp, blockedBy: blockedProp },
    types: { status: statusType, project: projectType },
    statusOptions,
    projectOptions,
  };
}

/* ------------------------------------------------------------------ */
/* ページ ⇄ Task の変換                                                */
/* ------------------------------------------------------------------ */

function plainText(prop: any): string {
  if (!prop) return "";
  const rich = prop.title ?? prop.rich_text;
  if (!Array.isArray(rich)) return "";
  return rich.map((r: any) => r.plain_text ?? "").join("");
}

export function toTask(page: any, schema: BoardSchema): Task {
  const props = page.properties ?? {};
  const { title, status, project, blockedBy } = schema.props;

  let projectName: string | null = null;
  let projectId: string | null = null;
  if (project && props[project]) {
    if (schema.types.project === "select") {
      projectName = props[project].select?.name ?? null;
    } else {
      projectId = props[project].relation?.[0]?.id ?? null;
      projectName = projectId
        ? schema.projectOptions.find((o) => normalizeId(o.id) === normalizeId(projectId!))?.name ?? null
        : null;
    }
  }

  return {
    pageId: page.id,
    title: plainText(props[title]),
    status: status && props[status] ? props[status][schema.types.status!]?.name ?? null : null,
    project: projectName,
    projectId,
    blockedBy:
      blockedBy && props[blockedBy]
        ? (props[blockedBy].relation ?? []).map((r: any) => r.id)
        : [],
    lastEditedTime: page.last_edited_time,
    url: page.url,
  };
}

export const normalizeId = (id: string) => id.replace(/-/g, "").toLowerCase();

export interface TaskPatch {
  title?: string;
  status?: string | null;
  project?: string | null;
  blockedBy?: string[];
}

export function buildProperties(schema: BoardSchema, patch: TaskPatch): Record<string, any> {
  const out: Record<string, any> = {};

  if (patch.title !== undefined) {
    out[schema.props.title] = { title: [{ type: "text", text: { content: patch.title } }] };
  }

  if (patch.status !== undefined && schema.props.status && schema.types.status) {
    out[schema.props.status] =
      patch.status === null
        ? { [schema.types.status]: null }
        : { [schema.types.status]: { name: patch.status } };
  }

  if (patch.project !== undefined && schema.props.project) {
    if (schema.types.project === "select") {
      out[schema.props.project] = patch.project === null ? { select: null } : { select: { name: patch.project } };
    } else if (schema.types.project === "relation") {
      const match = patch.project
        ? schema.projectOptions.find((o) => o.name === patch.project)
        : null;
      out[schema.props.project] = { relation: match ? [{ id: match.id }] : [] };
    }
  }

  if (patch.blockedBy !== undefined && schema.props.blockedBy) {
    out[schema.props.blockedBy] = { relation: patch.blockedBy.map((id) => ({ id })) };
  }

  return out;
}

export async function queryAllTasks(notion: Notion, schema: BoardSchema): Promise<Task[]> {
  const tasks: Task[] = [];
  let cursor: string | undefined;

  do {
    const res: any = await notion.request(`/data_sources/${schema.dataSourceId}/query`, {
      method: "POST",
      body: JSON.stringify({ page_size: 100, start_cursor: cursor }),
    });
    for (const page of res.results ?? []) {
      if (page.in_trash) continue;
      tasks.push(toTask(page, schema));
    }
    cursor = res.has_more ? res.next_cursor : undefined;
  } while (cursor);

  return tasks;
}
