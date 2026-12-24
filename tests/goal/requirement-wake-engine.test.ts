import { test } from "node:test";
import assert from "node:assert/strict";
import { GoalEngine } from "../../server/goal/engine.ts";
import { MetadataTransactionManager } from "../../server/metadata-tx.ts";
import { GOAL_METADATA_KEY, newGoalDoc, type GoalDoc } from "../../shared/goal/contracts.ts";
import type { RequirementItem } from "../../shared/contracts.ts";
import { R57FakeHost, iso, settle } from "./helpers/r57-round4-fake-host.ts";

/**
 * R88 需求守卫引擎集成回归（忠实 0.22.4 假宿主：R57FakeHost 的 receipt/queue/时间线语义 +
 * hosts.list/hosts.client(serverId).agents.list 路由 + requirement 标签查询）。
 * 仅使用公开 GoalEngine 选项与官方钩子；断言黑盒观察发送记录、目标持久文档与队列。
 */

const BASE = Date.parse("2026-01-24T00:00:00.000Z");
const MAIN = "main-root";
const C1 = "11111111-1111-4111-8111-111111111111";
const C2 = "22222222-2222-4222-8222-222222222222";
const GUARD_HEAD = "【需求守卫 · 空着的需求请立即开工】";
const WAKE_PREFIX = "session-workbench:goal-requirement-wake:";

interface RemoteSpec {
  serverId: string;
  label?: string;
  status: "online" | "offline" | "error" | "disabled" | "connecting";
  connectedAt?: string | null;
  enabled?: boolean;
  children?: Array<{ agentId: string; status: string; labels?: Record<string, string> }>;
  failClient?: boolean;
}

function installHosts(host: R57FakeHost, remotes: RemoteSpec[] = []): { disposed: string[] } {
  const disposed: string[] = [];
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
      if (!remote || remote.failClient) throw new Error(`route unavailable: ${serverId}`);
      return {
        agents: {
          async list(options: any = {}) {
            let rows = [...(remote.children ?? [])];
            if (options.filter?.labels) {
              rows = rows.filter(agent => Object.entries(options.filter.labels).every(([key, value]) => (agent.labels ?? {})[key] === value));
            }
            return { entries: rows.map(agent => ({ agent: { id: agent.agentId, status: agent.status, labels: structuredClone(agent.labels ?? {}) } })), pageInfo: { hasMore: false } };
          },
        },
        async dispose() { disposed.push(serverId); },
      };
    },
  };
  return { disposed };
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
    ...newGoalDoc(MAIN, "完成 R88 需求守卫并持续朝目标推进", BASE),
    lastActiveProvider: "claude",
    lastActiveModel: "m1",
    baselineTurnId: "seed-turn",
    baselineAt: BASE,
    ...extra,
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
  mainPatch?: Record<string, any>;
  remotes?: RemoteSpec[];
  autoDispatchQueue?: boolean;
  host?: R57FakeHost;
} = {}): Harness {
  const host = options.host ?? new R57FakeHost({ start: BASE, autoDispatchQueue: options.autoDispatchQueue ?? false });
  if (!options.host) {
    installHosts(host, options.remotes ?? []);
    host.addAgent(MAIN, {
      status: "idle",
      provider: "claude",
      model: "m1",
      labels: {},
      metadata: { [GOAL_METADATA_KEY]: options.goal ?? baseGoal() },
      ...(options.mainPatch ?? {}),
    });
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
  });
  host.hookSink = async event => {
    const provider = host.agents.get(event.agentId)?.provider ?? "claude";
    if (event.kind === "turn.before") await engine.onTurnBefore({ agent: { id: event.agentId, provider }, turnId: event.turnId });
    else await engine.onTurnAfter({ agent: { id: event.agentId, provider }, turnId: event.turnId, outcome: event.outcome });
  };
  return {
    host, engine, state, logs,
    sends: () => host.sendCalls.filter(call => call.agentId === MAIN),
    guardSends: () => host.sendCalls.filter(call => call.agentId === MAIN && (call.text.includes(GUARD_HEAD) || String(call.messageId).startsWith(WAKE_PREFIX))),
    goal: () => host.goal(MAIN),
  };
}

