/**
 * R57 round-4 operation × await-point interleaving matrix (black box).
 *
 * Only public GoalEngine entry points are called. Host RPCs are supplied through the real
 * constructor's `paseo` option. We first trace the host RPCs of one uncontended completion,
 * then replay the same scenario for every (operation, RPC boundary) pair. Boundary N means:
 * the engine is suspended awaiting answer to host RPC N; the operation starts and its
 * synchronous prefix runs before that answer is released.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { GoalEngine } from "../../server/goal/engine.ts";
import { MetadataTransactionManager } from "../../server/metadata-tx.ts";
import { GOAL_METADATA_KEY } from "../../shared/goal/contracts.ts";
import { R57FakeHost, settle, type HostCall } from "./helpers/r57-round4-fake-host.ts";

const BASE = Date.parse("2026-01-23T00:00:00.000Z");
const OPERATIONS = ["pause", "resume", "edit", "set", "delete", "complete", "cancel", "archive", "real-user-turn", "manual-stop"] as const;
type Operation = typeof OPERATIONS[number];
const NO_OLD_DELIVERY: readonly Operation[] = ["pause", "edit", "set", "delete", "complete", "cancel", "archive", "real-user-turn", "manual-stop"];
let observedBoundaryCount = 8;

interface Scenario {
  host: R57FakeHost;
  engine: GoalEngine;
  op?: Promise<unknown>;
  op2?: Promise<unknown>;
  suspendedId?: string;
}

async function buildScenario(boundary: number | null, operation: Operation | null, second?: { boundary: number; operation: Operation }): Promise<Scenario> {
  const trace: HostCall[] = [];
  let armed = false;
  let firedFirst = false;
  let firedSecond = false;
  let sent = false;
  let scenario!: Scenario;
  const host = new R57FakeHost({
    start: BASE,
    onSendCall(call) { if (call.text.includes("【目标模式续跑") || call.text.includes("【目标模式接力")) sent = true; },
    beforeCall(call) {
      if (sent) return;
      if (!armed || boundary === null) return;
      if (!sent) trace.push(call);
      if (!firedFirst && trace.length === boundary) {
        firedFirst = true;
        scenario.suspendedId = host.goal("p")?.continuationIntent?.messageId;
        // Start the competing public operation while the engine awaits this host RPC.
        // Do not await here: its synchronous prefix (generation/active-operation accounting)
        // runs now; disk writes may continue concurrently, exactly like a real RPC handler.
        scenario.op = runOperation(scenario, operation!);
        scenario.op.catch(() => undefined);
      }
      if (second && !firedSecond && trace.length === second.boundary) {
        firedSecond = true;
        scenario.op2 = runOperation(scenario, second.operation);
        scenario.op2.catch(() => undefined);
      }
    },
  });
  const agent = host.addAgent("p");
  const tx = new MetadataTransactionManager(host.api.agents);
  let nonce = 0;
  const engine = new GoalEngine({
    tx, paseo: host.api, clock: host.clock, nonce: () => `r${++nonce}`,
    log: () => {}, continuationDelayMs: 1500, resumeWindowMs: 30_000,
    reconcileDebounceMs: 20,
    cadence: { transientBackoffMs: [60_000], transientSteadyMs: 60_000, transientWindowMs: 86_400_000, jitterMaxMs: 0, frequencyWindowMs: 300_000, frequencyLimit: 5 },
    random: () => 0,
  });
  // This matrix controls hooks explicitly; automatic queue completion hooks are disabled
  // to avoid recursively starting engine work from inside the fake host's synchronous send.
  host.hookSink = null;
  scenario = { host, engine };
  await engine.control({ agentId: "p", action: "set", text: "旧目标全文不可越权投递", notify: false });
  void agent;
  host.pushEntries("p", [{ turnId: "t-user-done", seqStart: 1, item: { type: "user_message", text: "先完成上一轮工作", messageId: "u-done", clientMessageId: "u-done" } }]);
  host.agents.get("p")!.status = "idle";
  armed = true;
  await engine.onTurnAfter({ agent: { id: "p", provider: "claude" }, turnId: "t-user-done", outcome: { kind: "completed" } });
  // Let bounded-control-wait timeouts (real or fake clock) release any in-flight operation.
  await settle(80);
  await host.clock.advance(5_000, 25);
  await settle(80);
  if (scenario.op) await Promise.race([scenario.op.catch(() => undefined), new Promise<void>(resolve => setTimeout(resolve, 80))]);
  if (scenario.op2) await Promise.race([scenario.op2.catch(() => undefined), new Promise<void>(resolve => setTimeout(resolve, 80))]);
  await settle(80);
  armed = false;
  return Object.assign(scenario, { trace });
}

async function runOperation(s: Scenario, operation: Operation): Promise<unknown> {
  const { host, engine } = s;
  switch (operation) {
    case "pause": return engine.control({ agentId: "p", action: "pause" });
    case "resume": return engine.control({ agentId: "p", action: "resume" });
    case "edit": return engine.control({ agentId: "p", action: "update", text: "用户刚改成全新目标正文", notify: false });
    case "set": return engine.control({ agentId: "p", action: "set", text: "用户整体替换的新目标", notify: false });
    case "delete": return engine.control({ agentId: "p", action: "delete" });
    case "complete": return engine.control({ agentId: "p", action: "complete" });
    case "cancel": return engine.control({ agentId: "p", action: "cancel" });
    case "archive": return engine.archive("p");
    case "real-user-turn": {
      host.agents.get("p")!.status = "running";
      host.pushEntries("p", [{ turnId: "t-real-user", seqStart: 2, item: { type: "user_message", text: "先停，我改需求", messageId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", clientMessageId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" } }]);
      return engine.onTurnBefore({ agent: { id: "p", provider: "claude" }, turnId: "t-real-user" });
    }
    case "manual-stop": {
      host.agents.get("p")!.status = "idle";
      return engine.onTurnAfter({ agent: { id: "p", provider: "claude" }, turnId: "t-manual-stop", outcome: { kind: "canceled", reason: "interrupted" } });
    }
  }
}

function continuations(s: Scenario): string[] {
  return s.host.sendCalls.filter(call => call.text.includes("【目标模式续跑") || call.text.includes("【目标模式接力")).map(call => call.messageId);
}

/** 宿主已受理的续跑数（排队中 + 已投递），只计续跑/接力消息：与 continuationCount 语义严格一致，
 *  排除 goal-complete-exit 等控制通知（主控 2026-12-23 核实授权修正；与 continuations() 同口径，不削弱其他断言）。 */
