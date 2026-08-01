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
  /** 前回同期時点の Notion 側の値 */
  syncedTitle: string | null;
  syncedStatus: string | null;
  syncedProject: string | null;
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
  syncedTitle: null,
  syncedStatus: null,
  syncedProject: null,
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

export function readCard(node: WidgetNode): CardSnapshot {
  const state = (node.widgetSyncedState ?? {}) as Record<string, unknown>;
  const card = state.card as Partial<CardSnapshot> | undefined;
  return { ...DEFAULT_CARD, ...(card ?? {}) };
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
 * 既存カードと重ならない位置を探す。
 * 単純に右下方向へグリッド配置していく。
 */
export function nextFreeSpot(existing: WidgetNode[], origin: { x: number; y: number }) {
  const COL_W = 280;
  const ROW_H = 160;
  const occupied = new Set(existing.map((n) => `${Math.round(n.x / COL_W)},${Math.round(n.y / ROW_H)}`));

  for (let row = 0; row < 200; row++) {
    for (let col = 0; col < 8; col++) {
      const x = origin.x + col * COL_W;
      const y = origin.y + row * ROW_H;
      if (!occupied.has(`${Math.round(x / COL_W)},${Math.round(y / ROW_H)}`)) return { x, y };
    }
  }
  return { x: origin.x, y: origin.y + existing.length * ROW_H };
}
