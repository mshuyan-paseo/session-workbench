import { test } from "node:test";
import assert from "node:assert/strict";
import { GoalEngine, parseGoalDoc, type GoalAgentSnapshot, type GoalPaseoApi } from "../../server/goal/engine.ts";
import { MetadataTransactionManager } from "../../server/metadata-tx.ts";
import { GOAL_METADATA_KEY, newGoalDoc, type GoalDoc } from "../../shared/goal/contracts.ts";
import { decide } from "../../shared/goal/runtime.ts";
import type { SwitchGuard } from "../../server/goal/switch-guard.ts";

/**
 * R89：canceled 归因与 user_stopped 锁存回归。
 * 假宿主忠实于 Paseo 0.22.4 公开面：
 *  - replacement（CHO promote / 用户 interrupt）时 live=running+nextTurnPending，wire turn_canceled.nextTurnPending=true；
 *  - Stop/cancel_agent 时 live=idle、wire 无 nextTurnPending；queue hold/withdraw 只体现在公开队列；
 *  - 外部通知回合入站按真实 timeline 投影（paseo-system tool_call / session-workbench:* plugin-control）；
 *  - timeline.subscribe 交付 normalized {type:"agent_stream",agentId,event,...}。
 */

const BASE = Date.parse("2026-01-09T00:00:00Z");

function createClock() {
  let current = BASE;
  let nextId = 1;
  const timers = new Map<number, { callback: () => void; at: number }>();
  return {
    now: () => current,
    setTimer: (callback: () => void, ms: number) => { const id = nextId++; timers.set(id, { callback, at: current + Math.max(0, ms) }); return id; },
    clearTimer: (id: number) => timers.delete(id),
    advance: (ms: number) => {
      const target = current + ms;
      for (;;) {
        let earliest: { id: number; callback: () => void; at: number } | null = null;
        for (const [id, timer] of timers) if (timer.at <= target && (earliest === null || timer.at < earliest.at)) earliest = { id, ...timer };
        if (!earliest) break;
        current = earliest.at; timers.delete(earliest.id); earliest.callback();
      }
      current = target;
    },
    pending: () => timers.size,
  };
}

interface TimelineEntry {
  turnId: string | null;
  seqStart?: number;
  item: { type: string; text?: string; callId?: string; messageId?: string; clientMessageId?: string; status?: string };
}

interface HostAgent extends GoalAgentSnapshot {
  id: string;
  metadata: Record<string, unknown>;
  labels: Record<string, string>;
}

interface QueueItem {
  agentId: string;
  messageId: string;
  state: "queued" | "dispatching" | "withdrawn" | "delivered";
  held?: boolean;
  urgency?: string | null;
  text?: string;
}

interface HostOptions {
  timelineSubscribe?: "normal" | "missing" | "throw";
}

class R89Host {
  readonly clock = createClock();
  readonly agents = new Map<string, HostAgent>();
  readonly timelines = new Map<string, TimelineEntry[]>();
  readonly queue: QueueItem[] = [];
  readonly sends: Array<{ agentId: string; text: string; messageId: string }> = [];
  readonly withdrawCalls: string[] = [];
  readonly logs: string[] = [];
  readonly subscriptions = new Map<string, Set<(message: any) => void>>();
  readonly api: GoalPaseoApi;
  readonly timelineSubscribe: "normal" | "missing" | "throw";
  private seq = 0;

  constructor(options: HostOptions = {}) {
    this.timelineSubscribe = options.timelineSubscribe ?? "normal";
    const host = this;
    this.api = {
      agents: {
        ref(agentId: string) {
          return {
            async refresh() {
              const a = host.agents.get(agentId);
              return a ? { agent: structuredClone(a) } : null;
            },
            async send(text: string, options?: { messageId?: string }) {
              host.sends.push({ agentId, text, messageId: options?.messageId ?? "" });
            },
            async setMetadata(patch: Record<string, unknown>) {
              const a = host.agents.get(agentId);
              if (!a) throw new Error("missing agent");
              for (const [key, value] of Object.entries(patch)) {
                if (value === null || value === undefined) delete a.metadata[key];
                else a.metadata[key] = structuredClone(value);
              }
            },
            timeline: {
              async refetch() {
                return { entries: structuredClone(host.timelines.get(agentId) ?? []) };
              },
              ...(host.timelineSubscribe === "missing" ? {} : {
                subscribe(handler: (message: any) => void) {
                  if (host.timelineSubscribe === "throw") throw new Error("timeline subscribe unavailable");
                  let set = host.subscriptions.get(agentId);
                  if (!set) { set = new Set(); host.subscriptions.set(agentId, set); }
                  set.add(handler);
                  const stop = (() => {
                    const current = host.subscriptions.get(agentId);
                    current?.delete(handler);
                    if (current && current.size === 0) host.subscriptions.delete(agentId);
                  }) as (() => void) & { ready?: Promise<unknown> };
                  stop.ready = Promise.resolve();
                  return stop;
                },
              }),
            },
            queue: {
              async list() {
                return { items: host.queue.filter(item => item.agentId === agentId && (item.state === "queued" || item.state === "dispatching")).map(item => ({ ...item })) };
              },
              async withdraw(messageId: string) {
                host.withdrawCalls.push(messageId);
                const item = host.queue.find(entry => entry.agentId === agentId && entry.messageId === messageId);
                if (!item || item.state !== "queued") return { withdrawn: false, reason: "already_dispatching" };
                item.state = "withdrawn";
                return { withdrawn: true };
              },
            },
          };
        },
        async list() {
          return {
            entries: [...host.agents.values()].map(agent => ({ agent: structuredClone(agent) })),
            pageInfo: { hasMore: false },
            subscription: { ready: Promise.resolve(), subscribe: () => () => {}, release: async () => {} },
          };
        },
      },
    };
  }

