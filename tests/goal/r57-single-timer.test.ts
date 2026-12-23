import test from "node:test";
import assert from "node:assert/strict";
import { classifyGoalFailure } from "../../shared/goal/cadence.ts";
import { newGoalDoc, type GoalDoc } from "../../shared/goal/contracts.ts";
import {
  GOAL_CLOSED_STABLE_MS,
  GOAL_DELIVERY_CONFIRM_WINDOW_MS,
  GOAL_LOCAL_RELEASE_STABLE_MS,
  GOAL_WAIT_POLL_BACKOFF_MS,
  nextWakeAt,
  type GoalLiveSnapshot,
} from "../../shared/goal/runtime.ts";
import { GoalEngine } from "../../server/goal/engine.ts";
import { MetadataTransactionManager } from "../../server/metadata-tx.ts";
import { R57FakeHost, settle } from "./helpers/r57-round4-fake-host.ts";

const BASE = Date.parse("2026-01-23T00:00:00.000Z");

function baseDoc(patch: Partial<GoalDoc> = {}): GoalDoc {
  return { ...newGoalDoc("a", "单一定时器目标", BASE), ...patch };
}

function idleLive(patch: Partial<GoalLiveSnapshot> = {}): GoalLiveSnapshot {
  return { status: "idle", waitingOn: 0, localWaitingOn: 0, backgroundWork: { count: 0 }, pendingPermissions: [], ...patch };
}

test("R57-ST-1: model not found / unknown model / model does not exist 归为 unrecoverable 且零重试计划", async () => {
  for (const [msg, code] of [
    ["model gpt-r57-nonexistent not found", undefined],
    ["Model: claude-99 not found in registry", undefined],
    ["unknown model: foo-bar", undefined],
    ["Requested model gpt-x does not exist", undefined],
    ["provider rejected request", "unknown_model"],
    ["provider rejected request", "model_not_found"],
  ] as const) {
    const c = classifyGoalFailure(msg, code);
    assert.deepEqual(c, { kind: "unrecoverable", reason: "unrecoverable" }, `期望不可恢复: msg=${msg} code=${code}`);
  }

  const host = new R57FakeHost({ start: BASE });
  host.addAgent("p");
  const engine = new GoalEngine({ tx: new MetadataTransactionManager(host.api.agents), paseo: host.api, clock: host.clock, log: () => {} });
  try {
    await engine.control({ agentId: "p", action: "set", text: "模型错误零重试", notify: false });
    await engine.onTurnAfter({
      agent: { id: "p", provider: "antigravity" },
      turnId: "t-bad-model",
      outcome: { kind: "failed", error: { message: "model gpt-r57-nonexistent not found" } },
    });
    const doc = host.goal("p");
    assert.equal(doc.obstruction?.reason, "unrecoverable");
    assert.equal(doc.retryPlan, undefined, "不可恢复模型错误不得生成重试计划");
    assert.equal(host.clock.pendingCount(), 0, "不可恢复后零定时器");
    await host.clock.advance(600_000, 10_000);
    assert.equal(host.sendCalls.length, 0, "推进 10 分钟零自动重发");
  } finally {
    await engine.dispose();
  }
});

