import { postSync } from "./api";
import {
  CardSnapshot,
  DEFAULT_CARD,
  cursorPoint,
  findCardNodes,
  freeSpotNear,
  normalizeCard,
  readCard,
} from "./canvas";
import {
  BoardConfig,
  EMPTY_CONFIG,
  isConfigured,
  normalizeConfig,
  readConfig,
  readSchema,
  readApiKey,
  writeConfig,
  writeApiKey,
  writeSchema,
} from "./config";
import { syncBoard } from "./sync";
import type { BoardSchema, PropertyOption, Task } from "./types";

const { widget } = figma;
const {
  AutoLayout,
  Text,
  Frame,
  SVG,
  Input,
  useSyncedState,
  useEffect,
  usePropertyMenu,
  useWidgetId,
  waitForTask,
} = widget;

const NONE = "__none__";

const DONE_PATTERN = /(done|complete|完了|済|クローズ|closed)/i;
/** 「未完了」「Not done」を完了と誤判定しないための打ち消し表現 */
const NOT_DONE_PATTERN = /^\s*(not|未|un|in[\s-]?complete)/i;

/** ステータス名が完了系か */
const isDoneStatus = (name: string) => DONE_PATTERN.test(name) && !NOT_DONE_PATTERN.test(name);

/**
 * Notion のタグ（select / status）のライトモード背景色。
 * Notion 側は色に関わらず文字色が共通の濃いグレーなので、それに合わせる。
 */
const NOTION_TEXT = "#37352F";
const NOTION_COLORS: Record<string, string> = {
  default: "#E3E2E0",
  gray: "#E3E2E0",
  brown: "#EEE0DA",
  orange: "#FADEC9",
  yellow: "#FDECC8",
  green: "#DBEDDB",
  blue: "#D3E5EF",
  purple: "#E8DEEE",
  pink: "#F5E0E9",
  red: "#FFE2DD",
};

const chipColors = (option?: PropertyOption) => ({
  bg: NOTION_COLORS[option?.color ?? "default"] ?? NOTION_COLORS.default,
  fg: NOTION_TEXT,
});

