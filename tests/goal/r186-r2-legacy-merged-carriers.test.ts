import { test } from "node:test";
import assert from "node:assert/strict";
import { GoalEngine } from "../../server/goal/engine.ts";
import { MetadataTransactionManager } from "../../server/metadata-tx.ts";
import { GOAL_METADATA_KEY, newGoalDoc, type GoalDoc } from "../../shared/goal/contracts.ts";
import { R57FakeHost, settle } from "./helpers/r57-round4-fake-host.ts";

/**
 * R186 r2：升级前由旧 R125 合并进目标续跑 / R112 专用提醒的待发或已受理消息，重试时必须保持
 * 原 messageId + 原正文逐字节不变（不再改写去后缀）。宿主替身忠实实现同 key 同正文幂等、
 * 同 key 不同正文返回 agent_request_key_conflict、pending receipt 返回 agent_request_outcome_unknown。
 *
 * 接受的结果：升级瞬间恰有旧合并消息在途时，它会带旧自检段最后送达一次；此后新生成的消息绝不再含该段。
 */

const BASE = Date.parse("2026-02-05T00:00:00.000Z");
const MAIN = "main-root";
const LEGACY_TITLE = "【提问未发卡 · 自检】";
const LEGACY_GUIDANCE = "如果你刚才向用户提出了需要其处理、确认或线下配合的事项，请改用问答卡发出；若没有，忽略本提醒即可。";
const LEGACY_REMINDER_TEXT = `${LEGACY_TITLE}${LEGACY_GUIDANCE}需要发卡时请调用 request_user_choices。`;
const LEGACY_SUFFIX = `\n\n${LEGACY_REMINDER_TEXT}`;
const BASE_CONTINUATION_TEXT = "【目标模式续跑】继续推进旧载体任务并核对结果。";
const OLD_CONTINUATION_TEXT = `${BASE_CONTINUATION_TEXT}${LEGACY_SUFFIX}`;
const BASE_R112_TEXT = "【需求守卫 · 待确认失联（waiting_without_card）请立即处理】\nR82 等待确认卡已失联，请补发卡片。";
const OLD_R112_TEXT = `${BASE_R112_TEXT}${LEGACY_SUFFIX}`;
const OLD_CONTINUATION_ID = `session-workbench:goal-continue:${MAIN}:r1-c1:oldnonce`;
const OLD_R112_ID = `session-workbench:goal-requirement-wake:${MAIN}:legacyfp01:oldnonce`;

function activeGoal(extra: Partial<GoalDoc> = {}): GoalDoc {
  return {
    ...newGoalDoc(MAIN, "完成 R186 r2 旧合并载体兼容目标", BASE - 10_000),
    lastActiveProvider: "claude",
    lastActiveModel: "m1",
    baselineTurnId: "seed-turn",
    baselineAt: BASE - 9_000,
    ...extra,
  };
}

function oldContinuationGoal(accepted: boolean): GoalDoc {
  return activeGoal({
    lastTurn: { turnId: "t-old", outcome: "completed", at: BASE - 2_000 },
    ...(accepted
      ? {
        continuationIntent: {
          key: "t-old", turnId: "t-old", at: BASE - 1_000, messageId: OLD_CONTINUATION_ID, sentAt: BASE - 900,
        },
        continuationCount: 1,
        lastContinuedTurnId: "t-old",
        continuedTurnIds: ["t-old"],
        awaitingAutoTurn: true,
      }
      : {
        continuationIntent: {
          key: "t-old", turnId: "t-old", at: BASE - 1_000, messageId: OLD_CONTINUATION_ID, text: OLD_CONTINUATION_TEXT,
          action: "goal-continue", attempts: 0, lastAttemptAt: BASE - 1_000,
        },
      }),
  });
}

function oldR112Goal(mode: "pending" | "reminded"): GoalDoc {
  return activeGoal({
    lastTurn: { turnId: "t-old", outcome: "completed", at: BASE - 2_000 },
    waitingLocal: true,
    ...(mode === "pending"
      ? {
        requirementWake: {
          pending: {
            fingerprint: "legacyfp01", messageId: OLD_R112_ID, text: OLD_R112_TEXT, at: BASE - 1_000, attempts: 0,
            deadline: BASE + 600_000, turnId: "t-old",
          },
        },
      }
      : {
        requirementWake: { remindedFingerprint: "legacyfp01", remindedAt: BASE - 900, remindedCount: 1, remindedTurnId: "t-old" },
      }),
  });
}