test("R57-ST-2: 纯函数 nextWakeAt 覆盖 6 类唤醒来源、最早优先、未来起点收敛与静默态返回 null", () => {
  const now = BASE + 100_000;
  // 隐藏 / 已暂停（无 deferUntil） / 守卫忙均返回 null
  assert.equal(nextWakeAt(baseDoc({ active: false, status: "completed" }), idleLive(), {}, now), null);
  assert.equal(nextWakeAt(baseDoc({ paused: true }), idleLive(), {}, now), null);
  assert.equal(nextWakeAt(baseDoc({ paused: true }), idleLive(), { deferUntil: now + 200 }, now), now + 200);
  assert.equal(nextWakeAt(baseDoc({ retryPlan: { id: "p1", at: now + 5_000, reason: "turn_failed", failures: 1, firstFailureAt: now, mode: "transient" } }), idleLive(), { guardBusy: true }, now), null);

  // 1) 重试计划到点与过去时间按 now 处理
  const withPlan = baseDoc({ retryPlan: { id: "p1", at: now + 45_000, reason: "turn_failed", failures: 1, firstFailureAt: now, mode: "transient" } });
  assert.equal(nextWakeAt(withPlan, idleLive(), {}, now), now + 45_000);
  const overduePlan = baseDoc({ retryPlan: { id: "p1", at: now - 5_000, reason: "turn_failed", failures: 1, firstFailureAt: now - 65_000, mode: "transient" } });
  assert.equal(nextWakeAt(overduePlan, idleLive(), {}, now), now);

  // 2) 待发验证：verifying 取退避与 10 分钟截止较早者；running 态不唤醒（防 0ms 空转）
  const verifyingDoc = baseDoc({
    continuationIntent: { key: "t1", turnId: "t1", at: now - 10_000, messageId: "session-workbench:goal-continue:a:r1-c1:1", text: "go", action: "goal-continue", attempts: 1, lastAttemptAt: now },
  });
  assert.equal(nextWakeAt(verifyingDoc, idleLive(), {}, now), now + 2_000);
  assert.equal(nextWakeAt(verifyingDoc, idleLive({ status: "running" }), {}, now), null);
  // 未来 lastAttemptAt/at 回拨收敛到 now
  const rolledBackDoc = baseDoc({
    continuationIntent: { key: "t1", turnId: "t1", at: now + 3_600_000, messageId: "session-workbench:goal-continue:a:r1-c1:1", text: "go", action: "goal-continue", attempts: 1, lastAttemptAt: now + 3_600_000 },
  });
  assert.equal(nextWakeAt(rolledBackDoc, idleLive(), {}, now), now + 2_000);
  const nearDeadlineDoc = baseDoc({
    continuationIntent: { key: "t1", turnId: "t1", at: now - (GOAL_DELIVERY_CONFIRM_WINDOW_MS - 500), messageId: "session-workbench:goal-continue:a:r1-c1:1", text: "go", action: "goal-continue", attempts: 4, lastAttemptAt: now },
  });
  assert.equal(nextWakeAt(nearDeadlineDoc, idleLive(), {}, now), now + 500);

  // 3) 已受理确认窗口结束
  const confirmedDoc = baseDoc({
    continuationIntent: { key: "t1", turnId: "t1", at: now - 5_000, sentAt: now - 5_000, messageId: "session-workbench:goal-continue:a:r1-c1:1" },
  });
  assert.equal(nextWakeAt(confirmedDoc, idleLive(), { windowMs: 30_000 }, now), now + 25_000);

  // 4) 本机子会话清空稳定窗（未来起点同样收敛到 now）
  assert.equal(nextWakeAt(baseDoc({ waitingLocal: true }), idleLive(), { localClearSince: now - 100 }, now), now + GOAL_LOCAL_RELEASE_STABLE_MS - 100);
  assert.equal(nextWakeAt(baseDoc({ waitingLocal: true }), idleLive(), { localClearSince: now + 99_000 }, now), now + GOAL_LOCAL_RELEASE_STABLE_MS);

  // 5) closed 会话 10 秒稳定等待
  const completedDoc = baseDoc({ lastTurn: { turnId: "t1", outcome: "completed", at: now - 1_000 } });
  assert.equal(nextWakeAt(completedDoc, idleLive({ status: "closed" }), { closedSince: now - 2_000 }, now), now + GOAL_CLOSED_STABLE_MS - 2_000);

  // 6) 远端/等待探测与重连稳定期取最早
  const remoteDoc = baseDoc({ remoteWait: { hosts: [{ serverId: "h1", label: "家", connectedAt: "2026-01-23T00:00:00Z" }], stableUntil: now + 3_500 } });
  assert.equal(nextWakeAt(remoteDoc, idleLive(), { remoteProbe: { level: 2, lastAt: now } }, now), now + 3_500);
  assert.equal(nextWakeAt(remoteDoc, idleLive(), { remoteProbe: { level: 0, lastAt: now } }, now), now + GOAL_WAIT_POLL_BACKOFF_MS[0]!);

  // 多源并存取最早
  assert.equal(nextWakeAt(withPlan, idleLive(), { openSince: now - 500, openDelayMs: 1_500, deferUntil: now + 300 }, now), now + 300);
});