async function flush(): Promise<void> {
  await settle(48);
  await new Promise<void>(resolve => setImmediate(resolve));
  await settle(48);
}

/** 主控正常完成一轮（真实用户消息触发，completed 权威结束）。 */
async function runNormalMainTurn(h: Harness, turnId: string, options: { beforeAfter?: () => void } = {}): Promise<void> {
  const agent = h.host.agents.get(MAIN)!;
  h.host.setTimeline(MAIN, [
    { turnId, seqStart: 1, item: { type: "user_message", text: "继续推进需求", messageId: `u-${turnId}`, clientMessageId: `u-${turnId}`, source: "user" } },
    { turnId, seqStart: 2, item: { type: "assistant_message", text: "普通回复", messageId: `a-${turnId}`, clientMessageId: `a-${turnId}` } },
  ]);
  agent.status = "running";
  await h.engine.onTurnBefore({ agent: { id: MAIN, provider: "claude" }, turnId });
  options.beforeAfter?.();
  agent.status = "idle";
  agent.attentionReason = "finished";
  await h.engine.onTurnAfter({ agent: { id: MAIN, provider: "claude" }, turnId, outcome: { kind: "completed" } });
  await flush();
}

/** 主控自动续跑回合正常完成（入站是本插件 goal-continue，不是真实用户；守卫指纹不被用户回合 scrub 重置）。 */
async function runAutoMainTurn(h: Harness, turnId: string): Promise<void> {
  const agent = h.host.agents.get(MAIN)!;
  const messageId = `session-workbench:goal-continue:${MAIN}:r1-${turnId}:auto1`;
  h.host.setTimeline(MAIN, [
    { turnId, seqStart: 1, item: { type: "user_message", text: "【目标模式续跑】继续推进", messageId, clientMessageId: messageId, source: "plugin" } },
    { turnId, seqStart: 2, item: { type: "assistant_message", text: "普通回复", messageId: `a-${turnId}`, clientMessageId: `a-${turnId}` } },
  ]);
  agent.status = "running";
  await h.engine.onTurnBefore({ agent: { id: MAIN, provider: "claude" }, turnId });
  agent.status = "idle";
  agent.attentionReason = "finished";
  await h.engine.onTurnAfter({ agent: { id: MAIN, provider: "claude" }, turnId, outcome: { kind: "completed" } });
  await flush();
}

// ---------------------------------------------------------------------------
// ① 今天的真实空等场景：标 in_progress 的子会话已结束 + 另有可开工需求 → 唤醒主控一次且只一次
// ---------------------------------------------------------------------------

test("① 真实空等场景：in_progress 子会话已结束且另有可开工需求 → 主控被唤醒一次，忽略后同一事实不再重复提醒", async () => {
  const h = setup({
    autoDispatchQueue: true,
    goal: baseGoal(),
    items: [
      req("R83", { title: "需求守卫", status: "in_progress", revision: 3 }),
      req("R84", { title: "小需求并行", status: "pending", revision: 1 }),
    ],
  });
  // 子会话 S 已结束（idle），但仍带 requirement=R83 标签并挂在主控名下。
  h.host.addAgent(C1, { status: "idle", labels: { requirement: "R83", "paseo.parent-agent-id": MAIN } });
  await flush();

  await runNormalMainTurn(h, "t-today");
  const first = h.guardSends();
  assert.equal(first.length, 1, "必须主动唤醒主控一次");
  assert.ok(first[0]!.text.includes(GUARD_HEAD));
  assert.ok(first[0]!.text.includes("- R83") && first[0]!.text.includes("- R84"), "列出真实空着的 R83 与可开工 R84 及依据");
  assert.ok(first[0]!.text.includes("主控本轮未处理"));
  const goalAfterFirst = h.goal();
  const fp = goalAfterFirst.requirementWake?.remindedFingerprint;
  assert.equal(typeof fp, "string");
  assert.equal(goalAfterFirst.requirementWake?.pending, undefined);

  // 主控收到提醒后没开工、也没改需求，正常结束下一轮：普通续跑可继续，但需求守卫对同一组事实只提醒一次。
  assert.equal(h.host.agents.get(MAIN)!.status, "running", "正常续跑把主控带入新一轮");
  const autoTurn = await h.host.finishTurn(MAIN, { kind: "completed" }, { assistantText: "收到，稍后处理" });
  assert.ok(autoTurn);
  await flush();
  assert.equal(h.guardSends().length, 1, "同一组事实只提醒一次，绝不重复轰炸");
  assert.equal(h.goal().requirementWake?.remindedFingerprint, fp);
  // 第二轮仍然有普通续跑（守卫不关闭原有续跑机制），只是正文不再含守卫提醒。
  const continuations = h.sends().filter(call => call.text.includes("【目标模式续跑"));
  assert.ok(continuations.length >= 2, "普通续跑照常");
  assert.ok(continuations.slice(1).every(call => !call.text.includes(GUARD_HEAD)));
});

