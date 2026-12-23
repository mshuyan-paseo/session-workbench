import { test } from "node:test";
import assert from "node:assert/strict";
import { createFakePaseo, createHarness, validInput, type HookFn } from "./helpers.ts";
import { CHOICES_METADATA_KEY, CHOICES_TOOL } from "../../shared/choices.ts";
import { createChoiceHandlers } from "../../server/choices/index.ts";

const RESOLVE_TOOL = "resolve_user_choices";
const summarize = (raw: unknown, now = Date.now()) => {
  // 通过命名空间式读取避免旧代码缺失导出导致整文件导入崩溃（红基线逐条失败）。
  return (requireChoices() as any).summarizePendingChoices?.(raw, now);
};
import * as choicesModule from "../../shared/choices.ts";
function requireChoices() { return choicesModule; }

async function r50Fixture(options: { onChoicesChanged?: (agentId: string) => void } = {}) {
  const paseo = createFakePaseo();
  const harness = createHarness(paseo.api as any);
  const handlers = createChoiceHandlers({ onChoicesChanged: (id: string) => options.onChoicesChanged?.(id) } as any);
  const request = {
    background: false, purpose: "interactive", labels: {},
    appendSystemPrompt: [], tools: [],
    capabilities: { tools: true, appendSystemPrompt: true, disabledTools: [] },
  };
  const opened = await handlers.openBefore({ request } as any) as { tools: Array<{ name: string; execute: HookFn }>; appendSystemPrompt?: string[] } | undefined;
  const tools = opened?.tools ?? [];
  const toolContext = (agentId: string) => ({ agent: { id: agentId }, paseo: paseo.api, notifications: {}, signal: new AbortController().signal }) as any;
  const callTool = async (name: string, agentId: string, input: unknown) => {
    const tool = tools.find(t => t.name === name);
    assert.ok(tool, `工具 ${name} 必须已附着（实际：${tools.map(t => t.name).join(",")}）`);
    const result = await tool!.execute(input, toolContext(agentId)) as { structuredContent?: any; text?: string; isError?: boolean };
    return { ...(result.structuredContent ?? { text: result.text }), isError: result.isError ?? false };
  };
  const requestChoices = (agentId: string, input: unknown) => callTool(CHOICES_TOOL, agentId, input);
  const resolveChoices = (agentId: string, input: unknown) => callTool(RESOLVE_TOOL, agentId, input);
  const callControl = (input: unknown) => handlers.control(input as any, { paseo: paseo.api } as any) as Promise<any>;
  const fireArchive = (agentId: string) => handlers.archiveAfter({ agent: paseo.hookAgent(agentId), archivedAt: new Date().toISOString() } as any, { paseo: paseo.api } as any);
  return {
    paseo, opened, tools, callTool, requestChoices, resolveChoices, callControl, fireArchive,
    async dispose() { await handlers.dispose(); },
  };
}

test("R50 服务: 根会话附着 request_user_choices + resolve_user_choices 与统一提示词", async () => {
  const f = await r50Fixture();
  assert.ok(f.tools.some(t => t.name === CHOICES_TOOL));
  assert.ok(f.tools.some(t => t.name === RESOLVE_TOOL), "必须注入 resolve_user_choices");
  const prompt = (f.opened?.appendSystemPrompt ?? []).join("\n");
  assert.ok(prompt.includes(RESOLVE_TOOL));
  await f.dispose();
});

test("R50 服务: single/content 落盘字段与默认 text 主按钮，旧 multi 省略 mode 兼容", async () => {
  const f = await r50Fixture();
  const legacy = await f.requestChoices("a1", validInput());
  assert.equal(legacy.ok, true);
  let doc = f.paseo.readDoc("a1")!;
  const oldCard = doc.cards[legacy.cardId] as any;
  assert.equal(oldCard.mode, "multi");
  assert.equal(oldCard.allowNote, false);
  assert.equal(oldCard.resolved, null);

  const single = await f.requestChoices("a1", validInput({
    title: "请拍板发布方案", mode: "single", allowNote: true, notePlaceholder: "补充理由",
    items: [{ id: "opt-a", label: "方案 A", defaultChecked: true }, { id: "opt-b", label: "方案 B" }],
  }));
  assert.equal(single.ok, true, JSON.stringify(single));
  doc = f.paseo.readDoc("a1")!;
  const singleCard = doc.cards[single.cardId] as any;
  assert.equal(singleCard.mode, "single");
  assert.equal(singleCard.allowNote, true);
  assert.equal(singleCard.notePlaceholder, "补充理由");
  assert.equal(singleCard.resolved, null);

  const text = await f.requestChoices("a1", { title: "请用一句话说明下一步", mode: "text", items: [{ id: "q1", label: "先发日报" }] });
  assert.equal(text.ok, true, JSON.stringify(text));
  doc = f.paseo.readDoc("a1")!;
  const textCard = doc.cards[text.cardId] as any;
  assert.equal(textCard.mode, "text");
  assert.deepEqual(textCard.items.map((i: any) => i.id), ["q1"]);
  assert.equal(textCard.actions[0].id, "submit");
  assert.equal(textCard.actions[0].label, "提交回答");
  assert.equal(textCard.actions[0].submitsSelections, true);
  await f.dispose();
});

