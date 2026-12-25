import { test } from "node:test";
import assert from "node:assert/strict";
import { GoalEngine } from "../../server/goal/engine.ts";
import { MetadataTransactionManager } from "../../server/metadata-tx.ts";
import { GOAL_METADATA_KEY, newGoalDoc, type GoalDoc } from "../../shared/goal/contracts.ts";
import { METADATA_KEY as REQUIREMENTS_METADATA_KEY, type RequirementItem } from "../../shared/contracts.ts";
import { fingerprintRequirementWakeFacts } from "../../shared/requirement-wake.ts";
import { CHOICES_METADATA_KEY } from "../../shared/choices.ts";
import {
  ASK_WITHOUT_CARD_GUARD_STATE_KEY,
  ASK_WITHOUT_CARD_REMINDER_TEXT,
  ASK_WITHOUT_CARD_WAKE_MESSAGE_PREFIX,
  readAskGuardState,
} from "../../shared/ask-without-card.ts";
import { R57FakeHost, iso, settle } from "./helpers/r57-round4-fake-host.ts";

/**
 * R126：SW 需求唤醒投影 + CHO 租约接管（引擎黑盒集成回归）。
 * 仅使用现有公开 GoalEngine 选项/钩子与忠实假宿主；租约/投影字段按契约字面量写入 metadata，
 * 因此在未改生产代码的旧基线上测试文件可正常加载，新增断言逐条红。
 */

const BASE = Date.parse("2026-01-24T00:00:00.000Z");
const MAIN = "main-root";
const C1 = "11111111-1111-4111-8111-111111111111";
const GUARD_HEAD = "【需求守卫 · 空着的需求请立即开工】";
const WAIT_HEAD = "【需求守卫 · 待确认失联（waiting_without_card）请立即处理】";
const WAKE_PREFIX = "session-workbench:goal-requirement-wake:";
const PROJECTION_KEY = "session-workbench-requirement-wake";
const LEASE_KEY = "cross-host-orchestrator-requirement-wake-lease";
const LEASE_SCHEMA = "cross-host-orchestrator-requirement-wake-lease/v1";
const CAP = "suppress_empty_requirements";

// 与 shared/requirement-wake.ts 集中常量保持同值（测试先红时生产尚未导出这些标识符）。
const LEASE_MAX_TTL_MS = 5 * 60_000;
const LEASE_EXPIRY_MARGIN_MS = 1_000;
const LEASE_FUTURE_SKEW_MS = 5_000;
const PROJECTION_TTL_MS = 15 * 60_000;
const PROJECTION_REFRESH_MARGIN_MS = 60_000;
const ASK_WAKE_PREFIX = ASK_WITHOUT_CARD_WAKE_MESSAGE_PREFIX;
const ASK_GUIDANCE = ASK_WITHOUT_CARD_REMINDER_TEXT;

/** R126 r6 交叉测试：注入最小高精度 ask 候选（真实 GoalEngine/R125 outbox 全链路，不依赖自然语言评估器）。 */
function askGuardForTest(): any {
  return {
    onTurnBefore() {},
    async evaluate(event: any) {
      const turnId = event?.turnId;
      if (typeof turnId !== "string" || turnId.length === 0) return null;
      return {
        turnId,
        dedupeKey: `turn:${turnId}`,
        text: ASK_WITHOUT_CARD_REMINDER_TEXT,
        matchedRuleIds: ["r6-test"],
        windowLow: BASE - 1,
        windowHigh: BASE + 1_000,
      };
    },
    hasObservedPending() { return false; },
    async dispose() {},
  };
}

interface RemoteSpec {
  serverId: string;
  label?: string;
  status: "online" | "offline" | "error" | "disabled" | "connecting";
  connectedAt?: string | null;
  enabled?: boolean;
  children?: Array<{ agentId: string; status: string; labels?: Record<string, string>; title?: string }>;
}

function installHosts(host: R57FakeHost, remotes: RemoteSpec[] = []): void {
  const hostsRows = remotes.map(remote => ({
    serverId: remote.serverId,
    label: remote.label ?? remote.serverId,
    status: remote.status,
    connectedAt: remote.connectedAt === null ? null : (remote.connectedAt ?? iso(BASE)),
    enabled: remote.enabled ?? true,
  }));
  host.api.hosts = {
    async list() {
      return { self: { serverId: "srv_self" }, hosts: structuredClone(hostsRows) };
    },
    async client(serverId: string) {
      const remote = remotes.find(entry => entry.serverId === serverId);
      if (!remote) throw new Error(`route unavailable: ${serverId}`);
      return {
        agents: {
          async list(options: any = {}) {
            let rows = [...(remote.children ?? [])];
            if (options.filter?.labels) {
              rows = rows.filter(agent => Object.entries(options.filter.labels).every(([key, value]) => (agent.labels ?? {})[key] === value));
            }
            return { entries: rows.map(agent => ({ agent: { id: agent.agentId, status: agent.status, labels: structuredClone(agent.labels ?? {}), ...(agent.title !== undefined ? { title: agent.title } : {}) } })), pageInfo: { hasMore: false } };
          },
        },
        async dispose() {},
      };
    },
  };
}

function req(id: string, over: Partial<RequirementItem> = {}): RequirementItem {
  return {
    id,
    title: `需求 ${id}`,
    detail: `需求 ${id} 的完整说明`,
    status: "pending",
    revision: 1,
    createdAt: BASE,
    updatedAt: BASE,
    ...over,
  };
}