test("①-b 自动续跑回合正常结束也是主控正常结束：不会把更早的真实用户历史误判成用户抢发，事实变化照常再提醒", async () => {
  const h = setup({
    autoDispatchQueue: true,
    goal: baseGoal(),
    items: [req("R83", { title: "需求守卫", status: "in_progress", revision: 2 })],
  });
  h.host.addAgent(C1, { status: "idle", labels: { requirement: "R83", "paseo.parent-agent-id": MAIN } });
  await flush();
  await runNormalMainTurn(h, "t-auto-1");
  assert.equal(h.guardSends().length, 1);
  assert.equal(h.host.agents.get(MAIN)!.status, "running");
  // 主控在自动续跑回合 t2 期间，外部事实变化：新增一条空着需求 R84（旧指纹与新事实组不同）。
  h.state.items = [
    req("R83", { title: "需求守卫", status: "in_progress", revision: 2 }),
    req("R84", { title: "新空着需求", status: "pending", revision: 1 }),
  ];
  const t2 = await h.host.finishTurn(MAIN, { kind: "completed" }, { assistantText: "普通回复" });
  assert.ok(t2);
  await flush();
  // t2 期间新增的 R84 按「主控本轮处理」只豁免 t2 这一拍；主控忽略后进入下一自动回合 t3，t3 正常结束应就新事实组提醒。
  const t3 = await h.host.finishTurn(MAIN, { kind: "completed" }, { assistantText: "普通回复" });
  assert.ok(t3);
  await flush();
  const guards = h.guardSends();
  assert.equal(guards.length, 2, "自动续跑回合正常结束仍能就新事实提醒");
  assert.ok(guards[1]!.text.includes("- R83") && guards[1]!.text.includes("- R84"));
  assert.ok(!guards[1]!.text.includes("用户刚"));
});

test("①-c 空着提醒后主控派了带标签子会话（即使没改需求修订号）→ 清旧指纹；该会话结束 → 同一修订号也能重新提醒", async () => {
  const h = setup({
    autoDispatchQueue: false,
    goal: baseGoal(),
    items: [req("R83", { title: "需求守卫", status: "pending", revision: 1 })],
  });
  await runNormalMainTurn(h, "t-busy-1");
  assert.equal(h.guardSends().length, 1);
  const firstFp = h.goal().requirementWake.remindedFingerprint;
  assert.equal(typeof firstFp, "string");
  // 主控消费了挂起的普通续跑：进入自动回合 t2，并派出带 requirement=R83 的子会话（未改动需求条目）。
  assert.equal(await h.host.dispatchQueued(MAIN), true);
  await flush();
  const c83 = h.host.addAgent(C1, { status: "running", labels: { requirement: "R83", "paseo.parent-agent-id": MAIN } });
  const t2 = await h.host.finishTurn(MAIN, { kind: "completed" }, { assistantText: "已派单" });
  assert.ok(t2);
  await flush();
  assert.equal(h.goal().requirementWake, undefined, "确认有运行中带标签子会话后清掉旧已提醒指纹");
  assert.equal(h.guardSends().length, 1, "有人在做时不提醒");
  // 子会话结束（idle）→ 现有观察唤醒主控；同一需求同一修订号重新变为空着 → 必须再次提醒。
  c83.status = "idle";
  await h.engine.onAgentUpdate({ kind: "upsert", agent: structuredClone(c83) });
  await flush();
  await h.host.clock.advance(1500);
  await flush();
  const guards = h.guardSends();
  assert.equal(guards.length, 2, "会话结束后重新提醒一次");
  assert.ok(guards[1]!.text.includes("- R83"));
  assert.notEqual(h.goal().requirementWake?.remindedFingerprint, undefined);
});