test("R57-ST-3: reconcile 遇短暂宿主错误自动按退避重排、不丢唤醒且全程至多 1 个定时器", async () => {
  let failRefreshCount = 2;
  const host = new R57FakeHost({
    start: BASE,
    beforeCall(call) {
      if (call.method === "refresh" && failRefreshCount > 0) {
        failRefreshCount -= 1;
        throw new Error("transient host refresh failure");
      }
    },
  });
  host.addAgent("p");
  const engine = new GoalEngine({
    tx: new MetadataTransactionManager(host.api.agents),
    paseo: host.api,
    clock: host.clock,
    nonce: () => "err1",
    log: () => {},
  });
  try {
    failRefreshCount = 0;
    await engine.control({ agentId: "p", action: "set", text: "异常自愈目标", notify: false });
    host.pushEntries("p", [{ turnId: "t1", seqStart: 1, item: { type: "user_message", text: "干活", messageId: "u1" } }]);
    await engine.onTurnAfter({ agent: { id: "p", provider: "claude" }, turnId: "t1", outcome: { kind: "failed", error: { message: "network timeout" } } });
    // 推进至重试计划到期，前两次 refresh 故意抛错，第三次成功
    const planAt = host.goal("p").retryPlan.at;
    failRefreshCount = 2;
    await host.clock.advance(planAt - host.clock.now() + 100, 500);
    assert.equal(host.clock.pendingCount(), 1, "首次 refresh 失败后必须排上唯一退避定时器，绝不丢唤醒");
    // 2s 后第 2 次仍失败 -> 排 5s 退避；再过 5s 第 3 次成功并发出续跑
    await host.clock.advance(2_100, 500);
    assert.equal(host.clock.pendingCount(), 1, "第 2 次失败后仍保持唯一退避定时器");
    await host.clock.advance(5_100, 500);
    assert.equal(host.sendCalls.filter(c => c.text.includes("【目标模式续跑")).length, 1, "退避恢复后恰好发出一次续跑");
  } finally {
    await engine.dispose();
  }
});

