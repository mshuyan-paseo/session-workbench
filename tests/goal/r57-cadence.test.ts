import { test } from "node:test";
import assert from "node:assert/strict";
import {
  GOAL_TRANSIENT_BACKOFF_MS, GOAL_TRANSIENT_STEADY_MS, GOAL_TRANSIENT_WINDOW_MS,
  GOAL_QUOTA_UNKNOWN_INTERVAL_MS, GOAL_QUOTA_UNKNOWN_WINDOW_MS,
  GOAL_QUOTA_RESET_BASE_DELAY_MS, GOAL_QUOTA_RESET_MAX_DELAY_MS, GOAL_PLAN_JITTER_MAX_MS,
  GOAL_FREQUENCY_WINDOW_MS, GOAL_FREQUENCY_LIMIT, GOAL_RECENT_CONTINUATIONS_LIMIT,
  DEFAULT_GOAL_CADENCE, resolveGoalCadence, parseGoalCadenceOverrides,
  classifyGoalFailure, parseQuotaResetAt, exhaustedQuotaResetFromUsage,
  buildFailurePlan, appendRecentContinuation, recentContinuationCount, isTooFrequent,
  formatLocalRetryTime, zonedWallTimeToEpoch,
} from "../../shared/goal/cadence.ts";
import { goalDocSchema, newGoalDoc, GOAL_METADATA_KEY, type GoalDoc, type GoalFailureStreak } from "../../shared/goal/contracts.ts";
import { decide, goalDeliveryNextAt, GOAL_RETRY_PLAN_STALE_GRACE_MS, GOAL_STOP_REASON_LABEL, GOAL_STOP_REASON_HINT, GOAL_DECISION_LABEL } from "../../shared/goal/runtime.ts";
import { buildGoalContinuationMessage, buildGoalModePrompt } from "../../shared/goal/prompt.ts";
import { classifyTurnFailure, clearExecutionFacts } from "../../server/goal/engine.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

test("R57-01 生产默认节奏常量独立断言（缩短只能测试注入，默认不缩短）", () => {
  assert.deepEqual(GOAL_TRANSIENT_BACKOFF_MS, [1 * MIN, 2 * MIN, 5 * MIN, 10 * MIN, 30 * MIN]);
  assert.equal(GOAL_TRANSIENT_STEADY_MS, 30 * MIN);
  assert.equal(GOAL_TRANSIENT_WINDOW_MS, 24 * HOUR);
  assert.equal(GOAL_QUOTA_UNKNOWN_INTERVAL_MS, 30 * MIN);
  assert.equal(GOAL_QUOTA_UNKNOWN_WINDOW_MS, 8 * DAY);
  assert.equal(GOAL_QUOTA_RESET_BASE_DELAY_MS, 60_000);
  assert.equal(GOAL_QUOTA_RESET_MAX_DELAY_MS, 120_000);
  assert.equal(GOAL_PLAN_JITTER_MAX_MS, 60_000);
  assert.equal(GOAL_FREQUENCY_WINDOW_MS, 5 * MIN);
  assert.equal(GOAL_FREQUENCY_LIMIT, 5);
  assert.equal(GOAL_RECENT_CONTINUATIONS_LIMIT, 5);
  assert.deepEqual(DEFAULT_GOAL_CADENCE.transientBackoffMs, [1 * MIN, 2 * MIN, 5 * MIN, 10 * MIN, 30 * MIN]);
  assert.equal(resolveGoalCadence(undefined), DEFAULT_GOAL_CADENCE);
  assert.equal(resolveGoalCadence({ transientSteadyMs: 123 }).transientSteadyMs, 123);
  assert.equal(resolveGoalCadence({ transientSteadyMs: 123 }).transientWindowMs, 24 * HOUR, "未覆盖项保持生产默认");
  assert.deepEqual(parseGoalCadenceOverrides('{"transientBackoffMs":[1,2],"quotaResetBaseDelayMs":3}'), { transientBackoffMs: [1, 2], quotaResetBaseDelayMs: 3 });
  assert.equal(parseGoalCadenceOverrides("not json"), undefined);
  assert.equal(parseGoalCadenceOverrides('{"transientWindowMs":"10"}'), undefined);
});

