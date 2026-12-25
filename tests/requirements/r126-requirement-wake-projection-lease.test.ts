import assert from "node:assert/strict";
import { test } from "vitest";
import * as requirementWake from "../../shared/requirement-wake.ts";
import { computeRequirementNudges } from "../../shared/requirements.ts";

/**
 * R126：SW 可推进需求投影 + CHO 租约让位（纯函数契约）。
 * 通过命名空间读取新增导出：在未改生产代码的旧基线上文件仍可加载，新增断言逐条红。
 */
const rw = requirementWake as any;

const BASE = Date.parse("2026-01-24T00:00:00.000Z");
const MAIN = "main-root";
const PROJECTION_KEY = "session-workbench-requirement-wake";
const LEASE_KEY = "cross-host-orchestrator-requirement-wake-lease";
const LEASE_SCHEMA = "cross-host-orchestrator-requirement-wake-lease/v1";
const PROJECTION_SCHEMA = "session-workbench-requirement-wake/v1";
const CAP = "suppress_empty_requirements";

function item(id: string, over: Record<string, unknown> = {}) {
  return {
    id,
    title: `需求 ${id}`,
    status: "pending",
    effectiveBlockedBy: [],
    revision: 1,
    ...over,
  };
}

function facts(over: Record<string, any> = {}): any {
  return {
    goal: { visible: true, paused: false, stopped: false, lastTurnOutcome: "completed" },
    main: { settled: true },
    turn: { endedNormally: true, handledRequirementIds: [], turnId: "t1" },
    user: { justMessaged: false },
    requirements: [],
    activeChoiceCardIds: [],
    children: [],
    observation: { directoryOk: true, localComplete: true, remotes: [] },
    previous: { remindedFingerprint: null },
    ...over,
  };
}

function validLease(over: Record<string, unknown> = {}): Record<string, unknown> {
  const heartbeatAt = typeof over.heartbeatAt === "number" ? over.heartbeatAt : BASE;
  const ttlMs = typeof over.ttlMs === "number" ? over.ttlMs : 60_000;
  return {
    schema: LEASE_SCHEMA,
    producer: "cross-host-orchestrator",
    instanceId: "cho-instance-1",
    agentId: MAIN,
    capabilities: [CAP],
    heartbeatAt,
    ttlMs,
    leaseUntil: heartbeatAt + ttlMs,
    seq: 1,
    ...over,
  };
}

function leaseRead(raw: unknown, agentId = MAIN, now = BASE + 1_000): any {
  return rw.readRequirementWakeLease({ [LEASE_KEY]: raw }, agentId, now);
}

// ---------------------------------------------------------------------------
// 原始需求事实：hasDispatchableWork 与是否提醒解耦
// ---------------------------------------------------------------------------

