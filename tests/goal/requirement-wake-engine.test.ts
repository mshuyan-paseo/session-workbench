import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { GoalEngine } from "../../server/goal/engine.ts";
import { MetadataTransactionManager } from "../../server/metadata-tx.ts";
import { GOAL_METADATA_KEY, newGoalDoc, type GoalDoc } from "../../shared/goal/contracts.ts";
import type { RequirementItem } from "../../shared/contracts.ts";
import { isOpenRequirement } from "../../shared/requirements.ts";
import { CHOICES_METADATA_KEY } from "../../shared/choices.ts";
import { fingerprintEmptyFacts, fingerprintRequirementWakeFacts } from "../../shared/requirement-wake.ts";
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
const WAIT_HEAD = "【需求守卫 · 待确认失联（waiting_without_card）请立即处理】";
const WAKE_PREFIX = "session-workbench:goal-requirement-wake:";
/** v0.6.3 真实旧 v3 指纹：失联 R2/rev3/bound c-old，旧公式含 revision，与状态机/绑定卡号无关。 */
const LEGACY_V3_R2_REV3 = createHash("sha256")
  .update(JSON.stringify({ v: 3, items: [], unassigned: [], waitingWithoutCard: ["waiting_without_card:R2:3"] }))
  .digest("hex").slice(0, 16);