// ---------------------------------------------------------------------------
// ② 等待其他子会话 hasWaitingWork：专用 goal-requirement-wake 只提醒空着需求且不污染目标状态
// ---------------------------------------------------------------------------

test("② 等待其他子会话：普通续跑仍被抑制，专用 goal-requirement-wake 只提醒空着需求，不动计数/等待事实", async () => {
  const h = setup({
    autoDispatchQueue: false,
    goal: baseGoal(),
    items: [
      req("R83", { title: "在跑的 R83", status: "in_progress", revision: 2 }),
      req("R84", { title: "空着的 R84", status: "pending", revision: 1 }),
      req("R85", { title: "空着的 R85", status: "pending", revision: 1 }),
    ],
  });
  // 主控直接子会话仍 running 的 R83：有人在做；R84/R85 无执行者。
  h.host.addAgent(C1, { status: "running", labels: { requirement: "R83", "paseo.parent-agent-id": MAIN } });
  await flush();

  await runNormalMainTurn(h, "t-wait");
  const guard = h.guardSends();
  assert.equal(guard.length, 1, "等待期间只发一条专用提醒");
  assert.ok(String(guard[0]!.messageId).startsWith(WAKE_PREFIX));
  assert.equal(guard[0]!.activeTurnBehavior, "queue");
  assert.ok(guard[0]!.text.includes("- R84") && guard[0]!.text.includes("- R85"));
  assert.ok(!guard[0]!.text.includes("- R83"), "有人在做且仍在排队的 R83 不得被列为空着");
  assert.ok(!h.sends().some(call => call.text.includes("【目标模式续跑")), "等待子会话时普通续跑规则不得被破坏");
  const goal = h.goal();
  assert.equal(goal.waitingLocal, true, "等待本机子会话的事实保留");
  assert.equal(goal.continuationCount, 0, "专用提醒不计入自动续跑次数");
  assert.equal(goal.awaitingAutoTurn, undefined);
  assert.equal(goal.continuationIntent, undefined);
  assert.equal(goal.autoTurn, undefined);
  assert.equal(goal.noProgressCount ?? 0, 0);
  assert.equal(typeof goal.requirementWake?.remindedFingerprint, "string");
  assert.equal(goal.requirementWake?.pending, undefined);
  // 排队中的提醒尚未被主控消费，队列里仍是这一条；同一组事实再次唤醒不追加第二条。
  await h.engine.onAgentUpdate({ kind: "upsert", agent: { id: C2, status: "running", labels: { requirement: "R99", "paseo.parent-agent-id": MAIN } } });
  await flush();
  assert.equal(h.guardSends().length, 1);
  assert.equal(h.host.pendingQueueFor(MAIN).length, 1);
});

test("②-b 等待远端子会话：recordRemoteHosts 写入的 remoteWait 不被专用提醒清空或改写", async () => {
  const h = setup({
    autoDispatchQueue: false,
    goal: baseGoal(),
    items: [
      req("R83", { title: "远端在跑", status: "in_progress", revision: 2 }),
      req("R84", { title: "本机空着", status: "pending", revision: 1 }),
    ],
    mainPatch: { waitingOn: 1, localWaitingOn: 0 },
    remotes: [{ serverId: "srv_remote", label: "家-pc", status: "online", children: [{ agentId: C2, status: "running", labels: { requirement: "R83", "paseo.parent-agent-id": MAIN } }] }],
  });
  await runNormalMainTurn(h, "t-remote-wait");
  const guard = h.guardSends();
  assert.equal(guard.length, 1);
  assert.ok(guard[0]!.text.includes("- R84") && !guard[0]!.text.includes("- R83"));
  const goal = h.goal();
  assert.deepEqual((goal.remoteWait?.hosts ?? []).map((row: any) => row.serverId), ["srv_remote"], "远端等待事实保留");
  assert.equal(goal.continuationCount, 0);
  assert.equal(goal.continuationIntent, undefined);
  assert.equal(goal.waitingLocal, undefined);
  assert.ok(!h.sends().some(call => call.text.includes("【目标模式续跑")));
});