test("R57-ST-4: queue.withdraw 成功后完整回滚意图、计数、recentContinuations、continuedTurnIds 与 lastContinuedTurnId（兼容真实 0.22.3 队列项 id 字段）", async () => {
  let injectOtherTurnOnQueueList = false;
  const host = new R57FakeHost({
    start: BASE,
    beforeCall(call) {
      if (injectOtherTurnOnQueueList && call.method === "queue.list") {
        injectOtherTurnOnQueueList = false;
        host.agents.get("p")!.status = "running";
      }
    },
  });
  // 真实 Paseo 0.22.3 queue.list() 返回 { id, seq, text, state }（无 messageId 字段）
  const origRef = host.api.agents.ref.bind(host.api.agents);
  host.api.agents.ref = (agentId: string) => {
    const handle = origRef(agentId);
    const origList = handle.queue.list.bind(handle.queue);
    handle.queue.list = async () => {
      const res = await origList();
      return {
        held: false,
        items: (res?.items ?? []).map((item: any, idx: number) => ({ id: item.messageId, seq: idx + 1, text: item.text, state: item.state })),
      };
    };
    return handle;
  };
  host.addAgent("p");
  const engine = new GoalEngine({
    tx: new MetadataTransactionManager(host.api.agents),
    paseo: host.api,
    clock: host.clock,
    nonce: () => "wd1",
    log: () => {},
  });
  try {
    await engine.control({ agentId: "p", action: "set", text: "撤回完整回滚验证", notify: false });
    host.pushEntries("p", [{ turnId: "t-done", seqStart: 1, item: { type: "user_message", text: "开始", messageId: "u1" } }]);
    injectOtherTurnOnQueueList = true;
    await engine.onTurnAfter({ agent: { id: "p", provider: "claude" }, turnId: "t-done", outcome: { kind: "completed" } });
    await settle(40);
    const doc = host.goal("p");
    assert.equal(host.pendingQueueFor("p").length, 0, "排队消息必须被撤回");
    assert.equal(doc.continuationIntent, undefined, "撤回后待发意图清空");
    assert.equal(doc.continuationCount, 0, "撤回后计数为 0");
    assert.equal(doc.recentContinuations, undefined, "撤回后 recentContinuations 回滚");
    assert.equal(doc.continuedTurnIds, undefined, "撤回后 continuedTurnIds 回滚");
    assert.equal(doc.lastContinuedTurnId, null, "撤回后 lastContinuedTurnId 回到未发前");
  } finally {
    await engine.dispose();
  }
});

test("R57-ST-5: 归档/删除/完成/取消/dispose 完整淘汰会话记录与定时器；在途发送期间保留 gen 至结束再淘汰", async () => {
  const gate: { release?: () => void } = {};
  let holdQueueList = false;
  const host = new R57FakeHost({
    start: BASE,
    async beforeCall(call) {
      if (holdQueueList && call.method === "queue.list") {
        holdQueueList = false;
        await new Promise<void>(resolve => { gate.release = resolve; });
      }
    },
  });
  host.addAgent("a1");
  host.addAgent("a2");
  host.addAgent("a3");
  const engine = new GoalEngine({
    tx: new MetadataTransactionManager(host.api.agents),
    paseo: host.api,
    clock: host.clock,
    nonce: () => "ev1",
    log: () => {},
  });
  try {
    // 1) delete / complete / cancel 后零定时器
    for (const [id, action] of [["a1", "delete"], ["a2", "complete"], ["a3", "cancel"]] as const) {
      await engine.control({ agentId: id, action: "set", text: `目标 ${id}`, notify: false });
      await engine.onTurnAfter({ agent: { id, provider: "claude" }, turnId: `t-${id}`, outcome: { kind: "failed", error: { message: "network timeout" } } });
      assert.ok(host.clock.pendingCount() >= 1);
      await engine.control({ agentId: id, action });
    }
    assert.equal(host.clock.pendingCount(), 0, "全部关闭后零残留定时器");

    // 2) archive 撞上在途发送：保留 gen 使撤回触发，发送结束后淘汰零残留
    host.addAgent("a4");
    await engine.control({ agentId: "a4", action: "set", text: "归档撞在途", notify: false });
    host.pushEntries("a4", [{ turnId: "t4", seqStart: 1, item: { type: "user_message", text: "干活", messageId: "u4" } }]);
    holdQueueList = true;
    const turnPromise = engine.onTurnAfter({ agent: { id: "a4", provider: "claude" }, turnId: "t4", outcome: { kind: "completed" } });
    await settle(40);
    assert.ok(gate.release, "应已停在 queue.list 在途窗口");
    const archivePromise = engine.archive("a4");
    await settle(10);
    gate.release();
    await Promise.all([turnPromise, archivePromise]);
    await settle(40);
    assert.equal(host.pendingQueueFor("a4").length, 0, "归档期间 gen 递增必须触发排队撤回");
    assert.equal(host.goal("a4").archivedAt !== null, true, "归档标记写入成功");
    assert.equal(host.clock.pendingCount(), 0, "归档且在途结束后零残留定时器");
  } finally {
    await engine.dispose();
    assert.equal(host.clock.pendingCount(), 0, "dispose 后零定时器");
  }
});

