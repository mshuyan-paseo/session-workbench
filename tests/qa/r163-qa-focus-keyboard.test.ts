import { test } from "node:test";
import assert from "node:assert/strict";
import {
  QA_KEYBOARD_SHRINK_TOLERANCE_PX,
  QA_KEYBOARD_WEB_THRESHOLD_PX,
  computeVisualViewportObscured,
  nextNativeKeyboardHeight,
  normalizeKeyboardHeight,
  qaKeyboardEventNames,
  readWebViewport,
  resolveKeyboardInset,
  resolveNativeKeyboardInset,
  resolveWebKeyboardInset,
} from "../../client/qa/qa-keyboard-inset.ts";

/**
 * R163 问答专注页软键盘整体避让：纯函数/事件契约 Node 单测（零 React/RN 运行时依赖）。
 * 真实 hook 事件接线由 tests/ui-structure/r163-qa-keyboard-inset.structure.test.tsx 与
 * 真实 390×844 Edge 用例 tests/choices-r163-qa-keyboard-browser.mjs 覆盖。
 */

test("R163 Web 遮挡计算: visualViewport 高度/offsetTop/innerHeight 精确求底部遮挡，阈值 >40px 生效且收起归零", () => {
  assert.equal(QA_KEYBOARD_WEB_THRESHOLD_PX, 40);
  assert.equal(computeVisualViewportObscured(844, 544, 0), 300, "844 视口、可视高 544、offsetTop 0 → 被键盘遮挡 300px");
  assert.equal(computeVisualViewportObscured(844, 544, 12), 288, "offsetTop 下移 12px 时遮挡相应减少");
  assert.equal(computeVisualViewportObscured(844, 504, 0), 340);
  assert.equal(computeVisualViewportObscured(844, 844, 0), 0, "键盘收起恢复全高 → 0");
  assert.equal(computeVisualViewportObscured(844, 850, 0), 0, "可视视口超过 innerHeight 不得出现负 padding");
  assert.equal(computeVisualViewportObscured(Number.NaN, 544, 0), 0);
  assert.equal(computeVisualViewportObscured(844, Number.POSITIVE_INFINITY, 0), 0);

  const normal = resolveWebKeyboardInset({ windowInnerHeight: 844, viewportHeight: 544, viewportOffsetTop: 0, containerHeight: 844 });
  assert.deepEqual(normal, { paddingBottom: 300, keyboardHeight: 300, active: true, alreadyAdjusted: false, source: "visualViewport" });
  assert.equal(normalizeKeyboardHeight(300), 300);
  assert.equal(normalizeKeyboardHeight(-5), 0);
  assert.equal(normalizeKeyboardHeight(Number.NaN), 0);
  assert.equal(normalizeKeyboardHeight("12"), 12);

  const atThreshold = resolveWebKeyboardInset({ windowInnerHeight: 844, viewportHeight: 804, viewportOffsetTop: 0, containerHeight: 844 });
  assert.equal(atThreshold.paddingBottom, 0, "恰好 40px 不生效（要求 >40）");
  assert.equal(atThreshold.keyboardHeight, 0);
  assert.equal(atThreshold.active, false);
  const justOver = resolveWebKeyboardInset({ windowInnerHeight: 844, viewportHeight: 803, viewportOffsetTop: 0, containerHeight: 844 });
  assert.equal(justOver.paddingBottom, 41, "41px >40 生效");
  assert.equal(justOver.keyboardHeight, 41);
  assert.equal(justOver.active, true);

  const hidden = resolveWebKeyboardInset({ windowInnerHeight: 844, viewportHeight: 844, viewportOffsetTop: 0, containerHeight: 844 });
  assert.equal(hidden.paddingBottom, 0, "键盘收起 padding 归零");
  assert.equal(hidden.keyboardHeight, 0);
  assert.equal(hidden.active, false);

  const absent = resolveWebKeyboardInset({ windowInnerHeight: 844, viewportHeight: null, viewportOffsetTop: 0, containerHeight: 844 });
  assert.deepEqual(absent, { paddingBottom: 0, keyboardHeight: 0, active: false, alreadyAdjusted: false, source: "none" });
});

