/**
 * canvas 上のノード走査。
 * ここでの「依存」の向き: コネクタ A ──▶ B は「B は A に依存している (B blocked by A)」と解釈する。
 * つまり矢印は作業の流れる向き。
 */

export interface CardSnapshot {
  pageId: string | null;
  title: string;
  status: string | null;
  project: string | null;
  /** YYYY-MM-DD。Notion が時刻付きで返した場合もそのまま保持する */
  dueDate: string | null;
  /** 前回同期時点の Notion 側の値 */
  syncedTitle: string | null;
  syncedStatus: string | null;
  syncedProject: string | null;
  syncedDueDate: string | null;
  syncedBlockedBy: string[];
  lastEditedTime: string | null;
  localEditedAt: number;
  lastSyncedAt: number;
  url: string;
  error: string;
}

export const DEFAULT_CARD: CardSnapshot = {
  pageId: null,
  title: "",
  status: null,
  project: null,
  dueDate: null,
  syncedTitle: null,
  syncedStatus: null,
  syncedProject: null,
  syncedDueDate: null,
  syncedBlockedBy: [],
  lastEditedTime: null,
  localEditedAt: 0,
  lastSyncedAt: 0,
  url: "",
  error: "",
};

/** ページ上の同一 widget インスタンスをすべて集める */
export function findCardNodes(): WidgetNode[] {
  return figma.currentPage
    .findAllWithCriteria({ types: ["WIDGET"] })
    .filter((n): n is WidgetNode => n.widgetId === figma.widgetId);
}

/**
 * 保存済みのカード状態を今の CardSnapshot の形に揃える。
 * 古いバージョンで保存されたカードには新しいフィールドが無いため、
 * そのまま使うと undefined が UI やプロパティメニューに流れて壊れる。
 */
export function normalizeCard(raw: Partial<CardSnapshot> | null | undefined): CardSnapshot {
  const c = { ...DEFAULT_CARD, ...(raw ?? {}) };
  return {
    pageId: c.pageId ?? null,
    title: c.title ?? "",
    status: c.status ?? null,
    project: c.project ?? null,
    dueDate: c.dueDate ?? null,
    syncedTitle: c.syncedTitle ?? null,
    syncedStatus: c.syncedStatus ?? null,
    syncedProject: c.syncedProject ?? null,
    syncedDueDate: c.syncedDueDate ?? null,
    syncedBlockedBy: Array.isArray(c.syncedBlockedBy) ? c.syncedBlockedBy : [],
    lastEditedTime: c.lastEditedTime ?? null,
    localEditedAt: c.localEditedAt ?? 0,
    lastSyncedAt: c.lastSyncedAt ?? 0,
    url: c.url ?? "",
    error: c.error ?? "",
  };
}

export function readCard(node: WidgetNode): CardSnapshot {
  const state = (node.widgetSyncedState ?? {}) as Record<string, unknown>;
  return normalizeCard(state.card as Partial<CardSnapshot> | undefined);
}

/**
 * setWidgetSyncedState は synced state を丸ごと置き換えるため、
 * card 以外のキー（busy など）を消さないよう既存値をマージしてから渡す。
 */
export function writeCard(node: WidgetNode, card: CardSnapshot): void {
  const previous = (node.widgetSyncedState ?? {}) as Record<string, unknown>;
  node.setWidgetSyncedState({ ...previous, card });
}

function endpointNodeId(ep: ConnectorEndpoint): string | null {
  return "endpointNodeId" in ep ? ep.endpointNodeId : null;
}

/**
 * コネクタを走査して「nodeId → 依存元 nodeId の集合」を作る。
 * A ──▶ B なら deps.get(B) に A が入る。
 */
export function scanDependencies(cardIds: Set<string>): Map<string, Set<string>> {
  const deps = new Map<string, Set<string>>();

  const connectors = figma.currentPage.findAllWithCriteria({ types: ["CONNECTOR"] });
  for (const c of connectors) {
    const from = endpointNodeId(c.connectorStart);
    const to = endpointNodeId(c.connectorEnd);
    // 両端がカードに刺さっているものだけを依存とみなす
    if (!from || !to || from === to) continue;
    if (!cardIds.has(from) || !cardIds.has(to)) continue;

    if (!deps.has(to)) deps.set(to, new Set());
    deps.get(to)!.add(from);
  }

  return deps;
}

/** すでに引かれているコネクタの (from,to) 集合 */
export function existingConnectorKeys(cardIds: Set<string>): Set<string> {
  const keys = new Set<string>();
  for (const c of figma.currentPage.findAllWithCriteria({ types: ["CONNECTOR"] })) {
    const from = endpointNodeId(c.connectorStart);
    const to = endpointNodeId(c.connectorEnd);
    if (from && to && cardIds.has(from) && cardIds.has(to)) keys.add(`${from}->${to}`);
  }
  return keys;
}

export function createDependencyConnector(fromNode: SceneNode, toNode: SceneNode): void {
  const connector = figma.createConnector();
  connector.connectorStart = { endpointNodeId: fromNode.id, magnet: "AUTO" };
  connector.connectorEnd = { endpointNodeId: toNode.id, magnet: "AUTO" };
  connector.connectorLineType = "ELBOWED";
  connector.strokes = [{ type: "SOLID", color: { r: 0.79, g: 0.39, b: 0.26 } }];
}

/**
 * 自分のカーソル位置（キャンバス座標）。
 * マウスがキャンバス外にあるときは null が返るので、その場合はビューポート中央にする。
 */
export function cursorPoint(): { x: number; y: number } {
  const me =
    figma.activeUsers.find((u) => u.sessionId === figma.currentUser?.sessionId) ??
    figma.activeUsers[0];

  const p = me?.position;
  if (p) return { x: p.x, y: p.y };

  const center = figma.viewport.center;
  return { x: center.x, y: center.y };
}

const GAP = 16;

/**
 * origin を左上とする位置に置きたいが、既存カードと重なるならその分だけ右・下へずらす。
 * 絶対座標のグリッドに丸めると置かれる場所が読めなくなるので、
 * origin からの相対でしか動かさない。
 */
export function freeSpotNear(
  existing: readonly WidgetNode[],
  origin: { x: number; y: number },
  size: { width: number; height: number }
): { x: number; y: number } {
  const overlaps = (x: number, y: number) =>
    existing.some(
      (n) =>
        x < n.x + n.width + GAP &&
        x + size.width + GAP > n.x &&
        y < n.y + n.height + GAP &&
        y + size.height + GAP > n.y
    );

  const COLS = 6;
  const stepX = size.width + GAP;
  const stepY = size.height + GAP;

  for (let i = 0; i < COLS * 40; i++) {
    const x = origin.x + (i % COLS) * stepX;
    const y = origin.y + Math.floor(i / COLS) * stepY;
    if (!overlaps(x, y)) return { x, y };
  }
  return { x: origin.x, y: origin.y };
}
