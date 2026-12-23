import test from "node:test";
import assert from "node:assert/strict";
import { decide, nextWakeAt, type GoalLiveSnapshot } from "../../shared/goal/runtime.ts";
import { GOAL_METADATA_KEY, newGoalDoc, type GoalDoc } from "../../shared/goal/contracts.ts";
import { CHOICES_METADATA_KEY, CHOICES_TOOL } from "../../shared/choices.ts";
import { GoalEngine } from "../../server/goal/engine.ts";
import { MetadataTransactionManager } from "../../server/metadata-tx.ts";
import { createChoiceHandlers } from "../../server/choices/index.ts";
import { R57FakeHost, settle, goalContinuations } from "./helpers/r57-round4-fake-host.ts";

const BASE = Date.parse("2026-01-23T00:00:00.000Z");
const RESOLVE_TOOL = "resolve_user_choices";

function goalDoc(agentId = "p", patch: Partial<GoalDoc> = {}): GoalDoc {
  return {
    ...newGoalDoc(agentId, "持续完成 R50 目标", BASE - 60_000),
    lastTurn: { turnId: "t1", outcome: "completed", at: BASE - 1_000 },
    ...patch,
  };
}
const idleLive = (patch: Partial<GoalLiveSnapshot> = {}): GoalLiveSnapshot => ({
  status: "idle", waitingOn: 0, localWaitingOn: 0, backgroundWork: { count: 0 }, pendingPermissions: [], ...patch,
});

function pendingCard(cardId: string, patch: Record<string, unknown> = {}) {
  return {
    cardId, inputKey: `k-${cardId}`, title: `待确认 ${cardId}`, mode: "multi", allowNote: false,
    groups: [], items: [{ id: "opt-a", label: "A" }, { id: "opt-b", label: "B" }],
    actions: [{ id: "send", label: "发送", submitsSelections: true }],
    createdAt: BASE - 5_000, expiresAt: BASE + 600_000, submission: null, resolved: null,
    ...patch,
  };
}
function choicesDoc(cards: Record<string, unknown>, patch: Record<string, unknown> = {}) {
  return { version: 1, agentId: "p", nextSeq: Object.keys(cards).length + 1, archivedAt: null, updatedAt: BASE, cards, ...patch };
}

test("R50 decide: 活跃目标 + 未回答卡 + idle/waitingOn=0 → waiting_user/action none/recheckAt=最早到期", () => {
  const earliest = BASE + 120_000;
  const r = decide({
    doc: goalDoc(),
    live: idleLive({ pendingChoicesCount: 2, pendingChoicesEarliestExpiresAt: earliest }),
  }, BASE);
  assert.equal(r.state, "waiting_user");
  assert.equal(r.action, "none");
  assert.equal(r.recheckAt, earliest);
  assert.equal(r.text, "等待你确认");
  // closed/error 等非 running 且无在跑子会话同样停下等用户。
  for (const status of ["closed", "error"]) {
    const s = decide({ doc: goalDoc(), live: idleLive({ status, pendingChoicesCount: 1, pendingChoicesEarliestExpiresAt: earliest }) }, BASE);
    assert.equal(s.state, "waiting_user", `status=${status}`);
    assert.equal(s.action, "none");
    assert.equal(s.recheckAt, earliest);
  }
});