function acceptedContinuationCount(s: Scenario): number {
  const isContinuation = (text: string): boolean => text.includes("【目标模式续跑") || text.includes("【目标模式接力");
  return s.host.pendingQueueFor("p").filter(item => isContinuation(item.text)).length
    + s.host.actualDeliveriesFor("p").filter(delivery => isContinuation(delivery.text)).length;
}

test("R57-T1 交错穷举：全部操作 × 发送链每个宿主RPC等待边界，旧正文永不在操作生效后送达", async () => {
  // Trace uncontended run. Boundary indexes are derived from the current implementation's
  // observable host RPC count, so the matrix survives private scheduler/refactor changes.
  const baseline = await buildScenario(null, null);
  assert.equal(continuations(baseline).length, 1, "无竞争对照必须正常发出一份续跑");
  const goal = baseline.host.goal("p");
  assert.equal(goal.continuationCount, 1, "无竞争对照计数必须与宿主受理一致");
  assert.equal(goal.continuationIntent?.sentAt !== undefined || goal.continuationIntent === undefined, true, "已受理不得残留未落定待发");
  assert.equal(baseline.host.pendingQueueFor("p").length + baseline.host.actualDeliveriesFor("p").length, 1, "宿主队列/实际投递恰一份");
  await baseline.engine.dispose();
  // The uncontended replay (boundary null) only knows calls when boundary is numeric;
  // discover K by re-running trace from the first run? buildScenario traced only when boundary!==null.
  // Use an explicit discovery pass with a non-triggering boundary sentinel.
  let maxBoundary = 0;
  {
    const seen: HostCall[] = [];
    let sent = false;
    const host = new R57FakeHost({ start: BASE, onSendCall(call) { if (call.text.includes("【目标模式续跑") || call.text.includes("【目标模式接力")) sent = true; }, beforeCall(call) { if (recording && !sent) seen.push(call); } });
    let recording = false;
    const engine = new GoalEngine({ tx: new MetadataTransactionManager(host.api.agents), paseo: host.api, clock: host.clock, nonce: () => "trace", log: () => {}, continuationDelayMs: 1500, resumeWindowMs: 30_000 });
    host.addAgent("p"); host.hookSink = null;
    await engine.control({ agentId: "p", action: "set", text: "旧目标全文不可越权投递", notify: false });
    host.pushEntries("p", [{ turnId: "t-user-done", seqStart: 1, item: { type: "user_message", text: "先完成上一轮工作", messageId: "u-done" } }]);
    recording = true;
    await engine.onTurnAfter({ agent: { id: "p", provider: "claude" }, turnId: "t-user-done", outcome: { kind: "completed" } });
    await settle(80);
    maxBoundary = seen.length;
    await engine.dispose();
  }
  assert.ok(maxBoundary >= 2, `发送前应有可插入的异步宿主RPC边界，实际只有 ${maxBoundary}`);
  observedBoundaryCount = maxBoundary;
  const failures: string[] = [];
  let examples = 0;
  for (const operation of OPERATIONS) {
    for (let boundary = 1; boundary <= maxBoundary; boundary += 1) {
      examples += 1;
      const s = await buildScenario(boundary, operation);
      try {
        const ids = continuations(s);
        const goalNow = s.host.goal("p");
        const acceptedOutcomes = new Set(["queued", "direct-delivered", "deduplicated"]);
        const oldBodySent = s.host.sendCalls.some(call => acceptedOutcomes.has(call.outcome) && call.messageId === s.suspendedId && ids.includes(call.messageId));
        if (NO_OLD_DELIVERY.includes(operation)) {
          // If authorization was already persisted when the operation started, that exact
          // generation/message id must never reach the host. A new id may only be a fresh
          // authorization for the operation's new facts (and is checked by count consistency).
          if (s.suspendedId !== undefined && (oldBodySent || ids.includes(s.suspendedId))) failures.push(`${operation}@RPC${boundary}: 已作废的旧授权仍送达 ${s.suspendedId}`);
        } else {
          // Explicit resume may reauthorize a fresh message with a new generation/id,
          // but it must never deliver the already-suspended authorization.
          if (oldBodySent) failures.push(`${operation}@RPC${boundary}: 继续操作后仍送达被作废的旧编号 ${s.suspendedId}`);
        }
        // Overall invariant: accepted/queued host continuation count equals recorded continuation count.
        {
          const accepted = acceptedContinuationCount(s);
          const counted = goalNow?.continuationCount ?? 0;
          if (counted !== accepted) failures.push(`${operation}@RPC${boundary}: 计数${counted}≠宿主实际/排队${accepted}`);
        }
      } finally { await s.engine.dispose(); }
    }
  }
  assert.equal(failures.length, 0, `交错矩阵 ${examples} 例失败 ${failures.length} 例；最短复现：set(notify:false)→onTurnAfter(t-user-done,completed)，在所列宿主RPC等待边界并发启动操作→settle：\n${failures.slice(0, 24).join("\n")}`);
});