test("R163 Web 防双重顶起: qa-focus-screen 根高度已等于 visualViewport.height 时不再叠加 paddingBottom，工具条仍自然贴键盘上沿", () => {
  assert.equal(QA_KEYBOARD_SHRINK_TOLERANCE_PX, 2);
  const adjusted = resolveWebKeyboardInset({ windowInnerHeight: 844, viewportHeight: 544, viewportOffsetTop: 0, containerHeight: 544 });
  assert.equal(adjusted.paddingBottom, 0, "根容器已被浏览器/宿主收缩到可视视口高度 → 不重复 padding");
  assert.equal(adjusted.keyboardHeight, 300, "仍报告真实键盘高度用于输入框聚焦滚动");
  assert.equal(adjusted.active, true);
  assert.equal(adjusted.alreadyAdjusted, true);
  assert.equal(adjusted.source, "visualViewport");
  // 1–2px 的亚像素/舍入误差同样视为已收缩；明显大于容差则仍按实际遮挡补齐。
  assert.equal(resolveWebKeyboardInset({ windowInnerHeight: 844, viewportHeight: 544, viewportOffsetTop: 0, containerHeight: 545 }).alreadyAdjusted, true);
  assert.equal(resolveWebKeyboardInset({ windowInnerHeight: 844, viewportHeight: 544, viewportOffsetTop: 0, containerHeight: 545 }).paddingBottom, 0);
  const partial = resolveWebKeyboardInset({ windowInnerHeight: 844, viewportHeight: 544, viewportOffsetTop: 0, containerHeight: 600 });
  assert.equal(partial.alreadyAdjusted, false);
  assert.equal(partial.paddingBottom, 300, "容器高度未与可视视口一致时仍按被遮挡高度整体上移");
  // offsetTop 参与真实遮挡；已收缩判定仍对比容器高度与 vv.height。
  const panned = resolveWebKeyboardInset({ windowInnerHeight: 844, viewportHeight: 544, viewportOffsetTop: 8, containerHeight: 844 });
  assert.equal(panned.paddingBottom, 292);
});

test("R163 原生 iOS/Android: 叠层键盘未收缩容器时 paddingBottom=键盘高（扣 safeAreaBottom）；隐藏立即归零；事件容错", () => {
  const overlay = resolveNativeKeyboardInset({ nativeKeyboardHeight: 300, containerHeight: 844, baselineHeight: 844 });
  assert.deepEqual(overlay, { paddingBottom: 300, keyboardHeight: 300, active: true, alreadyAdjusted: false, source: "native" });
  const withSafeArea = resolveNativeKeyboardInset({ nativeKeyboardHeight: 300, containerHeight: 844, baselineHeight: 844, safeAreaBottom: 34 });
  assert.equal(withSafeArea.paddingBottom, 266, "已由底部安全区扣除的 34px 不重复叠加");
  assert.equal(withSafeArea.keyboardHeight, 300);
  const unknownBaseline = resolveNativeKeyboardInset({ nativeKeyboardHeight: 280, containerHeight: 0, baselineHeight: null });
  assert.equal(unknownBaseline.paddingBottom, 280, "尚无基准高度时按叠加键盘处理，保守上移");
  const hidden = resolveNativeKeyboardInset({ nativeKeyboardHeight: 0, containerHeight: 844, baselineHeight: 844 });
  assert.deepEqual(hidden, { paddingBottom: 0, keyboardHeight: 0, active: false, alreadyAdjusted: false, source: "native" });
  const negative = resolveNativeKeyboardInset({ nativeKeyboardHeight: -20, containerHeight: 844, baselineHeight: 844 });
  assert.equal(negative.paddingBottom, 0);
  assert.equal(negative.keyboardHeight, 0);
  assert.equal(negative.active, false);
  assert.equal(resolveNativeKeyboardInset({ nativeKeyboardHeight: Number.NaN, containerHeight: 844, baselineHeight: 844 }).paddingBottom, 0);
});

