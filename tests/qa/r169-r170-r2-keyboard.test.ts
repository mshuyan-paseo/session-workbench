import { test } from "node:test";
import assert from "node:assert/strict";
import {
  computeVisualViewportObscured,
  nextNativeKeyboardHeight,
  qaKeyboardEventNames,
  readWebViewport,
  resolveWebKeyboardInset,
} from "../../client/qa/qa-keyboard-inset.ts";

/**
 * R169 r2 / SWV085-R169-02 + KB-S1:
 *  - six native events on both platforms across portrait/landscape screen heights;
 *  - negative / non-finite screenY is a malformed frame: reject it (keep previous valid height or 0);
 *  - effective covered height is strictly clamped to [0, max(0, screenHeight)] for every field shape;
 *  - Web visualViewport height/offsetTop and the derived obscured height are uniformly clamped to [0, innerHeight].
 */

const ALL_EVENTS = [
  "keyboardWillShow", "keyboardDidShow", "keyboardWillChangeFrame", "keyboardDidChangeFrame", "keyboardWillHide", "keyboardDidHide",
] as const;
const SHOW_EVENTS = ALL_EVENTS.slice(0, 4);
const ORIENTATIONS = [
  { name: "portrait", screenHeight: 844, screenY: 544, height: 336, expected: 300 },
  { name: "landscape", screenHeight: 390, screenY: 190, height: 260, expected: 200 },
] as const;

test("R169-r2 键盘矩阵: iOS/Android 六事件在竖屏/横屏下 all show/change-frame 都得到有效遮挡，will+did hide 均归零", () => {
  for (const platform of ["ios", "android"]) {
    assert.deepEqual([...qaKeyboardEventNames(platform)], [...ALL_EVENTS]);
    for (const orientation of ORIENTATIONS) {
      for (const eventName of SHOW_EVENTS) {
        const both = nextNativeKeyboardHeight(platform, eventName, { endCoordinates: { height: orientation.height, screenY: orientation.screenY } }, 0, orientation.screenHeight);
        assert.equal(both, orientation.expected, `${platform}/${eventName}/${orientation.name} height+screenY`);
        const yOnly = nextNativeKeyboardHeight(platform, eventName, { endCoordinates: { screenY: orientation.screenY } }, 0, orientation.screenHeight);
        assert.equal(yOnly, orientation.expected, `${platform}/${eventName}/${orientation.name} screenY-only`);
      }
      for (const hideEvent of ["keyboardWillHide", "keyboardDidHide"]) {
        assert.equal(nextNativeKeyboardHeight(platform, hideEvent, { endCoordinates: { height: orientation.height, screenY: orientation.screenY } }, orientation.expected, orientation.screenHeight), 0, `${platform}/${hideEvent}/${orientation.name}`);
      }
    }
  }
});

test("R169-r2 原生负/非有限 screenY 按畸形帧拒绝：保留上一有效高度，上一值非法/为 0 时返回 0", () => {
  const malformed = [-1, -24.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, "-12", "not-a-number"];
  for (const screenY of malformed) {
    for (const height of [undefined, 300]) {
      const coords: Record<string, unknown> = { screenY };
      if (height !== undefined) coords.height = height;
      const kept = nextNativeKeyboardHeight("ios", "keyboardDidChangeFrame", { endCoordinates: coords }, 220, 844);
      assert.equal(kept, 220, `malformed screenY=${String(screenY)} height=${String(height)} keeps previous valid`);
      const zero = nextNativeKeyboardHeight("android", "keyboardWillChangeFrame", { endCoordinates: coords }, 0, 844);
      assert.equal(zero, 0, `malformed screenY=${String(screenY)} with previous 0 stays 0`);
      const badPrev = nextNativeKeyboardHeight("ios", "keyboardWillShow", { endCoordinates: coords }, Number.NaN, 844);
      assert.equal(badPrev, 0, "non-finite previous normalizes to 0");
    }
  }
  // Missing / null screenY is not malformed: valid height still works and screenY is ignored.
  assert.equal(nextNativeKeyboardHeight("ios", "keyboardWillShow", { endCoordinates: { height: 300, screenY: null } }, 0, 844), 300);
  assert.equal(nextNativeKeyboardHeight("ios", "keyboardWillShow", { endCoordinates: { height: 300 } }, 0, 844), 300);
});

