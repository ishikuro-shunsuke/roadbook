/**
 * Worker と widget で共有する型定義。
 * 依存を増やさないため、ビルド時に双方へコピーする単純な運用にしている。
 */

/** Notion 上の 1 レコードを widget 側で扱いやすく正規化したもの */
export interface Task {
  pageId: string;
  title: string;
  /** status / select プロパティの選択肢名。未設定なら null */
  status: string | null;
  /** project プロパティ。select なら選択肢名、relation なら参照先ページ名 */
  project: string | null;
  /** project が relation の場合の参照先 pageId */
  projectId: string | null;
  /** 自己リレーション "Blocked by" の参照先 pageId 一覧 */
  blockedBy: string[];
  /** Notion の last_edited_time (ISO8601)。※分単位に丸められることがある */
  lastEditedTime: string;
  url: string;
}

export interface PropertyOption {
  id: string;
  name: string;
  color?: string;
}

/** DB スキーマの検出結果 */
export interface BoardSchema {
  databaseId: string;
  dataSourceId: string;
  /** 実際に見つかったプロパティ名 */
  props: {
    title: string;
    status: string | null;
    project: string | null;
    blockedBy: string | null;
  };
  /** プロパティの Notion 上の型 */
  types: {
    status: "status" | "select" | null;
    project: "select" | "relation" | null;
  };
  statusOptions: PropertyOption[];
  projectOptions: PropertyOption[];
}

/* ---------- 同期リクエスト ---------- */

export type SyncOp =
  | {
      op: "create";
      /** widget 側が採番する一時 ID。レスポンスで pageId と紐づける */
      localId: string;
      title: string;
      status?: string | null;
      project?: string | null;
      blockedBy?: string[];
    }
  | {
      op: "update";
      pageId: string;
      title?: string;
      status?: string | null;
      project?: string | null;
      blockedBy?: string[];
    }
  | { op: "delete"; pageId: string };

export interface SyncRequest {
  /** 先に適用する Figma 側の変更。空配列なら純粋な pull */
  ops: SyncOp[];
}

export interface SyncResponse {
  schema: BoardSchema;
  tasks: Task[];
  /** create オペレーションの localId → 採番された pageId */
  created: Record<string, string>;
  /** 個別に失敗した op。全体としては 200 を返す */
  failures: { op: SyncOp; message: string }[];
  serverTime: string;
}
