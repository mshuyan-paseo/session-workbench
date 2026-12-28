import { act } from "react-test-renderer";
import { createElement as h } from "react";
import { beforeEach, expect, test, vi } from "vitest";
import { renderStructure, unmountStructure } from "../../scripts/ui-structure/structure-check";
import { harness, resetHarness } from "../../scripts/ui-structure/harness-state";
import { ChoiceCardSurface } from "../../client/choices/choice-card";
import { clearChoiceDraftsForAgent } from "../../client/choices/draft-store";
import { QaFocusScreen, useKeyboardInset } from "../../client/qa/qa-focus";
import { QA_CONTROL_RPC_NAME, deriveReview, type QaDoc, type QaTopic } from "../../shared/qa-contract";

/**
 * R163 结构/真实 Hook 回归（Vitest ui-structure，React 真实渲染 + rn/ui doubles；R193/REQ-96 迁移）：
 *  - 直接执行生产 useKeyboardInset：原生 iOS/Android 键盘避让已交宿主 SDK Modal 抽屉，hook 恒返回零避让、
 *    不再订阅公开 RN Keyboard/Dimensions、onLayout 不再记录原生几何（新原生契约）；
 *    移动 Web visualViewport resize+scroll 与根已等于 vv.height 不叠加路径逐字保留。
 *  - QaFocusScreen 实际渲染：qa-focus-scroll 已声明 keyboardShouldPersistTaps="handled" 与 keyboardDismissMode="interactive"，
 *    外层 qa-focus-screen 接线 onLayout 与 paddingBottom。
 *  - ChoiceCardSurface（Web）备注输入框与 text 模式纯文字回答输入框均把 onFocus/onBlur 接到 onInputFocus/onInputBlur。
 */
const theme = {
  colors: {
    surface0: "#ffffff", surface1: "#fafafa", surface2: "#f4f4f5",
    foreground: "#1a1a1e", foregroundMuted: "#71717a", accent: "#20744A", accentForeground: "#ffffff",
    border: "rgba(26, 26, 30, 0.063)", statusSuccess: "#3e704a", statusWarning: "#7b5d39", statusDanger: "#9d433b",
  },
  fontSize: { base: 14, sm: 12, lg: 16 },
} as any;
const compact = { compact: true, platform: "web" } as any;
const wide = { compact: false, platform: "web" } as any;
const host = { id: "host-r163", label: "Host R163" } as any;
const NOW = Date.now();

