import { test } from "node:test";
import assert from "node:assert/strict";
import { deriveGoalRuntime, DEFAULT_RESUME_WINDOW_MS, GOAL_RUNTIME_LABEL, GOAL_STOP_REASON_LABEL, type GoalLiveSnapshot } from "../../shared/goal/runtime.ts";
import { newGoalDoc, type GoalDoc, type GoalLoop } from "../../shared/goal/contracts.ts";

/**
 * 派单 58 §4 测试项 1 + 返工 1 §1/§3/§4：deriveGoalRuntime 表驱动。
 * 铁律：绿色/蓝色只能由实时快照证明；undefined 等待字段 = 未知（绝不当 0）。
 */

const NOW = 1_000_000;
const doc = (loop?: GoalLoop): GoalDoc => ({ ...newGoalDoc("a", "目标", 0), ...(loop ? { loop } : {}) });
const loop = (patch: Partial<GoalLoop> = {}): GoalLoop => ({
  state: "running", reason: null, since: NOW - 1000, attempts: 0, lastTurnId: null, ...patch,
});
const live = (patch: Partial<GoalLiveSnapshot> = {}): GoalLiveSnapshot => ({ status: "idle", ...patch });

// ---- 绿色：只能由实时快照证明 ----
test("deriveGoalRuntime 绿色：实时 running 或 nextTurnPending，无论持久化记录写什么", () => {
  for (const persisted of [undefined, loop({ state: "stalled", reason: "user_stopped" }), loop({ state: "running" })]) {
    assert.deepEqual(deriveGoalRuntime(doc(persisted), live({ status: "running" }), NOW), { state: "running", reason: null, recheckAt: null });
    assert.deepEqual(deriveGoalRuntime(doc(persisted), live({ status: "idle", nextTurnPending: true }), NOW), { state: "running", reason: null, recheckAt: null });
  }
});

// ---- 蓝色：实时空闲 + 等待工作 ----
test("deriveGoalRuntime 蓝色：实时 idle 且 waitingOn/localWaitingOn/backgroundWork 大于 0", () => {
  for (const patch of [{ waitingOn: 2 }, { localWaitingOn: 1 }, { backgroundWork: { count: 1 } }]) {
    assert.deepEqual(deriveGoalRuntime(doc(loop({ state: "stalled", reason: "turn_failed" })), live(patch), NOW), { state: "waiting", reason: null, recheckAt: null });
  }
  assert.deepEqual(deriveGoalRuntime(doc(), live({ status: "running", waitingOn: 2 }), NOW), { state: "running", reason: null, recheckAt: null });
});

// ---- 黄色：resuming 且在窗口内（返工 1 §1：recheckAt = since + window） ----
test("deriveGoalRuntime 黄色：loop.resuming 窗口内返回 recheckAt；超窗转红", () => {
  const resuming = loop({ state: "resuming", since: NOW - 1000 });
  assert.deepEqual(deriveGoalRuntime(doc(resuming), live(), NOW), { state: "resuming", reason: null, recheckAt: NOW - 1000 + DEFAULT_RESUME_WINDOW_MS });
  const expired = loop({ state: "resuming", since: NOW - DEFAULT_RESUME_WINDOW_MS });
  assert.deepEqual(deriveGoalRuntime(doc(expired), live(), NOW), { state: "stalled", reason: "relay_missed", recheckAt: null });
  assert.deepEqual(deriveGoalRuntime(doc(loop({ state: "resuming", since: NOW - 5000 })), live(), NOW, 10_000), { state: "resuming", reason: null, recheckAt: NOW + 5000 });
});

// ---- 红色：持久化在跑而实时不支持（铁律核心） ----
test("deriveGoalRuntime 红色：持久化 running、实时空闲且超窗 → relay_missed（绝不显示绿色）", () => {
  const persistedRunning = loop({ state: "running", since: NOW - 60_000 });
  assert.deepEqual(deriveGoalRuntime(doc(persistedRunning), live({ status: "idle" }), NOW), { state: "stalled", reason: "relay_missed", recheckAt: null });
  assert.deepEqual(deriveGoalRuntime(doc(loop({ state: "running", attempts: 9, lastTurnId: "t" })), live(), NOW), { state: "stalled", reason: "relay_missed", recheckAt: null });
});

