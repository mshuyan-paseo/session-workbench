import { test } from "node:test";
import assert from "node:assert/strict";
import {
  decide,
  DEFAULT_RESUME_WINDOW_MS,
  GOAL_DECISION_LABEL,
  GOAL_NO_PROGRESS_LIMIT,
  GOAL_STOP_REASON_HINT,
  GOAL_STOP_REASON_LABEL,
  goalDecisionHint,
  type GoalLiveSnapshot,
} from "../../shared/goal/runtime.ts";
import { goalDocSchema, newGoalDoc, type GoalDoc, type GoalLastTurn, type GoalLoop, type GoalObstruction } from "../../shared/goal/contracts.ts";

/**
 * 派单 143-B（目标模式状态机）：decide(facts, now) 表驱动测试。
 * 覆盖设计第三节全部 11 行、相邻行同时命中的先后顺序、旧文档 loop.state 只读换算。
 */

const NOW = 1_000_000;
const doc = (patch: Partial<GoalDoc> = {}): GoalDoc => ({ ...newGoalDoc("a", "目标", NOW - 10_000), ...patch });
const loop = (patch: Partial<GoalLoop> = {}): GoalLoop => ({
  state: "running", reason: null, since: NOW - 1000, attempts: 0, lastTurnId: null, ...patch,
});
const live = (patch: Partial<GoalLiveSnapshot> = {}): GoalLiveSnapshot => ({ status: "idle", ...patch });
const completed = (turnId: string | null = "t1"): GoalLastTurn => ({ turnId, outcome: "completed", at: NOW - 500 });
const d = (docArg: GoalDoc | null, liveArg: GoalLiveSnapshot | null, windowMs?: number) => decide({ doc: docArg, live: liveArg }, NOW, windowMs);
/** 旧版原始文档（只有 loop、没有新字段）经唯一入口 goalDocSchema 迁移后再交给 decide。 */
const legacy = (legacyLoop: GoalLoop, patch: Partial<GoalDoc> = {}): GoalDoc => goalDocSchema.parse({ ...newGoalDoc("a", "目标", NOW - 10_000), ...patch, loop: legacyLoop });

// ---- 第 1 行：隐藏 ----
test("decide 1 隐藏：无目标/已删除/已取消/已完成/已归档都隐藏", () => {
  for (const value of [null, doc({ active: false, status: "deleted" }), doc({ active: false, status: "cancelled" }), doc({ active: false, status: "completed" }), doc({ archivedAt: NOW })]) {
    const r = d(value, live({ status: "running" }));
    assert.equal(r.state, "hidden");
    assert.equal(r.text, "");
    assert.equal(r.action, "none");
  }
});

// ---- 第 2 行：已暂停 ----
test("decide 2 已暂停：paused 事实最先命中，即使实时 running/有权限请求/有阻碍", () => {
  const paused = doc({ paused: true, obstruction: { reason: "turn_failed", since: NOW - 1 } });
  for (const livePatch of [{ status: "running" }, { status: "idle", nextTurnPending: true }, { status: "idle", pendingPermissions: [{}] }, { status: "error" }, { status: "closed" }, { status: "idle", waitingOn: 3 }]) {
    const r = d(paused, live(livePatch));
    assert.equal(r.state, "paused");
    assert.equal(r.reason, "user_paused");
    assert.equal(r.text, "已暂停");
    assert.equal(r.action, "none");
  }
  // 旧文档 loop.state stalled/user_paused 只读换算为暂停事实。
  assert.equal(d(legacy(loop({ state: "stalled", reason: "user_paused" })), live({ status: "running" })).state, "paused");
});

// ---- 第 3 行：未知（拿不到实时快照） ----
test("decide 3 未知：拿不到实时快照或快照尚不可用 → 状态未知，不沿用旧状态", () => {
  for (const value of [legacy(loop({ state: "running" })), doc({ lastTurn: completed() })]) {
    const r = d(value, null);
    assert.equal(r.state, "unknown");
    assert.equal(r.cause, "live_missing");
    assert.equal(r.text, "状态未知");
    assert.equal(r.action, "none");
  }
  const init = d(doc({ lastTurn: completed() }), live({ status: "initializing" }));
  assert.equal(init.state, "unknown");
  assert.equal(init.cause, "live_not_ready");
  assert.equal(init.action, "none");
});