  addAgent(id = "a", patch: Partial<HostAgent> = {}): HostAgent {
    const agent: HostAgent = {
      id, provider: "antigravity", model: "gemini-4-neon", status: "idle",
      metadata: {}, labels: {}, backgroundWork: { count: 0 }, waitingOn: 0, localWaitingOn: 0, pendingPermissions: [], ...patch,
    };
    this.agents.set(id, agent);
    this.timelines.set(id, []);
    return agent;
  }

  agent(id = "a"): HostAgent { return this.agents.get(id)!; }
  goal(id = "a"): GoalDoc { return parseGoalDoc(this.agent(id).metadata, id)!; }
  entries(id: string, list: TimelineEntry[]): void { this.timelines.set(id, structuredClone(list)); }
  append(id: string, entries: TimelineEntry[]): void { this.timelines.get(id)!.push(...structuredClone(entries)); }
  nextSeq(id: string): number { return (this.timelines.get(id) ?? []).reduce((m, e) => Math.max(m, e.seqStart ?? 0), 0) + 1; }
  emitWire(id: string, event: Record<string, unknown>): void {
    for (const handler of this.subscriptions.get(id) ?? []) handler({ type: "agent_stream", agentId: id, event });
  }
  live(id = "a") {
    const a = this.agent(id);
    return { status: a.status, nextTurnPending: a.nextTurnPending, waitingOn: a.waitingOn, localWaitingOn: a.localWaitingOn, backgroundWork: a.backgroundWork ?? null, pendingPermissions: a.pendingPermissions };
  }
  decision(id = "a") { return decide({ doc: this.goal(id), live: this.live(id) }, this.clock.now()); }
  queuedGuard(id: string, fingerprint = "fp-r89"): string {
    const messageId = `session-workbench:goal-requirement-wake:${id}:${fingerprint}:n1`;
    this.queue.push({ agentId: id, messageId, state: "queued", held: true, urgency: null, text: "守卫提醒" });
    return messageId;
  }
}

function makeEngine(host: R89Host, options: { switchGuard?: SwitchGuard } = {}) {
  const tx = new MetadataTransactionManager(host.api.agents);
  const engine = new GoalEngine({
    tx, paseo: host.api, clock: host.clock, nonce: () => `r89-${host.logs.length}-${host.sends.length}`, log: (line: string) => { host.logs.push(line); },
    ...(options.switchGuard ? { switchGuard: options.switchGuard } : {}),
  });
  return { engine, tx };
}

const flush = async (rounds = 30) => { for (let i = 0; i < rounds; i++) await new Promise(resolve => setImmediate(resolve)); };
const managedSends = (host: R89Host) => host.sends.filter(send => send.text.includes("【目标模式续跑") || send.text.includes("【目标模式接力"));
const hookAgent = { id: "a", provider: "antigravity" };
const CANCELED = { kind: "canceled", reason: "Canceled by provider" } as const;

async function beginGoal(host: R89Host, engine: GoalEngine, text = "R89 目标"): Promise<void> {
  await engine.control({ agentId: "a", action: "set", text, notify: false });
}

async function startTurn(host: R89Host, engine: GoalEngine, turnId: string, incoming: TimelineEntry["item"], pending = false): Promise<void> {
  host.agent().status = "running";
  host.agent().nextTurnPending = pending ? true : undefined;
  host.append("a", [{ turnId, seqStart: host.nextSeq("a"), item: incoming }]);
  await engine.onTurnBefore({ agent: hookAgent, turnId });
}

async function finishTurn(host: R89Host, engine: GoalEngine, turnId: string, outcome: { kind: string; error?: { message?: string; code?: string }; reason?: string }, assistant = "回合结束"): Promise<void> {
  host.agent().status = "idle";
  host.agent().nextTurnPending = undefined;
  host.append("a", [{ turnId, seqStart: host.nextSeq("a"), item: { type: "assistant_message", text: assistant } }]);
  await engine.onTurnAfter({ agent: hookAgent, turnId, outcome });
  await flush();
}

