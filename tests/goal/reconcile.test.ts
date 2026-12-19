import { test } from "node:test";
import assert from "node:assert/strict";
import { GoalEngine, parseGoalDoc, type GoalPaseoApi, type GoalAgentSnapshot } from "../../server/goal/engine.ts";
import { MetadataTransactionManager } from "../../server/metadata-tx.ts";
import { GOAL_METADATA_KEY, goalVisible, newGoalDoc, type GoalDoc } from "../../shared/goal/contracts.ts";
import { deriveGoalRuntime } from "../../shared/goal/runtime.ts";

/**
 * 派单 58 §4 测试项 2-10：统一 reconcile 检查步骤。
 * 假宿主还原 Paseo 0.22.0 契约：refresh 全量快照（status/waitingOn/localWaitingOn/
 * nextTurnPending/backgroundWork）、send messageId 判重、labels 子会话列表、
 * agents.list 分页 + subscribe 观察（agent_update upsert/remove）。时钟可注入。
 */

const BASE = Date.parse("2026-01-01T00:00:00Z");

function createClock() {
  let current = BASE;
  let nextId = 1;
  const timers = new Map<number, { callback: () => void; at: number }>();
  return {
    now: () => current,
    setTimer: (callback: () => void, ms: number) => {
      const id = nextId++;
      timers.set(id, { callback, at: current + Math.max(0, ms) });
      return id;
    },
    clearTimer: (id: number) => timers.delete(id),
    advance: (ms: number) => {
      const target = current + ms;
      for (;;) {
        let earliest: { id: number; callback: () => void; at: number } | null = null;
        for (const [id, timer] of timers) {
          if (timer.at <= target && (earliest === null || timer.at < earliest.at)) earliest = { id, ...timer };
        }
        if (!earliest) break;
        current = earliest.at;
        timers.delete(earliest.id);
        earliest.callback();
      }
      current = target;
    },
    pending: () => timers.size,
  };
}

interface FakeAgent extends GoalAgentSnapshot {
  id: string;
  metadata: Record<string, unknown>;
}

function createFakePaseo() {
  const agents = new Map<string, FakeAgent>();
  const timelines = new Map<string, Array<{ turnId: string | null; item: { type: string; text?: string } }>>();
  const children: Array<{ agent: { status: string } }> = [];
  const sends: Array<{ agentId: string; text: string; messageId: string; activeTurnBehavior: string }> = [];
  const receipts = new Map<string, string>();
  const refreshFailures = new Map<string, Error>();
  const sendFailures = new Map<string, Error>();
  const observers: Array<{ snapshot: (s: any) => void; update: (m: any) => void }> = [];
  const api: GoalPaseoApi = {
    agents: {
      ref(agentId: string) {
        return {
          async refresh() {
            const failure = refreshFailures.get(agentId);
            if (failure) throw failure;
            const record = agents.get(agentId);
            if (!record) return null;
            return { agent: { ...record, metadata: { ...record.metadata } } };
          },
          async send(text: string, options?: { messageId?: string; activeTurnBehavior?: string }) {
            const failure = sendFailures.get(agentId);
            if (failure) throw failure;
            const id = options?.messageId;
            if (id !== undefined) {
              if (receipts.has(id) && receipts.get(id) !== text) throw new Error("agent_request_key_conflict");
              receipts.set(id, text);
            }
            sends.push({ agentId, text, messageId: id ?? "", activeTurnBehavior: options?.activeTurnBehavior ?? "" });
          },
          async setMetadata(patch: Record<string, unknown>) {
            const record = agents.get(agentId);
            if (!record) throw new Error(`代理 ${agentId} 不存在`);
            for (const [key, value] of Object.entries(patch)) {
              if (value === null) delete record.metadata[key];
              else record.metadata[key] = value;
            }
          },
          timeline: { async refetch() { return { entries: timelines.get(agentId) ?? [] }; } },
        };
      },
      async list(options: any) {
        // labels 过滤 → 子会话列表（hasActiveWork 用）；无 labels → 全量会话（启动扫描/观察）。
        if (options?.filter?.labels) return { entries: children, pageInfo: { hasMore: false } };
        const entries = [...agents.values()].map(agent => ({ agent: { ...agent, metadata: { ...agent.metadata } } }));
        const subscription = {
          ready: Promise.resolve({ entries, pageInfo: { hasMore: false }, subscriptionId: "sub" }),
          subscribe(observer: any) { observers.push(observer); return () => { const i = observers.indexOf(observer); if (i >= 0) observers.splice(i, 1); }; },
          release: async () => {},
        };
        return { entries, pageInfo: { hasMore: false }, subscription };
      },
    },
  };
  return {
    api, agents, timelines, children, sends, receipts, refreshFailures, sendFailures, observers,
    seed(agentId: string, patch: Partial<FakeAgent> = {}) {
      agents.set(agentId, { id: agentId, provider: "claude", model: "m1", status: "idle", metadata: {}, ...patch });
    },
    goal(agentId: string): GoalDoc | null { return parseGoalDoc(agents.get(agentId)?.metadata, agentId); },
    setTimeline(agentId: string, entries: Array<{ turnId: string | null; item: { type: string; text?: string } }>) { timelines.set(agentId, entries); },
    emitUpdate(agentId: string) {
      const record = agents.get(agentId);
      const payload = record ? { kind: "upsert", agent: { ...record, metadata: { ...record.metadata } } } : { kind: "remove", agentId };
      for (const o of [...observers]) o.update({ type: "agent_update", payload });
    },
  };
}