test("R169-r2 原生 covered 严格钳制到 [0, screenHeight]：超大 height-only/负 screenY 均不可能超过整屏高度", () => {
  assert.equal(nextNativeKeyboardHeight("ios", "keyboardWillShow", { endCoordinates: { height: 5000 } }, 0, 844), 844, "height-only over screen clamps to screenHeight");
  assert.equal(nextNativeKeyboardHeight("ios", "keyboardWillShow", { endCoordinates: { height: 5000, screenY: 544 } }, 0, 844), 300, "height and screenY keep min with covered");
  assert.equal(nextNativeKeyboardHeight("android", "keyboardDidShow", { endCoordinates: { height: 1000, screenY: 0 } }, 0, 390), 390, "landscape caps at full screen");
  assert.equal(nextNativeKeyboardHeight("android", "keyboardDidShow", { endCoordinates: { screenY: 0 } }, 0, 844), 844, "screenY at top covers at most full screen");
  // v0.8.12 Bug 1：screenHeight 不可用（<=0/非有限/缺失）时，真实的有限正数 height 绝不归零，改用安全上限 1200。
  assert.equal(nextNativeKeyboardHeight("ios", "keyboardWillShow", { endCoordinates: { height: 400 } }, 0, -844), 400, "negative screenHeight falls back to safe bound 1200");
  assert.equal(nextNativeKeyboardHeight("ios", "keyboardWillShow", { endCoordinates: { height: 400 } }, 0, 0), 400, "zero screenHeight falls back to safe bound, never zeroes real height");
  assert.equal(nextNativeKeyboardHeight("ios", "keyboardWillShow", { endCoordinates: { height: 400 } }, 0, undefined), 400, "omitted/non-finite screenHeight keeps finite positive height");
  assert.equal(nextNativeKeyboardHeight("ios", "keyboardWillShow", { endCoordinates: { height: 120 } }, 0, 844), 120, "normal smaller height remains unchanged");
});

function expectBounds(actual: number, innerHeight: number, label: string) {
  assert.ok(Number.isFinite(actual), `${label}: finite (got ${String(actual)})`);
  assert.ok(actual >= 0 && actual <= Math.max(0, innerHeight), `${label}: within [0, innerHeight=${innerHeight}] (got ${actual})`);
}

test("R169-r2-KB-S1 Web readWebViewport 对负 height/offsetTop 与超界值统一钳制到 [0, innerHeight]", () => {
  const negativeHeight = readWebViewport({ innerHeight: 844, visualViewport: { height: -120, offsetTop: 0 } });
  assert.deepEqual(negativeHeight, { present: true, innerHeight: 844, height: 0, offsetTop: 0 });
  const negativeOffset = readWebViewport({ innerHeight: 844, visualViewport: { height: 544, offsetTop: -24 } });
  assert.deepEqual(negativeOffset, { present: true, innerHeight: 844, height: 544, offsetTop: 0 });
  const bothNegative = readWebViewport({ innerHeight: 844, visualViewport: { height: -0.5, offsetTop: -999 } });
  assert.deepEqual(bothNegative, { present: true, innerHeight: 844, height: 0, offsetTop: 0 });
  const overHeight = readWebViewport({ innerHeight: 844, visualViewport: { height: 2000, offsetTop: 12 } });
  assert.deepEqual(overHeight, { present: true, innerHeight: 844, height: 844, offsetTop: 12 });
  const overOffset = readWebViewport({ innerHeight: 844, visualViewport: { height: 544, offsetTop: 900 } });
  assert.deepEqual(overOffset, { present: true, innerHeight: 844, height: 544, offsetTop: 844 });
  const negativeInner = readWebViewport({ innerHeight: -10, visualViewport: { height: 500, offsetTop: -3 } });
  assert.deepEqual(negativeInner, { present: true, innerHeight: 0, height: 0, offsetTop: 0 });
  // Existing non-negative values and malformed type fail-closed behavior stay unchanged.
  assert.deepEqual(readWebViewport({ innerHeight: 844, visualViewport: { height: 544, offsetTop: 12 } }), { present: true, innerHeight: 844, height: 544, offsetTop: 12 });
  assert.deepEqual(readWebViewport({ innerHeight: 844, visualViewport: { height: "x" } }), { present: false, innerHeight: 0, height: 0, offsetTop: 0 });
});