function describeAgent(host: R57FakeHost, agentId: string) {
  const a = host.agents.get(agentId)! as any;
  return {
    id: agentId, workspaceId: null, parentAgentId: a.labels?.["paseo.parent-agent-id"] ?? null,
    provider: a.provider, cwd: "/w", title: null, background: a.background === true, metadata: structuredClone(a.metadata),
    labels: structuredClone(a.labels ?? {}),
  };
}

async function flush(rounds = 3): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await settle(100);
    await new Promise<void>(resolve => setTimeout(resolve, 0));
    await settle(70);
  }
}

/** v0.8.6 旧插件在升级前已经调用宿主 send(oldText, oldMessageId, queue) 并被受理/结果未知：只预置宿主回执+队列，不经过新引擎。 */
async function primeHostOldSend(host: R57FakeHost, text: string, messageId: string): Promise<void> {
  await host.api.agents.ref(MAIN).send(text, { messageId, activeTurnBehavior: "queue" });
  // 预置动作不属于“升级后新引擎发送”，清空调用账本但保留 host.receipts 与 host.queue。
  host.sendCalls.length = 0;
  host.rejectSends.length = 0;
}

function makeEngine(host: R57FakeHost, options: { hooks?: boolean } = {}) {
  const logs: string[] = [];
  let seq = 0;
  const tx = new MetadataTransactionManager(host.api.agents);
  const engine = new GoalEngine({
    tx, paseo: host.api, clock: host.clock, nonce: () => `r2n${++seq}`, log: line => logs.push(line),
    continuationDelayMs: 0,
    getOpenRequirements: async () => [],
    getAllRequirements: async () => [],
  });
  if (options.hooks) {
    host.hookSink = async event => {
      const agent = describeAgent(host, event.agentId);
      if (event.kind === "turn.before") await engine.onTurnBefore({ agent, turnId: event.turnId });
      else if (event.kind === "turn.after") await engine.onTurnAfter({ agent, turnId: event.turnId, outcome: event.outcome });
    };
  }
  return { engine, logs };
}

function engineSends(host: R57FakeHost): any[] {
  return host.sendCalls.filter(call => call.agentId === MAIN);
}

function assertNoLegacySegment(text: string, label: string): void {
  assert.equal(text.includes(LEGACY_TITLE) || text.includes(LEGACY_GUIDANCE), false, `${label}不得再包含旧自检段：${text}`);
}

async function clearWaitingLocalAndReconcile(host: R57FakeHost, engine: GoalEngine): Promise<void> {
  const goal = structuredClone(host.goal(MAIN));
  delete goal.waitingLocal;
  await host.api.agents.ref(MAIN).setMetadata({ [GOAL_METADATA_KEY]: goal });
  await engine.onChoicesChanged(MAIN);
  await flush(3);
}

async function finishOldQueuedTurn(host: R57FakeHost, messageId: string): Promise<void> {
  const delivered = await host.dispatchQueued(MAIN, messageId);
  assert.equal(delivered, true, `宿主队列中应存在旧消息 ${messageId}`);
  await flush(2);
  await host.finishTurn(MAIN, { kind: "completed" }, { assistantText: "旧载体回合已完成，进度正常。" });
  await flush(4);
}

// ---------------------------------------------------------------------------
// 旧目标续跑（goal-continue）三态
// ---------------------------------------------------------------------------