test("R89-C01 CHO promote 受控插队：旧回合 canceled→interruptedByReplacement，不写 user_stopped、不撤被提升/托管队列，新回合完成后续跑一次", async () => {
  const host = new R89Host();
  host.addAgent();
  const { engine, tx } = makeEngine(host);
  try {
    await beginGoal(host, engine);
    await startTurn(host, engine, "A", { type: "user_message", text: "继续推进", messageId: "u-a", clientMessageId: "u-a" });
    const seeded = host.goal();
    seeded.recentContinuations = [BASE - 1_000];
    seeded.failureStreak = { count: 1, firstFailureAt: BASE - 2_000, kind: "transient" };
    host.agent().metadata[GOAL_METADATA_KEY] = seeded;
    const promotedPrefixGoalMessage = "session-workbench:goal-continue:a:t0:old";
    host.queue.push({ agentId: "a", messageId: promotedPrefixGoalMessage, state: "queued", held: false, urgency: "interrupt", text: "同批前缀" });
    // 宿主 replacement：wire 事件时 nextTurnPending=true；旧 canceled 时 live 仍 running+pending。
    host.emitWire("a", { type: "turn_canceled", provider: "antigravity", turnId: "A", reason: "Canceled by provider", nextTurnPending: true });
    host.agent().status = "running";
    host.agent().nextTurnPending = true;
    await engine.onTurnAfter({ agent: hookAgent, turnId: "A", outcome: CANCELED });
    await flush();

    const afterCancel = host.goal();
    assert.equal(afterCancel.obstruction, undefined, "替换型 canceled 绝不写 user_stopped/任何阻碍");
    assert.equal(afterCancel.lastTurn?.outcome, "canceled", "保留宿主原始 canceled 事实");
    assert.equal(afterCancel.lastTurn?.interruptedByReplacement, true, "标记替换型打折");
    assert.deepEqual(afterCancel.recentContinuations, [BASE - 1_000], "受控插队不抹 R57 限频历史");
    assert.equal(afterCancel.failureStreak?.count, 1, "受控插队不抹既有失败串");
    assert.deepEqual(host.withdrawCalls, [], "替换路径绝不调用 withdraw");
    assert.equal(host.queue.find(item => item.messageId === promotedPrefixGoalMessage)?.state, "queued", "被提升同批/托管消息保持原状");
    assert.equal(host.decision().state, "running", "会话在跑且目标无停止锁存→运行中");
    assert.equal(managedSends(host).length, 0, "旧取消本身不续跑");

    // 被提升的子会话通知回合正常完成 → 目标继续。
    await startTurn(host, engine, "B", { type: "user_message", text: "子会话完成回报", messageId: "session-workbench:goal-update:a:1", clientMessageId: "session-workbench:goal-update:a:1" });
    assert.equal(host.goal().obstruction, undefined);
    await finishTurn(host, engine, "B", { kind: "completed" });
    const done = host.goal();
    assert.equal(done.obstruction, undefined, "外部通知完成不被旧 canceled 重新判停");
    assert.equal(done.lastTurn?.outcome, "completed");
    assert.equal(done.lastTurn?.turnId, "B");
    assert.equal(managedSends(host).length, 1, "外部通知完成后目标正常续跑恰一次");
    assert.equal(done.continuationCount, 1);
    assert.equal(host.clock.pending(), 1, "仅既有续跑确认窗唯一 timer");
  } finally { await engine.dispose(); await tx.dispose(); }
});

test("R89-C02 迟到钩子与无标记回退：标记 true 即使已 idle 仍判替换；无标记用 fresh running/pending 或用已观察回合的后继 timeline", async () => {
  // a) 影子标记优先：宿主已替新回合且很快完成，钩子处理时 live 已 idle，仍不可误停。
  {
    const host = new R89Host(); host.addAgent(); const { engine, tx } = makeEngine(host);
    try {
      await beginGoal(host, engine);
      await startTurn(host, engine, "A", { type: "user_message", text: "旧回合", messageId: "u-a" });
      host.emitWire("a", { type: "turn_canceled", provider: "antigravity", turnId: "A", reason: "Canceled by provider", nextTurnPending: true });
      host.agent().status = "idle"; host.agent().nextTurnPending = undefined;
      await engine.onTurnAfter({ agent: hookAgent, turnId: "A", outcome: CANCELED });
      await flush();
      assert.equal(host.goal().obstruction, undefined);
      assert.equal(host.goal().lastTurn?.interruptedByReplacement, true, "标记 true 先于实时快照");
      assert.equal(host.decision().state, "unknown", "替换后无新结果时保守未知，不冒充已停也不自动续跑");
      assert.equal(managedSends(host).length, 0);
    } finally { await engine.dispose(); await tx.dispose(); }
  }
  // b) 无标记（订阅缺失）：fresh running/nextTurnPending 仍识别替换。
  {
    const host = new R89Host({ timelineSubscribe: "missing" }); host.addAgent(); const { engine, tx } = makeEngine(host);
    try {
      await beginGoal(host, engine);
      await startTurn(host, engine, "A", { type: "user_message", text: "旧回合", messageId: "u-a" });
      host.agent().status = "running"; host.agent().nextTurnPending = true;
      await engine.onTurnAfter({ agent: hookAgent, turnId: "A", outcome: CANCELED });
      await flush();
      assert.equal(host.goal().obstruction, undefined);
      assert.equal(host.goal().lastTurn?.interruptedByReplacement, true, "无标记回退 fresh status/nextTurnPending");
      assert.equal(host.decision().state, "running");
    } finally { await engine.dispose(); await tx.dispose(); }
  }
  // c) 无标记且处理迟到：已打开 A 观察到后继整轮 B → 判替换。
  {
    const host = new R89Host({ timelineSubscribe: "missing" }); host.addAgent(); const { engine, tx } = makeEngine(host);
    try {
      await beginGoal(host, engine);
      await startTurn(host, engine, "A", { type: "user_message", text: "旧回合", messageId: "u-a" });
      host.append("a", [
        { turnId: "B", seqStart: host.nextSeq("a"), item: { type: "tool_call", callId: "paseo-system:subagent:done" } },
        { turnId: "B", seqStart: host.nextSeq("a") + 1, item: { type: "assistant_message", text: "外部回合完成" } },
      ]);
      host.agent().status = "idle"; host.agent().nextTurnPending = undefined;
      await engine.onTurnAfter({ agent: hookAgent, turnId: "A", outcome: CANCELED });
      await flush();
      assert.equal(host.goal().obstruction, undefined);
      assert.equal(host.goal().lastTurn?.interruptedByReplacement, true, "后继新 turnId 证明 A 被替代");
      assert.equal(managedSends(host).length, 0, "迟到的 A 不冒充完成、不自动续跑");
    } finally { await engine.dispose(); await tx.dispose(); }
  }
  // d) 订阅同步抛错：完全降级不抛出，fresh idle 仍按终止性取消尊重 Stop。
  {
    const host = new R89Host({ timelineSubscribe: "throw" }); host.addAgent(); const { engine, tx } = makeEngine(host);
    try {
      await beginGoal(host, engine);
      await startTurn(host, engine, "A", { type: "user_message", text: "旧回合", messageId: "u-a" });
      host.agent().status = "idle";
      await engine.onTurnAfter({ agent: hookAgent, turnId: "A", outcome: CANCELED });
      await flush();
      assert.equal(host.goal().obstruction?.reason, "user_stopped", "订阅不可用不阻塞，按无标记/空闲保守终止");
      assert.equal(host.subscriptions.size, 0);
    } finally { await engine.dispose(); await tx.dispose(); }
  }
});