test("R126 原始事实：hasDispatchableWork 严格等于 coverageComplete && emptyIds.length>0，不从是否提醒反推", () => {
  const empty = facts({ requirements: [item("R84", { title: "空着的 R84" })] });
  const remind = rw.judgeRequirementWake(empty);
  assert.equal(remind.action, "remind");
  assert.equal(remind.reason, "empty_requirements");
  assert.equal(remind.emptyWakeEligible, true);
  assert.equal(remind.hasDispatchableWork, true);

  // 已送达后同回合去重：不会再发提醒，但原始空着事实仍必须为 true。
  const dedup = rw.judgeRequirementWake(facts({
    requirements: [item("R84")],
    previous: { remindedFingerprint: remind.fingerprint, remindedCount: 1, remindedTurnId: "t1" },
  }));
  assert.equal(dedup.action, "silent");
  assert.equal(dedup.reason, "dedup_same_facts");
  assert.equal(dedup.emptyWakeEligible, false);
  assert.equal(dedup.hasDispatchableWork, true);
  assert.deepEqual(dedup.emptyIds, ["R84"]);

  // 用户刚发消息让位：不提醒但事实仍空着。
  for (const override of [
    { user: { justMessaged: true } },
    { goal: { visible: true, paused: true, stopped: false, lastTurnOutcome: "completed" } },
    { goal: { visible: true, paused: false, stopped: true, lastTurnOutcome: "completed" } },
    { main: { settled: false } },
    { turn: { endedNormally: false, handledRequirementIds: [], turnId: "t1" } },
  ]) {
    const decision = rw.judgeRequirementWake({ ...empty, ...override });
    assert.equal(decision.emptyWakeEligible, false, `inactive/yield case ${JSON.stringify(override)}`);
    assert.equal(decision.hasDispatchableWork, true, `raw work survives ${JSON.stringify(override)}`);
    assert.equal(decision.action !== "remind", true);
  }

  // 同回合同事实已提醒且 count 未满：可再次提醒（新回合），emptyWakeEligible=true。
  const nextTurn = rw.judgeRequirementWake(facts({
    requirements: [item("R84")],
    previous: { remindedFingerprint: remind.fingerprint, remindedCount: 1, remindedTurnId: "t1" },
    turn: { endedNormally: true, handledRequirementIds: [], turnId: "t2" },
  }));
  assert.equal(nextTurn.action, "remind");
  assert.equal(nextTurn.emptyWakeEligible, true);
  assert.equal(nextTurn.hasDispatchableWork, true);

  // 观测不完整：原始事实未知发 null，不能冒充 false；也不可提醒。
  const incomplete = facts({
    requirements: [item("R84")],
    observation: { directoryOk: true, localComplete: true, remotes: [{ serverId: "srv_home", status: "offline" }] },
  });
  const unknown = rw.judgeRequirementWake(incomplete);
  assert.equal(unknown.action, "silent");
  assert.equal(unknown.reason, "observation_incomplete");
  assert.equal(unknown.hasDispatchableWork, null);
  assert.equal(unknown.emptyWakeEligible, false);
  assert.deepEqual(unknown.emptyIds, []);

  // 覆盖完整且确无空着：false（不是 null），不提醒。
  const noWork = rw.judgeRequirementWake(facts({ requirements: [] }));
  assert.equal(noWork.action, "silent");
  assert.equal(noWork.reason, "no_empty");
  assert.equal(noWork.hasDispatchableWork, false);
  assert.equal(noWork.emptyWakeEligible, false);

  // 仅待确认失联（无空着）：hasDispatchableWork=false，仍按原 R112 waiting 提醒。
  const onlyWaiting = rw.judgeRequirementWake(facts({
    requirements: [item("R85", { status: "waiting" })],
    activeChoiceCardIds: [],
  }));
  assert.equal(onlyWaiting.action, "remind");
  assert.equal(onlyWaiting.reason, "waiting_without_card");
  assert.equal(onlyWaiting.hasDispatchableWork, false);
  assert.equal(onlyWaiting.emptyWakeEligible, false);
});

// ---------------------------------------------------------------------------
// 有效租约只让位空着项
// ---------------------------------------------------------------------------

test("R126 有效租约仅让位空着提醒：新增静默原因、不写 pending 不增计数不冒充送达、保留原始事实", () => {
  const previous = { remindedFingerprint: "oldfp00000000000", remindedCount: 2, remindedTurnId: "t0" };
  const base = facts({ requirements: [item("R84")] });
  const withoutLease = rw.judgeRequirementWake({ ...base, previous });
  assert.equal(withoutLease.action, "remind");
  assert.equal(withoutLease.nextRememberedFingerprint, withoutLease.fingerprint);
  assert.equal(withoutLease.nextRemindedCount, 1, "新事实组从第 1 次计数（旧指纹不是当前事实组）");

  const yielded = rw.judgeRequirementWake({ ...base, previous, suppressEmptyRequirements: true });
  assert.equal(yielded.action, "silent");
  assert.equal(yielded.reason, "empty_requirements_yielded_to_cho");
  assert.equal(yielded.text, undefined, "让位不得产生任何提醒正文");
  assert.equal(yielded.fingerprint, withoutLease.fingerprint);
  assert.equal(yielded.emptyWakeEligible, true, "忽略 CHO 抑制本来会发空着提醒");
  assert.equal(yielded.hasDispatchableWork, true, "让位后原始空着事实仍可供 CHO 调度");
  assert.equal(yielded.emptyRequirementsSuppressed, true);
  assert.equal(yielded.nextRememberedFingerprint, previous.remindedFingerprint, "不写新指纹");
  assert.equal(yielded.nextRemindedCount, previous.remindedCount, "保留旧指纹已有计数 2，不增加也不清零");
  assert.deepEqual(yielded.emptyIds, ["R84"]);
  assert.equal(yielded.verdicts.find((v: any) => v.id === "R84")?.state, "empty");

  // 新事实同样让位：不会新建 pending。
  const fresh = rw.judgeRequirementWake({ ...base, suppressEmptyRequirements: true });
  assert.equal(fresh.action, "silent");
  assert.equal(fresh.reason, "empty_requirements_yielded_to_cho");
  assert.equal(fresh.nextRememberedFingerprint, null);
  assert.equal(fresh.nextRemindedCount, 0);
  assert.equal(fresh.emptyWakeEligible, true);
});

