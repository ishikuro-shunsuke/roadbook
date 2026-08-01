/**
 * 設定の置き場所は 3 箇所に分かれている。
 *  - ボード設定 (DB ID): ページの pluginData。全カードで共有され、ファイルに永続化される
 *  - スキーマキャッシュ: ページの pluginData
 *  - Roadbook API キー: figma.clientStorage。ユーザーごとにローカル保存され、ファイルには入らない
 *    → ファイルを共有しても API キーは漏れない
 */
import type { BoardSchema } from "./types";

const CONFIG_KEY = "roadbook.config";
const SCHEMA_KEY = "roadbook.schema";
const API_KEY_KEY = "roadbook.apiKey";

/** manifest.json の networkAccess.allowedDomains と一致させること */
export const WORKER_URL = "https://roadbook.ishikuro-shunsuke.workers.dev";

export interface BoardConfig {
  databaseId: string;
  /** 空文字なら Worker 側の自動検出に任せる */
  statusProp: string;
  projectProp: string;
  blockedByProp: string;
  dueDateProp: string;
}

export const EMPTY_CONFIG: BoardConfig = {
  databaseId: "",
  statusProp: "",
  projectProp: "",
  blockedByProp: "",
  dueDateProp: "",
};

/**
 * 保存済みの値を今の BoardConfig の形に揃える。
 *
 * 単純な spread ではなく既知のキーだけを組み立て直しているのは、
 * 旧バージョンが書いた未知のキー（かつての workerUrl など）を落とすため。
 * 残したままだと「pluginData と synced state を突き合わせて差分があれば setState」
 * という effect が永久に一致せず、無限ループになる。
 */
export function normalizeConfig(raw: Partial<BoardConfig> | null | undefined): BoardConfig {
  const c = { ...EMPTY_CONFIG, ...(raw ?? {}) };
  return {
    databaseId: String(c.databaseId ?? ""),
    statusProp: String(c.statusProp ?? ""),
    projectProp: String(c.projectProp ?? ""),
    blockedByProp: String(c.blockedByProp ?? ""),
    dueDateProp: String(c.dueDateProp ?? ""),
  };
}

export function readConfig(): BoardConfig {
  const raw = figma.currentPage.getPluginData(CONFIG_KEY);
  if (!raw) return { ...EMPTY_CONFIG };
  try {
    return normalizeConfig(JSON.parse(raw) as Partial<BoardConfig>);
  } catch {
    return { ...EMPTY_CONFIG };
  }
}

export function writeConfig(config: BoardConfig): void {
  figma.currentPage.setPluginData(CONFIG_KEY, JSON.stringify(config));
}

export function isConfigured(c: BoardConfig): boolean {
  return Boolean(c.databaseId);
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

export async function readApiKey(): Promise<string> {
  const v = await figma.clientStorage.getAsync(API_KEY_KEY);
  return typeof v === "string" ? v : "";
}

export async function writeApiKey(apiKey: string): Promise<void> {
  await figma.clientStorage.setAsync(API_KEY_KEY, apiKey);
}