test("R89-C03 连续受控插队：每次仅记 replacement 回合事实，不累积锁存；最终 completed 只续跑一次", async () => {
  const host = new R89Host(); host.addAgent(); const { engine, tx } = makeEngine(host);
  try {
    await beginGoal(host, engine);
    await startTurn(host, engine, "A", { type: "user_message", text: "长期目标", messageId: "u-a" });
    for (const id of ["A", "B"]) {
      host.emitWire("a", { type: "turn_canceled", provider: "antigravity", turnId: id, reason: "Canceled by provider", nextTurnPending: true });
      host.agent().status = "running"; host.agent().nextTurnPending = true;
      await engine.onTurnAfter({ agent: hookAgent, turnId: id, outcome: CANCELED });
      await flush();
      assert.equal(host.goal().obstruction, undefined, `${id}: 不锁存`);
      assert.equal(host.goal().lastTurn?.interruptedByReplacement, true, `${id}: 标记 R`);
      const next = id === "A" ? "B" : "C";
      await startTurn(host, engine, next, { type: "tool_call", callId: `paseo-system:subagent:done-${id}` });
      assert.equal(host.goal().obstruction, undefined, `${next}.before 不清出不存在的锁存`);
    }
    assert.equal(managedSends(host).length, 0);
    await finishTurn(host, engine, "C", { kind: "completed" });
    assert.equal(host.goal().obstruction, undefined);
    assert.equal(host.goal().lastTurn?.outcome, "completed");
    assert.equal(managedSends(host).length, 1, "最终完成恰续跑一次");
    assert.equal(host.goal().continuationCount, 1);
  } finally { await engine.dispose(); await tx.dispose(); }
});

test("R89-C04 用户 interrupt 紧急消息打断旧回合：旧 canceled 仅判替换，不误停；真实用户新回合完成后续跑一次", async () => {
  const host = new R89Host(); host.addAgent(); const { engine, tx } = makeEngine(host);
  try {
    await beginGoal(host, engine);
    await startTurn(host, engine, "A", { type: "user_message", text: "原指令", messageId: "u-a" });
    host.emitWire("a", { type: "turn_canceled", provider: "antigravity", turnId: "A", reason: "Canceled by provider", nextTurnPending: true });
    host.agent().status = "running"; host.agent().nextTurnPending = true;
    await engine.onTurnAfter({ agent: hookAgent, turnId: "A", outcome: CANCELED });
    assert.equal(host.goal().obstruction, undefined, "用户插队不是停止目标");
    assert.equal(host.goal().lastTurn?.interruptedByReplacement, true);
    assert.equal(host.decision().state, "running");

    await startTurn(host, engine, "U", { type: "user_message", text: "改成先做这个 urgently", messageId: "11111111-1111-4111-8111-111111111111" });
    assert.equal(host.goal().obstruction, undefined, "真实用户 U.before 正常接管");
    assert.equal(host.goal().lastTurn, undefined, "新回合开始清旧 lastTurn");
    assert.equal(managedSends(host).length, 0);
    await finishTurn(host, engine, "U", { kind: "completed" });
    assert.equal(host.goal().obstruction, undefined);
    assert.equal(managedSends(host).length, 1, "真实用户回合正常完成后恰续跑一次");
    assert.equal(host.goal().continuationCount, 1);
  } finally { await engine.dispose(); await tx.dispose(); }
});

