import { test } from "node:test";
import assert from "node:assert/strict";
import {
  QA_KEYBOARD_ADJUST_RESIZE_TOLERANCE_PX,
  QA_KEYBOARD_PRE_SHRINK_MIN_DELTA_PX,
  QA_KEYBOARD_PRE_SHRINK_WINDOW_MS,
  acknowledgeNativeKeyboardShown,
  applyNativeLayoutHeight,
  applyWindowHeightChange,
  createNativeLayoutGeometry,
  expireNativeKeyboardShrink,
  extractWindowHeight,
  nextNativeKeyboardHeight,
  resolveNativeKeyboardInset,
} from "../../client/qa/qa-keyboard-inset.ts";

/**
 * R2 / F-02、F-03、S-02：原生键盘窗口尺寸实时同步、adjustResize 竞态去重、离屏 frame 判定。
 * 纯函数直接驱动生产内核；真实 hook 订阅接线由 tests/ui-structure/r2-qa-keyboard-inset.structure.test.tsx 覆盖。
 */

test("R2 S-02 离屏 frame 判定: willHide 后尾随 willChangeFrame{height:336,screenY:844} 有效高度强制为 0；在屏按 screenY 裁剪覆盖高度", () => {
  const windowHeight = 844;
  // willHide 已归零，随后系统补发离屏 willChangeFrame：screenY >= windowHeight-2 必须判定为收起 0，不得重激活。
  assert.equal(nextNativeKeyboardHeight("ios", "keyboardWillHide", { endCoordinates: { height: 336, screenY: 844 } }, 336, windowHeight), 0);
  assert.equal(nextNativeKeyboardHeight("ios", "keyboardWillChangeFrame", { endCoordinates: { height: 336, screenY: 844 } }, 0, windowHeight), 0);
  assert.equal(nextNativeKeyboardHeight("ios", "keyboardWillChangeFrame", { endCoordinates: { height: 336, screenY: 842 } }, 300, windowHeight), 0, "screenY==windowHeight-2 视为离屏收起");
  assert.equal(nextNativeKeyboardHeight("ios", "keyboardWillChangeFrame", { endCoordinates: { height: 336, screenY: 841 } }, 0, windowHeight), 3, "screenY 在屏内仅 3px 可见时覆盖高度按 windowHeight-screenY 裁剪");
  // 在屏：屏幕底部会截断软键盘；覆盖高度 = min(endCoordinates.height, windowHeight-screenY)。
  assert.equal(nextNativeKeyboardHeight("ios", "keyboardWillShow", { endCoordinates: { height: 336, screenY: 544 } }, 0, windowHeight), 300);
  assert.equal(nextNativeKeyboardHeight("ios", "keyboardWillChangeFrame", { endCoordinates: { height: 336, screenY: 508 } }, 0, windowHeight), 336);
  assert.equal(nextNativeKeyboardHeight("android", "keyboardDidShow", { endCoordinates: { height: 300, screenY: 600 } }, 0, windowHeight), 244);
  assert.equal(nextNativeKeyboardHeight("android", "keyboardDidShow", { endCoordinates: { height: 300, screenY: 100 } }, 0, windowHeight), 300);
  // 缺 screenY 时取 endCoordinates.height；v0.8.12：缺 windowHeight（非有限）时改用安全上限 1200，绝不把真实键盘高度归零。
  assert.equal(nextNativeKeyboardHeight("ios", "keyboardWillChangeFrame", { endCoordinates: { height: 336 } }, 0, windowHeight), 336);
  assert.equal(nextNativeKeyboardHeight("ios", "keyboardWillChangeFrame", { endCoordinates: { height: 336, screenY: 844 } }, 0, undefined), 336);
  assert.equal(nextNativeKeyboardHeight("ios", "keyboardWillChangeFrame", { endCoordinates: { height: 5000, screenY: 844 } }, 0, undefined), 1200, "不可用坐标系时仍用安全上限封顶");
  // 横屏窗口高度 390：离屏 screenY=390 同样归零，在屏 screenY=190 高 260 裁剪为 min(260,200)=200。
  assert.equal(nextNativeKeyboardHeight("ios", "keyboardWillChangeFrame", { endCoordinates: { height: 260, screenY: 390 } }, 200, 390), 0);
  assert.equal(nextNativeKeyboardHeight("ios", "keyboardWillChangeFrame", { endCoordinates: { height: 260, screenY: 190 } }, 0, 390), 200);
  // Dimensions change 事件形状容错。
  assert.equal(extractWindowHeight({ window: { width: 390, height: 390 } }), 390);
  assert.equal(extractWindowHeight(844), 844);
  assert.equal(extractWindowHeight({ window: { height: -1 } }), 0);
});

