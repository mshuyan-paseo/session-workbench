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
 * R192 独立终审 2 项必修回归锁（R193/REQ-96 设计变更迁移）：
 *  - 必修 1：原文异步到达或上方内容增高把已聚焦的卡片输入框整体推到键盘下方时，
 *    只要输入框仍聚焦且键盘弹起，必须重新滚回可见；用户正在手动滚动（拖拽/滚轮）时绝不抢滚动。
 *    迁移到移动 Web visualViewport 路径（fakeViewportWindow）驱动——同一套滚动跟随几何在 Web 仍生效。
 *  - 必修 2：旧 iOS 底部安全区只计一次的原生 measureInWindow/safeAreaInsets 机制已随 R193 移除
 *    （原生键盘/安全区交宿主 SDK Modal 抽屉）。改为断言 Web 不双倍顶起不变量（根高已等于 vv.height →
 *    paddingBottom 0），并补充原生新契约：根 paddingBottom 在键盘弹起时恒 0（安全区由宿主负责）。
 */

const theme = {
  colors: {
    surface0: "#ffffff", surface1: "#fafafa", surface2: "#f4f4f5",
    foreground: "#1a1a1e", foregroundMuted: "#71717a", accent: "#20744A", accentForeground: "#ffffff",
    border: "rgba(26, 26, 30, 0.063)", statusSuccess: "#3e704a", statusWarning: "#7b5d39", statusDanger: "#9d433b",
  },
  fontSize: { base: 14, sm: 12, lg: 16 },
} as any;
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

/** R193 迁移：移动 Web visualViewport 替身（setKeyboard 收缩 vv.height 并触发 resize/scroll；listenerCount 供卸载释放断言）。 */
function fakeViewportWindow(initial = 844) {
  const vvListeners = new Set<(event?: any) => void>();
  const winListeners = new Set<(event?: any) => void>();
  const vv = {
    height: initial,
    offsetTop: 0,
    addEventListener: (_t: string, fn: (event?: any) => void) => { vvListeners.add(fn); },
    removeEventListener: (_t: string, fn: (event?: any) => void) => { vvListeners.delete(fn); },
  };
  const win = {
    innerHeight: initial,
    visualViewport: vv,
    addEventListener: (_t: string, fn: (event?: any) => void) => { winListeners.add(fn); },
    removeEventListener: (_t: string, fn: (event?: any) => void) => { winListeners.delete(fn); },
  };
  return {
    win,
    setKeyboard(h: number) {
      vv.height = initial - h;
      for (const fn of [...vvListeners]) fn();
      for (const fn of [...winListeners]) fn();
    },
    listenerCount: () => vvListeners.size + winListeners.size,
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
} = {}) {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  // R193 迁移：Platform.OS 与注入 runtime.platform 对齐（web 走 visualViewport 内联输入；ios/android 走宿主抽屉入口）。
  const platform = options.keyboardRuntime?.platform === "android" ? "android" : options.keyboardRuntime?.platform === "web" ? "web" : "ios";
  Platform.OS = platform;
  const calls: ScrollCall[] = [];
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(h(QaCuratedFocusScreen, {
      agentId: "a1", params: { agentId: "a1" }, theme, layout: options.layout ?? { compact: true, platform }, host,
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

test("R192 必修 1（Web visualViewport，R193 迁移）：原文异步到达或上方内容增高把已聚焦卡片整体推到键盘下方时自动重滚回可见；用户手动滚动期间绝不抢滚动", async () => {
  const vp = fakeViewportWindow(844);
  seedTwoEntriesWithCard();
  const { renderer, calls } = await mountFocus({
    keyboardRuntime: { platform: "web", windowObject: vp.win },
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
  await act(async () => { vp.setKeyboard(336); });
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
  expect(vp.listenerCount()).toBe(0);
});

test("R192 必修 2（R193 迁移）：Web 根高已等于 vv.height 时不双倍顶起（alreadyAdjusted→0）；原生安全区/键盘交宿主抽屉，根 paddingBottom 恒 0", async () => {
  // Web 不双倍顶起不变量：键盘弹起 336 时根未收缩 → 补 336；宿主/浏览器已把根收缩到 508（==vv.height 844-336）→ 归零不重复叠加。
  const vp = fakeViewportWindow(844);
  seedTwoEntriesWithCard();
  const mounted = await mountFocus({
    keyboardRuntime: { platform: "web", windowObject: vp.win },
  });
  const root = hostNode(mounted.renderer, "qa-focus-screen");
  await layoutNode(root, 0, 844);
  expect(rootPaddingBottom(mounted.renderer)).toBe(0);

  await act(async () => { vp.setKeyboard(336); });
  expect(rootPaddingBottom(mounted.renderer), "根未收缩时按真实遮挡补 336").toBe(336);

  // 根高度已经与 vv.height(508) 一致 → 布局已自行收缩，不再重复叠加 padding（不双倍顶起）。
  await layoutNode(root, 0, 508);
  expect(rootPaddingBottom(mounted.renderer), "根高已等于 vv.height 时 paddingBottom=0，不双倍顶起").toBe(0);

  // 键盘收起：可视视口恢复全高 → 立即归零。
  await act(async () => { vp.setKeyboard(0); });
  expect(rootPaddingBottom(mounted.renderer)).toBe(0);
  await act(async () => { mounted.renderer.unmount(); });
  expect(vp.listenerCount()).toBe(0);

  // 原生新契约：底部安全区与键盘避让均由宿主 SDK Modal 抽屉负责，插件根不再让位——
  // 即使注入真实键盘事件与收缩布局，根 paddingBottom 仍恒 0，且不订阅公开 RN Keyboard。
  resetHarness();
  seedTwoEntriesWithCard();
  const keyboard = fakeKeyboard();
  const native = await mountFocus({
    keyboardRuntime: { platform: "ios", keyboard, windowObject: null, windowHeight: 844, screenHeight: 844 },
  });
  const nativeRoot = hostNode(native.renderer, "qa-focus-screen");
  await layoutNode(nativeRoot, 0, 719);
  expect(rootPaddingBottom(native.renderer)).toBe(0);
  expect(keyboard.count()).toBe(0);
  await act(async () => { keyboard.emit("keyboardWillShow", { endCoordinates: { height: 336, screenY: 508 } }); });
  expect(rootPaddingBottom(native.renderer), "原生安全区/键盘交宿主，根 paddingBottom 恒 0").toBe(0);
  await layoutNode(nativeRoot, 0, 508);
  expect(rootPaddingBottom(native.renderer)).toBe(0);
  await act(async () => { native.renderer.unmount(); });
  expect(keyboard.count()).toBe(0);
});