test("R89-C05/C06/C09 真 Stop 稳态锁定；3 秒后外部通知唤醒+completed 不清锁存且展示诚实；仅真实用户新消息恢复", async () => {
  const host = new R89Host(); host.addAgent(); const { engine, tx } = makeEngine(host);
  try {
    await beginGoal(host, engine);
    await startTurn(host, engine, "A", { type: "user_message", text: "跑任务", messageId: "u-a" });
    host.emitWire("a", { type: "turn_canceled", provider: "antigravity", turnId: "A", reason: "Canceled by provider" });
    host.agent().status = "idle"; host.agent().nextTurnPending = undefined;
    const heldManaged = "session-workbench:goal-continue:a:auto-held";
    const heldGuard = host.queuedGuard("a");
    host.queue.push({ agentId: "a", messageId: heldManaged, state: "queued", held: true, urgency: null, text: "旧自动续跑" });
    host.queue.push({ agentId: "a", messageId: "chnotify:child-1", state: "queued", held: true, urgency: null, text: "远端子会话回报" });
    await engine.onTurnAfter({ agent: hookAgent, turnId: "A", outcome: CANCELED });
    await flush();
    let g = host.goal();
    assert.equal(g.obstruction?.reason, "user_stopped");
    assert.equal(g.lastTurn?.outcome, "canceled");
    assert.equal(g.lastTurn?.interruptedByReplacement, undefined, "终止性取消不标 R");
    assert.equal(g.lastTurn?.interruptedBySwitch, undefined);
    assert.equal(host.withdrawCalls.includes(heldManaged), true, "真 Stop 撤回本插件托管自动续跑");
    assert.equal(host.withdrawCalls.includes(heldGuard), true, "真 Stop 撤回本插件 R88 守卫提醒");
    assert.equal(host.withdrawCalls.includes("chnotify:child-1"), false, "绝不撤 CHO/外部通知");
    assert.equal(host.queue.find(item => item.messageId === "chnotify:child-1")?.state, "queued");
    assert.equal(host.decision().state, "stopped");
    assert.equal(host.decision().text, "已停 · 上一回合被中止");
    assert.equal(managedSends(host).length, 0);
    const sendsAfterStop = host.sends.length;

    // 3 秒后，此前派出的远端子会话通知合法唤起一个新外部回合（真实 host inbox 为空/外部提升均可能）。
    host.clock.advance(3_000); await flush();
    await startTurn(host, engine, "C", { type: "user_message", text: "外部目标更新通知", messageId: "session-workbench:goal-update:a:77", clientMessageId: "session-workbench:goal-update:a:77" });
    g = host.goal();
    assert.equal(g.obstruction?.reason, "user_stopped", "非真实用户 before 绝不清停止锁存");
    assert.equal(host.decision().state, "stopped", "锁存下即使宿主 running 仍报目标已停，不绿");
    assert.equal(host.decision().text, "已停 · 上一回合被中止（会话运行中，目标保持停止）");
    assert.equal(host.decision().action, "none");
    assert.equal(host.sends.length, sendsAfterStop, "外部唤醒运行期间零 SW 新发送");
    await finishTurn(host, engine, "C", { kind: "completed" });
    g = host.goal();
    assert.equal(g.obstruction?.reason, "user_stopped", "externalPlugin completed 绝不清 user_stopped（核心反例闭合）");
    assert.equal(host.decision().state, "stopped");
    assert.equal(host.decision().text, "已停 · 上一回合被中止");
    assert.equal(managedSends(host).length, 0, "外部通知完成不偷跑续跑");
    assert.equal(host.clock.pending(), 0, "停止锁存下无自动续跑/重试 timer");

    // C09：只有真实用户再次发消息才解除并恢复。
    await startTurn(host, engine, "U", { type: "user_message", text: "我现在要你继续目标", messageId: "22222222-2222-4222-8222-222222222222" });
    assert.equal(host.goal().obstruction, undefined, "真实用户回合开始即清 user_stopped");
    assert.equal(host.decision().state, "running");
    assert.equal(host.sends.length, sendsAfterStop);
    await finishTurn(host, engine, "U", { kind: "completed" });
    assert.equal(host.goal().obstruction, undefined);
    assert.equal(managedSends(host).length, 1, "真实用户回合正常完成后恢复续跑恰一次");
    assert.equal(host.goal().continuationCount, 1);
  } finally { await engine.dispose(); await tx.dispose(); }
});

test("R89-C10 停止后点「继续」：显式恢复清锁存，外部回合运行中不打断，结束后恰续跑一次", async () => {
  const host = new R89Host(); host.addAgent(); const { engine, tx } = makeEngine(host);
  try {
    await beginGoal(host, engine);
    await startTurn(host, engine, "A", { type: "user_message", text: "任务", messageId: "u-a" });
    host.emitWire("a", { type: "turn_canceled", provider: "antigravity", turnId: "A", reason: "Canceled by provider" });
    host.agent().status = "idle";
    await engine.onTurnAfter({ agent: hookAgent, turnId: "A", outcome: CANCELED });
    await flush();
    assert.equal(host.goal().obstruction?.reason, "user_stopped");
    await startTurn(host, engine, "C", { type: "tool_call", callId: "paseo-system:subagent:done" });
    assert.equal(host.goal().obstruction?.reason, "user_stopped");
    await engine.control({ agentId: "a", action: "resume" });
    await flush();
    assert.equal(host.goal().obstruction, undefined, "resume 清 user_stopped");
    assert.equal(host.goal().paused, undefined);
    assert.equal(managedSends(host).length, 0, "外部回合 running 时不打断、不发送");
    assert.equal(host.decision().state, "running");
    await finishTurn(host, engine, "C", { kind: "completed" });
    assert.equal(managedSends(host).length, 1, "外部回合结束后按显式继续资格恰续跑一次");
    assert.equal(host.goal().continuationCount, 1);
  } finally { await engine.dispose(); await tx.dispose(); }
});