interface RemoteSpec {
  serverId: string;
  label?: string;
  status: "online" | "offline" | "error" | "disabled" | "connecting";
  connectedAt?: string | null;
  enabled?: boolean;
  children?: Array<{ agentId: string; status: string; labels?: Record<string, string>; title?: string }>;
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
            return { entries: rows.map(agent => ({ agent: { id: agent.agentId, status: agent.status, labels: structuredClone(agent.labels ?? {}), ...(agent.title !== undefined ? { title: agent.title } : {}) } })), pageInfo: { hasMore: false } };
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
  getOpenRequirements?: () => Promise<readonly RequirementItem[]>;
  getAllRequirements?: () => Promise<readonly RequirementItem[]>;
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
    // R152：本文件聚焦守卫正文/去重/投递/重启迁移语义；静置 5 分钟门槛与有子会话在跑静默由 r152-quiet-guard.test.ts 专项覆盖。
    // 这里显式注入 0ms 阈值等价于“已满足 0 在跑且静置到期”，保留既有用例原意。
    requirementWakeQuietIdleMs: 0,
    getOpenRequirements: options.getOpenRequirements ?? (async () => state.items),
    ...(options.getAllRequirements ? { getAllRequirements: options.getAllRequirements } : {}),
  });
  host.hookSink = async event => {
    const provider = host.agents.get(event.agentId)?.provider ?? "claude";
    if (event.kind === "turn.before") await engine.onTurnBefore({ agent: { id: event.agentId, provider }, turnId: event.turnId });
    else await engine.onTurnAfter({ agent: { id: event.agentId, provider }, turnId: event.turnId, outcome: event.outcome });
  };
  return {
    host, engine, state, logs,
    sends: () => host.sendCalls.filter(call => call.agentId === MAIN),
    guardSends: () => host.sendCalls.filter(call => call.agentId === MAIN && (call.text.includes(GUARD_HEAD) || call.text.includes(WAIT_HEAD) || String(call.messageId).startsWith(WAKE_PREFIX))),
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
async function runAutoMainTurn(h: Harness, turnId: string, options: { progress?: boolean } = {}): Promise<void> {
  const agent = h.host.agents.get(MAIN)!;
  const messageId = `session-workbench:goal-continue:${MAIN}:r1-${turnId}:auto1`;
  const progressEntry = options.progress
    ? [{ turnId, seqStart: 3, item: { type: "tool_call", name: "bash", callId: `call-${turnId}`, arguments: { command: "echo progress" } } }]
    : [];
  h.host.setTimeline(MAIN, [
    { turnId, seqStart: 1, item: { type: "user_message", text: "【目标模式续跑】继续推进", messageId, clientMessageId: messageId, source: "plugin" } },
    ...progressEntry,
    { turnId, seqStart: options.progress ? 4 : 2, item: { type: "assistant_message", text: "普通回复", messageId: `a-${turnId}`, clientMessageId: `a-${turnId}` } },
  ]);
  agent.status = "running";
  await h.engine.onTurnBefore({ agent: { id: MAIN, provider: "claude" }, turnId });
  agent.status = "idle";
  agent.attentionReason = "finished";
  await h.engine.onTurnAfter({ agent: { id: MAIN, provider: "claude" }, turnId, outcome: { kind: "completed" } });
  await flush();
}

/** 给当前正在运行的宿主自动回合追加一次真实 tool_call，使目标是「有进展地正常完成」（避免 3 次无进展自然受阻干扰守卫计数断言）。 */
function markRunningHostTurnProgress(h: Harness): void {
  const turnId = [...(h.host.timelines.get(MAIN) ?? [])].reverse().find(entry => typeof entry.turnId === "string" && entry.turnId.startsWith("host-turn-"))?.turnId;
  assert.ok(turnId, "当前应有正在运行的宿主回合");
  h.host.pushEntries(MAIN, [{ turnId, seqStart: 900, item: { type: "tool_call", name: "bash", callId: `call-${turnId}`, arguments: { command: "echo progress" } } }]);
}

// ---------------------------------------------------------------------------
// ① 今天的真实空等场景：标 in_progress 的子会话已结束 + 另有可开工需求 → 唤醒主控一次且只一次
// ---------------------------------------------------------------------------

test("① 真实空等场景：in_progress 子会话已结束且另有可开工需求 → 主控被唤醒；忽略后下一正常回合再次提醒（R92.3，上限 3）", async () => {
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

  // 主控收到提醒后没开工、也没改需求，正常结束下一轮：按 R92.3 同一组空着事实可再次提醒（第 2 次），普通续跑照常。
  assert.equal(h.host.agents.get(MAIN)!.status, "running", "正常续跑把主控带入新一轮");
  const autoTurn = await h.host.finishTurn(MAIN, { kind: "completed" }, { assistantText: "收到，稍后处理" });
  assert.ok(autoTurn);
  await flush();
  assert.equal(h.guardSends().length, 2, "又正常结束新的一轮仍未处理 → 第 2 次提醒");
  assert.ok(h.guardSends()[1]!.text.includes("- R83") && h.guardSends()[1]!.text.includes("- R84"));
  assert.equal(h.goal().requirementWake?.remindedFingerprint, fp);
  assert.equal(h.goal().requirementWake?.remindedCount, 2);
  assert.equal(h.goal().requirementWake?.remindedTurnId, autoTurn);
  // 普通续跑机制不受影响（守卫不关闭原有续跑），且仍附带同一事实组的提醒正文。
  const continuations = h.sends().filter(call => call.text.includes("【目标模式续跑"));
  assert.ok(continuations.length >= 2, "普通续跑照常");
  assert.ok(continuations.every(call => call.text.includes(GUARD_HEAD)));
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
  const reminderOf = (call: { text: string }): string => call.text.slice(call.text.lastIndexOf(GUARD_HEAD));
  // t2 期间新增的 R84 被记为主控本轮处理（不算空着）：t2 正常结束仍是同一组空着事实（仅 R83），
  // 但这是主控又正常结束的新一轮 → 按 R92.3 再次提醒（第 2 次），且不误判成用户抢发。
  let guards = h.guardSends();
  assert.equal(guards.length, 2, "自动续跑回合正常结束也是主控正常结束：同一事实再次提醒");
  assert.ok(reminderOf(guards[1]!).includes("- R83") && !reminderOf(guards[1]!).includes("- R84"), "本轮新增的 R84 按主控本轮处理不算空着");
  assert.ok(!guards[1]!.text.includes("用户刚"));
  assert.equal(h.goal().requirementWake?.remindedCount, 2, "同一事实组累计到第 2 次");
  assert.equal(h.goal().requirementWake?.remindedTurnId, t2);
  // 主控忽略后进入下一自动回合 t3，t3 正常结束：R84 不再被本轮豁免，空着集合变为 R83+R84（新指纹）→ 新事实组从第 1 次计。
  const t3 = await h.host.finishTurn(MAIN, { kind: "completed" }, { assistantText: "普通回复" });
  assert.ok(t3);
  await flush();
  guards = h.guardSends();
  assert.equal(guards.length, 3, "自动续跑回合正常结束仍能就新事实提醒");
  assert.ok(reminderOf(guards[2]!).includes("- R83") && reminderOf(guards[2]!).includes("- R84"));
  assert.ok(!guards[2]!.text.includes("用户刚"));
  assert.equal(h.goal().requirementWake?.remindedCount, 1, "新事实组重新从第 1 次计");
  assert.equal(h.goal().requirementWake?.remindedTurnId, t3);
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
  await h.host.clock.advance(3000);
  await flush();
  const guards = h.guardSends();
  assert.equal(guards.length, 2, "会话结束后重新提醒一次");
  assert.ok(guards[1]!.text.includes("- R83"));
  assert.notEqual(h.goal().requirementWake?.remindedFingerprint, undefined);
});

// ---------------------------------------------------------------------------
// ② 等待其他子会话 hasWaitingWork：专用 goal-requirement-wake 只提醒空着需求且不污染目标状态
// ---------------------------------------------------------------------------

test("② 等待其他子会话（R152）：普通续跑仍被抑制；running 子会话存在期间静默不催派空着需求，不动计数/等待事实", async () => {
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
  assert.equal(guard.length, 0, "R152：有子会话在跑（即使另有空着 R84/R85）一律静默不发空着催派");
  assert.ok(!h.sends().some(call => call.text.includes("【目标模式续跑")), "等待子会话时普通续跑规则不得被破坏");
  const goal = h.goal();
  assert.equal(goal.waitingLocal, true, "等待本机子会话的事实保留");
  assert.equal(goal.continuationCount, 0, "专用提醒不计入自动续跑次数");
  assert.equal(goal.awaitingAutoTurn, undefined);
  assert.equal(goal.continuationIntent, undefined);
  assert.equal(goal.autoTurn, undefined);
  assert.equal(goal.noProgressCount ?? 0, 0);
  assert.equal(goal.requirementWake, undefined, "静默期间不写 pending/reminded 冒充已提醒");
  // 新增另一个运行中子会话仍保持静默，不追加任何守卫消息。
  await h.engine.onAgentUpdate({ kind: "upsert", agent: { id: C2, status: "running", labels: { requirement: "R99", "paseo.parent-agent-id": MAIN } } });
  await flush();
  assert.equal(h.guardSends().length, 0);
  assert.equal(h.host.pendingQueueFor(MAIN).filter(item => item.messageId.startsWith(WAKE_PREFIX)).length, 0);
});

test("②-b 等待远端子会话（R152）：远端有 running 子会话时同样静默；recordRemoteHosts 写入的 remoteWait 保持不变", async () => {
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
  assert.equal(guard.length, 0, "远端启用主机仍有 running 子会话 → 不是 0 在跑，绝不催派空着需求");
  assert.ok(!h.sends().some(call => call.text.includes(GUARD_HEAD)));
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

test("③ 所有剩余需求都有真实依赖或在有效等用户（活跃卡）→ 零守卫提醒，目标停在等待你确认不空转、不写去重字段", async () => {
  const h = setup({
    autoDispatchQueue: false,
    goal: baseGoal(),
    items: [
      req("R82", { title: "等用户确认的 R82", status: "waiting", revision: 2 }),
      req("R83", { title: "等 R82", status: "pending", blockedBy: [{ id: "R82", evidence: "shared/requirements.ts" }] }),
      req("R84", { title: "等用户确认", status: "waiting" }),
    ],
  });
  // R112：合法 waiting 必须存在活跃待确认卡片（守卫从同一 metadata 快照判定），否则会正确报待确认失联。
  h.host.agents.get(MAIN)!.metadata[CHOICES_METADATA_KEY] = {
    version: 1, agentId: MAIN, nextSeq: 2, archivedAt: null, updatedAt: BASE,
    cards: {
      "c-1": {
        cardId: "c-1", inputKey: "k-valid-waiting", title: "等用户确认", mode: "single", allowNote: false, groups: [],
        items: [{ id: "done", label: "我已完成，请继续", defaultChecked: true }],
        actions: [{ id: "confirm", label: "确认并继续", kind: "primary", submitsSelections: true }],
        createdAt: BASE, expiresAt: BASE + 600_000, submission: null, resolved: null,
      },
    },
  };
  await runNormalMainTurn(h, "t-deps");
  assert.equal(h.guardSends().length, 0);
  assert.ok(!h.sends().some(call => call.text.includes(GUARD_HEAD)));
  assert.equal(h.goal().requirementWake, undefined);
  // R112：有效 waiting 现在必须有活跃待确认卡；此时由既有 R50 waiting_user 逻辑接管，不自动续跑空转。
  const normal = h.sends().filter(call => call.text.includes("【目标模式续跑"));
  assert.equal(normal.length, 0, "有效 waiting + 活跃卡时目标停在等待你确认，守卫不发送、普通续跑也不空转");
  assert.equal(h.host.clock.pendingAt()[0], BASE + 600_000, "仅保留待确认卡最早到期唤醒");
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
      // R152：有子会话在跑时不再催派空着需求；等待期专用提醒改由 R112 waiting_without_card 失联守卫独立触发，
      // 继续覆盖专用 pending 的暂停/停止/用户插话撤回、重启续传、有界放弃与 R125 合并等投递机制。
      req("R86", { title: "等待确认卡失联的 R86", status: "waiting", revision: 1 }),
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
    requirementWakeQuietIdleMs: 0,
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
  const again = new GoalEngine({ tx, paseo: hostUnsent.api, clock: hostUnsent.clock, nonce: () => "again1", requirementWakeQuietIdleMs: 0, getOpenRequirements: async () => items });
  await again.startupScan();
  await flush();
  assert.equal(hB.guardSends().length, 1, "重启后 remindedFingerprint 去重，不再提醒");
  await again.dispose();
  await hA.engine.dispose();
});

// ---------------------------------------------------------------------------
// 派单 245-R88 审查整改回归（F-01/F-02/F-04 与 S/O 项）
// ---------------------------------------------------------------------------

test("F-01a 专用提醒确认失败一次后送达完成：不独占 reconcile，正常 goal-continue 按期发送且 running 时不空转定时器", async () => {
  const h = setup({
    autoDispatchQueue: false,
    goal: baseGoal(),
    items: [
      req("R83", { title: "在跑的 R83", status: "in_progress", revision: 2 }),
      req("R84", { title: "空着的 R84", status: "pending", revision: 1 }),
      req("R86", { title: "等待确认卡失联的 R86", status: "waiting", revision: 1 }),
    ],
  });
  const c83 = h.host.addAgent(C1, { status: "running", labels: { requirement: "R83", "paseo.parent-agent-id": MAIN } });
  await flush();
  h.host.queueListError = new Error("queue list transport down");
  await runNormalMainTurn(h, "t-confirm");
  const first = h.guardSends();
  assert.equal(first.length, 1);
  const pending = h.goal().requirementWake?.pending;
  assert.ok(pending, "首次确认未知只 bump 保留 pending 待核对");
  assert.equal(pending.attempts, 1);
  assert.equal(pending.lastAttemptAt, BASE);
  assert.ok(pending.deadline > BASE, "pending 必须有有界截止时间");

  // 宿主随后真实消费该排队提醒，进入 guard 回合（主控 running）；queued 已送达、查询已恢复。
  c83.status = "idle";
  h.host.queueListError = null;
  assert.equal(await h.host.dispatchQueued(MAIN), true);
  await flush();
  assert.equal(h.host.agents.get(MAIN)!.status, "running");
  assert.equal(h.goal().waitingLocal, true, "S-03：guard 来源回合不得误清 waitingLocal");
  assert.equal(h.host.clock.pendingCount(), 0, "主控 running 时不得为专用 pending 安排空转定时器");

  // 主控在 guard 回合完成了实际工作：R83 关闭、R84 开工；回合正常结束。
  h.state.items = [
    req("R83", { title: "在跑的 R83", status: "done", revision: 3 }),
    req("R84", { title: "空着的 R84", status: "in_progress", revision: 2 }),
  ];
  const guardTurn = await h.host.finishTurn(MAIN, { kind: "completed" }, { assistantText: "已开工 R84" });
  assert.ok(guardTurn);
  await flush();
  assert.equal(h.goal().requirementWake?.pending, undefined, "确认已送达后自动清 pending");
  // 释放本机等待稳定窗与既有等待观察调度后，普通 goal-continue 必须按期发送，不被守卫恢复分支吞掉。
  await h.host.clock.advance(3000, 250);
  await flush();
  const continuations = h.sends().filter(call => call.text.includes("【目标模式续跑"));
  assert.equal(continuations.length, 1, "正常 goal-continue 仍按期发送");
  assert.ok(!continuations[0]!.text.includes(GUARD_HEAD), "已完成/已提醒的同轮工作不重复附带守卫提醒");
  assert.equal(h.guardSends().length, 1, "专用提醒不换号重发");
});

test("F-01b 专用提醒确认持续 unknown：有界上限后落盘释放为 abandoned，不无限轮询也不堵死正常续跑", async () => {
  const h = setup({
    autoDispatchQueue: false,
    goal: baseGoal(),
    items: [
      req("R83", { title: "在跑的 R83", status: "in_progress", revision: 2 }),
      req("R84", { title: "空着的 R84", status: "pending", revision: 1 }),
      req("R86", { title: "等待确认卡失联的 R86", status: "waiting", revision: 1 }),
    ],
  });
  const c83 = h.host.addAgent(C1, { status: "running", labels: { requirement: "R83", "paseo.parent-agent-id": MAIN } });
  await flush();
  h.host.queueListError = new Error("queue list transport down");
  await runNormalMainTurn(h, "t-bounded");
  const fp = h.goal().requirementWake?.pending?.fingerprint;
  assert.equal(typeof fp, "string");
  assert.equal(h.guardSends().length, 1);
  // 主控空闲等待子会话期间持续 unknown：只能按退避有界重试，达到上限/截止后释放。
  await h.host.clock.advance(3 * 60_000, 1000);
  await flush();
  const bounded = h.goal().requirementWake;
  assert.equal(bounded?.pending, undefined, "持续 unknown 超过有界上限后必须清除 pending");
  assert.equal(bounded?.abandonedFingerprint, fp, "释放后落盘可诊断的放弃指纹，阻断同事实立即重建轮询");
  assert.equal(bounded?.remindedFingerprint, undefined, "未确认送达不得冒充已提醒");
  assert.equal(h.guardSends().length, 1, "核对未知期间不换号重发、不无限新增提醒");

  // 远超释放时刻仍不再为守卫空转，也不再对同一事实重建提醒。
  const callsAfterRelease = h.host.calls.length;
  await h.host.clock.advance(5 * 60_000, 2000);
  await flush();
  assert.equal(h.guardSends().length, 1, "abandoned 同事实不自动重试");
  assert.ok(h.goal().requirementWake?.pending === undefined);
  // 子会话结束、等待稳定窗释放后，正常 goal-continue 照常发送（不被守卫 pending 堵死）。
  // 同时 R83 已被主控完成关闭、R84 也已开工关闭：仅剩与 abandoned 完全相同的 R86 waiting 失联事实。
  h.state.items = [
    req("R83", { title: "在跑的 R83", status: "done", revision: 3 }),
    req("R84", { title: "已开工完成", status: "done", revision: 2 }),
    req("R86", { title: "等待确认卡失联的 R86", status: "waiting", revision: 1 }),
  ];
  c83.status = "idle";
  await h.engine.onAgentUpdate({ kind: "upsert", agent: structuredClone(c83) });
  await flush();
  await h.host.clock.advance(3000, 250);
  await flush();
  const continuations = h.sends().filter(call => call.text.includes("【目标模式续跑"));
  assert.ok(continuations.length >= 1, "释放后正常续跑恢复发送");
  assert.equal(h.guardSends().length, 1, "正常续跑恢复后也不得把 abandoned 同事实再当提醒发送");
  assert.ok(h.host.calls.length >= callsAfterRelease);
});

test("F-02 同一回合重复 reconcile 仍保留 main_handled：onChoicesChanged 二次触发绝不重提醒或误报 R83 未处理", async () => {
  const h = setup({
    autoDispatchQueue: false,
    goal: baseGoal(),
    items: [
      req("R83", { title: "需求 R83", status: "in_progress", revision: 2 }),
      req("R84", { title: "需求 R84", status: "pending", revision: 1 }),
    ],
  });
  await flush();
  const main = h.host.agents.get(MAIN)!;
  const turnId = "t-same-turn";
  h.host.setTimeline(MAIN, [
    { turnId, seqStart: 1, item: { type: "user_message", text: "继续推进", messageId: `u-${turnId}`, clientMessageId: `u-${turnId}`, source: "user" } },
    { turnId, seqStart: 2, item: { type: "assistant_message", text: "已更新 R83 进度", messageId: `a-${turnId}`, clientMessageId: `a-${turnId}` } },
  ]);
  main.status = "running";
  await h.engine.onTurnBefore({ agent: { id: MAIN, provider: "claude" }, turnId });
  // 主控本轮真实更新 R83（revision 2→3），R84 仍空；R83 属本轮 main_handled，不得误列为空着。
  h.state.items = [
    req("R83", { title: "需求 R83", status: "in_progress", revision: 3, latestNote: "本轮已更新进度" }),
    req("R84", { title: "需求 R84", status: "pending", revision: 1 }),
  ];
  main.status = "idle";
  main.attentionReason = "finished";
  await h.engine.onTurnAfter({ agent: { id: MAIN, provider: "claude" }, turnId, outcome: { kind: "completed" } });
  await flush();
  const guards = h.guardSends();
  assert.equal(guards.length, 1);
  assert.ok(guards[0]!.text.includes("- R84"));
  const reminderText = guards[0]!.text.slice(guards[0]!.text.indexOf(GUARD_HEAD));
  assert.ok(!reminderText.includes("- R83") && !reminderText.includes("R83「"), "主控本轮更新的 R83 不算空着（普通续跑索引可列未闭项，但空着提醒段绝不点名）");
  const fp = h.goal().requirementWake?.remindedFingerprint;
  assert.equal(typeof fp, "string");

  // 同一 still-completed 回合被既有公开钩子再次 reconcile：main_handled 仍绑定当前 turnId。
  await h.engine.onChoicesChanged(MAIN);
  await flush();
  assert.equal(h.guardSends().length, 1, "同回合二次评估不得发第二条提醒");
  assert.ok(h.guardSends().every(call => {
    const reminder = call.text.slice(call.text.indexOf(GUARD_HEAD));
    return !reminder.includes("- R83") && !reminder.includes("R83「");
  }), "空着提醒段绝不把 R83 说成主控本轮未处理");
  assert.equal(h.goal().requirementWake?.remindedFingerprint, fp, "去重基线不被污染");
  // 第三次由子会话状态更新唤醒也不重提醒。
  await h.engine.onAgentUpdate({ kind: "upsert", agent: { id: C2, status: "idle", labels: { "paseo.parent-agent-id": MAIN } } });
  await flush();
  assert.equal(h.guardSends().length, 1);
});

test("F-04a 手动取消运行中的 guard 回合（turn.after canceled）：terminal user_stopped 清净 requirementWake", async () => {
  const h = await waitingHarnessWithQueuedGuard();
  assert.equal(h.goal().requirementWake.remindedFingerprint.length > 0, true);
  h.host.queueListError = null;
  assert.equal(await h.host.dispatchQueued(MAIN), true);
  await flush();
  assert.equal(h.host.agents.get(MAIN)!.status, "running");
  await h.host.finishTurn(MAIN, { kind: "canceled" });
  await flush();
  const goal = h.goal();
  assert.equal(goal.lastTurn?.outcome, "canceled");
  assert.equal(goal.obstruction?.reason, "user_stopped");
  assert.equal(goal.requirementWake, undefined, "手动取消必须清净 remindedFingerprint/pending 等守卫状态");
  assert.equal(goal.continuationIntent, undefined);
  assert.equal(h.guardSends().length, 1, "取消后不再新增提醒");
});

test("F-04b 普通续跑捎带 pending 且确认 lookup_only 后手动取消：continuationIntent 与 requirementWake.pending 一并清净无孤儿", async () => {
  const h = setup({
    autoDispatchQueue: false,
    goal: baseGoal(),
    items: [req("R83", { title: "空着的 R83", status: "pending", revision: 1 })],
  });
  await flush();
  h.host.queueListError = new Error("queue list transport down");
  await runNormalMainTurn(h, "t-attached");
  const before = h.goal();
  assert.ok(before.requirementWake?.pending, "续跑正文捎带的守卫提醒同事务落 pending");
  assert.ok(String(before.requirementWake.pending.messageId).includes(":goal-continue:"));
  assert.equal(before.continuationIntent?.lookupOnly, true);
  assert.equal(h.host.pendingQueueFor(MAIN).length, 1);
  // 宿主真实消费该续跑消息进入运行中回合，随后用户手动取消。
  h.host.queueListError = null;
  assert.equal(await h.host.dispatchQueued(MAIN), true);
  await flush();
  assert.equal(h.host.agents.get(MAIN)!.status, "running");
  await h.host.finishTurn(MAIN, { kind: "canceled" });
  await flush();
  const goal = h.goal();
  assert.equal(goal.lastTurn?.outcome, "canceled");
  assert.equal(goal.obstruction?.reason, "user_stopped");
  assert.equal(goal.continuationIntent, undefined);
  assert.equal(goal.requirementWake, undefined, "父续跑 pending 与指纹一并清净，绝不留跨重启孤儿");
});

test("R89 守卫衔接：受控插队 replacement 取代旧回合（nextTurnPending=true）只记 R，不清 requirementWake、不撤 guard、不写 user_stopped", async () => {
  const h = await waitingHarnessWithQueuedGuard();
  h.host.queueListError = null;
  const sentBefore = h.sends().length;
  // 宿主先消费等待期专用提醒，开始一个 running 的旧回合；随后 CHO/用户 interrupt 以新回合替换它。
  assert.equal(await h.host.dispatchQueued(MAIN), true);
  await flush();
  const running = h.host.agents.get(MAIN)!;
  assert.equal(running.status, "running");
  const turnId = [...(h.host.timelines.get(MAIN) ?? [])].reverse().find(entry => typeof entry.turnId === "string" && entry.turnId.startsWith("host-turn-"))?.turnId;
  assert.ok(turnId, "旧回合已进入 timeline");
  const wakeBefore = structuredClone(h.goal().requirementWake);
  assert.ok(wakeBefore?.remindedFingerprint, "等待期 guard 状态在位");
  // 宿主 replacement 公开事实：旧回合 canceled 时仍 running 且 nextTurnPending=true（R57 替身无 timeline.subscribe，走 fresh 快照回退）。
  running.status = "running";
  running.nextTurnPending = true;
  await h.engine.onTurnAfter({ agent: { id: MAIN, provider: "claude" }, turnId, outcome: { kind: "canceled", reason: "Canceled by provider" } });
  await flush();
  const goal = h.goal();
  assert.equal(goal.obstruction, undefined, "受控插队不是用户停止，不写 user_stopped");
  assert.equal(goal.lastTurn?.outcome, "canceled");
  assert.equal(goal.lastTurn?.interruptedByReplacement, true, "记 replacement 回合事实");
  assert.deepEqual(goal.requirementWake, wakeBefore, "R89 REPLACED 不传 clearRequirementWake：去重指纹/待发状态原样保留");
  assert.equal(h.host.calls.some(call => call.method === "queue.withdraw" && String(call.options?.messageId ?? "").startsWith(WAKE_PREFIX)), false, "不撤已提升/已受理的 guard 消息");
  assert.equal(h.sends().length, sentBefore, "插队取消本身不发送任何新的 guard/续跑消息");
});

test("②-c S-03 专用提醒被宿主真实消费进入 guard 回合后 waitingLocal 保留，续跑计数仍为零", async () => {
  const h = setup({
    autoDispatchQueue: true,
    goal: baseGoal(),
    items: [
      req("R83", { title: "在跑的 R83", status: "in_progress", revision: 2 }),
      req("R84", { title: "空着的 R84", status: "pending", revision: 1 }),
      req("R86", { title: "等待确认卡失联的 R86", status: "waiting", revision: 1 }),
    ],
  });
  h.host.addAgent(C1, { status: "running", labels: { requirement: "R83", "paseo.parent-agent-id": MAIN } });
  await flush();
  await runNormalMainTurn(h, "t-consumed");
  assert.equal(h.guardSends().length, 1);
  assert.equal(h.host.agents.get(MAIN)!.status, "running", "宿主真实消费专用提醒开始 guard 回合");
  const goal = h.goal();
  assert.equal(goal.waitingLocal, true, "guard 来源回合 onTurnBefore 不得清 waitingLocal");
  assert.equal(goal.continuationCount, 0);
  assert.equal(goal.continuationIntent, undefined);
  assert.equal(goal.awaitingAutoTurn, undefined);
  assert.equal(goal.autoTurn, undefined);
  assert.equal(goal.noProgressCount ?? 0, 0);
  assert.equal(typeof goal.requirementWake?.remindedFingerprint, "string");
  assert.equal(goal.requirementWake?.pending, undefined);
});

test("S-01 需求读取失败不当作确实为空：基线不可靠时本轮守卫降级不误报，下一正常回合恢复", async () => {
  let failOnce = true;
  const h = setup({
    autoDispatchQueue: false,
    goal: baseGoal(),
    items: [req("R83", { title: "需求 R83", status: "in_progress", revision: 2 })],
    getOpenRequirements: async () => {
      if (failOnce) { failOnce = false; throw new Error("metadata read failed Bearer secret-xyz"); }
      return h.state.items;
    },
  });
  await flush();
  await runNormalMainTurn(h, "t-read-fail");
  assert.equal(h.guardSends().length, 0, "读取失败语义为未知：不得把现存需求误认成主控新建或空着");
  assert.ok(!h.sends().some(call => call.text.includes(GUARD_HEAD)));
  // 下一回合正常读取：基线可靠，空着 R83 提醒一次。
  await runNormalMainTurn(h, "t-read-ok");
  assert.equal(h.guardSends().length, 1);
  assert.ok(h.guardSends()[0]!.text.includes("- R83"));
});

test("S-02 真实用户消息判定查询失败时 fail-closed 让位：本轮零提醒，不抢发", async () => {
  const h = setup({
    autoDispatchQueue: false,
    goal: baseGoal(),
    items: [req("R83", { title: "需求 R83", status: "pending", revision: 1 })],
  });
  const originalRef = h.host.api.agents.ref.bind(h.host.api.agents);
  h.host.api.agents.ref = (agentId: string) => {
    const ref = originalRef(agentId);
    const originalFetch = ref.timeline.refetch.bind(ref.timeline);
    ref.timeline.refetch = async (options: any = {}) => {
      if (agentId === MAIN && options.limit === 20) throw new Error("timeline tail query down");
      return originalFetch(options);
    };
    return ref;
  };
  await flush();
  await runNormalMainTurn(h, "t-timeline-fail");
  assert.equal(h.guardSends().length, 0, "无法确认是否有新用户消息时必须让位");
  assert.ok(!h.sends().some(call => call.text.includes(GUARD_HEAD)));
});

test("O-02 所有开放需求已关闭而清空清单时，旧 remindedFingerprint 一并清净", async () => {
  const h = setup({
    autoDispatchQueue: false,
    goal: baseGoal({ requirementWake: { remindedFingerprint: "0123456789abcdef", remindedAt: BASE - 1000 } as any }),
    items: [],
  });
  await flush();
  await runAutoMainTurn(h, "t-empty");
  assert.equal(h.goal().requirementWake, undefined, "无开放需求且无 pending 时清掉旧已提醒指纹");
  assert.equal(h.guardSends().length, 0);
});

// ---------------------------------------------------------------------------
// 派单 240-B：R91 归属登记接线 / R92.3 守卫按轮再次提醒（持久计数封顶 3）
// ---------------------------------------------------------------------------

test("R91 引擎接线（R152）：运行中子会话登记在 R83 assignees 上不算未归属；有子会话在跑时不催派空着 R84，R112 waiting 失联独立提醒且不搭车空着段", async () => {
  const h = setup({
    autoDispatchQueue: false,
    goal: baseGoal(),
    items: [
      req("R83", { title: "已登记在办", status: "in_progress", assignees: [C1], revision: 2 }),
      req("R84", { title: "被旧标签误指的待办", status: "pending", revision: 1 }),
      req("R86", { title: "等待确认卡失联的 R86", status: "waiting", revision: 1 }),
    ],
  });
  h.host.addAgent(C1, { status: "running", labels: { requirement: "R84", "paseo.parent-agent-id": MAIN } });
  await flush();
  await runNormalMainTurn(h, "t-assignee");
  const guards = h.guardSends();
  assert.equal(guards.length, 1);
  assert.ok(guards[0]!.text.includes(WAIT_HEAD) && guards[0]!.text.includes("- R86"), "R112 waiting_without_card 独立及时");
  assert.ok(!guards[0]!.text.includes(GUARD_HEAD), "有子会话在跑绝不搭车催派空着需求");
  assert.ok(!guards[0]!.text.includes("- R84"), "R84 虽空着但有子会话在跑 → 静默不进本次提醒");
  assert.ok(!guards[0]!.text.includes("- R83"), "R83 有人在做不列入空着");
  assert.ok(!guards[0]!.text.includes(C1), "已登记会话不算未归属");
});

test("R91 引擎接线（R152）：远端运行中子会话未归属诊断保留完整 agentId/主机/标题/写法，并随 R112 waiting 失联提醒展示；空着需求不搭车", async () => {
  const h = setup({
    autoDispatchQueue: false,
    goal: baseGoal(),
    items: [
      req("R84", { title: "空着的 R84", status: "pending", revision: 1 }),
      req("R86", { title: "等待确认卡失联的 R86", status: "waiting", revision: 1 }),
    ],
    remotes: [{
      serverId: "srv_remote",
      label: "家-pc",
      status: "online",
      children: [{ agentId: C1, status: "running", labels: { "paseo.parent-agent-id": MAIN }, title: "远端同名会话" }],
    }],
  });
  await runNormalMainTurn(h, "t-remote-unassigned");
  const guards = h.guardSends();
  assert.equal(guards.length, 1);
  const text: string = guards[0]!.text;
  const reminder = text.slice(text.indexOf(WAIT_HEAD));
  assert.ok(text.includes(WAIT_HEAD) && reminder.includes("- R86"));
  assert.ok(!reminder.includes(GUARD_HEAD) && !reminder.includes("- R84"), "运行中子会话存在时空着 R84 不搭车催派");
  assert.ok(reminder.includes(C1), "完整 agentId");
  assert.ok(reminder.includes("srv_remote"), "主机");
  assert.ok(reminder.includes("远端同名会话"), "远端标题");
  assert.ok(reminder.includes("requirement_upsert") && reminder.includes("assignees"));
  assert.ok(reminder.includes(`"id":"R86"`) && reminder.includes(`"${C1}"`));
});

test("R92.3 第 1/2/3 次提醒逐轮递增并持久计数，同回合重复评估不重发，第 4 次起静默到事实变化", async () => {
  const h = setup({
    autoDispatchQueue: true,
    goal: baseGoal(),
    items: [req("R83", { title: "需求守卫", status: "in_progress", revision: 2 })],
  });
  h.host.addAgent(C1, { status: "idle", labels: { requirement: "R83", "paseo.parent-agent-id": MAIN } });
  await flush();
  await runNormalMainTurn(h, "t-repeat-1");
  let guards = h.guardSends();
  assert.equal(guards.length, 1, "第 1 次提醒");
  const fp = h.goal().requirementWake?.remindedFingerprint;
  assert.equal(typeof fp, "string");
  assert.deepEqual(
    { count: h.goal().requirementWake?.remindedCount, turnId: h.goal().requirementWake?.remindedTurnId },
    { count: 1, turnId: "t-repeat-1" },
    "计数与送达回合已持久化",
  );
  assert.equal(h.host.agents.get(MAIN)!.status, "running", "正常续跑进入下一轮");
  // 同一回合 T1 的重复 reconcile：绝不重复提醒，也不推进计数。
  await h.engine.onChoicesChanged(MAIN);
  await flush();
  await h.engine.onAgentUpdate({ kind: "upsert", agent: { id: C2, status: "idle", labels: { "paseo.parent-agent-id": MAIN } } });
  await flush();
  assert.equal(h.guardSends().length, 1, "同一回合重复评估不重发");
  assert.equal(h.goal().requirementWake?.remindedCount, 1);

  // 第 2 次：主控又正常结束新的一轮（自动续跑回合 completed），同一组事实仍未处理 → 再次提醒。
  markRunningHostTurnProgress(h);
  const t2 = await h.host.finishTurn(MAIN, { kind: "completed" }, { assistantText: "收到，稍后处理" });
  assert.ok(t2);
  await flush();
  guards = h.guardSends();
  assert.equal(guards.length, 2, "第 2 次提醒");
  assert.ok(guards[1]!.text.includes(GUARD_HEAD));
  assert.deepEqual(
    { count: h.goal().requirementWake?.remindedCount, turnId: h.goal().requirementWake?.remindedTurnId, fp: h.goal().requirementWake?.remindedFingerprint },
    { count: 2, turnId: t2, fp },
    "第 2 次送达后计数 2、送达回合为 T2（此时宿主已自动开始 T3，lastTurn 已清空属正常）",
  );
  // 同一回合 T2 再评估不重发。
  await h.engine.onChoicesChanged(MAIN);
  await flush();
  assert.equal(h.guardSends().length, 2);

  // 第 3 次：T3 正常结束仍无人处理。
  markRunningHostTurnProgress(h);
  const t3 = await h.host.finishTurn(MAIN, { kind: "completed" }, { assistantText: "又一轮普通回复" });
  assert.ok(t3);
  await flush();
  guards = h.guardSends();
  assert.equal(guards.length, 3, "第 3 次提醒");
  assert.ok(guards[2]!.text.includes(GUARD_HEAD));
  assert.deepEqual(
    { count: h.goal().requirementWake?.remindedCount, turnId: h.goal().requirementWake?.remindedTurnId, fp: h.goal().requirementWake?.remindedFingerprint },
    { count: 3, turnId: t3, fp },
  );

  // 第 4 次：T4 正常结束仍无人处理 → 静默到事实变化，普通续跑照常但不携带守卫段。
  markRunningHostTurnProgress(h);
  const t4 = await h.host.finishTurn(MAIN, { kind: "completed" }, { assistantText: "仍然只是普通回复" });
  assert.ok(t4);
  await flush();
  assert.equal(h.guardSends().length, 3, "第 4 次起静默");
  assert.ok(t4);
  assert.deepEqual(
    { count: h.goal().requirementWake?.remindedCount, turnId: h.goal().requirementWake?.remindedTurnId, fp: h.goal().requirementWake?.remindedFingerprint },
    { count: 3, turnId: t3, fp },
    "上限后不再推进计数也不丢基线",
  );
  const continuations = h.sends().filter(call => call.text.includes("【目标模式续跑"));
  assert.ok(continuations.length >= 4, "普通续跑机制不受影响");
  assert.ok(continuations[3]!.text.includes("【目标模式续跑") && !continuations[3]!.text.includes(GUARD_HEAD), "第 4 轮普通续跑照常发出且不再携带守卫段");
});

test("R92.3 重启恢复：持久计数在插件重启后不清零、启动扫描不重复发送，下一正常回合继续第 3 次后封顶", async () => {
  const h = setup({
    autoDispatchQueue: false,
    goal: baseGoal(),
    items: [req("R83", { title: "需求守卫", status: "in_progress", revision: 2 })],
  });
  h.host.addAgent(C1, { status: "idle", labels: { requirement: "R83", "paseo.parent-agent-id": MAIN } });
  await flush();
  // T1 真实用户回合正常结束：第 1 次提醒（附带在普通续跑上）。
  await runNormalMainTurn(h, "t-restart-1");
  assert.equal(h.guardSends().length, 1);
  assert.equal(h.goal().requirementWake?.remindedCount, 1);
  assert.equal(h.goal().requirementWake?.remindedTurnId, "t-restart-1");
  // T2 主控又正常结束新的一轮（自动续跑回合，插件消息不触发真实用户清除）：第 2 次提醒。
  const t2 = "t-restart-2";
  await runAutoMainTurn(h, t2, { progress: true });
  await flush();
  assert.equal(h.guardSends().length, 2);
  const beforeRestart = h.goal();
  const fp = beforeRestart.requirementWake.remindedFingerprint;
  assert.equal(beforeRestart.requirementWake.remindedCount, 2);
  assert.equal(beforeRestart.requirementWake.remindedTurnId, t2);
  assert.equal(beforeRestart.requirementWake.pending, undefined);
  assert.equal(beforeRestart.lastTurn?.turnId, t2);
  const sendsBeforeRestart = h.guardSends().length;

  // 模拟插件进程重启（主控空闲）：旧引擎停止收事件并释放，新引擎从同一持久目标文档恢复计数。
  h.host.hookSink = null;
  await h.engine.dispose();
  const tx = new MetadataTransactionManager(h.host.api.agents);
  let nonce = 0;
  const restarted = new GoalEngine({
    tx, paseo: h.host.api, clock: h.host.clock, nonce: () => `restart${++nonce}`,
    requirementWakeQuietIdleMs: 0,
    getOpenRequirements: async () => h.state.items,
  });
  await restarted.startupScan();
  await flush();
  assert.equal(h.guardSends().length, sendsBeforeRestart, "重启启动扫描不重复发送已确认的提醒");
  assert.deepEqual(
    { count: h.goal().requirementWake.remindedCount, turnId: h.goal().requirementWake.remindedTurnId, fp: h.goal().requirementWake.remindedFingerprint },
    { count: 2, turnId: t2, fp },
    "重启后计数、送达回合、指纹原样保留",
  );
  // 重启后主控正常结束 T3（自动续跑回合 normal completed）：同一组事实仍未处理 → 第 3 次（不是重新从第 1 次计）。
  h.engine = restarted;
  const t3 = "t-restart-3";
  await runAutoMainTurn(h, t3, { progress: true });
  await flush();
  assert.equal(h.guardSends().length, sendsBeforeRestart + 1, "重启后下一正常回合继续累计为第 3 次");
  assert.ok(h.guardSends()[sendsBeforeRestart]!.text.includes(GUARD_HEAD));
  assert.deepEqual(
    { count: h.goal().requirementWake.remindedCount, turnId: h.goal().requirementWake.remindedTurnId, fp: h.goal().requirementWake.remindedFingerprint },
    { count: 3, turnId: t3, fp },
  );
  // T4 仍无人处理 → 静默（累计封顶 3，重启不清零也不超发）。
  const t4 = "t-restart-4";
  await runAutoMainTurn(h, t4, { progress: true });
  await flush();
  assert.equal(h.guardSends().length, sendsBeforeRestart + 1, "重启后达到 3 次上限仍静默");
  assert.equal(h.goal().requirementWake.remindedCount, 3);
  assert.equal(h.goal().requirementWake.remindedTurnId, t3);
  await restarted.dispose();
});

test("R92.3 提醒期间真实用户发消息：用户优先、撤队列并清净旧守卫状态；用户回合正常结束后才允许重新提醒", async () => {
  const h = await waitingHarnessWithQueuedGuard();
  assert.equal(h.guardSends().length, 1);
  assert.equal(h.goal().requirementWake?.remindedCount, 1);
  const beforeUser = structuredClone(h.goal().requirementWake);
  // 用户消息到达：现有用户优先规则不变——不追加提醒、清旧指纹与计数、撤回排队提醒。
  await h.host.api.agents.ref(MAIN).send("用户插话：先处理这个", { messageId: "user-during-remind-1", activeTurnBehavior: "steer" });
  await flush();
  assert.equal(h.goal().requirementWake, undefined, "真实用户回合使旧提醒/计数作废（现有规则）");
  assert.notEqual(beforeUser, undefined);
  const queuedGuard = h.host.queue.filter(item => item.agentId === MAIN && item.messageId.startsWith(WAKE_PREFIX));
  assert.ok(queuedGuard.length >= 1 && queuedGuard.every(item => item.state === "withdrawn"), "排队守卫提醒让位撤回");
  assert.equal(h.guardSends().length, 1, "用户回合进行中不追加提醒");
  // 用户这一轮正常结束且仍未开工：重新按新的提醒周期提醒第 1 次，不继承被用户作废的旧计数。
  const userIdleTurn = await h.host.finishTurn(MAIN, { kind: "completed" }, { assistantText: "好的先处理用户消息" });
  assert.ok(userIdleTurn);
  await flush();
  const guards = h.guardSends();
  assert.equal(guards.length, 2, "用户回合正常结束后可再次提醒");
  assert.ok(guards[1]!.text.includes(WAIT_HEAD), "R152：有子会话在跑时由 R112 waiting_without_card 独立及时提醒");
  assert.equal(h.goal().requirementWake?.remindedCount, 1, "用户消息已作废旧周期，新周期从 1 开始");
  assert.equal(h.goal().requirementWake?.remindedTurnId, userIdleTurn);
});

// ---------------------------------------------------------------------------
// 派单 240-B-r2 集中返工引擎集成回归
// ---------------------------------------------------------------------------

test("r2-6 引擎接线：已关闭 R83 上的 assignees 仍锁定 C1，不得回退旧标签 R84；提醒 R84 空着并点名未归属 C1", async () => {
  const allItems: RequirementItem[] = [
    req("R83", { title: "已关闭但登记仍在", status: "done", assignees: [C1], revision: 2, doneWhen: "已验收" }),
    req("R84", { title: "真正空着", status: "pending", revision: 1 }),
    req("R86", { title: "等待确认卡失联的 R86", status: "waiting", revision: 1 }),
  ];
  const h = setup({
    autoDispatchQueue: false,
    goal: baseGoal(),
    items: allItems,
    getOpenRequirements: async () => allItems.filter(isOpenRequirement),
    getAllRequirements: async () => allItems,
  });
  h.host.addAgent(C1, { status: "running", labels: { requirement: "R84", "paseo.parent-agent-id": MAIN } });
  (h.host.agents.get(C1) as any).title = "旧标签会话";
  await flush();
  await runNormalMainTurn(h, "t-r2-closed-assignee");
  const guards = h.guardSends();
  assert.equal(guards.length, 1, "R112 waiting_without_card 独立及时提醒");
  const text: string = guards[0]!.text;
  assert.ok(text.includes(WAIT_HEAD) && text.includes("- R86"), "waiting 失联提醒点名 R86");
  assert.ok(!text.includes(GUARD_HEAD) && !text.includes("- R84"), "R152：有子会话在跑时不催派空着 R84，也不把已关闭 R83 列为空着");
  assert.ok(!text.includes("- R83"), "R83 已关闭不出现在空着列表");
  assert.ok(text.includes(C1), "未归属提醒列出完整 agentId");
  assert.ok(text.includes("旧标签会话"), "未归属提醒列出标题");
  await h.engine.dispose();
});

test("r2-10 引擎集成：同一空着需求已被同值重写（revision 2→5，仅剩量文字变化），满 3 次后新回合仍静默、不重置预算", async () => {
  const fp = fingerprintEmptyFacts([{ id: "R83", status: "in_progress", revision: 2 } as any])!;
  const h = setup({
    autoDispatchQueue: false,
    goal: baseGoal({
      requirementWake: { remindedFingerprint: fp, remindedCount: 3, remindedTurnId: "T-old", remindedAt: BASE - 2000 },
    }),
    items: [req("R83", { title: "需求守卫", status: "in_progress", revision: 5, remaining: "同值重写进展（仅 revision 与文字变化）" })],
  });
  h.host.addAgent(C1, { status: "idle", labels: { requirement: "R83", "paseo.parent-agent-id": MAIN } });
  await flush();
  // 自动续跑回合（插件 goal-continue）代表真实用户消息之外的新主控回合，不会 scrub 已持久化的守卫状态。
  await runAutoMainTurn(h, "t-r2-same-rewrite", { progress: true });
  assert.equal(h.guardSends().length, 0, "语义指纹相同且已满 3 次：重写同值不重发、不重置预算");
  assert.equal(h.goal().requirementWake?.remindedFingerprint, fp);
  assert.equal(h.goal().requirementWake?.remindedCount, 3);
  assert.equal(h.goal().requirementWake?.remindedTurnId, "T-old");
  await h.engine.dispose();
});

test("r2-8 旧版文档仅 remindedFingerprint/remindedAt（无 remindedTurnId/计数）升级重启：同回合 0 发送；真实新回合 T2 才发送第 2 次", async () => {
  const legacyFp = fingerprintEmptyFacts([{ id: "R83", status: "in_progress", revision: 2 } as any])!;
  assert.equal(typeof legacyFp, "string");
  const legacyGoal = baseGoal({
    lastTurn: { turnId: "T1", outcome: "completed", at: BASE },
    requirementWake: { remindedFingerprint: legacyFp, remindedAt: BASE - 1000 },
  });
  const host = new R57FakeHost({ start: BASE, autoDispatchQueue: false });
  installHosts(host, []);
  host.addAgent(C1, { status: "idle", labels: { requirement: "R83", "paseo.parent-agent-id": MAIN } });
  host.addAgent(MAIN, {
    status: "idle", provider: "claude", model: "m1", labels: {},
    metadata: { [GOAL_METADATA_KEY]: structuredClone(legacyGoal) },
  });
  const h = setup({ host, items: [req("R83", { title: "需求守卫", status: "in_progress", revision: 2 })] });
  await h.engine.startupScan();
  await flush();
  assert.equal(h.guardSends().length, 0, "升级重启启动扫描处于旧提醒同一回合 T1，绝不重发第 2 次");
  // 旧文档兼容：仍保留旧指纹；旧计数缺省视为 1。
  assert.equal(h.goal().requirementWake.remindedFingerprint, legacyFp);
  // 主控随后真实正常结束新回合 T2，仍未处理 → 才允许第 2 次。
  await runAutoMainTurn(h, "T2", { progress: true });
  const guards = h.guardSends();
  assert.equal(guards.length, 1, "新回合 T2 才发送第 2 次提醒");
  assert.ok(guards[0]!.text.includes(GUARD_HEAD));
  const wake = h.goal().requirementWake;
  assert.equal(wake.remindedFingerprint, legacyFp);
  assert.equal(wake.remindedCount, 2, "旧计数缺省 1，新回合累计为 2");
  assert.equal(wake.remindedTurnId, "T2");
  await h.engine.dispose();
});

test("r3-2 真实 v0.5.9 旧指纹字节 980148b9fb7e728e（R83/in_progress/rev2，lastTurn T1，无 remindedTurnId/计数）升级重启：启动扫描 0 发送并静默迁移为 v2、保留 count1/T1；T2 才发第 2 次", async () => {
  const OLD_V1_FINGERPRINT = "980148b9fb7e728e";
  const v2Fingerprint = fingerprintEmptyFacts([{ id: "R83", status: "in_progress", revision: 2 } as any])!;
  assert.notEqual(v2Fingerprint, OLD_V1_FINGERPRINT, "v2 语义指纹与真实旧 v1 字节不同，必须靠 v1 兼容识别");
  const legacyGoal = baseGoal({
    lastTurn: { turnId: "T1", outcome: "completed", at: BASE },
    requirementWake: { remindedFingerprint: OLD_V1_FINGERPRINT, remindedAt: BASE - 1000 },
  });
  const host = new R57FakeHost({ start: BASE, autoDispatchQueue: false });
  installHosts(host, []);
  host.addAgent(C1, { status: "idle", labels: { requirement: "R83", "paseo.parent-agent-id": MAIN } });
  host.addAgent(MAIN, {
    status: "idle", provider: "claude", model: "m1", labels: {},
    metadata: { [GOAL_METADATA_KEY]: structuredClone(legacyGoal) },
  });
  const h = setup({ host, items: [req("R83", { title: "需求守卫", status: "in_progress", revision: 2 })] });
  await h.engine.startupScan();
  await flush();
  assert.equal(h.guardSends().length, 0, "真实旧指纹命中同一组已提醒事实：升级重启同回合 T1 零发送");
  const migrated = h.goal().requirementWake;
  assert.equal(migrated.remindedFingerprint, v2Fingerprint, "静默迁移落盘为当前 v2 语义指纹");
  assert.equal(migrated.remindedCount, 1, "旧文档缺省计数保留为 1");
  assert.equal(migrated.remindedTurnId, "T1", "绑定旧 lastTurn.turnId=T1");
  assert.equal(migrated.remindedAt, BASE - 1000, "原送达时间保留");
  await runAutoMainTurn(h, "T2", { progress: true });
  const guards = h.guardSends();
  assert.equal(guards.length, 1, "真实新回合 T2 才发送第 2 次提醒");
  assert.ok(guards[0]!.text.includes(GUARD_HEAD));
  const wake = h.goal().requirementWake;
  assert.equal(wake.remindedFingerprint, v2Fingerprint);
  assert.equal(wake.remindedCount, 2);
  assert.equal(wake.remindedTurnId, "T2");
  await h.engine.dispose();
});

test("r4 真实 v0.5.9 旧 abandonedFingerprint 字节 980148b9fb7e728e（无 reminded）：startupScan 0 发送、原位迁移 v2 保留 abandonedAt、不复活提醒", async () => {
  const OLD_V1_FINGERPRINT = "980148b9fb7e728e";
  const v2Fingerprint = fingerprintEmptyFacts([{ id: "R83", status: "in_progress", revision: 2 } as any])!;
  assert.notEqual(v2Fingerprint, OLD_V1_FINGERPRINT);
  const abandonedAt = BASE - 2000;
  const legacyGoal = baseGoal({
    lastTurn: { turnId: "T1", outcome: "completed", at: BASE },
    requirementWake: { abandonedFingerprint: OLD_V1_FINGERPRINT, abandonedAt },
  });
  const host = new R57FakeHost({ start: BASE, autoDispatchQueue: false });
  installHosts(host, []);
  host.addAgent(C1, { status: "idle", labels: { requirement: "R83", "paseo.parent-agent-id": MAIN } });
  host.addAgent(MAIN, {
    status: "idle", provider: "claude", model: "m1", labels: {},
    metadata: { [GOAL_METADATA_KEY]: structuredClone(legacyGoal) },
  });
  const h = setup({ host, items: [req("R83", { title: "需求守卫", status: "in_progress", revision: 2 })] });
  await h.engine.startupScan();
  await flush();
  assert.equal(h.guardSends().length, 0, "旧 abandoned v1 命中同一组空着事实：不复活、不提醒");
  const wake = h.goal().requirementWake;
  assert.equal(wake.abandonedFingerprint, v2Fingerprint, "abandonedFingerprint 原位迁移为 v2");
  assert.equal(wake.abandonedAt, abandonedAt, "原 abandonedAt 保留");
  assert.equal(wake.remindedFingerprint, undefined, "不伪造 remindedFingerprint");
  assert.equal(wake.remindedCount, undefined, "不伪造提醒计数");
  assert.equal(wake.pending, undefined, "不新建 pending");
  // 后续真实新回合 T2 仍受 abandoned 封存，不因已迁移而重新提醒。
  await runAutoMainTurn(h, "T2", { progress: true });
  assert.equal(h.guardSends().length, 0, "新回合仍静默到事实变化");
  assert.equal(h.goal().requirementWake?.abandonedFingerprint, v2Fingerprint);
  assert.equal(h.goal().requirementWake?.remindedFingerprint, undefined);
  await h.engine.dispose();
});

test("r4 真实 v0.5.9 旧 pending.fingerprint 字节 980148b9fb7e728e：startupScan 不误判新事实、静默原位迁移 v2 保留 messageId/正文/退避字段，退避到点后仅按原编号原文续传一次", async () => {
  const OLD_V1_FINGERPRINT = "980148b9fb7e728e";
  const v2Fingerprint = fingerprintEmptyFacts([{ id: "R83", status: "in_progress", revision: 2 } as any])!;
  assert.notEqual(v2Fingerprint, OLD_V1_FINGERPRINT);
  const messageId = `${WAKE_PREFIX}${MAIN}:legacy-r4:1`;
  const text = `${GUARD_HEAD} 旧版待发提醒正文原文（必须原样保留）`;
  const pendingAt = BASE;
  const legacyGoal = baseGoal({
    lastTurn: { turnId: "T1", outcome: "completed", at: BASE },
    requirementWake: {
      pending: { fingerprint: OLD_V1_FINGERPRINT, messageId, text, at: pendingAt, attempts: 1, lastAttemptAt: BASE },
    },
  });
  const host = new R57FakeHost({ start: BASE, autoDispatchQueue: false });
  installHosts(host, []);
  host.addAgent(C1, { status: "idle", labels: { requirement: "R83", "paseo.parent-agent-id": MAIN } });
  host.addAgent(MAIN, {
    status: "idle", provider: "claude", model: "m1", labels: {},
    metadata: { [GOAL_METADATA_KEY]: structuredClone(legacyGoal) },
  });
  const h = setup({ host, items: [req("R83", { title: "需求守卫", status: "in_progress", revision: 2 })] });
  await h.engine.startupScan();
  await flush();
  assert.equal(h.guardSends().length, 0, "退避中的旧 pending 命中 already_pending：不另建新提醒、不发新消息");
  const wake = h.goal().requirementWake;
  assert.equal(wake.pending?.fingerprint, v2Fingerprint, "pending.fingerprint 原位迁移为 v2");
  assert.equal(wake.pending?.messageId, messageId, "原 messageId 保留");
  assert.equal(wake.pending?.text, text, "原正文保留");
  assert.equal(wake.pending?.at, pendingAt, "原 at 保留");
  assert.equal(wake.pending?.attempts, 1, "原 attempts 保留");
  assert.equal(wake.pending?.lastAttemptAt, BASE, "原 lastAttemptAt 保留");
  assert.equal(wake.remindedFingerprint, undefined, "尚未送达不写 remindedFingerprint");
  // 退避到点：沿用原 messageId/正文续传恰好一次，确认送达后写回 v2 指纹与计数 1。
  await h.host.clock.advance(5_000, 500);
  await flush();
  const sends = h.guardSends();
  assert.equal(sends.length, 1, "到点后只续传原待发提醒一次，不另建新提醒");
  assert.equal(sends[0]!.messageId, messageId, "续传沿用旧文档原 messageId");
  assert.equal(sends[0]!.text, text, "续传沿用旧文档原正文");
  const delivered = h.goal().requirementWake;
  assert.equal(delivered.pending, undefined);
  assert.equal(delivered.remindedFingerprint, v2Fingerprint);
  assert.equal(delivered.remindedCount, 1);
  await h.engine.dispose();
});

test("R117 S02 引擎升级真实 v0.6.3 旧 v3 失联指纹 d7f9cb0691d3dd6a（remindedCount=3）：startupScan 零额外提醒，静默迁移 v4 保留 count3/T3/remindedAt，下一新回合仍受上限封存", async () => {
  assert.equal(LEGACY_V3_R2_REV3, "d7f9cb0691d3dd6a", "旧公式必须复现 v0.6.3 真实落盘字节");
  const newV4 = fingerprintRequirementWakeFacts([], [{ id: "R2", waitingCardId: "c-old", revision: 3 }])!;
  assert.notEqual(newV4, LEGACY_V3_R2_REV3, "v4 纯语义指纹必须与旧 v3 不同，靠 legacy 匹配平滑迁移");
  assert.notEqual(newV4, "260f29432b2b8d1c", "协议版本必须升为 v4，不得复用 75bb545 语义 v3 哈希");
  const remindedAt = BASE - 1000;
  const legacyGoal = baseGoal({
    lastTurn: { turnId: "T3", outcome: "completed", at: BASE },
    requirementWake: {
      remindedFingerprint: LEGACY_V3_R2_REV3,
      remindedAt,
      remindedCount: 3,
      remindedTurnId: "T3",
    },
  });
  const host = new R57FakeHost({ start: BASE, autoDispatchQueue: false });
  installHosts(host, []);
  host.addAgent(MAIN, {
    status: "idle", provider: "claude", model: "m1", labels: {},
    metadata: { [GOAL_METADATA_KEY]: structuredClone(legacyGoal) },
  });
  const h = setup({ host, items: [req("R2", { title: "等用户切换代理节点后真机验收", status: "waiting", revision: 3, waitingCardId: "c-old" } as any)] });
  try {
    await h.engine.startupScan();
    await flush();
    assert.equal(h.guardSends().length, 0, "已达 3 次上限的旧 v3 失联指纹：升级启动扫描绝不能额外重置再提醒一次");
    const migrated = h.goal().requirementWake;
    assert.equal(migrated.remindedFingerprint, newV4, "remindedFingerprint 静默原地迁移为 v4");
    assert.equal(migrated.remindedCount, 3, "已达上限的提醒计数 3 原样保留");
    assert.equal(migrated.remindedTurnId, "T3", "原送达回合保留");
    assert.equal(migrated.remindedAt, remindedAt, "原送达时间保留");
    assert.equal(migrated.pending, undefined);
    assert.equal(migrated.abandonedFingerprint, undefined);

    // 后续真实新回合仍处于同一事实组且已满 3 次：继续静默不重发。
    await runAutoMainTurn(h, "T4", { progress: true });
    assert.equal(h.guardSends().length, 0, "迁移到 v4 后新回合仍 dedup_same_facts，不产生第 4 次或重置后的第 1 次");
    assert.equal(h.goal().requirementWake?.remindedFingerprint, newV4);
    assert.equal(h.goal().requirementWake?.remindedCount, 3);
  } finally {
    await h.engine.dispose();
  }
});

test("R117 S02 引擎升级真实 v0.6.3 旧 v3 abandonedFingerprint：startupScan 静默原位迁移 v4 保留 abandonedAt，不复活提醒或伪造计数", async () => {
  assert.equal(LEGACY_V3_R2_REV3, "d7f9cb0691d3dd6a");
  const newV4 = fingerprintRequirementWakeFacts([], [{ id: "R2", waitingCardId: "c-old", revision: 3 }])!;
  const abandonedAt = BASE - 2000;
  const legacyGoal = baseGoal({
    lastTurn: { turnId: "T1", outcome: "completed", at: BASE },
    requirementWake: { abandonedFingerprint: LEGACY_V3_R2_REV3, abandonedAt },
  });
  const host = new R57FakeHost({ start: BASE, autoDispatchQueue: false });
  installHosts(host, []);
  host.addAgent(MAIN, {
    status: "idle", provider: "claude", model: "m1", labels: {},
    metadata: { [GOAL_METADATA_KEY]: structuredClone(legacyGoal) },
  });
  const h = setup({ host, items: [req("R2", { title: "等用户切换代理节点后真机验收", status: "waiting", revision: 3, waitingCardId: "c-old" } as any)] });
  try {
    await h.engine.startupScan();
    await flush();
    assert.equal(h.guardSends().length, 0, "旧 v3 abandoned 命中 abandoned_same_facts：升级不复活已放弃提醒");
    const wake = h.goal().requirementWake;
    assert.equal(wake.abandonedFingerprint, newV4, "abandonedFingerprint 静默原位迁移为 v4");
    assert.equal(wake.abandonedAt, abandonedAt, "原 abandonedAt 保留");
    assert.equal(wake.remindedFingerprint, undefined, "不伪造 remindedFingerprint");
    assert.equal(wake.remindedCount, undefined, "不伪造提醒计数");
    assert.equal(wake.pending, undefined, "不新建 pending");
    await runAutoMainTurn(h, "T2", { progress: true });
    assert.equal(h.guardSends().length, 0, "迁移后新回合仍受 abandoned 封存，不额外提醒");
    assert.equal(h.goal().requirementWake?.abandonedFingerprint, newV4);
  } finally {
    await h.engine.dispose();
  }
});

test("R117 S02 引擎升级真实 v0.6.3 旧 v3 pending.fingerprint：startupScan 静默原位迁移 v4 保留原编号/正文/退避字段，到点仅按原编号原文续传一次并写回 v4", async () => {
  assert.equal(LEGACY_V3_R2_REV3, "d7f9cb0691d3dd6a");
  const newV4 = fingerprintRequirementWakeFacts([], [{ id: "R2", waitingCardId: "c-old", revision: 3 }])!;
  const messageId = `${WAKE_PREFIX}${MAIN}:legacy-r117-s02:1`;
  const text = `${GUARD_HEAD} 旧版待发失联提醒正文原文（必须原样保留）`;
  const pendingAt = BASE;
  const legacyGoal = baseGoal({
    lastTurn: { turnId: "T1", outcome: "completed", at: BASE },
    requirementWake: {
      pending: { fingerprint: LEGACY_V3_R2_REV3, messageId, text, at: pendingAt, attempts: 1, lastAttemptAt: BASE },
    },
  });
  const host = new R57FakeHost({ start: BASE, autoDispatchQueue: false });
  installHosts(host, []);
  host.addAgent(MAIN, {
    status: "idle", provider: "claude", model: "m1", labels: {},
    metadata: { [GOAL_METADATA_KEY]: structuredClone(legacyGoal) },
  });
  const h = setup({ host, items: [req("R2", { title: "等用户切换代理节点后真机验收", status: "waiting", revision: 3, waitingCardId: "c-old" } as any)] });
  try {
    await h.engine.startupScan();
    await flush();
    assert.equal(h.guardSends().length, 0, "退避中的旧 v3 pending 命中 already_pending：不另建新提醒、不发新消息");
    const wake = h.goal().requirementWake;
    assert.equal(wake.pending?.fingerprint, newV4, "pending.fingerprint 原位迁移为 v4");
    assert.equal(wake.pending?.messageId, messageId, "原 messageId 保留");
    assert.equal(wake.pending?.text, text, "原正文保留");
    assert.equal(wake.pending?.at, pendingAt, "原 at 保留");
    assert.equal(wake.pending?.attempts, 1, "原 attempts 保留");
    assert.equal(wake.pending?.lastAttemptAt, BASE, "原 lastAttemptAt 保留");
    assert.equal(wake.remindedFingerprint, undefined, "尚未送达不写 remindedFingerprint");
    assert.equal(wake.remindedCount, undefined, "尚未送达不伪造提醒计数");

    await h.host.clock.advance(5_000, 500);
    await flush();
    const sends = h.guardSends();
    assert.equal(sends.length, 1, "退避到点仅续传原待发提醒一次，不因旧 v3 指纹失配另建新消息");
    assert.equal(sends[0]!.messageId, messageId, "续传沿用旧文档原 messageId");
    assert.equal(sends[0]!.text, text, "续传沿用旧文档原正文");
    const delivered = h.goal().requirementWake;
    assert.equal(delivered.pending, undefined);
    assert.equal(delivered.remindedFingerprint, newV4, "确认送达后写回 v4 指纹");
    assert.equal(delivered.remindedCount, 1);
  } finally {
    await h.engine.dispose();
  }
});