test("R57-ST-6: 停止目标后不再新受理旧正文——运行中停止转 user_stopped 零后续发送；挂起队列残留在本插件消息被真实用户回合解除前撤回", async () => {
  // A) 续跑已受理并开始回合，用户停止（cancelAgent→turn_canceled）：转 user_stopped，推进时间零新发送。
  const host = new R57FakeHost({ start: BASE, autoDispatchQueue: true });
  host.addAgent("p");
  const engine = new GoalEngine({ tx: new MetadataTransactionManager(host.api.agents), paseo: host.api, clock: host.clock, nonce: () => "st6", log: () => {} });
  try {
    await engine.control({ agentId: "p", action: "set", text: "停止后不得新受理旧正文", notify: false });
    host.pushEntries("p", [{ turnId: "t-done", seqStart: 1, item: { type: "user_message", text: "干活", messageId: "u1" } }]);
    await engine.onTurnAfter({ agent: { id: "p", provider: "claude" }, turnId: "t-done", outcome: { kind: "completed" } });
    await settle(60);
    assert.equal(host.goal("p").continuationCount, 1, "停止前已受理一次续跑");
    assert.ok(host.actualDeliveriesFor("p").length >= 1, "续跑回合已开始");
    const sentBefore = host.sendCalls.filter(c => c.text.includes("【目标模式续跑")).length;
    await engine.onTurnAfter({ agent: { id: "p", provider: "claude" }, turnId: "t-stop", outcome: { kind: "canceled", reason: "interrupted" } });
    await settle(40);
    assert.equal(host.goal("p").obstruction?.reason, "user_stopped", "停止落盘 user_stopped");
    assert.equal(host.goal("p").retryPlan, undefined, "停止不得排重试计划");
    await host.clock.advance(600_000, 5_000);
    await settle(40);
    assert.equal(host.sendCalls.filter(c => c.text.includes("【目标模式续跑")).length, sentBefore, "停止后推进 10 分钟零新受理旧正文");
  } finally {
    await engine.dispose();
  }

  // B) 续跑已受理但仍在宿主队列挂起（未派发）：真实用户回合开始前必须撤回本插件挂起消息，绝不留在队列等后续放行。
  const host2 = new R57FakeHost({ start: BASE });
  host2.addAgent("q");
  const engine2 = new GoalEngine({ tx: new MetadataTransactionManager(host2.api.agents), paseo: host2.api, clock: host2.clock, nonce: () => "st6b", log: () => {} });
  try {
    await engine2.control({ agentId: "q", action: "set", text: "挂起队列残留必须撤回", notify: false });
    host2.pushEntries("q", [{ turnId: "t-done", seqStart: 1, item: { type: "user_message", text: "干活", messageId: "u1" } }]);
    await engine2.onTurnAfter({ agent: { id: "q", provider: "claude" }, turnId: "t-done", outcome: { kind: "completed" } });
    await settle(60);
    assert.equal(host2.goal("q").continuationCount, 1, "已受理");
    assert.equal(host2.pendingQueueFor("q").length, 1, "续跑消息仍在宿主队列挂起");
    host2.agents.get("q")!.status = "running";
    host2.pushEntries("q", [{ turnId: "t-real", seqStart: 2, item: { type: "user_message", text: "先停，我改需求", messageId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", clientMessageId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" } }]);
    await engine2.onTurnBefore({ agent: { id: "q", provider: "claude" }, turnId: "t-real" });
    await settle(60);
    assert.equal(host2.pendingQueueFor("q").length, 0, "真实用户回合解除前必须撤回本插件挂起消息，停止后不得再被宿主放行受理");
  } finally {
    await engine2.dispose();
  }
});