test("R89-C11 切号期间 canceled 仍归 SWITCH 而非 replacement/user_stopped，不撤队列", async () => {
  const host = new R89Host(); host.addAgent();
  const guard: SwitchGuard = { isBusy: () => true, status: () => "switching", lastSwitch: () => null, observe: () => () => {}, dispose: () => {} };
  const { engine, tx } = makeEngine(host, { switchGuard: guard });
  try {
    await beginGoal(host, engine);
    await startTurn(host, engine, "A", { type: "user_message", text: "切号前任务", messageId: "u-a" });
    host.queue.push({ agentId: "a", messageId: "session-workbench:goal-continue:a:switch-old", state: "queued", held: false, text: "等待切号接力" });
    host.emitWire("a", { type: "turn_canceled", provider: "antigravity", turnId: "A", reason: "Canceled by provider", nextTurnPending: true });
    host.agent().status = "idle";
    await engine.onTurnAfter({ agent: hookAgent, turnId: "A", outcome: CANCELED });
    await flush();
    const g = host.goal();
    assert.equal(g.lastTurn?.interruptedBySwitch, true, "保留 R56 切号中断标志");
    assert.equal(g.lastTurn?.interruptedByReplacement, undefined, "切号优先级最高，不写 R");
    assert.equal(g.obstruction, undefined);
    assert.deepEqual(host.withdrawCalls, []);
    assert.equal(managedSends(host).length, 0, "切号守卫忙期间零发送");
  } finally { await engine.dispose(); await tx.dispose(); }
});

test("R89-C12 paused 下 canceled 仅记诊断 lastTurn，不额外写 user_stopped，保持 paused 零发送", async () => {
  const host = new R89Host(); host.addAgent(); const { engine, tx } = makeEngine(host);
  try {
    await beginGoal(host, engine, "暂停优先目标");
    await engine.control({ agentId: "a", action: "pause" });
    host.agents.get("a")!.metadata[GOAL_METADATA_KEY] = { ...host.goal() };
    host.agent().status = "idle";
    host.append("a", [{ turnId: "A", seqStart: host.nextSeq("a"), item: { type: "user_message", text: "暂停中的旧回合", messageId: "u-a" } }]);
    await engine.onTurnAfter({ agent: hookAgent, turnId: "A", outcome: CANCELED });
    await flush();
    const g = host.goal();
    assert.equal(g.paused, true, "paused 保持");
    assert.equal(g.obstruction, undefined, "不额外写 user_stopped 锁存");
    assert.equal(g.lastTurn?.outcome, "canceled", "只记诊断回合事实");
    assert.equal(g.lastTurn?.interruptedByReplacement, undefined);
    assert.equal(host.decision().state, "paused");
    assert.equal(host.decision().reason, "user_paused");
    assert.equal(managedSends(host).length, 0);
    assert.deepEqual(host.withdrawCalls, [], "未新增撤回动作");
  } finally { await engine.dispose(); await tx.dispose(); }
});

test("R89-C13 no_progress 等其他停止原因仍走 conversing（未运行·原因），不被本次特殊分支泛化", () => {
  for (const [reason, label] of [["no_progress", "没有新进展"], ["too_frequent", "续跑过于频繁"], ["unrecoverable", "不可恢复错误"]] as const) {
    const base: GoalDoc = { ...newGoalDoc("a", "R89 纯函数目标", BASE), obstruction: { reason, since: BASE - 1 }, lastTurn: { turnId: "t0", outcome: "completed", at: BASE - 2 } };
    const decision = decide({ doc: base, live: { status: "running" } }, BASE);
    assert.equal(decision.state, "conversing", `${reason} 保持 conversing`);
    assert.equal(decision.reason, reason);
    assert.equal(decision.text, `未运行 · ${label}`);
    assert.equal(decision.action, "none");
  }
});

