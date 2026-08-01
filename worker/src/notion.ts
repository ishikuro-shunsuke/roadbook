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
  dueDate?: string;
}

const STATUS_PATTERN = /^(status|ステータス|状態|進捗)$/i;
const PROJECT_PATTERN = /^(project|プロジェクト|案件)$/i;
const BLOCKED_PATTERN = /^(blocked ?by|依存|依存元|blocker|前提)$/i;
const DUE_PATTERN = /^(due|due ?date|deadline|期限|期日|締切|締め切り|納期)$/i;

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

/** ドロップダウンに出す分だけ取る。全件は取らないので truncated を返す */
async function fetchRelationTitles(
  notion: Notion,
  dataSourceId: string,
  titleProp: string
): Promise<{ options: PropertyOption[]; truncated: boolean }> {
  const options: PropertyOption[] = [];
  let cursor: string | undefined;
  let truncated = false;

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
    if (i === 1) truncated = true;
  }

  return { options, truncated };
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
  const dueProp = findProp(properties, hints.dueDate, DUE_PATTERN, (p) => p.type === "date");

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
  let projectRelation: BoardSchema["projectRelation"];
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
      if (relTitle) {
        const fetched = await fetchRelationTitles(notion, relDsId, relTitle);
        projectOptions = fetched.options;
        projectRelation = {
          dataSourceId: relDsId,
          titleProp: relTitle,
          truncated: fetched.truncated,
        };
      }
    }
  }

  return {
    databaseId,
    dataSourceId: first.id,
    props: {
      title: titleProp,
      status: statusProp,
      project: projectProp,
      blockedBy: blockedProp,
      dueDate: dueProp,
    },
    types: { status: statusType, project: projectType },
    statusOptions,
    projectOptions,
    ...(projectRelation ? { projectRelation } : {}),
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
  const { title, status, project, blockedBy, dueDate } = schema.props;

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
    dueDate: dueDate && props[dueDate] ? props[dueDate].date?.start ?? null : null,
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
  dueDate?: string | null;
}

/** Notion の date は ISO 8601。日付のみと日時のどちらも受ける */
const ISO_DATE = /^\d{4}-\d{2}-\d{2}(T[\d:.]+(Z|[+-]\d{2}:\d{2})?)?$/;

/** 完全一致を優先し、無ければ前後空白と大文字小文字を無視して照合する */
function findOptionByName(options: PropertyOption[], name: string): PropertyOption | null {
  const exact = options.find((o) => o.name === name);
  if (exact) return exact;

  const norm = (s: string) => s.trim().toLowerCase();
  return options.find((o) => norm(o.name) === norm(name)) ?? null;
}

/**
 * patch を Notion の properties に変換する。
 *
 * 選択肢は必ず「そのリクエストで読み直したスキーマ」と照合してから送る。
 * 照合せずに名前をそのまま送ると、
 *   - select: Notion が typo をそのまま新しい選択肢として作ってしまう
 *   - relation: 見つからないと空配列になり、既存の紐付けが黙って消える
 * という壊れ方をするため。見つからない場合は例外にして、その op だけ失敗させる。
 */
export class PropertyBuilder {
  /** 名前 → pageId。1 リクエスト中の問い合わせを使い回す */
  private relationCache = new Map<string, string | null>();

  constructor(private notion: Notion, private schema: BoardSchema) {}

  async build(patch: TaskPatch): Promise<Record<string, any>> {
    const { props, types } = this.schema;
    const out: Record<string, any> = {};

    if (patch.title !== undefined) {
      out[props.title] = { title: [{ type: "text", text: { content: patch.title } }] };
    }

    if (patch.status !== undefined && props.status && types.status) {
      if (patch.status === null) {
        out[props.status] = { [types.status]: null };
      } else {
        const opt = findOptionByName(this.schema.statusOptions, patch.status);
        if (!opt) {
          throw new Error(
            `ステータス "${patch.status}" は Notion の選択肢にありません（${describeOptions(this.schema.statusOptions)}）`
          );
        }
        // 検証済みなのでスキーマ側の正規の表記を送る。
        // id での更新は status では公式に明記されていないため名前を使う。
        out[props.status] = { [types.status]: { name: opt.name } };
      }
    }

    if (patch.project !== undefined && props.project) {
      if (types.project === "select") {
        if (patch.project === null) {
          out[props.project] = { select: null };
        } else {
          const opt = findOptionByName(this.schema.projectOptions, patch.project);
          if (!opt) {
            throw new Error(
              `プロジェクト "${patch.project}" は Notion の選択肢にありません（${describeOptions(this.schema.projectOptions)}）`
            );
          }
          out[props.project] = { select: { name: opt.name } };
        }
      } else if (types.project === "relation") {
        if (patch.project === null) {
          out[props.project] = { relation: [] };
        } else {
          const id = await this.resolveProjectRelationId(patch.project);
          if (!id) {
            throw new Error(`プロジェクト "${patch.project}" が参照先の DB に見つかりません`);
          }
          out[props.project] = { relation: [{ id }] };
        }
      }
    }

    if (patch.blockedBy !== undefined && props.blockedBy) {
      out[props.blockedBy] = { relation: patch.blockedBy.map((id) => ({ id })) };
    }

    if (patch.dueDate !== undefined && props.dueDate) {
      if (patch.dueDate === null) {
        out[props.dueDate] = { date: null };
      } else if (!ISO_DATE.test(patch.dueDate)) {
        throw new Error(`期限 "${patch.dueDate}" は日付として解釈できません（YYYY-MM-DD で指定してください）`);
      } else {
        out[props.dueDate] = { date: { start: patch.dueDate } };
      }
    }

    return out;
  }

  /** relation の project を名前から pageId に解決する */
  private async resolveProjectRelationId(name: string): Promise<string | null> {
    const cached = this.relationCache.get(name);
    if (cached !== undefined) return cached;

    let id = findOptionByName(this.schema.projectOptions, name)?.id ?? null;

    // 200 件で打ち切られている場合だけ、参照先を名前で引き直す（1 subrequest）
    if (!id && this.schema.projectRelation?.truncated) {
      const { dataSourceId, titleProp } = this.schema.projectRelation;
      const res: any = await this.notion.request(`/data_sources/${dataSourceId}/query`, {
        method: "POST",
        body: JSON.stringify({
          filter: { property: titleProp, rich_text: { equals: name } },
          page_size: 1,
        }),
      });
      id = res.results?.[0]?.id ?? null;
    }

    this.relationCache.set(name, id);
    return id;
  }
}

function describeOptions(options: PropertyOption[]): string {
  if (options.length === 0) return "選択肢が取得できていません";
  const head = options.slice(0, 5).map((o) => o.name).join(" / ");
  return options.length > 5 ? `候補: ${head} ...` : `候補: ${head}`;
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