beforeEach(() => {
  resetHarness();
  clearChoiceDraftsForAgent("host-r163", "a1");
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
function fakeWebWindow(initialHeight = 844) {
  let viewportHeight = initialHeight;
  let offsetTop = 0;
  const vvListeners = new Map<string, Set<(event: any) => void>>();
  const winListeners = new Map<string, Set<(event: any) => void>>();
  const add = (map: Map<string, Set<(event: any) => void>>) => (type: string, fn: (event: any) => void) => {
    let set = map.get(type); if (!set) { set = new Set(); map.set(type, set); }
    set.add(fn);
  };
  const remove = (map: Map<string, Set<(event: any) => void>>) => (type: string, fn: (event: any) => void) => { map.get(type)?.delete(fn); };
  const win: any = {
    innerHeight: initialHeight,
    visualViewport: {
      get height() { return viewportHeight; },
      get offsetTop() { return offsetTop; },
      addEventListener: add(vvListeners),
      removeEventListener: remove(vvListeners),
    },
    addEventListener: add(winListeners),
    removeEventListener: remove(winListeners),
  };
  return {
    win,
    setViewport(height: number, offset = 0, event = "resize") {
      viewportHeight = height; offsetTop = offset;
      for (const fn of [...(vvListeners.get(event) ?? [])]) fn({ type: event });
    },
    listenerCounts() {
      const count = (map: Map<string, Set<(event: any) => void>>) => [...map.values()].reduce((n, set) => n + set.size, 0);
      return { vv: count(vvListeners), win: count(winListeners), types: [...vvListeners.keys()].sort() };
    },
  };
}
let latestHook: any = null;
function HookProbe({ runtime }: { runtime: any }) {
  latestHook = useKeyboardInset(runtime);
  return null;
}
const callLayout = async (height: number) => {
  await act(async () => { latestHook.onLayout({ nativeEvent: { layout: { x: 0, y: 0, width: 390, height } } }); });
};

test("R163/R169 hook iOS（R193 新原生契约）：键盘交宿主抽屉，恒返回零避让、不订阅公开 RN Keyboard；onLayout 不再记录原生几何，注入键盘事件无效", async () => {
  const keyboard = fakeKeyboard();
  const r = await renderStructure(h(HookProbe, { runtime: { platform: "ios", keyboard, windowObject: null } }));
  expect(latestHook).toMatchObject({ paddingBottom: 0, keyboardHeight: 0, active: false, alreadyAdjusted: false, source: "native", windowHeight: 0 });
  // 原生不再订阅任何 RN Keyboard 事件（零监听，无泄漏）。
  expect(keyboard.names()).toEqual([]);
  expect(keyboard.count()).toBe(0);
  await callLayout(844);
  // 原生 onLayout 为 no-op：containerHeight 不记录，几何字段保持零/null。
  expect(latestHook).toMatchObject({ paddingBottom: 0, containerHeight: 0, baselineHeight: null, chromeHeight: 0, pendingShrink: false });
  await act(async () => { keyboard.emit("keyboardWillShow", { endCoordinates: { height: 300 } }); });
  expect(latestHook).toMatchObject({ paddingBottom: 0, keyboardHeight: 0, active: false });
  await act(async () => { keyboard.emit("keyboardWillChangeFrame", { endCoordinates: { height: 336 } }); });
  expect(latestHook.paddingBottom).toBe(0);
  expect(latestHook.keyboardHeight).toBe(0);
  // 宿主收缩容器布局到达：原生根本不让位，仍恒零（alreadyAdjusted 不再由插件计算）。
  await callLayout(508);
  expect(latestHook).toMatchObject({ paddingBottom: 0, keyboardHeight: 0, active: false, alreadyAdjusted: false });
  await act(async () => { keyboard.emit("keyboardWillHide", {}); });
  expect(latestHook).toMatchObject({ paddingBottom: 0, keyboardHeight: 0, active: false });
  await callLayout(844);
  await act(async () => { keyboard.emit("keyboardWillShow", { endCoordinates: { height: 280 } }); });
  expect(latestHook.paddingBottom).toBe(0);
  await unmountStructure(r);
  expect(keyboard.count()).toBe(0);
});

test("R163/R169 hook Android（R193 新原生契约）：同样恒返回零避让、不订阅六事件；adjustResize 收缩布局与 DidShow/DidHide 均不改变零避让，卸载零监听", async () => {
  const keyboard = fakeKeyboard();
  const r = await renderStructure(h(HookProbe, { runtime: { platform: "android", keyboard, windowObject: null } }));
  expect(keyboard.names()).toEqual([]);
  expect(keyboard.count()).toBe(0);
  expect(latestHook).toMatchObject({ paddingBottom: 0, keyboardHeight: 0, active: false, source: "native" });
  await callLayout(844);
  await act(async () => { keyboard.emit("keyboardDidShow", { endCoordinates: { height: 300 } }); });
  expect(latestHook).toMatchObject({ paddingBottom: 0, keyboardHeight: 0, active: false });
  await callLayout(544);
  expect(latestHook).toMatchObject({ paddingBottom: 0, keyboardHeight: 0, active: false, alreadyAdjusted: false, containerHeight: 0 });
  await act(async () => { keyboard.emit("keyboardDidHide", {}); });
  expect(latestHook).toMatchObject({ paddingBottom: 0, keyboardHeight: 0, active: false });
  await unmountStructure(r);
  expect(keyboard.count()).toBe(0);
});

test("R163 hook Web visualViewport: resize 与 scroll 均更新真实遮挡 paddingBottom；根已等于 vv.height 时不叠加；收起归零", async () => {
  const web = fakeWebWindow(844);
  const r = await renderStructure(h(HookProbe, { runtime: { platform: "web", keyboard: null, windowObject: web.win } }));
  expect(latestHook).toMatchObject({ paddingBottom: 0, keyboardHeight: 0, active: false, source: "visualViewport" });
  expect(web.listenerCounts()).toEqual({ vv: 2, win: 1, types: ["resize", "scroll"] });
  await callLayout(844);
  await act(async () => { web.setViewport(544, 0, "resize"); });
  expect(latestHook).toMatchObject({ paddingBottom: 300, keyboardHeight: 300, active: true, alreadyAdjusted: false, source: "visualViewport" });
  // visualViewport scroll（offsetTop 变化）同样重算：遮挡 = 844 - (544 + 8) = 292。
  await act(async () => { web.setViewport(544, 8, "scroll"); });
  expect(latestHook.paddingBottom).toBe(292);
  expect(latestHook.keyboardHeight).toBe(292);
  // 根高度已经与 vv.height(544) 一致 → 不重复叠加 padding。
  await callLayout(544);
  expect(latestHook).toMatchObject({ paddingBottom: 0, keyboardHeight: 292, active: true, alreadyAdjusted: true });
  // 键盘收起：可视视口恢复全高 → 立即归零（含 40px 阈值以下）。
  await act(async () => { web.setViewport(804, 0, "resize"); });
  expect(latestHook).toMatchObject({ paddingBottom: 0, keyboardHeight: 0, active: false });
  await act(async () => { web.setViewport(844, 0, "resize"); });
  expect(latestHook.paddingBottom).toBe(0);
  await unmountStructure(r);
  expect(web.listenerCounts()).toEqual({ vv: 0, win: 0, types: ["resize", "scroll"] });
});

function topic(seq: number, over: Partial<QaTopic> = {}): QaTopic {
  return {
    topicId: `qa-${seq}`, seq, title: `事项 ${seq}`, createdAt: NOW - 1000, updatedAt: NOW - 1000 + seq,
    settledAt: null, revision: 1, unreadAssistant: true, awaiting: null, turnCount: 1, turnIds: [`t-${seq}`],
    lastAssistantTurnId: `t-${seq}`, cardBindings: [], ...over,
  };
}
function qaDoc(topics: QaTopic[]): QaDoc {
  const T = NOW + 10;
  const doc: QaDoc = {
    version: 1, agentId: "a1", revision: 3, nextSeq: Math.max(0, ...topics.map(t => t.seq)), archivedAt: null, updatedAt: T,
    review: { alertRevision: 1, pendingCount: 0, unreadCount: 0, actionableCount: 0, earliestExpiresAt: null, items: [] },
    topics: Object.fromEntries(topics.map(t => [t.topicId, t])),
  };
  doc.review = deriveReview(doc, T, doc.review.alertRevision);
  return doc;
}
function baseView(mode: "multi" | "text", over: Record<string, unknown> = {}) {
  return {
    cardId: `r163-${mode}`, title: "请确认发布窗口", hint: "请核对上方原文", mode, allowNote: true, groups: [],
    items: [
      { id: "opt-a", label: "今晚灰度", description: "小流量先观察" },
      ...(mode === "text" ? [{ id: "quick-a", label: "保持灰度", recommended: true, description: "沿用灰度节奏" }] : [{ id: "opt-b", label: "明天全量", defaultChecked: true }]),
    ],
    actions: [{ id: "confirm", label: mode === "text" ? "提交回答" : "确认并提交", kind: "primary", submitsSelections: true }],
    state: "awaiting", submission: null, resolved: null, createdAt: NOW, expiresAt: NOW + 600_000, ...over,
  } as any;
}

test("R163 ChoiceCardSurface: 备注 TextInput 与纯文字回答 TextInput 均转发 onInputFocus/onInputBlur（保留原有 multiline/可编辑/草稿能力）", async () => {
  for (const mode of ["multi", "text"] as const) {
    const onInputFocus = vi.fn();
    const onInputBlur = vi.fn();
    const r = await renderStructure(h(ChoiceCardSurface, {
      agentId: "a1", hostId: "host-r163", view: baseView(mode), interactive: true, testID: `r163-${mode}-card`, theme, layout: wide,
      onInputFocus, onInputBlur,
    }));
    const input = r.root.findAll((n: any) => n.type === "TextInput" && n.props?.accessibilityLabel === (mode === "text" ? "回答内容" : "补充说明"))[0];
    expect(input, `${mode} 输入框存在`).toBeTruthy();
    expect(input.props.multiline).toBe(true);
    expect(input.props.editable).toBe(true);
    expect(typeof input.props.onFocus).toBe("function");
    expect(typeof input.props.onBlur).toBe("function");
    await act(async () => { input.props.onFocus({}); });
    expect(onInputFocus, `${mode} 聚焦触发 onInputFocus`).toHaveBeenCalledTimes(1);
    await act(async () => { input.props.onBlur({}); });
    expect(onInputBlur, `${mode} 失焦触发 onInputBlur`).toHaveBeenCalledTimes(1);
    await unmountStructure(r);
  }
});

test("R163 QaFocusScreen: qa-focus-scroll 声明 keyboardShouldPersistTaps='handled' 与 keyboardDismissMode='interactive'；外层根接线 onLayout/paddingBottom", async () => {
  const blue = topic(1);
  harness.clientState.agents = [{ id: "a1", workspaceId: "w1", title: "会话", status: "idle", metadata: { "session-workbench-qa": qaDoc([blue]) } }] as any;
  harness.rpcImpls[QA_CONTROL_RPC_NAME] = async (input: any) => {
    if (input.action === "get_topic") {
      return {
        ok: true, topicMeta: blue, nextCursor: null, source: "archive", contextComplete: true,
        rounds: [{ turnId: "t-1", blocks: [{ kind: "text", role: "assistant", text: "R163 键盘滚动原文" }] }],
      };
    }
    return { ok: true };
  };
  const r = await renderStructure(h(QaFocusScreen, {
    agentId: "a1", topicId: "qa-1", params: { agentId: "a1", topicId: "qa-1" }, theme, layout: compact, host,
    navigation: { openAgent: () => {}, openWorkspace: () => {} }, openScreen: () => {},
  } as any));
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  const scroll = r.root.findAll((n: any) => n.props?.testID === "qa-focus-scroll" && typeof n.type === "string")[0];
  expect(scroll).toBeTruthy();
  expect(scroll.props.keyboardShouldPersistTaps).toBe("handled");
  expect(scroll.props.keyboardDismissMode).toBe("interactive");
  const root = r.root.findAll((n: any) => n.props?.testID === "qa-focus-screen" && n.type === "View")[0];
  expect(root).toBeTruthy();
  expect(typeof root.props.onLayout).toBe("function");
  const style = typeof root.props.style === "function" ? root.props.style({ pressed: false }) : root.props.style;
  const flat = Array.isArray(style) ? Object.assign({}, ...style.filter(Boolean)) : (style ?? {});
  expect(flat.paddingBottom).toBe(0);
  await unmountStructure(r);
});
