import { postSync } from "./api";
import {
  CardSnapshot,
  DEFAULT_CARD,
  createDependencyConnector,
  existingConnectorKeys,
  findCardNodes,
  freeSpotNear,
  readCard,
  scanDependencies,
  writeCard,
} from "./canvas";
import { isConfigured, readApiKey, readConfig, writeSchema } from "./config";
import type { SyncOp, Task } from "./types";

export interface SyncResult {
  message: string;
  createdOnCanvas: number;
  pushed: number;
  failures: number;
}

/**
 * 3 者マージ。
 *  base   = 前回同期時の Notion の値
 *  local  = いま Figma 上にある値
 *  remote = いまの Notion の値
 * 片方しか動いていなければそちらを採用し、両方動いていれば新しい方を採用する。
 */
function resolve<T>(
  base: T,
  local: T,
  remote: T,
  localAt: number,
  remoteAt: number,
  eq: (a: T, b: T) => boolean = (a, b) => a === b
): T {
  const localChanged = !eq(local, base);
  const remoteChanged = !eq(remote, base);

  if (!localChanged) return remote;
  if (!remoteChanged) return local;
  return localAt >= remoteAt ? local : remote;
}

const sameSet = (a: string[], b: string[]) =>
  a.length === b.length && [...a].sort().join("|") === [...b].sort().join("|");

/**
 * Notion の last_edited_time は分単位に丸められることがある。
 * 同一分内の編集は判定できないので、その場合は Figma 側を優先する
 * （目の前で操作した結果が消えない方が驚きが少ない）。
 */
function remoteEditedAt(task: Task | undefined): number {
  if (!task?.lastEditedTime) return 0;
  const t = Date.parse(task.lastEditedTime);
  return Number.isNaN(t) ? 0 : t;
}

