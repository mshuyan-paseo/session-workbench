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
 * R192 真实生效入口 QaCuratedFocusScreen 键盘避让 + 中间卡片聚焦滚入可视区回归锁。
 *
 * R193（REQ-96）设计变更迁移：原生 iOS/Android 键盘避让改由宿主 SDK Modal 底部抽屉负责，
 * useKeyboardInset 在原生恒返回零避让、不再订阅公开 RN Keyboard/Dimensions；移动 Web 的
 * visualViewport 路径逐字保留。旧原生 fakeKeyboard 几何断言迁移到 Web visualViewport 替身
 * （fakeViewportWindow）驱动——同一套 paddingBottom + 滚动跟随几何在 Web 路径仍然生效：
 *  - 0→336 键盘升起（及增高）即使 ScrollView 视口未再次 onLayout 也必须触发自动滚动；
 *  - overlay 场景根节点真实 paddingBottom 抬起底栏；宿主已收缩容器（根高==vv.height）时归零 alreadyAdjusted 不双倍顶起；
 *  - 聊天流中间卡片聚焦时按真实 y/height 精确 scrollTo（不是盲目 scrollToEnd），
 *    键盘激活时 contentContainerStyle.paddingBottom 增加可滚动余量，多行增高后继续把输入框留在可视区；
 *  - 底栏多行增高时当前聚焦追问框再次滚到底部，失焦/无焦点时不乱抢滚动。
 * Android 用例改为断言新原生契约：根 paddingBottom 恒 0、底栏为入口 Pressable（onPress、无 onChangeText）、无 KeyboardAvoidingView。
 */

const theme = {
  colors: {
    surface0: "#ffffff", surface1: "#fafafa", surface2: "#f4f4f5",
    foreground: "#1a1a1e", foregroundMuted: "#71717a", accent: "#20744A", accentForeground: "#ffffff",
    border: "rgba(26, 26, 30, 0.063)", statusSuccess: "#3e704a", statusWarning: "#7b5d39", statusDanger: "#9d433b",
  },
  fontSize: { base: 14, sm: 12, lg: 16 },
} as any;
const host = { id: "host-r192", label: "Host R192" } as any;
const NOW = Date.now();

beforeEach(() => {
  resetHarness();
  clearChoiceDraftsForAgent("host-r192", "a1");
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
    names() { return [...listeners.keys()].sort(); },
    count() { let total = 0; for (const set of listeners.values()) total += set.size; return total; },
  };
}

/**
 * R193 迁移：移动 Web visualViewport 替身。setKeyboard(h) 把 vv.height 收缩到 initial-h 并触发
 * resize/scroll（及 window resize）监听，复现旧原生 fakeKeyboard 的遮挡几何；listenerCount 用于卸载释放断言。
 */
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
const waitFrames = async () => { await act(async () => { await new Promise(resolve => setTimeout(resolve, 30)); }); };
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
const contentPaddingBottom = (renderer: ReactTestRenderer): number => {
  const scroll = hostNode(renderer, "qa-focus-scroll");
  return Number(flatStyle(scroll.props.contentContainerStyle).paddingBottom ?? 0);
};

async function layoutNode(node: any, y: number, height: number, width = 390) {
  await act(async () => {
    node.props.onLayout({ nativeEvent: { layout: { x: 0, y, width, height } } });
  });
}

interface ScrollCall { kind: "scrollTo" | "scrollToEnd"; x?: number; y?: number; animated?: boolean; }