test("R169-r2-KB-S1 Web computeVisualViewportObscured / resolveWebKeyboardInset 钳制负值与超界值，遮挡始终在 [0, innerHeight]", () => {
  const cases: Array<[number, number, number, number, string]> = [
    [844, 544, 0, 300, "normal"],
    [844, 544, 12, 288, "offsetTop reduces obstruction"],
    [844, 544, -24, 300, "negative offsetTop clamps to 0"],
    [844, -120, 0, 844, "negative height clamps to 0 (worst-case full obstruction, never > innerHeight)"],
    [844, -120, -30, 844, "both negative clamp and cap at innerHeight"],
    [844, 544, -999, 300, "huge negative offset clamps"],
    [844, 900, 0, 0, "height > innerHeight stays zero obstruction"],
    [844, 900, -12, 0, "overheight + negative offset stays bounded"],
    [844, 544, 900, 0, "offsetTop > innerHeight clamps to no obstruction"],
    [844, 844, 0, 0, "closed"],
    [844, Number.NaN, 0, 0, "NaN height"],
    [844, Number.POSITIVE_INFINITY, 0, 0, "infinite height"],
    [844, 544, Number.NaN, 0, "NaN offset"],
    [Number.NaN, 544, 0, 0, "NaN innerHeight"],
    [0, -5, -5, 0, "zero innerHeight never produces positive obstruction"],
  ];
  for (const [inner, height, offset, expected, label] of cases) {
    const actual = computeVisualViewportObscured(inner, height, offset);
    assert.equal(actual, expected, label);
    expectBounds(actual, Number.isFinite(inner) ? Math.max(0, inner) : 0, label);
  }
  for (const [inner, height, offset] of [[844, 544, -24], [844, -120, 0], [844, 544, -999], [844, 900, -12], [844, 544, 900]] as const) {
    const resolved = resolveWebKeyboardInset({ windowInnerHeight: inner, viewportHeight: height, viewportOffsetTop: offset, containerHeight: 844 });
    expectBounds(resolved.paddingBottom, inner, `resolve padding (${height},${offset})`);
    expectBounds(resolved.keyboardHeight, inner, `resolve keyboardHeight (${height},${offset})`);
    assert.equal(resolved.paddingBottom, resolved.keyboardHeight, "non-adjusted padding equals bounded keyboard height");
  }
  const resolvedNegativeHeight = resolveWebKeyboardInset({ windowInnerHeight: 844, viewportHeight: -120, viewportOffsetTop: 0, containerHeight: 844 });
  assert.equal(resolvedNegativeHeight.active, true);
  assert.equal(resolvedNegativeHeight.keyboardHeight, 844);
  assert.equal(resolvedNegativeHeight.paddingBottom, 844);
  const resolvedNormal = resolveWebKeyboardInset({ windowInnerHeight: 844, viewportHeight: 544, viewportOffsetTop: 0, containerHeight: 844 });
  assert.deepEqual({ paddingBottom: resolvedNormal.paddingBottom, keyboardHeight: resolvedNormal.keyboardHeight, active: resolvedNormal.active }, { paddingBottom: 300, keyboardHeight: 300, active: true });
});
