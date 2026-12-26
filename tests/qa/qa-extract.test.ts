import { test } from "node:test";
import assert from "node:assert/strict";
import { extractTurnContext, stripInjectedNoise, parseChoiceSubmitFence, pairDraftsWithCalls } from "../../server/qa/extract.ts";
import { buildChoiceSubmitMessage, choiceInputKey, choiceCardInputSchema } from "../../shared/choices.ts";
import { userEntry, assistantEntry, toolEntry, rawEntry, validCardInput } from "./helpers.ts";

test("R145 抽取: 真实 user + 多段 assistant 原文逐字符保留，reasoning/tool_call/todo/error/plugin/todo 全部剔除", () => {
  const userText = "请帮我核对发布清单：\n- 第一项  <保留我的尖括号>\n- 第二项 [文档](https://example.com)";
  const a1 = "## 结论\n\n第一段原文，含 `code` 与 emoji 🚀。\n\n";
  const a2 = "第二段原文：不要改写、不要摘要，保留末尾空白   \n";
  const entries = [
    userEntry("t-1", 1, userText, { messageId: "user-real-1" }),
    rawEntry("t-1", 2, { type: "reasoning", text: "内部推理不可见" }),
    rawEntry("t-1", 3, { type: "todo", items: [{ id: "1", text: "隐藏待办" }] }),
    toolEntry("t-1", 4, validCardInput()),
    rawEntry("t-1", 5, { type: "error", message: "内部错误" }),
    rawEntry("t-1", 6, { type: "plugin", kind: "session-workbench-choices", data: {} }),
    rawEntry("t-1", 7, { type: "compaction", summary: "压缩摘要" }),
    rawEntry("t-1", 8, { type: "provider_switch", from: "a", to: "b" }),
    assistantEntry("t-1", 9, a1),
    assistantEntry("t-1", 10, a2, { messageId: "a-2" }),
    // 其他回合条目不得混入
    assistantEntry("t-2", 11, "另一个回合"),
  ];
  const turn = extractTurnContext(entries as any, "t-1");
  assert.equal(turn.hasRealUser, true);
  assert.equal(turn.user.length, 1);
  assert.equal(turn.user[0]!.text, userText);
  assert.equal(turn.user[0]!.messageId, "user-real-1");
  assert.deepEqual(turn.assistant.map(a => a.text), [a1, a2], "原文逐字符保留，不 trim 不改写");
  const rendered = JSON.stringify(turn);
  for (const forbidden of ["内部推理不可见", "隐藏待办", "内部错误", "压缩摘要", "provider_switch", "request_user_choices"]) {
    assert.equal(rendered.includes(forbidden), false, `原文不得包含 ${forbidden}`);
  }
  assert.deepEqual(turn.completedChoiceCalls.map(c => c.callId), ["call-t-1-4"]);
});

test("R145 抽取: 原生 <paseo-message/> 信封与 XML 噪音剥离，用户真实正文保留", () => {
  const real = "这是我的真实问题：为什么发布失败？";
  const marker = `<paseo-message kind="user-message" message-id="u1" length="${real.length}" />`;
  const withEnvelope = `${real}${marker}`;
  const stripped = stripInjectedNoise(withEnvelope);
  assert.equal(stripped.text, real);
  assert.equal(stripped.hasRealContent, true);
  assert.equal(stripped.changed, true);
  // agent-notification / schedule / change-request-update / agent-message 整段丢弃
  const noiseBody = "子会话已完成：secret-body-should-not-leak";
  for (const kind of ["agent-notification", "agent-message", "schedule", "change-request-update"]) {
    const m = `<paseo-message kind="${kind}" message-id="x" length="${noiseBody.length}" />`;
    const r = stripInjectedNoise(`${noiseBody}${m}`);
    assert.equal(r.text.trim(), "", `${kind} 整段不得当用户原文`);
  }
  // XML 成对块（含跨行/属性/嵌套同名）与残留自闭合标记
  const xml = `开头真实引用\n<agent-notification id="1">\n<agent-notification>inner</agent-notification>\n通知正文\n</agent-notification>\n< paseo-system id="2">sys</paseo-system>`.replace("< paseo", "<paseo");
  const xr = stripInjectedNoise(xml);
  assert.equal(xr.text.includes("通知正文"), false);
  assert.equal(xr.text.includes("sys"), false);
  assert.ok(xr.text.includes("开头真实引用"));
  const leftover = stripInjectedNoise(`正文保留<paseo-message kind="schedule" message-id="s" length="5" />`);
  assert.ok(leftover.text.includes("正文保留"));
  assert.equal(leftover.text.includes("<paseo-message"), false);
});