test("R126 空着 + waiting_without_card 同时存在：只让位空着段，waiting 段按原指纹/去重/重试照常发送", () => {
  const requirements = [
    item("R84", { title: "空着的 R84" }),
    item("R85", { title: "待确认失联的 R85", status: "waiting" }),
  ];
  const base = facts({ requirements, activeChoiceCardIds: [] });
  const normal = rw.judgeRequirementWake(base);
  assert.equal(normal.action, "remind");
  assert.equal(normal.reason, "empty_requirements");
  assert.equal(normal.hasDispatchableWork, true);
  assert.equal(normal.emptyWakeEligible, true);
  assert.ok(normal.fingerprint);
  assert.ok(normal.text?.includes("【需求守卫 · 空着的需求请立即开工】"));
  assert.ok(normal.text?.includes("【需求守卫 · 待确认失联（waiting_without_card）请立即处理】"));

  const split = rw.judgeRequirementWake({ ...base, suppressEmptyRequirements: true });
  assert.equal(split.action, "remind");
  assert.equal(split.reason, "waiting_without_card");
  assert.equal(split.fingerprint, normal.fingerprint, "继续使用原 v4 合并事实指纹");
  assert.equal(split.nextRememberedFingerprint, normal.fingerprint);
  assert.equal(split.nextRemindedCount, normal.nextRemindedCount);
  assert.equal(split.emptyWakeEligible, true, "忽略抑制时空着段本来会随同发送");
  assert.equal(split.hasDispatchableWork, true);
  assert.equal(split.emptyRequirementsSuppressed, true);
  assert.ok(split.text?.includes("【需求守卫 · 待确认失联（waiting_without_card）请立即处理】"));
  assert.ok(split.text?.includes("- R85"));
  assert.ok(!split.text?.includes("【需求守卫 · 空着的需求请立即开工】"), "让位时空着段不得出现在正文");
  assert.ok(!split.text?.includes("- R84"), "让位时空着需求不得出现");
  assert.ok(!split.text?.includes("请立即开工：用 create_agent"), "空着段开工指引也不得出现");
  assert.deepEqual(split.emptyIds, ["R84"]);
  assert.deepEqual(split.waitingWithoutCardIds, ["R85"]);

  // 去重：同一回合重复评估仍按原指纹静默，不因拆分而重发 waiting。
  const sameTurn = rw.judgeRequirementWake({
    ...base,
    suppressEmptyRequirements: true,
    previous: { remindedFingerprint: normal.fingerprint, remindedCount: 1, remindedTurnId: "t1" },
  });
  assert.equal(sameTurn.action, "silent");
  assert.equal(sameTurn.reason, "dedup_same_facts");
  assert.equal(sameTurn.emptyWakeEligible, false);
  assert.equal(sameTurn.hasDispatchableWork, true);
  assert.equal(sameTurn.nextRemindedCount, 1);

  // 新回合：按原指纹累计第 2 次只发 waiting 段。
  const nextTurn = rw.judgeRequirementWake({
    ...base,
    suppressEmptyRequirements: true,
    previous: { remindedFingerprint: normal.fingerprint, remindedCount: 1, remindedTurnId: "t1" },
    turn: { endedNormally: true, handledRequirementIds: [], turnId: "t2" },
  });
  assert.equal(nextTurn.action, "remind");
  assert.equal(nextTurn.reason, "waiting_without_card");
  assert.equal(nextTurn.nextRemindedCount, 2);
  assert.ok(nextTurn.text?.includes("- R85") && !nextTurn.text?.includes("- R84"));

  // 已落盘同指纹 pending：照常 already_pending（由投递层按新租约复查原文）。
  const pending = rw.judgeRequirementWake({
    ...base,
    suppressEmptyRequirements: true,
    previous: { remindedFingerprint: null, pendingFingerprint: normal.fingerprint },
  });
  assert.equal(pending.action, "silent");
  assert.equal(pending.reason, "already_pending");

  // 已放弃同指纹：不因租约另起炉灶。
  const abandoned = rw.judgeRequirementWake({
    ...base,
    suppressEmptyRequirements: true,
    previous: { remindedFingerprint: null, abandonedFingerprint: normal.fingerprint },
  });
  assert.equal(abandoned.action, "silent");
  assert.equal(abandoned.reason, "abandoned_same_facts");

  // 只有 waiting（无空着）时租约绝不影响。
  const waitingOnly = rw.judgeRequirementWake(facts({
    requirements: [item("R85", { status: "waiting" })],
    activeChoiceCardIds: [],
    suppressEmptyRequirements: true,
  }));
  assert.equal(waitingOnly.action, "remind");
  assert.equal(waitingOnly.reason, "waiting_without_card");
  assert.equal(waitingOnly.emptyWakeEligible, false);
  assert.equal(waitingOnly.emptyRequirementsSuppressed, undefined);
  assert.ok(waitingOnly.text?.includes("- R85"));
});

