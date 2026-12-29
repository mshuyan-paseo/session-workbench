import { test } from "node:test";
import assert from "node:assert/strict";
import { GoalEngine, parseGoalDoc, type GoalAgentSnapshot, type GoalPaseoApi } from "../../server/goal/engine.ts";
import { MetadataTransactionManager } from "../../server/metadata-tx.ts";
import { GOAL_METADATA_KEY, newGoalDoc, type GoalDoc } from "../../shared/goal/contracts.ts";
import { decide } from "../../shared/goal/runtime.ts";
import type { SwitchGuard } from "../../server/goal/switch-guard.ts";
import { withPages } from "./helpers/timeline-pages.ts";

function assertBoundedPagesCall(options: any, expected: Record<string, unknown>, expectedTimeoutMs = 15_000): void {
  const { timeoutMs, signal, ...rest } = options ?? {};
  assert.deepEqual(rest, expected);
  assert.equal(timeoutMs, expectedTimeoutMs, "R225 pages() carries the bounded page timeout");
  // R57FakeHost records structuredClone(options), so the AbortSignal shape is observed as a plain object here.
  assert.ok(signal && typeof signal === "object", "R225 pages() carries an AbortSignal for cancellation");
}

/**
 * R89：canceled 归因与 user_stopped 锁存回归。
 * 假宿主忠实于 Paseo 0.22.4 公开面：
 *  - replacement（CHO promote / 用户 interrupt）时 live=running+nextTurnPending，wire turn_canceled.nextTurnPending=true；
 *  - Stop/cancel_agent 时 live=idle、wire 无 nextTurnPending；queue hold/withdraw 只体现在公开队列；
 *  - 外部通知回合入站按真实 timeline 投影（paseo-system tool_call / session-workbench:* plugin-control）；
 *  - timeline.subscribe 交付真实 SDK payload：{ agentId, event }（外层没有 type:"agent_stream"）；
 *    error 事件同形 { agentId, event:{type:"error",error} } 且 SDK 会自动 release，业务侧须允许下次边界重订。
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
  timelineSubscribe?: "normal" | "missing" | "throw" | "ready-reject-once";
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
  readonly subscribeAttempts = new Map<string, number>();
  readonly refetchFailures = new Map<string, number>();
  readonly refetchCalls: Array<{ agentId: string; options: Record<string, unknown> }> = [];
  private readonly readyRejected = new Set<string>();
  onRefetch: ((agentId: string) => Promise<void> | void) | null = null;
  readonly api: GoalPaseoApi;
  readonly timelineSubscribe: "normal" | "missing" | "throw" | "ready-reject-once";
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
            timeline: withPages({
              async refetch(options: Record<string, any> = {}) {
                if (host.onRefetch) await host.onRefetch(agentId);
                const failures = host.refetchFailures.get(agentId) ?? 0;
                if (failures > 0) {
                  host.refetchFailures.set(agentId, failures - 1);
                  throw new Error("timeline refetch transient unavailable");
                }
                host.refetchCalls.push({ agentId, options: structuredClone(options) });
                // R2-S1：忠实于真实 Paseo 0.22.4 / R57FakeHost.timelinePage 的分页契约：
                // tail 只取末尾 limit 个条目；wholeTurns 仅向前补齐被截断的最旧那一整轮，绝不吐全部历史。
                const all = structuredClone(host.timelines.get(agentId) ?? []);
                const limit = Math.max(1, Number(options.limit ?? 50));
                let slice: TimelineEntry[];
                if (options.direction === "before" && options.cursor?.seq !== undefined) {
                  slice = all.filter(entry => Number(entry.seqStart ?? 0) < Number(options.cursor.seq)).slice(-limit);
                } else {
                  slice = all.slice(-limit);
                }
                if (options.wholeTurns && slice.length > 0) {
                  const oldest = slice[0]!.turnId;
                  const firstSeq = Number(slice[0]!.seqStart ?? 0);
                  slice = [...all.filter(entry => entry.turnId === oldest && Number(entry.seqStart ?? 0) < firstSeq), ...slice];
                }
                const first = slice[0];
                const hasOlder = Boolean(first) && all.some(entry => Number(entry.seqStart ?? 0) < Number(first.seqStart ?? 0));
                return { entries: slice, hasOlder, startCursor: first ? { epoch: "r89-epoch", seq: Number(first.seqStart ?? 0) } : null };
              },
              ...(host.timelineSubscribe === "missing" ? {} : {
                subscribe(handler: (message: any) => void) {
                  if (host.timelineSubscribe === "throw") throw new Error("timeline subscribe unavailable");
                  host.subscribeAttempts.set(agentId, (host.subscribeAttempts.get(agentId) ?? 0) + 1);
                  let set = host.subscriptions.get(agentId);
                  if (!set) { set = new Set(); host.subscriptions.set(agentId, set); }
                  set.add(handler);
                  const stop = (() => {
                    const current = host.subscriptions.get(agentId);
                    current?.delete(handler);
                    if (current && current.size === 0) host.subscriptions.delete(agentId);
                  }) as (() => void) & { ready?: Promise<unknown> };
                  const rejectReady = host.timelineSubscribe === "ready-reject-once" && !host.readyRejected.has(agentId);
                  if (rejectReady) {
                    host.readyRejected.add(agentId);
                    const rejected = Promise.reject(new Error("timeline subscribe ready rejected"));
                    stop.ready = rejected;
                    // 真实 SDK 的 ready 拒绝会 notify error 并自动 release；这里同样释放 handler。
                    void rejected.catch(() => stop()).catch(() => undefined);
                  } else {
                    stop.ready = Promise.resolve();
                  }
                  return stop;
                },
              }),
            }),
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
  /** 与 @getpaseo/client 0.22.4 handle.timeline.subscribe(handler) 完全一致：只交付 { agentId, event }。 */
  emitWire(id: string, event: Record<string, unknown>): void {
    for (const handler of [...(this.subscriptions.get(id) ?? [])]) handler({ agentId: id, event });
  }
  /** 测试越权/错投：把指定 agentId 的 envelope 投给另一个订阅 handler，业务应忽略。 */
  emitRawTo(id: string, message: Record<string, unknown>): void {
    for (const handler of [...(this.subscriptions.get(id) ?? [])]) handler(message);
  }
  /** 模拟 SDK 运行期 agent.timeline.error：先 notify({agentId,event:{type:"error"}})，随后自动 release。 */
  emitSubscriptionError(id: string, error = "socket reset"): void {
    const handlers = [...(this.subscriptions.get(id) ?? [])];
    for (const handler of handlers) handler({ agentId: id, event: { type: "error", error } });
    this.subscriptions.delete(id);
  }
  failNextRefetch(id: string, times = 1): void {
    this.refetchFailures.set(id, (this.refetchFailures.get(id) ?? 0) + times);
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
      // r2-8：旧形态（仅 remindedFingerprint/remindedAt）读取迁移会补齐保守绑定字段；待发/已送达事实必须原样保留。
      assert.deepEqual(g.requirementWake, { ...beforeWake, remindedCount: 1, remindedTurnId: null }, "REPLACED 不清 R88 去重/待发状态（仅按 r2 迁移补齐旧回合绑定）");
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

// ---------------------------------------------------------------------------
// R2（245-R88 联合审查 N-01/N-02/N-03/S-N01/S-N02）：真实 SDK payload、真乱序、提交后占位、dispose 收口。
// ---------------------------------------------------------------------------

const runtimeState = (engine: GoalEngine): any => (engine as any).runtimes.get("a");

test("R89-R2 N-01a 真实 SDK {agentId,event}：marker true 即使处理时快照已 idle 仍严格判 REPLACED；错投 agentId 被忽略", async () => {
  const host = new R89Host(); host.addAgent(); const { engine, tx } = makeEngine(host);
  try {
    await beginGoal(host, engine);
    assert.equal(host.subscribeAttempts.get("a"), 1, "目标建立即订阅公开 live stream");
    await startTurn(host, engine, "A", { type: "user_message", text: "旧回合", messageId: "u-a" });
    // 错投 envelope（raw.agentId 不属于本订阅）必须直接忽略，不能污染 A 的标记。
    host.emitRawTo("a", { agentId: "other-agent", event: { type: "turn_canceled", provider: "antigravity", turnId: "A", nextTurnPending: true } });
    assert.equal(runtimeState(engine).cancelMarkers.size, 0, "不同 agentId 的 envelope 被忽略");
    // 真实 @getpaseo/client 0.22.4 index.js:389-392：handler 收到 message.payload = {agentId,event}，外层无 type。
    host.emitWire("a", { type: "turn_canceled", provider: "antigravity", turnId: "A", reason: "Canceled by provider", nextTurnPending: true });
    assert.equal(runtimeState(engine).cancelMarkers.get("A"), true, "真实 payload 形状写入 marker true");
    host.agent().status = "idle"; host.agent().nextTurnPending = undefined;
    await engine.onTurnAfter({ agent: hookAgent, turnId: "A", outcome: CANCELED });
    await flush();
    const g = host.goal();
    assert.equal(g.obstruction, undefined, "真实 marker 压过迟到的 idle 快照");
    assert.equal(g.lastTurn?.outcome, "canceled");
    assert.equal(g.lastTurn?.interruptedByReplacement, true, "必判 REPLACED：只记 R，不写 user_stopped");
    assert.equal(host.decision().state, "unknown");
    assert.equal(managedSends(host).length, 0);
  } finally { await engine.dispose(); await tx.dispose(); }
});

test("R89-R2 N-01b 真实 SDK {agentId,event}：nextTurnPending 缺省即 marker false，严格压过 running 回退→写 user_stopped", async () => {
  const host = new R89Host(); host.addAgent(); const { engine, tx } = makeEngine(host);
  try {
    await beginGoal(host, engine);
    await startTurn(host, engine, "A", { type: "user_message", text: "用户真 Stop 的回合", messageId: "u-a" });
    // 真 Stop：wire turn_canceled 不带 nextTurnPending（undefined→false），随后外部通知可能很快把 live 拉起。
    host.emitWire("a", { type: "turn_canceled", provider: "antigravity", turnId: "A", reason: "Canceled by provider" });
    assert.equal(runtimeState(engine).cancelMarkers.has("A"), true, "真实 payload 形状写入布尔 marker");
    assert.equal(runtimeState(engine).cancelMarkers.get("A"), false, "nextTurnPending 缺省按 false");
    // 外部通知短时唤起导致 canceled 钩子处理时 snapshot 已 running（且即便 pending=true），marker false 仍必须更高优先。
    host.agent().status = "running"; host.agent().nextTurnPending = true;
    await engine.onTurnAfter({ agent: hookAgent, turnId: "A", outcome: CANCELED });
    await flush();
    const g = host.goal();
    assert.equal(g.obstruction?.reason, "user_stopped", "marker false 压过 running/pending 回退，绝不误判替换");
    assert.equal(g.lastTurn?.outcome, "canceled");
    assert.equal(g.lastTurn?.interruptedByReplacement, undefined);
    assert.equal(host.decision().state, "stopped");
    assert.equal(host.decision().text, "已停 · 上一回合被中止（会话运行中，目标保持停止）");
    assert.equal(managedSends(host).length, 0);
  } finally { await engine.dispose(); await tx.dispose(); }
});

test("R89-R2 N-01c / S-N01 ready 拒绝与运行期 error 后：释放失效句柄，下次合法边界重新订阅并恢复真实标记", async () => {
  // ready 拒绝：SDK/引擎的 ready.catch 收口，不能在句柄上永久卡死。
  {
    const host = new R89Host({ timelineSubscribe: "ready-reject-once" }); host.addAgent(); const { engine, tx } = makeEngine(host);
    try {
      await beginGoal(host, engine); await flush();
      assert.equal(host.subscribeAttempts.get("a"), 1);
      assert.equal(runtimeState(engine).timelineUnsub, null, "ready 拒绝后失效句柄清空");
      assert.equal(host.subscriptions.get("a")?.size ?? 0, 0, "真实 ready 拒绝会 release 旧订阅");
      // 下一次合法边界（下回合 before）必须重新订阅。
      await startTurn(host, engine, "A", { type: "user_message", text: "ready 重订后的回合", messageId: "u-a" });
      assert.equal(host.subscribeAttempts.get("a"), 2, "ready 拒绝后可重新订阅");
      assert.equal(host.subscriptions.get("a")?.size ?? 0, 1);
      host.emitWire("a", { type: "turn_canceled", provider: "antigravity", turnId: "A", nextTurnPending: true });
      assert.equal(runtimeState(engine).cancelMarkers.get("A"), true, "重订后的真实 payload 生效");
    } finally { await engine.dispose(); await tx.dispose(); }
  }
  // 运行期 error：SDK 先交付 {agentId,event:{type:"error"}} 再自动 release；SW 必须同步清 timelineUnsub，否则永不重订。
  {
    const host = new R89Host(); host.addAgent(); const { engine, tx } = makeEngine(host);
    try {
      await beginGoal(host, engine);
      assert.equal(host.subscribeAttempts.get("a"), 1);
      assert.ok(runtimeState(engine).timelineUnsub, "初始订阅在位");
      host.emitSubscriptionError("a", "socket reset");
      assert.equal(runtimeState(engine).timelineUnsub, null, "运行期 error 后清空已自动释放的句柄");
      assert.equal(host.subscriptions.get("a")?.size ?? 0, 0);
      await startTurn(host, engine, "A", { type: "user_message", text: "error 重订后的回合", messageId: "u-a" });
      assert.equal(host.subscribeAttempts.get("a"), 2, "运行期 error 后下次合法边界重新订阅");
      assert.equal(host.subscriptions.get("a")?.size ?? 0, 1);
      host.emitWire("a", { type: "turn_canceled", provider: "antigravity", turnId: "A", nextTurnPending: true });
      assert.equal(runtimeState(engine).cancelMarkers.get("A"), true, "重订后的 marker true 真实生效");
      host.agent().status = "idle"; host.agent().nextTurnPending = undefined;
      await engine.onTurnAfter({ agent: hookAgent, turnId: "A", outcome: CANCELED });
      assert.equal(host.goal().obstruction, undefined);
      assert.equal(host.goal().lastTurn?.interruptedByReplacement, true);
    } finally { await engine.dispose(); await tx.dispose(); }
  }
});

test("R89-R2 N-02a 真乱序旧 A 迟到（B 正打开）：marker true/false/无 marker 均丢弃，不写 user_stopped、不动 openTurnId=B", async () => {
  for (const variant of ["marker-true", "marker-false", "no-marker"] as const) {
    const host = new R89Host(); host.addAgent(); const { engine, tx } = makeEngine(host);
    try {
      await beginGoal(host, engine);
      await startTurn(host, engine, "A", { type: "user_message", text: "旧回合 A", messageId: "u-a" });
      await startTurn(host, engine, "B", { type: "tool_call", callId: "paseo-system:subagent:started" });
      assert.equal(runtimeState(engine).openTurnId, "B");
      if (variant === "marker-true") host.emitWire("a", { type: "turn_canceled", provider: "antigravity", turnId: "A", nextTurnPending: true });
      if (variant === "marker-false") host.emitWire("a", { type: "turn_canceled", provider: "antigravity", turnId: "A" });
      // A.after 首次迟到：B 已 before 正在打开；绝不能进入事务改写 B 的回合事实。
      await engine.onTurnAfter({ agent: hookAgent, turnId: "A", outcome: CANCELED });
      await flush();
      const g = host.goal();
      assert.equal(g.obstruction, undefined, `${variant}: 迟到旧 A 不写 user_stopped`);
      assert.equal(g.lastTurn, undefined, `${variant}: B 正打开，lastTurn 保持空`);
      assert.equal(runtimeState(engine).openTurnId, "B", `${variant}: 不清理 B 的 openTurnId`);
      assert.equal(runtimeState(engine).finishedTurnIds.has("A"), true, `${variant}: 明确陈旧记入 finished 幂等`);
      assert.equal(managedSends(host).length, 0);
      assert.deepEqual(host.withdrawCalls, []);
      assert.equal(host.decision().state, "running");
    } finally { await engine.dispose(); await tx.dispose(); }
  }
});

test("R89-R2 N-02b 真乱序旧 A 迟到（B 已 before+completed 且已触发续跑意图）：marker true/false/无 marker 均丢弃，B 事实与意图原样", async () => {
  for (const variant of ["marker-true", "marker-false", "no-marker"] as const) {
    const host = new R89Host(); host.addAgent(); const { engine, tx } = makeEngine(host);
    try {
      await beginGoal(host, engine);
      await startTurn(host, engine, "A", { type: "user_message", text: "旧回合 A", messageId: "u-a" });
      await startTurn(host, engine, "B", { type: "user_message", text: "外部目标更新通知", messageId: `session-workbench:goal-update:a:r2-${variant}`, clientMessageId: `session-workbench:goal-update:a:r2-${variant}` });
      await finishTurn(host, engine, "B", { kind: "completed" });
      const beforeLate = structuredClone(host.goal());
      assert.equal(beforeLate.lastTurn?.turnId, "B");
      assert.equal(beforeLate.lastTurn?.outcome, "completed");
      assert.ok(beforeLate.continuationIntent?.messageId, `${variant}: B 已完成并落盘续跑意图`);
      assert.ok(beforeLate.continuationIntent?.sentAt !== undefined, "续跑已被宿主受理");
      assert.equal(runtimeState(engine).openTurnId, null, "B 提交后 open 正常清空");
      assert.equal(managedSends(host).length, 1);
      if (variant === "marker-true") host.emitWire("a", { type: "turn_canceled", provider: "antigravity", turnId: "A", nextTurnPending: true });
      if (variant === "marker-false") host.emitWire("a", { type: "turn_canceled", provider: "antigravity", turnId: "A" });
      // B 已 before 且已 completed，openTurnId 回到 null；旧 A.after 此时才首次到达，仍必须被单调回合序拒收。
      await engine.onTurnAfter({ agent: hookAgent, turnId: "A", outcome: CANCELED });
      await flush();
      const g = host.goal();
      assert.deepEqual(g.lastTurn, beforeLate.lastTurn, `${variant}: 绝不覆写 B completed`);
      assert.deepEqual(g.continuationIntent, beforeLate.continuationIntent, `${variant}: 绝不吞掉已触发的续跑意图`);
      assert.equal(g.awaitingAutoTurn, beforeLate.awaitingAutoTurn);
      assert.equal(g.continuationCount, beforeLate.continuationCount);
      assert.equal(g.obstruction, undefined);
      assert.equal(runtimeState(engine).openTurnId, null, `${variant}: 迟到 A 不移动当前 open 状态`);
      assert.equal(runtimeState(engine).finishedTurnIds.has("A"), true);
      assert.equal(managedSends(host).length, 1, `${variant}: 不重复发送`);
      assert.equal(host.clock.pending(), 1, `${variant}: 仅保留 B 的原确认窗 timer`);
    } finally { await engine.dispose(); await tx.dispose(); }
  }
});

test("R89-R2 N-02c 冷启动/重启无内存序：持久 lastTurn=B 且 timeline 中 B 严格晚于首次迟到的 A → 事务内拒收旧 A 不写盘", async () => {
  const host = new R89Host(); host.addAgent(); const first = makeEngine(host);
  let beforeLate: GoalDoc;
  try {
    await beginGoal(host, first.engine);
    await startTurn(host, first.engine, "A", { type: "user_message", text: "旧回合 A", messageId: "u-a" });
    await startTurn(host, first.engine, "B", { type: "user_message", text: "外部目标更新通知", messageId: "session-workbench:goal-update:a:r2-cold", clientMessageId: "session-workbench:goal-update:a:r2-cold" });
    await finishTurn(host, first.engine, "B", { kind: "completed" });
    beforeLate = structuredClone(host.goal());
    assert.equal(beforeLate.lastTurn?.turnId, "B");
    assert.ok(beforeLate.continuationIntent?.messageId);
    assert.equal(managedSends(host).length, 1);
  } finally { await first.engine.dispose(); await first.tx.dispose(); }
  // 新实例：无 seenTurnSeq/latestOpened/latestCommitted/finished 内存；首个送达的是旧 A 的 canceled。
  // 事务内用有序整轮 [A..., B...] 比较：持久 lastTurn=B 严格晚于 A，即使 A 完全不在本次过滤后的 entries 中也必须拒收。
  const second = makeEngine(host);
  try {
    const rt = runtimeState(second.engine);
    assert.equal(rt, undefined, "冷启动尚无该会话内存事实");
    const entry = second.engine.onTurnAfter({ agent: hookAgent, turnId: "A", outcome: CANCELED });
    await entry; await flush();
    const g = host.goal();
    assert.deepEqual(g.lastTurn, beforeLate.lastTurn, "事务内按 timeline 顺序判 A 早于持久 lastTurn=B，直接陈旧返回且不写文档");
    assert.deepEqual(g.continuationIntent, beforeLate.continuationIntent, "持久续跑意图不被旧事件清空");
    assert.equal(g.obstruction, undefined);
    assert.equal(g.updatedAt, beforeLate.updatedAt, "陈旧返回零 metadata 写入");
    assert.equal(runtimeState(second.engine).finishedTurnIds.has("A"), true, "冷启动明确判陈旧后可记 finished");
    assert.equal(managedSends(host).length, 1);
  } finally { await second.engine.dispose(); await second.tx.dispose(); }
});

test("R89-R2 N-03a 首次 completed 的 timeline 瞬时异常：不提前占 finished/不丢 openTurnId，故障恢复后同 turnId 重投正常落盘并续跑一次", async () => {
  const host = new R89Host(); host.addAgent(); const { engine, tx } = makeEngine(host);
  try {
    await beginGoal(host, engine);
    await startTurn(host, engine, "A", { type: "user_message", text: "瞬时故障也要恢复", messageId: "u-a" });
    const rt = runtimeState(engine);
    host.failNextRefetch("a", 1);
    host.agent().status = "idle"; host.agent().nextTurnPending = undefined;
    host.append("a", [{ turnId: "A", seqStart: host.nextSeq("a"), item: { type: "assistant_message", text: "正常完成正文" } }]);
    await engine.onTurnAfter({ agent: hookAgent, turnId: "A", outcome: { kind: "completed" } });
    await flush();
    assert.equal(host.goal().lastTurn, undefined, "首次瞬时异常未写任何回合事实");
    assert.equal(rt.finishedTurnIds.has("A"), false, "失败绝不提前占 finishedTurnIds");
    assert.equal(rt.openTurnId, "A", "失败不清 openTurnId");
    assert.equal(managedSends(host).length, 0);
    assert.ok(host.logs.some(line => line.includes("回合后处理") && line.includes("timeline refetch transient unavailable")));
    // 故障恢复后宿主/重试同 turnId 重投权威终局。
    await engine.onTurnAfter({ agent: hookAgent, turnId: "A", outcome: { kind: "completed" } });
    await flush();
    const g = host.goal();
    assert.equal(g.lastTurn?.turnId, "A");
    assert.equal(g.lastTurn?.outcome, "completed");
    assert.equal(g.obstruction, undefined);
    assert.equal(rt.finishedTurnIds.has("A"), true, "成功提交后才记 finished");
    assert.equal(rt.openTurnId, null, "成功提交后才清 openTurnId");
    assert.equal(managedSends(host).length, 1, "恢复后正常续跑恰一次");
    assert.equal(g.continuationCount, 1);
  } finally { await engine.dispose(); await tx.dispose(); }
});

test("R89-R2 N-03b recovered 被 R57-F1 硬闸早退：不占 finished，随后同 turnId 实时权威仍按原语义落盘", async () => {
  const host = new R89Host(); host.addAgent(); const { engine, tx } = makeEngine(host);
  try {
    await beginGoal(host, engine);
    // 先用真 Stop 形成持久 user_stopped 锁存。
    await startTurn(host, engine, "S", { type: "user_message", text: "真 Stop 回合", messageId: "u-s" });
    host.agent().status = "idle"; host.agent().nextTurnPending = undefined;
    host.append("a", [{ turnId: "S", seqStart: host.nextSeq("a"), item: { type: "assistant_message", text: "已中止" } }]);
    await engine.onTurnAfter({ agent: hookAgent, turnId: "S", outcome: CANCELED });
    await flush();
    assert.equal(host.goal().obstruction?.reason, "user_stopped");
    // 插件离线期间外部回合 T 的证据（非真实用户入站）。
    host.append("a", [
      { turnId: "T", seqStart: host.nextSeq("a"), item: { type: "user_message", text: "外部目标更新通知", messageId: "session-workbench:goal-update:a:r2-recovered", clientMessageId: "session-workbench:goal-update:a:r2-recovered" } },
      { turnId: "T", seqStart: host.nextSeq("a") + 1, item: { type: "assistant_message", text: "离线补判的失败证据" } },
    ]);
    const rt = runtimeState(engine);
    await engine.onTurnAfter({ agent: hookAgent, turnId: "T", outcome: { kind: "failed", error: { message: "provider 500" } }, recovered: true });
    await flush();
    assert.equal(rt.finishedTurnIds.has("T"), false, "recovered 被持久锁存硬闸拒绝时绝不占 finishedTurnIds");
    assert.equal(host.goal().obstruction?.reason, "user_stopped", "R57-F1 硬闸保持");
    assert.equal(host.goal().lastTurn?.turnId, "S", "被拒 recovered 零写入");
    // 同一 turnId 的实时权威 hook（非 recovered）仍必须按原语义处理：可记 completed 回合事实，但 externalPlugin 仍不清 user_stopped。
    await engine.onTurnAfter({ agent: hookAgent, turnId: "T", outcome: { kind: "completed" } });
    await flush();
    const g = host.goal();
    assert.equal(g.lastTurn?.turnId, "T", "实时权威不被早退 recovered 永久封杀");
    assert.equal(g.lastTurn?.outcome, "completed");
    assert.equal(g.lastTurn?.recovered, undefined);
    assert.equal(g.obstruction?.reason, "user_stopped", "外部 completed 仍绝不清锁存");
    assert.equal(rt.finishedTurnIds.has("T"), true, "实时权威成功提交后才占位");
    assert.equal(managedSends(host).length, 0);
    assert.equal(host.decision().state, "stopped");
  } finally { await engine.dispose(); await tx.dispose(); }
});

test("R89-R2 S-N02 dispose 等待进行中的 lifecycle lane：tx.write 前收口，关闭后绝不写 metadata/发送/清理其它会话", async () => {
  const host = new R89Host(); host.addAgent(); const { engine, tx } = makeEngine(host);
  let releaseGate!: () => void;
  const gate = new Promise<void>(resolve => { releaseGate = resolve; });
  let enteredResolve!: () => void;
  const entered = new Promise<void>(resolve => { enteredResolve = resolve; });
  let pendingAfter: Promise<void> | null = null;
  let pendingDispose: Promise<void> | null = null;
  try {
    await beginGoal(host, engine);
    await startTurn(host, engine, "A", { type: "user_message", text: "dispose 时仍在途的回合", messageId: "u-a" });
    const rt = runtimeState(engine);
    host.onRefetch = async agentId => {
      if (agentId !== "a") return;
      enteredResolve();
      await gate;
    };
    host.agent().status = "idle"; host.agent().nextTurnPending = undefined;
    host.append("a", [{ turnId: "A", seqStart: host.nextSeq("a"), item: { type: "assistant_message", text: "不再落盘的完成" } }]);
    pendingAfter = engine.onTurnAfter({ agent: hookAgent, turnId: "A", outcome: { kind: "completed" } });
    await entered;
    assert.ok(pendingAfter, "onTurnAfter 已进入 lane 并阻塞在观察读取");
    let disposed = false;
    pendingDispose = engine.dispose().then(() => { disposed = true; });
    await flush(6);
    assert.equal(disposed, false, "dispose 必须等待已进入的 lifecycleLanes 全部 settle");
    assert.equal(host.goal().lastTurn, undefined, "等待期间尚未写盘");
    releaseGate();
    await Promise.all([pendingAfter, pendingDispose]);
    assert.equal(disposed, true);
    const g = host.goal();
    assert.equal(g.lastTurn, undefined, "dispose 后 even gate 放行也不得写 metadata");
    assert.equal(g.continuationIntent, undefined);
    assert.equal(rt.finishedTurnIds.has("A"), false, "被 dispose 收口的未提交工作不占 finished");
    assert.equal(managedSends(host).length, 0, "dispose 后不发送续跑");
    assert.equal(host.subscriptions.size, 0);
  } finally {
    releaseGate();
    await Promise.allSettled([pendingAfter, pendingDispose]);
    await tx.dispose();
  }
});

// ---------------------------------------------------------------------------
// R3（245-R88 R2 终审）：真实 limit/wholeTurns 分页、冷启动宽尾页核查、双丢 hook 新回合接管。
// ---------------------------------------------------------------------------

test("R89-R3 R2-F2 双丢 hook：A.before 后 A.after 丢失、B.before 也丢失，仅 B.after(completed) 到达仍按新回合落盘并正常续跑", async () => {
  const host = new R89Host(); host.addAgent(); const { engine, tx } = makeEngine(host);
  try {
    await beginGoal(host, engine);
    await startTurn(host, engine, "A", { type: "user_message", text: "旧回合 A（after 将丢失）", messageId: "u-a" });
    assert.equal(runtimeState(engine).openTurnId, "A");
    assert.equal(runtimeState(engine).seenTurnSeq.get("A"), 1);
    // A.after 永远丢失；B.before 也丢失（内存从未见过 B）；真实 timeline 已出现完整 B 回合。
    host.agent().status = "idle"; host.agent().nextTurnPending = undefined;
    host.append("a", [
      { turnId: "B", seqStart: host.nextSeq("a"), item: { type: "user_message", text: "外部目标更新通知", messageId: "session-workbench:goal-update:a:r3-double-drop", clientMessageId: "session-workbench:goal-update:a:r3-double-drop" } },
      { turnId: "B", seqStart: host.nextSeq("a") + 1, item: { type: "assistant_message", text: "新回合 B 正常完成" } },
    ]);
    await engine.onTurnAfter({ agent: hookAgent, turnId: "B", outcome: { kind: "completed" } });
    await flush();
    const g = host.goal();
    assert.equal(g.lastTurn?.turnId, "B", "未见 before 的新回合 after 不得因旧 openTurnId=A 被误丢弃");
    assert.equal(g.lastTurn?.outcome, "completed");
    assert.equal(g.obstruction, undefined);
    const rt = runtimeState(engine);
    assert.equal(rt.openTurnId, null, "提交成功后清理旧 A 丢失 after 遗留的 openTurnId");
    assert.equal(rt.finishedTurnIds.has("B"), true);
    assert.equal(rt.finishedTurnIds.has("A"), false, "旧 A 尚未收到终局，不冒充已收口");
    assert.equal(rt.seenTurnSeq.get("B") > rt.seenTurnSeq.get("A"), true, "提交后才为未见过的新 B 分配更新序号");
    assert.equal(rt.latestCommittedTurnSeq, rt.seenTurnSeq.get("B"));
    assert.equal(managedSends(host).length, 1, "B completed 正常触发续跑恰一次");
    assert.equal(g.continuationCount, 1);
    assert.ok(g.continuationIntent?.messageId, "续跑意图按正常 completed 路径落盘");
  } finally { await engine.dispose(); await tx.dispose(); }
});

test("R89-R3 R2-F1a 冷启动真实 limit:1/wholeTurns 尾页只含 B：旧 A 在更宽尾页中早于 B，含续跑意图在位也必须零写入拒收", async () => {
  const host = new R89Host(); host.addAgent(); const first = makeEngine(host);
  let beforeLate: GoalDoc;
  try {
    await beginGoal(host, first.engine);
    await startTurn(host, first.engine, "A", { type: "user_message", text: "旧回合 A", messageId: "u-a" });
    await startTurn(host, first.engine, "B", { type: "user_message", text: "外部目标更新通知", messageId: "session-workbench:goal-update:a:r3-f1a", clientMessageId: "session-workbench:goal-update:a:r3-f1a" });
    await finishTurn(host, first.engine, "B", { kind: "completed" });
    beforeLate = structuredClone(host.goal());
    assert.equal(beforeLate.lastTurn?.turnId, "B");
    assert.equal(beforeLate.lastTurn?.outcome, "completed");
    assert.ok(beforeLate.continuationIntent?.messageId);
    assert.ok(beforeLate.continuationIntent?.sentAt !== undefined, "B 续跑意图已受理在位");
    assert.equal(managedSends(host).length, 1);
    assert.ok(host.timelines.get("a")!.some(entry => entry.turnId === "A") && host.timelines.get("a")!.some(entry => entry.turnId === "B"));
  } finally { await first.engine.dispose(); await first.tx.dispose(); }
  host.refetchCalls.length = 0;
  const second = makeEngine(host);
  try {
    await second.engine.onTurnAfter({ agent: hookAgent, turnId: "A", outcome: CANCELED });
    await flush();
    const g = host.goal();
    assert.deepEqual(g.lastTurn, beforeLate.lastTurn, "真实 limit:1 尾页不含 A 时仍拒收旧 A，B completed 原样");
    assert.deepEqual(g.continuationIntent, beforeLate.continuationIntent, "B 的 sentAt 续跑意图原样保留");
    assert.equal(g.awaitingAutoTurn, beforeLate.awaitingAutoTurn);
    assert.equal(g.continuationCount, beforeLate.continuationCount);
    assert.equal(g.obstruction, undefined);
    assert.equal(g.updatedAt, beforeLate.updatedAt, "陈旧判定零 metadata 写入");
    const rt = runtimeState(second.engine);
    assert.equal(rt.finishedTurnIds.has("A"), true, "明确陈旧的旧 A 记 finished 防重复");
    assert.equal(rt.seenTurnSeq.has("A"), false, "陈旧事件不分配/污染内存回合序");
    assert.equal(rt.latestCommittedTurnSeq, 0);
    assert.equal(managedSends(host).length, 1, "无重复发送");
    // R221 R1 MF-05/SG-02：统一 bounded reader 首页一次 limit:200/wholeTurns 即带回 B 与更早 A 边界，
    // 严格 1 次 RPC 数学证明 A 严格早于 B 后零写盘拒收；不再有 limit:1 两页退化或旧 limit:10 补丁。
    assertBoundedPagesCall(host.refetchCalls[0]?.options, { direction: "tail", limit: 200, wholeTurns: true });
    assert.equal(host.refetchCalls.length, 1, "ordinary multi-turn cold-late check is exactly one bounded RPC");
    assert.equal(host.refetchCalls.some(call => call.options.direction === "before"), false, "complete first page needs no before continuation");
    assert.equal(host.refetchCalls.some(call => call.options.limit === 1 || call.options.limit === 10), false, "no legacy limit:1/limit:10 call shapes");
    assert.equal(host.refetchCalls.every(call => call.agentId === "a"), true);
  } finally { await second.engine.dispose(); await second.tx.dispose(); }
});

test("R89-R3 R2-F1b 冷启动后同进程已先打开新 B，旧 A 首次迟到：以 openTurnId=B 为锚点宽页证实 A 更旧，保留 open=B 零写盘", async () => {
  const host = new R89Host(); host.addAgent(); const first = makeEngine(host);
  try {
    await beginGoal(host, first.engine);
    await startTurn(host, first.engine, "A", { type: "user_message", text: "重启前未收到终局的旧回合 A", messageId: "u-a" });
    // A.after 在重启前丢失；宿主 timeline 继续推进了 B。
    host.append("a", [
      { turnId: "B", seqStart: host.nextSeq("a"), item: { type: "user_message", text: "重启前已开始的新回合 B", messageId: "session-workbench:goal-update:a:r3-f1b", clientMessageId: "session-workbench:goal-update:a:r3-f1b" } },
      { turnId: "B", seqStart: host.nextSeq("a") + 1, item: { type: "assistant_message", text: "B 正在运行" } },
    ]);
  } finally { await first.engine.dispose(); await first.tx.dispose(); }
  host.agent().status = "running"; host.agent().nextTurnPending = undefined;
  const second = makeEngine(host);
  try {
    // 重启后的首个合法边界：先收到 B.before，内存只知 B(seq1)，对旧 A 从未见过。
    await second.engine.onTurnBefore({ agent: hookAgent, turnId: "B" });
    await flush();
    const rt = runtimeState(second.engine);
    assert.equal(rt.openTurnId, "B");
    assert.equal(rt.seenTurnSeq.get("B"), 1);
    assert.equal(rt.seenTurnSeq.has("A"), false);
    const beforeLate = structuredClone(host.goal());
    assert.equal(beforeLate.obstruction, undefined);
    host.refetchCalls.length = 0;
    await second.engine.onTurnAfter({ agent: hookAgent, turnId: "A", outcome: CANCELED });
    await flush();
    const g = host.goal();
    assert.deepEqual(g, beforeLate, "旧 A 迟到对其余持久目标事实零改动");
    assert.equal(g.obstruction, undefined, "不写 user_stopped");
    assert.equal(g.lastTurn, undefined, "不覆盖新 B 正在运行的回合事实");
    assert.equal(rt.openTurnId, "B", "旧 A 不清新 B 的 openTurnId");
    assert.equal(rt.finishedTurnIds.has("A"), true, "确认陈旧的 A 才记 finished");
    assert.equal(rt.seenTurnSeq.has("A"), false, "陈旧 A 不进入 seenTurnSeq");
    assert.equal(managedSends(host).length, 0);
    assert.deepEqual(host.withdrawCalls, []);
    assertBoundedPagesCall(host.refetchCalls[0]?.options, { direction: "tail", limit: 200, wholeTurns: true });
    assert.equal(host.refetchCalls.length, 1, `openTurnId=B anchor check is exactly one bounded RPC: ${JSON.stringify(host.refetchCalls)}`);
    assert.equal(host.refetchCalls.some(call => call.options.direction === "before"), false, "first page carries both B anchor and older A boundary");
    assert.equal(host.refetchCalls.some(call => call.options.limit === 1 || call.options.limit === 10), false, "no legacy limit:1/limit:10 call shapes");
  } finally { await second.engine.dispose(); await second.tx.dispose(); }
});

test("R89-R3 R2-F1c 已通过 before 见过的新回合 C（seenSeq=2 > committed）遇到 timeline 尾页延迟仍停 B：不误判冷启动陈旧，正常 completed 落盘并续跑", async () => {
  const host = new R89Host(); host.addAgent(); const { engine, tx } = makeEngine(host);
  try {
    await beginGoal(host, engine);
    await startTurn(host, engine, "B", { type: "user_message", text: "外部目标更新通知", messageId: "session-workbench:goal-update:a:r3-f1c-b", clientMessageId: "session-workbench:goal-update:a:r3-f1c-b" });
    await finishTurn(host, engine, "B", { kind: "completed" });
    assert.equal(host.goal().lastTurn?.turnId, "B");
    assert.ok(host.goal().continuationIntent?.messageId);
    assert.equal(managedSends(host).length, 1);
    // 新回合 C 的 before 已真实到达并分配新序号；随后模拟宿主 timeline tail 写入/传播延迟，只读仍停在 B。
    await startTurn(host, engine, "C", { type: "user_message", text: "外部目标更新通知", messageId: "session-workbench:goal-update:a:r3-f1c-c", clientMessageId: "session-workbench:goal-update:a:r3-f1c-c" });
    const rt = runtimeState(engine);
    assert.equal(rt.openTurnId, "C");
    assert.equal(rt.seenTurnSeq.get("C"), 2);
    assert.equal(rt.latestOpenedTurnSeq, 2);
    assert.equal(rt.latestCommittedTurnSeq, 1);
    const delayedCEntries = structuredClone(host.timelines.get("a")!.filter(entry => entry.turnId === "C"));
    assert.ok(delayedCEntries.length >= 1);
    host.timelines.set("a", host.timelines.get("a")!.filter(entry => entry.turnId !== "C"));
    assert.equal(host.timelines.get("a")!.at(-1)?.turnId, "B", "尾读只能看到旧 B 整轮");
    host.agent().status = "idle"; host.agent().nextTurnPending = undefined;
    host.refetchCalls.length = 0;
    await engine.onTurnAfter({ agent: hookAgent, turnId: "C", outcome: { kind: "completed" } });
    await flush();
    const g = host.goal();
    assert.equal(g.lastTurn?.turnId, "C", "已 before 的新回合 C 即使尾页暂未见 C 也绝不被冷启动守卫误拒");
    assert.equal(g.lastTurn?.outcome, "completed");
    assert.equal(g.obstruction, undefined);
    assert.equal(rt.openTurnId, null);
    assert.equal(rt.finishedTurnIds.has("C"), true);
    assert.equal(rt.latestCommittedTurnSeq, 2, "成功提交后才推进 committed 到 C 的序号");
    assertBoundedPagesCall(host.refetchCalls[0]?.options, { direction: "tail", limit: 200, wholeTurns: true });
    assert.equal(host.refetchCalls.length, 2, `seenSeq-known online new turn uses one bounded turn read + one bounded delivery readiness read: ${JSON.stringify(host.refetchCalls)}`);
    assertBoundedPagesCall(host.refetchCalls[1]?.options, { direction: "tail", limit: 30, wholeTurns: false }, 3_000);
    assert.equal(host.refetchCalls.some(call => call.options.direction === "before"), false, "ordinary online new turn needs no before continuation");
    assert.equal(host.refetchCalls.some(call => call.options.limit === 1 || call.options.limit === 10), false, "no legacy limit:1/limit:10 call shapes");
    // 尾页延迟时 hostReadyForDelivery 仍按既有投递安全闸不抢发；待 timeline 追上 C 后正常 reconcile 只续跑一次。
    assert.equal(managedSends(host).length, 1, "尾页尚未追上时不基于陈旧宿主事实抢发");
    host.append("a", delayedCEntries);
    await engine.onChoicesChanged("a"); await flush();
    const done = host.goal();
    assert.equal(managedSends(host).length, 2, "tail 追上 C 后 B 与 C 各自正常续跑恰一次");
    assert.equal(done.continuationCount, 2);
    assert.equal(done.lastContinuedTurnId, "C");
    assert.equal(done.obstruction, undefined);
  } finally { await engine.dispose(); await tx.dispose(); }
});
