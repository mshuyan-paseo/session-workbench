/**
 * R117（240-F4 终审 M-02）红基线：目标续跑/R88 专用提醒统一严格送达契约。
 *
 * 真实 Paseo 0.22.4：同确定性 messageId 的 rejected / 无 turnId user_message 只是宿主拒绝/未入回合的投影；
 * 队列项只证明宿主仍持有未完成消息，均不能当作 delivered，更不能补记 continuationCount/remindedCount。
 * 只有 item.type==="user_message"、非 rejected、entry.turnId 非空字符串的 accepted 记录才算 delivered。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { lookupContinuationOutcome } from "../../server/goal/delivery.ts";
import { GoalEngine } from "../../server/goal/engine.ts";
import { MetadataTransactionManager } from "../../server/metadata-tx.ts";
import { GOAL_METADATA_KEY, newGoalDoc, type GoalDoc } from "../../shared/goal/contracts.ts";
import { createFakePaseo } from "../choices/helpers.ts";
import { R57FakeHost, settle } from "./helpers/r57-round4-fake-host.ts";

const BASE = Date.parse("2026-01-25T00:00:00.000Z");
const MAIN = "main-root";

async function flush(rounds = 48): Promise<void> {
  await settle(rounds);
  await new Promise<void>(resolve => setImmediate(resolve));
  await settle(rounds);
}

// ---------------------------------------------------------------------------
// 1) 单一权威严格判定（直接驱动真实 lookupContinuationOutcome）
// ---------------------------------------------------------------------------

test("R117 M-02 严格送达契约：仅 user_message + 非 rejected + 非空 turnId 才算 delivered", { timeout: 5000 }, async () => {
  // accepted 正例（item.messageId / clientMessageId / id 命中均认可）。
  {
    const paseo = createFakePaseo();
    paseo.pushTimelineUserMessage("a1", "m-accepted", "<submitted>", { turnId: "turn-accepted-1" });
    assert.equal(await lookupContinuationOutcome(paseo.api as any, "a1", "m-accepted"), "delivered");
  }
  for (const variant of [
    { name: "缺 turnId（rejected wire 投影）", options: { turnId: null } as any },
    { name: "空串 turnId", options: { turnId: "" } as any },
    { name: "纯空白 turnId", options: { turnId: "   " } as any },
    { name: "非字符串 turnId", options: { turnId: 123 } as any },
    { name: "item.rejected:true + 有效 turnId", options: { turnId: "turn-x", item: { rejected: true } } as any },
    { name: "entry.rejected:true + 有效 turnId", options: { turnId: "turn-x", entry: { rejected: true } } as any },
    { name: "entry.outcome:rejected + 有效 turnId", options: { turnId: "turn-x", entry: { outcome: "rejected" } } as any },
    { name: "item.outcome:rejected + 无 turnId", options: { turnId: null, item: { outcome: "rejected" } } as any },
  ]) {
    const paseo = createFakePaseo();
    paseo.pushTimelineUserMessage("a1", "m-rej", "<submitted>", variant.options);
    const outcome = await lookupContinuationOutcome(paseo.api as any, "a1", "m-rej");
    assert.notEqual(outcome, "delivered", `${variant.name}: 绝不能被旧探针误判 delivered`);
    assert.equal(outcome, "unknown", `${variant.name}: 匹配但未 accepted 必须 unknown`);
  }
  // 非 user_message（即便同 id 且有 turnId）不构成送达正证据。
  {
    const paseo = createFakePaseo();
    paseo.pushTimelineUserMessage("a1", "m-other-type", "<submitted>", { item: { type: "assistant_message" }, turnId: "turn-assistant" });
    const outcome = await lookupContinuationOutcome(paseo.api as any, "a1", "m-other-type");
    assert.notEqual(outcome, "delivered");
    assert.equal(outcome, "absent", "非 user_message 不是匹配项；完整时间线无该用户消息且队列为空才是 absent");
  }
});

test("R117 M-02 严格送达契约：畸形 entries / 查询异常 / 队列仍持有消息一律 unknown，不误判 absent/delivered", { timeout: 5000 }, async () => {
  // 畸形 entries → unknown。
  for (const bad of [{ entries: {} }, { entries: null }, { entries: "not-array" }, { hasOlder: false }]) {
    const paseo = createFakePaseo();
    paseo.setTimelineResponse(bad);
    const outcome = await lookupContinuationOutcome(paseo.api as any, "a1", "m-bad");
    assert.equal(outcome, "unknown", `畸形响应 ${JSON.stringify(bad)} 必须 unknown`);
  }
  // 时间线查询抛错 → unknown。
  {
    const paseo = createFakePaseo();
    paseo.setTimelineFailure(new Error("timeline transport down"));
    assert.equal(await lookupContinuationOutcome(paseo.api as any, "a1", "m-err"), "unknown");
  }
  // 时间线 absent、队列命中 → unknown（宿主仍持有未完成消息，不是已入回合）。
  for (const field of ["messageId", "clientMessageId", "id"] as const) {
    const paseo = createFakePaseo();
    paseo.pushQueueItem("a1", { [field]: "m-queued", state: "queued" });
    assert.equal(await lookupContinuationOutcome(paseo.api as any, "a1", "m-queued"), "unknown", `queue ${field} 命中只能 unknown`);
  }
  // 队列查询抛错 → unknown；队列返回 null → unknown。
  {
    const paseo = createFakePaseo();
    paseo.setQueueFailure(new Error("queue transport down"));
    assert.equal(await lookupContinuationOutcome(paseo.api as any, "a1", "m-qerr"), "unknown");
  }
  {
    const paseo = createFakePaseo();
    const api = paseo.api as any;
    const originalRef = api.agents.ref.bind(api.agents);
    api.agents.ref = (agentId: string) => {
      const ref = originalRef(agentId);
      ref.queue = { list: async () => null };
      return ref;
    };
    assert.equal(await lookupContinuationOutcome(api, "a1", "m-qnull"), "unknown");
  }
  // 时间线与队列均确认无该 id → absent；时间线 accepted 时队列失败也仍 delivered。
  {
    const paseo = createFakePaseo();
    paseo.pushQueueItem("a1", { messageId: "other", state: "queued" });
    assert.equal(await lookupContinuationOutcome(paseo.api as any, "a1", "m-absent"), "absent");
  }
  {
    const paseo = createFakePaseo();
    paseo.pushTimelineUserMessage("a1", "m-good", "<submitted>", { turnId: "turn-good" });
    paseo.setQueueFailure(new Error("queue unavailable"));
    assert.equal(await lookupContinuationOutcome(paseo.api as any, "a1", "m-good"), "delivered");
  }
});

// ---------------------------------------------------------------------------
// 2) 目标续跑引擎：发送抛 outcome_unknown 后查时间线/队列；rejected/queue-only 不增加 continuationCount
// ---------------------------------------------------------------------------

function createEngine(host: R57FakeHost, options: Record<string, unknown> = {}): GoalEngine {
  const tx = new MetadataTransactionManager(host.api.agents);
  let nonceSeq = 0;
  return new GoalEngine({
    tx,
    paseo: host.api,
    clock: host.clock,
    nonce: () => `r117n${++nonceSeq}`,
    log: () => {},
    continuationDelayMs: 1500,
    resumeWindowMs: 30_000,
    reconcileDebounceMs: 20,
    ...options,
  } as any);
}

function pendingContinuationGoal(messageId: string): GoalDoc {
  return {
    ...newGoalDoc("p", "R117 rejected/queue 不得虚增续跑次数", BASE - 60_000),
    lastActiveProvider: "claude",
    lastActiveModel: "m1",
    baselineTurnId: "t-prev",
    baselineAt: BASE,
    lastTurn: { turnId: "t-prev", outcome: "completed", at: BASE - 1_000 },
    continuedTurnIds: ["t-prev"],
    continuationIntent: {
      key: "t-prev", turnId: "t-prev", at: BASE - 1_000, messageId,
      text: "【目标模式续跑】继续推进 R117", action: "goal-continue", attempts: 0, lastAttemptAt: BASE - 1_000,
    },
  } as GoalDoc;
}

async function runContinuationLookupCase(variant: "rejected-missing-turn" | "rejected-explicit" | "queue-only" | "accepted"): Promise<{ goal: GoalDoc | null; sendAttempts: number }> {
  const host = new R57FakeHost({ start: BASE });
  host.addAgent("p");
  const messageId = "session-workbench:goal-continue:p:r1-c1-12345678:r117x";
  host.agents.get("p")!.metadata[GOAL_METADATA_KEY] = pendingContinuationGoal(messageId);
  if (variant === "rejected-missing-turn") {
    host.setTimeline("p", [{ seqStart: 1, item: { type: "user_message", text: "【目标模式续跑】继续推进 R117", messageId, clientMessageId: messageId, source: "plugin" } }]);
  } else if (variant === "rejected-explicit") {
    // 同 turnId 让 hostReadyForDelivery 放行到发送分支（真实场景为原请求期间的宿主记录），再验证 catch 的核对判定。
    host.setTimeline("p", [{ turnId: "t-prev", seqStart: 1, item: { type: "user_message", text: "【目标模式续跑】继续推进 R117", messageId, clientMessageId: messageId, source: "plugin", outcome: "rejected", rejected: true } }]);
  } else if (variant === "queue-only") {
    host.queue.push({ agentId: "p", messageId, text: "【目标模式续跑】继续推进 R117", state: "queued" });
  } else {
    host.setTimeline("p", [{ turnId: "t-prev", seqStart: 1, item: { type: "user_message", text: "【目标模式续跑】继续推进 R117", messageId, clientMessageId: messageId, source: "plugin" } }]);
  }
  let sendAttempts = 0;
  const api = host.api;
  const originalRef = api.agents.ref.bind(api.agents);
  api.agents.ref = (agentId: string) => {
    const ref = originalRef(agentId);
    if (agentId === "p") {
      ref.send = async () => {
        sendAttempts += 1;
        throw new Error("agent_request_outcome_unknown");
      };
    }
    return ref;
  };
  const engine = createEngine(host);
  try {
    await engine.startupScan();
    await flush();
    return { goal: host.goal("p") ?? null, sendAttempts };
  } finally {
    await engine.dispose();
  }
}

test("R117 M-02 目标续跑：rejected/无 turnId wire 投影 → 绝不确认受理、不增加 continuationCount", { timeout: 8000 }, async () => {
  const result = await runContinuationLookupCase("rejected-missing-turn");
  assert.ok(result.sendAttempts >= 1, "应实际尝试过续跑发送并收到 outcome_unknown");
  assert.equal(result.goal?.continuationCount ?? 0, 0, "rejected/无回合记录绝不能虚增 continuationCount");
  assert.equal(result.goal?.continuationIntent?.sentAt, undefined, "未受理绝不写 sentAt、不清待发正文");
  assert.equal(typeof result.goal?.continuationIntent?.text, "string", "待发正文必须保留供同号重试");
});

test("R117 M-02 目标续跑：显式 rejected:true/outcome:rejected 即使带 turnId 也绝不确认受理", { timeout: 8000 }, async () => {
  const result = await runContinuationLookupCase("rejected-explicit");
  assert.ok(result.sendAttempts >= 1);
  assert.equal(result.goal?.continuationCount ?? 0, 0, "显式 rejected 绝不增加 continuationCount");
  assert.equal(result.goal?.continuationIntent?.sentAt, undefined);
});

test("R117 M-02 目标续跑：消息仍在宿主 queue 仅证明未完成 → 绝不补记 sentAt/continuationCount", { timeout: 8000 }, async () => {
  const result = await runContinuationLookupCase("queue-only");
  assert.ok(result.sendAttempts >= 1);
  assert.equal(result.goal?.continuationCount ?? 0, 0, "queue 命中只能 unknown，不得当作已入回合");
  assert.equal(result.goal?.continuationIntent?.sentAt, undefined);
});

test("R117 M-02 目标续跑：accepted 正证据（带非空 turnId）正常确认一次并清正文", { timeout: 8000 }, async () => {
  const result = await runContinuationLookupCase("accepted");
  assert.ok(result.sendAttempts >= 1);
  assert.equal(result.goal?.continuationCount, 1, "只有真正 accepted 记录才计一次续跑");
  assert.notEqual(result.goal?.continuationIntent?.sentAt, undefined);
  assert.equal(result.goal?.continuationIntent?.text, undefined, "确认受理后清待发正文");
});

// ---------------------------------------------------------------------------
// 3) R88 专用提醒引擎：重启 pending 核对 rejected/无 turnId/queue-only 不得写 reminded 指纹/计数
// ---------------------------------------------------------------------------

async function runRequirementWakeLookupCase(variant: "missing-turn" | "explicit-rejected" | "queue-only" | "accepted"): Promise<{ goal: any }> {
  const host = new R57FakeHost({ start: BASE });
  const fingerprint = "a1b2c3d4e5f60718";
  const messageId = `session-workbench:goal-requirement-wake:${MAIN}:${fingerprint}:rw117`;
  const text = "【需求守卫】空着的需求请立即开工：R83";
  const goal: any = {
    ...newGoalDoc(MAIN, "完成 R88 需求守卫并持续朝目标推进", BASE),
    lastActiveProvider: "claude",
    lastActiveModel: "m1",
    baselineTurnId: "seed-turn",
    baselineAt: BASE,
    // 非 completed 回合让 evaluateRequirementGuard 直接返回 null：本用例只隔离验证 resumeDedicatedRequirementWake
    // 的送达核对与 reminded 记账，避免守卫按「全部已完成/无开放需求」清空旧提醒指纹干扰观测。
    lastTurn: { turnId: "t-prev", outcome: "failed", at: BASE - 1_000, message: "fixture turn failure" },
    requirementWake: {
      pending: {
        fingerprint, messageId, text, at: BASE - 500, attempts: 0,
        deadline: BASE + 600_000, turnId: "t-prev",
      },
    },
  };
  host.addAgent(MAIN, { status: "idle", provider: "claude", model: "m1", labels: {}, metadata: { [GOAL_METADATA_KEY]: goal } });
  if (variant === "missing-turn") {
    host.setTimeline(MAIN, [{ seqStart: 1, item: { type: "user_message", text, messageId, clientMessageId: messageId, source: "plugin" } }]);
  } else if (variant === "explicit-rejected") {
    host.setTimeline(MAIN, [{ turnId: "t-rej", seqStart: 1, item: { type: "user_message", text, messageId, clientMessageId: messageId, source: "plugin", outcome: "rejected" } }]);
  } else if (variant === "queue-only") {
    host.queue.push({ agentId: MAIN, messageId, text, state: "queued" });
  } else {
    host.setTimeline(MAIN, [{ turnId: "t-accepted", seqStart: 1, item: { type: "user_message", text, messageId, clientMessageId: messageId, source: "plugin" } }]);
  }
  const tx = new MetadataTransactionManager(host.api.agents);
  let nonceSeq = 0;
  const engine = new GoalEngine({
    tx,
    paseo: host.api,
    clock: host.clock,
    nonce: () => `rw117${++nonceSeq}`,
    log: () => {},
    continuationDelayMs: 1500,
    getOpenRequirements: async () => [],
    getAllRequirements: async () => [],
  });
  try {
    await engine.startupScan();
    await flush();
    return { goal: structuredClone(host.goal(MAIN)) };
  } finally {
    await engine.dispose();
  }
}

test("R117 M-02 R88 专用提醒：rejected/无 turnId wire 投影绝不消耗提醒预算，pending 保留且不写 reminded", { timeout: 8000 }, async () => {
  for (const variant of ["missing-turn", "explicit-rejected"] as const) {
    const { goal } = await runRequirementWakeLookupCase(variant);
    const wake = goal.requirementWake;
    assert.ok(wake?.pending, `${variant}: 未确认送达时 pending 必须保留供同号核对/有限重试`);
    assert.ok(wake.pending.messageId.startsWith("session-workbench:goal-requirement-wake:"), `${variant}: 原 messageId 保留不换号`);
    assert.equal(wake.remindedFingerprint, undefined, `${variant}: 绝不写 remindedFingerprint`);
    assert.equal(wake.remindedCount, undefined, `${variant}: 绝不消耗 1/3 提醒预算`);
    assert.ok((wake.pending.attempts ?? 0) >= 1, `${variant}: 只能按未知记账一次尝试`);
  }
});

test("R117 M-02 R88 专用提醒：queue 仍持有消息 → 不得补记 reminded 指纹/计数", { timeout: 8000 }, async () => {
  const { goal } = await runRequirementWakeLookupCase("queue-only");
  const wake = goal.requirementWake;
  assert.ok(wake?.pending, "queue-only 时 pending 必须保留");
  assert.equal(wake.remindedFingerprint, undefined, "queue 项不能冒充已送达提醒");
  assert.equal(wake.remindedCount, undefined);
  assert.ok((wake.pending.attempts ?? 0) >= 1);
});

test("R117 M-02 R88 专用提醒：accepted 正证据正常写 remindedFingerprint/count=1 并清 pending", { timeout: 8000 }, async () => {
  const { goal } = await runRequirementWakeLookupCase("accepted");
  const wake = goal.requirementWake;
  assert.equal(wake?.pending, undefined, "accepted 后清 pending");
  assert.equal(wake?.remindedFingerprint, "a1b2c3d4e5f60718");
  assert.equal(wake?.remindedCount, 1);
});