// ---------------------------------------------------------------------------
// 租约严格校验：任何缺失/损坏/过期/异常未来/超限都按无接管
// ---------------------------------------------------------------------------

test("R126 租约严格校验：缺失/损坏/能力不符/agentId 不符/过期/异常未来/ttl 超限一律无接管；合法租约才接管", () => {
  assert.equal(typeof rw.readRequirementWakeLease, "function");
  assert.equal(rw.REQUIREMENT_WAKE_PROJECTION_METADATA_KEY, PROJECTION_KEY);
  assert.equal(rw.REQUIREMENT_WAKE_LEASE_METADATA_KEY, LEASE_KEY);
  assert.equal(rw.REQUIREMENT_WAKE_PROJECTION_SCHEMA, PROJECTION_SCHEMA);
  assert.equal(typeof rw.REQUIREMENT_WAKE_LEASE_MAX_TTL_MS, "number");
  const maxTtl = rw.REQUIREMENT_WAKE_LEASE_MAX_TTL_MS as number;
  assert.ok(maxTtl > 0 && Number.isFinite(maxTtl));
  assert.equal(typeof rw.REQUIREMENT_WAKE_LEASE_EXPIRY_MARGIN_MS, "number");
  assert.ok(rw.REQUIREMENT_WAKE_LEASE_EXPIRY_MARGIN_MS > 0 && rw.REQUIREMENT_WAKE_LEASE_EXPIRY_MARGIN_MS <= 10_000);
  const maxFuture = rw.REQUIREMENT_WAKE_LEASE_MAX_FUTURE_SKEW_MS as number;
  assert.ok(maxFuture >= 0 && maxFuture <= 60_000);

  const validRaw = validLease();
  const valid = leaseRead(validRaw, MAIN, BASE + 1_000);
  assert.equal(valid.active, true);
  assert.equal(valid.lease.agentId, MAIN);
  assert.equal(valid.lease.capabilities.includes(CAP), true);
  assert.equal(valid.lease.leaseUntil, BASE + 60_000);

  // 额外能力不误伤；边界时刻 now = leaseUntil 已过期。
  assert.equal(leaseRead(validLease({ capabilities: ["other", CAP] }), MAIN, BASE + 1_000).active, true);
  assert.equal(leaseRead(validRaw, MAIN, BASE + 60_000 - 1).active, true);
  assert.equal(leaseRead(validRaw, MAIN, BASE + 60_000).active, false);
  assert.equal(leaseRead(validRaw, MAIN, BASE + 60_001).active, false);
  // 小幅时钟偏差不算异常未来。
  assert.equal(leaseRead(validLease({ heartbeatAt: BASE + Math.max(0, maxFuture - 1) }), MAIN, BASE).active, true);

  const invalid: Array<[string, unknown]> = [
    ["缺失 undefined", undefined],
    ["缺失 null", null],
    ["损坏字符串", "corrupted"],
    ["损坏数组", []],
    ["损坏数字", 42],
    ["空对象", {}],
    ["schema 错误", validLease({ schema: "wrong/v1" })],
    ["schema 缺失", (() => { const v = validLease(); delete v.schema; return v; })()],
    ["producer 空串", validLease({ producer: "" })],
    ["producer 空白", validLease({ producer: "   " })],
    ["producer 非字符串", validLease({ producer: 7 })],
    ["instanceId 缺失", (() => { const v = validLease(); delete v.instanceId; return v; })()],
    ["instanceId 空白", validLease({ instanceId: "  " })],
    ["agentId 不符", validLease({ agentId: "other-main" })],
    ["agentId 空白", validLease({ agentId: " " })],
    ["capabilities 缺失", (() => { const v = validLease(); delete v.capabilities; return v; })()],
    ["capabilities 非数组", validLease({ capabilities: CAP })],
    ["capabilities 缺接管能力", validLease({ capabilities: ["other"] })],
    ["capabilities 含非字符串", validLease({ capabilities: [CAP, 3] })],
    ["heartbeatAt 缺失", (() => { const v = validLease(); delete v.heartbeatAt; return v; })()],
    ["heartbeatAt NaN", validLease({ heartbeatAt: Number.NaN })],
    ["heartbeatAt Infinity", validLease({ heartbeatAt: Number.POSITIVE_INFINITY })],
    ["heartbeatAt 字符串", validLease({ heartbeatAt: String(BASE) })],
    ["heartbeatAt 负值", validLease({ heartbeatAt: -1 })],
    ["ttlMs 缺失", (() => { const v = validLease(); delete v.ttlMs; return v; })()],
    ["ttlMs 0", validLease({ ttlMs: 0 })],
    ["ttlMs 负数", validLease({ ttlMs: -1 })],
    ["ttlMs NaN", validLease({ ttlMs: Number.NaN })],
    ["ttlMs Infinity", validLease({ ttlMs: Number.POSITIVE_INFINITY })],
    ["ttlMs 非整数", validLease({ ttlMs: 60_000.5 })],
    ["ttlMs 非数字", validLease({ ttlMs: "60000" })],
    ["ttlMs 超过集中上限", validLease({ ttlMs: maxTtl + 1, leaseUntil: BASE + maxTtl + 1 })],
    ["leaseUntil 缺失", (() => { const v = validLease(); delete v.leaseUntil; return v; })()],
    ["leaseUntil NaN", validLease({ leaseUntil: Number.NaN })],
    ["leaseUntil Infinity", validLease({ leaseUntil: Number.POSITIVE_INFINITY })],
    ["leaseUntil 非数字", validLease({ leaseUntil: String(BASE + 60_000) })],
    ["leaseUntil 早于 heartbeatAt", validLease({ leaseUntil: BASE - 1 })],
    ["leaseUntil 等于 heartbeatAt", validLease({ leaseUntil: BASE })],
    ["leaseUntil 超出 heartbeatAt+ttlMs", validLease({ leaseUntil: BASE + 60_001 })],
    ["异常未来 heartbeatAt", validLease({ heartbeatAt: BASE + 1_000 + maxFuture + 1 })],
    ["异常未来 leaseUntil（超 ttl 上限式）", validLease({ heartbeatAt: BASE + 1, ttlMs: maxTtl, leaseUntil: BASE + 1 + maxTtl + maxFuture + 1 })],
    ["seq 缺失", (() => { const v = validLease(); delete v.seq; return v; })()],
    ["seq 负数", validLease({ seq: -1 })],
    ["seq 非整数", validLease({ seq: 1.5 })],
    ["seq NaN", validLease({ seq: Number.NaN })],
    ["seq 字符串", validLease({ seq: "1" })],
  ];
  for (const [name, raw] of invalid) {
    const result = leaseRead(raw, MAIN, BASE + 1_000);
    assert.equal(result.active, false, `${name} 必须视为无接管`);
    assert.equal(result.lease, undefined, `${name} 不得返回租约`);
  }
  // 期望的 agentId 非有限/为空、now 非有限同样不接管。
  assert.equal(rw.readRequirementWakeLease({ [LEASE_KEY]: validRaw }, "", BASE + 1_000).active, false);
  assert.equal(rw.readRequirementWakeLease({ [LEASE_KEY]: validRaw }, MAIN, Number.NaN).active, false);
  assert.equal(rw.readRequirementWakeLease(null, MAIN, BASE + 1_000).active, false);
});