test("R50 服务: single 提交最多 1 项；真实提交以 queue 回传即刻消计数并通知 Goal 回调", async () => {
  const changes: string[] = [];
  const f = await r50Fixture({ onChoicesChanged: id => changes.push(id) });
  const single = await f.requestChoices("a1", validInput({
    mode: "single",
    items: [{ id: "opt-a", label: "方案 A" }, { id: "opt-b", label: "方案 B", defaultChecked: true }],
  }));
  const before = summarize(f.paseo.readDoc("a1"));
  assert.equal(before.count, 1);
  await assert.rejects(() => f.callControl({ agentId: "a1", action: "submit", cardId: single.cardId, actionId: "send_selected", selectedIds: ["opt-a", "opt-b"] }), /单选|最多|1 项/);
  assert.equal(f.paseo.calls.send.length, 0);
  assert.equal(changes.filter(id => id === "a1").length, 1, "创建成功必须通知一次 onChoicesChanged");

  const out = await f.callControl({ agentId: "a1", action: "submit", cardId: single.cardId, actionId: "send_selected", selectedIds: ["opt-b"] });
  assert.equal(out.card.state, "submitted");
  assert.deepEqual(out.card.submission.selectedIds, ["opt-b"]);
  assert.equal(f.paseo.calls.send.length, 1);
  assert.equal(f.paseo.calls.send[0].activeTurnBehavior, "queue", "回传消息必须改用 activeTurnBehavior: queue");
  assert.equal(changes.filter(id => id === "a1").length, 2, "提交成功必须通知 onChoicesChanged");
  const after = summarize(f.paseo.readDoc("a1"));
  assert.equal(after.count, 0, "提交事务落盘后 pending 计数立即归零");
  assert.deepEqual(after.cardIds, []);
  await f.dispose();
});

test("R50 服务: 多选/单选补充说明非空随 submission 落盘并进入回传 JSON；纯空白不携带", async () => {
  const f = await r50Fixture();
  const multi = await f.requestChoices("a1", validInput({ allowNote: true, notePlaceholder: "可选说明" }));
  const out = await f.callControl({
    agentId: "a1", action: "submit", cardId: multi.cardId, actionId: "send_selected",
    selectedIds: ["opt-a"], note: "  请今天优先发这条  ",
  });
  assert.equal(out.card.submission.note, "请今天优先发这条");
  const sent = JSON.parse(f.paseo.calls.send[0].text.split("\n")[1]);
  assert.equal(sent.note, "请今天优先发这条");

  const single = await f.requestChoices("a1", validInput({
    title: "单选说明留白", mode: "single", allowNote: true,
    items: [{ id: "opt-a", label: "A" }, { id: "opt-b", label: "B" }],
  }));
  const blank = await f.callControl({
    agentId: "a1", action: "submit", cardId: single.cardId, actionId: "send_selected",
    selectedIds: ["opt-a"], note: "   \n  ",
  });
  assert.equal("note" in blank.card.submission, false, "纯空白 note 不落盘不携带");
  const json = JSON.parse(f.paseo.calls.send[1].text.split("\n")[1]);
  assert.equal("note" in json, false);
  await f.dispose();
});

test("R50 服务: text 模式空回答拒绝/有文字或快捷文案通过；noteRequired:false 允许空提交", async () => {
  const f = await r50Fixture();
  const text = await f.requestChoices("a1", {
    title: "请补充你的想法", mode: "text",
    items: [{ id: "q1", label: "先发日报" }, { id: "q2", label: "先修缺陷" }],
  });
  await assert.rejects(() => f.callControl({ agentId: "a1", action: "submit", cardId: text.cardId, actionId: "submit", selectedIds: [], note: "   " }), /回答|输入|文字/);
  assert.equal(f.paseo.calls.send.length, 0);
  const ok = await f.callControl({ agentId: "a1", action: "submit", cardId: text.cardId, actionId: "submit", selectedIds: [], note: "先发日报" });
  assert.equal(ok.card.state, "submitted");
  assert.deepEqual(ok.card.submission.selectedIds, []);
  assert.equal(ok.card.submission.action, "submit");
  assert.equal(ok.card.submission.note, "先发日报");
  const sent = JSON.parse(f.paseo.calls.send[0].text.split("\n")[1]);
  assert.equal(sent.note, "先发日报");
  assert.deepEqual(sent.selectedIds, []);

  const optional = await f.requestChoices("a1", { title: "可选回答", mode: "text", noteRequired: false });
  const empty = await f.callControl({ agentId: "a1", action: "submit", cardId: optional.cardId, actionId: "submit", selectedIds: [] });
  assert.equal(empty.card.state, "submitted");
  assert.equal("note" in empty.card.submission, false);
  await f.dispose();
});