test("R89-C14 R57-F1：recovered completed 不覆盖 user_stopped/canceled，也不覆盖 replacement canceled 事实", async () => {
  // 既有硬闸：真 Stop 已落 user_stopped/canceled → recovered completed 被拒。
  {
    const host = new R89Host(); host.addAgent(); const { engine, tx } = makeEngine(host);
    try {
      await beginGoal(host, engine);
      await engine.onTurnAfter({ agent: hookAgent, turnId: "t-run", outcome: CANCELED });
      await flush();
      assert.equal(host.goal().obstruction?.reason, "user_stopped");
      await engine.onTurnAfter({ agent: hookAgent, turnId: "t-run", outcome: { kind: "completed" }, recovered: true });
      await flush();
      assert.equal(host.goal().lastTurn?.outcome, "canceled");
      assert.equal(host.goal().obstruction?.reason, "user_stopped");
      assert.equal(managedSends(host).length, 0);
    } finally { await engine.dispose(); await tx.dispose(); }
  }
  // R89 新事实：replacement canceled + R → recovered completed 同 turnId 绝不覆盖、不清 R、不误续跑。
  {
    const host = new R89Host(); host.addAgent(); const { engine, tx } = makeEngine(host);
    try {
      await beginGoal(host, engine);
      await startTurn(host, engine, "t-run", { type: "user_message", text: "旧回合", messageId: "u-a" });
      host.emitWire("a", { type: "turn_canceled", provider: "antigravity", turnId: "t-run", reason: "Canceled by provider", nextTurnPending: true });
      host.agent().status = "running"; host.agent().nextTurnPending = true;
      await engine.onTurnAfter({ agent: hookAgent, turnId: "t-run", outcome: CANCELED });
      assert.equal(host.goal().lastTurn?.interruptedByReplacement, true);
      await engine.onTurnAfter({ agent: hookAgent, turnId: "t-run", outcome: { kind: "completed" }, recovered: true });
      await flush();
      const g = host.goal();
      assert.equal(g.lastTurn?.outcome, "canceled", "同 turnId recovered 不覆盖");
      assert.equal(g.lastTurn?.interruptedByReplacement, true, "R 事实不被覆盖");
      assert.equal(g.obstruction, undefined);
      assert.equal(managedSends(host).length, 0);
      assert.equal(g.noProgressCount ?? 0, 0);
    } finally { await engine.dispose(); await tx.dispose(); }
  }
});

test("R89-C15 R88 衔接：真 Stop 清 pending/reminded 并撤 guard；replacement 不清 requirementWake、不撤 guard/队列", async () => {
  const pendingWake = (messageId: string) => ({
    remindedFingerprint: "fp-old",
    remindedAt: BASE - 10,
    pending: { fingerprint: "fp-old", messageId, text: "旧守卫提醒", at: BASE, attempts: 0, deadline: BASE + 600_000 },
  });
  // a) 真 Stop：F-04 继续有效。
  {
    const host = new R89Host(); host.addAgent(); const { engine, tx } = makeEngine(host);
    try {
      await beginGoal(host, engine);
      const guardId = host.queuedGuard("a", "fp-old");
      const seed = host.goal();
      seed.requirementWake = pendingWake(guardId);
      host.agent().metadata[GOAL_METADATA_KEY] = seed;
      await engine.onTurnAfter({ agent: hookAgent, turnId: "A", outcome: CANCELED });
      await flush();
      const g = host.goal();
      assert.equal(g.obstruction?.reason, "user_stopped");
      assert.equal(g.requirementWake, undefined, "终止性 Stop 清 remindedFingerprint/普通/专用 pending");
      assert.equal(host.queue.find(item => item.messageId === guardId)?.state, "withdrawn", "终止性 Stop 撤 guard 消息");
      assert.equal(managedSends(host).length, 0);
    } finally { await engine.dispose(); await tx.dispose(); }
  }
  // b) 替换型取消：不清 requirementWake、不撤 guard。
  {
    const host = new R89Host(); host.addAgent(); const { engine, tx } = makeEngine(host);
    try {
      await beginGoal(host, engine);
      await startTurn(host, engine, "A", { type: "user_message", text: "旧回合", messageId: "u-a" });
      const guardId = host.queuedGuard("a", "fp-old");
      const beforeWake = pendingWake(guardId);
      const seed = host.goal();
      seed.requirementWake = beforeWake;
      host.agent().metadata[GOAL_METADATA_KEY] = seed;
      host.emitWire("a", { type: "turn_canceled", provider: "antigravity", turnId: "A", reason: "Canceled by provider", nextTurnPending: true });
      host.agent().status = "running"; host.agent().nextTurnPending = true;
      await engine.onTurnAfter({ agent: hookAgent, turnId: "A", outcome: CANCELED });
      await flush();
      const g = host.goal();
      assert.equal(g.obstruction, undefined);
      assert.equal(g.lastTurn?.interruptedByReplacement, true);
      assert.deepEqual(g.requirementWake, beforeWake, "REPLACED 不清 R88 去重/待发状态");
      assert.deepEqual(host.withdrawCalls, [], "REPLACED 不撤 guard/任何托管队列");
      assert.equal(host.queue.find(item => item.messageId === guardId)?.state, "queued");
      assert.equal(managedSends(host).length, 0);
    } finally { await engine.dispose(); await tx.dispose(); }
  }
});