test("R57-02 失败分类：真实 Claude/SDK 文案；不可恢复优先、限额、临时、无法分类按临时", () => {
  // 来源：安装的 @anthropic-ai/claude-agent-sdk/sdk.mjs 的 usage-credit 拒绝文案数组 + 派单151核实的 Claude 5-hour 限额原文。
  const quotaSamples: Array<[string, string]> = [
    ["rate_limit", "You've hit your 5-hour limit · resets 3pm (America/Los_Angeles)"],
    ["", "You've hit your weekly limit · resets Monday 9am (America/Los_Angeles)"],
    ["", "You've reached your weekly limit"],
    ["", "You're out of usage credits"],
    ["", "Your org is out of usage · add funds to continue"],
    ["", "Your seat type doesn't include usage credits"],
    ["", "Your usage allocation has been disabled by your admin"],
    ["", "Your group's usage limit is set to $0"],
    ["", "You're out of extra usage"],
    ["insufficient_quota", "insufficient quota for model"],
    ["", "余额不足，额度已用完"],
  ];
  for (const [code, msg] of quotaSamples) {
    assert.deepEqual(classifyGoalFailure(msg, code, "idle").kind, "quota", msg);
    assert.equal(classifyGoalFailure(msg, code, "idle").reason, "quota_wait", msg);
  }
  // Claude Code / Anthropic API 登录、权限、模型、上下文真实错误原文或错误码。
  const unrecoverable: Array<[string, string]> = [
    ["invalid_api_key", "Invalid API key · Please run /login"],
    ["authentication_error", "API Error: 401 authentication_error"],
    ["", "OAuth token has expired · Please run /login"],
    ["permission_error", "permission_error: user does not have access"],
    ["", "You do not have access to Claude"],
    ["model_not_found", "model: claude-sonnet-4-5 not found"],
    ["", "There's an issue with the selected model (claude-foo). It may not exist or you may not have access to it."],
    ["context_length_exceeded", "prompt is too long: 210000 tokens > 200000 maximum"],
    ["", "maximum context length exceeded"],
    ["", "上下文超长"],
  ];
  for (const [code, msg] of unrecoverable) {
    assert.deepEqual(classifyGoalFailure(msg, code, "idle"), { kind: "unrecoverable", reason: "unrecoverable" }, `${code}/${msg}`);
  }
  const transient: Array<[string, string, string]> = [
    ["ETIMEDOUT", "request timed out", "network_timeout"],
    ["ECONNRESET", "socket hang up", "network_timeout"],
    ["", "network is unreachable", "network_timeout"],
    ["", "request was aborted", "network_timeout"],
    ["", "agent process exited unexpectedly (code 1)", "process_exit"],
    ["", "provider returned 500 internal error", "turn_failed"],
    ["weird_new_code", "some brand new failure", "turn_failed"],
  ];
  for (const [code, msg, reason] of transient) assert.deepEqual(classifyGoalFailure(msg, code, "idle"), { kind: "transient", reason }, `${code}/${msg}`);
  assert.deepEqual(classifyGoalFailure("some brand new failure", "weird_new_code", "quota_wait"), { kind: "quota", reason: "quota_wait" }, "守卫限额态优先");
  assert.equal(classifyTurnFailure("You've hit your 5-hour limit · resets 3pm (America/Los_Angeles)", "rate_limit"), "quota_wait");
  assert.equal(classifyTurnFailure("Invalid API key · Please run /login", "invalid_api_key"), "unrecoverable");
});

test("R57-03 重置时间解析：时区/夏令时/跨日/刚过点宽限/带日期/过期/无法解析（纯函数）", () => {
  const p = (msg: string, at: string) => {
    const result = parseQuotaResetAt(msg, Date.parse(at));
    return result === null ? null : new Date(result).toISOString();
  };
  const msg = "You've hit your 5-hour limit · resets 3pm (America/Los_Angeles)";
  assert.equal(p(msg, "2026-01-15T22:00:00Z"), "2026-01-15T23:00:00.000Z", "冬季 PST 当日3pm");
  assert.equal(p(msg, "2026-07-15T21:00:00Z"), "2026-07-15T22:00:00.000Z", "夏季 PDT 当日3pm");
  assert.equal(p(msg, "2026-01-16T06:00:00Z"), "2026-01-16T23:00:00.000Z", "当地已深夜，跨日到明日3pm");
  assert.equal(p(msg, "2026-01-15T23:05:00Z"), "2026-01-15T23:00:00.000Z", "刚过点5分钟视为已重置，不推次日");
  assert.equal(p(msg, "2026-01-15T23:10:00Z"), "2026-01-15T23:00:00.000Z", "宽限边界10分钟内");
  assert.equal(p(msg, "2026-01-15T23:10:01Z"), "2026-01-16T23:00:00.000Z", "超过10分钟取次日");
  assert.equal(p("resets 3:30pm (America/Los_Angeles)", "2026-01-15T22:00:00Z"), "2026-01-15T23:30:00.000Z", "带分钟");
  assert.equal(p("resets 3pm (America/New_York)", "2026-01-15T18:00:00Z"), "2026-01-15T20:00:00.000Z", "另一时区 EST");
  assert.equal(p("resets 12am (UTC)", "2026-01-15T12:00:00Z"), "2026-01-16T00:00:00.000Z", "12am=00:00 已过取明日");
  assert.equal(p("resets 12pm (UTC)", "2026-01-15T12:00:00Z"), "2026-01-15T12:00:00.000Z", "12pm=12:00");
  // 夏令时：2026-03-08 02:00 PST → 03:00 PDT；3pm 当日已是 PDT(UTC-7)，22:00Z。
  assert.equal(p(msg, "2026-03-08T09:00:00Z"), "2026-03-08T22:00:00.000Z", "春季切换日");
  // 2026-11-01 02:00 PDT → 01:00 PST；3pm 已是 PST(UTC-8)，23:00Z。
  assert.equal(p("resets 2026-11-01 15:00 (America/Los_Angeles)", "2026-11-01T08:00:00Z"), "2026-11-01T23:00:00.000Z", "秋季切换日带日期");
  assert.equal(p("resets Jan 20 at 3pm (America/Los_Angeles)", "2026-01-15T22:00:00Z"), "2026-01-20T23:00:00.000Z", "英文月日");
  assert.equal(p("resets 2026-01-20 15:00 (America/Los_Angeles)", "2026-01-15T22:00:00Z"), "2026-01-20T23:00:00.000Z", "ISO日期");
  assert.equal(p("resets January 2 at 3pm (America/Los_Angeles)", "2026-12-31T20:00:00Z"), "2027-01-02T23:00:00.000Z", "无年份月日跨年");
  assert.equal(p("resets 2026-01-20 15:00 (America/Los_Angeles)", "2026-01-20T23:30:00Z"), null, "带日期且已过期超过宽限不滚动");
  assert.equal(p("resets 3pm (Mars/Olympus)", "2026-01-15T22:00:00Z"), null, "非法时区不猜");
  assert.equal(p("resets 3pm", "2026-01-15T22:00:00Z"), null, "缺时区不猜");
  assert.equal(p("resets 25pm (UTC)", "2026-01-15T22:00:00Z"), null, "非法小时");
  assert.equal(p("rate limit reached, try later", "2026-01-15T22:00:00Z"), null, "无重置文字");
  assert.equal(p("resets Feb 30 at 3pm (UTC)", "2026-02-01T00:00:00Z"), null, "非法日期");
  assert.equal(zonedWallTimeToEpoch(2026, 7, 15, 15, 0, "America/Los_Angeles"), Date.parse("2026-07-15T22:00:00Z"));
});