// ---- 第 4 行：等待你 ----
test("decide 4 等待你确认：未处理权限请求/显式确认优先于运行中与等待子任务", () => {
  for (const count of [[{ id: "perm-1" }], 2]) {
    const r = d(doc(), live({ status: "running", pendingPermissions: count as any }));
    assert.equal(r.state, "waiting_user");
    assert.equal(r.text, "等待你确认");
    assert.equal(r.action, "none");
  }
  assert.equal(d(doc(), live({ status: "idle", pendingPermissions: [], waitingOn: 2 })).state, "waiting");
});

// ---- 第 5 行：运行中 ----
test("decide 5 运行中：只有实时在跑/有排队回合且无未解除停止原因才绿", () => {
  for (const livePatch of [{ status: "running" }, { status: "idle", nextTurnPending: true }, { status: "running", waitingOn: 2 }]) {
    const r = d(doc({ lastTurn: completed() }), live(livePatch));
    assert.equal(r.state, "running");
    assert.equal(r.reason, null);
    assert.equal(r.text, "运行中");
    assert.equal(r.action, "none");
  }
  // 旧文档无 loop/loop running 且次数未用尽：实时 running 仍如实显示运行中。
  assert.equal(d(doc(), live({ status: "running" })).state, "running");
  assert.equal(d(legacy(loop({ state: "running" })), live({ status: "running" })).state, "running");
});

// ---- 第 6 行：对话中 ----
test("decide 6 对话中：目标受阻或已停时真实会话在跑 → 未运行 · 原因，不因对话变绿；R89 user_stopped 锁存例外地如实报已停+会话运行中", () => {
  // R89：user_stopped 是持久“目标已停”锁存。真 Stop 后外部通知短时唤起时，宿主 running 但目标仍停；
  // 必须报 stopped/reason=user_stopped，文案明确会话运行中而目标保持停止，绝不谎称会话“未运行”。
  for (const livePatch of [{ status: "running" }, { status: "idle", nextTurnPending: true }]) {
    const r = d(doc({ obstruction: { reason: "user_stopped", since: NOW - 1 } }), live(livePatch));
    assert.equal(r.state, "stopped");
    assert.equal(r.reason, "user_stopped");
    assert.equal(r.text, "已停 · 上一回合被中止（会话运行中，目标保持停止）");
    assert.notEqual(r.state, "running");
    assert.notEqual(r.state, "conversing");
    assert.equal(r.action, "none");
  }
  // 空闲稳态仍用原短文案，不追加“会话运行中”。
  const idleStopped = d(doc({ obstruction: { reason: "user_stopped", since: NOW - 1 } }), live({ status: "idle" }));
  assert.equal(idleStopped.state, "stopped");
  assert.equal(idleStopped.text, "已停 · 上一回合被中止");

  const cases: Array<[GoalObstruction, string]> = [
    [{ reason: "turn_failed", since: NOW - 1 }, "未运行 · 回合失败"],
    [{ reason: "max_continuations", since: NOW - 1 }, "未运行 · 续跑次数已用尽"],
    [{ reason: "unrecoverable", since: NOW - 1 }, "未运行 · 不可恢复错误"],
    [{ reason: "too_frequent", since: NOW - 1 }, "未运行 · 续跑过于频繁"],
    [{ reason: "retry_exhausted", since: NOW - 1 }, "未运行 · 重试期限已到"],
    [{ reason: "no_progress", since: NOW - 1 }, "未运行 · 没有新进展"],
    [{ reason: "quota_wait", since: NOW - 1 }, "未运行 · 额度已用完"],
  ];
  for (const [obstruction, text] of cases) {
    for (const livePatch of [{ status: "running" }, { status: "idle", nextTurnPending: true }]) {
      const r = d(doc({ obstruction, lastTurn: completed("t9") }), live(livePatch));
      assert.equal(r.state, "conversing");
      assert.equal(r.reason, obstruction.reason);
      assert.equal(r.text, text);
      assert.notEqual(r.state, "running");
      assert.equal(r.action, "none");
    }
  }
});

