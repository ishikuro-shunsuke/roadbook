import { WORKER_URL, type BoardConfig } from "./config";
import type { BoardSchema, SyncOp, SyncResponse } from "./types";

/**
 * Figma のプラグインサンドボックスはブラウザではないので、
 * URLSearchParams も DOM の Response も存在しない。
 * fetch は figma 独自の FetchOptions / FetchResponse を使う。
 */
function endpoint(config: BoardConfig, path: string): string {
  const base = WORKER_URL.replace(/\/+$/, "");
  const params: string[] = [`db=${encodeURIComponent(config.databaseId)}`];
  if (config.statusProp) params.push(`status=${encodeURIComponent(config.statusProp)}`);
  if (config.projectProp) params.push(`project=${encodeURIComponent(config.projectProp)}`);
  if (config.blockedByProp) params.push(`blockedBy=${encodeURIComponent(config.blockedByProp)}`);
  if (config.dueDateProp) params.push(`dueDate=${encodeURIComponent(config.dueDateProp)}`);
  return `${base}${path}?${params.join("&")}`;
}

async function call<T>(
  config: BoardConfig,
  apiKey: string,
  path: string,
  init: FetchOptions = {}
): Promise<T> {
  if (!apiKey) {
    throw new Error("API キーが未設定です。プロパティメニューの「設定」から入力してください");
  }

  let res: FetchResponse;
  try {
    res = await fetch(endpoint(config, path), {
      ...init,
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
        ...(init.headers ?? {}),
      },
    });
  } catch (e) {
    // manifest の networkAccess.allowedDomains に Worker のドメインが無いと必ずここに落ちる
    throw new Error(
      `Worker に接続できません (${WORKER_URL})。manifest.json の networkAccess.allowedDomains を確認してください`
    );
  }

  const text = await res.text();
  let body: any = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }

  if (!res.ok) {
    throw new Error(body?.error ?? `Worker がエラーを返しました (HTTP ${res.status})`);
  }
  return body as T;
}

export function fetchSchema(config: BoardConfig, apiKey: string): Promise<BoardSchema> {
  return call<BoardSchema>(config, apiKey, "/schema");
}

export function postSync(
  config: BoardConfig,
  apiKey: string,
  ops: SyncOp[]
): Promise<SyncResponse> {
  return call<SyncResponse>(config, apiKey, "/sync", {
    method: "POST",
    body: JSON.stringify({ ops }),
  });
}
