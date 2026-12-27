import { test } from "node:test";
import assert from "node:assert/strict";
import * as keyboard from "../../client/qa/qa-keyboard-inset.ts";
import {
  computeVisualViewportObscured,
  nextNativeKeyboardHeight,
  normalizeKeyboardHeight,
  readWebViewport,
  resolveKeyboardInset,
  resolveNativeKeyboardInset,
  resolveWebKeyboardInset,
} from "../../client/qa/qa-keyboard-inset.ts";

/**
 * SW v0.8.5 r3 F-242-R2-02 + W-01 + W-02:
 *  - every native return path (including malformed/previous fallback) goes through the single
 *    clampKeyboardHeightToScreen authority, bounded by [0, max(0, finiteScreenHeight)];
 *  - huge finite values never overflow to Infinity/NaN in normalize/resolve;
 *  - non-finite Web offsetTop fails the whole visualViewport frame closed to zero.
 */

test("R3 + v0.8.12 原生畸形/回退帧统一经 clampKeyboardHeightToScreen：500@390→390、5000@844→844；screenHeight 0/负/非有限时真实正高度改用安全上限 1200 绝不归零", () => {
  // Rotation regression: previous portrait height 500 must never leak past landscape screen 390.
  assert.equal(nextNativeKeyboardHeight("ios", "keyboardDidChangeFrame", { endCoordinates: { screenY: -1 } }, 500, 390), 390);
  assert.equal(nextNativeKeyboardHeight("android", "keyboardWillChangeFrame", { endCoordinates: { screenY: Number.NaN } }, 500, 390), 390);
  assert.equal(nextNativeKeyboardHeight("ios", "keyboardDidChangeFrame", {}, 5000, 844), 844);
  assert.equal(nextNativeKeyboardHeight("ios", "keyboardWillShow", null, 5000, 844), 844);
  for (const degenerate of [0, -1, -10, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, undefined, null]) {
    assert.equal(nextNativeKeyboardHeight("ios", "keyboardWillShow", { endCoordinates: { screenY: -1 } }, 300, degenerate as any), 300, `malformed fallback keeps previous valid 300 with screenHeight=${String(degenerate)}`);
    assert.equal(nextNativeKeyboardHeight("ios", "keyboardWillShow", { endCoordinates: { height: 300 } }, 0, degenerate as any), 300, `valid height-only 300 survives degenerate screenHeight=${String(degenerate)}`);
    assert.equal(nextNativeKeyboardHeight("ios", "keyboardWillShow", { endCoordinates: { screenY: -1 } }, 5000, degenerate as any), 1200, `previous fallback still bounded by safe max with screenHeight=${String(degenerate)}`);
    assert.equal(nextNativeKeyboardHeight("ios", "keyboardWillShow", { endCoordinates: { height: 5000 } }, 0, degenerate as any), 1200, `huge height capped at safe max with screenHeight=${String(degenerate)}`);
  }
  // Valid frames still clamp to the provided screen and preserve normal values.
  assert.equal(nextNativeKeyboardHeight("ios", "keyboardWillShow", { endCoordinates: { height: 300 } }, 0, 844), 300);
  assert.equal(nextNativeKeyboardHeight("ios", "keyboardWillShow", { endCoordinates: { height: 500 } }, 0, 390), 390);
  assert.equal(nextNativeKeyboardHeight("ios", "keyboardWillChangeFrame", { endCoordinates: { height: 260, screenY: 190 } }, 0, 390), 200);
  for (const hideEvent of ["keyboardWillHide", "keyboardDidHide"]) {
    assert.equal(nextNativeKeyboardHeight("ios", hideEvent, { endCoordinates: { screenY: -1, height: 5000 } }, 5000, 390), 0);
  }
  // Single exported authority itself is total for malformed/overflowing inputs.
  const clampKeyboardHeightToScreen = (keyboard as any).clampKeyboardHeightToScreen as (height: unknown, screenHeight?: unknown) => number;
  assert.equal(typeof clampKeyboardHeightToScreen, "function", "single clamp authority is exported");
  assert.equal(clampKeyboardHeightToScreen(500, 390), 390);
  assert.equal(clampKeyboardHeightToScreen(5000, 844), 844);
  assert.equal(clampKeyboardHeightToScreen(300, 0), 300, "v0.8.12: unavailable zero screenHeight never zeroes real keyboard height");
  assert.equal(clampKeyboardHeightToScreen(300, -10), 300);
  assert.equal(clampKeyboardHeightToScreen(300, Number.POSITIVE_INFINITY), 300);
  assert.equal(clampKeyboardHeightToScreen(5000, 0), 1200, "safe max bound when screen unavailable");
  assert.equal(clampKeyboardHeightToScreen(1e306, 844), 844);
  assert.equal(clampKeyboardHeightToScreen(Number.MAX_VALUE, 844), 844);
  assert.equal(clampKeyboardHeightToScreen(Number.NaN, 844), 0);
  assert.equal(clampKeyboardHeightToScreen(-1, 844), 0);
});