test("R57-04 用量窗口第二来源：仅该 Provider available 的已用尽窗口取最晚；过期/超8天忽略", () => {
  const now = Date.parse("2026-01-15T00:00:00Z");
  const iso = (h: number) => new Date(now + h * HOUR).toISOString();
  const payload = { providers: [
    { providerId: "claude", status: "available", windows: [{ usedPct: 100, remainingPct: 0, resetsAt: iso(1) }, { usedPct: 100, remainingPct: 0, resetsAt: iso(4) }, { usedPct: 90, remainingPct: 10, resetsAt: iso(20) }] },
    { providerId: "antigravity", status: "available", windows: [{ usedPct: 100, remainingPct: 0, resetsAt: iso(2) }] },
    { providerId: "other", status: "available", windows: [{ usedPct: 100, remainingPct: 0, resetsAt: iso(50) }] },
    { providerId: "claude/other", status: "error", windows: [{ usedPct: 100, remainingPct: 0, resetsAt: iso(60) }] },
  ] };
  assert.equal(exhaustedQuotaResetFromUsage(payload, "claude", now), now + 4 * HOUR, "多个用尽窗口取最晚、忽略未用尽/他 provider/非 available");
  assert.equal(exhaustedQuotaResetFromUsage(payload, "antigravity", now), now + 2 * HOUR);
  assert.equal(exhaustedQuotaResetFromUsage(payload, "dsh", now), null, "Provider 必须对应");
  const edge = { providers: [{ providerId: "claude", status: "available", windows: [
    { usedPct: 100, resetsAt: new Date(now - 11 * MIN).toISOString() },
    { remainingPct: 0, resetsAt: new Date(now + 9 * DAY).toISOString() },
    { usedPct: 100, resetsAt: "not-a-date" },
  ] }] };
  assert.equal(exhaustedQuotaResetFromUsage(edge, "claude", now), null, "已过期/超过8天/非法 ISO 都不用");
  assert.equal(exhaustedQuotaResetFromUsage(null, "claude", now), null);
});

test("R57-05 计划规则：临时 1/2/5/10/30 分后每30分、满24小时停；限额重置+60～120秒；无限额30分、满8天停；不可恢复直接停", () => {
  const now = Date.parse("2026-01-15T00:00:00Z");
  const transient = { kind: "transient" as const, reason: "network_timeout" as const };
  let prev: GoalFailureStreak | undefined;
  for (let i = 0; i < 8; i++) {
    const r = buildFailurePlan({ now: now + i * HOUR, classification: transient, previous: prev, planId: `p${i}`, random: () => 0 });
    assert.ok(r.plan);
    const expectedDelay = i < 5 ? GOAL_TRANSIENT_BACKOFF_MS[i]! : 30 * MIN;
    assert.equal(r.plan!.at, now + i * HOUR + expectedDelay, `第${i + 1}次失败`);
    assert.equal(r.plan!.failures, i + 1);
    assert.equal(r.plan!.firstFailureAt, now, "首次失败时间保持");
    assert.equal(r.plan!.mode, "transient");
    assert.equal(r.plan!.reason, "network_timeout");
    prev = r.streak;
  }
  // 随机错峰 0～60s：随机近1时额外 ≤60s（端点不越界）
  const jitter = buildFailurePlan({ now, classification: transient, planId: "j", random: () => 0.9999999 });
  assert.ok(jitter.plan!.at >= now + MIN + 59_000 && jitter.plan!.at <= now + MIN + 60_000);
  const zeroJ = buildFailurePlan({ now, classification: transient, planId: "j0", random: () => 0 });
  assert.equal(zeroJ.plan!.at, now + MIN);
  // 满24小时仍失败才停：距首次失败 >=24h 的这次失败直接停，不排计划。
  const at23 = buildFailurePlan({ now: now + 23 * HOUR, classification: transient, previous: prev, planId: "a", random: () => 0 });
  assert.ok(at23.plan);
  const at24 = buildFailurePlan({ now: now + 24 * HOUR, classification: transient, previous: prev, planId: "b", random: () => 0 });
  assert.equal(at24.plan, undefined);
  assert.equal(at24.stoppedObstruction?.reason, "retry_exhausted");
  // 限额能取得重置时间：重置点之后 60～120 秒（含错峰）。
  const quota = { kind: "quota" as const, reason: "quota_wait" as const };
  const resetAt = now + 2 * HOUR;
  const low = buildFailurePlan({ now, classification: quota, resetAt, planId: "q0", random: () => 0 });
  const high = buildFailurePlan({ now, classification: quota, resetAt, planId: "q1", random: () => 0.9999999 });
  assert.equal(low.plan!.mode, "quota_reset");
  assert.equal(low.plan!.at, resetAt + 60_000);
  assert.ok(high.plan!.at >= resetAt + 119_000 && high.plan!.at <= resetAt + 120_000, "最大不超过重置后120秒");
  // 刚过点已重置（resetAt<=now）：以 now 为基准+60～120秒，不等到过去时间。
  const passed = buildFailurePlan({ now: resetAt + 5 * MIN, resetAt, classification: quota, planId: "q2", random: () => 0 });
  assert.equal(passed.plan!.at, resetAt + 5 * MIN + 60_000);
  // 重置时间超过8天按取不到：quota_unknown 每30分钟。
  const tooFar = buildFailurePlan({ now, classification: quota, resetAt: now + 8 * DAY + 1, planId: "q3", random: () => 0 });
  assert.equal(tooFar.plan!.mode, "quota_unknown");
  assert.equal(tooFar.plan!.at, now + 30 * MIN);
  // 无限额重置：30分钟一次，满8天停。
  let qprev: GoalFailureStreak | undefined;
  for (let i = 0; i < 3; i++) {
    const r = buildFailurePlan({ now: now + i * MIN, classification: quota, resetAt: null, previous: qprev, planId: `u${i}`, random: () => 0 });
    assert.equal(r.plan!.mode, "quota_unknown");
    assert.equal(r.plan!.at, now + i * MIN + 30 * MIN);
    assert.equal(r.plan!.reason, "quota_wait");
    qprev = r.streak;
  }
  const q8 = buildFailurePlan({ now: now + 8 * DAY, classification: quota, resetAt: null, previous: qprev, planId: "u8", random: () => 0 });
  assert.equal(q8.plan, undefined);
  assert.equal(q8.stoppedObstruction?.reason, "retry_exhausted");
  // 不可恢复直接停，无计划无失败串。
  const un = buildFailurePlan({ now, classification: { kind: "unrecoverable", reason: "unrecoverable" }, planId: "x", random: () => 0 });
  assert.equal(un.plan, undefined);
  assert.equal(un.streak, undefined);
  assert.equal(un.stoppedObstruction?.reason, "unrecoverable");
});