test("R186-r2-01 旧目标续跑·已受理：升级后绝不改写重发；旧排队消息带旧段最后送达一次，后续新续跑无旧段", async () => {
  const host = new R57FakeHost({ start: BASE, autoDispatchQueue: false });
  host.addAgent(MAIN, { status: "idle", provider: "claude", model: "m1", labels: {}, metadata: { [GOAL_METADATA_KEY]: oldContinuationGoal(true) } });
  await primeHostOldSend(host, OLD_CONTINUATION_TEXT, OLD_CONTINUATION_ID);
  const { engine, logs } = makeEngine(host, { hooks: true });
  try {
    await engine.startupScan();
    await flush(2);
    assert.equal(engineSends(host).length, 0, "已受理的旧续跑不再由新引擎改写/重发");
    assert.equal(host.rejectSends.length, 0, "不得出现 key_conflict/outcome_unknown 重发");
    assert.equal(host.goal(MAIN).continuationIntent?.messageId, OLD_CONTINUATION_ID);
    assert.equal(host.goal(MAIN).continuationIntent?.lookupOnly, undefined, "已受理旧续跑不残留 lookupOnly");
    await finishOldQueuedTurn(host, OLD_CONTINUATION_ID);
    const oldDeliveries = host.actualDeliveriesFor(MAIN).filter(d => d.messageId === OLD_CONTINUATION_ID);
    assert.equal(oldDeliveries.length, 1, "旧排队续跑最多送达一次");
    assert.equal(oldDeliveries[0]!.text, OLD_CONTINUATION_TEXT, "升级前已受理的旧消息按原正文（含旧自检段）最后送达一次");
    const fresh = engineSends(host).filter(call => String(call.messageId).startsWith("session-workbench:goal-continue:"));
    assert.ok(fresh.length >= 1, `旧续跑完成后后续新续跑应正常发出；logs=${logs.join("|")}`);
    const next = fresh[fresh.length - 1]!;
    assert.notEqual(next.messageId, OLD_CONTINUATION_ID, "后续续跑使用全新 messageId");
    assert.equal(next.outcome, "queued");
    assertNoLegacySegment(next.text, "后续新续跑");
    assert.equal(host.rejectSends.filter(call => call.outcome === "key_conflict").length, 0, "全程零 key_conflict");
    assert.equal(host.actualDeliveriesFor(MAIN).filter(d => d.messageId === OLD_CONTINUATION_ID).length, 1, "旧续跑全程仍只送达一次");
  } finally {
    await engine.dispose();
  }
});

test("R186-r2-02 旧目标续跑·未受理：重试保持原 messageId + 原正文逐字节不变一次入队；送达一次后后续新续跑正常无旧段", async () => {
  const host = new R57FakeHost({ start: BASE, autoDispatchQueue: false });
  host.addAgent(MAIN, { status: "idle", provider: "claude", model: "m1", labels: {}, metadata: { [GOAL_METADATA_KEY]: oldContinuationGoal(false) } });
  const { engine, logs } = makeEngine(host, { hooks: true });
  try {
    await engine.startupScan();
    await flush(2);
    const attempts = engineSends(host).filter(call => call.messageId === OLD_CONTINUATION_ID);
    assert.equal(attempts.length, 1, `未受理旧待发续跑应重试发送一次；实际=${JSON.stringify(attempts.map(c => c.outcome))}`);
    assert.equal(attempts[0]!.text, OLD_CONTINUATION_TEXT, "重试正文必须与旧落盘正文逐字节一致（不得去后缀）");
    assert.equal(attempts[0]!.outcome, "queued");
    assert.equal(host.rejectSends.length, 0, "不得 key_conflict");
    await flush(2);
    assert.equal(engineSends(host).filter(call => call.messageId === OLD_CONTINUATION_ID).length, 1, "同编号旧续跑只入队一次");
    assert.equal(host.pendingQueueFor(MAIN).filter(item => item.messageId === OLD_CONTINUATION_ID).length, 1, "宿主队列仅一份旧续跑");
    await finishOldQueuedTurn(host, OLD_CONTINUATION_ID);
    const oldDeliveries = host.actualDeliveriesFor(MAIN).filter(d => d.messageId === OLD_CONTINUATION_ID);
    assert.equal(oldDeliveries.length, 1, "旧续跑最多送达一次");
    assert.equal(oldDeliveries[0]!.text, OLD_CONTINUATION_TEXT, "升级瞬间在途旧合并消息带旧自检段最后送达一次");
    const fresh = engineSends(host).filter(call => String(call.messageId).startsWith("session-workbench:goal-continue:") && call.messageId !== OLD_CONTINUATION_ID);
    assert.ok(fresh.length >= 1, `旧续跑完成后后续新续跑应正常发出；logs=${logs.join("|")}`);
    assertNoLegacySegment(fresh[fresh.length - 1]!.text, "后续新续跑");
    assert.equal(fresh[fresh.length - 1]!.outcome, "queued");
    assert.equal(host.rejectSends.filter(call => call.outcome === "key_conflict").length, 0, "全程零 key_conflict");
  } finally {
    await engine.dispose();
  }
});