test("R57-ST-7: 等待重试期间插件重启保持原计划编号/时间/首次失败时间；到点恰好续一次；重启期间已到期恢复后执行一次", async () => {
  const host = new R57FakeHost({ start: BASE });
  host.addAgent("p");
  const tx = new MetadataTransactionManager(host.api.agents);
  const opts = { tx, paseo: host.api, clock: host.clock, nonce: () => "st7", log: () => {}, cadence: { transientBackoffMs: [60_000], transientSteadyMs: 60_000, jitterMaxMs: 0 } };
  const engine = new GoalEngine(opts);
  let plan: any;
  try {
    await engine.control({ agentId: "p", action: "set", text: "重启保持原计划", notify: false });
    host.pushEntries("p", [{ turnId: "t1", seqStart: 1, item: { type: "user_message", text: "干活", messageId: "u1" } }]);
    await engine.onTurnAfter({ agent: { id: "p", provider: "claude" }, turnId: "t1", outcome: { kind: "failed", error: { message: "network timeout" } } });
    await settle(40);
    plan = host.goal("p").retryPlan;
    assert.ok(plan && plan.at > host.clock.now(), "失败排未来计划");
    const firstFailureAt = host.goal("p").failureStreak.firstFailureAt;
    await engine.dispose();

    // 插件重启：同一持久文档新建引擎并启动扫描，计划编号/时间/首次失败时间不变。
    const engine2 = new GoalEngine(opts);
    try {
      await engine2.startupScan();
      await settle(40);
      const after = host.goal("p").retryPlan;
      assert.equal(after?.id, plan.id, "重启后计划编号不变");
      assert.equal(after?.at, plan.at, "重启后计划时间不变");
      assert.equal(host.goal("p").failureStreak?.firstFailureAt, firstFailureAt, "重启后首次失败时间不变");
      assert.equal(host.clock.pendingCount(), 1, "重启重建唯一定时器");
      await host.clock.advance(plan.at - host.clock.now() + 100, 500);
      await settle(60);
      assert.equal(host.sendCalls.filter(c => c.text.includes("【目标模式续跑")).length, 1, "到原计划点恰好续一次");
    } finally {
      await engine2.dispose();
    }
  } finally {
    await engine.dispose().catch(() => {});
  }

  // 重启期间计划已到期：恢复后执行一次即可（不算缺陷），不提前、不重复。
  const host3 = new R57FakeHost({ start: BASE });
  host3.addAgent("r");
  const tx3 = new MetadataTransactionManager(host3.api.agents);
  const opts3 = { tx: tx3, paseo: host3.api, clock: host3.clock, nonce: () => "st7c", log: () => {}, cadence: { transientBackoffMs: [60_000], transientSteadyMs: 60_000, jitterMaxMs: 0 } };
  const engine3 = new GoalEngine(opts3);
  try {
    await engine3.control({ agentId: "r", action: "set", text: "重启期间到期", notify: false });
    host3.pushEntries("r", [{ turnId: "t1", seqStart: 1, item: { type: "user_message", text: "干活", messageId: "u1" } }]);
    await engine3.onTurnAfter({ agent: { id: "r", provider: "claude" }, turnId: "t1", outcome: { kind: "failed", error: { message: "network timeout" } } });
    await settle(40);
    const plan3 = host3.goal("r").retryPlan;
    await engine3.dispose();
    host3.clock.setNow(plan3.at + 5_000); // 重启期间已过原计划点
    const engine4 = new GoalEngine(opts3);
    try {
      await engine4.startupScan();
      await settle(80);
      assert.equal(host3.sendCalls.filter(c => c.text.includes("【目标模式续跑")).length, 1, "到期计划恢复后执行一次");
      assert.equal(host3.goal("r").failureStreak?.firstFailureAt, plan3.firstFailureAt, "首次失败时间不被恢复时刻改写");
    } finally {
      await engine4.dispose();
    }
  } finally {
    await engine3.dispose().catch(() => {});
  }
});