test("R57-06/07 文档 schema：新字段；旧 maxContinuations 只读不写；唯一迁移清除旧 max 阻碍与旧满次数换算；提示词不再含 x/30", () => {
  const now = Date.parse("2026-01-15T00:00:00Z");
  const fresh = newGoalDoc("a", "目标", now);
  assert.equal("maxContinuations" in fresh, false, "新文档不再写总次数上限");
  assert.equal(goalDocSchema.safeParse({ ...fresh, maxContinuations: 30 }).success, true, "旧字段可解析");
  assert.equal((goalDocSchema.parse({ ...fresh, maxContinuations: 30 }) as any).maxContinuations, 30, "旧字段只读保留（154-B 迁移不归 R57 改），新文档不写");
  for (const legacy of [{ ...fresh, obstruction: { reason: "max_continuations", since: now } }, { ...fresh, continuationCount: 30, maxContinuations: 30, loop: { state: "running", reason: null, since: now, attempts: 0, lastTurnId: null } }]) {
    const parsed = goalDocSchema.parse(legacy);
    assert.equal(parsed.obstruction, undefined, "R57-07：旧 max 阻碍不再存在，旧 running 满次数也不产生停止原因");
  }
  const withPlan: GoalDoc = { ...fresh, retryPlan: { id: "plan-1", at: now + MIN, reason: "turn_failed", failures: 2, firstFailureAt: now - 1000, mode: "transient" }, failureStreak: { count: 2, firstFailureAt: now - 1000, kind: "transient" }, recentContinuations: [now - 5, now - 4, now - 3, now - 2, now - 1], continuationCount: 123 };
  const parsed = goalDocSchema.parse(withPlan);
  assert.deepEqual(parsed.retryPlan, withPlan.retryPlan);
  assert.deepEqual(parsed.failureStreak, withPlan.failureStreak);
  assert.deepEqual(parsed.recentContinuations, withPlan.recentContinuations);
  assert.equal(parsed.continuationCount, 123, "不限总次数，历史计数保留");
  assert.equal(goalDocSchema.safeParse({ ...fresh, recentContinuations: [1, 2, 3, 4, 5, 6] }).success, false, "近5次有界");
  const msg = buildGoalContinuationMessage({ ...fresh, continuationCount: 31 }, 32);
  assert.ok(msg.startsWith("【目标模式续跑 32】"));
  assert.ok(!msg.includes("/30") && !msg.includes("上限"));
  const sys = buildGoalModePrompt({ ...fresh, continuationCount: 40 } as GoalDoc, ["session_goal_update", "session_goal_complete", "session_goal_cancel"]);
  assert.ok(!sys.includes("/30"));
});