test("R186-r2-03 旧目标续跑·结果未知：宿主已有 pending 回执时重试原正文原编号不冲突、不残留 lookupOnly；旧消息送达后恢复并正常续跑", async () => {
  const host = new R57FakeHost({ start: BASE, autoDispatchQueue: false });
  host.addAgent(MAIN, { status: "idle", provider: "claude", model: "m1", labels: {}, metadata: { [GOAL_METADATA_KEY]: oldContinuationGoal(false) } });
  await primeHostOldSend(host, OLD_CONTINUATION_TEXT, OLD_CONTINUATION_ID);
  const { engine, logs } = makeEngine(host, { hooks: true });
  try {
    await engine.startupScan();
    await flush(2);
    const attempts = engineSends(host).filter(call => call.messageId === OLD_CONTINUATION_ID);
    assert.ok(attempts.length >= 1, "结果未知旧续跑应按原编号核对/重试");
    assert.equal(host.rejectSends.filter(call => call.outcome === "key_conflict").length, 0, `同 key 同正文不得 key_conflict；实际=${JSON.stringify(host.rejectSends.map(c => c.outcome))}`);
    assert.ok(host.rejectSends.every(call => call.outcome === "outcome_unknown"), "宿主 pending 回执只应返回 outcome_unknown");
    for (const attempt of attempts) assert.equal(attempt.text, OLD_CONTINUATION_TEXT, "重试正文保持旧原文逐字节不变");
    const duringUnknown = host.goal(MAIN).continuationIntent;
    assert.equal(duringUnknown?.lookupOnly, undefined, "不得写入 lookupOnly");
    assert.equal(duringUnknown?.sentAt, undefined, "结果未知不得伪造 sentAt");
    assert.equal(host.actualDeliveriesFor(MAIN).filter(d => d.messageId === OLD_CONTINUATION_ID).length, 0);
    await finishOldQueuedTurn(host, OLD_CONTINUATION_ID);
    const oldDeliveries = host.actualDeliveriesFor(MAIN).filter(d => d.messageId === OLD_CONTINUATION_ID);
    assert.equal(oldDeliveries.length, 1, "旧在途消息最终只送达一次");
    assert.equal(oldDeliveries[0]!.text, OLD_CONTINUATION_TEXT, "旧在途消息按旧原文（允许最后带一次旧段）送达");
    const fresh = engineSends(host).filter(call => String(call.messageId).startsWith("session-workbench:goal-continue:") && call.messageId !== OLD_CONTINUATION_ID);
    assert.ok(fresh.length >= 1, `结果未知恢复后后续新续跑应正常发出；goal=${JSON.stringify(host.goal(MAIN).continuationIntent ?? null)} logs=${logs.join("|")}`);
    const next = fresh[fresh.length - 1]!;
    assert.equal(next.outcome, "queued");
    assertNoLegacySegment(next.text, "后续新续跑");
    assert.equal(host.goal(MAIN).continuationIntent?.lookupOnly, undefined, "恢复后仍不残留 lookupOnly");
    assert.equal(host.rejectSends.filter(call => call.outcome === "key_conflict").length, 0, "全程零 key_conflict");
  } finally {
    await engine.dispose();
  }
});

// ---------------------------------------------------------------------------
// 旧 R112 专用提醒（goal-requirement-wake）三态
// ---------------------------------------------------------------------------