test("R57-T1 随机双操作交错（固定种子42例）：两操作落在随机RPC边界，至多一条实际受理且计数/待发/宿主一致", async () => {
  let state = 0x16357 ^ 0x57;
  const next = (): number => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state; };
  const failures: string[] = [];
  for (let index = 0; index < 42; index += 1) {
    const op1 = OPERATIONS[next() % OPERATIONS.length]!;
    const op2 = OPERATIONS[next() % OPERATIONS.length]!;
    const b1 = 1 + (next() % Math.max(1, observedBoundaryCount));
    const b2 = 1 + (next() % Math.max(1, observedBoundaryCount));
    const s = await buildScenario(Math.min(b1, b2), b1 <= b2 ? op1 : op2, { boundary: Math.max(b1, b2), operation: b1 <= b2 ? op2 : op1 });
    try {
      const acceptedCalls = s.host.sendCalls.filter(call => (call.text.includes("【目标模式续跑") || call.text.includes("【目标模式接力")) && (call.outcome === "queued" || call.outcome === "direct-delivered"));
      const actualOrQueued = acceptedContinuationCount(s);
      const counted = s.host.goal("p")?.continuationCount ?? 0;
      if (acceptedCalls.length > 1) failures.push(`#${index} ${op1}@${b1}+${op2}@${b2}: 同轮受理${acceptedCalls.length}>1`);
      if (counted !== actualOrQueued) failures.push(`#${index} ${op1}@${b1}+${op2}@${b2}: 计数${counted}≠宿主实际/排队${actualOrQueued}`);
    } finally { await s.engine.dispose(); }
  }
  assert.equal(failures.length, 0, `固定种子 seed=0x16357 随机双操作42例失败${failures.length}：\n${failures.slice(0, 20).join("\n")}`);
});