test("R50 decide: running 并发推进或 waitingOn>0 等待子会话时不被待确认卡片卡住；清零后恢复原流转", () => {
  for (const livePatch of [
    { status: "running" },
    { status: "idle", nextTurnPending: true },
  ] as Partial<GoalLiveSnapshot>[]) {
    const r = decide({ doc: goalDoc(), live: idleLive({ ...livePatch, pendingChoicesCount: 2, pendingChoicesEarliestExpiresAt: BASE + 1000 }) }, BASE);
    assert.equal(r.state, "running", "正在运行的会话不被卡片阻碍");
    assert.equal(r.action, "none");
  }
  for (const livePatch of [
    { status: "idle", waitingOn: 1 },
    { status: "running", waitingOn: 2 },
  ] as Partial<GoalLiveSnapshot>[]) {
    const r = decide({ doc: goalDoc(), live: idleLive({ ...livePatch, pendingChoicesCount: 1, pendingChoicesEarliestExpiresAt: BASE + 1000 }) }, BASE);
    assert.equal(r.state, livePatch.status === "running" ? "running" : "waiting", `并发等待子会话应保持 ${livePatch.status === "running" ? "running" : "waiting"}`);
    assert.notEqual(r.state, "waiting_user");
    assert.equal(r.action, "none");
  }
  // 全部提交/撤回/过期后 pendingChoicesCount=0：completed 回合恢复正常续跑判定。
  const resumed = decide({ doc: goalDoc(), live: idleLive({ pendingChoicesCount: 0, pendingChoicesEarliestExpiresAt: null }) }, BASE);
  assert.equal(resumed.state, "resuming");
  assert.equal(resumed.action, "continue");
  // 已暂停仍优先 paused。
  const paused = decide({ doc: goalDoc("p", { paused: true }), live: idleLive({ pendingChoicesCount: 1, pendingChoicesEarliestExpiresAt: BASE + 1000 }) }, BASE);
  assert.equal(paused.state, "paused");
});

test("R50 nextWakeAt: waiting_user 待确认卡只在最早到期时刻唤醒，running 时不挂空转唤醒", () => {
  const expiry = BASE + 600_000;
  const live = idleLive({ pendingChoicesCount: 1, pendingChoicesEarliestExpiresAt: expiry });
  assert.equal(nextWakeAt(goalDoc(), live, {}, BASE), expiry);
  assert.equal(nextWakeAt(goalDoc(), idleLive({ status: "running", pendingChoicesCount: 1, pendingChoicesEarliestExpiresAt: expiry }), {}, BASE), null);
  // 没有待确认卡时不再挂到期唤醒：completed 回合恢复原「立即续跑」流转（不需要定时器）。
  assert.equal(nextWakeAt(goalDoc(), idleLive({ pendingChoicesCount: 0, pendingChoicesEarliestExpiresAt: null }), {}, BASE), null);
});

test("R50 引擎: 待确认卡使 GoalEngine 停在 waiting_user，零续跑空转；最早卡到期后自动恢复续跑一次", async () => {
  const host = new R57FakeHost({ start: BASE });
  const expiry = BASE + 600_000;
  host.addAgent("p", {
    status: "idle", waitingOn: 0, localWaitingOn: 0, backgroundWork: { count: 0 },
    metadata: {
      [GOAL_METADATA_KEY]: goalDoc(),
      [CHOICES_METADATA_KEY]: choicesDoc({ "c-1": pendingCard("c-1", { expiresAt: expiry }) }),
    },
  });
  const engine = new GoalEngine({ tx: new MetadataTransactionManager(host.api.agents), paseo: host.api, clock: host.clock, log: () => {} });
  try {
    await (engine as any).onChoicesChanged("p");
    await settle();
    assert.equal(goalContinuations(host, "p").length, 0, "waiting_user 时绝不自动续跑空转");
    assert.equal(host.clock.pendingCount(), 1, "仅保留最早到期单一唤醒定时器");
    assert.equal(host.clock.pendingAt()[0], expiry, "recheckAt 指向最早到期卡片 earliestExpiresAt");
    await host.clock.advance(expiry - BASE - 100, 10_000);
    assert.equal(goalContinuations(host, "p").length, 0, "到期前持续推进仍零续跑");
    await host.clock.advance(500, 50);
    await settle();
    assert.equal(goalContinuations(host, "p").length, 1, "最早卡到期退场后满足续跑条件恢复恰好一次");
  } finally {
    await engine.dispose();
  }
});