test("R145 抽取: 已知程序生成消息整条不入（goal/ask/自检/跨主机模板），真实引用不被误删", () => {
  const cases: Array<[string, string, string]> = [
    ["goal-continue", "session-workbench:goal-continue:a1:1", "继续执行会话目标：发布 v0.8.0"],
    ["goal-relay", "session-workbench:goal-relay:a1", "【会话目标】接力继续"],
    ["requirement-wake", "session-workbench:goal-requirement-wake:a1", "【需求看守】继续推进"],
    ["ask-wake", "session-workbench:ask-without-card-wake:a1", "请调用 request_user_choices"],
    ["self-check", "m-random", "【提问未发卡 · 自检】请检查是否漏发卡"],
    ["goal-title", "m-random2", "【会话目标】你有一个进行中的目标"],
    ["cho-load", "cho-elastic-wake-123", "[跨主机实时负载]（仅会话数观测）共 4 台可承接主机，若无待派任务可忽略本提醒"],
  ];
  for (const [name, messageId, text] of cases) {
    const r = stripInjectedNoise(text, { messageId });
    assert.equal(r.hasRealContent, false, `${name} 必须整条丢弃`);
  }
  // 用户真实引用这些词（不是整条模板）必须保留
  const quoted = "为什么【会话目标】提醒没有出现？我想了解 [跨主机实时负载] 的设计";
  const kept = stripInjectedNoise(quoted);
  assert.equal(kept.text, quoted);
  assert.equal(kept.hasRealContent, true);
  const mixed = "请解释【会话目标】这段话的意思";
  assert.equal(stripInjectedNoise(mixed).text, mixed);
  // 真实用户点击回传/专注页追问命名空间不得当噪音
  const click = "session-workbench:choices:a1:c-1";
  assert.equal(stripInjectedNoise("正常文字", { messageId: click }).hasRealContent, true);
  assert.equal(stripInjectedNoise("正常文字", { messageId: "session-workbench:qa:follow:qa-1:u" }).hasRealContent, true);
});

test("R145 抽取: 纯内部噪音回合 hasRealUser=false；混合消息只删注入保留真实文字", () => {
  const entries = [
    userEntry("t-noise", 1, "<agent-notification>subagent done</agent-notification>"),
    userEntry("t-noise", 2, "【会话目标】自动续跑", { messageId: "session-workbench:goal-continue:a1:x" }),
    assistantEntry("t-noise", 3, "AI 很长回复但无真实用户"),
  ];
  const turn = extractTurnContext(entries as any, "t-noise");
  assert.equal(turn.hasRealUser, false);
  assert.equal(turn.user.length, 0);
  assert.equal(turn.assistant.length, 1);

  const mixed = extractTurnContext([
    userEntry("t-mix", 1, "真实问题\n<agent-notification>内部噪音</agent-notification>"),
    assistantEntry("t-mix", 2, "回答"),
  ] as any, "t-mix");
  assert.equal(mixed.hasRealUser, true);
  assert.equal(mixed.user[0]?.text?.trim(), "真实问题", "整行边界注入块被剥离，真实正文保留");
  const inlineQuoted = "为什么 <agent-notification>任务完成</agent-notification> 没有显示？";
  const quoted = extractTurnContext([
    userEntry("t-quote", 1, inlineQuoted),
    assistantEntry("t-quote", 2, "回答"),
  ] as any, "t-quote");
  assert.equal(quoted.user[0]?.text, inlineQuoted, "用户提问里引用的标签片段不得当注入噪音剥离");
});

