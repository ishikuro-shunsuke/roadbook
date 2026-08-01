import { CardSnapshot, DEFAULT_CARD, findCardNodes, nextFreeSpot } from "./canvas";
import {
  BoardConfig,
  EMPTY_CONFIG,
  isConfigured,
  readConfig,
  readSchema,
  readSecret,
  writeConfig,
  writeSecret,
} from "./config";
import { syncBoard } from "./sync";
import type { PropertyOption } from "./types";

const { widget } = figma;
const { AutoLayout, Text, Frame, SVG, Input, useSyncedState, usePropertyMenu, useWidgetId } = widget;

const NONE = "__none__";
const DONE_PATTERN = /(done|complete|完了|済|クローズ|closed)/i;

/** Notion の色名 → FigJam で見栄えのする塗り */
const NOTION_COLORS: Record<string, { bg: string; fg: string }> = {
  default: { bg: "#F1F0EE", fg: "#4A4A46" },
  gray: { bg: "#EDEDEC", fg: "#5A5A56" },
  brown: { bg: "#F0E5DC", fg: "#7A4A28" },
  orange: { bg: "#FAEBDD", fg: "#9A5827" },
  yellow: { bg: "#FBF3DB", fg: "#7A6425" },
  green: { bg: "#DDEDEA", fg: "#276B5B" },
  blue: { bg: "#DDEBF1", fg: "#28546E" },
  purple: { bg: "#EAE4F2", fg: "#503C6E" },
  pink: { bg: "#F4DFEB", fg: "#6E3355" },
  red: { bg: "#FBE4E4", fg: "#8A3535" },
};

const chipColors = (option?: PropertyOption) =>
  NOTION_COLORS[option?.color ?? "default"] ?? NOTION_COLORS.default;