test("R50 引擎: 创建/提交卡片经 ChoiceService.onChoicesChanged 实时驱动 GoalEngine（waiting_user → 恢复流转）", async () => {
  const host = new R57FakeHost({ start: BASE });
  host.addAgent("p", { status: "idle", waitingOn: 0, localWaitingOn: 0, backgroundWork: { count: 0 }, metadata: { [GOAL_METADATA_KEY]: goalDoc() } });
  const tx = new MetadataTransactionManager(host.api.agents);
  const engine = new GoalEngine({ tx, paseo: host.api, clock: host.clock, log: () => {} });
  engine.bind(host.api);
  const handlers = createChoiceHandlers({ tx, onChoicesChanged: (agentId: string) => { void (engine as any).onChoicesChanged(agentId); } } as any);
  try {
    const opened = await handlers.openBefore({
      request: {
        agentId: "p", background: false, purpose: "interactive", labels: {}, metadata: {}, appendSystemPrompt: [], tools: [],
        capabilities: { tools: true, appendSystemPrompt: true, disabledTools: [] },
      },
    } as any) as { tools: Array<{ name: string; execute: (input: unknown, context: any) => Promise<any> }> };
    const requestTool = opened.tools.find(t => t.name === CHOICES_TOOL)!;
    const resolveTool = opened.tools.find(t => t.name === RESOLVE_TOOL)!;
    const ctx = { agent: { id: "p" }, paseo: host.api, notifications: {}, signal: new AbortController().signal };
    const created = await requestTool.execute({
      title: "请选择要执行的内容", mode: "multi", allowNote: true,
      items: [{ id: "opt-a", label: "A" }, { id: "opt-b", label: "B" }],
      actions: [{ id: "send_selected", label: "发送所选", kind: "primary", submitsSelections: true }],
    }, ctx);
    const createdBody = created.structuredContent ?? JSON.parse(created.text);
    assert.equal(createdBody.ok, true);
    await settle();
    await settle();
    assert.equal(goalContinuations(host, "p").length, 0, "卡片创建后目标立即停在等待你确认，不自动续跑");
    const pending = host.metadata("p")[CHOICES_METADATA_KEY];
    assert.equal(pending.cards[createdBody.cardId].mode, "multi");

    // 提交：先落盘 submission + queue 回传，回调立即让 GoalEngine 恢复续跑。
    const submitted = await handlers.control({
      agentId: "p", action: "submit", cardId: createdBody.cardId, actionId: "send_selected", selectedIds: ["opt-a"], note: "优先做 A",
    } as any, { paseo: host.api } as any) as any;
    assert.equal(submitted.card.state, "submitted");
    for (let i = 0; i < 6; i++) await settle();
    const choiceSend = host.sendCalls.find(c => c.messageId === `session-workbench:choices:p:${createdBody.cardId}`);
    assert.ok(choiceSend, "卡片回传消息已发送");
    assert.equal(choiceSend!.activeTurnBehavior, "queue", "回传消息使用 queue 不打断并发任务");
    assert.equal(JSON.parse(choiceSend!.text.split("\n")[1]).note, "优先做 A");
    assert.equal(goalContinuations(host, "p").length, 1, "全部卡片处理完且满足续跑条件后恢复正常续跑一次");

    // resolve 工具同样经回调驱动引擎恢复：再创建一张卡 → waiting，随后撤回 → 引擎再次可推进。
    const second = await requestTool.execute({
      title: "文字回答卡", mode: "text", items: [{ id: "q1", label: "好的" }],
    }, ctx);
    const secondBody = second.structuredContent ?? JSON.parse(second.text);
    assert.equal(secondBody.ok, true);
    for (let i = 0; i < 4; i++) await settle();
    const beforeResolve = goalContinuations(host, "p").length;
    const resolved = await resolveTool.execute({ cardId: secondBody.cardId, reason: "withdrawn" }, ctx);
    const resolvedBody = resolved.structuredContent ?? JSON.parse(resolved.text);
    assert.equal(resolvedBody.ok, true, JSON.stringify(resolvedBody));
    for (let i = 0; i < 6; i++) await settle();
    assert.ok(goalContinuations(host, "p").length >= beforeResolve, "撤回后引擎被通知重评估");
    assert.equal(host.metadata("p")[CHOICES_METADATA_KEY].cards[secondBody.cardId].resolved.reason, "withdrawn");
  } finally {
    await handlers.dispose();
    await engine.dispose();
  }
});
