import { act } from "react-test-renderer";
import { createElement as h } from "react";
import { expect, test } from "vitest";
import { renderStructure, unmountStructure } from "../../scripts/ui-structure/structure-check";
import { useKeyboardInset } from "../../client/qa/qa-focus";

/**
 * R2 真实 Hook 回归（Vitest ui-structure，React 真实渲染 + 注入 fake Keyboard/Dimensions 通道）：
 *  - F-02：竖屏 844→旋转 390 后立即重算基准并继续为真正键盘遮挡补 padding；小窗 600→大窗 844（含固定顶栏）基准跟随。
 *  - F-03：Android adjustResize 先 onLayout(844→544) 后 keyboardDidShow(300) 不双倍顶起；经典顺序反之亦然；超时无键盘事件才收敛。
 *  - S-02：willHide 后尾随离屏 willChangeFrame{height:336,screenY:844} 不重新激活 padding。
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
let latestHook: any = null;
function HookProbe({ runtime }: { runtime: any }) {
  latestHook = useKeyboardInset(runtime);
  return null;
}
const callLayout = async (height: number) => {
  await act(async () => { latestHook.onLayout({ nativeEvent: { layout: { x: 0, y: 0, width: 390, height } } }); });
};

test("R2 hook F-02 窗口高度变化: 竖屏844→旋转390 后基准立即390并继续补真实键盘300；小窗600→大窗844（固定顶栏）基准跟随", async () => {
  const keyboard = fakeKeyboard();
  const win = fakeWindowResize(844);
  const r = await renderStructure(h(HookProbe, {
    runtime: { platform: "ios", keyboard, windowObject: null, windowHeight: 844, onWindowResize: win.subscribe },
  }));
  expect(win.activeSubscriptions).toBe(1);
  expect(latestHook).toMatchObject({ windowHeight: 844, paddingBottom: 0, keyboardHeight: 0 });
  await callLayout(844);
  expect(latestHook).toMatchObject({ windowHeight: 844, baselineHeight: 844, chromeHeight: 0, paddingBottom: 0 });
  await act(async () => { keyboard.emit("keyboardWillShow", { endCoordinates: { height: 300, screenY: 544 } }); });
  expect(latestHook).toMatchObject({ keyboardHeight: 300, paddingBottom: 300, alreadyAdjusted: false, baselineHeight: 844 });

  // 旋转到横屏窗口高度390（键盘仍弹出300）：基准立即重算为390，绝不再用旧竖屏844。
  await act(async () => { win.resize(390); });
  expect(latestHook).toMatchObject({ windowHeight: 390, baselineHeight: 390, chromeHeight: 0, keyboardHeight: 300, paddingBottom: 300, alreadyAdjusted: false });
  // 横屏容器 onLayout=390（未因键盘收缩）仍是 overlay：必须补300。旧基准844会误算已收缩454→错误补0。
  await callLayout(390);
  expect(latestHook).toMatchObject({ baselineHeight: 390, paddingBottom: 300, keyboardHeight: 300, alreadyAdjusted: false });
  // 横屏若宿主 adjustResize 真正收缩到90（390-300），才识别已调整归零。
  await callLayout(90);
  expect(latestHook).toMatchObject({ baselineHeight: 390, paddingBottom: 0, keyboardHeight: 300, alreadyAdjusted: true });
  await unmountStructure(r);
  expect(win.activeSubscriptions).toBe(0);
  expect(keyboard.count()).toBe(0);

  // 小窗600→大窗844：固定顶栏50（基准550），旋转/改窗后 chrome 保持50，基准跟随为794。
  const keyboardSmall = fakeKeyboard();
  const winSmall = fakeWindowResize(600);
  const rSmall = await renderStructure(h(HookProbe, {
    runtime: { platform: "android", keyboard: keyboardSmall, windowObject: null, windowHeight: 600, onWindowResize: winSmall.subscribe },
  }));
  await callLayout(550);
  expect(latestHook).toMatchObject({ windowHeight: 600, baselineHeight: 550, chromeHeight: 50, paddingBottom: 0 });
  await act(async () => { winSmall.resize(844); });
  expect(latestHook).toMatchObject({ windowHeight: 844, baselineHeight: 794, chromeHeight: 50, paddingBottom: 0 });
  await unmountStructure(rSmall);
  expect(winSmall.activeSubscriptions).toBe(0);
});

test("R2 hook F-03 Android adjustResize 先 onLayout844→544 后 keyboardDidShow300: 保留收缩前基准，paddingBottom=0 alreadyAdjusted=true；经典顺序同样去重", async () => {
  const keyboard = fakeKeyboard();
  const win = fakeWindowResize(844);
  const r = await renderStructure(h(HookProbe, {
    runtime: { platform: "android", keyboard, windowObject: null, windowHeight: 844, onWindowResize: win.subscribe },
  }));
  expect(keyboard.names()).toEqual(["keyboardDidChangeFrame", "keyboardDidHide", "keyboardDidShow", "keyboardWillChangeFrame", "keyboardWillHide", "keyboardWillShow"]);
  await callLayout(844);
  expect(latestHook).toMatchObject({ containerHeight: 844, baselineHeight: 844, pendingShrink: false, paddingBottom: 0 });
  // adjustResize 的 onLayout 先到，窗口高度844未变、键盘事件尚未到达。
  await callLayout(544);
  expect(latestHook).toMatchObject({ containerHeight: 544, baselineHeight: 844, pendingShrink: true, paddingBottom: 0, keyboardHeight: 0 });
  // 随后 keyboardDidShow(300) 到达：必须识别系统已收缩300，paddingBottom=0，绝不双倍顶起。
  await act(async () => { keyboard.emit("keyboardDidShow", { endCoordinates: { height: 300, screenY: 544 } }); });
  expect(latestHook).toMatchObject({
    paddingBottom: 0, inset: 0, keyboardHeight: 300, active: true, alreadyAdjusted: true,
    baselineHeight: 844, pendingShrink: false, source: "native",
  });
  await act(async () => { keyboard.emit("keyboardDidHide", {}); });
  expect(latestHook).toMatchObject({ paddingBottom: 0, keyboardHeight: 0, active: false });

  // 经典顺序：keyboardDidShow 先到（overlay 补300）→ onLayout 收缩到544 后去重归零。
  await callLayout(844);
  await act(async () => { keyboard.emit("keyboardDidShow", { endCoordinates: { height: 300, screenY: 544 } }); });
  expect(latestHook).toMatchObject({ paddingBottom: 300, keyboardHeight: 300, active: true, alreadyAdjusted: false, baselineHeight: 844 });
  await callLayout(544);
  expect(latestHook).toMatchObject({ paddingBottom: 0, inset: 0, keyboardHeight: 300, active: true, alreadyAdjusted: true, baselineHeight: 844 });
  await unmountStructure(r);
  expect(keyboard.count()).toBe(0);
});

test("R2 hook F-03 超时收敛: 可疑前收缩在短窗口内无键盘事件到达后自动更新基准清除 pending，不永久滞留", async () => {
  const keyboard = fakeKeyboard();
  const win = fakeWindowResize(844);
  const r = await renderStructure(h(HookProbe, {
    runtime: { platform: "android", keyboard, windowObject: null, windowHeight: 844, onWindowResize: win.subscribe, preShrinkWindowMs: 40 },
  }));
  await callLayout(844);
  await callLayout(544);
  expect(latestHook).toMatchObject({ baselineHeight: 844, pendingShrink: true, paddingBottom: 0 });
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 90)); });
  expect(latestHook).toMatchObject({ containerHeight: 544, baselineHeight: 544, pendingShrink: false, chromeHeight: 300, paddingBottom: 0 });
  await unmountStructure(r);
  expect(keyboard.count()).toBe(0);
});

test("R2 hook S-02 iOS willHide 后尾随离屏 willChangeFrame{height:336,screenY:844} 保持 paddingBottom=0 不重激活；真实在屏 frame 仍正常避让", async () => {
  const keyboard = fakeKeyboard();
  const win = fakeWindowResize(844);
  const r = await renderStructure(h(HookProbe, {
    runtime: { platform: "ios", keyboard, windowObject: null, windowHeight: 844, onWindowResize: win.subscribe },
  }));
  await callLayout(844);
  await act(async () => { keyboard.emit("keyboardWillShow", { endCoordinates: { height: 300, screenY: 544 } }); });
  expect(latestHook).toMatchObject({ paddingBottom: 300, keyboardHeight: 300, active: true });
  await act(async () => { keyboard.emit("keyboardWillHide", { endCoordinates: { height: 336, screenY: 844 } }); });
  expect(latestHook).toMatchObject({ paddingBottom: 0, keyboardHeight: 0, active: false });
  // 系统在 willHide 后补发离屏 willChangeFrame：不得误重新顶起。
  await act(async () => { keyboard.emit("keyboardWillChangeFrame", { endCoordinates: { height: 336, screenY: 844 } }); });
  expect(latestHook).toMatchObject({ paddingBottom: 0, inset: 0, keyboardHeight: 0, active: false });
  // 真正回屏的 frame（screenY=508 时完整覆盖336）仍正常避让。
  await act(async () => { keyboard.emit("keyboardWillChangeFrame", { endCoordinates: { height: 336, screenY: 508 } }); });
  expect(latestHook).toMatchObject({ paddingBottom: 336, keyboardHeight: 336, active: true });
  await act(async () => { keyboard.emit("keyboardWillHide", {}); });
  expect(latestHook).toMatchObject({ paddingBottom: 0, keyboardHeight: 0, active: false });
  await unmountStructure(r);
  expect(keyboard.count()).toBe(0);
});