function setup() {
  const fake = createFakePaseo();
  const clock = createClock();
  const logs: string[] = [];
  const tx = new MetadataTransactionManager(fake.api.agents);
  let nonceSeq = 0;
  const engine = new GoalEngine({
    tx, paseo: fake.api, clock,
    nonce: () => `n${++nonceSeq}`,
    log: message => logs.push(message),
    continuationDelayMs: 1500,
    resumeWindowMs: 30_000,
    retryBackoffMs: [30_000, 120_000, 300_000],
    maxRetries: 3,
    reconcileDebounceMs: 200,
  });
  const openRequest = (agentId: string, provider: string, overrides: Record<string, unknown> = {}) => ({
    agentId, provider, cwd: "/w", workspaceId: "ws", reason: "resume", purpose: "interactive", title: null,
    background: false, labels: {}, metadata: { ...(fake.agents.get(agentId)?.metadata ?? {}) },
    capabilities: { tools: true, disabledTools: [], appendSystemPrompt: true, mcpServers: false },
    appendSystemPrompt: [] as string[], tools: [] as any[], env: {}, mcpServers: {},
    ...overrides,
  }) as any;
  const turnAfter = (agentId: string, provider: string, turnId: string, outcome: { kind: string; error?: { message: string; code?: string }; reason?: string }, assistantText = "普通回复") => {
    fake.setTimeline(agentId, [
      { turnId, item: { type: "user_message", text: "继续" } },
      { turnId, item: { type: "assistant_message", text: assistantText } },
    ]);
    return engine.onTurnAfter({ agent: { id: agentId, provider }, turnId, outcome });
  };
  const turnBefore = (agentId: string, provider: string, turnId: string) =>
    engine.onTurnBefore({ agent: { id: agentId, provider }, turnId });
  return { ...fake, engine, clock, logs, tx, openRequest, turnAfter, turnBefore };
}

const flush = async (rounds = 16) => { for (let i = 0; i < rounds; i++) await new Promise(resolve => setImmediate(resolve)); };
const runtimeOf = (f: ReturnType<typeof setup>, agentId: string) => {
  const snap = f.agents.get(agentId)!;
  return deriveGoalRuntime(f.goal(agentId), snap, f.clock.now());
};

// ---- 测试项 2：接力错过重试 ----
test("reconcile 接力错过：open.before 首检会话仍初始化，之后变空闲最终续上", async () => {
  const f = setup();
  f.seed("a", { provider: "antigravity", status: "initializing" });
  await f.engine.control({ agentId: "a", action: "set", text: "接力目标" });
  await f.engine.startObservation();
  f.engine.onOpenBefore(f.openRequest("a", "claude"));
  f.clock.advance(1500);
  await flush();
  assert.equal(f.sends.length, 0, "初始化时不发送");
  // 之后变为空闲：状态事件触发 reconcile 续上。
  f.agents.get("a")!.status = "idle";
  f.emitUpdate("a");
  f.clock.advance(200);
  await flush();
  assert.equal(f.sends.length, 1, "变空闲后续上");
  assert.ok(f.sends[0]!.text.includes("接力目标"));
});

// ---- 测试项 3：插件启动扫描 ----
test("reconcile 启动扫描：重启后空闲的目标会话被续上", async () => {
  const f = setup();
  f.seed("a", { status: "idle" });
  await f.engine.control({ agentId: "a", action: "set", text: "重启后目标" });
  // 模拟重启：新引擎实例（内存态全丢），同一持久化 metadata。
  const tx2 = new MetadataTransactionManager(f.api.agents);
  const engine2 = new GoalEngine({ tx: tx2, paseo: f.api, clock: f.clock, nonce: () => `r${Math.random()}`, log: () => {} });
  await engine2.startupScan();
  await flush();
  assert.equal(f.sends.length, 1, "启动扫描续上空闲目标会话");
  assert.ok(f.sends[0]!.text.includes("重启后目标"));
  assert.equal(f.goal("a")!.loop?.state, "resuming");
  await engine2.dispose();
  await tx2.dispose();
});