async function mountFocus(keyboardRuntime?: any) {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  // R193 迁移：Platform.OS 必须与注入的 runtime.platform 一致——web 走 visualViewport 内联输入，
  // ios/android 走宿主抽屉入口（composerSheetEnabled 直接读 Platform.OS）。layout.platform 同步对齐。
  const platform = keyboardRuntime?.platform === "android" ? "android" : keyboardRuntime?.platform === "web" ? "web" : "ios";
  Platform.OS = platform;
  const calls: ScrollCall[] = [];
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(h(QaCuratedFocusScreen, {
      agentId: "a1", params: { agentId: "a1" }, theme, layout: { compact: true, platform }, host,
      navigation: { openAgent: () => {}, openWorkspace: () => {} }, openScreen: () => {},
      ...(keyboardRuntime ? { keyboardInsetRuntime: keyboardRuntime } : {}),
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

async function unmount(renderer: ReactTestRenderer) {
  await act(async () => { renderer.unmount(); });
}

function setupRpc(roundsByTopic: Record<string, any[]>, topics: QaTopic[]) {
  harness.rpcImpls[QA_CONTROL_RPC_NAME] = async (input: any) => {
    if (input.action === "get_topic") {
      return { ok: true, topicMeta: topics.find(t => t.topicId === input.topicId), rounds: roundsByTopic[input.topicId] ?? [], nextCursor: null, source: "archive", contextComplete: true };
    }
    return { ok: true };
  };
}

function pureUnreadScenario() {
  const t = topic(2, { title: "纯问答继续追问" });
  setAgent({ "session-workbench-qa": qaDoc([t]) });
  setupRpc({ "qa-2": [{ turnId: "t-2", blocks: [{ kind: "text", role: "assistant", text: "R192 长原文" }] }] }, [t]);
  return t;
}

test("R192 QaCuratedFocusScreen Web visualViewport（R193 迁移自 iOS 原生分支）：底栏聚焦后键盘 0→336 即使 ScrollView 未再次 onLayout 也自动滚到底部；根 paddingBottom 真实抬起底栏；宿主已收缩时不双倍顶起", async () => {
  const vp = fakeViewportWindow(844);
  pureUnreadScenario();
  const { renderer, calls } = await mountFocus({ platform: "web", windowObject: vp.win });
  const root = hostNode(renderer, "qa-focus-screen");
  const scroll = hostNode(renderer, "qa-focus-scroll");
  expect(root, "真实 QaCuratedFocusScreen 根节点已渲染").toBeTruthy();
  expect(scroll).toBeTruthy();
  // Web 路径订阅 visualViewport resize+scroll 与 window resize（共 3 个监听），不再订阅原生 RN Keyboard。
  expect(vp.listenerCount()).toBe(3);
  await layoutNode(root, 0, 844);
  await layoutNode(scroll, 0, 460);
  await act(async () => { scroll.props.onContentSizeChange(390, 1800); });
  expect(rootPaddingBottom(renderer)).toBe(0);
  const follow = hostNode(renderer, "qa-followup-input");
  expect(follow).toBeTruthy();
  await act(async () => { follow.props.onFocus({}); });
  await waitFrames();
  calls.length = 0;

  // 键盘 0→336：不触发 ScrollView onLayout；旧 curated 入口漏迁 keyboardHeight effect 时这里没有任何滚动。
  await act(async () => { vp.setKeyboard(336); });
  expect(rootPaddingBottom(renderer), "未收缩容器 overlay：根 paddingBottom=336 真实抬起底栏并收缩 ScrollView").toBe(336);
  await waitFrames();
  const afterShow = calls.filter(c => c.kind === "scrollTo");
  expect(afterShow.length, "键盘 0→336 联动自动滚动").toBeGreaterThan(0);
  expect(afterShow[afterShow.length - 1]).toMatchObject({ kind: "scrollTo", y: 1340, animated: true });

  // 键盘增高 336→380 也必须重新滚到底部，让最新内容仍紧贴底栏上方。
  calls.length = 0;
  await act(async () => { vp.setKeyboard(380); });
  expect(rootPaddingBottom(renderer)).toBe(380);
  await waitFrames();
  expect(calls.filter(c => c.kind === "scrollTo").length, "键盘增高再次触发自动滚动").toBeGreaterThan(0);

  // 宿主/移动浏览器已按 380 的键盘把根从 844 收缩到 464（根高==vv.height）：alreadyAdjusted 生效，paddingBottom 归零不双倍顶起。
  await layoutNode(root, 0, 464);
  expect(rootPaddingBottom(renderer), "宿主已收缩量覆盖键盘 380 时 paddingBottom=0，不双倍顶起").toBe(0);
  await act(async () => { vp.setKeyboard(0); });
  expect(rootPaddingBottom(renderer)).toBe(0);
  await unmount(renderer);
  expect(vp.listenerCount()).toBe(0);
});

test("R192 QaCuratedFocusScreen Android 新原生契约（R193/REQ-96）：键盘交宿主抽屉，根 paddingBottom 恒 0、不订阅 RN Keyboard；底栏为入口 Pressable（onPress、无 onChangeText）；无 KeyboardAvoidingView；Web 等价几何 300/544 仍生效", async () => {
  const keyboard = fakeKeyboard();
  pureUnreadScenario();
  const { renderer } = await mountFocus({ platform: "android", keyboard, windowObject: null, windowHeight: 844, screenHeight: 844 });
  const root = hostNode(renderer, "qa-focus-screen");
  const scroll = hostNode(renderer, "qa-focus-scroll");
  await layoutNode(root, 0, 844);
  await layoutNode(scroll, 0, 460);
  await act(async () => { scroll.props.onContentSizeChange(390, 1800); });
  // 原生不再订阅公开 RN Keyboard：注入通道零监听，事件到达也不抬起根。
  expect(keyboard.names()).toEqual([]);
  expect(keyboard.count()).toBe(0);
  const entry = hostNode(renderer, "qa-followup-input");
  expect(entry, "底栏入口节点保留原 testID").toBeTruthy();
  expect(typeof entry.props.onPress, "原生底栏输入区必须是入口 Pressable").toBe("function");
  expect(entry.props.onChangeText, "原生底栏不再直接键入").toBeUndefined();
  expect(entry.props.onFocus, "原生入口不再是内联输入框").toBeUndefined();
  expect(renderer.root.findAll((n: any) => n.type === "KeyboardAvoidingView" || n.props?.testID === "qa-focus-keyboard-avoider")).toHaveLength(0);
  expect(rootPaddingBottom(renderer)).toBe(0);
  await act(async () => { keyboard.emit("keyboardDidShow", { endCoordinates: { height: 300, screenY: 544 } }); });
  expect(rootPaddingBottom(renderer), "原生键盘事件到达根仍恒 0（宿主抽屉负责避让）").toBe(0);
  // adjustResize 宿主把根缩到 544：原生根本就不补 padding，仍恒 0。
  await layoutNode(root, 0, 544);
  expect(rootPaddingBottom(renderer)).toBe(0);
  // 入口点按打开 SDK Modal 底部抽屉，抽屉内出现 TextInput（键盘定位交宿主）。
  await act(async () => { entry.props.onPress(); await flush(); });
  expect(hostNode(renderer, "qa-followup-sheet-input"), "点按入口后抽屉内出现 TextInput").toBeTruthy();
  expect(renderer.root.findAll((n: any) => n.type === "Modal").length, "抽屉必须是 SDK Modal").toBeGreaterThan(0);
  await unmount(renderer);
  expect(keyboard.count()).toBe(0);

  // Web 等价几何（保留旧 Android 300/544 覆盖）：visualViewport 遮挡 300 → paddingBottom=300；宿主收缩到 544（==vv.height）→ 归零不双倍。
  const vp = fakeViewportWindow(844);
  const web = await mountFocus({ platform: "web", windowObject: vp.win });
  const webRoot = hostNode(web.renderer, "qa-focus-screen");
  const webScroll = hostNode(web.renderer, "qa-focus-scroll");
  await layoutNode(webRoot, 0, 844);
  await layoutNode(webScroll, 0, 460);
  await act(async () => { webScroll.props.onContentSizeChange(390, 1800); });
  await act(async () => { vp.setKeyboard(300); });
  expect(rootPaddingBottom(web.renderer), "Web 遮挡 300 → paddingBottom=300").toBe(300);
  await layoutNode(webRoot, 0, 544);
  expect(rootPaddingBottom(web.renderer), "宿主已收缩 300 后 paddingBottom=0").toBe(0);
  await unmount(web.renderer);
  expect(vp.listenerCount()).toBe(0);
});

function middleCardScenario(mode: "multi" | "text") {
  const cMid = card("c-11", {
    title: "聊天记录中段卡片", mode: "multi", allowNote: true,
  });
  const cText = card("c-12", {
    title: "中段文字问答", mode: "text", allowNote: false,
    items: [{ id: "quick-1", label: "快捷推荐 A", recommended: true }],
    actions: [{ id: "submit", label: "提交回答", kind: "primary", submitsSelections: true }],
  });
  const t1 = topic(1, { title: "待确认带中间卡", awaiting: { cardIds: ["c-11", "c-12"], expiresAt: NOW + 600_000 }, cardBindings: [
    { cardId: "c-11", callId: "call-1", turnId: "t-1", attachedAt: NOW },
    { cardId: "c-12", callId: "call-2", turnId: "t-1", attachedAt: NOW },
  ] });
  const t2 = topic(2, { title: "后续长对话", unreadAssistant: true });
  const topics = [t1, t2];
  setAgent({ "session-workbench-qa": qaDoc(topics), [CHOICES_METADATA_KEY]: choicesDoc([cMid, cText]) });
  setupRpc({
    "qa-1": [{ turnId: "t-1", blocks: [{ kind: "text", role: "assistant", text: "R192 中间卡片前文" }] }],
    "qa-2": [{ turnId: "t-2", blocks: [{ kind: "text", role: "assistant", text: "R192 后续长文" }] }],
  }, topics);
  return mode === "multi" ? cMid : cText;
}

test("R192 QaCuratedFocusScreen 中间卡片输入框（Web visualViewport，R193 迁移）：聚焦按真实卡片 y/height 精确 scrollTo（绝非盲目 scrollToEnd），键盘激活留足底部可滚动余量，多行增高继续跟随；失焦与无焦点不乱抢滚动", async () => {
  for (const mode of ["multi", "text"] as const) {
    resetHarness();
    clearChoiceDraftsForAgent("host-r192", "a1");
    const vp = fakeViewportWindow(844);
    middleCardScenario(mode);
    const { renderer, calls } = await mountFocus({ platform: "web", windowObject: vp.win });
    const root = hostNode(renderer, "qa-focus-screen");
    const scroll = hostNode(renderer, "qa-focus-scroll");
    expect(root).toBeTruthy();
    expect(scroll).toBeTruthy();
    await layoutNode(root, 0, 844);
    await layoutNode(scroll, 0, 460);
    await act(async () => { scroll.props.onContentSizeChange(390, 1400); });
    // 真实布局：qa-1 在 y=60；首卡相对 entry y=420/h=220 → 绝对 y=480..700；qa-2 在下方撑开长历史。
    const entry1 = hostNode(renderer, "qa-entry-qa-1");
    const entry2 = hostNode(renderer, "qa-entry-qa-2");
    const cardMid = hostNode(renderer, "qa-focus-choices-c-11");
    const cardText = hostNode(renderer, "qa-focus-choices-c-12");
    expect(entry1 && entry2 && cardMid && cardText).toBeTruthy();
    await layoutNode(entry1, 60, 700);
    await layoutNode(entry2, 780, 600);
    await layoutNode(cardMid, 420, 220);
    await layoutNode(cardText, 500, 160);
    await act(async () => {
      scroll.props.onScroll({ nativeEvent: { contentOffset: { x: 0, y: 100 }, contentSize: { width: 390, height: 1400 }, layoutMeasurement: { width: 390, height: 460 } } });
    });
    const label = mode === "multi" ? "补充说明" : "回答内容";
    const inputs = allByLabel(renderer, label);
    expect(inputs.length).toBeGreaterThanOrEqual(1);
    await act(async () => { inputs[0]!.props.onFocus({}); });
    await waitFrames();
    let scrollTos = calls.filter(c => c.kind === "scrollTo");
    expect(calls.some(c => c.kind === "scrollToEnd"), "中间卡片不得用盲目 scrollToEnd 把输入框顶出视口").toBe(false);
    expect(scrollTos.length, `${mode} 卡片聚焦触发精确 scrollTo`).toBeGreaterThan(0);
    // multi 补充说明卡：绝对底 60+420+220=700 → y=700-460+12=252；
    // text 回答内容卡：绝对底 60+500+160=720 → y=720-460+12=272（当前偏移 100 时卡片底部均被裁）。
    const expectedFocusY = mode === "multi" ? 252 : 272;
    const focusedCard = mode === "multi" ? cardMid : cardText;
    const focusedCardY = mode === "multi" ? 420 : 500;
    const focusedCardHeight = mode === "multi" ? 220 : 160;
    expect(scrollTos[scrollTos.length - 1]).toMatchObject({ kind: "scrollTo", x: 0, y: expectedFocusY, animated: true });
    expect(contentPaddingBottom(renderer), "键盘未弹起时不预留卡片余量").toBe(28);
    // 键盘随后弹起 0→336：当前聚焦中间卡片，仍需再次校正滚动并预留底部余量。
    calls.length = 0;
    await act(async () => { vp.setKeyboard(336); });
    expect(rootPaddingBottom(renderer)).toBe(336);
    await waitFrames();
    scrollTos = calls.filter(c => c.kind === "scrollTo");
    expect(scrollTos.length, "键盘 0→336 对聚焦中间卡片再次触发精确滚动").toBeGreaterThan(0);
    expect(scrollTos[scrollTos.length - 1]).toMatchObject({ kind: "scrollTo", x: 0, y: expectedFocusY, animated: true });
    expect(contentPaddingBottom(renderer), "键盘激活聚焦卡片时 paddingBottom=基础28+键盘高336 可滚动余量").toBe(364);
    expect(hostNode(renderer, "qa-focus-toolbar")).toBeTruthy();

    // 卡片内输入框多行增高：真实 onLayout 高度 +80，底边下移 80，必须再次精确滚动到新底边 -460+12。
    calls.length = 0;
    await act(async () => {
      scroll.props.onScroll({ nativeEvent: { contentOffset: { x: 0, y: expectedFocusY }, contentSize: { width: 390, height: 1400 }, layoutMeasurement: { width: 390, height: 460 } } });
    });
    await layoutNode(focusedCard, focusedCardY, focusedCardHeight + 80);
    await waitFrames();
    scrollTos = calls.filter(c => c.kind === "scrollTo");
    expect(scrollTos.length, "聚焦卡片输入框多行增高触发再次滚动").toBeGreaterThan(0);
    expect(scrollTos[scrollTos.length - 1]).toMatchObject({ kind: "scrollTo", x: 0, y: expectedFocusY + 80, animated: true });

    // 失焦后卡片高度变化或键盘帧变化不得再抢滚动。
    await act(async () => { inputs[0]!.props.onBlur({}); });
    calls.length = 0;
    await layoutNode(focusedCard, focusedCardY, focusedCardHeight + 140);
    await act(async () => { vp.setKeyboard(380); });
    await waitFrames();
    expect(calls.length, "失焦后卡片增高/键盘变化不抢滚动").toBe(0);
    expect(contentPaddingBottom(renderer), "失焦后卡片余量撤销").toBe(28);
    await unmount(renderer);
    expect(vp.listenerCount()).toBe(0);
  }
});

test("R192 QaCuratedFocusScreen 底栏追问多行增高（Web visualViewport，R193 迁移）：聚焦时再次滚到底部；失焦后增高不乱抢；文本输入 onChangeText 仍正常更新草稿", async () => {
  const vp = fakeViewportWindow(844);
  pureUnreadScenario();
  const { renderer, calls } = await mountFocus({ platform: "web", windowObject: vp.win });
  const root = hostNode(renderer, "qa-focus-screen");
  const scroll = hostNode(renderer, "qa-focus-scroll");
  await layoutNode(root, 0, 844);
  await layoutNode(scroll, 0, 460);
  await act(async () => { scroll.props.onContentSizeChange(390, 1800); });
  const follow = () => hostNode(renderer, "qa-followup-input");
  await act(async () => { follow().props.onFocus({}); });
  await act(async () => { vp.setKeyboard(336); });
  await waitFrames();
  await act(async () => { follow().props.onChangeText("第一行\n第二行\n第三行"); await flush(); });
  // 旧输入框初始内容高度 44（仅记录基准，不触发）；随后多行增高到 96 才触发跟随。
  await act(async () => { follow().props.onContentSizeChange(300, 44); });
  calls.length = 0;
  await act(async () => { follow().props.onContentSizeChange(300, 96); });
  await waitFrames();
  const growCalls = calls.filter(c => c.kind === "scrollTo");
  expect(growCalls.length, "底栏聚焦多行增高触发自动滚到底部").toBeGreaterThan(0);
  expect(growCalls[growCalls.length - 1]).toMatchObject({ kind: "scrollTo", x: 0, y: 1340, animated: true });
  expect(follow().props.value).toBe("第一行\n第二行\n第三行");
  await act(async () => { follow().props.onBlur({}); });
  calls.length = 0;
  await act(async () => { follow().props.onContentSizeChange(300, 150); });
  await waitFrames();
  expect(calls.length, "底栏失焦后多行增高不抢滚动").toBe(0);
  await unmount(renderer);
  expect(vp.listenerCount()).toBe(0);
});