test("R89 decide：interruptedByReplacement 的 canceled 回合不作为可续跑结果，空闲保守 unknown、不冒充已停；真实结果/显式继续仍可用", () => {
  const replaced = doc({
    lastTurn: { turnId: "t-replaced", outcome: "canceled", at: NOW - 1, interruptedByReplacement: true } as any,
  });
  const idle = d(replaced, live({ status: "idle" }));
  assert.equal(idle.state, "unknown");
  assert.equal(idle.cause, "turn_unknown");
  assert.equal(idle.action, "none");
  // 旧形如带 R 的 canceled 即使在 idle 也不报 user_stopped（那是锁存 obstruction 的职责）。
  assert.notEqual(idle.state, "stopped");
  // 后继真实/外部回合完成即覆盖 lastTurn；这里验证显式继续的既有优先权不被 R 阻断。
  const resumed = d({ ...replaced, resumeRequestedAt: NOW }, live());
  assert.equal(resumed.state, "resuming");
  assert.equal(resumed.action, "continue");
  // 切号归因与替换归因互不冒充：仅 interruptedBySwitch 走 switchRelay 路径，R 不给自动 continue。
  assert.equal(d({ ...replaced, switchRelay: { id: "sw1", at: NOW } as any }, live()).action, "continue");
});

// ---- 第 7 行：等待子任务 ----
test("decide 7 等待子任务：本机/后台/远端等待事实与主机离线说明", () => {
  for (const livePatch of [{ waitingOn: 1 }, { localWaitingOn: 2 }, { backgroundWork: { count: 1 } }]) {
    const r = d(doc({ lastTurn: completed() }), live(livePatch));
    assert.equal(r.state, "waiting");
    assert.equal(r.text, "等待子任务");
    assert.equal(r.note, null);
    assert.equal(r.action, "none");
  }
  const local = d(doc({ lastTurn: completed(), waitingLocal: true }), live());
  assert.equal(local.state, "waiting");
  const remote = d(doc({ lastTurn: completed(), remoteWait: { hosts: [{ serverId: "srv-cage", label: "cage", connectedAt: "2026-01-01T00:00:00.000Z" }], offline: ["cage"] } }), live());
  assert.equal(remote.state, "waiting");
  assert.equal(remote.note, "（cage 离线）");
  assert.equal(remote.text, "等待子任务（cage 离线）");
  assert.equal(remote.action, "none");
  const unconfirmed = d(doc({ lastTurn: completed(), remoteWait: { hosts: [], unconfirmed: true } }), live());
  assert.equal(unconfirmed.state, "waiting");
  assert.ok(unconfirmed.text.includes("状态未知"));
  const childUnknown = d(doc({ lastTurn: completed(), remoteWait: { hosts: [], childrenUnknown: true } }), live());
  assert.equal(childUnknown.state, "waiting");
  assert.equal(childUnknown.text, "等待子任务（子会话状态未知）");
});

