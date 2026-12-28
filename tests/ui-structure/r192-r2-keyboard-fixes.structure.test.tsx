import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { createElement as h } from "react";
import { beforeEach, expect, test } from "vitest";
import { Platform } from "react-native";
import { harness, resetHarness } from "../../scripts/ui-structure/harness-state";
import { QaCuratedFocusScreen } from "../../client/qa/qa-curated-focus";
import { QA_CONTROL_RPC_NAME, deriveReview, type QaDoc, type QaTopic } from "../../shared/qa-contract";
import { CHOICES_METADATA_KEY, type ChoicesDoc, type StoredChoiceCard } from "../../shared/choices";
import { clearChoiceDraftsForAgent } from "../../client/choices/draft-store";

/**
 * R192 独立终审 2 项必修回归锁（先红后绿）：
 *  - 必修 1：原文异步到达或上方内容增高把已聚焦的卡片输入框整体推到键盘下方时，
 *    只要输入框仍聚焦且键盘弹起，必须重新滚回可见；用户正在手动滚动（拖拽/滚轮）时绝不抢滚动。
 *  - 必修 2：iOS 键盘弹起时底部安全区（约 34px）只计一次，绝不与完整键盘高度重复叠加；
 *    支持宿主 layout.safeAreaInsets.bottom、原生容器 measureInWindow 实测底边距与 runtime.safeAreaBottom，
 *    且当外层撤掉安全区或已收缩时动态收敛，不误伤全屏零安全区与 Android。
 */

const theme = {
  colors: {
    surface0: "#ffffff", surface1: "#fafafa", surface2: "#f4f4f5",
    foreground: "#1a1a1e", foregroundMuted: "#71717a", accent: "#20744A", accentForeground: "#ffffff",
    border: "rgba(26, 26, 30, 0.063)", statusSuccess: "#3e704a", statusWarning: "#7b5d39", statusDanger: "#9d433b",
  },
  fontSize: { base: 14, sm: 12, lg: 16 },
} as any;
const iosLayout = { compact: true, platform: "ios" } as any;
const host = { id: "host-r192-r2", label: "Host R192 R2" } as any;
const NOW = Date.now();

beforeEach(() => {
  resetHarness();
  clearChoiceDraftsForAgent("host-r192-r2", "a1");
});

function fakeKeyboard() {
  const listeners = new Map<string, Set<(event: any) => void>>();
  return {
    addListener(name: string, fn: (event: any) => void) {
      let set = listeners.get(name);
      if (!set) { set = new Set(); listeners.set(name, set); }
      set.add(fn);
      return { remove() { set!.delete(fn); } };
    },
    emit(name: string, event: any) { for (const fn of [...(listeners.get(name) ?? [])]) fn(event); },
    count() { let total = 0; for (const set of listeners.values()) total += set.size; return total; },
  };
}

function topic(seq: number, over: Partial<QaTopic> = {}): QaTopic {
  return {
    topicId: `qa-${seq}`, seq, entrySeq: seq, title: `事项 ${seq}`, createdAt: NOW - 5000 + seq, updatedAt: NOW - 1000 + seq,
    settledAt: null, revision: 1, unreadAssistant: true, awaiting: null, turnCount: 1, turnIds: [`t-${seq}`],
    lastAssistantTurnId: `t-${seq}`, cardBindings: [], ...over,
  };
}

function qaDoc(topics: QaTopic[]): QaDoc {
  const T = NOW + 10;
  const doc: QaDoc = {
    version: 1, agentId: "a1", revision: 3, nextSeq: Math.max(0, ...topics.map(t => t.seq)), archivedAt: null,
    updatedAt: T, review: { alertRevision: 1, pendingCount: 0, unreadCount: 0, actionableCount: 0, earliestExpiresAt: null, items: [] },
    topics: Object.fromEntries(topics.map(t => [t.topicId, t])),
  };
  doc.review = deriveReview(doc, T, 1);
  return doc;
}

function card(id: string, over: Partial<StoredChoiceCard> & { title?: string } = {}): StoredChoiceCard {
  return {
    cardId: id, inputKey: `k-${id}`, title: over.title ?? `卡片 ${id}`, hint: "请确认", mode: "multi", allowNote: true,
    groups: [], items: [{ id: "x", label: "选项 X" }, { id: "y", label: "选项 Y" }],
    actions: [{ id: "confirm", label: "确认发送", kind: "primary", submitsSelections: true }],
    createdAt: NOW, expiresAt: NOW + 600_000, submission: null, resolved: null, ...over,
  } as StoredChoiceCard;
}