test("R57-07 等待重试状态与频率/次数文案；计划到期才 continue、等待本机子会话优先、到期前不发", () => {
  const now = Date.parse("2026-01-15T00:00:00Z");
  const fresh = newGoalDoc("a", "目标", now);
  const plan = { id: "p", at: now + 5 * MIN, reason: "network_timeout" as const, failures: 1, firstFailureAt: now, mode: "transient" as const };
  const doc: GoalDoc = { ...fresh, lastTurn: { turnId: "t1", outcome: "failed", at: now }, failureStreak: { count: 1, firstFailureAt: now, kind: "transient" }, retryPlan: plan, obstruction: { reason: "network_timeout", since: now } };
  const live = { status: "error", pendingPermissions: [] };
  const waiting = decide({ doc, live }, now + MIN);
  assert.equal(waiting.state, "waiting_retry");
  assert.equal(waiting.reason, "network_timeout");
  assert.equal(waiting.action, "none");
  assert.equal(waiting.recheckAt, plan.at);
  assert.ok(waiting.text.startsWith("网络超时 · "));
  assert.ok(waiting.text.endsWith(" 重试"));
  assert.match(waiting.text, /\d{2}:\d{2} 重试$/);
  assert.equal(waiting.text.slice(-8), `${formatLocalRetryTime(plan.at)} 重试`);
  const due = decide({ doc, live }, plan.at);
  assert.equal(due.state, "resuming");
  assert.equal(due.action, "continue");
  const waitingClosed = decide({ doc, live: { status: "closed" } }, plan.at - 1);
  assert.equal(waitingClosed.state, "waiting_retry", "closed 同样先按计划等待");
  const localChild = decide({ doc: { ...doc, waitingLocal: true }, live: { status: "idle", localWaitingOn: 1 } }, plan.at + 10);
  assert.equal(localChild.state, "waiting", "等待中的子会话优先于重试");
  const terminalDoc: GoalDoc = { ...doc, obstruction: { reason: "unrecoverable", since: now }, lastTurn: undefined };
  assert.equal(decide({ doc: terminalDoc, live: { status: "idle" } }, plan.at).state, "stopped", "终态优先于旧计划");
  const quotaPlan: GoalDoc["retryPlan"] = { ...plan, reason: "quota_wait", mode: "quota_reset" };
  const qw = decide({ doc: { ...doc, retryPlan: quotaPlan, obstruction: { reason: "quota_wait", since: now } }, live: { status: "idle" } }, now + MIN);
  assert.equal(qw.state, "waiting_retry");
  assert.ok(qw.text.startsWith("额度已用完 · ") && qw.text.endsWith(" 自动继续"));
  assert.equal(GOAL_DECISION_LABEL.waiting_retry, "等待重试");
  for (const key of ["unrecoverable", "too_frequent", "retry_exhausted"] as const) {
    assert.ok(GOAL_STOP_REASON_LABEL[key].length > 0);
    assert.ok(GOAL_STOP_REASON_HINT[key].includes("继续") || GOAL_STOP_REASON_HINT[key].includes("恢复") || GOAL_STOP_REASON_HINT[key].includes("发消息"));
  }
  assert.equal(GOAL_STOP_REASON_LABEL.max_continuations, "续跑次数已用尽", "仅兼容 dev 迁移出的旧文档终态");
  assert.ok(!(["transient", "quota_reset", "quota_unknown"] as string[]).some(mode => mode.includes("max")), "新计划模式没有总次数上限");
});

test("R57-08 近5次续跑与频繁停下：任意5分钟内已发5次停；达到5次之前可续跑；窗口滑出恢复；用户清零立即继续", () => {
  const now = Date.parse("2026-01-15T00:00:00Z");
  const fresh = newGoalDoc("a", "目标", now);
  let recent: number[] | undefined;
  for (let i = 0; i < 5; i++) { recent = appendRecentContinuation(recent, now + i * 1000); }
  assert.equal(recent!.length, 5);
  assert.equal(recentContinuationCount({ recentContinuations: recent }, now + 4000), 5);
  assert.equal(isTooFrequent({ recentContinuations: recent }, now + 4000), true);
  recent = appendRecentContinuation(recent, now + 6000);
  assert.equal(recent!.length, 5);
  assert.deepEqual(recent, [now + 1000, now + 2000, now + 3000, now + 4000, now + 6000], "只保留近5次");
  const completedDoc: GoalDoc = { ...fresh, lastTurn: { turnId: "t1", outcome: "completed", at: now }, recentContinuations: recent };
  const limited = decide({ doc: completedDoc, live: { status: "idle" } }, now + 6000);
  assert.equal(limited.state, "stopped");
  assert.equal(limited.reason, "too_frequent");
  assert.ok(limited.text.includes("续跑过于频繁"));
  // 窗口滑过：最早的 t+1000 出窗后剩4条 → 立即续跑。
  const afterWindow = decide({ doc: completedDoc, live: { status: "idle" } }, now + 6 * MIN + 1001);
  assert.equal(afterWindow.state, "resuming");
  assert.equal(afterWindow.action, "continue");
  // 用户点继续（清频率/停止原因）立即执行，不等计划。
  const reset: GoalDoc = { ...completedDoc, recentContinuations: undefined, resumeRequestedAt: now + 7 * MIN };
  const resumed = decide({ doc: reset, live: { status: "idle" } }, now + 7 * MIN);
  assert.equal(resumed.state, "resuming");
  assert.equal(resumed.action, "continue");
});

