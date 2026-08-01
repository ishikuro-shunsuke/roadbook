/**
 * 設定の置き場所は 3 箇所に分かれている。
 *  - ボード設定 (Worker URL / DB ID): ページの pluginData。全カードで共有され、ファイルに永続化される
 *  - スキーマキャッシュ: ページの pluginData
 *  - API キー: figma.clientStorage。ユーザーごとにローカル保存され、ファイルには入らない
 *    → ファイルを共有しても合言葉は漏れない
 */
import type { BoardSchema } from "./types";

const CONFIG_KEY = "notionKanban.config";
const SCHEMA_KEY = "notionKanban.schema";
const SECRET_KEY = "notionKanban.secret";

export interface BoardConfig {
  workerUrl: string;
  databaseId: string;
  /** 空文字なら Worker 側の自動検出に任せる */
  statusProp: string;
  projectProp: string;
  blockedByProp: string;
}

export const EMPTY_CONFIG: BoardConfig = {
  workerUrl: "",
  databaseId: "",
  statusProp: "",
  projectProp: "",
  blockedByProp: "",
};

export function readConfig(): BoardConfig {
  const raw = figma.currentPage.getPluginData(CONFIG_KEY);
  if (!raw) return { ...EMPTY_CONFIG };
  try {
    return { ...EMPTY_CONFIG, ...(JSON.parse(raw) as Partial<BoardConfig>) };
  } catch {
    return { ...EMPTY_CONFIG };
  }
}

export function writeConfig(config: BoardConfig): void {
  figma.currentPage.setPluginData(CONFIG_KEY, JSON.stringify(config));
}

export function isConfigured(c: BoardConfig): boolean {
  return Boolean(c.workerUrl && c.databaseId);
}

export function readSchema(): BoardSchema | null {
  const raw = figma.currentPage.getPluginData(SCHEMA_KEY);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as BoardSchema;
  } catch {
    return null;
  }
}

export function writeSchema(schema: BoardSchema): void {
  figma.currentPage.setPluginData(SCHEMA_KEY, JSON.stringify(schema));
}

export async function readSecret(): Promise<string> {
  const v = await figma.clientStorage.getAsync(SECRET_KEY);
  return typeof v === "string" ? v : "";
}

export async function writeSecret(secret: string): Promise<void> {
  await figma.clientStorage.setAsync(SECRET_KEY, secret);
}
