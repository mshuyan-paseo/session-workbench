import { act } from "react-test-renderer";
import { createElement as h } from "react";
import { expect, test } from "vitest";
import { renderStructure, unmountStructure } from "../../scripts/ui-structure/structure-check";
import { useKeyboardInset } from "../../client/qa/qa-focus";

/**
 * R2 真实 Hook 回归（Vitest ui-structure，React 真实渲染 + 注入 fake Keyboard/Dimensions 通道；R193/REQ-96 迁移）。
 *
 * 旧 F-02（Dimensions resize 重算基准）、F-03（Android adjustResize pre-shrink 保留基准/超时收敛）、
 * S-02（willHide 后尾随离屏 frame 去重）都是原生专用机制，已随 R193 清理：原生 iOS/Android 键盘避让交宿主
 * SDK Modal 抽屉，useKeyboardInset 恒返回零避让、不订阅公开 RN Keyboard/Dimensions、onLayout 不再记录原生几何。
 * 本文件改为：
 *  - 原生新契约：恒零避让，注入的 keyboard/Dimensions/onLayout 全部无效，零监听无泄漏；
 *  - 在仍然生效的移动 Web visualViewport 路径上保留等价覆盖：旋转/改窗后按真实遮挡补 padding（F-02 等价）、
 *    根高已等于 vv.height 时 alreadyAdjusted 不双倍顶起（F-03 等价）、40px 阈值以下不误抬（超时收敛等价）、
 *    收起后尾随全高 frame 不重激活、真实再遮挡仍抬起（S-02 等价）。
 */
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
function fakeWindowResize(initialHeight: number) {
  let height = initialHeight;
  let listener: ((height: number) => void) | null = null;
  let subscriptions = 0;
  return {
    subscribe(fn: (height: number) => void) {
      listener = fn;
      subscriptions += 1;
      return () => { subscriptions -= 1; if (listener === fn) listener = null; };
    },
    resize(nextHeight: number) { height = nextHeight; listener?.(height); },
    get height() { return height; },
    get activeSubscriptions() { return subscriptions; },
  };
}
/**
 * R193 迁移：移动 Web visualViewport 替身。setKeyboard(h) 把 vv.height 收缩到 initial-h 并触发 resize/scroll
 * （及 window resize）；rotate(nextInner, keyboardH) 同步改变 window.innerHeight 与 vv.height（保持遮挡 keyboardH），
 * 用于在 Web 路径复现旋转/改窗几何；listenerCount 供卸载释放断言。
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
  const fire = () => { for (const fn of [...vvListeners]) fn(); for (const fn of [...winListeners]) fn(); };
  return {
    win,
    setKeyboard(h: number) { vv.height = initial - h; fire(); },
    rotate(nextInner: number, keyboardH: number) { win.innerHeight = nextInner; vv.height = nextInner - keyboardH; fire(); },
    listenerCount: () => vvListeners.size + winListeners.size,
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

test("R2 hook F-02（R193 迁移）：原生恒零、不订阅 Dimensions/Keyboard，注入 resize/键盘无效；Web 旋转/改窗等价仍按真实遮挡补 padding，宿主收缩才归零", async () => {
  // 原生新契约：不订阅 Dimensions（onWindowResize）与 RN Keyboard，注入事件全部无效。
  const keyboard = fakeKeyboard();
  const win = fakeWindowResize(844);
  const r = await renderStructure(h(HookProbe, {
    runtime: { platform: "ios", keyboard, windowObject: null, windowHeight: 844, onWindowResize: win.subscribe },
  }));
  expect(win.activeSubscriptions).toBe(0);
  expect(keyboard.names()).toEqual([]);
  expect(latestHook).toMatchObject({ windowHeight: 0, paddingBottom: 0, keyboardHeight: 0, baselineHeight: null, chromeHeight: 0 });
  await callLayout(844);
  expect(latestHook).toMatchObject({ containerHeight: 0, paddingBottom: 0 });
  await act(async () => { keyboard.emit("keyboardWillShow", { endCoordinates: { height: 300, screenY: 544 } }); });
  expect(latestHook).toMatchObject({ keyboardHeight: 0, paddingBottom: 0 });
  // 旋转 Dimensions 事件到达：原生无订阅，hook 不受影响仍恒零。
  await act(async () => { win.resize(390); });
  expect(latestHook).toMatchObject({ windowHeight: 0, paddingBottom: 0, keyboardHeight: 0 });
  await unmountStructure(r);
  expect(win.activeSubscriptions).toBe(0);
  expect(keyboard.count()).toBe(0);

  // Web 旋转等价：竖屏 844 键盘 300 → 补 300；旋转到横屏窗口 390（键盘仍 300，vv.height=90）仍按真实遮挡补 300；
  // 横屏容器 onLayout=390（未收缩）仍是 overlay 补 300；宿主真正收缩到 90（==vv.height）才 alreadyAdjusted 归零。
  const vp = fakeViewportWindow(844);
  const rw = await renderStructure(h(HookProbe, { runtime: { platform: "web", keyboard: null, windowObject: vp.win } }));
  await callLayout(844);
  await act(async () => { vp.setKeyboard(300); });
  expect(latestHook).toMatchObject({ paddingBottom: 300, keyboardHeight: 300, alreadyAdjusted: false });
  await act(async () => { vp.rotate(390, 300); });
  expect(latestHook).toMatchObject({ windowHeight: 390, keyboardHeight: 300, paddingBottom: 300, alreadyAdjusted: false });
  await callLayout(390);
  expect(latestHook).toMatchObject({ paddingBottom: 300, keyboardHeight: 300, alreadyAdjusted: false });
  await callLayout(90);
  expect(latestHook).toMatchObject({ paddingBottom: 0, keyboardHeight: 300, alreadyAdjusted: true });
  await unmountStructure(rw);
  expect(vp.listenerCount()).toBe(0);

  // Web 小窗 600 → 大窗 844（无键盘）：遮挡始终 0，改窗不误抬。
  const vpSmall = fakeViewportWindow(600);
  const rSmall = await renderStructure(h(HookProbe, { runtime: { platform: "web", keyboard: null, windowObject: vpSmall.win } }));
  await callLayout(550);
  expect(latestHook).toMatchObject({ paddingBottom: 0, keyboardHeight: 0 });
  await act(async () => { vpSmall.rotate(844, 0); });
  expect(latestHook).toMatchObject({ windowHeight: 844, paddingBottom: 0, keyboardHeight: 0 });
  await unmountStructure(rSmall);
  expect(vpSmall.listenerCount()).toBe(0);
});

test("R2 hook F-03（R193 迁移）：原生恒零、无 pre-shrink 基准保留，onLayout 收缩与 keyboardDidShow/DidHide 均无效；Web 根高==vv.height 时 alreadyAdjusted 不双倍顶起", async () => {
  // 原生新契约：无 pre-shrink 机制，onLayout 不记录几何，键盘事件无效。
  const keyboard = fakeKeyboard();
  const win = fakeWindowResize(844);
  const r = await renderStructure(h(HookProbe, {
    runtime: { platform: "android", keyboard, windowObject: null, windowHeight: 844, onWindowResize: win.subscribe },
  }));
  expect(keyboard.names()).toEqual([]);
  await callLayout(844);
  expect(latestHook).toMatchObject({ containerHeight: 0, baselineHeight: null, pendingShrink: false, paddingBottom: 0 });
  // adjustResize 的 onLayout 先到（844→544）：原生不记录、不保留基准、不 pending。
  await callLayout(544);
  expect(latestHook).toMatchObject({ containerHeight: 0, baselineHeight: null, pendingShrink: false, paddingBottom: 0, keyboardHeight: 0 });
  // 随后 keyboardDidShow(300) 到达：原生仍恒零（宿主抽屉负责）。
  await act(async () => { keyboard.emit("keyboardDidShow", { endCoordinates: { height: 300, screenY: 544 } }); });
  expect(latestHook).toMatchObject({ paddingBottom: 0, inset: 0, keyboardHeight: 0, active: false, source: "native" });
  await act(async () => { keyboard.emit("keyboardDidHide", {}); });
  expect(latestHook).toMatchObject({ paddingBottom: 0, keyboardHeight: 0, active: false });
  // 经典顺序同样无效。
  await callLayout(844);
  await act(async () => { keyboard.emit("keyboardDidShow", { endCoordinates: { height: 300, screenY: 544 } }); });
  expect(latestHook).toMatchObject({ paddingBottom: 0, keyboardHeight: 0, active: false });
  await callLayout(544);
  expect(latestHook).toMatchObject({ paddingBottom: 0, inset: 0, keyboardHeight: 0, active: false });
  await unmountStructure(r);
  expect(keyboard.count()).toBe(0);

  // Web 不双倍顶起等价：键盘 300 → 补 300；宿主把根收缩到 544（==vv.height 844-300）→ alreadyAdjusted 归零。
  const vp = fakeViewportWindow(844);
  const rw = await renderStructure(h(HookProbe, { runtime: { platform: "web", keyboard: null, windowObject: vp.win } }));
  await callLayout(844);
  await act(async () => { vp.setKeyboard(300); });
  expect(latestHook).toMatchObject({ paddingBottom: 300, keyboardHeight: 300, active: true, alreadyAdjusted: false });
  await callLayout(544);
  expect(latestHook).toMatchObject({ paddingBottom: 0, inset: 0, keyboardHeight: 300, active: true, alreadyAdjusted: true });
  await act(async () => { vp.setKeyboard(0); });
  expect(latestHook).toMatchObject({ paddingBottom: 0, keyboardHeight: 0, active: false });
  await unmountStructure(rw);
  expect(vp.listenerCount()).toBe(0);
});

test("R2 hook F-03 超时收敛（R193 迁移）：原生无 pending 滞留，可疑收缩布局恒零、等待后仍零；Web 40px 阈值以下遮挡不误抬", async () => {
  // 原生新契约：pre-shrink 超时收敛机制已移除——无 pending 状态，收缩布局与等待都不产生避让。
  const keyboard = fakeKeyboard();
  const win = fakeWindowResize(844);
  const r = await renderStructure(h(HookProbe, {
    runtime: { platform: "android", keyboard, windowObject: null, windowHeight: 844, onWindowResize: win.subscribe, preShrinkWindowMs: 40 },
  }));
  await callLayout(844);
  await callLayout(544);
  expect(latestHook).toMatchObject({ baselineHeight: null, pendingShrink: false, paddingBottom: 0, containerHeight: 0 });
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 90)); });
  expect(latestHook).toMatchObject({ containerHeight: 0, baselineHeight: null, pendingShrink: false, chromeHeight: 0, paddingBottom: 0 });
  await unmountStructure(r);
  expect(keyboard.count()).toBe(0);

  // Web 阈值等价：遮挡 30px（<=40）不生效，绝不因小幅视口变化误抬；收起归零。
  const vp = fakeViewportWindow(844);
  const rw = await renderStructure(h(HookProbe, { runtime: { platform: "web", keyboard: null, windowObject: vp.win } }));
  await callLayout(844);
  await act(async () => { vp.setKeyboard(30); });
  expect(latestHook).toMatchObject({ paddingBottom: 0, keyboardHeight: 0, active: false });
  await act(async () => { vp.setKeyboard(0); });
  expect(latestHook).toMatchObject({ paddingBottom: 0, keyboardHeight: 0, active: false });
  await unmountStructure(rw);
  expect(vp.listenerCount()).toBe(0);
});

test("R2 hook S-02（R193 迁移）：原生恒零，willHide 后尾随离屏/在屏 frame 均无效；Web 收起后尾随全高 frame 不重激活、真实再遮挡仍抬起", async () => {
  // 原生新契约：所有键盘 frame 事件无效，恒零。
  const keyboard = fakeKeyboard();
  const win = fakeWindowResize(844);
  const r = await renderStructure(h(HookProbe, {
    runtime: { platform: "ios", keyboard, windowObject: null, windowHeight: 844, onWindowResize: win.subscribe },
  }));
  await callLayout(844);
  await act(async () => { keyboard.emit("keyboardWillShow", { endCoordinates: { height: 300, screenY: 544 } }); });
  expect(latestHook).toMatchObject({ paddingBottom: 0, keyboardHeight: 0, active: false });
  await act(async () => { keyboard.emit("keyboardWillHide", { endCoordinates: { height: 336, screenY: 844 } }); });
  expect(latestHook).toMatchObject({ paddingBottom: 0, keyboardHeight: 0, active: false });
  await act(async () => { keyboard.emit("keyboardWillChangeFrame", { endCoordinates: { height: 336, screenY: 844 } }); });
  expect(latestHook).toMatchObject({ paddingBottom: 0, inset: 0, keyboardHeight: 0, active: false });
  await act(async () => { keyboard.emit("keyboardWillChangeFrame", { endCoordinates: { height: 336, screenY: 508 } }); });
  expect(latestHook).toMatchObject({ paddingBottom: 0, keyboardHeight: 0, active: false });
  await act(async () => { keyboard.emit("keyboardWillHide", {}); });
  expect(latestHook).toMatchObject({ paddingBottom: 0, keyboardHeight: 0, active: false });
  await unmountStructure(r);
  expect(keyboard.count()).toBe(0);

  // Web 等价：键盘 300 → 补 300；收起 → 0；尾随全高 resize（vv.height 恢复 844）不重激活；真实再遮挡 336 仍抬起；再收起归零。
  const vp = fakeViewportWindow(844);
  const rw = await renderStructure(h(HookProbe, { runtime: { platform: "web", keyboard: null, windowObject: vp.win } }));
  await callLayout(844);
  await act(async () => { vp.setKeyboard(300); });
  expect(latestHook).toMatchObject({ paddingBottom: 300, keyboardHeight: 300, active: true });
  await act(async () => { vp.setKeyboard(0); });
  expect(latestHook).toMatchObject({ paddingBottom: 0, keyboardHeight: 0, active: false });
  // 尾随全高 frame：可视视口已是全高，绝不重新顶起。
  await act(async () => { vp.setKeyboard(0); });
  expect(latestHook).toMatchObject({ paddingBottom: 0, inset: 0, keyboardHeight: 0, active: false });
  // 真实再遮挡仍正常避让。
  await act(async () => { vp.setKeyboard(336); });
  expect(latestHook).toMatchObject({ paddingBottom: 336, keyboardHeight: 336, active: true });
  await act(async () => { vp.setKeyboard(0); });
  expect(latestHook).toMatchObject({ paddingBottom: 0, keyboardHeight: 0, active: false });
  await unmountStructure(rw);
  expect(vp.listenerCount()).toBe(0);
});