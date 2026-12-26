import { test } from "node:test";
import assert from "node:assert/strict";
import { GoalEngine } from "../../server/goal/engine.ts";
import { MetadataTransactionManager } from "../../server/metadata-tx.ts";
import { GOAL_METADATA_KEY, newGoalDoc, type GoalDoc } from "../../shared/goal/contracts.ts";
import { METADATA_KEY as REQUIREMENTS_METADATA_KEY, type RequirementItem } from "../../shared/contracts.ts";
import { CHOICES_METADATA_KEY } from "../../shared/choices.ts";
import { ASK_WITHOUT_CARD_REMINDER_TEXT } from "../../shared/ask-without-card.ts";
import { R57FakeHost, settle } from "./helpers/r57-round4-fake-host.ts";

/**
 * R152：空着需求催派收敛为极低频防遗忘兜底（0 在跑 + 连续静置 300_000 ms），
 * 同时 R112 waiting 卡片失联提醒与 R125 提问未发卡自检保持独立、及时；
 * 历史 R126 投影/租约 metadata 键静默忽略且不再写回，旧租约绝不抑制提醒。
 */

const BASE = Date.parse("2026-01-24T00:00:00.000Z");
const MAIN = "main-root";
const C1 = "11111111-1111-4111-8111-111111111111";
const QUIET_MS = 300_000;
const GUARD_HEAD = "【需求守卫 · 空着的需求请立即开工】";
const WAIT_HEAD = "【需求守卫 · 待确认失联（waiting_without_card）请立即处理】";
const WAKE_PREFIX = "session-workbench:goal-requirement-wake:";
const RETIRED_PROJECTION_KEY = "session-workbench-requirement-wake";
const RETIRED_LEASE_KEY = "cross-host-orchestrator-requirement-wake-lease";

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
    ...newGoalDoc(MAIN, "完成 R152 静默防遗忘兜底并持续朝目标推进", BASE),
    lastActiveProvider: "claude",
    lastActiveModel: "m1",
    baselineTurnId: "seed-turn",
    baselineAt: BASE,
    ...extra,
  };
}

/** 最小高精度 ask 候选注入（真实 GoalEngine + R125 outbox 全链路）。 */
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
        matchedRuleIds: ["r152-test"],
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
  enabled?: boolean;
  children?: Array<{ agentId: string; status: string; labels?: Record<string, string>; title?: string }>;
}