// ---------------------------------------------------------------------------
// 投影构造/解析与提醒正文分段剥离（pending/附加段复查用）
// ---------------------------------------------------------------------------

test("R126 投影构造：字段完整、validUntil 由集中 TTL 决定、能力声明含让位能力、解析严格", () => {
  assert.equal(typeof rw.buildRequirementWakeProjection, "function");
  assert.equal(typeof rw.parseRequirementWakeProjection, "function");
  const ttl = rw.REQUIREMENT_WAKE_PROJECTION_TTL_MS as number;
  assert.ok(ttl > 0 && Number.isFinite(ttl));
  const projection = rw.buildRequirementWakeProjection({
    instanceId: "sw-instance-1",
    seq: 1,
    now: BASE,
    hasDispatchableWork: true,
    emptyIds: ["R84", "R85"],
    emptyWakeEligible: true,
    fingerprint: "0123456789abcdef",
  });
  assert.equal(projection.schema, PROJECTION_SCHEMA);
  assert.equal(projection.instanceId, "sw-instance-1");
  assert.equal(projection.seq, 1);
  assert.equal(projection.publishedAt, BASE);
  assert.equal(projection.validUntil, BASE + ttl);
  assert.ok(Array.isArray(projection.capabilities));
  assert.ok(projection.capabilities.includes(CAP));
  assert.equal(projection.hasDispatchableWork, true);
  assert.deepEqual(projection.emptyIds, ["R84", "R85"]);
  assert.equal(projection.emptyWakeEligible, true);
  assert.equal(projection.fingerprint, "0123456789abcdef");

  const unknown = rw.buildRequirementWakeProjection({
    instanceId: "sw-instance-1", seq: 2, now: BASE + 1, hasDispatchableWork: null, emptyIds: [], emptyWakeEligible: false, fingerprint: null,
  });
  assert.equal(unknown.hasDispatchableWork, null);
  assert.equal(unknown.fingerprint, null);
  assert.deepEqual(rw.parseRequirementWakeProjection(projection), projection);
  for (const bad of [null, "x", [], { ...projection, schema: "wrong" }, { ...projection, seq: 0 }, { ...projection, validUntil: Number.NaN }, { ...projection, emptyIds: "R84" }]) {
    assert.equal(rw.parseRequirementWakeProjection(bad), null);
  }
});