test("R57-09 固定种子随机时序：同一计划最多发送一次；每次发送必对应唯一持久计划；到期重判从未到点不发", () => {
  let seed = 0x151c0de;
  const rnd = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 0x1_0000_0000; };
  const start = Date.parse("2026-01-15T00:00:00Z");
  let now = start;
  let doc: GoalDoc = newGoalDoc("a", "随机节奏目标", start);
  const sentPlanIds = new Set<string>();
  let sent = 0; let normalSends = 0; let plans = 0;
  for (let step = 0; step < 800; step++) {
    if (!doc.retryPlan && rnd() < 0.55) {
      const pool = [
        { kind: "transient" as const, reason: "turn_failed" as const },
        { kind: "transient" as const, reason: "network_timeout" as const },
        { kind: "transient" as const, reason: "process_exit" as const },
        { kind: "transient" as const, reason: "send_failed" as const },
        { kind: "transient" as const, reason: "relay_missed" as const },
      ];
      const classification = pool[Math.floor(rnd() * pool.length)]!;
      plans += 1;
      const built = buildFailurePlan({ now, classification, previous: doc.failureStreak, planId: `plan-${plans}`, random: () => rnd(), config: DEFAULT_GOAL_CADENCE });
      if (built.stoppedObstruction) {
        doc = { ...doc, obstruction: built.stoppedObstruction, retryPlan: undefined, failureStreak: undefined, lastTurn: { turnId: `f${step}`, outcome: "failed", at: now } };
      } else {
        doc = { ...doc, lastTurn: { turnId: `f${step}`, outcome: "failed", at: now }, obstruction: { reason: classification.reason, since: now }, retryPlan: built.plan, failureStreak: built.streak };
      }
      continue;
    }
    if (rnd() < 0.12) {
      // 用户点继续/真实用户消息：清零频率、失败串，回正常 completed 基线。
      doc = { ...doc, obstruction: undefined, retryPlan: undefined, failureStreak: undefined, recentContinuations: undefined, resumeRequestedAt: now };
      const resumed = decide({ doc, live: { status: "idle" } }, now, 30_000, DEFAULT_GOAL_CADENCE);
      assert.equal(resumed.state, "resuming");
      doc = { ...doc, resumeRequestedAt: undefined, recentContinuations: appendRecentContinuation(doc.recentContinuations, now), lastTurn: { turnId: `u${step}`, outcome: "completed", at: now } };
      sent += 1; normalSends += 1;
      now += 1000 + Math.floor(rnd() * 5000);
      continue;
    }
    const jump = rnd() < 0.25 ? Math.floor(rnd() * 5 * DAY) : Math.floor(rnd() * 35 * MIN);
    const planBefore = doc.retryPlan;
    now += jump;
    const d = decide({ doc, live: { status: "idle" } }, now, 30_000, DEFAULT_GOAL_CADENCE);
    if (planBefore) {
      if (now < planBefore.at) assert.equal(d.action, "none", "同一计划未到点绝不发送");
      if (d.state === "resuming" && d.action === "continue") {
        assert.equal(doc.retryPlan?.id, planBefore.id);
        assert.equal(sentPlanIds.has(planBefore.id), false, `计划 ${planBefore.id} 被发送第二次`);
        sentPlanIds.add(planBefore.id); sent += 1;
        // 模拟引擎授权：同一事务消费计划/阻碍，记录发送时间；失败串保留到回合结束。
        doc = { ...doc, retryPlan: undefined, obstruction: undefined, recentContinuations: appendRecentContinuation(doc.recentContinuations, now), continuationIntent: { key: `plan:${planBefore.id}:t`, turnId: "t", at: now, sentAt: now }, lastTurn: { turnId: `a${step}`, outcome: "failed", at: now } };
      } else if (d.state === "stopped") {
        assert.equal(d.reason, "too_frequent");
        doc = { ...doc, retryPlan: undefined, obstruction: { reason: "too_frequent", since: now }, failureStreak: undefined };
      }
    }
    // 模拟自动回合实际开始：新回合开始即作废旧计划；成功则清失败串。
    if (doc.continuationIntent) {
      doc = { ...doc, continuationIntent: undefined };
      if (rnd() < 0.6) doc = { ...doc, failureStreak: undefined, lastTurn: { turnId: `ok${step}`, outcome: "completed", at: now } };
    }
  }
  assert.ok(plans > 20, `随机序列产生足够多计划 ${plans}`);
  assert.equal(sentPlanIds.size, sent - normalSends, "每次计划发送都有唯一计划 ID，未重复");
  assert.ok(sentPlanIds.size > 10, `实际到期重试多次 ${sentPlanIds.size}`);
  assert.ok(sentPlanIds.size <= plans);
});

test("R57-终审D 结构化错误码先于文案：DSH 0.3.0-rc.4 / agy 1.6.2 / Claude 2.1.356 真实样本表驱动", () => {
  // 来源：已安装 dsh-llm-deepseek-account/lib/index.js:131,145-158；dsh-llm-deepseek-api-key/lib/index.js:87；
  // dsh-llm/lib/types/error.js:14-57；agy.exe 1.6.2 "authentication expired" 实串；Claude SDK usage-credit/5h 原文。
  const dshAccount = "Internal error: turn failed: Sign in to DeepSeek to use the account provider. The request destination must allow account authentication.";
  const dshSignedOut = "Internal error: turn failed: The DeepSeek account signed out before this request finished. Sign in to DeepSeek to use the account provider.";
  const dshNoKey = "Internal error: turn failed: llm-deepseek: no API key for provider route \"deepseek-official\"; store DEEPSEEK_API_KEY through the credentials service";
  for (const msg of [dshAccount, dshSignedOut, dshNoKey, "agent executor error: authentication expired; please sign in again", "authentication expired; please sign in again"]) {
    assert.equal(classifyGoalFailure(msg, "-32603", "idle").kind, "unrecoverable", msg);
    assert.equal(classifyGoalFailure(msg, undefined, "idle").kind, "unrecoverable", msg);
  }
  // 结构化认证码即使没有文案也优先；通用限流/过载/5xx 是临时，不是限额或登录失效。
  assert.equal(classifyGoalFailure("opaque", "ACCOUNT_TOKEN_INVALID").kind, "unrecoverable");
  for (const [msg, code] of [["Rate limit exceeded", "RATE_LIMIT"], ["Too Many Requests", "429"], ["Service overloaded", "503"], ["upstream unavailable", "502"]] as const) {
    assert.equal(classifyGoalFailure(msg, code).kind, "transient", `${code} ${msg}`);
  }
  assert.equal(classifyGoalFailure("Insufficient Balance", "ACCOUNT_QUOTA").kind, "quota");
  assert.equal(classifyGoalFailure("Insufficient Balance", undefined).kind, "quota");
  assert.equal(classifyGoalFailure("Sign in to increase your quota", undefined).kind, "quota", "限额提示里的 sign in 不得误判登录失效");
  assert.equal(classifyGoalFailure("You've hit your weekly limit · resets Monday 9am (America/Los_Angeles)", "rate_limit").kind, "quota");
});