// ---- 第 8 行：受阻 ----
test("decide 8 受阻：失败回合/发送失败/额度用尽分别如实显示具体原因；agent_closed 死文案删除", () => {
  const reasons = ["turn_failed", "network_timeout", "process_exit", "quota_wait", "send_failed", "relay_missed", "native_loop_lost", "unknown"] as const;
  for (const reason of reasons) {
    const r = d(doc({ obstruction: { reason, since: NOW - 1 }, lastTurn: { turnId: "t1", outcome: "failed", at: NOW - 2 } }), live());
    assert.equal(r.state, "blocked");
    assert.equal(r.reason, reason);
    assert.equal(r.action, "none");
    assert.equal(r.text, `受阻 · ${GOAL_STOP_REASON_LABEL[reason]}`);
  }
  assert.equal(GOAL_STOP_REASON_LABEL.quota_wait, "额度已用完");
  assert.ok((goalDecisionHint(d(doc({ obstruction: { reason: "turn_failed", since: NOW }, lastTurn: completed() }), live())) ?? "").includes("自动重试"), "R57：临时失败按节奏自动重试");
  // 派单150：error 无接力/继续资格只现场显示受阻（优先 lastTurn 失败分类，否则会话报错），closed 与 idle 同判定。
  const err = d(doc({ lastTurn: completed() }), live({ status: "error" }));
  assert.equal(err.state, "blocked");
  assert.equal(err.reason, "agent_error");
  const errFailed = d(doc({ lastTurn: { turnId: "t1", outcome: "failed", at: NOW - 1 } }), live({ status: "error" }));
  assert.equal(errFailed.state, "blocked");
  assert.equal(errFailed.reason, "turn_failed");
  const closed = d(doc({ lastTurn: completed() }), live({ status: "closed" }));
  assert.equal(closed.state, "resuming");
  assert.equal(closed.action, "continue");
  assert.equal("agent_closed" in GOAL_STOP_REASON_LABEL, false);
  // 上一回合 failed 事实（引擎尚未落阻碍）同样受阻。
  const failed = d(doc({ lastTurn: { turnId: "t1", outcome: "failed", message: "timeout", at: NOW - 1 } }), live());
  assert.equal(failed.state, "blocked");
  assert.equal(failed.reason, "turn_failed");
});
// ---- 第 9 行：已停 ----
test("decide 9 已停：被中止/连续无进展/不可恢复/过频/重试期限 → 已停 · 原因，等用户（max_continuations 旧上限视为不存在）", () => {
  for (const [reason, label] of [["user_stopped", "上一回合被中止"], ["no_progress", "没有新进展"], ["unrecoverable", "不可恢复错误"], ["too_frequent", "续跑过于频繁"], ["retry_exhausted", "重试期限已到"]] as const) {
    const r = d(doc({ obstruction: { reason, since: NOW - 1 }, lastTurn: completed() }), live());
    assert.equal(r.state, "stopped");
    assert.equal(r.reason, reason);
    assert.equal(r.action, "none");
    assert.equal(r.text, `已停 · ${label}`);
  }
  // 上一回合 canceled 事实（未落阻碍）→ 已停。
  const canceled = d(doc({ lastTurn: { turnId: "t2", outcome: "canceled", cancelReason: "interrupted", at: NOW - 1 } }), live());
  assert.equal(canceled.state, "stopped");
  assert.equal(canceled.reason, "user_stopped");
  // R57-07：旧总次数上限不再停；唯一迁移清除该阻碍后按上一回合 completed 重新判定。
  const oldMax = d(doc({ obstruction: { reason: "max_continuations", since: NOW - 1 }, lastTurn: completed() }), live());
  assert.equal(oldMax.state, "resuming");
  assert.equal(oldMax.action, "continue");
});

// ---- 第 10 行：续跑 ----
test("decide 10 续跑：仅上一回合 completed 且以上都不命中才 action=continue", () => {
  const r = d(doc({ lastTurn: completed("t1") }), live());
  assert.equal(r.state, "resuming");
  assert.equal(r.action, "continue");
  assert.equal(r.text, "即将继续");
  assert.equal(r.reason, null);
  // 已发出续跑意图：确认窗口内只等待不重发；窗口到期无权威结果 → 状态未知、点继续，不再冒充 relay_missed 自动重试。
  const sent = d(doc({ lastTurn: completed("t1"), continuationIntent: { key: "t1", turnId: "t1", at: NOW - 1000, sentAt: NOW - 1000 } }), live());
  assert.equal(sent.state, "resuming");
  assert.equal(sent.action, "none");
  assert.equal(sent.recheckAt, NOW - 1000 + DEFAULT_RESUME_WINDOW_MS);
  const expired = d(doc({ lastTurn: completed("t1"), continuationIntent: { key: "t1", turnId: "t1", at: NOW - 40_000, sentAt: NOW - 40_000 } }), live());
  assert.equal(expired.state, "unknown");
  assert.equal(expired.reason, null);
  assert.equal(expired.cause, "turn_unknown");
  assert.equal(expired.action, "none");
  // 旧版无待发正文的散落意图无法安全重发：保持旧 send_failed；新版完整待发记录另有 R57 第三轮测试。
  const unsent = d(doc({ lastTurn: completed("t1"), continuationIntent: { key: "t1", turnId: "t1", at: NOW - 10 } }), live());
  assert.equal(unsent.state, "blocked");
  assert.equal(unsent.reason, "send_failed");
  assert.equal(unsent.action, "none");
  // 幂等键已记录但没有待确认意图 → 不重发。
  const done = d(doc({ lastTurn: completed("t1"), continuedTurnIds: ["t1"] }), live());
  assert.equal(done.state, "unknown");
  assert.equal(done.action, "none");
  assert.equal(d(doc({ lastTurn: completed("t1"), lastContinuedTurnId: "t1" }), live()).action, "none");
  // 用户明确要求继续：放宽上一回合非 completed、已续跑键与实时 error 一次。
  for (const base of [
    doc({ lastTurn: { turnId: "t1", outcome: "failed", at: NOW - 1 }, resumeRequestedAt: NOW - 1 }),
    doc({ lastTurn: { turnId: "t1", outcome: "canceled", at: NOW - 1 }, resumeRequestedAt: NOW - 1 }),
    doc({ lastTurn: completed("t1"), continuedTurnIds: ["t1"], resumeRequestedAt: NOW - 1 }),
  ]) {
    const resumed = d(base, live());
    assert.equal(resumed.state, "resuming");
    assert.equal(resumed.action, "continue");
  }
  assert.equal(d(doc({ resumeRequestedAt: NOW, lastTurn: completed() }), live({ status: "error" })).action, "continue");
});