const ICON_CHECK =
  `<svg width="12" height="12" viewBox="0 0 12 12" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M2.5 6.3L4.8 8.6L9.5 3.9" stroke="#FFFFFF" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

function statusOptionsFromSchema(): PropertyOption[] {
  return readSchema()?.statusOptions ?? [];
}

function projectOptionsFromSchema(): PropertyOption[] {
  return readSchema()?.projectOptions ?? [];
}

function doneStatusName(options: PropertyOption[]): string | null {
  if (options.length === 0) return null;
  return (options.find((o) => DONE_PATTERN.test(o.name)) ?? options[options.length - 1]).name;
}

function openSettings(): Promise<void> {
  return new Promise<void>((resolve) => {
    figma.showUI(__html__, { width: 400, height: 520, title: "Notion 連携の設定" });

    void readSecret().then((secret) => {
      figma.ui.postMessage({ type: "init", config: readConfig(), secret });
    });

    figma.ui.onmessage = async (msg: any) => {
      if (msg?.type === "save") {
        const config: BoardConfig = { ...EMPTY_CONFIG, ...msg.config };
        writeConfig(config);
        await writeSecret(String(msg.secret ?? ""));
        figma.notify("設定を保存しました");
        figma.closePlugin();
        resolve();
      } else if (msg?.type === "cancel") {
        figma.closePlugin();
        resolve();
      }
    };
  });
}

function NotionCard() {
  const widgetId = useWidgetId();
  const [card, setCard] = useSyncedState<CardSnapshot>("card", DEFAULT_CARD);
  const [busy, setBusy] = useSyncedState<boolean>("busy", false);

  const statusOptions = statusOptionsFromSchema();
  const projectOptions = projectOptionsFromSchema();
  const doneName = doneStatusName(statusOptions);
  const isDone = Boolean(card.status && DONE_PATTERN.test(card.status));

  const touch = (patch: Partial<CardSnapshot>) =>
    setCard({ ...card, ...patch, localEditedAt: Date.now(), error: "" });

  const runSync = async () => {
    setBusy(true);
    try {
      const result = await syncBoard(widgetId);
      figma.notify(result.message);
      if (result.failures > 0) {
        figma.notify("一部のレコードで反映に失敗しました。Notion のプロパティ設定を確認してください", {
          error: true,
        });
      }
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      figma.notify(message, { error: true, timeout: 6000 });
      setCard({ ...card, error: message });
    } finally {
      setBusy(false);
    }
  };

  const addCard = () => {
    const node = figma.getNodeById(widgetId) as WidgetNode | null;
    if (!node) return;
    const spot = nextFreeSpot(findCardNodes(), { x: node.x, y: node.y });
    const clone = node.cloneWidget({
      card: { ...DEFAULT_CARD, status: statusOptions[0]?.name ?? null, localEditedAt: Date.now() },
      busy: false,
    });
    clone.x = spot.x;
    clone.y = spot.y;
    figma.currentPage.selection = [clone];
  };

  /* ---------------- プロパティメニュー ---------------- */

  const menu: WidgetPropertyMenuItem[] = [];

  if (statusOptions.length > 0) {
    menu.push({
      itemType: "dropdown",
      propertyName: "status",
      tooltip: "ステータス",
      selectedOption: card.status ?? NONE,
      options: [
        { option: NONE, label: "— 未設定 —" },
        ...statusOptions.map((o) => ({ option: o.name, label: o.name })),
      ],
    });
  }

  if (projectOptions.length > 0) {
    menu.push({
      itemType: "dropdown",
      propertyName: "project",
      tooltip: "プロジェクト",
      selectedOption: card.project ?? NONE,
      options: [
        { option: NONE, label: "— 未設定 —" },
        ...projectOptions.map((o) => ({ option: o.name, label: o.name })),
      ],
    });
  }

  if (menu.length > 0) menu.push({ itemType: "separator" });

  menu.push({ itemType: "action", propertyName: "sync", tooltip: "Notion と同期" });
  menu.push({ itemType: "action", propertyName: "add", tooltip: "カードを追加" });

  if (card.url) {
    menu.push({ itemType: "link", propertyName: "open", tooltip: "Notion で開く", href: card.url });
  }

  menu.push({ itemType: "separator" });
  menu.push({ itemType: "action", propertyName: "settings", tooltip: "設定" });

  usePropertyMenu(menu, ({ propertyName, propertyValue }) => {
    switch (propertyName) {
      case "status":
        touch({ status: propertyValue === NONE ? null : propertyValue ?? null });
        return;
      case "project":
        touch({ project: propertyValue === NONE ? null : propertyValue ?? null });
        return;
      case "add":
        addCard();
        return;
      case "sync":
        return runSync();
      case "settings":
        return openSettings();
    }
  });

  /* ---------------- 描画 ---------------- */

  const configured = isConfigured(readConfig());
  const unsynced = card.localEditedAt > 0 || !card.pageId;
  const statusMeta = statusOptions.find((o) => o.name === card.status);
  const statusChip = chipColors(statusMeta);

  return (
    <AutoLayout
      direction="vertical"
      spacing={10}
      padding={{ top: 14, bottom: 14, left: 14, right: 14 }}
      width={248}
      cornerRadius={12}
      fill="#FFFFFF"
      stroke={card.error ? "#D5573B" : "#E4E4E1"}
      strokeWidth={card.error ? 1.5 : 1}
      effect={{
        type: "drop-shadow",
        color: { r: 0, g: 0, b: 0, a: 0.08 },
        offset: { x: 0, y: 2 },
        blur: 6,
      }}
    >
      {/* チェックボックス + タイトル */}
      <AutoLayout direction="horizontal" spacing={10} width="fill-parent" verticalAlignItems="center">
        <Frame
          width={18}
          height={18}
          cornerRadius={5}
          fill={isDone ? "#3F7D5C" : "#FFFFFF"}
          stroke={isDone ? "#3F7D5C" : "#C9C9C4"}
          strokeWidth={1.5}
          hoverStyle={{ stroke: { type: "solid", color: "#3F7D5C" } }}
          onClick={() => {
            const next = isDone ? statusOptions.find((o) => !DONE_PATTERN.test(o.name))?.name ?? null : doneName ?? "Done";
            touch({ status: next });
          }}
        >
          {isDone ? <SVG src={ICON_CHECK} x={3} y={3} /> : null}
        </Frame>

        <Input
          value={card.title}
          placeholder="タスク名を入力"
          fontSize={13}
          width="fill-parent"
          fill={isDone ? "#9A9A95" : "#1A1A19"}
          textDecoration={isDone ? "strikethrough" : "none"}
          inputBehavior="multiline"
          onTextEditEnd={(e) => {
            if (e.characters !== card.title) touch({ title: e.characters });
          }}
        />
      </AutoLayout>

      {/* チップ類 */}
      {(card.status || card.project) && (
        <AutoLayout direction="horizontal" spacing={6} width="fill-parent" wrap>
          {card.status && (
            <AutoLayout
              padding={{ vertical: 3, horizontal: 8 }}
              cornerRadius={20}
              fill={statusChip.bg}
            >
              <Text fontSize={10} fill={statusChip.fg}>
                {card.status}
              </Text>
            </AutoLayout>
          )}
          {card.project && (
            <AutoLayout
              padding={{ vertical: 3, horizontal: 8 }}
              cornerRadius={20}
              fill="#EFEFEC"
              stroke="#E0E0DC"
            >
              <Text fontSize={10} fill="#5A5A56">
                {card.project}
              </Text>
            </AutoLayout>
          )}
        </AutoLayout>
      )}

      {/* ステータス行 */}
      <AutoLayout direction="horizontal" spacing={6} width="fill-parent" verticalAlignItems="center">
        <Frame width={6} height={6} cornerRadius={3} fill={busy ? "#C08A3E" : unsynced ? "#C96442" : "#3F7D5C"} />
        <Text fontSize={9} fill="#9A9A95" width="fill-parent">
          {busy
            ? "同期中…"
            : !configured
            ? "未設定 — プロパティメニューの「設定」へ"
            : card.error
            ? card.error
            : unsynced
            ? "未同期の変更あり"
            : "Notion と同期済み"}
        </Text>
      </AutoLayout>
    </AutoLayout>
  );
}

widget.register(NotionCard);