test("R50 服务: sendFailed 不再计入待确认（即刻消计数）；重试保持 queue/messageId/note", async () => {
  const f = await r50Fixture();
  const first = await f.requestChoices("a1", validInput({ title: "卡一", allowNote: true }));
  const second = await f.requestChoices("a1", validInput({ title: "卡二" }));
  assert.equal(summarize(f.paseo.readDoc("a1")).count, 2);
  f.paseo.failNextSend("网络中断");
  const failed = await f.callControl({ agentId: "a1", action: "submit", cardId: first.cardId, actionId: "send_selected", selectedIds: ["opt-a"], note: "补充" });
  assert.equal(failed.card.state, "send_failed");
  assert.equal(failed.card.submission.note, "补充");
  const pending = summarize(f.paseo.readDoc("a1"));
  assert.equal(pending.count, 1, "sendFailed 卡立即移出待确认计数");
  assert.deepEqual(pending.cardIds, [second.cardId]);
  assert.equal(f.paseo.calls.send[0].activeTurnBehavior, "queue");

  const retry = await f.callControl({ agentId: "a1", action: "submit", cardId: first.cardId, actionId: "send_selected", selectedIds: ["opt-a"], note: "补充" });
  assert.equal(retry.card.state, "submitted");
  assert.equal(f.paseo.calls.send.length, 2);
  assert.equal(f.paseo.calls.send[0].messageId, f.paseo.calls.send[1].messageId);
  assert.equal(f.paseo.calls.send[1].activeTurnBehavior, "queue");
  const resent = JSON.parse(f.paseo.calls.send[1].text.split("\n")[1]);
  assert.equal(resent.note, "补充");
  await f.dispose();
});

test("R50 服务: resolve_user_choices 按卡精准撤回、已撤回幂等零写、已提交拒绝、未知卡明确报错", async () => {
  const changes: string[] = [];
  const f = await r50Fixture({ onChoicesChanged: id => changes.push(id) });
  const first = await f.requestChoices("a1", validInput({ title: "卡一" }));
  const second = await f.requestChoices("a1", validInput({ title: "卡二" }));
  // 预置一个已提交卡以验证不可撤回。
  const submitted = await f.requestChoices("a1", validInput({ title: "已提交卡" }));
  await f.callControl({ agentId: "a1", action: "submit", cardId: submitted.cardId, actionId: "send_selected", selectedIds: ["opt-a"] });
  const writesBefore = f.paseo.calls.setMetadata.length;

  assert.equal(f.tools.some(t => t.name === RESOLVE_TOOL), true);
  const resolved = await f.resolveChoices("a1", { cardId: first.cardId, reason: "answered_in_chat", note: "已在聊天确认" });
  assert.equal(resolved.ok, true, JSON.stringify(resolved));
  const doc: any = f.paseo.readDoc("a1");
  assert.equal(doc.cards[first.cardId].resolved.reason, "answered_in_chat");
  assert.equal(doc.cards[first.cardId].resolved.note, "已在聊天确认");
  assert.equal(typeof doc.cards[first.cardId].resolved.at, "number");
  assert.equal(doc.cards[second.cardId].resolved, null, "不影响同会话其他未回答卡");
  assert.deepEqual(summarize(doc).cardIds, [second.cardId]);
  assert.equal(changes.filter(id => id === "a1").length, 5, "创建3次+提交1次+撤回1次均通知 Goal");

  const writesAfterFirst = f.paseo.calls.setMetadata.length;
  assert.ok(writesAfterFirst > writesBefore);
  const again = await f.resolveChoices("a1", { cardId: first.cardId, reason: "withdrawn" });
  assert.equal(again.ok, true, "已撤回幂等返回成功");
  assert.equal(again.alreadyResolved, true);
  assert.equal(f.paseo.calls.setMetadata.length, writesAfterFirst, "已撤回幂等零写入");
  assert.equal(changes.filter(id => id === "a1").length, 5, "幂等撤回不重复通知");

  const writesBeforeSubmitted = f.paseo.calls.setMetadata.length;
  const rejected = await f.resolveChoices("a1", { cardId: submitted.cardId, reason: "withdrawn" });
  assert.equal(rejected.isError, true);
  assert.equal(rejected.ok, false);
  assert.match(rejected.error, /已提交.*不可撤回|不可撤回.*已提交/);
  assert.equal(f.paseo.calls.setMetadata.length, writesBeforeSubmitted, "已提交卡撤回拒绝且零写入");

  const unknown = await f.resolveChoices("a1", { cardId: "c-999" });
  assert.equal(unknown.isError, true);
  assert.equal(unknown.ok, false);
  assert.match(unknown.error, /不存在/);
  // 默认 reason 为 withdrawn；note 可选。
  const secondResolve = await f.resolveChoices("a1", { cardId: second.cardId });
  assert.equal(secondResolve.ok, true);
  assert.equal((f.paseo.readDoc("a1") as any).cards[second.cardId].resolved.reason, "withdrawn");
  assert.equal(summarize(f.paseo.readDoc("a1")).count, 0);
  await f.dispose();
});