// ---- 第 11 行：未知（上一回合结果无法确认） ----
test("decide 11 未知：没有可确认的上一回合结果（旧 loop running / idle 推断不算正常结束）", () => {
  for (const value of [doc(), doc({ lastTurn: { turnId: "t1", outcome: "unknown", at: NOW } }), legacy(loop({ state: "running" }))]) {
    const r = d(value, live());
    assert.equal(r.state, "unknown");
    assert.equal(r.cause, "turn_unknown");
    assert.equal(r.text, "状态未知");
    assert.equal(r.action, "none");
  }
  // 非 idle/error/closed 的不可识别实时状态同样未知。
  const weird = d(doc({ lastTurn: completed() }), live({ status: "suspended" }));
  assert.equal(weird.state, "unknown");
  assert.equal(weird.action, "none");
});

// ---- 相邻行优先级 ----
test("decide 优先级：暂停 > 未知(无快照) > 等待你 > 运行中/对话中 > 等待子任务 > 受阻/已停 > 续跑", () => {
  // 暂停压过权限等待与实时 running。
  assert.equal(d(doc({ paused: true }), live({ status: "running", pendingPermissions: [1] })).state, "paused");
  // 无实时快照压过权限等待。
  assert.equal(d(doc(), null).cause, "live_missing");
  // 等待你压过运行中。
  assert.equal(d(doc(), live({ status: "running", pendingPermissions: [1] })).state, "waiting_user");
  // 运行中/对话中压过等待子任务。
  assert.equal(d(doc({ obstruction: { reason: "user_stopped", since: NOW } }), live({ status: "running", waitingOn: 2 })).state, "stopped");
  assert.equal(d(doc({ obstruction: { reason: "no_progress", since: NOW } }), live({ status: "running", waitingOn: 2 })).state, "conversing");
  assert.equal(d(doc({ lastTurn: completed() }), live({ status: "running", waitingOn: 2 })).state, "running");
  // 等待子任务（idle）压过受阻/已停事实：设计第三节顺序 7 先于 8/9。
  assert.equal(d(doc({ obstruction: { reason: "turn_failed", since: NOW }, lastTurn: completed() }), live({ waitingOn: 1 })).state, "waiting");
  // 受阻/已停压过可续跑。
  assert.equal(d(doc({ obstruction: { reason: "turn_failed", since: NOW }, lastTurn: completed() }), live()).state, "blocked");
  assert.equal(d(doc({ obstruction: { reason: "max_continuations", since: NOW }, lastTurn: completed() }), live()).state, "resuming", "R57-07 旧上限由唯一迁移清除，按上一回合结果重新判定");
  assert.equal(d(doc({ obstruction: { reason: "too_frequent", since: NOW }, lastTurn: completed() }), live()).state, "stopped");
});