test("R186-r2-04 旧 R112·已受理：升级后不再改写重发；旧排队提醒带旧段最后送达一次，解除等待后新续跑正常无旧段", async () => {
  const host = new R57FakeHost({ start: BASE, autoDispatchQueue: false });
  host.addAgent(MAIN, { status: "idle", provider: "claude", model: "m1", labels: {}, metadata: { [GOAL_METADATA_KEY]: oldR112Goal("reminded") } });
  await primeHostOldSend(host, OLD_R112_TEXT, OLD_R112_ID);
  const { engine, logs } = makeEngine(host, { hooks: true });
  try {
    await engine.startupScan();
    await flush(2);
    assert.equal(engineSends(host).length, 0, "已受理旧 R112 不再由新引擎改写/重发（waitingLocal 仍抑制普通续跑）");
    assert.equal(host.rejectSends.length, 0, "不得出现冲突重发");
    await finishOldQueuedTurn(host, OLD_R112_ID);
    const oldDeliveries = host.actualDeliveriesFor(MAIN).filter(d => d.messageId === OLD_R112_ID);
    assert.equal(oldDeliveries.length, 1, "旧 R112 最多送达一次");
    assert.equal(oldDeliveries[0]!.text, OLD_R112_TEXT, "升级前已受理旧 R112 按原正文（含旧自检段）最后送达一次");
    assert.equal(host.goal(MAIN).requirementWake?.pending, undefined, "不重建已清理的旧 pending");
    await clearWaitingLocalAndReconcile(host, engine);
    const fresh = engineSends(host).filter(call => String(call.messageId).startsWith("session-workbench:goal-continue:"));
    assert.ok(fresh.length >= 1, `等待解除后后续新续跑应正常发出；logs=${logs.join("|")}`);
    assert.equal(fresh[fresh.length - 1]!.outcome, "queued");
    assertNoLegacySegment(fresh[fresh.length - 1]!.text, "后续新续跑");
    assert.equal(host.rejectSends.filter(call => call.outcome === "key_conflict").length, 0, "全程零 key_conflict");
  } finally {
    await engine.dispose();
  }
});

test("R186-r2-05 旧 R112·未受理：重试保持原 messageId + 原正文逐字节不变一次入队并收口 pending；送达后解除等待新续跑正常无旧段", async () => {
  const host = new R57FakeHost({ start: BASE, autoDispatchQueue: false });
  host.addAgent(MAIN, { status: "idle", provider: "claude", model: "m1", labels: {}, metadata: { [GOAL_METADATA_KEY]: oldR112Goal("pending") } });
  const { engine, logs } = makeEngine(host, { hooks: true });
  try {
    await engine.startupScan();
    await flush(2);
    const attempts = engineSends(host).filter(call => call.messageId === OLD_R112_ID);
    assert.equal(attempts.length, 1, `未受理旧 R112 待发应重试一次；实际=${JSON.stringify(attempts.map(c => c.outcome))}`);
    assert.equal(attempts[0]!.text, OLD_R112_TEXT, "重试正文必须与旧 pending.text 逐字节一致（不得去后缀）");
    assert.equal(attempts[0]!.outcome, "queued");
    assert.equal(host.rejectSends.length, 0, "不得 key_conflict");
    assert.equal(host.goal(MAIN).requirementWake?.pending, undefined, "已确认受理后旧 pending 正常收口");
    assert.equal(typeof host.goal(MAIN).requirementWake?.remindedFingerprint, "string", "R112 正常记已提醒指纹");
    await flush(2);
    assert.equal(engineSends(host).filter(call => call.messageId === OLD_R112_ID).length, 1, "同编号旧 R112 仅入队一次");
    await finishOldQueuedTurn(host, OLD_R112_ID);
    const oldDeliveries = host.actualDeliveriesFor(MAIN).filter(d => d.messageId === OLD_R112_ID);
    assert.equal(oldDeliveries.length, 1, "旧 R112 最多送达一次");
    assert.equal(oldDeliveries[0]!.text, OLD_R112_TEXT, "升级瞬间在途旧 R112 带旧自检段最后送达一次");
    await clearWaitingLocalAndReconcile(host, engine);
    const fresh = engineSends(host).filter(call => String(call.messageId).startsWith("session-workbench:goal-continue:"));
    assert.ok(fresh.length >= 1, `旧 R112 完成后后续新续跑应正常发出；logs=${logs.join("|")}`);
    assert.equal(fresh[fresh.length - 1]!.outcome, "queued");
    assertNoLegacySegment(fresh[fresh.length - 1]!.text, "后续新续跑");
    assert.equal(host.rejectSends.filter(call => call.outcome === "key_conflict").length, 0, "全程零 key_conflict");
  } finally {
    await engine.dispose();
  }
});