test("deriveGoalRuntime 红色：stalled 原因取持久化 reason；无记录可解释 → unknown", () => {
  for (const reason of ["user_stopped", "turn_failed", "max_continuations", "send_failed", "relay_missed", "native_loop_lost"] as const) {
    assert.deepEqual(deriveGoalRuntime(doc(loop({ state: "stalled", reason })), live(), NOW), { state: "stalled", reason, recheckAt: null });
  }
  assert.deepEqual(deriveGoalRuntime(doc(), live(), NOW), { state: "stalled", reason: "unknown", recheckAt: null });
  // waiting 记录但实时已知无等待（计数 0）→ 红 unknown。
  assert.deepEqual(deriveGoalRuntime(doc(loop({ state: "waiting", reason: null })), live({ waitingOn: 0, localWaitingOn: 0, backgroundWork: { count: 0 } }), NOW), { state: "stalled", reason: "unknown", recheckAt: null });
});

test("deriveGoalRuntime 红色：实时 error/closed 优先取 agent_error/agent_closed", () => {
  assert.deepEqual(deriveGoalRuntime(doc(loop({ state: "running" })), live({ status: "error" }), NOW), { state: "stalled", reason: "agent_error", recheckAt: null });
  assert.deepEqual(deriveGoalRuntime(doc(loop({ state: "resuming", since: NOW })), live({ status: "closed" }), NOW), { state: "stalled", reason: "agent_closed", recheckAt: null });
});

test("deriveGoalRuntime 隐藏：目标不可见或实时快照未到达 → null", () => {
  assert.equal(deriveGoalRuntime(null, live(), NOW), null);
  assert.equal(deriveGoalRuntime(doc(), null, NOW), null);
  assert.equal(deriveGoalRuntime({ ...doc(), active: false }, live(), NOW), null);
  assert.equal(deriveGoalRuntime({ ...doc(), archivedAt: 5 }, live(), NOW), null);
});

test("deriveGoalRuntime 旧文档无 loop 字段可解析：实时 running 仍绿、空闲仍红", () => {
  const legacy = newGoalDoc("a", "目标", 0);
  assert.deepEqual(deriveGoalRuntime(legacy, live({ status: "running" }), NOW), { state: "running", reason: null, recheckAt: null });
  assert.deepEqual(deriveGoalRuntime(legacy, live(), NOW), { state: "stalled", reason: "unknown", recheckAt: null });
});

// ---- 返工 1 §3：字段未知 ≠ 0（降级保真，绝不显示绿色） ----
test("返工1 §3：等待字段未知 + 持久化 waiting + backgroundWork 已知 0 → 蓝色", () => {
  const persistedWaiting = loop({ state: "waiting", reason: null });
  // waitingOn/localWaitingOn 均 undefined（未知），backgroundWork 已知 0。
  assert.deepEqual(deriveGoalRuntime(doc(persistedWaiting), live({ backgroundWork: { count: 0 } }), NOW), { state: "waiting", reason: null, recheckAt: null });
});

test("返工1 §3：等待字段未知 + 持久化 running → 不是绿色（红 relay_missed）", () => {
  const r = deriveGoalRuntime(doc(loop({ state: "running", since: NOW - 60_000 })), live({ backgroundWork: { count: 0 } }), NOW);
  assert.notEqual(r!.state, "running");
  assert.deepEqual(r, { state: "stalled", reason: "relay_missed", recheckAt: null });
  // 未知 + 无 loop → 红 unknown，仍非绿。
  assert.deepEqual(deriveGoalRuntime(doc(), live({ backgroundWork: { count: 0 } }), NOW), { state: "stalled", reason: "unknown", recheckAt: null });
});