test("R2 F-02 窗口高度实时同步: 记录固定顶栏 chromeHeight，在旋转 844→390 与改窗 600→844 时立即重算 baselineHeight", () => {
  // 竖屏 844，无固定顶栏：baseline=844, chrome=0 → 旋转横屏 390：baseline 立即为 390，绝不是旧 844。
  const portrait = applyNativeLayoutHeight(createNativeLayoutGeometry(844), 844, 1000);
  assert.equal(portrait.windowHeight, 844);
  assert.equal(portrait.baselineHeight, 844);
  assert.equal(portrait.chromeHeight, 0);
  const rotated = applyWindowHeightChange(portrait, 390);
  assert.equal(rotated.windowHeight, 390);
  assert.equal(rotated.baselineHeight, 390, "旋转后基准必须立即按新窗口高度重算");
  assert.equal(rotated.chromeHeight, 0);
  // 小窗 600（无顶栏）→大窗 844：baseline 立即变 844，绝不再拿旧小窗 600 当基准。
  const small = applyNativeLayoutHeight(createNativeLayoutGeometry(600), 600, 1000);
  assert.equal(small.baselineHeight, 600);
  const large = applyWindowHeightChange(small, 844);
  assert.equal(large.windowHeight, 844);
  assert.equal(large.baselineHeight, 844, "变大窗口后基准跟随新窗口高度，不滞留旧 600");
  assert.equal(large.chromeHeight, 0);
  // 固定顶栏 44px：窗口 844 基准 800, chrome=44 → 窗口 600 基准 556（chrome 保持44） → 窗口844 基准800。
  const withChromePortrait = applyNativeLayoutHeight(createNativeLayoutGeometry(844), 800, 1000);
  assert.equal(withChromePortrait.baselineHeight, 800);
  assert.equal(withChromePortrait.chromeHeight, 44, "chromeHeight = prevWindow - prevBaseline");
  const withChromeSmall = applyWindowHeightChange(withChromePortrait, 600);
  assert.equal(withChromeSmall.windowHeight, 600);
  assert.equal(withChromeSmall.baselineHeight, 556);
  assert.equal(withChromeSmall.chromeHeight, 44);
  const withChromeLarge = applyWindowHeightChange(withChromeSmall, 844);
  assert.equal(withChromeLarge.windowHeight, 844);
  assert.equal(withChromeLarge.baselineHeight, 800);
  assert.equal(withChromeLarge.chromeHeight, 44);
  // 未测到任何布局前默认 chrome=0：窗口变化后基准=max(0,newWindow-0)=newWindow。
  const unmeasured = applyWindowHeightChange(createNativeLayoutGeometry(844), 390);
  assert.equal(unmeasured.baselineHeight, 390);
  assert.equal(unmeasured.chromeHeight, 0);
});

test("R2 F-03 onLayout844→onLayout544→keyboardDidShow300：保留收缩前基准，识别 adjustResize 已收缩，paddingBottom=0 不双倍顶起", () => {
  assert.equal(QA_KEYBOARD_PRE_SHRINK_WINDOW_MS, 600);
  assert.equal(QA_KEYBOARD_PRE_SHRINK_MIN_DELTA_PX, 80);
  assert.equal(QA_KEYBOARD_ADJUST_RESIZE_TOLERANCE_PX, 48);
  let geom = createNativeLayoutGeometry(844);
  geom = applyNativeLayoutHeight(geom, 844, 1000);
  assert.equal(geom.baselineHeight, 844);
  // Android adjustResize 先到：容器突然从844缩到544，窗口高度并未缩小，键盘事件尚未到达。
  const preShrunk = applyNativeLayoutHeight(geom, 544, 1100);
  assert.equal(preShrunk.containerHeight, 544);
  assert.equal(preShrunk.baselineHeight, 844, "可疑的键盘前收缩必须保留收缩前基准");
  assert.equal(preShrunk.pendingShrinkBaselineHeight, 844);
  assert.equal(preShrunk.pendingShrinkLayoutHeight, 544);
  assert.equal(preShrunk.pendingShrinkAt, 1100);
  // 无键盘事件时 padding 仍为0；随后 keyboardDidShow(300) 到达，有效键盘高300（screenY544）。
  const h = nextNativeKeyboardHeight("android", "keyboardDidShow", { endCoordinates: { height: 300, screenY: 544 } }, 0, preShrunk.windowHeight);
  assert.equal(h, 300);
  const ack = acknowledgeNativeKeyboardShown(preShrunk);
  assert.equal(ack.pendingShrinkAt, null);
  assert.equal(ack.baselineHeight, 844);
  const resolved = resolveNativeKeyboardInset({ nativeKeyboardHeight: h, containerHeight: ack.containerHeight, baselineHeight: ack.baselineHeight, safeAreaBottom: 0 });
  assert.equal(resolved.alreadyAdjusted, true);
  assert.equal(resolved.paddingBottom, 0, "系统 adjustResize 已收缩300px，绝不能再次加300px padding");
  assert.equal(resolved.keyboardHeight, 300);
  assert.equal(resolved.active, true);
});