test("R57-终审D 带星期重置：全称/缩写/at、当天未到/刚过宽限/过久、跨时区与夏令时、未知时区", () => {
  const p = (word: string, at: string) => {
    const epoch = parseQuotaResetAt(`You've hit your weekly limit · resets ${word} (America/Los_Angeles)`, Date.parse(at));
    return epoch === null ? null : new Date(epoch).toISOString();
  };
  assert.equal(p("Monday 9am", "2026-01-15T22:00:00Z"), "2026-01-19T17:00:00.000Z", "周四 PST → 下周一9am PST");
  assert.equal(p("Mon 9:05am", "2026-01-19T16:50:00Z"), "2026-01-19T17:05:00.000Z", "周一当地 8:50 未到 → 当天缩写带分钟");
  assert.equal(p("on Monday at 9am", "2026-01-19T17:05:00Z"), "2026-01-19T17:00:00.000Z", "当天刚过 5 分钟在宽限内");
  assert.equal(p("Monday at 9am", "2026-01-19T17:15:00Z"), "2026-01-26T17:00:00.000Z", "当天已过 15 分钟 → 下周同一墙钟");
  assert.equal(p("Monday, 9am", "2026-03-05T12:00:00Z"), "2026-03-09T16:00:00.000Z", "春季切换后的周一 9am 为 PDT(UTC-7)");
  assert.equal(p("Mon 9am", "2026-10-29T12:00:00Z"), "2026-11-02T17:00:00.000Z", "秋季切换后的周一 9am 为 PST(UTC-8)");
  assert.equal(parseQuotaResetAt("resets Monday 9am (Mars/Olympus)", Date.parse("2026-01-15T22:00:00Z")), null, "未知时区绝不猜");
});

test("R57-终审F 时钟回拨：未来已记录续跑仍占频率窗口名额，不得解锁连发；追上并滑出窗口后才释放", () => {
  const now = Date.parse("2026-01-15T00:00:00Z");
  let recent: number[] = [];
  for (let i = 0; i < 5; i++) recent = appendRecentContinuation(recent, now + i * 1000);
  const rolled = now + 3500;
  assert.equal(recentContinuationCount({ recentContinuations: recent }, rolled), 5);
  assert.equal(isTooFrequent({ recentContinuations: recent }, rolled), true);
  const doc: GoalDoc = { ...newGoalDoc("a", "g", now), lastTurn: { turnId: "t5", outcome: "completed", at: rolled }, recentContinuations: recent };
  assert.equal(decide({ doc, live: { status: "idle" } }, rolled).reason, "too_frequent");
  // 大幅前跳让最早记录滑出窗口；仍剩的条目按各自真实窗口计数。
  assert.equal(recentContinuationCount({ recentContinuations: recent }, now + GOAL_FREQUENCY_WINDOW_MS + 1000), 3);
  assert.equal(isTooFrequent({ recentContinuations: recent }, now + GOAL_FREQUENCY_WINDOW_MS + 1000), false);
});

test("R57-终审A 统一清理函数：同一次清空旧执行事实；各入口保留项仅由显式参数决定", () => {
  const now = Date.parse("2026-01-15T00:00:00Z");
  const full: GoalDoc = {
    ...newGoalDoc("a", "g", now),
    paused: true, obstruction: { reason: "network_timeout", since: now }, remoteWait: { hosts: [{ serverId: "srv", label: "cage", connectedAt: null }] }, waitingLocal: true,
    continuationCount: 7, noProgressCount: 2, lastContinuedTurnId: "old", continuedTurnIds: ["old"], resumeRequestedAt: now,
    retryPlan: { id: "p", at: now + 60000, reason: "network_timeout", failures: 1, firstFailureAt: now, mode: "transient" },
    failureStreak: { count: 1, firstFailureAt: now, kind: "transient" }, recentContinuations: [now - 5, now - 4],
    continuationIntent: { key: "old", turnId: "old", at: now, messageId: "m" }, awaitingAutoTurn: true, autoTurn: { turnId: "old" },
  };
  const plain = clearExecutionFacts(full);
  for (const key of ["retryPlan", "failureStreak", "recentContinuations", "continuationIntent", "awaitingAutoTurn", "autoTurn", "resumeRequestedAt"] as const) {
    assert.equal(plain[key], undefined, `默认必清 ${key}`);
  }
  assert.equal(plain.continuationCount, 7, "编辑/停止默认保留历史计数");
  assert.equal(plain.obstruction?.reason, "network_timeout", "默认不改写阻碍，由调用入口显式决定");
  assert.equal(plain.paused, true);
  assert.equal(plain.remoteWait?.hosts.length, 1);
  const replaced = clearExecutionFacts(full, { resetProgress: true, clearSuspension: true, clearWaiting: true });
  assert.equal(replaced.continuationCount, 0);
  assert.equal(replaced.noProgressCount, 0);
  assert.equal(replaced.lastContinuedTurnId, null);
  assert.equal(replaced.continuedTurnIds, undefined);
  assert.equal(replaced.paused, undefined);
  assert.equal(replaced.obstruction, undefined);
  assert.equal(replaced.remoteWait, undefined);
  assert.equal(replaced.waitingLocal, undefined);
  const paused = clearExecutionFacts(full, { preserveRecentContinuations: true, clearWaiting: true });
  assert.deepEqual(paused.recentContinuations, full.recentContinuations, "仅暂停搁置显式保留频率记录");
  assert.equal(paused.retryPlan, undefined);
  assert.equal(paused.failureStreak, undefined);
});