test("R126 正文分段剥离：只去掉空着段，waiting 段完整保留；纯空着/纯 waiting 幂等不变", () => {
  assert.equal(typeof rw.stripRequirementWakeEmptySegment, "function");
  const splitFacts = facts({
    requirements: [item("R84", { title: "空着的 R84" }), item("R85", { title: "待确认失联的 R85", status: "waiting" })],
    activeChoiceCardIds: [],
  });
  const mixed = rw.judgeRequirementWake(splitFacts);
  const waitingOnly = rw.judgeRequirementWake(facts({
    requirements: [item("R85", { title: "待确认失联的 R85", status: "waiting" })],
    activeChoiceCardIds: [],
  }));
  const emptyOnly = rw.judgeRequirementWake(facts({ requirements: [item("R84")] }));
  assert.ok(typeof mixed.text === "string" && typeof waitingOnly.text === "string" && typeof emptyOnly.text === "string");
  const strippedMixed = rw.stripRequirementWakeEmptySegment(mixed.text!);
  assert.ok(!strippedMixed.includes("【需求守卫 · 空着的需求请立即开工】"));
  assert.ok(!strippedMixed.includes("- R84"));
  assert.ok(strippedMixed.includes("【需求守卫 · 待确认失联（waiting_without_card）请立即处理】"));
  assert.ok(strippedMixed.includes("- R85"));
  assert.ok(strippedMixed.includes("请立即逐条处理"));
  assert.equal(rw.stripRequirementWakeEmptySegment(emptyOnly.text!), "", "纯空着提醒在租约下整条不发送");
  assert.equal(rw.stripRequirementWakeEmptySegment(waitingOnly.text!), waitingOnly.text, "纯 waiting 正文逐字节不变");
  assert.equal(rw.stripRequirementWakeEmptySegment(strippedMixed), strippedMixed, "剥离幂等");
});

test("R126 nudges 不受租约影响：computeRequirementNudges 输出与租约/元数据完全无关", () => {
  const items = [
    { id: "R1", title: "缺判据", detail: "", status: "in_progress", revision: 1, createdAt: BASE, updatedAt: BASE },
    { id: "R2", title: "待确认", detail: "", status: "waiting", revision: 1, createdAt: BASE, updatedAt: BASE },
  ] as any;
  const nudges = computeRequirementNudges(items);
  assert.ok(nudges.length > 0, "in_progress 缺 doneWhen 仍产生需求工具 nudges");
  assert.ok(nudges.some(text => text.includes("R1") && text.includes("doneWhen")));
  // 租约只是 metadata 顶层键，不进入 computeRequirementNudges 入参，也不改变其输出。
  const metadata = { [LEASE_KEY]: validLease(), [PROJECTION_KEY]: { hasDispatchableWork: true } };
  assert.ok(metadata[LEASE_KEY]);
  assert.deepEqual(computeRequirementNudges(structuredClone(items)), nudges);
});