const ICON_CHECK =
  `<svg width="12" height="12" viewBox="0 0 12 12" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M2.5 6.3L4.8 8.6L9.5 3.9" stroke="#FFFFFF" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

/* ---------------- 期限 ---------------- */

const pad = (n: number) => String(n).padStart(2, "0");
const toYMD = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

/** Notion は時刻付きで返すこともあるので、比較・表示は日付部分だけ見る */
const dayOf = (iso: string) => iso.slice(0, 10);

function todayYMD(): string {
  return toYMD(new Date());
}

function offsetYMD(days: number): string {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return toYMD(d);
}

/**
 * 手入力を YYYY-MM-DD に正規化する。
 * `2026-08-15` / `2026/8/15` / `8/15`（今年）を受ける。解釈できなければ undefined。
 */
function parseDueDate(input: string): string | null | undefined {
  const s = input.trim();
  if (!s) return null;

  let y: number, m: number, d: number;
  const full = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/.exec(s);
  const short = /^(\d{1,2})[-/.](\d{1,2})$/.exec(s);

  if (full) {
    [y, m, d] = [+full[1], +full[2], +full[3]];
  } else if (short) {
    [y, m, d] = [new Date().getFullYear(), +short[1], +short[2]];
  } else {
    return undefined;
  }

  if (m < 1 || m > 12 || d < 1 || d > 31) return undefined;
  return `${y}-${pad(m)}-${pad(d)}`;
}

type DueLevel = "overdue" | "soon" | "normal";

/** 当日・超過は赤、翌日は黄。完了済みのカードは色を付けない */
function dueLevel(dueDate: string | null, isDone: boolean): DueLevel {
  if (!dueDate || isDone) return "normal";
  const day = dayOf(dueDate);
  if (day <= todayYMD()) return "overdue";
  if (day === offsetYMD(1)) return "soon";
  return "normal";
}

/** カード全体の配色。level に応じて地色と枠線を変える */
const DUE_STYLES: Record<DueLevel, { fill: string; stroke: string; chipBg: string; chipFg: string }> = {
  overdue: { fill: "#FDF0EE", stroke: "#D5735B", chipBg: "#F7DBD4", chipFg: "#8A3520" },
  soon: { fill: "#FDF8E9", stroke: "#D9B44A", chipBg: "#F6EAC4", chipFg: "#7A5E16" },
  normal: { fill: "#FFFFFF", stroke: "#E4E4E1", chipBg: "#EFEFEC", chipFg: "#6A6A66" },
};

/** 今年なら M/D、それ以外は YYYY/M/D */
function formatDue(dueDate: string): string {
  const [y, m, d] = dayOf(dueDate).split("-");
  const short = `${Number(m)}/${Number(d)}`;
  return y === String(new Date().getFullYear()) ? short : `${y}/${short}`;
}

function statusOptionsFromSchema(schema: BoardSchema | null): PropertyOption[] {
  return schema?.statusOptions ?? [];
}

function projectOptionsFromSchema(schema: BoardSchema | null): PropertyOption[] {
  return schema?.projectOptions ?? [];
}

/**
 * ドロップダウンの選択肢。
 * いま入っている値がスキーマの選択肢に無い場合（Notion 側で選択肢がリネーム／削除された、
 * スキーマがまだ取れていない等）も候補に混ぜる。混ぜないと Figma が
 * "selectedOption is not included in options" を出し、値も表示されなくなる。
 */
function dropdownOptions(options: PropertyOption[], current: string | null) {
  const items = [
    { option: NONE, label: "— 未設定 —" },
    ...options.map((o) => ({ option: o.name, label: o.name })),
  ];
  if (current && !options.some((o) => o.name === current)) {
    items.push({ option: current, label: `${current}（Notion に無い値）` });
  }
  return items;
}

function doneStatusName(options: PropertyOption[]): string | null {
  if (options.length === 0) return null;
  return (options.find((o) => isDoneStatus(o.name)) ?? options[options.length - 1]).name;
}

function openSettings(): Promise<void> {
  return new Promise<void>((resolve) => {
    figma.showUI(__html__, { width: 400, height: 520, title: "Notion 連携の設定" });

    void readApiKey().then((apiKey) => {
      figma.ui.postMessage({ type: "init", config: readConfig(), apiKey });
    });

    figma.ui.onmessage = async (msg: any) => {
      if (msg?.type === "save") {
        const config: BoardConfig = normalizeConfig(msg.config);
        writeConfig(config);
        await writeApiKey(String(msg.apiKey ?? ""));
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

/** Notion の Task を、同期直後と同じ状態のカードに落とし込む */
function taskToCard(task: Task): CardSnapshot {
  return {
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
    lastSyncedAt: Date.now(),
    url: task.url,
  };
}

/**
 * Notion の既存レコードを選んで、カードとしてボードに置く。
 * 呼び出し元のカードは上書きせず、「カードを追加」と同じように新しいカードを生やす。
 * 選んでも閉じないので、続けて何枚でも読み込める。
 */
function openTaskPicker(widgetId: string): Promise<void> {
  return new Promise<void>((resolve) => {
    figma.showUI(__html__, { width: 400, height: 520, title: "Notion のタスクを読み込む" });
    figma.ui.postMessage({ type: "picker-init" });

    const source = figma.getNodeById(widgetId) as WidgetNode | null;

    // すでにボード上にあるレコードは選ばせない（同じページを 2 枚のカードが指すのを防ぐ）
    const placed = new Set(
      findCardNodes()
        .map((n) => readCard(n).pageId)
        .filter((id): id is string => Boolean(id))
    );

    // 一覧に送るのは表示に要る分だけ。選択時には完全な Task が要るので保持しておく
    const fetched: Promise<Task[]> = (async () => {
      const config = readConfig();
      if (!isConfigured(config)) {
        figma.ui.postMessage({
          type: "picker-error",
          message: "先に「設定」から database ID を入力してください",
        });
        return [];
      }
      try {
        const res = await postSync(config, await readApiKey(), []);
        writeSchema(res.schema);
        figma.ui.postMessage({
          type: "picker-tasks",
          placed: [...placed],
          tasks: res.tasks.map((t) => ({
            pageId: t.pageId,
            title: t.title,
            status: t.status,
            project: t.project,
            dueDate: t.dueDate,
          })),
        });
        return res.tasks;
      } catch (e) {
        figma.ui.postMessage({
          type: "picker-error",
          message: e instanceof Error ? e.message : String(e),
        });
        return [];
      }
    })();

    figma.ui.onmessage = async (msg: any) => {
      if (msg?.type === "pick") {
        const task = (await fetched).find((t) => t.pageId === msg.pageId);
        if (!source || !task || placed.has(task.pageId)) return;

        // モーダルを開いている間はカーソルがキャンバス外なので、実際にはビューポート中央に出る
        const size = { width: source.width, height: source.height };
        const cursor = cursorPoint();
        const spot = freeSpotNear(
          findCardNodes(),
          { x: cursor.x - size.width / 2, y: cursor.y - size.height / 2 },
          size
        );

        const clone = source.cloneWidget({ card: taskToCard(task) });
        clone.x = spot.x;
        clone.y = spot.y;

        placed.add(task.pageId);
        figma.ui.postMessage({ type: "picker-placed", placed: [...placed] });
        figma.notify(`「${task.title || "(無題)"}」を配置しました`);
        return;
      }

      if (msg?.type === "cancel") {
        figma.closePlugin();
        resolve();
      }
    };
  });
}

function NotionCard() {
  const widgetId = useWidgetId();
  const [storedCard, setCard] = useSyncedState<CardSnapshot>("card", DEFAULT_CARD);
  const [busy, setBusy] = useSyncedState<boolean>("busy", false);
  const [schema, setSchema] = useSyncedState<BoardSchema | null>("schema", null);
  const [storedConfig, setConfig] = useSyncedState<BoardConfig>("config", EMPTY_CONFIG);

  // synced state はファイルに永続化されるので、古いバージョンで保存された形が返ってくる。
  // useSyncedState は初期値とマージしてくれないため、ここで今の形に揃える。
  // （揃えないと autoSync などが undefined のままプロパティメニューに渡って落ちる）
  const card = normalizeCard(storedCard);
  const config = normalizeConfig(storedConfig);

  // figma.currentPage はレンダー中に読めないため、effect で pluginData を取り込む。
  // Figma の useEffect には依存配列がなく毎レンダー実行されるため、
  // 値が実際に変わった時だけ setState して無限ループ (setState→再レンダー→effect再実行) を避ける。
  useEffect(() => {
    const nextSchema = readSchema();
    if (JSON.stringify(nextSchema) !== JSON.stringify(schema)) setSchema(nextSchema);
    const nextConfig = readConfig();
    if (JSON.stringify(nextConfig) !== JSON.stringify(config)) setConfig(nextConfig);
  });

  const statusOptions = statusOptionsFromSchema(schema);
  const projectOptions = projectOptionsFromSchema(schema);
  const doneName = doneStatusName(statusOptions);
  const isDone = Boolean(card.status && isDoneStatus(card.status));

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

  /**
   * このカードから選択が外れたら同期する。
   *
   * widget は「操作した本人のクライアントで、操作に反応したときだけ」動く。
   * 選択を外す操作はカードへの操作ではないので、そのままでは何も実行されない。
   * そこで未同期の変更を抱えている間だけ waitForTask で widget を生かしておき、
   * selectionchange で自分が選択から外れた時点で同期を流す。
   *
   * 生かしっぱなしにしないよう、条件は「ローカル編集がある」ときだけに絞っている。
   * (pageId が無いだけの空カードまで対象にすると、全カードが常駐してしまう)
   */
  useEffect(() => {
    // config は synced state 側のコピーだと 1 レンダー遅れることがあるので、
    // effect の中では pluginData を直接読む（effect なら currentPage を触ってよい）
    if (card.localEditedAt === 0 || busy || !isConfigured(readConfig())) return;

    let finish: ((value: void | PromiseLike<void>) => void) | undefined;

    const onSelectionChange = () => {
      if (figma.currentPage.selection.some((n) => n.id === widgetId)) return;
      figma.off("selectionchange", onSelectionChange);
      // resolve に Promise を渡すと waitForTask は同期の完了まで待ってくれる
      finish?.(runSync());
    };

    waitForTask(
      new Promise<void>((resolve) => {
        finish = resolve;
        figma.on("selectionchange", onSelectionChange);
      })
    );

    return () => {
      figma.off("selectionchange", onSelectionChange);
      // 再レンダーのたびに待機し直すので、古い待機は必ず解いておく。
      // 放置すると解決されない waitForTask が積み上がって widget が終了できなくなる。
      finish?.();
    };
  });

  const addCard = () => {
    const node = figma.getNodeById(widgetId) as WidgetNode | null;
    if (!node) return;

    // カーソルの真下に出す。埋まっていればそこから右・下へずらす
    const size = { width: node.width, height: node.height };
    const cursor = cursorPoint();
    const spot = freeSpotNear(findCardNodes(), {
      x: cursor.x - size.width / 2,
      y: cursor.y - size.height / 2,
    }, size);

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
      options: dropdownOptions(statusOptions, card.status),
    });
  }

  if (projectOptions.length > 0) {
    menu.push({
      itemType: "dropdown",
      propertyName: "project",
      tooltip: "プロジェクト",
      selectedOption: card.project ?? NONE,
      options: dropdownOptions(projectOptions, card.project),
    });
  }

  if (menu.length > 0) menu.push({ itemType: "separator" });

  menu.push({ itemType: "action", propertyName: "add", tooltip: "カードを追加" });
  menu.push({ itemType: "action", propertyName: "load", tooltip: "既存のタスクを読み込む" });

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
      case "load":
        return openTaskPicker(widgetId);
      case "settings":
        return openSettings().then(() => setConfig(readConfig()));
    }
  });

  /* ---------------- 描画 ---------------- */

  const configured = isConfigured(config);
  const unsynced = card.localEditedAt > 0 || !card.pageId;
  /** 選択を外した時点で同期が走る状態か（上の useEffect の待機条件と揃えること） */
  const armed = card.localEditedAt > 0 && !busy && configured;
  const statusChip = chipColors(statusOptions.find((o) => o.name === card.status));
  // relation の project には Notion 側の色が無いので、その場合は default (グレー) になる
  const projectChip = chipColors(projectOptions.find((o) => o.name === card.project));
  const hasDueProp = Boolean(schema?.props?.dueDate);
  const due = dueLevel(card.dueDate, isDone);
  const dueStyle = DUE_STYLES[due];

  return (
    <AutoLayout
      direction="vertical"
      spacing={10}
      padding={{ top: 14, bottom: 14, left: 14, right: 14 }}
      width={248}
      cornerRadius={12}
      fill={dueStyle.fill}
      stroke={card.error ? "#D5573B" : dueStyle.stroke}
      strokeWidth={card.error || due !== "normal" ? 1.5 : 1}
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
            const next = isDone
              ? statusOptions.find((o) => !isDoneStatus(o.name))?.name ?? null
              : doneName ?? "Done";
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

      {/* チップ類。条件は必ず Boolean にする（"" を返すと空文字が子ノードとして描かれる） */}
      {Boolean(card.status || card.project || (hasDueProp && card.dueDate)) && (
        <AutoLayout direction="horizontal" spacing={6} width="fill-parent" wrap>
          {card.status ? (
            <AutoLayout
              padding={{ vertical: 3, horizontal: 8 }}
              cornerRadius={20}
              fill={statusChip.bg}
            >
              <Text fontSize={10} fill={statusChip.fg}>
                {card.status}
              </Text>
            </AutoLayout>
          ) : null}
          {card.project ? (
            <AutoLayout padding={{ vertical: 3, horizontal: 8 }} cornerRadius={20} fill={projectChip.bg}>
              <Text fontSize={10} fill={projectChip.fg}>
                {card.project}
              </Text>
            </AutoLayout>
          ) : null}
          {hasDueProp && card.dueDate ? (
            <AutoLayout
              padding={{ vertical: 3, horizontal: 8 }}
              cornerRadius={20}
              fill={dueStyle.chipBg}
              verticalAlignItems="center"
              spacing={4}
            >
              <Text fontSize={10} fill={dueStyle.chipFg}>
                {due === "overdue" ? "⚑" : due === "soon" ? "!" : "〆"}
              </Text>
              <Text fontSize={10} fill={dueStyle.chipFg}>
                {formatDue(card.dueDate)}
              </Text>
            </AutoLayout>
          ) : null}
        </AutoLayout>
      )}

      {/* 期限の入力。Notion 側に date プロパティがあるときだけ出す */}
      {hasDueProp ? (
        <AutoLayout direction="horizontal" spacing={6} width="fill-parent" verticalAlignItems="center">
          <Text fontSize={9} fill="#9A9A95">
            期限
          </Text>
          <Input
            value={card.dueDate ? dayOf(card.dueDate) : ""}
            placeholder="YYYY-MM-DD / 8-15"
            fontSize={10}
            width="fill-parent"
            fill="#6A6A66"
            onTextEditEnd={(e) => {
              const parsed = parseDueDate(e.characters);
              if (parsed === undefined) {
                figma.notify("日付として解釈できません。2026-08-15 や 8/15 の形式で入力してください", {
                  error: true,
                });
                return;
              }
              if (parsed !== (card.dueDate ? dayOf(card.dueDate) : null)) touch({ dueDate: parsed });
            }}
          />
        </AutoLayout>
      ) : null}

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
            : armed
            ? "選択を外すと同期します"
            : unsynced
            ? "未同期の変更あり"
            : "Notion と同期済み"}
        </Text>
      </AutoLayout>
    </AutoLayout>
  );
}

widget.register(NotionCard);