test("R145 抽取: 用户点击选择回传解析为 userAction，不把机器围栏当正文；附件图片保留", () => {
  const input = choiceCardInputSchema.parse(validCardInput({ allowNote: true }));
  const card: any = { cardId: "c-3", title: input.title, inputKey: choiceInputKey(input), items: input.items, actions: input.actions, mode: "multi", allowNote: true, groups: [], createdAt: 1, expiresAt: 2, submission: null };
  const sub = { action: "send_selected", selectedIds: ["opt-a"], note: "请优先", messageId: "session-workbench:choices:a1:c-3", submittedAt: 123, sendFailed: false };
  const msg = buildChoiceSubmitMessage(card, sub as any);
  const parsed = parseChoiceSubmitFence(msg);
  assert.ok(parsed);
  assert.equal(parsed!.cardId, "c-3");
  assert.equal(parsed!.action, "send_selected");
  assert.deepEqual(parsed!.selectedIds, ["opt-a"]);
  assert.equal(parsed!.note, "请优先");
  const images = [{ id: "img1", fileName: "shot.png", mimeType: "image/png", size: 1234, path: "C:/secret/shot.png" }];
  const turn = extractTurnContext([
    userEntry("t-click", 1, msg, { messageId: "session-workbench:choices:a1:c-3", images }),
    assistantEntry("t-click", 2, "收到"),
  ] as any, "t-click");
  assert.equal(turn.hasRealUser, true);
  assert.equal(turn.user[0]!.userAction?.action, "send_selected");
  assert.deepEqual(turn.user[0]!.userAction?.selectedIds, ["opt-a"]);
  assert.equal(turn.user[0]!.userAction?.note, "请优先");
  assert.equal(turn.user[0]!.text ?? "", "", "机器围栏与指引语不得作为正文");
  assert.equal(turn.user[0]!.images?.length, 1);
  assert.equal(turn.user[0]!.images![0]!.fileName, "shot.png");
});

test("R145 抽取: 只有 completed 且 error==null 的 request_user_choices 调用参与配对，running/failed/canceled 不配", () => {
  const input1 = validCardInput({ title: "卡一" });
  const input2 = validCardInput({ title: "卡二" });
  const input3 = validCardInput({ title: "卡三" });
  const entries = [
    userEntry("t-calls", 1, "请给我选项"),
    toolEntry("t-calls", 2, input1, { callId: "call-ok-1", status: "completed", error: null }),
    toolEntry("t-calls", 3, input2, { callId: "call-running", status: "running", error: null }),
    toolEntry("t-calls", 4, input2, { callId: "call-failed", status: "failed", error: { message: "x" } }),
    toolEntry("t-calls", 5, input2, { callId: "call-canceled", status: "canceled", error: null }),
    toolEntry("t-calls", 6, input2, { callId: "call-completed-error", status: "completed", error: { message: "boom" } }),
    toolEntry("t-calls", 7, input2, { callId: "call-ok-2", status: "completed", error: null }),
    toolEntry("t-calls", 8, input1, { callId: "call-ok-3", status: "completed", error: null }),
    assistantEntry("t-calls", 9, "请选择"),
  ];
  const turn = extractTurnContext(entries as any, "t-calls");
  assert.deepEqual(turn.completedChoiceCalls.map(c => c.callId), ["call-ok-1", "call-ok-2", "call-ok-3"]);
  assert.deepEqual(turn.completedChoiceCalls.map(c => c.inputKey), [choiceInputKey(choiceCardInputSchema.parse(input1)), choiceInputKey(choiceCardInputSchema.parse(input2)), choiceInputKey(choiceCardInputSchema.parse(input1))]);
  const drafts = [
    { cardId: "c-1", inputKey: choiceInputKey(choiceCardInputSchema.parse(input1)), stageId: "qs-1" },
    { cardId: "c-2", inputKey: choiceInputKey(choiceCardInputSchema.parse(input2)), stageId: "qs-2" },
    { cardId: "c-3", inputKey: choiceInputKey(choiceCardInputSchema.parse(input3)), stageId: "qs-3" },
  ];
  const pairs = pairDraftsWithCalls(drafts as any, turn.completedChoiceCalls);
  assert.deepEqual(pairs.map(p => [p.draft.cardId, p.callId]), [["c-1", "call-ok-1"], ["c-2", "call-ok-2"]]);
});