function choicesDoc(cards: StoredChoiceCard[]): ChoicesDoc {
  return { version: 1, agentId: "a1", nextSeq: cards.length + 1, archivedAt: null, updatedAt: NOW, cards: Object.fromEntries(cards.map(c => [c.cardId, c])) };
}

function setAgent(metadata: Record<string, unknown>) {
  harness.clientState.agents = [{ id: "a1", workspaceId: "w1", title: "会话", status: "idle", metadata }] as any;
}

const flush = async (rounds = 12) => { for (let i = 0; i < rounds; i += 1) await Promise.resolve(); };
const waitFrames = async () => { await act(async () => { await new Promise(resolve => setTimeout(resolve, 35)); }); };
const hostNode = (renderer: ReactTestRenderer, testID: string) =>
  renderer.root.findAll((n: any) => n.props?.testID === testID && typeof n.type === "string")[0];
const allByLabel = (renderer: ReactTestRenderer, label: string) =>
  renderer.root.findAll((n: any) => n.props?.accessibilityLabel === label && typeof n.props?.onFocus === "function");
const flatStyle = (style: any): Record<string, any> => {
  if (Array.isArray(style)) return Object.assign({}, ...style.filter(Boolean).map(flatStyle));
  if (typeof style === "function") return flatStyle(style({ pressed: false }));
  return style ?? {};
};
const rootPaddingBottom = (renderer: ReactTestRenderer): number => {
  const root = hostNode(renderer, "qa-focus-screen");
  return Number(flatStyle(root.props.style).paddingBottom ?? 0);
};

async function layoutNode(node: any, y: number, height: number, width = 390) {
  await act(async () => {
    node.props.onLayout({ nativeEvent: { layout: { x: 0, y, width, height } } });
  });
}

interface ScrollCall { kind: "scrollTo" | "scrollToEnd"; x?: number; y?: number; animated?: boolean; }

async function mountFocus(options: {
  layout?: any;
  keyboardRuntime?: any;
  measureRootInWindow?: () => { x: number; y: number; width: number; height: number } | null;
} = {}) {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  // v0.8.13: keep actual Platform.OS and the injected keyboard runtime on the same native platform.
  // The old suite injected native iOS events while Platform.OS stayed "web", masking the real iOS branch.
  Platform.OS = options.keyboardRuntime?.platform === "android" ? "android" : "ios";
  const calls: ScrollCall[] = [];
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(h(QaCuratedFocusScreen, {
      agentId: "a1", params: { agentId: "a1" }, theme, layout: options.layout ?? iosLayout, host,
      navigation: { openAgent: () => {}, openWorkspace: () => {} }, openScreen: () => {},
      ...(options.keyboardRuntime ? { keyboardInsetRuntime: options.keyboardRuntime } : {}),
    } as any), {
      createNodeMock: (element: any) => {
        if (element?.props?.testID === "qa-focus-scroll") {
          return {
            scrollTo: (opts: any) => { calls.push({ kind: "scrollTo", x: opts?.x ?? 0, y: opts?.y ?? 0, animated: opts?.animated }); },
            scrollToEnd: (opts: any) => { calls.push({ kind: "scrollToEnd", animated: opts?.animated }); },
          };
        }
        if (element?.props?.testID === "qa-focus-screen" && options.measureRootInWindow) {
          return {
            measureInWindow: (cb: (x: number, y: number, w: number, h: number) => void) => {
              const rect = options.measureRootInWindow?.();
              if (rect) cb(rect.x, rect.y, rect.width, rect.height);
            },
          };
        }
        return {};
      },
    });
  });
  await act(async () => { await flush(); });
  return { renderer, calls };
}

function seedTwoEntriesWithCard() {
  const cMid = card("c-21", { title: "下方被推移的确认卡", mode: "multi", allowNote: true });
  const t1 = topic(1, { title: "上方异步加载的纯问答" });
  const t2 = topic(2, {
    title: "含卡片的待确认事项",
    awaiting: { cardIds: ["c-21"], expiresAt: NOW + 600_000 },
    cardBindings: [{ cardId: "c-21", callId: "call-21", turnId: "t-2", attachedAt: NOW }],
  });
  setAgent({ "session-workbench-qa": qaDoc([t1, t2]), [CHOICES_METADATA_KEY]: choicesDoc([cMid]) });
  harness.rpcImpls[QA_CONTROL_RPC_NAME] = async (input: any) => {
    if (input.action === "get_topic") {
      return {
        ok: true,
        topicMeta: input.topicId === "qa-1" ? t1 : t2,
        rounds: [{ turnId: `t-${input.topicId}`, blocks: [{ kind: "text", role: "assistant", text: `正文 ${input.topicId}` }] }],
        nextCursor: null,
        source: "archive",
        contextComplete: true,
      };
    }
    return { ok: true };
  };
}