test("R89-C16/C17 重启持久性：真 Stop 锁存重启后仍停且外部 running 不解；replacement R 重启 idle 得 unknown、不回落写 user_stopped", async () => {
  // C16 真 Stop 重启。
  {
    const host = new R89Host(); host.addAgent(); const first = makeEngine(host);
    try {
      await beginGoal(host, first.engine);
      await startTurn(host, first.engine, "A", { type: "user_message", text: "任务", messageId: "u-a" });
      host.agent().status = "idle";
      await first.engine.onTurnAfter({ agent: hookAgent, turnId: "A", outcome: CANCELED });
      await flush();
      assert.equal(host.goal().obstruction?.reason, "user_stopped");
    } finally { await first.engine.dispose(); await first.tx.dispose(); }
    const second = makeEngine(host);
    try {
      await second.engine.startupScan(); await flush();
      assert.equal(host.goal().obstruction?.reason, "user_stopped", "重启不改写持久锁存");
      assert.equal(managedSends(host).length, 0);
      host.agent().status = "running"; host.agent().nextTurnPending = undefined;
      assert.equal(host.decision().state, "stopped");
      assert.equal(host.decision().text, "已停 · 上一回合被中止（会话运行中，目标保持停止）");
      assert.equal(managedSends(host).length, 0);
    } finally { await second.engine.dispose(); await second.tx.dispose(); }
  }
  // C17 replacement R 重启。
  {
    const host = new R89Host(); host.addAgent(); const first = makeEngine(host);
    try {
      await beginGoal(host, first.engine);
      await startTurn(host, first.engine, "A", { type: "user_message", text: "任务", messageId: "u-a" });
      host.emitWire("a", { type: "turn_canceled", provider: "antigravity", turnId: "A", reason: "Canceled by provider", nextTurnPending: true });
      host.agent().status = "running"; host.agent().nextTurnPending = true;
      await first.engine.onTurnAfter({ agent: hookAgent, turnId: "A", outcome: CANCELED });
      assert.equal(host.goal().lastTurn?.interruptedByReplacement, true);
    } finally { await first.engine.dispose(); await first.tx.dispose(); }
    host.agent().status = "idle"; host.agent().nextTurnPending = undefined;
    const second = makeEngine(host);
    try {
      await second.engine.startupScan(); await flush();
      const g = host.goal();
      assert.equal(g.obstruction, undefined, "回落补写必须排除 interruptedByReplacement");
      assert.equal(g.lastTurn?.outcome, "canceled");
      assert.equal(g.lastTurn?.interruptedByReplacement, true, "R 持久保留");
      assert.equal(host.decision().state, "unknown");
      assert.equal(managedSends(host).length, 0, "孤儿 R 不自动续跑也不误写已停");
    } finally { await second.engine.dispose(); await second.tx.dispose(); }
  }
});

test("R89-C18/C19 并发/乱序与重复：旧 A.canceled 与真实用户 U.before 同拍到达按序提交；旧/重复终局不覆盖新回合、不重复计数", async () => {
  const host = new R89Host(); host.addAgent(); const { engine, tx } = makeEngine(host);
  try {
    await beginGoal(host, engine);
    await startTurn(host, engine, "A", { type: "user_message", text: "原任务", messageId: "u-a" });
    host.emitWire("a", { type: "turn_canceled", provider: "antigravity", turnId: "A", reason: "Canceled by provider", nextTurnPending: true });
    host.agent().status = "running"; host.agent().nextTurnPending = undefined;
    host.append("a", [{ turnId: "U", seqStart: host.nextSeq("a"), item: { type: "user_message", text: "用户抢发的新指令", messageId: "33333333-3333-4333-8333-333333333333" } }]);
    // 宿主按序发出 old A.turn.after 后紧跟 U.turn.before，但插件异步体并发启动；R89 lane 必须保证 A 先提交完，U 再按真实用户覆盖。
    const pAfter = engine.onTurnAfter({ agent: hookAgent, turnId: "A", outcome: CANCELED });
    const pBefore = engine.onTurnBefore({ agent: hookAgent, turnId: "U" });
    await Promise.all([pAfter, pBefore]); await flush();
    assert.equal(host.goal().obstruction, undefined, "旧 A 绝不写回 user_stopped");
    assert.equal(host.goal().lastTurn, undefined, "U.before 已清旧 lastTurn，A 不迟到覆盖");
    assert.equal(host.goal().awaitingAutoTurn, undefined);
    assert.equal(host.decision().state, "running");
    await finishTurn(host, engine, "U", { kind: "completed" });
    assert.equal(managedSends(host).length, 1);
    assert.equal(host.goal().continuationCount, 1);
    // C19：旧 A.canceled 再重复投递（同 turnId 已 finished）→ 幂等忽略。
    await engine.onTurnAfter({ agent: hookAgent, turnId: "A", outcome: CANCELED });
    await flush();
    assert.equal(host.goal().lastTurn?.outcome, "completed");
    assert.equal(host.goal().lastTurn?.turnId, "U");
    assert.equal(host.goal().obstruction, undefined);
    assert.equal(managedSends(host).length, 1, "重复旧事件不重复续跑");
    // C19：U.completed 重复投递 → finished 集幂等，不二次计数/不重复发送。
    await engine.onTurnAfter({ agent: hookAgent, turnId: "U", outcome: { kind: "completed" } });
    await flush();
    assert.equal(host.goal().continuationCount, 1);
    assert.equal(host.goal().lastTurn?.turnId, "U");
    assert.equal(managedSends(host).length, 1);
  } finally { await engine.dispose(); await tx.dispose(); }
});

test("R89 影子订阅随 dispose 释放，无泄漏句柄", async () => {
  const host = new R89Host(); host.addAgent(); const { engine, tx } = makeEngine(host);
  try {
    await beginGoal(host, engine);
    assert.ok((host.subscriptions.get("a")?.size ?? 0) >= 1, "目标建立后订阅公开 live stream");
    await startTurn(host, engine, "A", { type: "user_message", text: "任务", messageId: "u-a" });
    assert.equal(host.subscriptions.get("a")?.size ?? 0, 1, "重复边界不重复订阅");
  } finally {
    await engine.dispose();
    assert.equal(host.subscriptions.size, 0, "dispose 释放所有影子订阅");
    await tx.dispose();
  }
});