// ---- 测试项 4：回合失败有界重试 ----
test("reconcile 回合失败：3 次有界重试后停在 turn_failed 不再继续", async () => {
  const f = setup();
  f.seed("a");
  await f.engine.control({ agentId: "a", action: "set", text: "失败目标" });
  await f.turnAfter("a", "claude", "t1", { kind: "failed", error: { message: "boom" } });
  await flush();
  assert.equal(f.goal("a")!.loop?.reason, "turn_failed");
  assert.equal(f.sends.length, 0, "失败当下不立即续跑");
  // 三次退避重试（30s/2min/5min），每次重试回合仍失败。
  for (const [i, delay] of [30_000, 120_000, 300_000].entries()) {
    f.clock.advance(delay);
    await flush();
    assert.equal(f.sends.length, i + 1, `第 ${i + 1} 次重试发送`);
    await f.turnAfter("a", "claude", `r${i + 1}`, { kind: "failed", error: { message: "boom" } });
    await flush();
  }
  assert.equal(f.goal("a")!.loop?.reason, "turn_failed");
  assert.equal(f.goal("a")!.loop?.attempts, 3);
  f.clock.advance(600_000);
  await flush();
  assert.equal(f.sends.length, 3, "重试用尽后不再发送");
});

// ---- 测试项 5：手动 Stop 不自动恢复 + resume ----
test("reconcile 手动 Stop：user_stopped 不自动恢复；resume 后恢复", async () => {
  const f = setup();
  f.seed("a");
  await f.engine.control({ agentId: "a", action: "set", text: "停止目标" });
  await f.turnAfter("a", "claude", "t1", { kind: "canceled", reason: "interrupted" });
  await flush();
  assert.equal(f.goal("a")!.loop?.reason, "user_stopped");
  assert.equal(f.sends.length, 0);
  // 状态事件/兜底触发都不自动恢复。
  f.emitUpdate("a");
  f.clock.advance(200);
  f.clock.advance(600_000);
  await flush();
  assert.equal(f.sends.length, 0, "用户停止后绝不自动恢复");
  assert.deepEqual(runtimeOf(f, "a"), { state: "stalled", reason: "user_stopped", recheckAt: null });
  // 手动 resume 恢复。
  const resumed = await f.engine.control({ agentId: "a", action: "resume" });
  await flush();
  assert.equal(resumed.goal!.loop?.reason, null);
  assert.equal(f.sends.length, 1, "resume 立即续跑");
});

// ---- 测试项 6：续跑上限 + resume 清零 ----
test("reconcile 续跑上限：停在 max_continuations；resume 清零后恢复", async () => {
  const f = setup();
  f.seed("a");
  await f.engine.control({ agentId: "a", action: "set", text: "上限目标" });
  (f.agents.get("a")!.metadata[GOAL_METADATA_KEY] as GoalDoc).continuationCount = 30;
  await f.turnAfter("a", "claude", "t1", { kind: "completed" });
  await flush();
  assert.equal(f.sends.length, 0);
  assert.equal(f.goal("a")!.loop?.reason, "max_continuations");
  const resumed = await f.engine.control({ agentId: "a", action: "resume" });
  await flush();
  assert.equal(resumed.goal!.continuationCount, 1, "resume 清零后立即续跑一次（0→1）");
  assert.equal(f.sends.length, 1, "清零后恢复续跑");
});

// ---- 测试项 7：单轨（派单 67 废弃原生宽限让出） ----
test("reconcile 单轨：antigravity 回合结束由引擎统一接管，无原生宽限等待", async () => {
  const f = setup();
  f.seed("a", { provider: "antigravity", model: "gemini-3" });
  f.setTimeline("a", [{ turnId: "t1", item: { type: "user_message", text: "/goal 原生目标" } }]);
  await f.engine.onTurnBefore({ agent: { id: "a", provider: "antigravity" }, turnId: "t1" });
  assert.equal(f.goal("a")!.nativeGoalProvider, null, "单轨不再写原生段标记");
  await f.turnAfter("a", "antigravity", "t1", { kind: "completed" });
  await flush();
  assert.equal(f.sends.length, 1, "无宽限等待，引擎立即续跑");
  assert.ok(f.sends[0]!.text.includes("原生目标"));
});