// ---- 旧文档 loop.state 经入口迁移为新字段后再判定 ----
test("decide 旧文档兼容：loop.state 换算为事实、不再写回结论，旧 waiting 正常续跑、旧 running 空闲不猜", () => {
  // 旧 stalled 原因无损换算为阻碍/已停。
  assert.equal(d(legacy(loop({ state: "stalled", reason: "turn_failed" })), live()).state, "blocked");
  assert.equal(d(legacy(loop({ state: "stalled", reason: "quota_wait" })), live({ status: "error" })).reason, "quota_wait");
  assert.equal(d(legacy(loop({ state: "stalled", reason: "max_continuations" })), live()).state, "unknown", "旧上限原因不再产生阻碍；无真实上一回合结果保持未知");
  assert.equal(d(legacy(loop({ state: "stalled", reason: "user_stopped" })), live()).state, "stopped");
  // 旧 waiting（上一回合 completed 换算）→ 可续跑；仍有等待工作时等待。
  const legacyWaiting = legacy(loop({ state: "waiting", lastTurnId: "t7" }));
  assert.equal(d(legacyWaiting, live()).action, "continue");
  assert.equal(d(legacyWaiting, live({ waitingOn: 1 })).state, "waiting");
  // 旧 resuming：确认窗口内不重发，超窗无权威结果 → 状态未知、点继续。
  const legacyResuming = legacy(loop({ state: "resuming", since: NOW - 1000, lastTurnId: "t8" }));
  const r = d(legacyResuming, live());
  assert.equal(r.state, "resuming");
  assert.equal(r.action, "none");
  assert.equal(d(legacy(loop({ state: "resuming", since: NOW - 40_000, lastTurnId: "t8" })), live()).state, "unknown");
  // R57-07：旧 count=30/max=30 的 running 文档没有真实 lastTurn，不凭旧上限停止也不自动续跑。
  const bug = legacy(loop({ state: "running", reason: null, lastTurnId: "t30" }), { continuationCount: 30, maxContinuations: 30 });
  const br = d(bug, live());
  assert.equal(br.state, "unknown");
  assert.equal(br.reason, null);
  assert.equal(d(bug, live({ status: "running" })).state, "running");
  assert.equal(d(bug, live({ status: "running" })).reason, null);
  // 新字段/迁移结果中不再保留 loop 结论。
  assert.equal("loop" in legacyWaiting, false);
  assert.equal("loop" in legacyResuming, false);
  assert.equal("loop" in bug, false);
});

test("decide 文案与提示：状态标签表齐全，受阻/已停都有恢复指引，无进展上限为 3", () => {
  for (const key of ["hidden", "paused", "unknown", "waiting_user", "running", "conversing", "waiting", "blocked", "stopped", "waiting_retry", "resuming"] as const) {
    assert.equal(typeof GOAL_DECISION_LABEL[key], "string");
  }
  assert.equal(GOAL_DECISION_LABEL.waiting_user, "等待你确认");
  assert.equal(GOAL_DECISION_LABEL.resuming, "即将继续");
  assert.equal(GOAL_NO_PROGRESS_LIMIT, 3);
  for (const reason of ["turn_failed", "network_timeout", "process_exit", "quota_wait", "send_failed", "agent_error", "relay_missed", "user_stopped", "max_continuations", "no_progress", "user_paused", "unrecoverable", "too_frequent", "retry_exhausted"] as const) {
    assert.ok(GOAL_STOP_REASON_LABEL[reason].length > 0);
    assert.ok(GOAL_STOP_REASON_HINT[reason].includes("继续") || GOAL_STOP_REASON_HINT[reason].includes("清除") || GOAL_STOP_REASON_HINT[reason].includes("会话"), `${reason} 有恢复指引`);
  }
  assert.ok(GOAL_STOP_REASON_HINT.quota_wait.includes("自动重试"), "R57：额度按重置时间/节奏自动重试");
  assert.ok(!GOAL_STOP_REASON_HINT.quota_wait.includes("不会自动重试"));
  assert.ok(GOAL_STOP_REASON_HINT.user_paused.includes("普通对话不会解除暂停"));
  // 派单145：手动停止由真实用户的下一条消息解除，提示不得再暗示只能点「继续」才恢复。
  assert.ok(GOAL_STOP_REASON_HINT.user_stopped.includes("直接发消息"), "user_stopped 提示说明发消息即可恢复");
  assert.ok(GOAL_STOP_REASON_HINT.user_stopped.includes("正常结束"), "user_stopped 提示说明该轮正常结束后继续");
  assert.ok(GOAL_STOP_REASON_HINT.user_stopped.includes("点「继续」"), "仍可通过点「继续」立即恢复");
  assert.ok(!/只能|才(?:能|会)恢复|须点/.test(GOAL_STOP_REASON_HINT.user_stopped), "不再有“点继续才能恢复”的旧说法");
});