test("R163 原生防双重顶起: 宿主/Android adjustResize 已收缩容器高度时不重复 padding；部分收缩只补差额", () => {
  // Android adjustResize / 宿主 KeyboardAvoiding：844 → 544，收缩量 300 已覆盖键盘。
  const resized = resolveNativeKeyboardInset({ nativeKeyboardHeight: 300, containerHeight: 544, baselineHeight: 844 });
  assert.equal(resized.paddingBottom, 0, "已自动收缩的容器绝不再叠加 300px 顶飞");
  assert.equal(resized.keyboardHeight, 300, "仍报告键盘高度用于聚焦滚动");
  assert.equal(resized.active, true);
  assert.equal(resized.alreadyAdjusted, true);
  assert.equal(resized.source, "native");
  // 部分收缩（例如只收缩 100）时仅补 200，不会累计超过键盘高度。
  const partial = resolveNativeKeyboardInset({ nativeKeyboardHeight: 300, containerHeight: 744, baselineHeight: 844 });
  assert.equal(partial.paddingBottom, 200);
  assert.equal(partial.alreadyAdjusted, false);
  assert.equal(partial.keyboardHeight, 300);
  // 含安全区：键盘 300，其中安全区 34，容器已收缩 300 → 不补；容器只收缩 200 → 只补 66。
  assert.equal(resolveNativeKeyboardInset({ nativeKeyboardHeight: 300, containerHeight: 544, baselineHeight: 844, safeAreaBottom: 34 }).paddingBottom, 0);
  assert.equal(resolveNativeKeyboardInset({ nativeKeyboardHeight: 300, containerHeight: 644, baselineHeight: 844, safeAreaBottom: 34 }).paddingBottom, 66);
  // 过度收缩 / 布局回弹超过键盘高度也不产生负 padding。
  const overshrunk = resolveNativeKeyboardInset({ nativeKeyboardHeight: 300, containerHeight: 500, baselineHeight: 844 });
  assert.equal(overshrunk.paddingBottom, 0);
  assert.equal(overshrunk.alreadyAdjusted, true);
  // 键盘改为更高帧（300→360）时按新高度重算；隐藏立即 0。
  assert.equal(resolveNativeKeyboardInset({ nativeKeyboardHeight: 360, containerHeight: 844, baselineHeight: 844 }).paddingBottom, 360);
  assert.equal(resolveNativeKeyboardInset({ nativeKeyboardHeight: 0, containerHeight: 844, baselineHeight: 844 }).paddingBottom, 0);
  // 基准高度缺失时不猜测收缩量。
  assert.equal(resolveNativeKeyboardInset({ nativeKeyboardHeight: 300, containerHeight: 544, baselineHeight: null }).paddingBottom, 300);
});