// ---------------------------------------------------------------------------
// ③ 所有剩余需求都有真实依赖或 waiting → 零提醒
// ---------------------------------------------------------------------------

test("③ 所有剩余需求都有真实依赖或在等用户 → 零守卫提醒，普通续跑照常且不写去重字段", async () => {
  const h = setup({
    autoDispatchQueue: false,
    goal: baseGoal(),
    items: [
      req("R82", { title: "等用户确认的 R82", status: "waiting", revision: 2 }),
      req("R83", { title: "等 R82", status: "pending", blockedBy: [{ id: "R82", evidence: "shared/requirements.ts" }] }),
      req("R84", { title: "等用户确认", status: "waiting" }),
    ],
  });
  await runNormalMainTurn(h, "t-deps");
  assert.equal(h.guardSends().length, 0);
  assert.ok(!h.sends().some(call => call.text.includes(GUARD_HEAD)));
  assert.equal(h.goal().requirementWake, undefined);
  const normal = h.sends().filter(call => call.text.includes("【目标模式续跑"));
  assert.equal(normal.length, 1, "守卫沉默不影响现有续跑机制");
  assert.ok(normal[0]!.text.includes("<session-requirements-open>"));
});

// ---------------------------------------------------------------------------
// ④ 远端主机离线 → 未知，冻结旧指纹，零误报
// ---------------------------------------------------------------------------

test("④ 远端主机离线：空着需求记未知，不提醒、不清空也不改写已持久化的旧指纹", async () => {
  const oldState = { remindedFingerprint: "0123456789abcdef", remindedAt: BASE - 1000 };
  const h = setup({
    autoDispatchQueue: false,
    goal: baseGoal({ requirementWake: oldState as any }),
    items: [req("R83", { title: "无法确认的需求", status: "pending", revision: 1 })],
    remotes: [{ serverId: "srv_home", label: "家-pc", status: "offline", connectedAt: null }],
  });
  await runAutoMainTurn(h, "t-offline");
  assert.equal(h.guardSends().length, 0, "离线主机上的情况未知，不得误报空着");
  assert.ok(!h.sends().some(call => call.text.includes(GUARD_HEAD)));
  const state = h.goal().requirementWake;
  assert.equal(state.remindedFingerprint, "0123456789abcdef", "旧指纹冻结保留");
  assert.equal(state.remindedAt, BASE - 1000);
  assert.equal(state.pending, undefined);
  // 恢复在线且确实没有带标签运行子会话：同一事实指纹若与旧值不同才可提醒；若相同则去重。
  const h2 = setup({
    autoDispatchQueue: false,
    goal: baseGoal({ requirementWake: oldState as any }),
    items: [req("R83", { title: "无法确认的需求", status: "pending", revision: 1 })],
    remotes: [{ serverId: "srv_home", label: "家-pc", status: "online", children: [] }],
  });
  await runAutoMainTurn(h2, "t-offline");
  assert.equal(h2.guardSends().length, 1, "主机恢复且事实与旧指纹不同 → 新事实可提醒");
});

// ---------------------------------------------------------------------------
// ⑤ 用户暂停/停止、真实用户消息刚到达、重启 pending/remindedFingerprint 去重
// ---------------------------------------------------------------------------

async function waitingHarnessWithQueuedGuard(): Promise<Harness> {
  const h = setup({
    autoDispatchQueue: false,
    goal: baseGoal(),
    items: [
      req("R83", { title: "在跑的 R83", status: "in_progress", revision: 2 }),
      req("R84", { title: "空着的 R84", status: "pending", revision: 1 }),
    ],
  });
  h.host.addAgent(C1, { status: "running", labels: { requirement: "R83", "paseo.parent-agent-id": MAIN } });
  await runNormalMainTurn(h, "t-queued");
  assert.equal(h.guardSends().length, 1);
  assert.equal(h.host.pendingQueueFor(MAIN).filter(item => item.messageId.startsWith(WAKE_PREFIX)).length, 1);
  return h;
}