test("R57第三轮 R1 分诊表：限流含 token/maximum 不判死、API_KEY_INVALID 与 Incorrect key 判永久、503/auth_service_unavailable 临时、冲突样例按表优先级", () => {
  const cases: Array<[string, string, "transient" | "quota" | "unrecoverable"]> = [
    ["", "Rate limit exceeded: too many tokens per minute. Please retry after 20 seconds.", "transient"],
    ["", "Rate limit reached: request exceeds the maximum tokens per minute. Retry in 20 seconds.", "transient"],
    ["auth_service_unavailable", "503 Service Unavailable, please retry shortly.", "transient"],
    ["session_resolution_failed", "503 session_resolution_failed", "transient"],
    ["dsh_supplier_unavailable", "dsh_supplier_unavailable: upstream 503", "transient"],
    ["API_KEY_INVALID", "API key not valid. Please pass a valid API key.", "unrecoverable"],
    ["", "Incorrect API key provided: sk-proj-***…", "unrecoverable"],
    ["rate_limit_error", "You have reached your monthly spending limit for this workspace.", "quota"],
    ["RATE_LIMIT", "Rate limit exceeded", "transient"],
    ["insufficient_quota", "You exceeded your current quota", "quota"],
    ["authentication_error", "Invalid API key · Please run /login", "unrecoverable"],
    ["", "agent executor error: authentication expired; please sign in again", "unrecoverable"],
    ["", "context length exceeded: maximum context length is 200000", "unrecoverable"],
    ["", "Your workspace has been frozen by the provider billing department.", "transient"],
  ];
  for (const [code, message, kind] of cases) assert.equal(classifyGoalFailure(message, code, "idle").kind, kind, `${code}/${message}`);
  // 冲突：明确永久认证码压过软 quota_wait 守卫；明确限额文案压过通用 rate_limit_error；但限流码压过含 token/maximum 的宽泛文案。
  assert.equal(classifyGoalFailure("Invalid API key", "invalid_api_key", "quota_wait").kind, "unrecoverable");
  assert.equal(classifyGoalFailure("Insufficient Balance", "RATE_LIMIT").kind, "quota");
  assert.equal(classifyGoalFailure("Rate limit reached: exceeds maximum tokens per minute", "RATE_LIMIT").kind, "transient");
});

test("R57第三轮 A 待发退避与超期：2/5/10/30/30 秒；满10分钟 delivery_unknown 不再自动发送", () => {
  const now = Date.parse("2026-01-15T00:00:00Z");
  const base={key:"k",turnId:"t",at:now-240_000,messageId:"session-workbench:goal-continue:a:r1:n",text:"完整正文",action:"goal-continue" as const};
  for (const [attempts, delay] of [[0,0],[1,2000],[2,5000],[3,10000],[4,30000],[5,30000],[6,30000]] as const) {
    const lastAttemptAt=now-delay;
    const intent={...base,attempts,lastAttemptAt};
    assert.equal(goalDeliveryNextAt(intent),lastAttemptAt+(delay===0?0:delay),`attempts ${attempts}`);
  }
  const pending={...base,at:now,attempts:1,lastAttemptAt:now};
  const early=decide({doc:{...newGoalDoc("a","g",now),continuationIntent:pending},live:{status:"error"}},now+1000);
  assert.equal(early.state,"verifying"); assert.equal(early.action,"none"); assert.equal(early.recheckAt,now+2000);
  const due=decide({doc:{...newGoalDoc("a","g",now),continuationIntent:pending},live:{status:"error"}},now+2000);
  assert.equal(due.state,"verifying"); assert.equal(due.action,"continue");
  const unknown=decide({doc:{...newGoalDoc("a","g",now),continuationIntent:{...pending,at:now-10*60_000}},live:{status:"closed"}},now);
  assert.equal(unknown.state,"blocked"); assert.equal(unknown.reason,"delivery_unknown"); assert.equal(unknown.text,"未确认是否已发送"); assert.equal(unknown.action,"none");
});

test("R57第三轮 E 两端共享边界：孤儿retryPlan超过一小时宽限转unknown点继续；旧running@max由统一解析不落停不停", () => {
  const now=Date.parse("2026-01-15T00:00:00Z");
  const base=newGoalDoc("a","g",now-2*60*60_000);
  const plan={id:"transient:network_timeout:1:n",at:now-2*60*60_000,reason:"network_timeout" as const,failures:1,firstFailureAt:now-2*60*60_000,mode:"transient" as const};
  const doc={...base,obstruction:{reason:"network_timeout" as const,since:now-2*60*60_000},retryPlan:plan};
  assert.equal(GOAL_RETRY_PLAN_STALE_GRACE_MS,60*60_000);
  const boundary=decide({doc, live:{status:"idle"}},plan.at+GOAL_RETRY_PLAN_STALE_GRACE_MS);
  assert.equal(boundary.state,"resuming","宽限含边界仍由到期计划接管续跑");
  assert.equal(boundary.action,"continue");
  const stale=decide({doc, live:{status:"idle"}},plan.at+GOAL_RETRY_PLAN_STALE_GRACE_MS+1);
  assert.equal(stale.state,"unknown");
  assert.equal(stale.cause,"turn_unknown");
  assert.equal(stale.action,"none");
  assert.ok(stale.text!.includes("点继续"));
});
