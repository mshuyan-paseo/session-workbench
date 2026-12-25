import { test } from "node:test";
import assert from "node:assert/strict";
import { GoalEngine } from "../../server/goal/engine.ts";
import { MetadataTransactionManager } from "../../server/metadata-tx.ts";
import { GOAL_METADATA_KEY, newGoalDoc, type GoalDoc } from "../../shared/goal/contracts.ts";
import type { RequirementItem } from "../../shared/contracts.ts";
import { fingerprintRequirementWakeFacts } from "../../shared/requirement-wake.ts";
import { CHOICES_METADATA_KEY } from "../../shared/choices.ts";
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
  state: { items: RequirementItem[] };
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
} = {}): Harness {
  const host = options.host ?? new R57FakeHost({ start: BASE, autoDispatchQueue: options.autoDispatchQueue ?? false });
  if (!options.host) {
    installHosts(host, options.remotes ?? []);
    const metadata: Record<string, any> = { [GOAL_METADATA_KEY]: options.goal ?? baseGoal() };
    if (options.leasePresent === true) metadata[LEASE_KEY] = options.lease;
    host.addAgent(MAIN, { status: "idle", provider: "claude", model: "m1", labels: {}, metadata });
  }
  const state = { items: options.items ?? [] };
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
    getOpenRequirements: async () => state.items,
    getAllRequirements: async () => state.items,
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

async function h_fakeAdvance(host: R57FakeHost, ms: number): Promise<void> {
  await host.clock.advance(ms, 250);
  await flush();
}
