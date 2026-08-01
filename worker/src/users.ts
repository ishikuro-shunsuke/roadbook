/**
 * ユーザー登録簿。
 *
 * widget から送られてくる Roadbook API キーをキーに、その人の Notion
 * インテグレーショントークンを引く。API キーそのものではなく SHA-256 ハッシュを
 * KV のキーにしているので、KV の中身が漏れても API キー自体は復元できない。
 *
 *   KV key   : sha256hex(roadbook api key)
 *   KV value : JSON.stringify(UserRecord)
 */

/**
 * API キーの接頭辞。
 * 貼り間違いをすぐ弾けるようにするためと、万一コードに混入したときに
 * シークレットスキャナがパターンで検出できるようにするため。
 */
export const API_KEY_PREFIX = "rbk_";

export interface UserRecord {
  /** この人の Notion インテグレーショントークン (ntn_...) */
  notionApiKey: string;
  /** 運用時に誰の鍵か分かるようにするためのラベル。認証には使わない */
  label?: string;
  /** キー先頭の数文字。問い合わせ対応で「どのキーの話か」を照合するためだけに使う */
  keyHint?: string;
  /**
   * 触ってよい Notion database ID の許可リスト (ハイフンなし 32 桁)。
   * 省略または空配列なら、その人はどの DB にもアクセスできる。
   */
  allowedDatabaseIds?: string[];
  /** ISO8601。登録した日時の記録用 */
  createdAt?: string;
}

/** Roadbook API キー → KV のキーに使う 64 桁の 16 進文字列 */
export async function hashApiKey(apiKey: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(apiKey));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** API キーに対応するユーザーを引く。未登録なら null */
export async function lookupUser(kv: KVNamespace, apiKey: string): Promise<UserRecord | null> {
  // 明らかに形式が違うものは KV を引く前に弾く
  if (!apiKey.startsWith(API_KEY_PREFIX)) return null;

  const record = await kv.get<UserRecord>(await hashApiKey(apiKey), "json");
  if (!record || typeof record.notionApiKey !== "string" || !record.notionApiKey) return null;

  return record;
}

/** その人がこの database を触ってよいか。許可リストが空なら制限しない */
export function canAccessDatabase(user: UserRecord, databaseId: string): boolean {
  const allowed = user.allowedDatabaseIds;
  if (!allowed || allowed.length === 0) return true;

  const normalize = (id: string) => id.replace(/-/g, "").toLowerCase();
  return allowed.map(normalize).includes(normalize(databaseId));
}

/** `Authorization: Bearer <key>` から API キーを取り出す */
export function readApiKey(request: Request): string {
  const header = request.headers.get("Authorization") ?? "";
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? match[1].trim() : "";
}
