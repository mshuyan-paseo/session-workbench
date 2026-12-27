import { test } from "node:test";
import assert from "node:assert/strict";
import {
  QA_KEYBOARD_FALLBACK_MAX_HEIGHT_PX,
  clampKeyboardHeightToScreen,
  nextNativeKeyboardHeight,
  resolveNativeKeyboardInset,
} from "../../client/qa/qa-keyboard-inset.ts";

/**
 * R191 → v0.8.12 iOS keyboard avoidance regressions (red baseline before production fix).
 *
 * Bug 1: iOS plugin environment can report Dimensions.get("screen") as 0/undefined. A real finite positive
 * endCoordinates.height (e.g. 336) must never be clamped to zero; it falls back to a bounded safe maximum.
 * Bug 2: a self-induced container height shrink (e.g. onLayout reporting the padded inner height while the
 * container bottom is still under the keyboard) must not be mistaken for system adjustResize and zero padding.
 */

test("V0812-KB-1 screenHeight=0/负/NaN/Infinity/undefined 时合法键盘高度不被归零，改用安全上限 1200", () => {
  assert.equal(QA_KEYBOARD_FALLBACK_MAX_HEIGHT_PX, 1200);
  for (const degenerate of [0, -1, -844, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, undefined, null, "844"]) {
    assert.equal(
      clampKeyboardHeightToScreen(336, degenerate as any),
      336,
      `screenHeight=${String(degenerate)} 不得把真实键盘高度 336 归零`,
    );
    assert.equal(clampKeyboardHeightToScreen(240, degenerate as any), 240, `screenHeight=${String(degenerate)} 保留 240`);
  }
  assert.equal(clampKeyboardHeightToScreen(5000, 0), 1200, "不可用 screenHeight 时用安全上限 1200 封顶");
  assert.equal(clampKeyboardHeightToScreen(1e306, Number.NaN), 1200, "极大值仍受安全上限约束且保持有限");
  assert.equal(clampKeyboardHeightToScreen(336, 844), 336, "可用 screenHeight 时行为不变");
  assert.equal(clampKeyboardHeightToScreen(5000, 844), 844, "可用 screenHeight 时仍按屏幕高度封顶");
  assert.equal(clampKeyboardHeightToScreen(0, 0), 0, "零高度仍是 0");
  assert.equal(clampKeyboardHeightToScreen(-1, 0), 0, "负数高度仍是 0");
  assert.equal(clampKeyboardHeightToScreen(Number.NaN, 0), 0, "NaN 高度仍是 0");
});

test("V0812-KB-2 iOS keyboardWillShow/DidShow height-only 帧在屏幕尺寸缺失时给出有效键盘高度", () => {
  for (const eventName of ["keyboardWillShow", "keyboardDidShow", "keyboardWillChangeFrame", "keyboardDidChangeFrame"]) {
    assert.equal(
      nextNativeKeyboardHeight("ios", eventName, { endCoordinates: { height: 336 } }, 0, 0),
      336,
      `${eventName} height-only + screenHeight=0 必须得到 336`,
    );
    assert.equal(
      nextNativeKeyboardHeight("ios", eventName, { endCoordinates: { height: 336 } }, 0, undefined),
      336,
      `${eventName} height-only + screenHeight=undefined 必须得到 336`,
    );
  }
  assert.equal(nextNativeKeyboardHeight("ios", "keyboardWillShow", { endCoordinates: { height: 336, screenY: 508 } }, 0, 0), 336);
  assert.equal(nextNativeKeyboardHeight("ios", "keyboardWillHide", { endCoordinates: { height: 336 } }, 336, 0), 0, "隐藏事件仍立即归零");
  assert.equal(nextNativeKeyboardHeight("ios", "keyboardWillShow", { endCoordinates: { screenY: -1 } }, 300, 0), 300, "畸形帧保留上一有效高度（同样不因 screenHeight 不可用而归零）");
});

test("V0812-KB-3 resolveNativeKeyboardInset: 容器因自身 padding 误报收缩时（ignoreContainerShrink）仍补足真实遮挡", () => {
  const misjudged = resolveNativeKeyboardInset({
    nativeKeyboardHeight: 336,
    containerHeight: 508,
    baselineHeight: 844,
    safeAreaBottom: 0,
    ignoreContainerShrink: true,
  } as any);
  assert.equal(misjudged.alreadyAdjusted, false, "不得误判为系统已调整");
  assert.equal(misjudged.paddingBottom, 336, "容器底边仍被键盘覆盖时必须保留完整 paddingBottom");
  const withSafeArea = resolveNativeKeyboardInset({
    nativeKeyboardHeight: 336,
    containerHeight: 508,
    baselineHeight: 844,
    safeAreaBottom: 34,
    ignoreContainerShrink: true,
  } as any);
  assert.equal(withSafeArea.paddingBottom, 302, "安全区只计一次");
  // 未传 ignoreContainerShrink 时保留原有 Android adjustResize 去重语义。
  const resized = resolveNativeKeyboardInset({ nativeKeyboardHeight: 336, containerHeight: 508, baselineHeight: 844, safeAreaBottom: 0 });
  assert.equal(resized.alreadyAdjusted, true);
  assert.equal(resized.paddingBottom, 0);
});