test("R2 F-03 经典顺序与容差: keyboardDidShow 先到后 onLayout 收缩、收缩差<=48px 或 >=键盘高75% 均视为已调整；无关小收缩仍补差额", () => {
  // 经典顺序：先键盘事件（基准844容器844）→ 后 onLayout 收缩到544。
  const shownFirst = resolveNativeKeyboardInset({ nativeKeyboardHeight: 300, containerHeight: 844, baselineHeight: 844, safeAreaBottom: 0 });
  assert.equal(shownFirst.paddingBottom, 300);
  assert.equal(shownFirst.alreadyAdjusted, false);
  const layoutLater = resolveNativeKeyboardInset({ nativeKeyboardHeight: 300, containerHeight: 544, baselineHeight: 844, safeAreaBottom: 0 });
  assert.equal(layoutLater.paddingBottom, 0);
  assert.equal(layoutLater.alreadyAdjusted, true);
  // 容差：系统收缩280px，与键盘通知300相差20<=48，视为 adjustResize 已覆盖，补0（不是补20）。
  const near = resolveNativeKeyboardInset({ nativeKeyboardHeight: 300, containerHeight: 564, baselineHeight: 844, safeAreaBottom: 0 });
  assert.equal(near.alreadyAdjusted, true);
  assert.equal(near.paddingBottom, 0);
  // 比例：收缩250px >= 300*0.75=225，即使差50超出48也视为已覆盖。
  const ratio = resolveNativeKeyboardInset({ nativeKeyboardHeight: 300, containerHeight: 594, baselineHeight: 844, safeAreaBottom: 0 });
  assert.equal(ratio.alreadyAdjusted, true);
  assert.equal(ratio.paddingBottom, 0);
  // 无关的部分收缩100px：差200>48且100<225，仅补残余200px。
  const partial = resolveNativeKeyboardInset({ nativeKeyboardHeight: 300, containerHeight: 744, baselineHeight: 844, safeAreaBottom: 0 });
  assert.equal(partial.alreadyAdjusted, false);
  assert.equal(partial.paddingBottom, 200);
  // 带安全区：收缩200px不满足与raw300的容差/比例，仍按 effective(266)-shrunk(200)=66 补差额。
  const safePartial = resolveNativeKeyboardInset({ nativeKeyboardHeight: 300, containerHeight: 644, baselineHeight: 844, safeAreaBottom: 34 });
  assert.equal(safePartial.alreadyAdjusted, false);
  assert.equal(safePartial.paddingBottom, 66);
});

test("R2 F-03 超时收敛: 600ms 内无键盘事件才把纯布局缩小平滑更新为新基准；未到期保持旧基准", () => {
  const base = applyNativeLayoutHeight(createNativeLayoutGeometry(844), 844, 1000);
  const preShrunk = applyNativeLayoutHeight(base, 544, 1100);
  const stillPending = expireNativeKeyboardShrink(preShrunk, 599, QA_KEYBOARD_PRE_SHRINK_WINDOW_MS);
  assert.equal(stillPending, preShrunk, "未到窗口保持原状态与旧基准");
  assert.equal(stillPending.baselineHeight, 844);
  const settled = expireNativeKeyboardShrink(preShrunk, 600, QA_KEYBOARD_PRE_SHRINK_WINDOW_MS);
  assert.notEqual(settled, preShrunk);
  assert.equal(settled.baselineHeight, 544, "超时无键盘事件说明是纯非键盘布局缩小，基准收敛到新高度");
  assert.equal(settled.containerHeight, 544);
  assert.equal(settled.chromeHeight, 300, "窗口仍844，新基准544对应顶栏/非键盘占用300");
  assert.equal(settled.pendingShrinkAt, null);
  assert.equal(settled.pendingShrinkBaselineHeight, null);
  assert.equal(settled.pendingShrinkLayoutHeight, null);
  // 无关的小幅收缩（差<80px）不是键盘前兆，立即作为普通布局更新基准。
  const smallShrink = applyNativeLayoutHeight(base, 790, 1200);
  assert.equal(smallShrink.baselineHeight, 790);
  assert.equal(smallShrink.pendingShrinkAt, null);
});