test("R3 W-01 极大有限值防溢出：normalizeKeyboardHeight / resolveNativeKeyboardInset 永不为 Infinity/NaN", () => {
  for (const huge of [1e306, Number.MAX_VALUE]) {
    const normalized = normalizeKeyboardHeight(huge);
    assert.ok(Number.isFinite(normalized) && normalized > 0, `normalize(${String(huge)}) finite positive (got ${String(normalized)})`);
    const normalizedAgain = normalizeKeyboardHeight(normalized);
    assert.ok(Number.isFinite(normalizedAgain), "normalization remains finite/idempotent enough");
    for (const input of [
      { nativeKeyboardHeight: huge, containerHeight: 844, baselineHeight: 844, safeAreaBottom: 0 },
      { nativeKeyboardHeight: huge, containerHeight: 844, baselineHeight: 844, safeAreaBottom: Number.MAX_VALUE },
      { nativeKeyboardHeight: huge, containerHeight: 508, baselineHeight: 844, safeAreaBottom: 34 },
      { nativeKeyboardHeight: Number.MAX_VALUE, containerHeight: 0, baselineHeight: null, safeAreaBottom: 0 },
    ]) {
      const res = resolveNativeKeyboardInset(input);
      for (const key of ["paddingBottom", "keyboardHeight"] as const) {
        assert.ok(Number.isFinite(res[key]), `${key} finite for input ${JSON.stringify(input)} got ${String(res[key])}`);
        assert.ok(res[key] >= 0, `${key} non-negative`);
      }
      assert.equal(typeof res.active, "boolean");
    }
  }
  assert.equal(normalizeKeyboardHeight(Number.POSITIVE_INFINITY), 0);
  assert.equal(normalizeKeyboardHeight(Number.NaN), 0);
  assert.equal(normalizeKeyboardHeight("1e309"), 0, "numeric string overflowing Number is rejected to 0");
});

test("R3 W-02 Web 非有限 offsetTop 整帧 fail-closed 归零：readWebViewport present=false、resolve 返回零遮挡，有限负值仍按 r2 钳制", () => {
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    assert.deepEqual(readWebViewport({ innerHeight: 844, visualViewport: { height: 544, offsetTop: bad } }), { present: false, innerHeight: 0, height: 0, offsetTop: 0 }, `read offsetTop=${String(bad)}`);
    const direct = resolveWebKeyboardInset({ windowInnerHeight: 844, viewportHeight: 544, viewportOffsetTop: bad, containerHeight: 844 });
    assert.deepEqual({ paddingBottom: direct.paddingBottom, keyboardHeight: direct.keyboardHeight, active: direct.active }, { paddingBottom: 0, keyboardHeight: 0, active: false }, `resolveWeb offsetTop=${String(bad)}`);
    const dispatched = resolveKeyboardInset({ platform: "web", windowInnerHeight: 844, viewportPresent: true, viewportHeight: 544, viewportOffsetTop: bad, containerHeight: 844 });
    assert.equal(dispatched.paddingBottom, 0);
    assert.equal(dispatched.keyboardHeight, 0);
    assert.equal(dispatched.active, false);
    assert.equal(computeVisualViewportObscured(844, 544, bad), 0);
  }
  // Missing offsetTop defaults to 0; finite negative values keep r2 clamp-to-zero semantics.
  assert.deepEqual(readWebViewport({ innerHeight: 844, visualViewport: { height: 544 } }), { present: true, innerHeight: 844, height: 544, offsetTop: 0 });
  assert.deepEqual(readWebViewport({ innerHeight: 844, visualViewport: { height: 544, offsetTop: -24 } }), { present: true, innerHeight: 844, height: 544, offsetTop: 0 });
  assert.equal(resolveWebKeyboardInset({ windowInnerHeight: 844, viewportHeight: 544, viewportOffsetTop: -24, containerHeight: 844 }).paddingBottom, 300);
  assert.equal(resolveWebKeyboardInset({ windowInnerHeight: 844, viewportHeight: 544, viewportOffsetTop: 0, containerHeight: 844 }).paddingBottom, 300);
});
