import { test } from "node:test";
import assert from "node:assert/strict";
import { createFakePaseo, fixture, validInput } from "./helpers.ts";
import { CHOICES_METADATA_KEY, CHOICES_TOOL, MAX_CARDS } from "../../shared/choices.ts";
import { MetadataTransactionManager } from "../../server/metadata-tx.ts";
import { createChoiceHandlers } from "../../server/choices/index.ts";

test("create: 工具立即返回 awaiting_user + cardId，落盘 metadata", async () => {
  const f = await fixture();
  const res = await f.callTool("a1", validInput());
  assert.equal(res.ok, true);
  assert.equal(res.state, "awaiting_user");
  assert.ok(res.cardId);
  const doc = f.paseo.readDoc("a1");
  assert.ok(doc);
  assert.equal(doc!.agentId, "a1");
  assert.ok(doc!.cards[res.cardId]);
  assert.equal(doc!.cards[res.cardId].submission, null);
  await f.dispose();
});

test("create: 非法入参整批拒绝 isError，不落盘", async () => {
  const f = await fixture();
  const res = await f.callTool("a1", { title: "缺 items" });
  assert.equal(res.ok, false);
  assert.equal(res.isError, true);
  assert.equal(f.paseo.readDoc("a1"), null);
  await f.dispose();
});

test("submit: 首写获胜，回传消息含确定性 messageId 与 queue", async () => {
  const f = await fixture();
  const { cardId } = await f.callTool("a1", validInput());
  const out = await f.callControl({ agentId: "a1", action: "submit", cardId, actionId: "send_selected", selectedIds: ["opt-b"] });
  assert.equal(out.card.state, "submitted");
  assert.deepEqual(out.card.submission.selectedIds, ["opt-b"]);
  assert.equal(f.paseo.calls.send.length, 1);
  const sent = f.paseo.calls.send[0];
  assert.equal(sent.messageId, `session-workbench:choices:a1:${cardId}`);
  assert.equal(sent.activeTurnBehavior, "queue");
  assert.ok(sent.text.includes("<session-workbench-choices submitted>"));
  await f.dispose();
});

test("submit: 重复提交幂等，首写获胜不产生第二条消息", async () => {
  const f = await fixture();
  const { cardId } = await f.callTool("a1", validInput());
  await f.callControl({ agentId: "a1", action: "submit", cardId, actionId: "send_selected", selectedIds: ["opt-a"] });
  const again = await f.callControl({ agentId: "a1", action: "submit", cardId, actionId: "send_selected", selectedIds: ["opt-b"] });
  assert.equal(again.card.state, "submitted");
  assert.deepEqual(again.card.submission.selectedIds, ["opt-a"]);
  assert.equal(f.paseo.calls.send.length, 1);
  await f.dispose();
});

test("submit: 未知 actionId 或未知 selectedIds 拒绝，不落盘不发消息", async () => {
  const f = await fixture();
  const { cardId } = await f.callTool("a1", validInput());
  await assert.rejects(() => f.callControl({ agentId: "a1", action: "submit", cardId, actionId: "nope", selectedIds: [] }));
  await assert.rejects(() => f.callControl({ agentId: "a1", action: "submit", cardId, actionId: "send_selected", selectedIds: ["ghost"] }));
  assert.equal(f.paseo.calls.send.length, 0);
  assert.equal(f.paseo.readDoc("a1")!.cards[cardId].submission, null);
  await f.dispose();
});

test("submit: 纯动作 submitsSelections false 不携带勾选", async () => {
  const f = await fixture();
  const { cardId } = await f.callTool("a1", validInput());
  const out = await f.callControl({ agentId: "a1", action: "submit", cardId, actionId: "skip_today", selectedIds: [] });
  assert.equal(out.card.submission.action, "skip_today");
  assert.deepEqual(out.card.submission.selectedIds, []);
  await f.dispose();
});