test("⑤-暂停 用户暂停目标：撤回排队中的守卫提醒并清空守卫状态，零新增提醒", async () => {
  const h = await waitingHarnessWithQueuedGuard();
  const sentBefore = h.guardSends().length;
  await h.engine.control({ agentId: MAIN, action: "pause" });
  await flush();
  assert.equal(h.goal().paused, true);
  assert.equal(h.goal().requirementWake, undefined);
  const queuedGuard = h.host.queue.filter(item => item.agentId === MAIN && item.messageId.startsWith(WAKE_PREFIX));
  assert.ok(queuedGuard.length >= 1 && queuedGuard.every(item => item.state === "withdrawn"), "排队守卫消息必须撤回");
  assert.equal(h.guardSends().length, sentBefore, "暂停后不再发任何提醒");
  assert.equal(h.host.agents.get(MAIN)!.status, "idle", "暂停不发送暂停通知给未运行主控");
});

test("⑤-停止 用户停止/取消目标：撤回排队守卫提醒、清空状态、零新增提醒", async () => {
  const h = await waitingHarnessWithQueuedGuard();
  const sentBefore = h.guardSends().length;
  await h.engine.control({ agentId: MAIN, action: "cancel" });
  await flush();
  assert.equal(h.goal().active, false);
  assert.equal(h.goal().status, "cancelled");
  assert.equal(h.goal().requirementWake, undefined);
  const queuedGuard = h.host.queue.filter(item => item.agentId === MAIN && item.messageId.startsWith(WAKE_PREFIX));
  assert.ok(queuedGuard.length >= 1 && queuedGuard.every(item => item.state === "withdrawn"));
  assert.equal(h.guardSends().length, sentBefore);
});

test("⑤-用户插话 真实用户消息刚到达：让位并撤回排队守卫提醒、清空守卫状态，不抢占用户回合", async () => {
  const h = await waitingHarnessWithQueuedGuard();
  const sentBefore = h.guardSends().length;
  await h.host.api.agents.ref(MAIN).send("用户插话：先处理这个", { messageId: "user-interrupt-1", activeTurnBehavior: "steer" });
  await flush();
  assert.equal(h.goal().requirementWake, undefined, "真实用户回合使旧提醒作废");
  const queuedGuard = h.host.queue.filter(item => item.agentId === MAIN && item.messageId.startsWith(WAKE_PREFIX));
  assert.ok(queuedGuard.length >= 1 && queuedGuard.every(item => item.state === "withdrawn"), "排队提醒必须让位撤回");
  assert.equal(h.guardSends().length, sentBefore, "用户插话时不再追加提醒");
  assert.equal(h.host.agents.get(MAIN)!.status, "running");
  // 主控的最后一轮入站是真实用户消息本身，不会被改写或计入自动续跑。
  const goal = h.goal();
  assert.equal(goal.awaitingAutoTurn, undefined);
  assert.equal(goal.continuationIntent, undefined);
});

test("⑤-重启 remindedFingerprint：重启后同一事实不重复提醒，且不改写已送达指纹", async () => {
  const h = await waitingHarnessWithQueuedGuard();
  const fp = h.goal().requirementWake.remindedFingerprint;
  assert.equal(typeof fp, "string");
  const sentBefore = h.guardSends().length;
  // 同一宿主上模拟插件进程重启：新建引擎实例，旧实例不再收事件。
  h.host.hookSink = null;
  const tx = new MetadataTransactionManager(h.host.api.agents);
  let nonce = 0;
  const restarted = new GoalEngine({
    tx, paseo: h.host.api, clock: h.host.clock, nonce: () => `restart${++nonce}`,
    getOpenRequirements: async () => h.state.items,
  });
  await restarted.startupScan();
  await flush();
  assert.equal(h.guardSends().length, sentBefore, "重启后同一组事实不重复提醒");
  assert.equal(h.goal().requirementWake.remindedFingerprint, fp);
  assert.equal(h.goal().requirementWake.pending, undefined);
  await restarted.dispose();
});