test("R163/R169 平台分发与原生事件契约: iOS/Android 均订阅 show/change-frame/hide 的 will+did 六事件；高度与 screenY 提取容错；隐藏立即归零", () => {
  const allNativeEvents = ["keyboardWillShow", "keyboardDidShow", "keyboardWillChangeFrame", "keyboardDidChangeFrame", "keyboardWillHide", "keyboardDidHide"];
  assert.deepEqual([...qaKeyboardEventNames("ios")], allNativeEvents);
  assert.deepEqual([...qaKeyboardEventNames("android")], allNativeEvents);
  assert.deepEqual([...qaKeyboardEventNames("web")], []);
  assert.deepEqual([...qaKeyboardEventNames(null)], []);

  // r3: positive height results require a finite positive screenHeight authority (844 here).
  assert.equal(nextNativeKeyboardHeight("ios", "keyboardWillShow", { endCoordinates: { height: 300 } }, 0, 844), 300);
  assert.equal(nextNativeKeyboardHeight("ios", "keyboardWillChangeFrame", { endCoordinates: { height: 336 } }, 300, 844), 336);
  assert.equal(nextNativeKeyboardHeight("ios", "keyboardWillHide", {}, 336), 0);
  assert.equal(nextNativeKeyboardHeight("android", "keyboardDidShow", { endCoordinates: { height: 280 } }, 0, 844), 280);
  assert.equal(nextNativeKeyboardHeight("android", "keyboardDidHide", { endCoordinates: {} }, 280), 0);
  assert.equal(nextNativeKeyboardHeight("ios", "keyboardWillShow", { endCoordinates: { height: 0 } }, 300, 844), 0, "change-frame 高度 0 视为收起");
  assert.equal(nextNativeKeyboardHeight("ios", "keyboardWillShow", { endCoordinates: { height: -1 } }, 120, 844), 120, "非法高度保持上一次有效值（仍受屏幕上限约束）");
  assert.equal(nextNativeKeyboardHeight("ios", "keyboardWillShow", null, 120, 844), 120);
  assert.equal(nextNativeKeyboardHeight("android", "keyboardDidShow", { endCoordinates: { height: "320" } }, 0, 844), 320, "数字字符串容错归一");
  assert.equal(nextNativeKeyboardHeight("ios", "keyboardWillChangeFrame", { endCoordinates: { screenY: 544 } }, 0, 844), 300, "R169：仅有 screenY 时按屏幕高度得出有效遮挡");
  assert.equal(nextNativeKeyboardHeight("android", "keyboardDidChangeFrame", { endCoordinates: { screenY: 850 } }, 300, 844), 0, "R169：离屏 frame 即使无 height 也归零");

  const ios = resolveKeyboardInset({
    platform: "ios", nativeKeyboardHeight: 300, containerHeight: 844, baselineHeight: 844,
    viewportPresent: true, viewportHeight: 500, windowInnerHeight: 844,
  });
  assert.equal(ios.source, "native");
  assert.equal(ios.paddingBottom, 300, "原生平台只走 Keyboard，不叠加 visualViewport");
  const android = resolveKeyboardInset({ platform: "android", nativeKeyboardHeight: 300, containerHeight: 544, baselineHeight: 844 });
  assert.equal(android.source, "native");
  assert.equal(android.paddingBottom, 0);
  const web = resolveKeyboardInset({
    platform: "web", viewportPresent: true, viewportHeight: 544, viewportOffsetTop: 0, windowInnerHeight: 844, containerHeight: 844,
    nativeKeyboardHeight: 999,
  });
  assert.equal(web.source, "visualViewport");
  assert.equal(web.paddingBottom, 300, "Web 只走 visualViewport，不信 nativeKeyboardHeight");
  const webNoVV = resolveKeyboardInset({ platform: "web", viewportPresent: false, nativeKeyboardHeight: 300 });
  assert.equal(webNoVV.source, "none");
  assert.equal(webNoVV.paddingBottom, 0);
  const other = resolveKeyboardInset({ platform: null, nativeKeyboardHeight: 300 });
  assert.equal(other.source, "none");
  assert.equal(other.paddingBottom, 0);
});

test("R163 Web visualViewport 读取容错: 缺失/畸形不崩溃并 fail-closed 为未弹键盘", () => {
  const absent = readWebViewport(null);
  assert.deepEqual(absent, { present: false, innerHeight: 0, height: 0, offsetTop: 0 });
  assert.deepEqual(readWebViewport({ innerHeight: 844 }), { present: false, innerHeight: 0, height: 0, offsetTop: 0 });
  assert.deepEqual(readWebViewport({ innerHeight: 844, visualViewport: { height: "x" } }), { present: false, innerHeight: 0, height: 0, offsetTop: 0 });
  assert.deepEqual(readWebViewport({ innerHeight: 844, visualViewport: { height: 544, offsetTop: 7 } }), { present: true, innerHeight: 844, height: 544, offsetTop: 7 });
  // r3 W-02: a non-finite offsetTop poisons the whole frame -> fail-closed to the absent zero value.
  assert.deepEqual(readWebViewport({ innerHeight: 844, visualViewport: { height: 544, offsetTop: Number.NaN } }), { present: false, innerHeight: 0, height: 0, offsetTop: 0 });
});