test("R192 必修 1：原文异步到达或上方内容增高把已聚焦卡片整体推到键盘下方时自动重滚回可见；用户手动滚动期间绝不抢滚动", async () => {
  const keyboard = fakeKeyboard();
  seedTwoEntriesWithCard();
  const { renderer, calls } = await mountFocus({
    keyboardRuntime: { platform: "ios", keyboard, windowObject: null, windowHeight: 844, screenHeight: 844 },
  });
  const root = hostNode(renderer, "qa-focus-screen");
  const scroll = hostNode(renderer, "qa-focus-scroll");
  const entry1 = hostNode(renderer, "qa-entry-qa-1");
  const entry2 = hostNode(renderer, "qa-entry-qa-2");
  const cardWrap = hostNode(renderer, "qa-focus-choices-c-21");
  await layoutNode(root, 0, 844);
  await layoutNode(scroll, 0, 440);
  await act(async () => { scroll.props.onContentSizeChange(390, 900); });
  // 初始：qa-1 仅显示“正在加载原文…”占 60px；qa-2 在 y=80，卡片相对 entry y=40/h=200（绝对底=320，在 440 视口内）。
  await layoutNode(entry1, 20, 60);
  await layoutNode(entry2, 80, 260);
  await layoutNode(cardWrap, 40, 200);
  const noteInput = allByLabel(renderer, "补充说明")[0]!;
  expect(noteInput).toBeTruthy();
  await act(async () => { noteInput.props.onFocus({}); });
  await act(async () => { keyboard.emit("keyboardWillShow", { endCoordinates: { height: 336, screenY: 508 } }); });
  await waitFrames();
  calls.length = 0;

  // 场景 A：qa-1 原文异步到达，qa-1 增高 420px，把 qa-2 推到 y=500，卡片自身高度仍 200（绝对底 500+40+200=740 > 440）。
  await layoutNode(entry1, 20, 480);
  await layoutNode(entry2, 500, 260);
  await act(async () => { scroll.props.onContentSizeChange(390, 1400); });
  await waitFrames();
  const afterTopGrow = calls.filter(c => c.kind === "scrollTo");
  expect(afterTopGrow.length, "上方 entry 增高推动已聚焦卡片进入键盘下方时必须重新滚到可见").toBeGreaterThan(0);
  // 期望新滚动位置 = 740 - 440 + 12 = 312
  expect(afterTopGrow[afterTopGrow.length - 1]).toMatchObject({ kind: "scrollTo", x: 0, y: 312, animated: true });

  // 同步当前滚动偏移到 312，再模拟同 entry 内部原文异步到达把卡片 y 从 40 推到 300（绝对底 500+300+200=1000）。
  calls.length = 0;
  await act(async () => {
    scroll.props.onScroll({ nativeEvent: { contentOffset: { x: 0, y: 312 }, contentSize: { width: 390, height: 1400 }, layoutMeasurement: { width: 390, height: 440 } } });
  });
  await layoutNode(cardWrap, 300, 200);
  await act(async () => { scroll.props.onContentSizeChange(390, 1700); });
  await waitFrames();
  const afterSameEntryGrow = calls.filter(c => c.kind === "scrollTo");
  expect(afterSameEntryGrow.length, "同话题原文异步到达推动卡片 y 下移时也必须重新滚回可见").toBeGreaterThan(0);
  expect(afterSameEntryGrow[afterSameEntryGrow.length - 1]).toMatchObject({ kind: "scrollTo", x: 0, y: 572, animated: true });

  // 场景 B：用户开始手动拖拽浏览上方原文 → 此时上方内容继续变化或再次增高，绝不得抢滚动。
  calls.length = 0;
  await act(async () => {
    scroll.props.onScrollBeginDrag?.({});
    scroll.props.onScroll({ nativeEvent: { contentOffset: { x: 0, y: 80 }, contentSize: { width: 390, height: 1700 }, layoutMeasurement: { width: 390, height: 440 } } });
  });
  await layoutNode(entry2, 620, 400);
  await layoutNode(cardWrap, 360, 200);
  await act(async () => { scroll.props.onContentSizeChange(390, 1900); });
  await waitFrames();
  expect(calls.length, "用户手动拖拽浏览期间内容增高绝不能抢滚动").toBe(0);

  // 场景 C：用户通过滚轮手动浏览期间也不得抢滚动；当用户重新聚焦输入时恢复自动跟随。
  await act(async () => {
    scroll.props.onScrollEndDrag?.({});
    (scroll.props as any).onWheel?.({});
  });
  await layoutNode(entry2, 700, 400);
  await act(async () => { scroll.props.onContentSizeChange(390, 2000); });
  await waitFrames();
  expect(calls.length, "用户手动滚轮浏览期间绝不能抢滚动").toBe(0);

  // 重新聚焦恢复跟随
  await act(async () => { noteInput.props.onFocus({}); });
  await waitFrames();
  expect(calls.filter(c => c.kind === "scrollTo").length, "用户重新聚焦后恢复滚回输入框可见").toBeGreaterThan(0);

  await act(async () => { renderer.unmount(); });
  expect(keyboard.count()).toBe(0);
});