test("reconcile 旧文档兼容：nativeGoalProvider/native_loop_lost 历史文档无损解析并被接管", async () => {
  const f = setup();
  const legacy: GoalDoc = {
    ...newGoalDoc("a", "历史目标", BASE),
    nativeGoalProvider: "antigravity",
    loop: { state: "stalled", reason: "native_loop_lost", since: BASE, attempts: 1, lastTurnId: null },
  };
  f.seed("a", { provider: "antigravity", metadata: { [GOAL_METADATA_KEY]: legacy } });
  const parsed = parseGoalDoc(f.agents.get("a")!.metadata, "a")!;
  assert.equal(parsed.nativeGoalProvider, "antigravity", "旧字段无损解析");
  assert.equal(parsed.loop!.reason, "native_loop_lost");
  await f.turnAfter("a", "antigravity", "t2", { kind: "completed" });
  await flush();
  assert.equal(f.sends.length, 1, "引擎直接接管历史文档");
  assert.ok(f.sends[0]!.text.includes("历史目标"));
  assert.equal(f.goal("a")!.nativeGoalProvider, null, "新写入统一 null");
});

// ---- 测试项 8：send_failed 与 relay_missed ----
test("reconcile sendGoal 失败：转 send_failed 并有界重试", async () => {
  const f = setup();
  f.seed("a");
  await f.engine.control({ agentId: "a", action: "set", text: "发送失败目标" });
  f.sendFailures.set("a", new Error("宿主暂时不可用"));
  await f.turnAfter("a", "claude", "t1", { kind: "completed" });
  await flush();
  assert.equal(f.goal("a")!.loop?.reason, "send_failed");
  assert.equal(f.sends.length, 0);
  f.sendFailures.delete("a");
  f.clock.advance(30_000);
  await flush();
  assert.equal(f.sends.length, 1, "重试发送成功");
});

test("reconcile 确认窗口内无回合开始：转 relay_missed 并有界重试", async () => {
  const f = setup();
  f.seed("a");
  await f.engine.control({ agentId: "a", action: "set", text: "接力目标" });
  await f.turnAfter("a", "claude", "t1", { kind: "completed" });
  await flush();
  assert.equal(f.sends.length, 1);
  assert.equal(f.goal("a")!.loop?.state, "resuming");
  // 窗口内没有回合开始（始终 idle）。
  f.clock.advance(30_000);
  await flush();
  assert.equal(f.goal("a")!.loop?.reason, "relay_missed");
  assert.deepEqual(runtimeOf(f, "a"), { state: "stalled", reason: "relay_missed", recheckAt: null });
});

// ---- 测试项 9：error / closed ----
test("reconcile 会话 error：stalled agent_error 有界重试", async () => {
  const f = setup();
  f.seed("a", { status: "error" });
  await f.engine.control({ agentId: "a", action: "set", text: "错误目标" });
  await f.engine.startupScan();
  await flush();
  assert.equal(f.goal("a")!.loop?.reason, "agent_error");
  assert.deepEqual(runtimeOf(f, "a"), { state: "stalled", reason: "agent_error", recheckAt: null });
});

test("reconcile 会话 closed：stalled agent_closed，发送续跑消息重开", async () => {
  const f = setup();
  f.seed("a", { status: "closed" });
  await f.engine.control({ agentId: "a", action: "set", text: "关闭目标" });
  await f.engine.startupScan();
  await flush();
  assert.equal(f.goal("a")!.loop?.reason, "agent_closed");
  assert.equal(f.sends.length, 0, "有界重试退避未到不发送");
  f.clock.advance(30_000);
  await flush();
  assert.equal(f.sends.length, 1, "closed 重试发送续跑消息重开（0.22.0 实测语义）");
});

// ---- 测试项 10：并发单续跑 ----
test("reconcile 并发：多触发源同时到达只续跑一次", async () => {
  const f = setup();
  f.seed("a");
  await f.engine.control({ agentId: "a", action: "set", text: "并发目标" });
  await f.engine.startObservation();
  // 同时到达：turn.after + 多个 agent_update + startupScan。
  await Promise.all([
    f.turnAfter("a", "claude", "t1", { kind: "completed" }),
    (async () => { f.emitUpdate("a"); })(),
    (async () => { f.emitUpdate("a"); })(),
    f.engine.startupScan(),
  ]);
  f.clock.advance(200);
  await flush();
  assert.equal(f.sends.length, 1, "并发触发只续跑一次");
});

test("reconcile 回合开始后重试计数清零", async () => {
  const f = setup();
  f.seed("a");
  await f.engine.control({ agentId: "a", action: "set", text: "清零目标" });
  await f.turnAfter("a", "claude", "t1", { kind: "failed", error: { message: "x" } });
  await flush();
  f.clock.advance(30_000);
  await flush();
  assert.equal(f.goal("a")!.loop?.attempts, 1);
  // 回合真正开始 → 清零。
  f.agents.get("a")!.status = "running";
  await f.turnBefore("a", "claude", "t2");
  await flush();
  assert.equal(f.goal("a")!.loop?.attempts, 0);
  assert.equal(f.goal("a")!.loop?.state, "running");
});
