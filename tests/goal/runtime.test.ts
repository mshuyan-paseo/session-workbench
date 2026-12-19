import { test } from "node:test";
import assert from "node:assert/strict";
import { deriveGoalRuntime, DEFAULT_RESUME_WINDOW_MS, type GoalLiveSnapshot } from "../../shared/goal/runtime.ts";
import { newGoalDoc, type GoalDoc, type GoalLoop } from "../../shared/goal/contracts.ts";

/**
 * 派单 58 §4 测试项 1：deriveGoalRuntime 表驱动。
 * 覆盖每种实时状态 × 持久化记录组合，尤其「持久化写着 running、实时空闲且超时 → 红色」。
 * 铁律：绿色/蓝色只能由实时快照证明。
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
    assert.deepEqual(deriveGoalRuntime(doc(persisted), live({ status: "running" }), NOW), { state: "running", reason: null });
    assert.deepEqual(deriveGoalRuntime(doc(persisted), live({ status: "idle", nextTurnPending: true }), NOW), { state: "running", reason: null });
  }
});

// ---- 蓝色：实时空闲 + 等待工作 ----
test("deriveGoalRuntime 蓝色：实时 idle 且 waitingOn/localWaitingOn/backgroundWork 大于 0", () => {
  for (const patch of [{ waitingOn: 2 }, { localWaitingOn: 1 }, { backgroundWork: { count: 1 } }]) {
    assert.deepEqual(deriveGoalRuntime(doc(loop({ state: "stalled", reason: "turn_failed" })), live(patch), NOW), { state: "waiting", reason: null });
  }
  // 非 idle（running）优先绿色，不落入蓝色。
  assert.deepEqual(deriveGoalRuntime(doc(), live({ status: "running", waitingOn: 2 }), NOW), { state: "running", reason: null });
});

// ---- 黄色：resuming 且在窗口内 ----
test("deriveGoalRuntime 黄色：loop.resuming 且 since 在确认窗口内；超窗转红", () => {
  const resuming = loop({ state: "resuming", since: NOW - 1000 });
  assert.deepEqual(deriveGoalRuntime(doc(resuming), live(), NOW), { state: "resuming", reason: null });
  // 恰好到窗口边界（now - since === windowMs）→ 超窗红色 relay_missed。
  const expired = loop({ state: "resuming", since: NOW - DEFAULT_RESUME_WINDOW_MS });
  assert.deepEqual(deriveGoalRuntime(doc(expired), live(), NOW), { state: "stalled", reason: "relay_missed" });
  // 自定义窗口可注入。
  assert.deepEqual(deriveGoalRuntime(doc(loop({ state: "resuming", since: NOW - 5000 })), live(), NOW, 10_000), { state: "resuming", reason: null });
});

// ---- 红色：持久化在跑而实时不支持（铁律核心） ----
test("deriveGoalRuntime 红色：持久化 running、实时空闲且超窗 → relay_missed（绝不显示绿色）", () => {
  const persistedRunning = loop({ state: "running", since: NOW - 60_000 });
  assert.deepEqual(deriveGoalRuntime(doc(persistedRunning), live({ status: "idle" }), NOW), { state: "stalled", reason: "relay_missed" });
  // 即使持久化 attempts 很大、lastTurnId 有值，实时空闲仍红。
  assert.deepEqual(deriveGoalRuntime(doc(loop({ state: "running", attempts: 9, lastTurnId: "t" })), live(), NOW), { state: "stalled", reason: "relay_missed" });
});

test("deriveGoalRuntime 红色：stalled 原因取持久化 reason；无记录可解释 → unknown", () => {
  for (const reason of ["user_stopped", "turn_failed", "max_continuations", "send_failed", "relay_missed", "native_loop_lost"] as const) {
    assert.deepEqual(deriveGoalRuntime(doc(loop({ state: "stalled", reason })), live(), NOW), { state: "stalled", reason });
  }
  assert.deepEqual(deriveGoalRuntime(doc(), live(), NOW), { state: "stalled", reason: "unknown" });
  // waiting 记录但实时无等待证明（客户端降级）→ 红 unknown。
  assert.deepEqual(deriveGoalRuntime(doc(loop({ state: "waiting", reason: null })), live(), NOW), { state: "stalled", reason: "unknown" });
});

test("deriveGoalRuntime 红色：实时 error/closed 优先取 agent_error/agent_closed", () => {
  assert.deepEqual(deriveGoalRuntime(doc(loop({ state: "running" })), live({ status: "error" }), NOW), { state: "stalled", reason: "agent_error" });
  assert.deepEqual(deriveGoalRuntime(doc(loop({ state: "resuming", since: NOW })), live({ status: "closed" }), NOW), { state: "stalled", reason: "agent_closed" });
});

test("deriveGoalRuntime 隐藏：目标不可见或实时快照未到达 → null", () => {
  assert.equal(deriveGoalRuntime(null, live(), NOW), null);
  assert.equal(deriveGoalRuntime(doc(), null, NOW), null);
  assert.equal(deriveGoalRuntime({ ...doc(), active: false }, live(), NOW), null);
  assert.equal(deriveGoalRuntime({ ...doc(), archivedAt: 5 }, live(), NOW), null);
});

test("deriveGoalRuntime 旧文档无 loop 字段可解析：实时 running 仍绿、空闲仍红", () => {
  const legacy = newGoalDoc("a", "目标", 0); // 无 loop
  assert.deepEqual(deriveGoalRuntime(legacy, live({ status: "running" }), NOW), { state: "running", reason: null });
  assert.deepEqual(deriveGoalRuntime(legacy, live(), NOW), { state: "stalled", reason: "unknown" });
});