test("R186-r2-06 旧 R112·结果未知：宿主 pending 回执重试原正文原编号仅 outcome_unknown 不冲突；旧消息送达后核对收敛并正常续跑", async () => {
  const host = new R57FakeHost({ start: BASE, autoDispatchQueue: false });
  host.addAgent(MAIN, { status: "idle", provider: "claude", model: "m1", labels: {}, metadata: { [GOAL_METADATA_KEY]: oldR112Goal("pending") } });
  await primeHostOldSend(host, OLD_R112_TEXT, OLD_R112_ID);
  // 模拟旧消息已被宿主取走在途（receipt 仍 pending，但 queue.list/timeline 暂时都还看不到它）。
  const inFlight = host.queue.splice(0, host.queue.length);
  assert.equal(inFlight.length, 1);
  const { engine, logs } = makeEngine(host, { hooks: true });
  try {
    await engine.startupScan();
    await flush(2);
    const attempts = engineSends(host).filter(call => call.messageId === OLD_R112_ID);
    assert.ok(attempts.length >= 1, "结果未知旧 R112 应按原编号重试");
    assert.equal(host.rejectSends.filter(call => call.outcome === "key_conflict").length, 0, `同 key 同正文不得 key_conflict；实际=${JSON.stringify(host.rejectSends.map(c => c.outcome))}`);
    assert.ok(host.rejectSends.every(call => call.outcome === "outcome_unknown"), "宿主 pending 回执只应返回 outcome_unknown");
    for (const attempt of attempts) assert.equal(attempt.text, OLD_R112_TEXT, "重试正文保持旧 pending.text 逐字节不变");
    assert.equal(host.actualDeliveriesFor(MAIN).filter(d => d.messageId === OLD_R112_ID).length, 0);
    assert.ok(host.goal(MAIN).requirementWake?.pending, "结果未知保留原 pending 待核对，不伪造已提醒");
    assert.equal(host.goal(MAIN).requirementWake.pending.text, OLD_R112_TEXT, "pending.text 原样保留不被改写");
    // 在途消息最终由宿主消费进入时间线：恢复队列项并派发，旧消息只送达一次。
    host.queue.push(...inFlight);
    const delivered = await host.dispatchQueued(MAIN, OLD_R112_ID);
    assert.equal(delivered, true);
    await flush(2);
    await host.finishTurn(MAIN, { kind: "completed" }, { assistantText: "旧 R112 回合已完成。" });
    assert.equal(host.actualDeliveriesFor(MAIN).filter(d => d.messageId === OLD_R112_ID).length, 1, "旧在途 R112 最终只送达一次");
    // 只读核对时间线已送达 → 收敛 pending 为已提醒。
    await engine.onChoicesChanged(MAIN);
    await flush(3);
    assert.equal(host.goal(MAIN).requirementWake?.pending, undefined, `旧 R112 已送达后 pending 必须收敛清空；logs=${logs.join("|")}`);
    assert.equal(typeof host.goal(MAIN).requirementWake?.remindedFingerprint, "string");
    assert.equal(host.rejectSends.filter(call => call.outcome === "key_conflict").length, 0, "全程零 key_conflict");
    await clearWaitingLocalAndReconcile(host, engine);
    const fresh = engineSends(host).filter(call => String(call.messageId).startsWith("session-workbench:goal-continue:"));
    assert.ok(fresh.length >= 1, `结果未知恢复后后续新续跑应正常发出；logs=${logs.join("|")}`);
    assert.equal(fresh[fresh.length - 1]!.outcome, "queued");
    assertNoLegacySegment(fresh[fresh.length - 1]!.text, "后续新续跑");
    assert.equal(host.actualDeliveriesFor(MAIN).filter(d => d.messageId === OLD_R112_ID).length, 1, "旧 R112 全程最多送达一次");
  } finally {
    await engine.dispose();
  }
});