test("submit: send 失败转 send_failed，选择保留，可重试且 messageId 不变", async () => {
  const f = await fixture();
  const { cardId } = await f.callTool("a1", validInput());
  f.paseo.failNextSend("网络中断");
  const out = await f.callControl({ agentId: "a1", action: "submit", cardId, actionId: "send_selected", selectedIds: ["opt-a"] });
  assert.equal(out.card.state, "send_failed");
  assert.ok(f.paseo.readDoc("a1")!.cards[cardId].submission);
  const retry = await f.callControl({ agentId: "a1", action: "submit", cardId, actionId: "send_selected", selectedIds: ["opt-a"] });
  assert.equal(retry.card.state, "submitted");
  assert.equal(f.paseo.calls.send.length, 2);
  assert.equal(f.paseo.calls.send[0].messageId, f.paseo.calls.send[1].messageId);
  await f.dispose();
});

test("submit: 已过期卡片拒绝提交", async () => {
  const f = await fixture();
  const { cardId } = await f.callTool("a1", validInput({ ttlHours: 1 }));
  const doc = f.paseo.readDoc("a1")!;
  doc.cards[cardId].expiresAt = Date.now() - 1000;
  f.paseo.seedDoc("a1", doc);
  await assert.rejects(() => f.callControl({ agentId: "a1", action: "submit", cardId, actionId: "send_selected", selectedIds: ["opt-a"] }));
  assert.equal(f.paseo.calls.send.length, 0);
  await f.dispose();
});

test("archive: 归档后卡片视图 archived，提交拒绝", async () => {
  const f = await fixture();
  const { cardId } = await f.callTool("a1", validInput());
  await f.fireArchive("a1");
  const out = await f.callControl({ agentId: "a1", action: "get" });
  const card = out.cards.find((c: any) => c.cardId === cardId);
  assert.equal(card.state, "archived");
  await assert.rejects(() => f.callControl({ agentId: "a1", action: "submit", cardId, actionId: "send_selected", selectedIds: ["opt-a"] }));
  await f.dispose();
});

test("prune: 超过 20 张淘汰最旧已提交卡，未提交卡不淘汰", async () => {
  const f = await fixture();
  const first = await f.callTool("a1", validInput({ title: "卡0" }));
  await f.callControl({ agentId: "a1", action: "submit", cardId: first.cardId, actionId: "send_selected", selectedIds: ["opt-a"] });
  for (let i = 1; i <= MAX_CARDS; i++) await f.callTool("a1", validInput({ title: `卡${i}` }));
  const doc = f.paseo.readDoc("a1")!;
  assert.ok(Object.keys(doc.cards).length <= MAX_CARDS);
  assert.equal(doc.cards[first.cardId], undefined);
  await f.dispose();
});

test("concurrency: 同卡并发提交首写获胜，仅一条消息", async () => {
  const f = await fixture();
  const { cardId } = await f.callTool("a1", validInput());
  const [r1, r2] = await Promise.all([
    f.callControl({ agentId: "a1", action: "submit", cardId, actionId: "send_selected", selectedIds: ["opt-a"] }),
    f.callControl({ agentId: "a1", action: "submit", cardId, actionId: "send_selected", selectedIds: ["opt-b"] }),
  ]);
  assert.equal(r1.card.state, "submitted");
  assert.equal(r2.card.state, "submitted");
  assert.deepEqual(r1.card.submission.selectedIds, r2.card.submission.selectedIds);
  assert.equal(f.paseo.calls.send.length, 1);
  await f.dispose();
});

test("openBefore: 交互根会话附着工具与提示词", async () => {
  const f = await fixture();
  assert.ok(f.opened.tools.some(t => t.name === CHOICES_TOOL));
  assert.ok((f.opened.appendSystemPrompt ?? []).some(p => p.includes(CHOICES_TOOL)));
  await f.dispose();
});