test("R192 必修 2：iOS 键盘弹起时底部安全区（~34px）只计一次，绝不与键盘高度重复叠加；外层撤回安全区时动态归回完整键盘高", async () => {
  // 场景 1：真实 iOS SafeAreaView 壳（windowHeight=844，顶部 91px + 容器 719px → 底边 810，离物理屏底已留 34px 安全区）。
  const keyboard = fakeKeyboard();
  seedTwoEntriesWithCard();
  let containerRect = { x: 0, y: 91, width: 390, height: 719 };
  const mounted = await mountFocus({
    layout: iosLayout,
    keyboardRuntime: { platform: "ios", keyboard, windowObject: null, windowHeight: 844, screenHeight: 844 },
    measureRootInWindow: () => containerRect,
  });
  const root = hostNode(mounted.renderer, "qa-focus-screen");
  await layoutNode(root, 0, 719);
  expect(rootPaddingBottom(mounted.renderer)).toBe(0);

  // 键盘弹起 336px（screenY=508，已包含底部 34px Home Indicator）：
  // 因为外层已占 34px 底部安全区，根 paddingBottom 必须只补 336 - 34 = 302px，而不是 336px（避免多出 34px 空白）。
  await act(async () => { keyboard.emit("keyboardWillShow", { endCoordinates: { height: 336, screenY: 508 } }); });
  expect(rootPaddingBottom(mounted.renderer), "iOS 外层已留 34px 安全区时，paddingBottom 应为 336 - 34 = 302，只计一次安全区").toBe(302);

  // 场景 2：若外层 SafeAreaView 在键盘弹起后自己撤回 34px 安全区（容器扩到底边 844），再次 onLayout 测量 bottomGap=0，
  // 此时 paddingBottom 应自动变为完整 336px，不会让底栏沉进键盘 34px。
  containerRect = { x: 0, y: 91, width: 390, height: 753 };
  await layoutNode(root, 0, 753);
  expect(rootPaddingBottom(mounted.renderer), "外层撤回安全区后底边贴屏底，paddingBottom 恢复完整 336px").toBe(336);

  await act(async () => { keyboard.emit("keyboardWillHide", {}); });
  expect(rootPaddingBottom(mounted.renderer)).toBe(0);
  await act(async () => { mounted.renderer.unmount(); });

  // 场景 3：宿主通过 layout.safeAreaInsets.bottom=34 显式传入底部安全区（即使无 measureInWindow）也同样只计一次。
  resetHarness();
  const keyboard2 = fakeKeyboard();
  seedTwoEntriesWithCard();
  const mounted2 = await mountFocus({
    layout: { compact: true, platform: "ios", safeAreaInsets: { bottom: 34 } },
    keyboardRuntime: { platform: "ios", keyboard: keyboard2, windowObject: null, windowHeight: 844, screenHeight: 844 },
  });
  await layoutNode(hostNode(mounted2.renderer, "qa-focus-screen"), 0, 719);
  await act(async () => { keyboard2.emit("keyboardWillShow", { endCoordinates: { height: 336, screenY: 508 } }); });
  expect(rootPaddingBottom(mounted2.renderer), "layout.safeAreaInsets.bottom=34 只计一次安全区 -> 302px").toBe(302);
  await act(async () => { mounted2.renderer.unmount(); });
});
