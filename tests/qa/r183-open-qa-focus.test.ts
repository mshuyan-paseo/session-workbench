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

test("R183 r2 openQaFocus: 纯空白 agentId（空串/空格/制表/换行）一律判无效返回 false 且不调用 openScreen", () => {
  let called = 0;
  for (const bad of ["", " ", "   ", "\t", "\n", " \t\r\n "]) {
    assert.equal(openQaFocus(() => { called += 1; }, bad), false, `纯空白 agentId 必须无效: ${JSON.stringify(bad)}`);
  }
  assert.equal(called, 0);
});

test("R183 r2 openQaFocus: openScreen 返回 thenable（异步 rejecting Promise / 自定义 thenable）时捕获拒绝且零未处理拒绝", async () => {
  let unhandled = 0;
  const onUnhandled = () => { unhandled += 1; };
  process.on("unhandledRejection", onUnhandled);
  try {
    assert.equal(openQaFocus(() => Promise.reject(new Error("async host route failure")), "agent-async"), true);
    assert.equal(openQaFocus(() => ({ then(_resolve: (value: unknown) => void, reject: (reason: unknown) => void) { reject(new Error("custom thenable failure")); } }), "agent-thenable"), true);
    assert.equal(openQaFocus(() => ({ get then(): never { throw new Error("hostile then getter"); } }), "agent-hostile"), true);
    await new Promise<void>(resolve => setTimeout(resolve, 30));
    assert.equal(unhandled, 0, "thenable 拒绝必须被 openQaFocus 捕获，不得成为未处理拒绝");
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});