test("openBefore: background 与父标签会话不附着", async () => {
  const f = await fixture();
  const bg = await f.hooks.get("agent.open.before")!({ request: { background: true, purpose: "interactive", labels: {}, appendSystemPrompt: [], tools: [], capabilities: { tools: true, appendSystemPrompt: true, disabledTools: [] } } });
  assert.equal(bg, undefined);
  const child = await f.hooks.get("agent.open.before")!({ request: { background: false, purpose: "interactive", labels: { "paseo.parent-agent-id": "p" }, appendSystemPrompt: [], tools: [], capabilities: { tools: true, appendSystemPrompt: true, disabledTools: [] } } });
  assert.equal(child, undefined);
  await f.dispose();
});

test("openBefore: capabilities.tools false 不附着工具", async () => {
  const f = await fixture();
  const out = await f.hooks.get("agent.open.before")!({ request: { background: false, purpose: "interactive", labels: {}, appendSystemPrompt: [], tools: [], capabilities: { tools: false, appendSystemPrompt: true, disabledTools: [] } } });
  const tools = (out?.tools ?? []) as Array<{ name: string }>;
  assert.equal(tools.some(t => t.name === CHOICES_TOOL), false);
  await f.dispose();
});

test("metadata 键独占：不触碰其它模块键", async () => {
  const f = await fixture();
  f.paseo.ensureRecord("a1").metadata["session-workbench-requirements"] = { keep: true };
  await f.callTool("a1", validInput());
  assert.equal(f.paseo.readDoc("a1")!.agentId, "a1");
  assert.deepEqual(f.paseo.agents.get("a1")!.metadata["session-workbench-requirements"], { keep: true });
  assert.ok(f.paseo.agents.get("a1")!.metadata[CHOICES_METADATA_KEY]);
  await f.dispose();
});

test("submit: 提交类动作零勾选服务端拒绝（不只客户端禁用）", async () => {
  const f = await fixture();
  const { cardId } = await f.callTool("a1", validInput());
  await assert.rejects(() => f.callControl({ agentId: "a1", action: "submit", cardId, actionId: "send_selected", selectedIds: [] }));
  assert.equal(f.paseo.calls.send.length, 0);
  assert.equal(f.paseo.readDoc("a1")!.cards[cardId].submission, null);
  await f.dispose();
});

test("submit: 发送失败写脱敏 warning 日志且按卡节流", async () => {
  const f = await fixture();
  const { cardId } = await f.callTool("a1", validInput());
  const warnings: string[] = [];
  const origWarn = console.warn;
  console.warn = (...args) => { warnings.push(args.join(" ")); };
  try {
    f.paseo.failNextSend("网络中断 token=abcdefghijklmnop");
    await f.callControl({ agentId: "a1", action: "submit", cardId, actionId: "send_selected", selectedIds: ["opt-a"] });
    f.paseo.failNextSend("仍中断");
    await f.callControl({ agentId: "a1", action: "submit", cardId, actionId: "send_selected", selectedIds: ["opt-a"] });
  } finally { console.warn = origWarn; }
  const choiceWarns = warnings.filter(w => w.includes("多选卡片") && w.includes("发送失败"));
  assert.ok(choiceWarns.length >= 1, "应写脱敏 warning");
  assert.ok(!choiceWarns.some(w => w.includes("abcdefghijklmnop")), "日志须脱敏不得含原始凭据");
  assert.equal(choiceWarns.length, 1, "同卡发送失败日志节流（不重复刷）");
  await f.dispose();
});

test("dispose: 共享 MetadataTransactionManager 不被 choices.dispose 提前销毁", async () => {
  const paseo = createFakePaseo();
  const sharedTx = new MetadataTransactionManager(paseo.api.agents);
  const handlers = createChoiceHandlers({ tx: sharedTx, paseo: paseo.api as any });
  await handlers.dispose();
  // 共享 tx 在 choices 退出后仍应可供同进程其他模块（如 goal.dispose）继续使用，直到统一入口显式 dispose。
  let ran = false;
  await sharedTx.run("a1", async () => { ran = true; });
  assert.equal(ran, true);
  await sharedTx.dispose();
});