test("返工1 §3：等待字段已知为 0 + 持久化 waiting → 按实时显示红色（未知规则不覆盖已知）", () => {
  assert.deepEqual(
    deriveGoalRuntime(doc(loop({ state: "waiting" })), live({ waitingOn: 0, localWaitingOn: 0, backgroundWork: { count: 0 } }), NOW),
    { state: "stalled", reason: "unknown", recheckAt: null },
  );
});

test("返工1 §3：等待字段未知但 backgroundWork 未知 → 不声称蓝色（无任何实时证明）", () => {
  // backgroundWork 也未知（undefined）：不满足「已知为 0」，按现有规则红。
  assert.deepEqual(deriveGoalRuntime(doc(loop({ state: "waiting" })), live(), NOW), { state: "stalled", reason: "unknown", recheckAt: null });
});

// ---- 返工 1 §4：canceled 文案如实（原因码不变） ----
test("返工1 §4：user_stopped 文案涵盖手动停止与切换，不再写死「你手动停止了会话」", () => {
  assert.notEqual(GOAL_STOP_REASON_LABEL.user_stopped, "你手动停止了会话");
  assert.ok(GOAL_STOP_REASON_LABEL.user_stopped.includes("手动停止或切换"));
  assert.ok(GOAL_STOP_REASON_LABEL.user_stopped.includes("恢复"));
});

// ---- 派单 74：手动暂停态（user_paused → paused，最先判断） ----
test("deriveGoalRuntime paused：user_paused 即使实时 running 也返回 paused（派单 74）", () => {
  const paused = loop({ state: "stalled", reason: "user_paused" });
  // 暂停最先判断：即使点暂停时当前回合还在收尾（实时 running/排队/等待/error/closed），也如实显示已暂停。
  for (const livePatch of [
    { status: "running" },
    { status: "idle", nextTurnPending: true },
    { status: "idle", waitingOn: 2 },
    { status: "idle" },
    { status: "error" },
    { status: "closed" },
  ]) {
    assert.deepEqual(deriveGoalRuntime(doc(paused), live(livePatch), NOW), { state: "paused", reason: "user_paused", recheckAt: null });
  }
  // 其他 stalled 原因不受影响：实时 running 仍绿。
  assert.deepEqual(deriveGoalRuntime(doc(loop({ state: "stalled", reason: "user_stopped" })), live({ status: "running" }), NOW), { state: "running", reason: null, recheckAt: null });
  // 目标不可见/快照未到达仍 null（fail-closed 不变）。
  assert.equal(deriveGoalRuntime({ ...doc(paused), active: false }, live({ status: "running" }), NOW), null);
  assert.equal(deriveGoalRuntime(doc(paused), null, NOW), null);
});

test("派单 74：paused 状态文案与 user_paused 原因文案", () => {
  assert.equal(GOAL_RUNTIME_LABEL.paused, "已暂停");
  assert.ok(GOAL_STOP_REASON_LABEL.user_paused.includes("已手动暂停"));
  assert.ok(GOAL_STOP_REASON_LABEL.user_paused.includes("继续"));
});

// ---- 派单 109-B（F4）：quota_wait 诚实展示 ----
test("派单 109-B F4：实时 error + stalled/quota_wait 保留 quota_wait（不被 agent_error 盖掉）；文案直白", () => {
  const quotaWait = loop({ state: "stalled", reason: "quota_wait" });
  assert.deepEqual(deriveGoalRuntime(doc(quotaWait), live({ status: "error" }), NOW), { state: "stalled", reason: "quota_wait", recheckAt: null });
  assert.deepEqual(deriveGoalRuntime(doc(quotaWait), live(), NOW), { state: "stalled", reason: "quota_wait", recheckAt: null });
  // 其他 stalled 原因在实时 error 下仍取 agent_error（零回归）。
  assert.deepEqual(deriveGoalRuntime(doc(loop({ state: "stalled", reason: "turn_failed" })), live({ status: "error" }), NOW), { state: "stalled", reason: "agent_error", recheckAt: null });
  assert.ok(GOAL_STOP_REASON_LABEL.quota_wait.includes("所有账号额度已用尽"));
  assert.ok(GOAL_STOP_REASON_LABEL.quota_wait.includes("等待账号额度恢复"));
});