function baseGoal(extra: Partial<GoalDoc> = {}): GoalDoc {
  return {
    ...newGoalDoc(MAIN, "完成 R126 租约让位与投影并持续朝目标推进", BASE),
    lastActiveProvider: "claude",
    lastActiveModel: "m1",
    baselineTurnId: "seed-turn",
    baselineAt: BASE,
    ...extra,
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

interface Harness {
  host: R57FakeHost;
  engine: GoalEngine;
  state: { items: RequirementItem[]; openError: Error | null };
  logs: string[];
  sends: () => any[];
  guardSends: () => any[];
  goal: () => any;
}

function setup(options: {
  goal?: GoalDoc;
  items?: RequirementItem[];
  remotes?: RemoteSpec[];
  autoDispatchQueue?: boolean;
  host?: R57FakeHost;
  lease?: unknown;
  leasePresent?: boolean;
  askGuard?: boolean;
} = {}): Harness {
  const host = options.host ?? new R57FakeHost({ start: BASE, autoDispatchQueue: options.autoDispatchQueue ?? false });
  if (!options.host) {
    installHosts(host, options.remotes ?? []);
    const metadata: Record<string, any> = { [GOAL_METADATA_KEY]: options.goal ?? baseGoal() };
    if (options.leasePresent === true) metadata[LEASE_KEY] = options.lease;
    host.addAgent(MAIN, { status: "idle", provider: "claude", model: "m1", labels: {}, metadata });
  }
  const state: Harness["state"] = { items: options.items ?? [], openError: null };
  const logs: string[] = [];
  const tx = new MetadataTransactionManager(host.api.agents);
  let nonceSeq = 0;
  const engine = new GoalEngine({
    tx,
    paseo: host.api,
    clock: host.clock,
    nonce: () => `rw${++nonceSeq}`,
    log: message => logs.push(message),
    continuationDelayMs: 1500,
    askGuard: options.askGuard ? askGuardForTest() : undefined,
    getOpenRequirements: async () => { if (state.openError) throw state.openError; return state.items; },
    getAllRequirements: async () => { if (state.openError) throw state.openError; return state.items; },
  });
  host.hookSink = async event => {
    const provider = host.agents.get(event.agentId)?.provider ?? "claude";
    if (event.kind === "turn.before") await engine.onTurnBefore({ agent: { id: event.agentId, provider }, turnId: event.turnId });
    else await engine.onTurnAfter({ agent: { id: event.agentId, provider }, turnId: event.turnId, outcome: event.outcome });
  };
  return {
    host, engine, state, logs,
    sends: () => host.sendCalls.filter(call => call.agentId === MAIN),
    guardSends: () => host.sendCalls.filter(call => call.agentId === MAIN && (
      call.text.includes(GUARD_HEAD) || call.text.includes(WAIT_HEAD) || String(call.messageId).startsWith(WAKE_PREFIX)
    )),
    goal: () => host.goal(MAIN),
  };
}

async function flush(): Promise<void> {
  await settle(48);
  await new Promise<void>(resolve => setImmediate(resolve));
  await settle(48);
}

async function runNormalMainTurn(h: Harness, turnId: string): Promise<void> {
  const agent = h.host.agents.get(MAIN)!;
  h.host.setTimeline(MAIN, [
    { turnId, seqStart: 1, item: { type: "user_message", text: "继续推进需求", messageId: `u-${turnId}`, clientMessageId: `u-${turnId}`, source: "user" } },
    { turnId, seqStart: 2, item: { type: "assistant_message", text: "普通回复", messageId: `a-${turnId}`, clientMessageId: `a-${turnId}` } },
  ]);
  agent.status = "running";
  await h.engine.onTurnBefore({ agent: { id: MAIN, provider: "claude" }, turnId });
  agent.status = "idle";
  agent.attentionReason = "finished";
  await h.engine.onTurnAfter({ agent: { id: MAIN, provider: "claude" }, turnId, outcome: { kind: "completed" } });
  await flush();
}

function projection(h: Harness): any {
  return h.host.metadata(MAIN)[PROJECTION_KEY];
}

function addBusyChild(h: Harness, requirementId = "R83"): void {
  h.host.addAgent(C1, { status: "running", labels: { requirement: requirementId, "paseo.parent-agent-id": MAIN } });
}

/** 放一张远未到期的活跃待确认卡：目标停在 waiting_user，不产生普通续跑/等待轮询等更早定时器，便于精确断言租约到期复查排程。 */
function installActiveCard(h: Harness, expiresAt = BASE + 600_000): void {
  h.host.metadata(MAIN)[CHOICES_METADATA_KEY] = {
    version: 1, agentId: MAIN, nextSeq: 2, archivedAt: null, updatedAt: BASE,
    cards: {
      "c-1": {
        cardId: "c-1", inputKey: "k-r126-active-card", title: "等用户确认", mode: "single", allowNote: false, groups: [],
        items: [{ id: "done", label: "我已完成，请继续", defaultChecked: true }],
        actions: [{ id: "confirm", label: "确认并继续", kind: "primary", submitsSelections: true }],
        createdAt: BASE, expiresAt, submission: null, resolved: null,
      },
    },
  };
}

// ---------------------------------------------------------------------------
// ① 无租约：既有提醒行为保持现状；投影独立发布原始事实
// ---------------------------------------------------------------------------

test("R126 无租约：提醒行为/计数/正文保持现状，同时投影发布 hasDispatchableWork=true 与完整字段（去重后 eligible=false）", async () => {
  const h = setup({ autoDispatchQueue: false, items: [req("R84", { title: "空着的 R84", revision: 1 })] });
  await runNormalMainTurn(h, "t-no-lease");

  const guards = h.guardSends();
  assert.equal(guards.length, 1, "无租约时照常由 SW 发出空着提醒");
  assert.ok(guards[0]!.text.includes(GUARD_HEAD));
  assert.ok(guards[0]!.text.includes("- R84"));
  const goal = h.goal();
  assert.equal(typeof goal.requirementWake?.remindedFingerprint, "string");
  assert.equal(goal.requirementWake?.remindedCount, 1);
  assert.equal(goal.requirementWake?.pending, undefined);

  const p = projection(h);
  assert.ok(p && typeof p === "object", "必须发布顶层键 session-workbench-requirement-wake");
  assert.equal(p.schema, "session-workbench-requirement-wake/v1");
  assert.equal(typeof p.instanceId, "string");
  assert.ok(p.instanceId.length > 0);
  assert.equal(p.seq, 1, "内容未变的重复评估不额外写投影");
  assert.equal(p.publishedAt, BASE);
  assert.equal(p.validUntil, BASE + PROJECTION_TTL_MS);
  assert.ok(Array.isArray(p.capabilities) && p.capabilities.includes(CAP));
  assert.equal(p.hasDispatchableWork, true, "已送达/去重后原始空着事实仍为 true，不能从不会提醒反推");
  assert.equal(p.emptyWakeEligible, false, "本轮已送达，忽略租约也不会立刻再发空着提醒");
  assert.deepEqual(p.emptyIds, ["R84"]);
  assert.equal(p.fingerprint, goal.requirementWake.remindedFingerprint);
});

// ---------------------------------------------------------------------------
// ② 有效租约只让位空着项
// ---------------------------------------------------------------------------

test("R126 有效租约仅让位空着：零提醒、无 pending、零计数，投影 hasDispatchableWork=true 且 emptyWakeEligible=true，并排程租约到期复查", async () => {
  const h = setup({
    autoDispatchQueue: false,
    items: [req("R84", { title: "空着的 R84", revision: 1 })],
  });
  installActiveCard(h);
  h.host.metadata(MAIN)[LEASE_KEY] = validLease();
  await flush();
  await runNormalMainTurn(h, "t-lease-empty");

  assert.equal(h.guardSends().length, 0, "有效租约时 SW 不得发空着提醒");
  const goal = h.goal();
  assert.equal(goal.requirementWake, undefined, "不得写 pending/remindedFingerprint/remindedCount 冒充送达");
  const p = projection(h);
  assert.ok(p, "让位时仍必须发布投影供 CHO 调度");
  assert.equal(p.hasDispatchableWork, true);
  assert.equal(p.emptyWakeEligible, true);
  assert.deepEqual(p.emptyIds, ["R84"]);
  assert.equal(typeof p.fingerprint, "string");
  assert.ok(p.seq >= 2, "从未激活态到让位态投影内容变化后已更新");
  const pendingAt = h.host.clock.pendingAt();
  assert.deepEqual(pendingAt, [BASE + 60_000 + LEASE_EXPIRY_MARGIN_MS], "无其他更早到期项时唯一调度器最早句柄即 leaseUntil+余量=61s");
});

test("R126 空着+waiting_without_card 同时存在且租约有效：只发 waiting 段，沿用原合并指纹/计数，空着段让位", async () => {
  const h = setup({
    autoDispatchQueue: false,
    items: [
      req("R83", { title: "在跑的 R83", status: "in_progress", revision: 2 }),
      req("R84", { title: "空着的 R84", revision: 1 }),
      req("R85", { title: "待确认失联的 R85", status: "waiting", revision: 1 }),
    ],
  });
  addBusyChild(h, "R83");
  h.host.metadata(MAIN)[LEASE_KEY] = validLease();
  await flush();
  await runNormalMainTurn(h, "t-lease-mixed");

  const guards = h.guardSends();
  assert.equal(guards.length, 1, "waiting 段照常发送且只发一条");
  assert.ok(String(guards[0]!.messageId).startsWith(WAKE_PREFIX), "等待期专用提醒");
  assert.ok(guards[0]!.text.includes(WAIT_HEAD), "必须包含 waiting_without_card 段");
  assert.ok(guards[0]!.text.includes("- R85"));
  assert.ok(!guards[0]!.text.includes(GUARD_HEAD), "空着段必须让位，不出现在正文");
  assert.ok(!guards[0]!.text.includes("- R84"), "空着需求 R84 不得出现在提醒正文");
  const expectedFingerprint = fingerprintRequirementWakeFacts(
    [{ id: "R84", status: "pending", effectiveBlockedBy: [], assignees: undefined, size: undefined, reasonState: "none", expiredSessionIds: [] }],
    [{ id: "R85" }],
  );
  const goal = h.goal();
  assert.equal(goal.requirementWake?.remindedFingerprint, expectedFingerprint, "沿用原 v4 合并事实指纹");
  assert.equal(goal.requirementWake?.remindedCount, 1);
  assert.equal(goal.requirementWake?.pending, undefined);
  assert.equal(goal.waitingLocal, true);
  const p = projection(h);
  assert.ok(p);
  assert.equal(p.hasDispatchableWork, true);
  assert.deepEqual(p.emptyIds, ["R84"]);
  assert.equal(p.emptyWakeEligible, false, "waiting 段按原合并指纹确认后同回合不再触发空着提醒");
  assert.equal(p.fingerprint, expectedFingerprint);
});

// ---------------------------------------------------------------------------
// ③ 缺失/损坏/过期/agentId 不符/异常未来/ttl 超限 → 无接管，照常提醒
// ---------------------------------------------------------------------------

test("R126 租约无效一律不接管：损坏/错schema/缺能力/过期/agentId不符/未来心跳/ttl超限/leaseUntil越界均照常发空着提醒", async () => {
  const base = validLease();
  const cases: Array<[string, unknown]> = [
    ["原始字符串损坏", "not-a-lease-object"],
    ["数组损坏", [base]],
    ["schema 不符", { ...base, schema: "cross-host-orchestrator-requirement-wake-lease/v2" }],
    ["缺 suppress 能力", { ...base, capabilities: ["read_only"] }],
    ["已过期", validLease({ heartbeatAt: BASE - 120_000, leaseUntil: BASE - 60_000 })],
    ["agentId 指向别的会话", { ...base, agentId: "someone-else" }],
    ["心跳异常未来", validLease({ heartbeatAt: BASE + LEASE_FUTURE_SKEW_MS + 1 })],
    ["ttl 超过集中上限", validLease({ ttlMs: LEASE_MAX_TTL_MS + 1, leaseUntil: BASE + LEASE_MAX_TTL_MS + 1 })],
    ["leaseUntil 超出 heartbeatAt+ttlMs", validLease({ leaseUntil: BASE + 120_000 })],
  ];
  for (const [name, lease] of cases) {
    const h = setup({ autoDispatchQueue: false, items: [req("R84", { title: "空着的 R84", revision: 1 })] });
    h.host.metadata(MAIN)[LEASE_KEY] = lease;
    await flush();
    await runNormalMainTurn(h, "t-invalid");
    const guards = h.guardSends();
    assert.equal(guards.length, 1, `${name}：必须回退现有空着提醒，实际 ${guards.length}`);
    assert.ok(guards[0]!.text.includes(GUARD_HEAD) && guards[0]!.text.includes("- R84"), `${name}：空着段完整发送`);
    const goal = h.goal();
    assert.equal(goal.requirementWake?.remindedCount, 1, `${name}：按现状计入已提醒`);
  }
});

// ---------------------------------------------------------------------------
// ④ 租约到期自动恢复 / 续租继续让位
// ---------------------------------------------------------------------------

test("R126 租约到期自动恢复：被抑制时由唯一调度器在 leaseUntil+余量唤醒，重读 metadata 发现过期 → 自动恢复空着提醒一次", async () => {
  const h = setup({
    autoDispatchQueue: false,
    items: [req("R84", { title: "空着的 R84", revision: 1 })],
  });
  installActiveCard(h);
  h.host.metadata(MAIN)[LEASE_KEY] = validLease();
  await flush();
  await runNormalMainTurn(h, "t-expiry");
  assert.equal(h.guardSends().length, 0, "租约有效期间静默");
  const before = h.goal();
  assert.equal(before.requirementWake, undefined);

  // 时钟推进越过 leaseUntil+小余量，无任何新回合/人工事件，只有唯一调度器到期唤醒。
  await h.host.clock.advance(60_000 + LEASE_EXPIRY_MARGIN_MS + 500, 250);
  await flush();
  const guards = h.guardSends();
  assert.equal(guards.length, 1, "租约过期后必须自动恢复提醒");
  assert.ok(String(guards[0]!.messageId).startsWith(WAKE_PREFIX));
  assert.ok(guards[0]!.text.includes(GUARD_HEAD) && guards[0]!.text.includes("- R84"));
  const goal = h.goal();
  assert.equal(typeof goal.requirementWake?.remindedFingerprint, "string");
  assert.equal(goal.requirementWake?.remindedCount, 1);
  assert.equal(goal.requirementWake?.pending, undefined);
});

test("R126 续租继续让位：到期复查发现 CHO 已续租 → 保持静默并按新 leaseUntil 重新排程；停止续租后到期自动恢复", async () => {
  const h = setup({
    autoDispatchQueue: false,
    items: [req("R84", { title: "空着的 R84", revision: 1 })],
  });
  installActiveCard(h);
  h.host.metadata(MAIN)[LEASE_KEY] = validLease({ seq: 1 });
  await flush();
  await runNormalMainTurn(h, "t-renew");
  assert.equal(h.guardSends().length, 0);

  // CHO 在第一次租约到期前续租（新 leaseUntil = BASE+120s），但 SW 没有收到任何 RPC/新回合事件。
  h.host.metadata(MAIN)[LEASE_KEY] = validLease({ heartbeatAt: BASE + 60_000, ttlMs: 60_000, leaseUntil: BASE + 120_000, seq: 2 });
  await h.host.clock.advance(60_000 + LEASE_EXPIRY_MARGIN_MS + 500, 250);
  await flush();
  assert.equal(h.guardSends().length, 0, "到期复查读到续租有效 → 继续让位");
  assert.equal(h.goal().requirementWake, undefined, "续租期间仍不得写 pending/计数");
  const pendingAt = h.host.clock.pendingAt();
  assert.ok(pendingAt.includes(BASE + 120_000 + LEASE_EXPIRY_MARGIN_MS), "续租后必须重新排程到新 leaseUntil+余量");

  // CHO 崩溃/卸载/停止续租：租约自然过期，第二次到期复查自动恢复。
  await h.host.clock.advance(60_000, 250);
  await flush();
  const guards = h.guardSends();
  assert.equal(guards.length, 1, "续租停止后租约过期自动恢复提醒");
  assert.ok(guards[0]!.text.includes(GUARD_HEAD) && guards[0]!.text.includes("- R84"));
  assert.equal(h.goal().requirementWake?.remindedCount, 1);
});

// ---------------------------------------------------------------------------
// ⑤ 投影：不完整观测发 null；去重不频繁写；不改 goal.updatedAt
// ---------------------------------------------------------------------------

test("R126 投影 hasDispatchableWork 观测不完整时为 null（不冒充 false），完整且空着时为 true", async () => {
  const offline = setup({
    autoDispatchQueue: false,
    items: [req("R84", { title: "无法确认的空着需求", revision: 1 })],
    remotes: [{ serverId: "srv_home", label: "家-pc", status: "offline", connectedAt: null }],
  });
  await runNormalMainTurn(offline, "t-incomplete");
  assert.equal(offline.guardSends().length, 0);
  const p = projection(offline) ?? offline.host.metadata(MAIN)[PROJECTION_KEY];
  assert.ok(p, "观测不完整时也必须发布投影");
  assert.equal(p.hasDispatchableWork, null, "覆盖不完整不得冒充 false");
  assert.equal(p.emptyWakeEligible, false);
  assert.deepEqual(p.emptyIds, []);
  assert.equal(p.fingerprint, null);

  const complete = setup({ autoDispatchQueue: false, items: [req("R84", { revision: 1 })] });
  await runNormalMainTurn(complete, "t-complete");
  assert.equal(complete.guardSends().length, 1);
  const pc = projection(complete);
  assert.equal(pc.hasDispatchableWork, true);
  assert.equal(pc.emptyWakeEligible, false);
  assert.deepEqual(pc.emptyIds, ["R84"]);
});

test("R126 投影写入去重与续期：内容相同不重写（seq/publishedAt 不变、goal.updatedAt 不变）；接近 validUntil 才续写；内容变化立即写", async () => {
  const h = setup({
    autoDispatchQueue: false,
    items: [req("R83", { title: "在跑的 R83", status: "in_progress", revision: 2 }), req("R84", { title: "空着的 R84", revision: 1 })],
  });
  addBusyChild(h, "R83");
  h.host.metadata(MAIN)[LEASE_KEY] = validLease({ ttlMs: LEASE_MAX_TTL_MS, leaseUntil: BASE + LEASE_MAX_TTL_MS });
  await flush();
  await runNormalMainTurn(h, "t-dedupe");
  const first = structuredClone(projection(h));
  assert.ok(first);
  assert.equal(first.hasDispatchableWork, true);
  assert.equal(first.emptyWakeEligible, true);
  const goalUpdatedAt = h.goal().updatedAt;
  const writeSeq = h.host.calls.filter(call => call.method === "setMetadata" && call.agentId === MAIN).length;

  // 同一时刻多次触发 reconcile：内容完全相同且未接近 validUntil → 零投影写入。
  await h.engine.onChoicesChanged(MAIN);
  await flush();
  await h.engine.onAgentUpdate({ kind: "upsert", agent: structuredClone(h.host.agents.get(MAIN)) });
  await h.host.clock.advance(1000, 250);
  await flush();
  const afterNoop = projection(h);
  assert.equal(afterNoop.seq, first.seq, "内容相同不得递增 seq");
  assert.equal(afterNoop.publishedAt, first.publishedAt, "内容相同不得重写 publishedAt");
  assert.equal(afterNoop.validUntil, first.validUntil);
  assert.equal(h.goal().updatedAt, goalUpdatedAt, "投影写入不得触碰目标文档 updatedAt");
  assert.equal(
    h.host.calls.filter(call => call.method === "setMetadata" && call.agentId === MAIN).length,
    writeSeq,
    "无内容变化/未接近 validUntil 时零 setMetadata 写入",
  );

  // 接近 validUntil：只续写投影，语义内容不变、seq+1、publishedAt/validUntil 刷新，目标 updatedAt 不动。
  const nearNow = first.validUntil - PROJECTION_REFRESH_MARGIN_MS + 1;
  h.host.clock.setNow(nearNow);
  // 给 CHO 一个覆盖当前时刻的有效续租，确保仍是“被抑制的稳定空着事实”。
  h.host.metadata(MAIN)[LEASE_KEY] = validLease({ heartbeatAt: nearNow, ttlMs: LEASE_MAX_TTL_MS, leaseUntil: nearNow + LEASE_MAX_TTL_MS, seq: 2 });
  await h.engine.onChoicesChanged(MAIN);
  await flush();
  const renewed = projection(h);
  assert.equal(renewed.seq, first.seq + 1, "接近 validUntil 才续写并递增 seq");
  assert.equal(renewed.publishedAt, nearNow);
  assert.equal(renewed.validUntil, nearNow + PROJECTION_TTL_MS);
  assert.equal(renewed.hasDispatchableWork, first.hasDispatchableWork);
  assert.equal(renewed.emptyWakeEligible, first.emptyWakeEligible);
  assert.deepEqual(renewed.emptyIds, first.emptyIds);
  assert.equal(renewed.fingerprint, first.fingerprint);
  assert.equal(h.goal().updatedAt, goalUpdatedAt, "续写投影仍不触碰目标 updatedAt");

  // 语义内容变化（出现新的空着需求）→ 立即写入，不等 validUntil。
  h.state.items = [
    req("R83", { title: "在跑的 R83", status: "in_progress", revision: 2 }),
    req("R84", { title: "空着的 R84", revision: 1 }),
    req("R85", { title: "新增空着的 R85", revision: 1 }),
  ];
  await h.engine.onChoicesChanged(MAIN);
  await flush();
  const changed = projection(h);
  assert.equal(changed.seq, renewed.seq + 1);
  assert.equal(changed.publishedAt, nearNow);
  assert.deepEqual(changed.emptyIds, ["R84", "R85"]);
  assert.notEqual(changed.fingerprint, renewed.fingerprint);
  assert.equal(h.goal().updatedAt, goalUpdatedAt);
});

// ---------------------------------------------------------------------------
// ⑥ 普通续跑/需求工具 nudges 不受租约影响；pending 发送前复查租约
// ---------------------------------------------------------------------------

test("R126 普通目标续跑不接租约：仅空着且租约有效时，goal-continue 照常发出且不带被让位的空着附加段", async () => {
  const h = setup({ autoDispatchQueue: false, items: [req("R84", { title: "空着的 R84", revision: 1 })] });
  h.host.metadata(MAIN)[LEASE_KEY] = validLease();
  await flush();
  await runNormalMainTurn(h, "t-normal-continuation");

  assert.equal(h.guardSends().length, 0, "空着提醒被让位");
  const continuations = h.sends().filter(call => call.text.includes("【目标模式续跑"));
  assert.equal(continuations.length, 1, "普通目标续跑必须照常发出，不接租约");
  assert.ok(!continuations[0]!.text.includes(GUARD_HEAD), "不得携带已让位的空着提醒附加段");
  assert.ok(!continuations[0]!.text.includes("请立即开工：用 create_agent"), "普通续跑正文自带的未闭索引不含守卫开工指引");
  assert.equal(h.goal().continuationCount, 1, "普通续跑计数照常推进");
  assert.equal(h.goal().requirementWake, undefined, "守卫不写 pending/指纹/计数");
  const p = projection(h);
  assert.equal(p.hasDispatchableWork, true);
  assert.equal(p.emptyWakeEligible, true, "忽略租约空着提醒仍待发，供 CHO 尊重门槛");
});

test("R126 待发送 pending 发送前复查租约：重启遗留纯空着 pending 在有效租约下不发送、不计失败/计数、清 pending；过期后自动恢复新提醒", async () => {
  // 先在无租约环境真实跑出一条已落盘但未确认送达的专用空着提醒 pending（queue.list 查询失败 → attempts=1 保留）。
  const source = setup({
    autoDispatchQueue: false,
    items: [req("R83", { title: "在跑的 R83", status: "in_progress", revision: 2 }), req("R84", { title: "空着的 R84", revision: 1 })],
  });
  addBusyChild(source, "R83");
  await flush();
  source.host.queueListError = new Error("queue list transport down");
  await runNormalMainTurn(source, "t-pending");
  assert.equal(source.guardSends().length, 1);
  const pending = source.goal().requirementWake?.pending;
  assert.ok(pending && String(pending.messageId).startsWith(WAKE_PREFIX), "先产生真实 pending");
  assert.ok(pending.text.includes(GUARD_HEAD) && pending.text.includes("- R84"));
  assert.equal(pending.hasEmptySegment, true, "pending 必须结构化标记含空着段");
  assert.equal(pending.hasWaitingSegment, false, "纯空着 pending 无 waiting 段");
  const persistedGoal = structuredClone(source.goal());
  const persistedTimeline = structuredClone(source.host.timelines.get(MAIN) ?? []);

  // 模拟插件重启：新引擎读取同一目标文档 + pending，此时 CHO 已写入有效租约。
  const host = new R57FakeHost({ start: BASE, autoDispatchQueue: false });
  installHosts(host, []);
  host.addAgent(C1, { status: "running", labels: { requirement: "R83", "paseo.parent-agent-id": MAIN } });
  host.addAgent(MAIN, {
    status: "idle", provider: "claude", model: "m1", labels: {},
    metadata: { [GOAL_METADATA_KEY]: persistedGoal, [LEASE_KEY]: validLease({ heartbeatAt: BASE, ttlMs: 60_000, leaseUntil: BASE + 60_000, seq: 1 }) },
  });
  host.setTimeline(MAIN, persistedTimeline);
  const restarted = setup({
    host,
    items: [req("R83", { title: "在跑的 R83", status: "in_progress", revision: 2 }), req("R84", { title: "空着的 R84", revision: 1 })],
  });
  await restarted.engine.startupScan();
  await flush();
  assert.equal(restarted.guardSends().length, 0, "重启后租约有效且 pending 尚未到重试时刻：不得发送");

  // 到原 pending 退避时刻：复查租约 → 纯空着段让位，清 pending、不消耗尝试次数也不记已提醒。
  await h_fakeAdvance(host, 2_000);
  assert.equal(restarted.guardSends().length, 0, "待发送 pending 发送前必须复查租约，纯空着不得发送");
  const afterYield = restarted.goal();
  assert.equal(afterYield.requirementWake?.pending, undefined, "让位后不得保留纯空着 pending 干扰恢复");
  assert.equal(afterYield.requirementWake?.remindedFingerprint, undefined, "不得假装送达/增加计数");
  assert.equal(afterYield.requirementWake?.remindedCount, undefined);
  assert.equal(afterYield.requirementWake?.abandonedFingerprint, undefined, "不得因让位把同事实落为 abandoned 永久静默");

  // 租约过期后（唯一调度器到期复查）自动恢复新的空着提醒。
  await h_fakeAdvance(host, 60_000);
  const guards = restarted.guardSends();
  assert.equal(guards.length, 1, "租约过期后必须自动恢复空着提醒");
  assert.ok(guards[0]!.text.includes(GUARD_HEAD) && guards[0]!.text.includes("- R84"));
  assert.equal(restarted.goal().requirementWake?.remindedCount, 1);
});

test("R126 待发送混合 pending 发送前复查租约：原位只保留 waiting 段，沿用原 messageId/合并指纹/计数照常发送", async () => {
  // 先在无租约环境真实跑出一条“空着 + waiting_without_card”混合专用提醒 pending（queue.list 失败 → 保留原编号）。
  const source = setup({
    autoDispatchQueue: false,
    items: [
      req("R83", { title: "在跑的 R83", status: "in_progress", revision: 2 }),
      req("R84", { title: "空着的 R84", revision: 1 }),
      req("R85", { title: "待确认失联的 R85", status: "waiting", revision: 1 }),
    ],
  });
  addBusyChild(source, "R83");
  await flush();
  source.host.queueListError = new Error("queue list transport down");
  await runNormalMainTurn(source, "t-mixed-pending");
  assert.equal(source.guardSends().length, 1);
  const pending = source.goal().requirementWake?.pending;
  assert.ok(pending && String(pending.messageId).startsWith(WAKE_PREFIX));
  assert.ok(pending.text.includes(GUARD_HEAD) && pending.text.includes(WAIT_HEAD), "源 pending 为混合两段正文");
  assert.ok(pending.text.includes("- R84") && pending.text.includes("- R85"));
  assert.equal(pending.hasEmptySegment, true, "混合 pending 结构化标记含空着段");
  assert.equal(pending.hasWaitingSegment, true, "混合 pending 结构化标记含 waiting 段");
  assert.equal(typeof pending.waitingOnlyText, "string", "混合 pending 结构化保存独立渲染的 waitingOnlyText");
  assert.ok(pending.waitingOnlyText.includes(WAIT_HEAD) && pending.waitingOnlyText.includes("- R85"));
  assert.ok(!pending.waitingOnlyText.includes(GUARD_HEAD) && !pending.waitingOnlyText.includes("- R84"));
  assert.equal(pending.baseText, undefined, "专用 pending 无普通续跑 baseText");
  const persistedGoal = structuredClone(source.goal());
  const persistedTimeline = structuredClone(source.host.timelines.get(MAIN) ?? []);
  const expectedFingerprint = fingerprintRequirementWakeFacts(
    [{ id: "R84", status: "pending", effectiveBlockedBy: [], assignees: undefined, size: undefined, reasonState: "none", expiredSessionIds: [] }],
    [{ id: "R85" }],
  );
  assert.equal(pending.fingerprint, expectedFingerprint);

  const host = new R57FakeHost({ start: BASE, autoDispatchQueue: false });
  installHosts(host, []);
  host.addAgent(C1, { status: "running", labels: { requirement: "R83", "paseo.parent-agent-id": MAIN } });
  host.addAgent(MAIN, {
    status: "idle", provider: "claude", model: "m1", labels: {},
    metadata: { [GOAL_METADATA_KEY]: persistedGoal, [LEASE_KEY]: validLease({ heartbeatAt: BASE, ttlMs: 60_000, leaseUntil: BASE + 60_000, seq: 1 }) },
  });
  host.setTimeline(MAIN, persistedTimeline);
  const restarted = setup({
    host,
    items: [
      req("R83", { title: "在跑的 R83", status: "in_progress", revision: 2 }),
      req("R84", { title: "空着的 R84", revision: 1 }),
      req("R85", { title: "待确认失联的 R85", status: "waiting", revision: 1 }),
    ],
  });
  await restarted.engine.startupScan();
  await flush();
  assert.equal(restarted.guardSends().length, 0, "重启后租约有效且未到退避时刻：不发送");

  // 到原 pending 退避时刻：发送前复查租约 → 仅剥离空着段，waiting 段按原编号/原指纹续传确认。
  await h_fakeAdvance(host, 2_000);
  const guards = restarted.guardSends();
  assert.equal(guards.length, 1, "waiting 段必须照常送达一次");
  assert.equal(guards[0]!.messageId, pending.messageId, "沿用原 pending messageId 续传，绝不换号");
  assert.ok(guards[0]!.text.includes(WAIT_HEAD) && guards[0]!.text.includes("- R85"));
  assert.ok(!guards[0]!.text.includes(GUARD_HEAD), "空着段必须被剥离");
  assert.ok(!guards[0]!.text.includes("- R84"), "空着需求不得出现在已剥离正文");
  const after = restarted.goal();
  assert.equal(after.requirementWake?.pending, undefined);
  assert.equal(after.requirementWake?.remindedFingerprint, expectedFingerprint, "确认送达后沿用原合并指纹");
  assert.equal(after.requirementWake?.remindedCount, 1);
  assert.equal(after.requirementWake?.abandonedFingerprint, undefined);
});

// ---------------------------------------------------------------------------
// R126 r2：独立审查 240-SW-r126-rev 阻断回归
// ---------------------------------------------------------------------------

test("R126 r2 必修-1 引擎：metadata 上租约/投影键抛错 getter/Proxy 不中断 reconcile，照常提醒并发布投影", async () => {
  const h = setup({
    autoDispatchQueue: false,
    items: [req("R83", { title: "在跑的 R83", status: "in_progress", revision: 2 }), req("R84", { title: "空着的 R84", revision: 1 })],
  });
  addBusyChild(h, "R83");
  // 在宿主快照边界注入恶意 metadata：仅对 R126 的租约/投影顶层键抛错（get 与 getOwnPropertyDescriptor 都抛）。
  const originalRef = h.host.api.agents.ref.bind(h.host.api.agents);
  (h.host.api.agents as any).ref = (agentId: string) => {
    const handle: any = originalRef(agentId);
    if (agentId !== MAIN) return handle;
    const originalRefresh = handle.refresh.bind(handle);
    return {
      ...handle,
      async refresh() {
        const result = await originalRefresh();
        const metadata = result?.agent?.metadata;
        if (metadata && typeof metadata === "object") {
          result.agent.metadata = new Proxy(metadata, {
            get(target, prop, receiver) {
              if (prop === LEASE_KEY || prop === PROJECTION_KEY) throw new Error("malicious metadata get trap");
              return Reflect.get(target, prop, receiver);
            },
            getOwnPropertyDescriptor(target, prop) {
              if (prop === LEASE_KEY || prop === PROJECTION_KEY) throw new Error("malicious metadata descriptor trap");
              return Reflect.getOwnPropertyDescriptor(target, prop);
            },
          });
        }
        return result;
      },
    };
  };
  await runNormalMainTurn(h, "t-malicious-metadata");
  const guards = h.guardSends();
  assert.equal(guards.length, 1, "恶意 metadata 键不得中断守卫判定导致零提醒");
  assert.ok(String(guards[0]!.messageId).startsWith(WAKE_PREFIX));
  assert.ok(guards[0]!.text.includes(GUARD_HEAD) && guards[0]!.text.includes("- R84"));
  const p = projection(h);
  assert.ok(p, "恶意旧 metadata 键不得阻止发布合法新投影");
  assert.equal(p.hasDispatchableWork, true);
  assert.deepEqual(p.emptyIds, ["R84"]);
});

test("R126 r2 必修-2：pause 清理投影后普通宿主 upsert 触发的 reconcile 绝不写回投影，且残留键被清理、刷新时刻清零", async () => {
  const h = setup({ autoDispatchQueue: false, items: [req("R84", { title: "空着的 R84", revision: 1 })] });
  await runNormalMainTurn(h, "t-pause-projection");
  const originalProjection = projection(h);
  assert.ok(originalProjection && originalProjection.hasDispatchableWork === true);
  const rt: any = (h.engine as any).runtimes.get(MAIN);
  assert.ok(rt.requirementProjectionRefreshAt > BASE, "活跃态投影发布时排续写时刻");

  await h.engine.control({ agentId: MAIN, action: "pause" });
  await flush();
  assert.equal(h.goal().paused, true);
  assert.equal(projection(h), undefined, "pause 清理本插件投影键");
  assert.equal(rt.requirementProjectionRefreshAt, null, "pause 后刷新时刻清空");

  // 普通宿主 upsert（非用户主动操作）触发既有 debounce reconcile。
  await h.engine.onAgentUpdate({ kind: "upsert", agent: structuredClone(h.host.agents.get(MAIN)) });
  await h.host.clock.advance(400, 250);
  await flush();
  assert.equal(projection(h), undefined, "paused 目标收到普通 upsert 后绝不重新写回投影");
  assert.equal(rt.requirementProjectionRefreshAt, null, "非活跃目标不得再排投影刷新定时器");

  // 人为残留旧投影：paused 目标的下一次 reconcile 必须检测并清理，且不写新投影。
  h.host.metadata(MAIN)[PROJECTION_KEY] = structuredClone(originalProjection);
  await h.engine.onChoicesChanged(MAIN);
  await flush();
  assert.equal(projection(h), undefined, "paused 目标 reconcile 发现残留投影键应清理");
  assert.equal(rt.requirementProjectionRefreshAt, null);
});

test("R126 r2 必修-3/建议-2：需求读取失败显式发布 fail-closed null 覆盖旧 true 且语义去重不刷写；恢复后回写 true，覆盖不完整同样覆盖", async () => {
  const h = setup({ autoDispatchQueue: false, items: [req("R84", { title: "空着的 R84", revision: 1 })] });
  await runNormalMainTurn(h, "t-read-failure");
  const p1 = structuredClone(projection(h));
  assert.ok(p1);
  assert.equal(p1.hasDispatchableWork, true);
  assert.deepEqual(p1.emptyIds, ["R84"]);
  const writesBeforeError = h.host.calls.filter(call => call.method === "setMetadata" && call.agentId === MAIN).length;

  h.state.openError = new Error("requirement store transport down");
  await h.engine.onChoicesChanged(MAIN);
  await flush();
  const p2 = projection(h);
  assert.ok(p2, "读取失败时不得跳过发布而让旧 true 残留");
  assert.equal(p2.hasDispatchableWork, null, "读取失败必须显式覆盖为 null");
  assert.deepEqual(p2.emptyIds, []);
  assert.equal(p2.emptyWakeEligible, false);
  assert.equal(p2.fingerprint, null);
  assert.equal(p2.seq, p1.seq + 1, "与旧 true 语义不同必须写一次");
  assert.equal(h.host.calls.filter(call => call.method === "setMetadata" && call.agentId === MAIN).length, writesBeforeError + 1);

  // 读取持续失败：语义相同的 null 不重复写 metadata、不递增 seq、不刷 publishedAt。
  await h.engine.onChoicesChanged(MAIN);
  await flush();
  await h.engine.onChoicesChanged(MAIN);
  await flush();
  const p2b = projection(h);
  assert.deepEqual(p2b, p2, "持续失败时核心语义/序号/时间均不刷写");
  assert.equal(h.host.calls.filter(call => call.method === "setMetadata" && call.agentId === MAIN).length, writesBeforeError + 1, "语义相同零额外写 metadata");
  assert.equal((h.engine as any).runtimes.get(MAIN).requirementProjectionRefreshAt, null, "fail-closed 投影不排无效续写");

  // 读取恢复：完整观测重新发布 true。
  h.state.openError = null;
  await h.engine.onChoicesChanged(MAIN);
  await flush();
  const p3 = projection(h);
  assert.equal(p3.hasDispatchableWork, true, "读取恢复后回写真实原始事实");
  assert.deepEqual(p3.emptyIds, ["R84"]);
  assert.equal(p3.seq, p2.seq + 1);
  assert.equal(p3.fingerprint, p1.fingerprint);

  // 覆盖度不完整（远端离线）：同样必须覆盖旧的 true 为 null/空集合/不可提醒。
  h.host.api.hosts.list = async () => ({
    self: { serverId: "srv_self" },
    hosts: [{ serverId: "srv_home", label: "家-pc", status: "offline", connectedAt: null, enabled: true }],
  });
  await h.engine.onChoicesChanged(MAIN);
  await flush();
  const p4 = projection(h);
  assert.equal(p4.hasDispatchableWork, null, "覆盖不完整必须覆盖旧 true 为 null");
  assert.deepEqual(p4.emptyIds, []);
  assert.equal(p4.emptyWakeEligible, false);
  assert.equal(p4.fingerprint, null);
  assert.equal(p4.seq, p3.seq + 1);
});

test("R126 r2 必修-3/建议-2：reconcile 因本机等待稳定窗早退时清掉已过期 requirementProjectionRefreshAt，避免 nextWakeAt 夹到 now 无效退避重跑", async () => {
  const h = setup({
    autoDispatchQueue: false,
    items: [req("R83", { title: "在跑的 R83", status: "in_progress", revision: 2 }), req("R84", { title: "空着的 R84", revision: 1 })],
  });
  addBusyChild(h, "R83");
  h.host.metadata(MAIN)[LEASE_KEY] = validLease({ ttlMs: LEASE_MAX_TTL_MS, leaseUntil: BASE + LEASE_MAX_TTL_MS });
  await flush();
  await runNormalMainTurn(h, "t-early-return-refresh");
  const p = projection(h);
  assert.ok(p && p.hasDispatchableWork === true);
  const rt: any = (h.engine as any).runtimes.get(MAIN);
  assert.equal(rt.requirementProjectionRefreshAt, p.validUntil - PROJECTION_REFRESH_MARGIN_MS, "活跃且仍有可推进事实时排定投影续写");

  // 子会话结束 → 下一轮 reconcile 进入本机等待稳定窗早退（不经过守卫评估/投影发布）。
  h.host.agents.get(C1)!.status = "idle";
  h.host.clock.setNow(p.validUntil + 1_000);
  await h.engine.onChoicesChanged(MAIN);
  await flush();
  assert.equal(rt.requirementProjectionRefreshAt, null, "早退未发布时必须清理过期刷新时刻，不能留 past 值使 nextWakeAt 夹到 now");
});

test("R126 r2 必修-4：无活跃卡普通续跑排队时，30s 确认窗中间 reconcile 因 main_not_settled 不提醒也不得清租约到期唤醒；到期定时器保留", async () => {
  const h = setup({ autoDispatchQueue: false, items: [req("R84", { title: "空着的 R84", revision: 1 })] });
  h.host.metadata(MAIN)[LEASE_KEY] = validLease({ heartbeatAt: BASE, ttlMs: 60_000, leaseUntil: BASE + 60_000, seq: 1 });
  await flush();
  await runNormalMainTurn(h, "t-queued-continuation");
  assert.equal(h.guardSends().length, 0, "空着提醒被有效租约让位");
  const continuations = h.sends().filter(call => call.text.includes("【目标模式续跑"));
  assert.equal(continuations.length, 1, "普通续跑照常排队发出");
  assert.ok(!continuations[0]!.text.includes(GUARD_HEAD));
  const rt: any = (h.engine as any).runtimes.get(MAIN);
  assert.equal(rt.requirementWakeLeaseUntil, BASE + 60_000, "首次让位登记 leaseUntil");

  // 既有普通续跑 30s 确认窗触发中间 reconcile：main_not_settled，本轮不会发提醒，但仍有空着需求且租约有效。
  await h.host.clock.advance(30_000, 250);
  await flush();
  assert.equal(h.guardSends().length, 0, "确认窗中间态仍处于租约让位，不抢发");
  assert.equal(rt.requirementWakeLeaseUntil, BASE + 60_000, "中间 main_not_settled 不得把 leaseUntil 清成 null");
  const pendingAt = h.host.clock.pendingAt();
  assert.ok(pendingAt.includes(BASE + 60_000 + LEASE_EXPIRY_MARGIN_MS), `nextWakeAt 必须保留 leaseUntil+余量=${BASE + 61_000}，实际 ${pendingAt.join(",")}`);
});

test("R126 r2 修复引入-1：目标原文含空着段抬头字面量时，有效租约下普通续跑仍必须整条发出且不被子串拦死", async () => {
  const literal = "【需求守卫 · 空着的需求请立即开工】";
  const injectedGoal = baseGoal({ text: `${literal}这是用户目标原文，只是引用该标题；继续完成目标工作。` });
  const h = setup({ autoDispatchQueue: false, goal: injectedGoal, items: [req("R84", { title: "空着的 R84", revision: 1 })] });
  h.host.metadata(MAIN)[LEASE_KEY] = validLease();
  await flush();
  await runNormalMainTurn(h, "t-literal-goal-continuation");
  const sends = h.sends();
  const continuations = sends.filter(call => call.text.includes("【目标模式续跑"));
  const dedicated = sends.filter(call => String(call.messageId).startsWith(WAKE_PREFIX));
  assert.equal(dedicated.length, 0, "空着提醒仍被让位");
  assert.equal(continuations.length, 1, "普通续跑本体绝不得因目标原文含抬头字面量被 sendGoal 拦死");
  assert.ok(continuations[0]!.text.includes(`${literal}这是用户目标原文`), "目标原文逐字节保留在普通续跑正文");
  assert.equal(h.goal().continuationCount, 1, "普通续跑计数照常推进");
});

test("R126 r2 修复引入-2：R112 waiting-only 标题含空着抬头字面量与“未归属”时，有效租约下仍完整送达、不剥标题、不清 pending、不登记 leaseUntil", async () => {
  const injectedTitle = "待确认【需求守卫 · 空着的需求请立即开工】另有运行中但未归属的子会话";
  const h = setup({
    autoDispatchQueue: false,
    items: [req("R83", { title: "在跑的 R83", status: "in_progress", revision: 2 }), req("R85", { title: injectedTitle, status: "waiting", revision: 1 })],
  });
  addBusyChild(h, "R83");
  h.host.metadata(MAIN)[LEASE_KEY] = validLease();
  await flush();
  await runNormalMainTurn(h, "t-waiting-title-literal");
  const guards = h.guardSends();
  assert.equal(guards.length, 1, "R112 waiting-only 在有效租约下必须照常发送，不得被误判为空着段");
  assert.ok(String(guards[0]!.messageId).startsWith(WAKE_PREFIX));
  assert.ok(guards[0]!.text.includes(WAIT_HEAD));
  assert.ok(guards[0]!.text.includes(injectedTitle), "需求标题含空着抬头/未归属字面量必须逐字节完整保留");
  assert.ok(guards[0]!.text.includes("请立即逐条处理"));
  const goal = h.goal();
  assert.equal(typeof goal.requirementWake?.remindedFingerprint, "string");
  assert.equal(goal.requirementWake?.remindedCount, 1);
  assert.equal(goal.requirementWake?.pending, undefined);
  const rt: any = (h.engine as any).runtimes.get(MAIN);
  assert.equal(rt.requirementWakeLeaseUntil, null, "纯 waiting 提醒绝不得登记租约延迟/压制");
});

// ---------------------------------------------------------------------------
// R126 r3：旧格式 pending 升级兼容 + 无活跃卡到期真实发出恢复
// ---------------------------------------------------------------------------

/** 模拟升级窗口：把 r2 新建 pending 的可选结构化字段删掉，恢复成 v0.7.0/r1 持久化的旧文档形状。 */
function asLegacyPendingGoal(goal: any): any {
  const clone = structuredClone(goal);
  const pending = clone.requirementWake?.pending;
  if (pending) {
    delete pending.hasEmptySegment;
    delete pending.hasWaitingSegment;
    delete pending.waitingOnlyText;
    delete pending.baseText;
  }
  return clone;
}

/** 以同一目标文档/时间线在 BASE 重启忠实假宿主，并写入有效租约（默认 60s）。 */
function restartWithLease(
  goal: any,
  timeline: any[],
  items: RequirementItem[],
  options: { busyChild?: boolean; lease?: unknown; askState?: unknown; askGuard?: boolean } = {},
): { host: R57FakeHost; h: Harness } {
  const host = new R57FakeHost({ start: BASE, autoDispatchQueue: false });
  installHosts(host, []);
  if (options.busyChild === true) host.addAgent(C1, { status: "running", labels: { requirement: "R83", "paseo.parent-agent-id": MAIN } });
  host.addAgent(MAIN, {
    status: "idle", provider: "claude", model: "m1", labels: {},
    metadata: {
      [GOAL_METADATA_KEY]: goal,
      [LEASE_KEY]: options.lease ?? validLease({ heartbeatAt: BASE, ttlMs: 60_000, leaseUntil: BASE + 60_000, seq: 1 }),
      ...(options.askState !== undefined ? { [ASK_WITHOUT_CARD_GUARD_STATE_KEY]: structuredClone(options.askState) } : {}),
    },
  });
  if (timeline.length > 0) host.setTimeline(MAIN, timeline);
  return { host, h: setup({ host, items, askGuard: options.askGuard }) };
}

/** R126 r4：真实产出旧专用混合 pending（R84 空着 + R85 waiting），剥回旧格式并按需覆写 attempts/deadline 后随重启夹具返回。 */
async function legacyDedicatedMixedFixture(turnId: string, pendingOverrides: Record<string, unknown> = {}): Promise<{ items: RequirementItem[]; legacyGoal: any; timeline: any[]; oldPending: any }> {
  const items = [
    req("R83", { title: "在跑的 R83", status: "in_progress", revision: 2 }),
    req("R84", { title: "空着的 R84", revision: 1 }),
    req("R85", { title: "待确认失联的 R85", status: "waiting", revision: 1 }),
  ];
  const source = setup({ autoDispatchQueue: false, items });
  addBusyChild(source, "R83");
  await flush();
  source.host.queueListError = new Error("queue list transport down");
  await runNormalMainTurn(source, turnId);
  const oldPending = source.goal().requirementWake?.pending;
  assert.ok(oldPending && String(oldPending.messageId).startsWith(WAKE_PREFIX));
  assert.ok(oldPending.text.includes(GUARD_HEAD) && oldPending.text.includes(WAIT_HEAD));
  const legacyGoal = asLegacyPendingGoal(source.goal());
  Object.assign(legacyGoal.requirementWake.pending, pendingOverrides);
  return { items, legacyGoal, timeline: structuredClone(source.host.timelines.get(MAIN) ?? []), oldPending: structuredClone(oldPending) };
}

test("R126 r3 旧专用纯空着 pending + 有效租约：重判无 waiting → 清 pending 不落 abandoned 不计已提醒，到期真实恢复空着提醒", async () => {
  const items = [req("R83", { title: "在跑的 R83", status: "in_progress", revision: 2 }), req("R84", { title: "空着的 R84", revision: 1 })];
  const source = setup({ autoDispatchQueue: false, items });
  addBusyChild(source, "R83");
  await flush();
  source.host.queueListError = new Error("queue list transport down");
  await runNormalMainTurn(source, "t-r3-legacy-empty");
  const oldPending = source.goal().requirementWake?.pending;
  assert.ok(oldPending && String(oldPending.messageId).startsWith(WAKE_PREFIX));
  assert.ok(oldPending.text.includes(GUARD_HEAD) && oldPending.text.includes("- R84"));
  const legacyGoal = asLegacyPendingGoal(source.goal());
  assert.equal(legacyGoal.requirementWake.pending.hasEmptySegment, undefined, "夹具确为缺 r2 字段的旧 pending");
  const { host, h } = restartWithLease(legacyGoal, structuredClone(source.host.timelines.get(MAIN) ?? []), items, { busyChild: true });
  await h.engine.startupScan();
  await flush();
  assert.equal(h.guardSends().length, 0);

  await h_fakeAdvance(host, 2_000);
  assert.equal(h.guardSends().length, 0, "旧专用纯空着 pending 在有效租约下绝不得照发旧全文");
  const afterYield = h.goal();
  assert.equal(afterYield.requirementWake?.pending, undefined, "重判无 waiting 后清旧 pending");
  assert.equal(afterYield.requirementWake?.remindedFingerprint, undefined, "不冒充已提醒");
  assert.equal(afterYield.requirementWake?.remindedCount, undefined, "不递增 remindedCount");
  assert.equal(afterYield.requirementWake?.abandonedFingerprint, undefined, "不落 abandoned 永久静默");
  const rt: any = (h.engine as any).runtimes.get(MAIN);
  assert.equal(rt.requirementWakeLeaseUntil, BASE + 60_000, "仍需租约暂缓时空着恢复到期重查必须保留");

  await h_fakeAdvance(host, 59_000);
  const guards = h.guardSends();
  assert.equal(guards.length, 1, "租约到期定时器必须真实发出空着恢复提醒");
  assert.ok(String(guards[0]!.messageId).startsWith(WAKE_PREFIX));
  assert.ok(guards[0]!.text.includes(GUARD_HEAD) && guards[0]!.text.includes("- R84"));
  assert.equal(h.goal().requirementWake?.remindedCount, 1);
  assert.equal(rt.requirementWakeLeaseUntil, null);
});

test("R126 r3 旧专用混合 pending + 有效租约：重判生成结构化 waitingOnlyText 原位更新并立即发出，沿用原编号/合并指纹", async () => {
  const items = [
    req("R83", { title: "在跑的 R83", status: "in_progress", revision: 2 }),
    req("R84", { title: "空着的 R84", revision: 1 }),
    req("R85", { title: "待确认失联的 R85", status: "waiting", revision: 1 }),
  ];
  const source = setup({ autoDispatchQueue: false, items });
  addBusyChild(source, "R83");
  await flush();
  source.host.queueListError = new Error("queue list transport down");
  await runNormalMainTurn(source, "t-r3-legacy-mixed");
  const oldPending = source.goal().requirementWake?.pending;
  assert.ok(oldPending && String(oldPending.messageId).startsWith(WAKE_PREFIX));
  assert.ok(oldPending.text.includes(GUARD_HEAD) && oldPending.text.includes(WAIT_HEAD) && oldPending.text.includes("- R84") && oldPending.text.includes("- R85"));
  const legacyGoal = asLegacyPendingGoal(source.goal());
  assert.equal(legacyGoal.requirementWake.pending.hasEmptySegment, undefined);
  assert.equal(legacyGoal.requirementWake.pending.waitingOnlyText, undefined);
  const { host, h } = restartWithLease(legacyGoal, structuredClone(source.host.timelines.get(MAIN) ?? []), items, { busyChild: true });
  await h.engine.startupScan();
  await flush();
  assert.equal(h.guardSends().length, 0);

  await h_fakeAdvance(host, 2_000);
  const guards = h.guardSends();
  assert.equal(guards.length, 1, "旧混合 pending 重判仍有 waiting 段：必须原位迁移并立即发出一次");
  assert.equal(guards[0]!.messageId, oldPending.messageId, "沿用原 pending messageId，不换号");
  assert.equal(guards[0]!.text.includes(WAIT_HEAD) && guards[0]!.text.includes("- R85") && guards[0]!.text.includes("请立即逐条处理"), true);
  assert.ok(!guards[0]!.text.includes(GUARD_HEAD), "等待-only 重判文本绝不含空着段");
  assert.ok(!guards[0]!.text.includes("- R84"), "空着需求 R84 不得漏进旧 pending 迁移后的正文");
  const after = h.goal();
  assert.equal(after.requirementWake?.pending, undefined);
  assert.equal(after.requirementWake?.remindedFingerprint, oldPending.fingerprint, "沿用原合并指纹确认送达");
  assert.equal(after.requirementWake?.remindedCount, 1);
  assert.equal(after.requirementWake?.abandonedFingerprint, undefined);
  assert.equal((h.engine as any).runtimes.get(MAIN).requirementWakeLeaseUntil, BASE + 60_000, "混合事实仍有空着 R84，租约暂缓继续保留");
});

test("R126 r3 旧专用纯 waiting pending + 有效租约：重判迁移后照常完整送达，不剥标题字面量、不登记租约延迟", async () => {
  const injectedTitle = "待确认【需求守卫 · 空着的需求请立即开工】另有运行中但未归属的子会话";
  const items = [
    req("R83", { title: "在跑的 R83", status: "in_progress", revision: 2 }),
    req("R85", { title: injectedTitle, status: "waiting", revision: 1 }),
  ];
  const source = setup({ autoDispatchQueue: false, items });
  addBusyChild(source, "R83");
  await flush();
  source.host.queueListError = new Error("queue list transport down");
  await runNormalMainTurn(source, "t-r3-legacy-waiting");
  const oldPending = source.goal().requirementWake?.pending;
  assert.ok(oldPending && String(oldPending.messageId).startsWith(WAKE_PREFIX));
  assert.ok(oldPending.text.includes(WAIT_HEAD) && oldPending.text.includes(injectedTitle));
  const legacyGoal = asLegacyPendingGoal(source.goal());
  assert.equal(legacyGoal.requirementWake.pending.hasEmptySegment, undefined);
  const { host, h } = restartWithLease(legacyGoal, structuredClone(source.host.timelines.get(MAIN) ?? []), items, { busyChild: true });
  await h.engine.startupScan();
  await flush();
  assert.equal(h.guardSends().length, 0);

  await h_fakeAdvance(host, 2_000);
  const guards = h.guardSends();
  assert.equal(guards.length, 1, "旧纯 waiting pending 在有效租约下照常送达一次");
  assert.equal(guards[0]!.messageId, oldPending.messageId, "沿用原编号");
  assert.equal(guards[0]!.text, oldPending.text, "重判迁移后 waiting-only 正文逐字节一致，标题字面量完整保留");
  const after = h.goal();
  assert.equal(after.requirementWake?.pending, undefined);
  assert.equal(after.requirementWake?.remindedFingerprint, oldPending.fingerprint);
  assert.equal(after.requirementWake?.remindedCount, 1);
  assert.equal(after.requirementWake?.abandonedFingerprint, undefined);
  assert.equal((h.engine as any).runtimes.get(MAIN).requirementWakeLeaseUntil, null, "纯 waiting 永不登记 leaseUntil 延迟");
});

test("R126 r3 旧普通续跑 pending 附加空着 + 有效租约：实时重判重建干净结构化 baseText，绝不含空着段且不冒领 remindedCount", async () => {
  const items = [req("R84", { title: "空着的 R84", revision: 1 })];
  const source = setup({ autoDispatchQueue: false, items });
  await flush();
  source.host.queueListError = new Error("queue list transport down");
  await runNormalMainTurn(source, "t-r3-legacy-attached");
  const sourceGoal = source.goal();
  const oldPending = sourceGoal.requirementWake?.pending;
  assert.ok(oldPending, "无租约普通续跑应先把附加提醒 pending 落盘");
  assert.ok(String(oldPending.messageId).startsWith("session-workbench:goal-continue:"), "旧普通续跑附加 pending（非专用 wake ID）");
  assert.ok(oldPending.text.includes(GUARD_HEAD) && oldPending.text.includes("- R84"));
  assert.ok(String(sourceGoal.continuationIntent?.text).includes(GUARD_HEAD), "旧待发续跑正文含空着附加全文");
  const legacyGoal = asLegacyPendingGoal(sourceGoal);
  delete legacyGoal.continuationIntent.lookupOnly;
  assert.equal(legacyGoal.requirementWake.pending.hasEmptySegment, undefined);
  assert.equal(legacyGoal.requirementWake.pending.baseText, undefined);
  const { host, h } = restartWithLease(legacyGoal, structuredClone(source.host.timelines.get(MAIN) ?? []), items, { busyChild: false });
  await h.engine.startupScan();
  await flush();
  assert.equal(h.sends().length, 0, "启动时旧 pending 未到退避重试时刻不提前发送");
  await h_fakeAdvance(host, 2_000);
  const continuations = h.sends().filter(call => call.text.includes("【目标模式续跑"));
  assert.equal(continuations.length, 1, "升级后普通续跑本体必须照常发出");
  assert.equal(continuations[0]!.messageId, oldPending.messageId, "沿用旧 continuationIntent.messageId");
  assert.ok(continuations[0]!.text.includes("【目标模式续跑"));
  assert.ok(!continuations[0]!.text.includes(GUARD_HEAD), "重建后的续跑正文绝不含旧空着段");
  assert.ok(!continuations[0]!.text.includes("请立即开工：用 create_agent"), "不得携带空着开工指引");
  const after = h.goal();
  assert.equal(after.continuationCount, 1, "纯净的普通续跑照常计数");
  assert.equal(after.requirementWake?.pending, undefined, "无 waiting 的旧附加 pending 发送前已迁移移除");
  assert.equal(after.requirementWake?.remindedCount, undefined, "被抑制的空着段绝不冒领 remindedCount");
  assert.equal(after.requirementWake?.remindedFingerprint, undefined);
  assert.equal(after.requirementWake?.abandonedFingerprint, undefined);
});

test("R126 r3 旧专用 pending 迁移遇重判失败（decision===null）：保守暂缓不盲发旧全文，恢复读取后才释放", async () => {
  const items = [req("R83", { title: "在跑的 R83", status: "in_progress", revision: 2 }), req("R84", { title: "空着的 R84", revision: 1 })];
  const source = setup({ autoDispatchQueue: false, items });
  addBusyChild(source, "R83");
  await flush();
  source.host.queueListError = new Error("queue list transport down");
  await runNormalMainTurn(source, "t-r3-legacy-readfail");
  const oldPending = source.goal().requirementWake?.pending;
  assert.ok(oldPending);
  const legacyGoal = asLegacyPendingGoal(source.goal());
  const { host, h } = restartWithLease(legacyGoal, structuredClone(source.host.timelines.get(MAIN) ?? []), items, { busyChild: true });
  h.state.openError = new Error("requirement store offline during upgrade");
  await h.engine.startupScan();
  await flush();
  await h_fakeAdvance(host, 2_000);
  assert.equal(h.guardSends().length, 0, "重判失败时旧空着 pending 必须保守暂缓，绝不盲发旧全文");
  const pendingAfter = h.goal().requirementWake?.pending;
  assert.ok(pendingAfter && pendingAfter.messageId === oldPending.messageId, "暂缓期间保留原 pending 以便恢复后迁移");
  assert.equal(h.goal().requirementWake?.remindedCount, undefined);
  const rt: any = (h.engine as any).runtimes.get(MAIN);
  assert.equal(rt.requirementWakeLeaseUntil, BASE + 60_000, "暂缓仍保留有效租约到期重查");

  h.state.openError = null;
  await h.engine.onChoicesChanged(MAIN);
  await flush();
  assert.equal(h.guardSends().length, 0, "恢复读取后重判为纯空着仍让位，不发送");
  assert.equal(h.goal().requirementWake?.pending, undefined, "恢复读取后纯空着旧 pending 被清理");
  assert.equal(h.goal().requirementWake?.remindedCount, undefined);
  assert.equal(h.goal().requirementWake?.abandonedFingerprint, undefined);
  assert.equal(rt.requirementWakeLeaseUntil, BASE + 60_000);
});

test("R126 r3 sendGoal 最终闸门：active lease 下 legacy 未知段元数据（carriesEmptySegment undefined）fail-closed 拒绝盲发", async () => {
  const h = setup({ autoDispatchQueue: false, items: [req("R84", { title: "空着的 R84", revision: 1 })] });
  h.host.metadata(MAIN)[LEASE_KEY] = validLease();
  await flush();
  const legacyMessageId = `${WAKE_PREFIX}${MAIN}:legacy-unknown:gate`;
  const accepted = await (h.engine as any).sendGoal(
    MAIN, `${GUARD_HEAD}\n- R84 旧格式空着全文`, "goal-requirement-wake", "rw-legacy", legacyMessageId,
    { carriesEmptySegment: undefined },
  );
  assert.equal(accepted, false, "租约有效时未知/未迁移 legacy 载荷绝不得由最终闸门放行");
  assert.equal(h.sends().length, 0, "旧全文零出站");
  const rt: any = (h.engine as any).runtimes.get(MAIN);
  assert.equal(rt.requirementWakeLeaseUntil, BASE + 60_000, "拒绝时登记租约到期唤醒");
  assert.equal(rt.leaseBlockedGuardMessageId, legacyMessageId, "标记被闸门拦下，上层不记失败并可重判迁移");
});

test("R126 r3 必修-1 路径A（无活跃卡 + waiting_children）：+30s 中间 running/main_not_settled 保留租约，+45s 回 idle，+61.5s 租约到期真实发出 1 条专用空着恢复提醒", async () => {
  const items = [req("R83", { title: "在跑的 R83", status: "in_progress", revision: 2 }), req("R84", { title: "空着的 R84", revision: 1 })];
  const h = setup({ autoDispatchQueue: false, items });
  addBusyChild(h, "R83");
  h.host.metadata(MAIN)[LEASE_KEY] = validLease({ heartbeatAt: BASE, ttlMs: 60_000, leaseUntil: BASE + 60_000, seq: 1 });
  await flush();
  await runNormalMainTurn(h, "t-r3-path-a-start");
  assert.equal(h.guardSends().length, 0, "租约内不提醒");
  const rt: any = (h.engine as any).runtimes.get(MAIN);
  assert.equal(rt.requirementWakeLeaseUntil, BASE + 60_000);

  await h_fakeAdvance(h.host, 30_000);
  assert.equal(h.host.clock.now(), BASE + 30_000);
  assert.equal(h.guardSends().length, 0);
  // +30s：主控短暂 running，触发一次真实的 turn.before/reconcile（main_not_settled 中间态）。
  const agent = h.host.agents.get(MAIN)!;
  agent.status = "running";
  agent.attentionReason = null;
  // 忠实模拟一个真实的短暂主控回合：宿主时间线包含本回合 user/assistant，而不是凭空只改 status。
  h.host.pushEntries(MAIN, [
    { turnId: "t-r3-path-a-mid", seqStart: 3, item: { type: "user_message", text: "继续推进需求", messageId: "u-t-r3-path-a-mid", clientMessageId: "u-t-r3-path-a-mid", source: "user" } },
    { turnId: "t-r3-path-a-mid", seqStart: 4, item: { type: "assistant_message", text: "短暂处理完成", messageId: "a-t-r3-path-a-mid", clientMessageId: "a-t-r3-path-a-mid" } },
  ]);
  await h.engine.onTurnBefore({ agent: { id: MAIN, provider: "claude" }, turnId: "t-r3-path-a-mid" });
  await flush();
  assert.equal(rt.requirementWakeLeaseUntil, BASE + 60_000, "+30s running/main_not_settled 中间 reconcile 必须保留 leaseUntil");
  assert.equal(h.guardSends().length, 0, "主控忙时不抢发");

  await h_fakeAdvance(h.host, 15_000);
  assert.equal(h.host.clock.now(), BASE + 45_000);
  agent.status = "idle";
  agent.attentionReason = "finished";
  await h.engine.onTurnAfter({ agent: { id: MAIN, provider: "claude" }, turnId: "t-r3-path-a-mid", outcome: { kind: "completed" } });
  await flush();
  assert.equal(rt.requirementWakeLeaseUntil, BASE + 60_000, "+45s 回到 idle 且仍在租约内：保留到期唤醒继续暂缓");
  assert.equal(h.guardSends().length, 0, "租约内暂缓不发送");

  await h_fakeAdvance(h.host, 16_500);
  assert.equal(h.host.clock.now(), BASE + 61_500);
  const guards = h.guardSends();
  assert.equal(guards.length, 1, "+61.5s 租约到期定时器必须真实发出 1 条专用空着恢复提醒（不是只留 timer）");
  assert.ok(String(guards[0]!.messageId).startsWith(WAKE_PREFIX));
  assert.ok(guards[0]!.text.includes(GUARD_HEAD) && guards[0]!.text.includes("- R84"));
  assert.equal(h.goal().requirementWake?.remindedCount, 1, "恢复提醒真实送达并计数");
  assert.equal(rt.requirementWakeLeaseUntil, null, "租约过期后不再登记延迟");
});

test("R126 r3 必修-1 路径B（无活跃卡 + 普通续跑）：+30s 确认窗保留租约，+40s 入队续跑真实执行完成并进入等待子会话，+61.5s 到期真实发出含空着段恢复提醒", async () => {
  const items = [req("R83", { title: "在跑的 R83", status: "in_progress", revision: 2 }), req("R84", { title: "空着的 R84", revision: 1 })];
  const h = setup({ autoDispatchQueue: false, items });
  h.host.metadata(MAIN)[LEASE_KEY] = validLease({ heartbeatAt: BASE, ttlMs: 60_000, leaseUntil: BASE + 60_000, seq: 1 });
  await flush();
  await runNormalMainTurn(h, "t-r3-path-b-start");
  assert.equal(h.guardSends().length, 0);
  const continuationsAtStart = h.sends().filter(call => call.text.includes("【目标模式续跑"));
  assert.equal(continuationsAtStart.length, 1, "T=0 有效租约下普通续跑剥离空着段后真实入队");
  assert.ok(!continuationsAtStart[0]!.text.includes(GUARD_HEAD));
  assert.ok(h.goal().continuationIntent?.sentAt !== undefined, "普通续跑排队等待宿主执行");
  const rt: any = (h.engine as any).runtimes.get(MAIN);
  assert.equal(rt.requirementWakeLeaseUntil, BASE + 60_000);

  await h_fakeAdvance(h.host, 30_000);
  assert.equal(h.host.clock.now(), BASE + 30_000);
  assert.equal(h.guardSends().length, 0, "+30s 确认窗中间态 main_not_settled 不抢发");
  assert.equal(rt.requirementWakeLeaseUntil, BASE + 60_000, "+30s 中间 reconcile 必须保留租约唤醒");

  await h_fakeAdvance(h.host, 10_000);
  assert.equal(h.host.clock.now(), BASE + 40_000);
  // +40s：R83 的在跑子会话 C1 成为等待子会话；宿主真正消费排队的普通续跑并正常完成该回合。
  addBusyChild(h, "R83");
  const dispatched = await h.host.dispatchQueued(MAIN);
  assert.equal(dispatched, true, "宿主实际投递排队的普通续跑");
  await flush();
  const hostTurnId = await h.host.finishTurn(MAIN, { kind: "completed" });
  assert.ok(hostTurnId && hostTurnId.startsWith("host-turn-"), "普通续跑真实执行完成一个宿主回合");
  await flush();
  const afterTurn = h.goal();
  assert.equal(afterTurn.continuationIntent, undefined, "turn.after 已消费并清掉 continuationIntent");
  assert.equal(afterTurn.requirementWake?.remindedFingerprint, undefined, "等待子会话期间仍处租约让位，不计数");
  assert.equal(h.guardSends().length, 0, "+40s 完成时尚在租约内，暂缓不抢发");
  assert.equal(rt.requirementWakeLeaseUntil, BASE + 60_000, "等待子会话 + 仍在租约内继续保留到期唤醒");
  const sentAtStart = h.sends().filter(call => call.text.includes("【目标模式续跑")).length;
  assert.equal(sentAtStart, 1, "等待子会话期间不得再发新的普通续跑");

  await h_fakeAdvance(h.host, 21_500);
  assert.equal(h.host.clock.now(), BASE + 61_500);
  const guards = h.guardSends();
  assert.equal(guards.length, 1, "+61.5s 租约到期必须真实发出 1 条含空着段的恢复提醒");
  assert.ok(String(guards[0]!.messageId).startsWith(WAKE_PREFIX));
  assert.ok(guards[0]!.text.includes(GUARD_HEAD) && guards[0]!.text.includes("- R84"));
  assert.equal(h.goal().requirementWake?.remindedCount, 1);
  assert.equal(rt.requirementWakeLeaseUntil, null);
});

test("R126 r3 必修-1 路径C（到期瞬间仍 main_not_settled）：+61s 租约到期不插队不误发，+70s 排队消息真实执行完成回到 settled 立即补发空着恢复提醒绝不丢失", async () => {
  const items = [req("R84", { title: "空着的 R84", revision: 1 })];
  const h = setup({ autoDispatchQueue: false, items });
  h.host.metadata(MAIN)[LEASE_KEY] = validLease({ heartbeatAt: BASE, ttlMs: 60_000, leaseUntil: BASE + 60_000, seq: 1 });
  await flush();
  await runNormalMainTurn(h, "t-r3-path-c-start");
  const continuations = h.sends().filter(call => call.text.includes("【目标模式续跑"));
  assert.equal(continuations.length, 1);
  assert.ok(!continuations[0]!.text.includes(GUARD_HEAD));
  assert.equal(h.guardSends().length, 0);
  const rt: any = (h.engine as any).runtimes.get(MAIN);
  assert.equal(rt.requirementWakeLeaseUntil, BASE + 60_000);

  await h.host.clock.advance(61_000, 250);
  await flush();
  assert.equal(h.host.clock.now(), BASE + 61_000);
  assert.ok(h.goal().continuationIntent?.sentAt !== undefined, "到期瞬间排队消息仍未执行（continuationIntent.sentAt 仍在）");
  assert.equal(h.guardSends().length, 0, "到期瞬间 main_not_settled 不插队不误发");
  assert.equal(rt.requirementWakeLeaseUntil, null, "租约已过期清掉延迟登记");

  await h_fakeAdvance(h.host, 9_000);
  assert.equal(h.host.clock.now(), BASE + 70_000);
  assert.equal(h.guardSends().length, 0, "主控未 settle 前仍不误发");
  const dispatched = await h.host.dispatchQueued(MAIN);
  assert.equal(dispatched, true, "+70s 宿主实际执行排队的普通续跑");
  await flush();
  const nextTurn = await h.host.finishTurn(MAIN, { kind: "completed" });
  assert.ok(nextTurn && nextTurn.startsWith("host-turn-"));
  await flush();
  const guards = h.guardSends();
  assert.equal(guards.length, 1, "+70s 主控 settle 后必须立即补发空着恢复提醒，绝不丢失");
  const recoveredId = String(guards[0]!.messageId);
  assert.ok(recoveredId.startsWith(WAKE_PREFIX) || recoveredId.startsWith("session-workbench:goal-continue:"), "恢复提醒可以是专用提醒或普通续跑携带空着段");
  assert.ok(guards[0]!.text.includes(GUARD_HEAD) && guards[0]!.text.includes("- R84"));
  assert.equal(h.goal().requirementWake?.remindedCount, 1);
  assert.equal(h.host.clock.now(), BASE + 70_000);
});

// ---------------------------------------------------------------------------
// R126 r4 最终封箱：过期/超限旧专用 pending 必须完整通过统一门控
// ---------------------------------------------------------------------------

test("R126 r4 门控①：旧专用混合 pending attempts=6 + 有效租约、重启时主控 running → 不抢发不计数保留 pending+leaseUntil；空闲后正常迁移发出", async () => {
  const fixture = await legacyDedicatedMixedFixture("t-r4-gate-running", { attempts: 6 });
  const { host, h } = restartWithLease(fixture.legacyGoal, fixture.timeline, fixture.items, { busyChild: true });
  h.host.agents.get(MAIN)!.status = "running";
  await h.engine.startupScan();
  await flush();
  assert.equal(h.guardSends().length, 0, "主控 running 时超限旧混合 pending 绝不抢发 waiting-only");
  const held = h.goal();
  assert.equal(held.requirementWake?.pending?.messageId, fixture.oldPending.messageId, "未 settled 期间保留原 pending");
  assert.equal(held.requirementWake?.pending?.attempts, 6);
  assert.equal(held.requirementWake?.pending?.hasEmptySegment, undefined, "保留为待迁移旧格式，不提前原位迁移");
  assert.equal(held.requirementWake?.remindedFingerprint, undefined, "绝不计数/写已提醒指纹");
  assert.equal(held.requirementWake?.remindedCount, undefined);
  assert.equal(held.requirementWake?.abandonedFingerprint, undefined);
  const rt: any = (h.engine as any).runtimes.get(MAIN);
  assert.equal(rt.requirementWakeLeaseUntil, BASE + 60_000, "主控未 settled 保留有效 leaseUntil 待事件驱动再评估");

  // 主控回到 idle 后同一旧 pending 仍可按实时重判迁移并正常发出一次 waiting-only（不是丢弃/超限放弃）。
  h.host.agents.get(MAIN)!.status = "idle";
  h.host.agents.get(MAIN)!.attentionReason = "finished";
  await h.engine.onChoicesChanged(MAIN);
  await flush();
  const guards = h.guardSends();
  assert.equal(guards.length, 1, "空闲后超限旧混合 pending 仍应正常迁移发出一次");
  assert.equal(guards[0]!.messageId, fixture.oldPending.messageId, "沿用原 pending messageId");
  assert.ok(guards[0]!.text.includes(WAIT_HEAD) && guards[0]!.text.includes("- R85"));
  assert.ok(!guards[0]!.text.includes(GUARD_HEAD) && !guards[0]!.text.includes("- R84"));
  const after = h.goal();
  assert.equal(after.requirementWake?.pending, undefined);
  assert.equal(after.requirementWake?.remindedFingerprint, fixture.oldPending.fingerprint);
  assert.equal(after.requirementWake?.remindedCount, 1);
});

test("R126 r4 门控②：旧专用混合 pending attempts=6 + 有效租约、目标 obstruction user_stopped → 绝不发送/不计数，直接清 pending", async () => {
  const fixture = await legacyDedicatedMixedFixture("t-r4-gate-stopped", { attempts: 6 });
  const { h } = restartWithLease(fixture.legacyGoal, fixture.timeline, fixture.items, { busyChild: true });
  h.host.metadata(MAIN)[GOAL_METADATA_KEY].obstruction = { reason: "user_stopped", since: BASE };
  await h.engine.startupScan();
  await flush();
  assert.equal(h.guardSends().length, 0, "用户已停止：旧混合 pending 即使 attempts=6 且有租约也绝不发送");
  const after = h.goal();
  assert.equal(after.requirementWake?.pending, undefined, "按既有非活跃规则清理 pending");
  assert.equal(after.requirementWake?.remindedFingerprint, undefined);
  assert.equal(after.requirementWake?.remindedCount, undefined);
  assert.equal(after.requirementWake?.abandonedFingerprint, undefined, "非活跃清理不落 abandoned");
  const rt: any = (h.engine as any).runtimes.get(MAIN);
  assert.equal(rt.requirementWakeLeaseUntil, null, "非活跃目标清租约");
  await h.engine.onChoicesChanged(MAIN);
  await flush();
  assert.equal(h.guardSends().length, 0, "后续事件也不得复活已停止目标的旧提醒");
  assert.equal(h.goal().requirementWake?.remindedCount, undefined);
});

test("R126 r4 门控③：旧专用混合 pending attempts=6 + 有效租约、主控 idle 但已有更新未处理真实用户消息 yield_user → 绝不发送/不计数，让位清理", async () => {
  const fixture = await legacyDedicatedMixedFixture("t-r4-gate-yield", { attempts: 6 });
  const newerTimeline = structuredClone(fixture.timeline);
  newerTimeline.push({
    turnId: "t-r4-newer-real-user",
    seqStart: 3,
    item: { type: "user_message", text: "用户刚刚发来的更新真实消息", messageId: "u-r4-newer-real-user", clientMessageId: "u-r4-newer-real-user", source: "user" },
  });
  const { h } = restartWithLease(fixture.legacyGoal, newerTimeline, fixture.items, { busyChild: true });
  await h.engine.startupScan();
  await flush();
  assert.equal(h.guardSends().length, 0, "yield_user 让位：旧混合 pending 即使 attempts=6 且有租约也绝不发送 waiting-only");
  const after = h.goal();
  assert.equal(after.requirementWake?.pending, undefined, "让位真实用户消息：撤回/清理旧 pending");
  assert.equal(after.requirementWake?.remindedFingerprint, undefined, "不写已提醒指纹");
  assert.equal(after.requirementWake?.remindedCount, undefined, "不递增 remindedCount");
  assert.equal(after.requirementWake?.abandonedFingerprint, undefined, "让位不是放弃");
  await h.engine.onChoicesChanged(MAIN);
  await flush();
  assert.equal(h.guardSends().length, 0, "未处理真实用户消息仍在时重复 reconcile 仍不发送");
  assert.equal(h.goal().requirementWake?.remindedCount, undefined);
});

test("R126 r4 门控④（deadline 边界）：旧专用混合 pending attempts=1 但已超过 deadline + 有效租约、主控 running → 不抢发不计数保留；空闲后正常迁移发出", async () => {
  const fixture = await legacyDedicatedMixedFixture("t-r4-gate-deadline", { attempts: 1, lastAttemptAt: BASE, deadline: BASE - 1 });
  const { h } = restartWithLease(fixture.legacyGoal, fixture.timeline, fixture.items, { busyChild: true });
  h.host.agents.get(MAIN)!.status = "running";
  await h.engine.startupScan();
  await flush();
  assert.equal(h.guardSends().length, 0, "旧 pending 已过 deadline 且主控 running：仍不得抢发");
  const held = h.goal();
  assert.equal(held.requirementWake?.pending?.messageId, fixture.oldPending.messageId);
  assert.equal(held.requirementWake?.pending?.hasEmptySegment, undefined);
  assert.equal(held.requirementWake?.remindedCount, undefined);
  assert.equal((h.engine as any).runtimes.get(MAIN).requirementWakeLeaseUntil, BASE + 60_000);

  h.host.agents.get(MAIN)!.status = "idle";
  h.host.agents.get(MAIN)!.attentionReason = "finished";
  await h.engine.onChoicesChanged(MAIN);
  await flush();
  const guards = h.guardSends();
  assert.equal(guards.length, 1, "空闲后已过期旧混合 pending 仍按有效租约实时重判迁移发出一次");
  assert.equal(guards[0]!.messageId, fixture.oldPending.messageId);
  assert.ok(guards[0]!.text.includes(WAIT_HEAD) && guards[0]!.text.includes("- R85"));
  assert.ok(!guards[0]!.text.includes(GUARD_HEAD) && !guards[0]!.text.includes("- R84"));
  assert.equal(h.goal().requirementWake?.remindedCount, 1);
});

test("R126 r4 门控⑤（纯空着保底）：旧专用纯空着 pending attempts=6 + 有效租约、主控 running → 不发旧全文/不计数/不落 abandoned，安全清理 pending 并保留 leaseUntil 到期真实恢复", async () => {
  const items = [req("R83", { title: "在跑的 R83", status: "in_progress", revision: 2 }), req("R84", { title: "空着的 R84", revision: 1 })];
  const source = setup({ autoDispatchQueue: false, items });
  addBusyChild(source, "R83");
  await flush();
  source.host.queueListError = new Error("queue list transport down");
  await runNormalMainTurn(source, "t-r4-gate-pure-empty");
  const oldPending = source.goal().requirementWake?.pending;
  assert.ok(oldPending && String(oldPending.messageId).startsWith(WAKE_PREFIX));
  assert.ok(oldPending.text.includes(GUARD_HEAD) && oldPending.text.includes("- R84"));
  const legacyGoal = asLegacyPendingGoal(source.goal());
  legacyGoal.requirementWake.pending.attempts = 6;
  const { host, h } = restartWithLease(legacyGoal, structuredClone(source.host.timelines.get(MAIN) ?? []), items, { busyChild: true });
  h.host.agents.get(MAIN)!.status = "running";
  await h.engine.startupScan();
  await flush();
  assert.equal(h.guardSends().length, 0, "running 下旧纯空着绝不发旧全文");
  const cleared = h.goal();
  assert.equal(cleared.requirementWake?.pending, undefined, "实时确认无 waiting 的旧纯空着在 running 下可安全清理");
  assert.equal(cleared.requirementWake?.remindedFingerprint, undefined);
  assert.equal(cleared.requirementWake?.remindedCount, undefined);
  assert.equal(cleared.requirementWake?.abandonedFingerprint, undefined, "不落 abandoned 永久静默");
  const rt: any = (h.engine as any).runtimes.get(MAIN);
  assert.equal(rt.requirementWakeLeaseUntil, BASE + 60_000, "纯空着清理仍保留有效 leaseUntil 到期重查");

  h.host.agents.get(MAIN)!.status = "idle";
  h.host.agents.get(MAIN)!.attentionReason = "finished";
  await h_fakeAdvance(host, 61_000);
  const guards = h.guardSends();
  assert.equal(guards.length, 1, "租约到期后必须真实恢复空着提醒，绝不因超限清理而永久漏发");
  assert.ok(String(guards[0]!.messageId).startsWith(WAKE_PREFIX));
  assert.ok(guards[0]!.text.includes(GUARD_HEAD) && guards[0]!.text.includes("- R84"));
  assert.equal(h.goal().requirementWake?.remindedCount, 1);
});

// ---------------------------------------------------------------------------
// R126 r6：专用 pending 的 R125 merged ask 恢复/降级交棒（真实 GoalEngine + R125 outbox）
// ---------------------------------------------------------------------------

interface DedicatedAskFixture {
  items: RequirementItem[];
  goal: any;
  timeline: any[];
  askState: any;
  oldPending: any;
  dedupeKey: string;
}

/** 在无租约环境真实跑出 R112 专用提醒 pending，R125 协调把 ask 自检段并入 pending.text 并在 ask state 记 mode="merged"。 */
async function makeDedicatedAskFixture(turnId: string, kind: "empty" | "mixed"): Promise<DedicatedAskFixture> {
  const items = [
    req("R83", { title: "在跑的 R83", status: "in_progress", revision: 2 }),
    req("R84", { title: "空着的 R84", revision: 1 }),
    ...(kind === "mixed" ? [req("R85", { title: "待确认失联的 R85", status: "waiting", revision: 1 })] : []),
  ];
  const source = setup({ autoDispatchQueue: false, items, askGuard: true });
  addBusyChild(source, "R83");
  await flush();
  source.host.queueListError = new Error("queue list transport down");
  await runNormalMainTurn(source, turnId);
  const goal = source.goal();
  const pending = goal.requirementWake?.pending;
  assert.ok(pending && String(pending.messageId).startsWith(WAKE_PREFIX), "源夹具必须先落盘真实 R112 专用 pending");
  assert.ok(pending.text.includes(GUARD_HEAD) && pending.text.includes("- R84"));
  assert.ok(pending.text.includes(ASK_GUIDANCE), "R125 已把 ask 自检段并入专用 pending.text");
  if (kind === "mixed") assert.ok(pending.text.includes(WAIT_HEAD) && pending.text.includes("- R85"));
  const askState = readAskGuardState(source.host.metadata(MAIN));
  assert.ok(askState.pending);
  assert.equal(askState.pending.mode, "merged", "源夹具 ask state 必须为 merged");
  assert.equal(askState.pending.messageId, pending.messageId, "ask state 与专用 pending 绑定同一 messageId");
  assert.equal(askState.pending.text, ASK_GUIDANCE, "ask state 只保存自检段正文");
  return {
    items,
    goal: structuredClone(goal),
    timeline: structuredClone(source.host.timelines.get(MAIN) ?? []),
    askState: structuredClone(askState),
    oldPending: structuredClone(pending),
    dedupeKey: askState.pending.dedupeKey,
  };
}

/** 重启忠实假宿主并写入有效 60s 租约；可按场景构造结构化/旧格式、attempts、running、paused、stopped、新真实用户消息。 */
function restartAskFixture(
  fixture: DedicatedAskFixture,
  options: { form: "structured" | "legacy"; attempts?: number; status?: string; paused?: boolean; stopped?: boolean; newerUser?: boolean },
): { host: R57FakeHost; h: Harness } {
  const goal = options.form === "legacy" ? asLegacyPendingGoal(fixture.goal) : structuredClone(fixture.goal);
  if (options.attempts !== undefined) goal.requirementWake.pending.attempts = options.attempts;
  if (options.paused === true) goal.paused = true;
  if (options.stopped === true) goal.obstruction = { reason: "user_stopped", since: BASE };
  const timeline = structuredClone(fixture.timeline);
  if (options.newerUser === true) {
    timeline.push({
      turnId: "t-r6-newer-real-user",
      seqStart: 10,
      item: { type: "user_message", text: "用户刚刚发来的更新真实消息", messageId: "u-r6-newer-real-user", clientMessageId: "u-r6-newer-real-user", source: "user" },
    });
  }
  const { host, h } = restartWithLease(goal, timeline, fixture.items, { busyChild: true, askState: fixture.askState, askGuard: true });
  if (options.status !== undefined) host.agents.get(MAIN)!.status = options.status;
  return { host, h };
}

function askGuardSendsOf(h: Harness): any[] {
  return h.host.sendCalls.filter(call => call.agentId === MAIN && String(call.messageId).startsWith(ASK_WAKE_PREFIX));
}

function carrierSendsOf(h: Harness, oldMessageId: string): any[] {
  return h.host.sendCalls.filter(call => call.agentId === MAIN && String(call.messageId) === oldMessageId);
}

function assertAskCarrierAbandoned(h: Harness, dedupeKey: string): void {
  const state = readAskGuardState(h.host.metadata(MAIN));
  assert.equal(state.pending, undefined, "失效清理后 ask pending 必须已清理");
  assert.ok(!state.reminded.some(entry => entry.key === dedupeKey), "失效清理绝不假记 ask reminded");
  assert.ok((state.abandoned ?? []).some(entry => entry.key === dedupeKey), "暂停/停止/新用户消息失效时按既有规则 abandonAskCarrier");
}

function assertAskCarrierDelivered(h: Harness, dedupeKey: string): void {
  const state = readAskGuardState(h.host.metadata(MAIN));
  assert.equal(state.pending, undefined, "ask 送达后 pending 清空");
  assert.ok(state.reminded.some(entry => entry.key === dedupeKey), "ask 必须真实送达后才记 reminded");
  assert.ok(!(state.abandoned ?? []).some(entry => entry.key === dedupeKey), "已送达 ask 不得同时 abandoned");
}

test("R126 r6 纯空着结构化 pending + merged ask：有效租约让位不假记 R112 已提醒，ask 降级为独立 askGuardWake 真实发出且不增 R112 计数", async () => {
  const f = await makeDedicatedAskFixture("t-r6-s-empty", "empty");
  assert.equal(f.oldPending.hasEmptySegment, true, "夹具为结构化纯空着专用 pending");
  const { h } = restartAskFixture(f, { form: "structured", attempts: 6 });
  await h.engine.startupScan();
  await flush();
  const asks = askGuardSendsOf(h);
  assert.equal(asks.length, 1, "有效租约仅让位空着段：绑定的未送达 merged ask 必须降级为独立 askGuardWake 发出");
  assert.equal(asks[0]!.text, ASK_GUIDANCE, "独立 ask 正文仅为自检段");
  assert.notEqual(asks[0]!.messageId, f.oldPending.messageId, "降级独立 ask 使用独立身份命名空间");
  assert.equal(carrierSendsOf(h, f.oldPending.messageId).length, 0, "旧 R112 专用载体绝不带空着段出站");
  const goal = h.goal();
  assert.equal(goal.requirementWake?.pending, undefined);
  assert.equal(goal.requirementWake?.remindedFingerprint, undefined, "绝不假记 R112 remindedFingerprint");
  assert.equal(goal.requirementWake?.remindedCount, undefined, "独立 ask 不触发 R112 remindedCount");
  assert.equal(goal.requirementWake?.abandonedFingerprint, undefined);
  assertAskCarrierDelivered(h, f.dedupeKey);
  const rt: any = (h.engine as any).runtimes.get(MAIN);
  assert.equal(rt.requirementWakeLeaseUntil, BASE + 60_000, "租约让位仍正确登记 leaseUntil 供到期恢复空着段");
});

test("R126 r6 纯空着结构化 pending + merged ask：主控 running 时转为独立 ask pending 暂不抢发，settled 后立即发送且不假记 R112", async () => {
  const f = await makeDedicatedAskFixture("t-r6-s-empty-running", "empty");
  const { h } = restartAskFixture(f, { form: "structured", attempts: 6, status: "running" });
  await h.engine.startupScan();
  await flush();
  assert.equal(h.host.sendCalls.filter(call => call.agentId === MAIN).length, 0, "running 未 settled：独立 ask 也绝不抢发");
  assert.equal(h.goal().requirementWake?.pending, undefined, "纯空着旧载体可安全清理");
  assert.equal(h.goal().requirementWake?.remindedCount, undefined, "不计数");
  const pendingAsk = readAskGuardState(h.host.metadata(MAIN)).pending;
  assert.ok(pendingAsk, "未送达 ask 必须保留");
  assert.equal(pendingAsk.mode, "standalone", "已降级为独立 ask pending");
  assert.ok(String(pendingAsk.messageId).startsWith(ASK_WAKE_PREFIX));
  assert.equal(pendingAsk.text, ASK_GUIDANCE);
  assert.ok(!readAskGuardState(h.host.metadata(MAIN)).reminded.some(entry => entry.key === f.dedupeKey), "暂存期间绝不假记送达");
  const rt: any = (h.engine as any).runtimes.get(MAIN);
  assert.equal(rt.requirementWakeLeaseUntil, BASE + 60_000, "租约登记保留");

  h.host.agents.get(MAIN)!.status = "idle";
  h.host.agents.get(MAIN)!.attentionReason = "finished";
  await (h.engine as any).settleAskAfterTurn(MAIN);
  await flush();
  const asks = askGuardSendsOf(h);
  assert.equal(asks.length, 1, "settled 后独立 ask 必须真实发送");
  assert.equal(asks[0]!.messageId, pendingAsk.messageId, "独立 pending 沿用同一 messageId");
  assert.equal(h.goal().requirementWake?.remindedCount, undefined, "独立 ask 仍不触发 R112 计数");
  assertAskCarrierDelivered(h, f.dedupeKey);
});

test("R126 r6 纯空着结构化 pending + merged ask 门控边界：paused/user_stopped/新未处理用户消息使提醒失效时正常 abandonAskCarrier，不降级不发送", async () => {
  for (const mode of ["paused", "stopped", "newerUser"] as const) {
    const f = await makeDedicatedAskFixture(`t-r6-s-gate-${mode}`, "empty");
    const { h } = restartAskFixture(f, {
      form: "structured", attempts: 6,
      paused: mode === "paused", stopped: mode === "stopped", newerUser: mode === "newerUser",
    });
    await h.engine.startupScan();
    await flush();
    assert.equal(h.host.sendCalls.filter(call => call.agentId === MAIN).length, 0, `${mode}：失效提醒绝不发送独立 ask`);
    assert.equal(h.goal().requirementWake?.pending, undefined, `${mode}：清 pending`);
    assert.equal(h.goal().requirementWake?.remindedCount, undefined);
    assertAskCarrierAbandoned(h, f.dedupeKey);
  }
});

test("R126 r6 纯空着旧格式 pending + merged ask：有效租约重判让位时 ask 降级独立发出，不落 abandoned/不假记 R112", async () => {
  const f = await makeDedicatedAskFixture("t-r6-l-empty", "empty");
  const { h } = restartAskFixture(f, { form: "legacy", attempts: 6 });
  await h.engine.startupScan();
  await flush();
  const asks = askGuardSendsOf(h);
  assert.equal(asks.length, 1, "旧格式纯空着被租约让位时绑定的 ask 必须独立发出");
  assert.equal(asks[0]!.text, ASK_GUIDANCE);
  assert.ok(String(asks[0]!.messageId).startsWith(ASK_WAKE_PREFIX));
  assert.equal(carrierSendsOf(h, f.oldPending.messageId).length, 0, "旧空着全文绝不出站");
  const goal = h.goal();
  assert.equal(goal.requirementWake?.pending, undefined);
  assert.equal(goal.requirementWake?.remindedFingerprint, undefined);
  assert.equal(goal.requirementWake?.remindedCount, undefined);
  assert.equal(goal.requirementWake?.abandonedFingerprint, undefined, "租约让位不是放弃 R112");
  assertAskCarrierDelivered(h, f.dedupeKey);
  assert.equal((h.engine as any).runtimes.get(MAIN).requirementWakeLeaseUntil, BASE + 60_000);
});

test("R126 r6 纯空着旧格式 pending + merged ask：主控 running 安全清旧载体为独立 ask pending 待 settled 再发", async () => {
  const f = await makeDedicatedAskFixture("t-r6-l-empty-running", "empty");
  const { h } = restartAskFixture(f, { form: "legacy", attempts: 6, status: "running" });
  await h.engine.startupScan();
  await flush();
  assert.equal(h.host.sendCalls.filter(call => call.agentId === MAIN).length, 0);
  assert.equal(h.goal().requirementWake?.pending, undefined);
  assert.equal(h.goal().requirementWake?.remindedCount, undefined);
  const pendingAsk = readAskGuardState(h.host.metadata(MAIN)).pending;
  assert.ok(pendingAsk && pendingAsk.mode === "standalone", "旧格式 running 清理也转独立 ask pending");
  assert.ok(String(pendingAsk.messageId).startsWith(ASK_WAKE_PREFIX));
  assert.equal((h.engine as any).runtimes.get(MAIN).requirementWakeLeaseUntil, BASE + 60_000);
  h.host.agents.get(MAIN)!.status = "idle";
  h.host.agents.get(MAIN)!.attentionReason = "finished";
  await (h.engine as any).settleAskAfterTurn(MAIN);
  await flush();
  assert.equal(askGuardSendsOf(h).length, 1);
  assert.equal(h.goal().requirementWake?.remindedCount, undefined);
  assertAskCarrierDelivered(h, f.dedupeKey);
});

test("R126 r6 纯空着旧格式 pending + merged ask 门控边界：paused/user_stopped/新真实用户消息让位时 abandonAskCarrier 不发送", async () => {
  for (const mode of ["paused", "stopped", "newerUser"] as const) {
    const f = await makeDedicatedAskFixture(`t-r6-l-gate-${mode}`, "empty");
    const { h } = restartAskFixture(f, {
      form: "legacy", attempts: 6,
      paused: mode === "paused", stopped: mode === "stopped", newerUser: mode === "newerUser",
    });
    await h.engine.startupScan();
    await flush();
    assert.equal(h.host.sendCalls.filter(call => call.agentId === MAIN).length, 0, `${mode}：旧格式失效提醒绝不发送独立 ask`);
    assert.equal(h.goal().requirementWake?.pending, undefined);
    assert.equal(h.goal().requirementWake?.remindedCount, undefined);
    assertAskCarrierAbandoned(h, f.dedupeKey);
  }
});

test("R126 r6 混合结构化 pending + merged ask：有效租约只发 waiting-only+ask 一条合并载体，真实送达后 R112 计数 1 且 ask reminded", async () => {
  const f = await makeDedicatedAskFixture("t-r6-s-mixed", "mixed");
  assert.equal(f.oldPending.hasEmptySegment, true);
  assert.equal(f.oldPending.hasWaitingSegment, true);
  const { host, h } = restartAskFixture(f, { form: "structured", attempts: 1 });
  await h.engine.startupScan();
  await flush();
  await h_fakeAdvance(host, 2_000);
  const carriers = carrierSendsOf(h, f.oldPending.messageId);
  assert.equal(carriers.length, 1, "结构化混合专用 pending 到期发送一条原载体");
  assert.equal(carriers[0]!.text.includes(ASK_GUIDANCE), true, "R126 租约重算 waiting-only 后必须恢复同载体 merged ask 段，禁止只发 waitingOnly");
  assert.ok(carriers[0]!.text.includes(WAIT_HEAD) && carriers[0]!.text.includes("- R85"));
  assert.ok(!carriers[0]!.text.includes(GUARD_HEAD) && !carriers[0]!.text.includes("- R84"), "空着段仍让位");
  assert.equal(askGuardSendsOf(h).length, 0, "已有合并载体真实包含 ask，不再另发独立 ask");
  const goal = h.goal();
  assert.equal(goal.requirementWake?.pending, undefined);
  assert.equal(goal.requirementWake?.remindedFingerprint, f.oldPending.fingerprint);
  assert.equal(goal.requirementWake?.remindedCount, 1, "合并载体真实送达 waiting 段后正常计 R112 1 次");
  assertAskCarrierDelivered(h, f.dedupeKey);
  assert.equal((h.engine as any).runtimes.get(MAIN).requirementWakeLeaseUntil, BASE + 60_000);
});

test("R126 r6 混合结构化 pending + merged ask：running 期间等待保留，settled 后发送 waiting-only+ask 且计数/送达记录一致", async () => {
  const f = await makeDedicatedAskFixture("t-r6-s-mixed-running", "mixed");
  const { host, h } = restartAskFixture(f, { form: "structured", attempts: 1, status: "running" });
  await h.engine.startupScan();
  await flush();
  await h_fakeAdvance(host, 2_000);
  assert.equal(carrierSendsOf(h, f.oldPending.messageId).length, 0, "running 期间绝不抢发专用载体");
  assert.ok(h.goal().requirementWake?.pending, "running 期间保留原 pending");
  h.host.agents.get(MAIN)!.status = "idle";
  h.host.agents.get(MAIN)!.attentionReason = "finished";
  await h.engine.onChoicesChanged(MAIN);
  await flush();
  const carriers = carrierSendsOf(h, f.oldPending.messageId);
  assert.equal(carriers.length, 1, "settled 后正常发送");
  assert.ok(carriers[0]!.text.includes(WAIT_HEAD) && carriers[0]!.text.includes("- R85"));
  assert.ok(carriers[0]!.text.includes(ASK_GUIDANCE), "settled 重算同样恢复 merged ask");
  assert.ok(!carriers[0]!.text.includes(GUARD_HEAD));
  assert.equal(h.goal().requirementWake?.remindedCount, 1);
  assertAskCarrierDelivered(h, f.dedupeKey);
});

test("R126 r6 混合结构化 pending + merged ask 门控边界：paused/user_stopped/新真实用户消息使提醒失效时清 pending + abandon ask，不计数不发送", async () => {
  for (const mode of ["paused", "stopped", "newerUser"] as const) {
    const f = await makeDedicatedAskFixture(`t-r6-s-mixed-gate-${mode}`, "mixed");
    const { h } = restartAskFixture(f, {
      form: "structured", attempts: 1,
      paused: mode === "paused", stopped: mode === "stopped", newerUser: mode === "newerUser",
    });
    await h.engine.startupScan();
    await flush();
    assert.equal(h.host.sendCalls.filter(call => call.agentId === MAIN).length, 0, `${mode}：失效后既不发送 R112 也不降级发送 ask`);
    assert.equal(h.goal().requirementWake?.pending, undefined);
    assert.equal(h.goal().requirementWake?.remindedFingerprint, undefined);
    assert.equal(h.goal().requirementWake?.remindedCount, undefined);
    assertAskCarrierAbandoned(h, f.dedupeKey);
  }
});

test("R126 r6 混合旧格式 pending + merged ask：有效租约实时重判迁移 waiting-only+ask 同载体真实送达，R112 计数 1 且 ask reminded", async () => {
  const f = await makeDedicatedAskFixture("t-r6-l-mixed", "mixed");
  const { h } = restartAskFixture(f, { form: "legacy", attempts: 6 });
  await h.engine.startupScan();
  await flush();
  const carriers = carrierSendsOf(h, f.oldPending.messageId);
  assert.equal(carriers.length, 1, "旧混合 pending 重判后沿用原编号发一条");
  assert.ok(carriers[0]!.text.includes(WAIT_HEAD) && carriers[0]!.text.includes("- R85"), "waiting-only 正文保留");
  assert.ok(carriers[0]!.text.includes(ASK_GUIDANCE), "旧格式迁移同样恢复 merged ask，禁止只发 waitingOnly");
  assert.ok(!carriers[0]!.text.includes(GUARD_HEAD) && !carriers[0]!.text.includes("- R84"));
  assert.equal(askGuardSendsOf(h).length, 0);
  const goal = h.goal();
  assert.equal(goal.requirementWake?.pending, undefined);
  assert.equal(goal.requirementWake?.remindedFingerprint, f.oldPending.fingerprint);
  assert.equal(goal.requirementWake?.remindedCount, 1);
  assertAskCarrierDelivered(h, f.dedupeKey);
  assert.equal((h.engine as any).runtimes.get(MAIN).requirementWakeLeaseUntil, BASE + 60_000);
});

test("R126 r6 混合旧格式 pending + merged ask：running 门控先保留，settled 后迁移 waiting-only+ask 真实送达并计数", async () => {
  const f = await makeDedicatedAskFixture("t-r6-l-mixed-running", "mixed");
  const { h } = restartAskFixture(f, { form: "legacy", attempts: 6, status: "running" });
  await h.engine.startupScan();
  await flush();
  assert.equal(h.host.sendCalls.filter(call => call.agentId === MAIN).length, 0, "running 期间旧混合 pending 保留不发送");
  assert.ok(h.goal().requirementWake?.pending, "pending 保留");
  assert.ok(readAskGuardState(h.host.metadata(MAIN)).pending, "merged ask 仍待原载体，不提前标送达");
  h.host.agents.get(MAIN)!.status = "idle";
  h.host.agents.get(MAIN)!.attentionReason = "finished";
  await h.engine.onChoicesChanged(MAIN);
  await flush();
  const carriers = carrierSendsOf(h, f.oldPending.messageId);
  assert.equal(carriers.length, 1, "settled 后旧混合迁移发送");
  assert.ok(carriers[0]!.text.includes(WAIT_HEAD) && carriers[0]!.text.includes("- R85"));
  assert.ok(carriers[0]!.text.includes(ASK_GUIDANCE), "旧格式 settled 迁移同样恢复 ask");
  assert.ok(!carriers[0]!.text.includes(GUARD_HEAD));
  assert.equal(h.goal().requirementWake?.remindedCount, 1);
  assertAskCarrierDelivered(h, f.dedupeKey);
});

test("R126 r6 混合旧格式 pending + merged ask 门控边界：paused/user_stopped/新真实用户消息让位时清 pending + abandon ask，不计数不发送", async () => {
  for (const mode of ["paused", "stopped", "newerUser"] as const) {
    const f = await makeDedicatedAskFixture(`t-r6-l-mixed-gate-${mode}`, "mixed");
    const { h } = restartAskFixture(f, {
      form: "legacy", attempts: 6,
      paused: mode === "paused", stopped: mode === "stopped", newerUser: mode === "newerUser",
    });
    await h.engine.startupScan();
    await flush();
    assert.equal(h.host.sendCalls.filter(call => call.agentId === MAIN).length, 0, `${mode}：失效后既不发送 R112 也不降级发送 ask`);
    assert.equal(h.goal().requirementWake?.pending, undefined);
    assert.equal(h.goal().requirementWake?.remindedFingerprint, undefined);
    assert.equal(h.goal().requirementWake?.remindedCount, undefined);
    assertAskCarrierAbandoned(h, f.dedupeKey);
  }
});

// ---------------------------------------------------------------------------
// R126 r7：不可见/归档目标的 requirementWake.pending 与 merged ask 孤儿清理（真实 GoalEngine 重启恢复）
// ---------------------------------------------------------------------------

type R7PendingForm = { form: "structured" | "legacy"; kind: "empty" | "mixed"; label: string };
type R7InactiveState = "deleted" | "completed" | "goalArchived" | "snapshotArchived";

const R7_FORMS: readonly R7PendingForm[] = [
  { form: "structured", kind: "empty", label: "纯空着结构化" },
  { form: "structured", kind: "mixed", label: "混合结构化" },
  { form: "legacy", kind: "empty", label: "纯空着旧格式" },
  { form: "legacy", kind: "mixed", label: "混合旧格式" },
];
const R7_STATES: readonly { state: R7InactiveState; label: string }[] = [
  { state: "deleted", label: "active:false,status:deleted" },
  { state: "completed", label: "active:false,status:completed" },
  { state: "goalArchived", label: "goal.archivedAt 非空" },
  { state: "snapshotArchived", label: "快照 archived/archivedAt 非空" },
];

/** 复用 r6 真实源待发夹具，重启为终态/归档目标并保留有效 CHO 租约与未送达 merged ask。 */
function restartR7InactiveFixture(fixture: DedicatedAskFixture, form: "structured" | "legacy", state: R7InactiveState): { host: R57FakeHost; h: Harness } {
  const goal = form === "legacy" ? asLegacyPendingGoal(fixture.goal) : structuredClone(fixture.goal);
  if (state === "deleted") { goal.active = false; goal.status = "deleted"; }
  else if (state === "completed") { goal.active = false; goal.status = "completed"; }
  else if (state === "goalArchived") { goal.archivedAt = BASE - 1; }
  const { host, h } = restartWithLease(goal, fixture.timeline, fixture.items, { busyChild: true, askState: fixture.askState, askGuard: true });
  if (state === "snapshotArchived") {
    const agent = host.agents.get(MAIN)!;
    agent.archived = true;
    agent.archivedAt = iso(BASE);
  }
  return { host, h };
}

async function assertR7InactiveCleanup(pendingForm: R7PendingForm, inactive: { state: R7InactiveState; label: string }): Promise<void> {
  const f = await makeDedicatedAskFixture(`t-r7-${pendingForm.form}-${pendingForm.kind}-${inactive.state}`, pendingForm.kind);
  const { h } = restartR7InactiveFixture(f, pendingForm.form, inactive.state);
  assert.equal(await h.engine.startupScan(), true, "startupScan 正常完成");
  await flush();
  assert.equal(h.host.sendCalls.filter(call => call.agentId === MAIN).length, 0, "终态/归档绝不发送任何提醒（包括独立 ask）");
  const goal = h.goal();
  assert.equal(goal?.requirementWake?.pending, undefined, "残留 requirementWake.pending 必须清掉（无视有效租约与结构化/旧格式）");
  assert.equal(goal?.requirementWake?.remindedFingerprint, undefined, "绝不记 R112 remindedFingerprint");
  assert.equal(goal?.requirementWake?.remindedCount, undefined, "绝不增 R112 remindedCount");
  assert.equal(goal?.requirementWake?.abandonedFingerprint, undefined, "清孤儿不是放弃 R112 指纹");
  const ask = readAskGuardState(h.host.metadata(MAIN));
  assert.equal(ask.pending, undefined, "merged ask 孤儿必须清掉，不得阻塞后续 askOffer");
  assert.ok(!ask.reminded.some(entry => entry.key === f.dedupeKey), "绝不假记 ask reminded");
  assert.ok((ask.abandoned ?? []).some(entry => entry.key === f.dedupeKey), "对应 ask 必须 abandonAskCarrier 记入 abandoned");
}

test("R126 r7 重启清理：纯空着结构化专用 pending + merged ask × active:false,status:deleted → 清 requirementWake.pending、ask 入 abandoned，绝不发送/reminded/计数", () => assertR7InactiveCleanup(R7_FORMS[0]!, R7_STATES[0]!));
test("R126 r7 重启清理：纯空着结构化专用 pending + merged ask × active:false,status:completed → 清 requirementWake.pending、ask 入 abandoned，绝不发送/reminded/计数", () => assertR7InactiveCleanup(R7_FORMS[0]!, R7_STATES[1]!));
test("R126 r7 重启清理：纯空着结构化专用 pending + merged ask × goal.archivedAt 非空 → 清 requirementWake.pending、ask 入 abandoned，绝不发送/reminded/计数", () => assertR7InactiveCleanup(R7_FORMS[0]!, R7_STATES[2]!));
test("R126 r7 重启清理：纯空着结构化专用 pending + merged ask × 快照 archived/archivedAt 非空 → 清 requirementWake.pending、ask 入 abandoned，绝不发送/reminded/计数", () => assertR7InactiveCleanup(R7_FORMS[0]!, R7_STATES[3]!));
test("R126 r7 重启清理：混合结构化专用 pending + merged ask × active:false,status:deleted → 清 requirementWake.pending、ask 入 abandoned，绝不发送/reminded/计数", () => assertR7InactiveCleanup(R7_FORMS[1]!, R7_STATES[0]!));
test("R126 r7 重启清理：混合结构化专用 pending + merged ask × active:false,status:completed → 清 requirementWake.pending、ask 入 abandoned，绝不发送/reminded/计数", () => assertR7InactiveCleanup(R7_FORMS[1]!, R7_STATES[1]!));
test("R126 r7 重启清理：混合结构化专用 pending + merged ask × goal.archivedAt 非空 → 清 requirementWake.pending、ask 入 abandoned，绝不发送/reminded/计数", () => assertR7InactiveCleanup(R7_FORMS[1]!, R7_STATES[2]!));
test("R126 r7 重启清理：混合结构化专用 pending + merged ask × 快照 archived/archivedAt 非空 → 清 requirementWake.pending、ask 入 abandoned，绝不发送/reminded/计数", () => assertR7InactiveCleanup(R7_FORMS[1]!, R7_STATES[3]!));
test("R126 r7 重启清理：纯空着旧格式专用 pending + merged ask × active:false,status:deleted → 清 requirementWake.pending、ask 入 abandoned，绝不发送/reminded/计数", () => assertR7InactiveCleanup(R7_FORMS[2]!, R7_STATES[0]!));
test("R126 r7 重启清理：纯空着旧格式专用 pending + merged ask × active:false,status:completed → 清 requirementWake.pending、ask 入 abandoned，绝不发送/reminded/计数", () => assertR7InactiveCleanup(R7_FORMS[2]!, R7_STATES[1]!));
test("R126 r7 重启清理：纯空着旧格式专用 pending + merged ask × goal.archivedAt 非空 → 清 requirementWake.pending、ask 入 abandoned，绝不发送/reminded/计数", () => assertR7InactiveCleanup(R7_FORMS[2]!, R7_STATES[2]!));
test("R126 r7 重启清理：纯空着旧格式专用 pending + merged ask × 快照 archived/archivedAt 非空 → 清 requirementWake.pending、ask 入 abandoned，绝不发送/reminded/计数", () => assertR7InactiveCleanup(R7_FORMS[2]!, R7_STATES[3]!));
test("R126 r7 重启清理：混合旧格式专用 pending + merged ask × active:false,status:deleted → 清 requirementWake.pending、ask 入 abandoned，绝不发送/reminded/计数", () => assertR7InactiveCleanup(R7_FORMS[3]!, R7_STATES[0]!));
test("R126 r7 重启清理：混合旧格式专用 pending + merged ask × active:false,status:completed → 清 requirementWake.pending、ask 入 abandoned，绝不发送/reminded/计数", () => assertR7InactiveCleanup(R7_FORMS[3]!, R7_STATES[1]!));
test("R126 r7 重启清理：混合旧格式专用 pending + merged ask × goal.archivedAt 非空 → 清 requirementWake.pending、ask 入 abandoned，绝不发送/reminded/计数", () => assertR7InactiveCleanup(R7_FORMS[3]!, R7_STATES[2]!));
test("R126 r7 重启清理：混合旧格式专用 pending + merged ask × 快照 archived/archivedAt 非空 → 清 requirementWake.pending、ask 入 abandoned，绝不发送/reminded/计数", () => assertR7InactiveCleanup(R7_FORMS[3]!, R7_STATES[3]!));

test("R126 r7 同会话续用：四类终态残留清理后新建目标触发新 askOffer，askOfferClaimable 正常 claim 并独立送达，不被旧孤儿阻塞", async () => {
  for (const pendingForm of R7_FORMS) {
    const f = await makeDedicatedAskFixture(`t-r7-reuse-${pendingForm.form}-${pendingForm.kind}`, pendingForm.kind);
    const { host, h } = restartR7InactiveFixture(f, pendingForm.form, "deleted");
    assert.equal(await h.engine.startupScan(), true);
    await flush();
    const abandonedBefore = readAskGuardState(host.metadata(MAIN));
    assert.equal(abandonedBefore.pending, undefined, `${pendingForm.label}：旧孤儿先清理`);
    assert.ok((abandonedBefore.abandoned ?? []).some(entry => entry.key === f.dedupeKey));
    const newTurn = `t-r7-reuse-new-goal-${pendingForm.form}-${pendingForm.kind}`;
    h.state.items = [];
    delete host.agents.get(MAIN)!.metadata[REQUIREMENTS_METADATA_KEY];
    host.agents.get(MAIN)!.metadata[GOAL_METADATA_KEY] = newGoalDoc(MAIN, `R126 r7 ${pendingForm.label}清理后新目标`, BASE + 1_000);
    await runNormalMainTurn(h, newTurn);
    const asks = askGuardSendsOf(h);
    assert.equal(asks.length, 1, `${pendingForm.label}：旧孤儿清理后新 askOffer 必须正常 claim 并发送独立 ask`);
    assert.ok(String(asks[0]!.messageId).startsWith(ASK_WAKE_PREFIX));
    assert.equal(asks[0]!.text, ASK_GUIDANCE);
    const after = readAskGuardState(host.metadata(MAIN));
    assert.equal(after.pending, undefined, "新 ask 已真实送达清 pending");
    assert.ok(after.reminded.some(entry => entry.key === `turn:${newTurn}`), "新目标的新 askOffer 记 reminded");
    assert.ok(!after.reminded.some(entry => entry.key === f.dedupeKey), "旧孤儿仍是 abandoned，不被错记 delivered");
    assert.ok((after.abandoned ?? []).some(entry => entry.key === f.dedupeKey));
  }
});

test("R126 r7 终态路径同源清理：四类专用 pending+merged ask 经真实 control delete/complete/cancel 后 goal.pending 移除且 ask 立即 abandoned，不留待重启孤儿", async () => {
  for (const action of ["delete", "complete", "cancel"] as const) {
    for (const pendingForm of R7_FORMS) {
      const f = await makeDedicatedAskFixture(`t-r7-control-${action}-${pendingForm.form}-${pendingForm.kind}`, pendingForm.kind);
      const goal = pendingForm.form === "legacy" ? asLegacyPendingGoal(f.goal) : structuredClone(f.goal);
      const { h } = restartWithLease(goal, f.timeline, f.items, { busyChild: true, askState: f.askState, askGuard: true });
      const result = await h.engine.control({ agentId: MAIN, action });
      await flush();
      assert.equal(result.goal?.active, false);
      assert.equal(result.goal?.status, action === "delete" ? "deleted" : action === "complete" ? "completed" : "cancelled");
      const afterGoal = h.goal();
      assert.equal(afterGoal?.requirementWake?.pending, undefined);
      assert.equal(afterGoal?.requirementWake?.remindedFingerprint, undefined);
      assert.equal(afterGoal?.requirementWake?.remindedCount, undefined);
      const ask = readAskGuardState(h.host.metadata(MAIN));
      assert.equal(ask.pending, undefined, `${action}/${pendingForm.label}：终态清理不得遗留 merged ask pending`);
      assert.ok(!ask.reminded.some(entry => entry.key === f.dedupeKey), `${action}/${pendingForm.label}：终态清理不假记 reminded`);
      assert.ok((ask.abandoned ?? []).some(entry => entry.key === f.dedupeKey), `${action}/${pendingForm.label}：终态 ask 立即 abandonment`);
      assert.equal(h.host.sendCalls.filter(call => call.agentId === MAIN).length, 0, `${action}/${pendingForm.label}：终态不发送任何提醒`);
    }
  }
});

test("R126 r7 archive 终态路径同源清理：四类专用 pending+merged ask 经真实 archive 后 goal.pending/ask.pending 立即清理入 abandoned", async () => {
  for (const pendingForm of R7_FORMS) {
    const f = await makeDedicatedAskFixture(`t-r7-archive-${pendingForm.form}-${pendingForm.kind}`, pendingForm.kind);
    const goal = pendingForm.form === "legacy" ? asLegacyPendingGoal(f.goal) : structuredClone(f.goal);
    const { h } = restartWithLease(goal, f.timeline, f.items, { busyChild: true, askState: f.askState, askGuard: true });
    await h.engine.archive(MAIN);
    await flush();
    const afterGoal = h.goal();
    assert.equal(typeof afterGoal?.archivedAt, "number", "archive 写入目标 archivedAt");
    assert.equal(afterGoal?.requirementWake?.pending, undefined);
    assert.equal(afterGoal?.requirementWake?.remindedFingerprint, undefined);
    assert.equal(afterGoal?.requirementWake?.remindedCount, undefined);
    const ask = readAskGuardState(h.host.metadata(MAIN));
    assert.equal(ask.pending, undefined, `archive/${pendingForm.label}：不得遗留 merged ask pending`);
    assert.ok(!ask.reminded.some(entry => entry.key === f.dedupeKey), "archive 清理不假记 reminded");
    assert.ok((ask.abandoned ?? []).some(entry => entry.key === f.dedupeKey), "archive ask 立即 abandonment");
    assert.equal(h.host.sendCalls.filter(call => call.agentId === MAIN).length, 0, "archive 清理不发送任何提醒");
  }
});

async function h_fakeAdvance(host: R57FakeHost, ms: number): Promise<void> {
  await host.clock.advance(ms, 250);
  await flush();
}