function installHosts(host: R57FakeHost, remotes: RemoteSpec[] = []): void {
  host.api.hosts = {
    async list() {
      return {
        self: { serverId: "srv_self" },
        hosts: remotes.map(remote => ({
          serverId: remote.serverId, label: remote.label ?? remote.serverId, status: remote.status,
          connectedAt: new Date(BASE).toISOString(), enabled: remote.enabled ?? true,
        })),
      };
    },
    async client(serverId: string) {
      const remote = remotes.find(entry => entry.serverId === serverId);
      if (!remote) throw new Error(`route unavailable: ${serverId}`);
      return {
        agents: {
          async list() {
            return {
              entries: (remote.children ?? []).map(agent => ({
                agent: { id: agent.agentId, status: agent.status, labels: structuredClone(agent.labels ?? {}), ...(agent.title !== undefined ? { title: agent.title } : {}) },
              })),
              pageInfo: { hasMore: false },
            };
          },
        },
        async dispose() {},
      };
    },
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
  items?: RequirementItem[];
  remotes?: RemoteSpec[];
  autoDispatchQueue?: boolean;
  metadataExtra?: Record<string, unknown>;
  askGuard?: boolean;
  quietIdleMs?: number;
} = {}): Harness {
  const host = new R57FakeHost({ start: BASE, autoDispatchQueue: options.autoDispatchQueue ?? false });
  installHosts(host, options.remotes ?? []);
  const metadata: Record<string, any> = { [GOAL_METADATA_KEY]: baseGoal(), ...(options.metadataExtra ?? {}) };
  host.addAgent(MAIN, { status: "idle", provider: "claude", model: "m1", labels: {}, metadata });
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
    ...(options.quietIdleMs !== undefined ? { requirementWakeQuietIdleMs: options.quietIdleMs } : {}),
    ...(options.askGuard ? { askGuard: askGuardForTest() } : {}),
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

/** 放一张远未到期的活跃待确认卡：目标停在 waiting_user，不产生普通续跑定时器，便于精确断言静置到点。 */
function installActiveCard(h: Harness, expiresAt = BASE + 10_000_000): void {
  h.host.metadata(MAIN)[CHOICES_METADATA_KEY] = {
    version: 1, agentId: MAIN, nextSeq: 2, archivedAt: null, updatedAt: BASE,
    cards: {
      "c-1": {
        cardId: "c-1", inputKey: "k-r152-active-card", title: "等用户确认", mode: "single", allowNote: false, groups: [],
        items: [{ id: "done", label: "我已完成，请继续", defaultChecked: true }],
        actions: [{ id: "confirm", label: "确认并继续", kind: "primary", submitsSelections: true }],
        createdAt: BASE, expiresAt, submission: null, resolved: null,
      },
    },
  };
}

// ---------------------------------------------------------------------------
// ① 静置门槛：0 在跑且存在可推进未豁免需求，满 5 分钟才触发一次防遗忘兜底
// ---------------------------------------------------------------------------

test("R152 静置防遗忘：0 在跑但未满 300000ms 静默不催派；满 5 分钟只触发一次，同回合不重复刷屏", async () => {
  const h = setup({ items: [req("R84", { title: "空着的小项" })] });
  installActiveCard(h);
  await flush();
  await runNormalMainTurn(h, "t-quiet-1");
  assert.equal(h.guardSends().length, 0, "主控刚正常结束、静置 0ms：绝不立即催派空着需求");
  assert.equal(h.goal().requirementWake, undefined, "未到静置门槛不得写 pending/reminded");
  assert.ok(h.host.clock.pendingAt().includes(BASE + QUIET_MS), "唯一调度器应排程 300000ms 后的静置到点复查");

  await h.host.clock.advance(QUIET_MS - 1);
  await flush();
  assert.equal(h.guardSends().length, 0, "差 1ms 仍不得催派");

  await h.host.clock.advance(1);
  await flush();
  const guards = h.guardSends();
  assert.equal(guards.length, 1, "连续静置满 5 分钟且 0 在跑 → 仅触发一次防遗忘兜底");
  assert.ok(guards[0]!.text.includes(GUARD_HEAD));
  assert.ok(guards[0]!.text.includes("- R84"));
  assert.equal(h.goal().requirementWake?.remindedCount, 1);
  assert.equal(h.goal().requirementWake?.pending, undefined);

  // 同一回合反复事件/继续静置：受既有指纹与回合去重约束，绝不刷屏。
  await h.engine.onChoicesChanged(MAIN);
  await flush();
  await h.host.clock.advance(QUIET_MS);
  await flush();
  assert.equal(h.guardSends().length, 1, "同一主控回合已提醒后不得因继续静置重复催派");
  assert.equal(h.goal().requirementWake?.remindedCount, 1);
});

test("R152 静置阈值可配置（注入 GoalEngine 选项）：到点前静默、到点触发", async () => {
  const h = setup({ items: [req("R85", { title: "可配置阈值需求" })], quietIdleMs: 12_000 });
  installActiveCard(h);
  await flush();
  await runNormalMainTurn(h, "t-quiet-config");
  assert.equal(h.guardSends().length, 0);
  assert.ok(h.host.clock.pendingAt().includes(BASE + 12_000), "应按注入的静置阈值排程");
  await h.host.clock.advance(11_999);
  await flush();
  assert.equal(h.guardSends().length, 0, "未到注入阈值静默");
  await h.host.clock.advance(1);
  await flush();
  assert.equal(h.guardSends().length, 1, "到达注入阈值触发一次");
  assert.ok(h.guardSends()[0]!.text.includes("- R85"));
});

test("R152 主控发消息 / 更新需求重置静置起点：此前累计的静置时间作废，从新活动起重新计满 5 分钟", async () => {
  // 主控再次发消息（新正常回合）重置静置起点。
  const h = setup({ items: [req("R86", { title: "等窗口外部发布", wakeExempt: "window_wait" }), req("R87", { title: "普通可推进" })] });
  installActiveCard(h);
  await flush();
  await runNormalMainTurn(h, "t-reset-1");
  assert.equal(h.guardSends().length, 0);
  await h.host.clock.advance(200_000);
  await flush();
  // 主控又发消息并正常结束一轮（新回合）：静置起点重置为此刻。
  await runNormalMainTurn(h, "t-reset-2");
  assert.equal(h.guardSends().length, 0, "新回合刚结束不得沿用旧静置计时立即催派");
  await h.host.clock.advance(QUIET_MS - 1);
  await flush();
  assert.equal(h.guardSends().length, 0, "距新回合结束差 1ms 不得催派");
  await h.host.clock.advance(1);
  await flush();
  assert.equal(h.guardSends().length, 1, "从新回合结束起重新静置满 5 分钟才触发");
  assert.ok(h.guardSends()[0]!.text.includes("- R87"));
  assert.ok(!h.guardSends()[0]!.text.includes("- R86"), "等外部窗口的豁免项不进防遗忘列表");
});

test("R152 更新需求重置静置起点：静置中途 upsert 修改需求后需重新计满 5 分钟", async () => {
  const h = setup({ items: [req("R88", { title: "会中途更新的需求", revision: 1 })] });
  installActiveCard(h);
  await flush();
  await runNormalMainTurn(h, "t-req-update");
  assert.equal(h.guardSends().length, 0);
  await h.host.clock.advance(200_000);
  await flush();
  // 模拟 requirement_upsert 落盘（revision 1→2）后宿主广播新 metadata 快照。
  h.state.items = [req("R88", { title: "会中途更新的需求", revision: 2, remaining: "已更新" })];
  const metadata = h.host.metadata(MAIN);
  metadata[REQUIREMENTS_METADATA_KEY] = {
    version: 1, agentId: MAIN, nextSeq: 2, archivedAt: null, updatedAt: h.host.clock.now(),
    items: structuredClone(h.state.items),
  };
  h.engine.onAgentUpdate({ kind: "upsert", agent: structuredClone(h.host.agents.get(MAIN)) });
  await h.host.clock.advance(500);
  await flush();
  assert.equal(h.guardSends().length, 0, "更新需求后旧静置计时作废，不得在旧到点时刻催派");
  // 更新发生在 +200000；到更新后 5 分钟前 1ms 仍静默，满 5 分钟整才触发。
  await h.host.clock.advance(QUIET_MS - 501);
  await flush();
  assert.equal(h.guardSends().length, 0, "距需求更新未满 5 分钟不得催派");
  await h.host.clock.advance(1);
  await flush();
  assert.equal(h.guardSends().length, 1, "需求更新后重新静置满 5 分钟才触发防遗忘兜底");
  assert.ok(h.guardSends()[0]!.text.includes("- R88"));
});

// ---------------------------------------------------------------------------
// ② 有子会话在跑：一律静默不发空着提醒并重置静置计时；R112 仍独立及时
// ---------------------------------------------------------------------------

test("R152 有子会话在跑：静默不催派并重置静置计时；子会话结束后从 0 在跑时刻重新计满 5 分钟才兜底", async () => {
  const h = setup({ items: [req("R83", { title: "在办需求", status: "in_progress" })] });
  installActiveCard(h);
  await flush();
  await runNormalMainTurn(h, "t-child-1");
  assert.equal(h.guardSends().length, 0);

  // 主控在静置中途派出子会话（running）：必须重置静置计时。
  await h.host.clock.advance(200_000);
  await flush();
  const child = h.host.addAgent(C1, { status: "running", labels: { requirement: "R83", "paseo.parent-agent-id": MAIN } });
  h.engine.onAgentUpdate({ kind: "upsert", agent: structuredClone(child) });
  await flush();

  // 原静置到点时刻（BASE+300000）与之后更久：只要子会话在跑就绝不发空着提醒。
  await h.host.clock.advance(150_000);
  await flush();
  assert.equal(h.guardSends().length, 0, "子会话运行中即使跨过原静置到点也绝不催派空着需求");
  await h.host.clock.advance(400_000);
  await flush();
  assert.equal(h.guardSends().length, 0, "只要 ≥1 个子会话在跑就持续静默，不累计空等时长");
  assert.equal(h.goal().requirementWake?.remindedFingerprint, undefined);

  // 子会话结束（idle）：从此刻起 0 在跑，重新计满 5 分钟才触发一次防遗忘兜底。
  child.status = "idle";
  h.engine.onAgentUpdate({ kind: "upsert", agent: structuredClone(child) });
  await flush();
  assert.equal(h.guardSends().length, 0);
  await h.host.clock.advance(QUIET_MS - 1);
  await flush();
  assert.equal(h.guardSends().length, 0, "子会话结束后距满 5 分钟差 1ms 不得催派");
  await h.host.clock.advance(1);
  await flush();
  const guards = h.guardSends();
  assert.equal(guards.length, 1, "0 在跑且满 5 分钟后触发一次");
  assert.ok(guards[0]!.text.includes(GUARD_HEAD) && guards[0]!.text.includes("- R83"));
});

test("R152 远端启用主机有 running 子会话同样不计入 0 在跑；全部远端 0 在跑后才可能兜底", async () => {
  const remoteChild = { agentId: "remote-child-1", status: "running", labels: { requirement: "R89" } };
  const h = setup({
    items: [req("R89", { title: "远端在办需求", status: "in_progress" })],
    remotes: [{ serverId: "srv-remote", label: "远端机", status: "online", children: [remoteChild] }],
  });
  installActiveCard(h);
  await flush();
  await runNormalMainTurn(h, "t-remote-child");
  await h.host.clock.advance(QUIET_MS + 60_000);
  await flush();
  assert.equal(h.guardSends().length, 0, "远端主机仍有 running 子会话 → 不是 0 在跑，绝不催派");
  assert.equal(h.goal().requirementWake?.remindedFingerprint, undefined);

  remoteChild.status = "idle";
  // 远端状态变化通过既有观察重建/事件驱动触发 reconcile。
  await h.engine.onChoicesChanged(MAIN);
  await flush();
  assert.equal(h.guardSends().length, 0, "远端清空后重新开始静置，不立即补发");
  await h.host.clock.advance(QUIET_MS - 1);
  await flush();
  assert.equal(h.guardSends().length, 0);
  await h.host.clock.advance(1);
  await flush();
  assert.equal(h.guardSends().length, 1, "全部主机 0 在跑且静置满 5 分钟才兜底");
  assert.ok(h.guardSends()[0]!.text.includes("- R89"));
});

test("R152 独立保留 R112：有子会话在跑且刚结束回合（静置 0ms）时，waiting 卡片失联仍立即点名校验，空着需求不搭车催派", async () => {
  const h = setup({
    items: [
      req("R83", { title: "运行中需求", status: "in_progress" }),
      req("R84", { title: "空着需求", status: "pending" }),
      req("R85", { title: "等待确认卡但卡已丢", status: "waiting" }),
    ],
  });
  const child = h.host.addAgent(C1, { status: "running", labels: { requirement: "R83", "paseo.parent-agent-id": MAIN } });
  assert.ok(child);
  await flush();
  await runNormalMainTurn(h, "t-r112-timely");
  const guards = h.guardSends();
  assert.equal(guards.length, 1, "R112 waiting_without_card 不受 0 在跑 + 5 分钟静置限制，立即触达");
  assert.ok(guards[0]!.text.includes(WAIT_HEAD), "等待失联段及时发出");
  assert.ok(guards[0]!.text.includes("- R85"));
  assert.ok(!guards[0]!.text.includes(GUARD_HEAD), "有子会话在跑时绝不搭车催派空着需求");
  assert.ok(!guards[0]!.text.includes("- R84"), "空着 R84 不在本次提醒正文");
  assert.equal(h.goal().requirementWake?.remindedCount, 1);
});

// ---------------------------------------------------------------------------
// ③ R125 提问未发卡自检不受静置门槛限制（独立及时）
// ---------------------------------------------------------------------------

test("R152 独立保留 R125：静置未满 5 分钟不催派空着需求时，提问未发卡自检仍随普通续跑及时发出", async () => {
  const h = setup({ items: [req("R90", { title: "静置中的空着需求" })], askGuard: true });
  await flush();
  await runNormalMainTurn(h, "t-ask-timely");
  await flush();
  const withAsk = h.sends().filter(call => call.text.includes(ASK_WITHOUT_CARD_REMINDER_TEXT));
  assert.ok(withAsk.length >= 1, "R125 ask 自检必须按原策略及时送达，不被空着需求静置门槛拖延");
  assert.ok(withAsk.every(call => !call.text.includes(GUARD_HEAD)), "静置未满时空着催派不得顺便搭车");
  assert.equal(h.goal().requirementWake, undefined, "空着守卫尚未到静置门槛，不写空着提醒状态");
});

// ---------------------------------------------------------------------------
// ④ wakeExempt 引擎接线：仅豁免项时到点也彻底静默；清除豁免后才重新进入防遗忘队列
// ---------------------------------------------------------------------------

test("R152 wakeExempt 引擎：仅有 umbrella/window_wait 豁免项时满 5 分钟也彻底静默；清除豁免后重新计满 5 分钟才兜底", async () => {
  const h = setup({
    items: [
      req("R91", { title: "阶段总括父需求", status: "in_progress", wakeExempt: "umbrella" }),
      req("R92", { title: "等外部窗口发布", status: "pending", wakeExempt: "window_wait" }),
    ],
  });
  installActiveCard(h);
  await flush();
  await runNormalMainTurn(h, "t-exempt-1");
  await h.host.clock.advance(QUIET_MS);
  await flush();
  assert.equal(h.guardSends().length, 0, "所有剩余开放需求均显式豁免 → 彻底静默不唤醒");
  assert.equal(h.goal().requirementWake, undefined);

  // 清除 R92 的 window_wait 豁免（requirement_upsert wakeExempt:null）：从更新时刻重新计满 5 分钟才兜底。
  h.state.items = [
    req("R91", { title: "阶段总括父需求", status: "in_progress", wakeExempt: "umbrella", revision: 2 }),
    req("R92", { title: "等外部窗口发布", status: "pending", revision: 2 }),
  ];
  h.host.metadata(MAIN)[REQUIREMENTS_METADATA_KEY] = {
    version: 1, agentId: MAIN, nextSeq: 100, archivedAt: null, updatedAt: h.host.clock.now(),
    items: structuredClone(h.state.items),
  };
  h.engine.onAgentUpdate({ kind: "upsert", agent: structuredClone(h.host.agents.get(MAIN)) });
  await h.host.clock.advance(500);
  await flush();
  assert.equal(h.guardSends().length, 0, "清除豁免后仍须静置满 5 分钟，不立即催派");
  // 更新发生在 t；已前进 500ms，距 t+300000 还差 299499ms。
  await h.host.clock.advance(QUIET_MS - 501);
  await flush();
  assert.equal(h.guardSends().length, 0);
  await h.host.clock.advance(1);
  await flush();
  const guards = h.guardSends();
  assert.equal(guards.length, 1);
  assert.ok(guards[0]!.text.includes("- R92"));
  assert.ok(!guards[0]!.text.includes("- R91"), "仍标 umbrella 的总括父需求继续豁免");
});

// ---------------------------------------------------------------------------
// ⑤ R126 退役：不再发布投影；历史残留键静默忽略、旧租约不抑制
// ---------------------------------------------------------------------------

test("R152 R126 退役：不再写投影键；历史投影/租约残留键原样保留且旧租约不抑制 0 在跑满 5 分钟的防遗忘提醒", async () => {
  const oldProjection = {
    schema: "session-workbench-requirement-wake/v1",
    instanceId: "old-engine-instance",
    seq: 7,
    publishedAt: BASE,
    validUntil: BASE + 900_000,
    capabilities: ["requirement_wake_projection", "suppress_empty_requirements"],
    hasDispatchableWork: true,
    emptyIds: ["R93"],
    emptyWakeEligible: true,
    fingerprint: "oldfingerprint01",
  };
  // 旧 CHO 租约：heartbeatAt 在允许偏差内略未来，leaseUntil 覆盖到静置到点之后；R126 时代会据此让位空着提醒。
  const oldLease = {
    schema: "cross-host-orchestrator-requirement-wake-lease/v1",
    producer: "cross-host-orchestrator",
    instanceId: "cho-instance-1",
    agentId: MAIN,
    capabilities: ["suppress_empty_requirements"],
    heartbeatAt: BASE + 1_000,
    ttlMs: 300_000,
    leaseUntil: BASE + 301_000,
    seq: 1,
  };
  const h = setup({
    items: [req("R93", { title: "空着需求不受旧租约抑制" })],
    metadataExtra: { [RETIRED_PROJECTION_KEY]: oldProjection, [RETIRED_LEASE_KEY]: oldLease },
  });
  installActiveCard(h, BASE + 1_200_000);
  await flush();
  await runNormalMainTurn(h, "t-retire-1");
  // 历史键静默忽略：不抛错、目标正常落盘、旧投影键一字节不改（不再发布/续写/清理），旧租约键原样保留。
  assert.equal(h.goal().lastTurn?.turnId, "t-retire-1");
  assert.deepEqual(h.host.metadata(MAIN)[RETIRED_PROJECTION_KEY], oldProjection, "不再写 session-workbench-requirement-wake 投影键");
  assert.deepEqual(h.host.metadata(MAIN)[RETIRED_LEASE_KEY], oldLease, "不读写旧租约键");
  assert.equal(h.guardSends().length, 0, "静置未满 5 分钟不催派");
  assert.ok(h.logs.every(line => !line.includes("失败")), `历史残留键不得引发错误日志：${h.logs.join("\n")}`);

  await h.host.clock.advance(QUIET_MS - 1);
  await flush();
  assert.equal(h.guardSends().length, 0);
  await h.host.clock.advance(1);
  await flush();
  const guards = h.guardSends();
  assert.equal(guards.length, 1, "旧租约仍覆盖到此刻也绝不作为有效抑制；0 在跑满 5 分钟照常防遗忘兜底");
  assert.ok(guards[0]!.text.includes(GUARD_HEAD) && guards[0]!.text.includes("- R93"));
  assert.equal(h.goal().requirementWake?.remindedCount, 1);
  assert.deepEqual(h.host.metadata(MAIN)[RETIRED_PROJECTION_KEY], oldProjection, "提醒后仍不写投影键");
  assert.deepEqual(h.host.metadata(MAIN)[RETIRED_LEASE_KEY], oldLease);
  assert.equal(h.host.metadata(MAIN)[REQUIREMENTS_METADATA_KEY], undefined, "引擎不代写需求 metadata");
});