test("⑤-重启 pending：已落盘待发提醒（含已送达但未回写）按原 messageId 核对/续传恰好一次，随后指纹去重", async () => {
  // 先真实跑出一次守卫提醒，取得当前事实指纹 F、messageId M 与正文 T。
  const source = await waitingHarnessWithQueuedGuard();
  const goalWithDelivery = structuredClone(source.host.goal(MAIN));
  const fp: string = goalWithDelivery.requirementWake.remindedFingerprint;
  const queued = source.host.queue.find(item => item.agentId === MAIN && item.messageId.startsWith(WAKE_PREFIX))!;
  const messageId = queued.messageId;
  const text = queued.text;
  assert.equal(typeof fp, "string");
  assert.ok(messageId.startsWith(WAKE_PREFIX));

  const pendingState = { pending: { fingerprint: fp, messageId, text, at: BASE, attempts: 0 } };
  const items = [
    req("R83", { title: "在跑的 R83", status: "in_progress", revision: 2 }),
    req("R84", { title: "空着的 R84", status: "pending", revision: 1 }),
  ];

  // 情形 A：崩溃前发送其实已被宿主受理（时间线留有同 messageId）→ 重启只核对并回写，绝不重发。
  const hostDelivered = new R57FakeHost({ start: BASE, autoDispatchQueue: false });
  installHosts(hostDelivered, []);
  hostDelivered.addAgent(C1, { status: "running", labels: { requirement: "R83", "paseo.parent-agent-id": MAIN } });
  hostDelivered.addAgent(MAIN, { status: "idle", provider: "claude", model: "m1", labels: {}, metadata: { [GOAL_METADATA_KEY]: { ...structuredClone(goalWithDelivery), requirementWake: pendingState } } });
  hostDelivered.setTimeline(MAIN, [{ turnId: "guard-turn-old", seqStart: 1, item: { type: "user_message", text, messageId, clientMessageId: messageId, source: "plugin" } }]);
  const hA = setup({ host: hostDelivered, items });
  await hA.engine.startupScan();
  await flush();
  assert.equal(hA.guardSends().length, 0, "已送达的 pending 不重发");
  assert.equal(hA.goal().requirementWake?.pending, undefined);
  assert.equal(hA.goal().requirementWake?.remindedFingerprint, fp);

  // 情形 B：崩溃发生在发送前（时间线/队列均无记录）→ 重启用原 messageId 续传一次并回写指纹。
  const hostUnsent = new R57FakeHost({ start: BASE, autoDispatchQueue: false });
  installHosts(hostUnsent, []);
  hostUnsent.addAgent(C1, { status: "running", labels: { requirement: "R83", "paseo.parent-agent-id": MAIN } });
  hostUnsent.addAgent(MAIN, { status: "idle", provider: "claude", model: "m1", labels: {}, metadata: { [GOAL_METADATA_KEY]: { ...structuredClone(goalWithDelivery), requirementWake: pendingState } } });
  const hB = setup({ host: hostUnsent, items });
  await hB.engine.startupScan();
  await flush();
  const resent = hB.guardSends();
  assert.equal(resent.length, 1, "待发提醒续传恰好一次");
  assert.equal(resent[0]!.messageId, messageId, "重发沿用原 messageId，不换号");
  assert.equal(resent[0]!.text, text);
  assert.equal(hB.goal().requirementWake?.pending, undefined);
  assert.equal(hB.goal().requirementWake?.remindedFingerprint, fp);
  await hB.engine.dispose();

  // 再次重启：remindedFingerprint 生效，同一事实零新增提醒。
  hostUnsent.hookSink = null;
  const tx = new MetadataTransactionManager(hostUnsent.api.agents);
  const again = new GoalEngine({ tx, paseo: hostUnsent.api, clock: hostUnsent.clock, nonce: () => "again1", getOpenRequirements: async () => items });
  await again.startupScan();
  await flush();
  assert.equal(hB.guardSends().length, 1, "重启后 remindedFingerprint 去重，不再提醒");
  await again.dispose();
  await hA.engine.dispose();
});