export async function syncBoard(sourceNodeId: string): Promise<SyncResult> {
  const config = readConfig();
  if (!isConfigured(config)) {
    throw new Error("Notion database ID が未設定です。「設定」から入力してください");
  }
  const apiKey = await readApiKey();

  /* ---------- phase 1: 現在の Notion 状態を取得 ---------- */
  const pulled = await postSync(config, apiKey, []);
  writeSchema(pulled.schema);

  const remoteByPageId = new Map<string, Task>();
  for (const t of pulled.tasks) remoteByPageId.set(t.pageId, t);

  /* ---------- canvas 側の状態を収集 ---------- */
  const nodes = findCardNodes();
  const cardIds = new Set(nodes.map((n) => n.id));
  const deps = scanDependencies(cardIds);
  const nodeById = new Map(nodes.map((n) => [n.id, n]));

  /** nodeId → Notion pageId（未登録カードは local: プレースホルダ） */
  const refOf = (nodeId: string): string => {
    const n = nodeById.get(nodeId);
    const pageId = n ? readCard(n).pageId : null;
    return pageId ?? `local:${nodeId}`;
  };

  const ops: SyncOp[] = [];
  const resolvedByNode = new Map<string, CardSnapshot>();

  for (const node of nodes) {
    const card = readCard(node);
    const localBlocked = [...(deps.get(node.id) ?? [])].map(refOf);

    if (!card.pageId) {
      // Notion 未登録カード → 新規作成
      if (!card.title.trim()) continue; // 空カードは作らない
      ops.push({
        op: "create",
        localId: `local:${node.id}`,
        title: card.title,
        status: card.status,
        project: card.project,
        dueDate: card.dueDate,
        blockedBy: localBlocked,
      });
      resolvedByNode.set(node.id, card);
      continue;
    }

    const remote = remoteByPageId.get(card.pageId);
    if (!remote) {
      writeCard(node, { ...card, error: "このカードのレコードは Notion 側で削除されています" });
      continue;
    }

    const rAt = remoteEditedAt(remote);
    const lAt = card.localEditedAt;

    const title = resolve(card.syncedTitle ?? "", card.title, remote.title, lAt, rAt);
    const status = resolve(card.syncedStatus, card.status, remote.status, lAt, rAt);
    const project = resolve(card.syncedProject, card.project, remote.project, lAt, rAt);
    const dueDate = resolve(card.syncedDueDate, card.dueDate, remote.dueDate, lAt, rAt);
    const blockedBy = resolve(
      card.syncedBlockedBy,
      localBlocked,
      remote.blockedBy,
      lAt,
      rAt,
      sameSet
    );

    const patch: Extract<SyncOp, { op: "update" }> = { op: "update", pageId: card.pageId };
    let dirty = false;
    if (title !== remote.title) { patch.title = title; dirty = true; }
    if (status !== remote.status) { patch.status = status; dirty = true; }
    if (project !== remote.project) { patch.project = project; dirty = true; }
    if (dueDate !== remote.dueDate) { patch.dueDate = dueDate; dirty = true; }
    if (!sameSet(blockedBy, remote.blockedBy)) { patch.blockedBy = blockedBy; dirty = true; }
    if (dirty) ops.push(patch);

    resolvedByNode.set(node.id, { ...card, title, status, project, dueDate });
  }

  /* ---------- phase 2: 変更を push して最新状態を受け取る ---------- */
  const pushed = ops.length > 0 ? await postSync(config, apiKey, ops) : pulled;
  writeSchema(pushed.schema);

  const finalByPageId = new Map<string, Task>();
  for (const t of pushed.tasks) finalByPageId.set(t.pageId, t);

  const now = Date.now();
  const pageIdOnCanvas = new Set<string>();

  /* ---------- canvas に結果を書き戻す ---------- */
  for (const node of nodes) {
    const before = resolvedByNode.get(node.id) ?? readCard(node);
    const pageId = before.pageId ?? pushed.created[`local:${node.id}`] ?? null;
    if (!pageId) continue;

    const task = finalByPageId.get(pageId);
    if (!task) continue;
    pageIdOnCanvas.add(pageId);

    writeCard(node, {
      ...DEFAULT_CARD,
      pageId,
      title: task.title,
      status: task.status,
      project: task.project,
      dueDate: task.dueDate,
      syncedTitle: task.title,
      syncedStatus: task.status,
      syncedProject: task.project,
      syncedDueDate: task.dueDate,
      syncedBlockedBy: task.blockedBy,
      lastEditedTime: task.lastEditedTime,
      localEditedAt: 0,
      lastSyncedAt: now,
      url: task.url,
      error: "",
    });
  }

  /* ---------- Notion にしかないレコードをカードとして生やす ---------- */
  const source = nodeById.get(sourceNodeId) ?? nodes[0];
  let createdOnCanvas = 0;

  if (source) {
    const placed = [...nodes];
    const origin = { x: source.x, y: source.y };

    for (const task of pushed.tasks) {
      if (pageIdOnCanvas.has(task.pageId)) continue;

      const spot = freeSpotNear(placed, origin, {
        width: source.width,
        height: source.height,
      });
      const clone = source.cloneWidget({
        card: {
          ...DEFAULT_CARD,
          pageId: task.pageId,
          title: task.title,
          status: task.status,
          project: task.project,
          dueDate: task.dueDate,
          syncedTitle: task.title,
          syncedStatus: task.status,
          syncedProject: task.project,
          syncedDueDate: task.dueDate,
          syncedBlockedBy: task.blockedBy,
          lastEditedTime: task.lastEditedTime,
          lastSyncedAt: now,
          url: task.url,
        } satisfies CardSnapshot,
      });
      clone.x = spot.x;
      clone.y = spot.y;
      placed.push(clone);
      createdOnCanvas++;
    }
  }

  /* ---------- Notion のリレーションに対応する矢印を引く ---------- */
  const allNodes = findCardNodes();
  const nodeByPageId = new Map<string, WidgetNode>();
  for (const n of allNodes) {
    const pid = readCard(n).pageId;
    if (pid) nodeByPageId.set(pid, n);
  }
  const drawn = existingConnectorKeys(new Set(allNodes.map((n) => n.id)));

  for (const task of pushed.tasks) {
    const to = nodeByPageId.get(task.pageId);
    if (!to) continue;
    for (const blockerPageId of task.blockedBy) {
      const from = nodeByPageId.get(blockerPageId);
      if (!from) continue;
      if (drawn.has(`${from.id}->${to.id}`)) continue;
      createDependencyConnector(from, to);
      drawn.add(`${from.id}->${to.id}`);
    }
  }

  const parts = [`${pushed.tasks.length} 件を同期`];
  if (ops.length) parts.push(`${ops.length} 件を Notion へ反映`);
  if (createdOnCanvas) parts.push(`${createdOnCanvas} 枚を新規配置`);
  if (pushed.failures.length) parts.push(`${pushed.failures.length} 件失敗`);

  return {
    message: parts.join(" / "),
    createdOnCanvas,
    pushed: ops.length,
    failures: pushed.failures.length,
  };
}
