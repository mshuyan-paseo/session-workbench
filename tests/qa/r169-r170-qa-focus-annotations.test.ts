import { test } from "node:test";
import assert from "node:assert/strict";
import {
  nextNativeKeyboardHeight,
  qaKeyboardEventNames,
  readWebViewport,
} from "../../client/qa/qa-keyboard-inset.ts";
import { createEditorController } from "../../client/annotations/editor-state.ts";

/**
 * R169 + R170 pure contract tests (no React/RN runtime):
 *  - R169 keyboard hardening: every iOS/Android show/change/hide event is subscribed and the
 *    effective covered height uses the screen-height/screenY geometry even when only screenY
 *    (no endCoordinates.height) is supplied by a RN version.
 *  - R170 root-cause editor modal host ownership: a full-screen surface activates one top host
 *    token so underlying composer pills can never render a second EditorModal.
 */

const ALL_NATIVE_KEYBOARD_EVENTS = [
  "keyboardWillShow",
  "keyboardDidShow",
  "keyboardWillChangeFrame",
  "keyboardDidChangeFrame",
  "keyboardWillHide",
  "keyboardDidHide",
];

test("R169 keyboard events: iOS and Android both subscribe show/change-frame/hide in will+did variants", () => {
  assert.deepEqual([...qaKeyboardEventNames("ios")], ALL_NATIVE_KEYBOARD_EVENTS);
  assert.deepEqual([...qaKeyboardEventNames("android")], ALL_NATIVE_KEYBOARD_EVENTS);
  assert.deepEqual([...qaKeyboardEventNames("web")], []);
  assert.deepEqual([...qaKeyboardEventNames(null)], []);
});

test("R169 keyboard geometry: screen-height minus endCoordinates.screenY yields covered height even when height field is absent", () => {
  const screenHeight = 844;
  // Typical iOS/Android event carrying both fields: screenY coverage wins/clips.
  assert.equal(nextNativeKeyboardHeight("ios", "keyboardWillShow", { endCoordinates: { height: 336, screenY: 544 } }, 0, screenHeight), 300);
  assert.equal(nextNativeKeyboardHeight("android", "keyboardDidShow", { endCoordinates: { height: 300, screenY: 600 } }, 0, screenHeight), 244);
  // RN variant exposing only endCoordinates.screenY: derive the effective height from screen height.
  assert.equal(nextNativeKeyboardHeight("ios", "keyboardWillChangeFrame", { endCoordinates: { screenY: 544 } }, 0, screenHeight), 300);
  assert.equal(nextNativeKeyboardHeight("android", "keyboardDidChangeFrame", { endCoordinates: { screenY: 600 } }, 0, screenHeight), 244);
  // A full-screen page whose window excludes the status bar still uses the screen coordinate system.
  assert.equal(nextNativeKeyboardHeight("ios", "keyboardWillShow", { endCoordinates: { height: 300, screenY: 544 } }, 0, 844), 300);
  // Off-screen screenY means the keyboard is gone, even without a height field.
  assert.equal(nextNativeKeyboardHeight("ios", "keyboardWillChangeFrame", { endCoordinates: { screenY: 844 } }, 300, screenHeight), 0);
  assert.equal(nextNativeKeyboardHeight("android", "keyboardDidChangeFrame", { endCoordinates: { screenY: 850 } }, 244, screenHeight), 0);
  // Only height is the legacy fallback; malformed/absent payloads keep the previous height.
  assert.equal(nextNativeKeyboardHeight("ios", "keyboardWillShow", { endCoordinates: { height: 336 } }, 0, screenHeight), 336);
  assert.equal(nextNativeKeyboardHeight("ios", "keyboardWillShow", {}, 120, screenHeight), 120);
  assert.equal(nextNativeKeyboardHeight("ios", "keyboardWillShow", null, 120, screenHeight), 120);
  // Any hide variant resets to zero immediately.
  for (const eventName of ["keyboardWillHide", "keyboardDidHide"]) {
    assert.equal(nextNativeKeyboardHeight("ios", eventName, { endCoordinates: { height: 300, screenY: 544 } }, 300, screenHeight), 0);
  }
});

test("R169 visualViewport: innerHeight versus visualViewport height/offsetTop stays the authoritative web source", () => {
  assert.deepEqual(readWebViewport({ innerHeight: 844, visualViewport: { height: 544, offsetTop: 0 } }), { present: true, innerHeight: 844, height: 544, offsetTop: 0 });
  assert.deepEqual(readWebViewport({ innerHeight: 844, visualViewport: { height: 544, offsetTop: 12 } }), { present: true, innerHeight: 844, height: 544, offsetTop: 12 });
  assert.deepEqual(readWebViewport({ innerHeight: 844, visualViewport: { height: 844, offsetTop: 0 } }), { present: true, innerHeight: 844, height: 844, offsetTop: 0 });
});

test("R170 editor modal host ownership: activating a top surface token suppresses underlying default-host modals and is idempotently released", () => {
  const editor = createEditorController() as any;
  assert.equal(typeof editor.activateHost, "function");
  assert.equal(typeof editor.getActiveHost, "function");
  assert.equal(editor.getActiveHost(), "default");
  let notifications = 0;
  const unsubscribe = editor.subscribeEditor(() => { notifications += 1; });
  const releaseQa = editor.activateHost("qa-focus");
  assert.equal(editor.getActiveHost(), "qa-focus");
  assert.equal(notifications, 1);
  // Nested/duplicate activation keeps the top surface authoritative until its own release.
  const releaseNested = editor.activateHost("nested");
  assert.equal(editor.getActiveHost(), "nested");
  releaseNested();
  assert.equal(editor.getActiveHost(), "qa-focus");
  releaseQa();
  assert.equal(editor.getActiveHost(), "default");
  releaseQa();
  assert.equal(editor.getActiveHost(), "default");
  unsubscribe();
});
