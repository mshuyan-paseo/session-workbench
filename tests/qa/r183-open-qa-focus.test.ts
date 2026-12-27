import test from "node:test";
import assert from "node:assert/strict";
import { openQaFocus, qaFocusOpenRequest } from "../../client/qa/open-focus.ts";
import { QA_FOCUS_SCREEN_ID } from "../../shared/qa-contract.ts";

test("R183 openQaFocus: 一步调用 openScreen 打开当前 agentId 的问答专注页且只传 agentId", () => {
  const calls: unknown[] = [];
  const ok = openQaFocus((input: unknown) => { calls.push(input); }, "agent-42");
  assert.equal(ok, true);
  assert.deepEqual(calls, [{ screenId: QA_FOCUS_SCREEN_ID, params: { agentId: "agent-42" } }]);
  assert.deepEqual(qaFocusOpenRequest("agent-42"), { screenId: "session-workbench-qa-focus", params: { agentId: "agent-42" } });
});

test("R183 openQaFocus: 极端老宿主无 openScreen/非函数/空 agentId 一律安全返回 false 零抛错", () => {
  for (const host of [undefined, null, {}, { openScreen: null }, { openScreen: "nope" }, 0]) {
    assert.equal(openQaFocus(host, "a1"), false);
  }
  let called = 0;
  assert.equal(openQaFocus(() => { called += 1; }, ""), false);
  assert.equal(called, 0);
});

test("R183 openQaFocus: openScreen 抛错被吞掉返回 false，绝不拖垮主时间线渲染", () => {
  assert.equal(openQaFocus(() => { throw new Error("host route unavailable"); }, "a1"), false);
  assert.equal(typeof qaFocusOpenRequest("a1").params.agentId, "string");
});