test("R50 服务: 子会话双层硬拦截——request/resolve 执行前实时核验 agents.get，命中 isError 且零写盘零发送", async () => {
  const childSignals: Array<{ name: string; setup: (paseo: ReturnType<typeof createFakePaseo>, agentId: string) => void }> = [
    { name: "labels paseo.parent-agent-id", setup: (p, id) => { p.ensureRecord(id).labels = { "paseo.parent-agent-id": "parent-1" }; } },
    { name: "labels paseo.parent-server-id", setup: (p, id) => { p.ensureRecord(id).labels = { "paseo.parent-server-id": "srv-cage" }; } },
    { name: "labels dsh-orchestrator.role=worker", setup: (p, id) => { p.ensureRecord(id).labels = { "dsh-orchestrator.role": "worker" }; } },
    { name: "parentAgentId 字段", setup: (p, id) => { p.ensureRecord(id).parentAgentId = "parent-1"; } },
    { name: "parentAgent 字段", setup: (p, id) => { p.ensureRecord(id).parentAgent = { id: "parent-1" }; } },
  ];
  for (const signal of childSignals) {
    const f = await r50Fixture();
    const childId = "child-1";
    signal.setup(f.paseo, childId);
    const writesBefore = f.paseo.calls.setMetadata.length;
    const attempts = f.paseo.calls.refresh.length;
    const res = await f.requestChoices(childId, validInput());
    assert.equal(res.isError, true, `${signal.name}: 必须 isError`);
    assert.equal(res.ok, false);
    assert.match(res.error, /子会话/);
    assert.match(res.error, /父会话|主控/);
    assert.equal(f.paseo.calls.setMetadata.length, writesBefore, `${signal.name}: 零写盘/零元数据`);
    assert.equal(f.paseo.calls.send.length, 0);
    assert.equal(f.paseo.readDoc(childId), null, `${signal.name}: 不得写入确认文档`);
    void attempts;
    // resolve 同样拒绝且零写入。
    const resolveRes = await f.resolveChoices(childId, { cardId: "c-1", reason: "withdrawn" });
    assert.equal(resolveRes.isError, true, `${signal.name}: resolve 必须 isError`);
    assert.match(resolveRes.error, /子会话/);
    assert.match(resolveRes.error, /父会话|主控/);
    assert.equal(f.paseo.calls.setMetadata.length, writesBefore);
    assert.equal(f.paseo.readDoc(childId), null);
    await f.dispose();
  }
});

test("R50 服务: 缺少 agents.get 时仍经 ref.refresh 实时核验子会话并零写盘；根会话正常放行", async () => {
  const f = await r50Fixture();
  const originalGet = (f.paseo.api.agents as any).get;
  (f.paseo.api.agents as any).get = undefined;
  try {
    f.paseo.ensureRecord("child-2").labels = { "paseo.parent-agent-id": "p" };
    const blocked = await f.requestChoices("child-2", validInput());
    assert.equal(blocked.isError, true);
    assert.match(blocked.error, /子会话/);
    assert.equal(f.paseo.calls.setMetadata.length, 0);
    assert.equal(f.paseo.readDoc("child-2"), null);
    f.paseo.ensureRecord("root-2");
    const root = await f.requestChoices("root-2", validInput());
    assert.equal(root.ok, true, JSON.stringify(root));
    assert.equal(f.paseo.calls.setMetadata.length, 1);
  } finally {
    (f.paseo.api.agents as any).get = originalGet;
    await f.dispose();
  }
});
