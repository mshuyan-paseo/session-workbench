import { test } from "node:test";
import assert from "node:assert/strict";
import { GoalEngine, parseGoalDoc, type GoalPaseoApi, type GoalAgentSnapshot } from "../../server/goal/engine.ts";
import { MetadataTransactionManager } from "../../server/metadata-tx.ts";
import { GOAL_METADATA_KEY, type GoalDoc } from "../../shared/goal/contracts.ts";
import { withPages } from "./helpers/timeline-pages.ts";

/**
 * 派单 137-B SW-R46-01（audit-136-z2 必修，先红后绿·最坏时序对抗铁律）：
 * 暂停/停机态保护性复核竞态。reconcileNow 以入口 refresh 快照做暂停铁壁守卫，其后
 * `await hasActiveWork`(agents.list) 与 `await getOpenRequirements` 构成数十~数百 ms 异步窗；
 * 旧代码 writeLoop/续跑增量 tx 新鲜读只复查 `!fresh || !fresh.active`，sendGoal 前无新鲜读守卫，
 * 用户暂停/Stop/达上限恰落异步窗内时被覆写停机态、照发续跑、递增 continuationCount。
 * 本套件显式构造真实最坏时序（在途异步窗内注入真实 control(pause) 或停机态落盘），旧代码稳定红。
 * 同时锁定显式合法恢复（resume / open.before 切号恢复）不被破坏。
 */

const BASE = Date.parse("2026-01-01T00:00:00Z");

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

interface FakeAgent extends GoalAgentSnapshot { id: string; metadata: Record<string, unknown>; }

function createFakePaseo() {
  const agents = new Map<string, FakeAgent>();
  const timelines = new Map<string, Array<{ turnId: string | null; item: { type: string; text?: string } }>>();
  const sends: Array<{ agentId: string; text: string; messageId: string }> = [];
  const receipts = new Map<string, string>();
  // 可控异步窗：hasActiveWork 的 agents.list(labels) 挂起直到 release。
  let listGate: { entered: () => void; promise: Promise<{ entries: never[]; pageInfo: { hasMore: false } }> } | null = null;
  const api: GoalPaseoApi = {
    agents: {
      ref(agentId: string) {
        return {
          async refresh() { const r = agents.get(agentId); if (!r) return null; return { agent: { ...r, metadata: { ...r.metadata } } }; },
          async send(text: string, options?: { messageId?: string }) {
            const id = options?.messageId;
            if (id !== undefined) { if (receipts.has(id) && receipts.get(id) !== text) throw new Error("agent_request_key_conflict"); receipts.set(id, text); }
            sends.push({ agentId, text, messageId: id ?? "" });
          },
          async setMetadata(patch: Record<string, unknown>) { const r = agents.get(agentId); if (!r) throw new Error("no agent"); for (const [k, v] of Object.entries(patch)) { if (v === null) delete r.metadata[k]; else r.metadata[k] = v; } },
          timeline: withPages({ async refetch() { return { entries: timelines.get(agentId) ?? [] }; } }),
        };
      },
      async list(options: any) {
        if (options?.filter?.labels) {
          if (listGate) { listGate.entered(); return listGate.promise; }
          return { entries: [], pageInfo: { hasMore: false } };
        }
        const entries = [...agents.values()].map(a => ({ agent: { ...a, metadata: { ...a.metadata } } }));
        return { entries, pageInfo: { hasMore: false } };
      },
    },
  };
  return {
    api, agents, timelines, sends,
    seed(agentId: string, patch: Partial<FakeAgent> = {}) { agents.set(agentId, { id: agentId, provider: "claude", model: "m1", status: "idle", metadata: {}, ...patch }); },
    goal(agentId: string): GoalDoc | null { return parseGoalDoc(agents.get(agentId)?.metadata, agentId); },
    setTimeline(agentId: string, entries: Array<{ turnId: string | null; item: { type: string; text?: string } }>) { timelines.set(agentId, entries); },
    armListGate() {
      let enteredResolve!: () => void; let releaseResolve!: (v: { entries: never[]; pageInfo: { hasMore: false } }) => void;
      const entered = new Promise<void>(r => { enteredResolve = r; });
      const promise = new Promise<{ entries: never[]; pageInfo: { hasMore: false } }>(r => { releaseResolve = r; });
      listGate = { entered: enteredResolve, promise };
      return { entered, release: () => { listGate = null; releaseResolve({ entries: [], pageInfo: { hasMore: false } }); } };
    },
  };
}

function setup(opts: { getOpenRequirements?: (agentId: string) => Promise<any> } = {}) {
  const fake = createFakePaseo();
  const clock = createClock();
  const tx = new MetadataTransactionManager(fake.api.agents);
  let nonceSeq = 0;
  const engine = new GoalEngine({
    tx, paseo: fake.api, clock,
    nonce: () => `n${++nonceSeq}`,
    log: () => {},
    continuationDelayMs: 1500, resumeWindowMs: 30_000,
    retryBackoffMs: [30_000, 120_000, 300_000], maxRetries: 3, reconcileDebounceMs: 200,
    getOpenRequirements: opts.getOpenRequirements,
  });
  const turnAfter = (agentId: string, turnId: string, outcome: { kind: string }) => {
    fake.setTimeline(agentId, [
      { turnId, item: { type: "user_message", text: "继续" } },
      { turnId, item: { type: "assistant_message", text: "普通回复" } },
    ]);
    return engine.onTurnAfter({ agent: { id: agentId, provider: "claude" }, turnId, outcome });
  };
  // 模拟宿主 Stop/达上限在异步窗内落盘（新版引擎只写新事实 obstruction，不再写旧 loop）。
  const injectStop = (agentId: string, reason: "user_stopped" | "max_continuations", extra: Partial<GoalDoc> = {}) =>
    tx.run(agentId, async t => {
      const fresh = parseGoalDoc((await t.refresh())?.agent?.metadata, agentId)!;
      await t.write({ [GOAL_METADATA_KEY]: { ...fresh, ...extra, obstruction: { reason, since: clock.now() } } });
    });
  return { ...fake, engine, clock, tx, turnAfter, injectStop };
}

const flush = async (rounds = 24) => { for (let i = 0; i < rounds; i++) await new Promise(r => setImmediate(r)); };

test("R46-01: hasActiveWork 异步窗内真实 pause 不被覆写、零续跑、计数不变", async () => {
  const f = setup();
  f.seed("a");
  await f.engine.control({ agentId: "a", action: "set", text: "竞态目标" });
  const gate = f.armListGate();
  const pending = f.turnAfter("a", "t1", { kind: "completed" }); // 不 await，进入异步窗
  await gate.entered;
  await f.engine.control({ agentId: "a", action: "pause" }); // 真实暂停落在异步窗内
  gate.release();
  await pending; await flush();
  assert.equal(f.goal("a")!.paused, true, "暂停意图绝不被在途 reconcile 覆写");
  assert.equal(f.sends.length, 0, "暂停期间绝不照发续跑");
  assert.equal(f.goal("a")!.continuationCount, 0, "绝不递增续跑计数");
  await f.engine.dispose(); await f.tx.dispose();
});

test("R46-01: getOpenRequirements 异步窗内真实 pause 不被覆写、零续跑", async () => {
  let enteredResolve!: () => void; let releaseResolve!: (v: any) => void;
  const entered = new Promise<void>(r => { enteredResolve = r; });
  const gatePromise = new Promise<any>(r => { releaseResolve = r; });
  const f = setup({ getOpenRequirements: () => { enteredResolve(); return gatePromise; } });
  f.seed("a");
  await f.engine.control({ agentId: "a", action: "set", text: "竞态目标" });
  const pending = f.turnAfter("a", "t1", { kind: "completed" });
  await entered;
  await f.engine.control({ agentId: "a", action: "pause" });
  releaseResolve([]);
  await pending; await flush();
  assert.equal(f.goal("a")!.paused, true);
  assert.equal(f.sends.length, 0);
  assert.equal(f.goal("a")!.continuationCount, 0);
  await f.engine.dispose(); await f.tx.dispose();
});

test("R46-01: 异步窗内 user_stopped 落盘不被覆写、零续跑", async () => {
  const f = setup();
  f.seed("a");
  await f.engine.control({ agentId: "a", action: "set", text: "竞态目标" });
  const gate = f.armListGate();
  const pending = f.engine.startupScan(); // 非恢复触发在途，Stop 落异步窗
  await gate.entered;
  await f.injectStop("a", "user_stopped");
  gate.release();
  await pending; await flush();
  assert.equal(f.goal("a")!.obstruction?.reason, "user_stopped");
  assert.equal(f.sends.length, 0);
  assert.equal(f.goal("a")!.continuationCount, 0);
  await f.engine.dispose(); await f.tx.dispose();
});

test("R57-07: 异步窗内旧 max_continuations 落盘在 R57 读取时视为不存在、零续跑", async () => {
  const f = setup();
  f.seed("a");
  await f.engine.control({ agentId: "a", action: "set", text: "竞态目标" });
  const gate = f.armListGate();
  const pending = f.engine.startupScan(); // 非恢复触发在途，达上限落异步窗
  await gate.entered;
  await f.injectStop("a", "max_continuations", { continuationCount: 30 });
  gate.release();
  await pending; await flush();
  assert.equal(f.goal("a")!.obstruction, undefined);
  assert.equal(f.sends.length, 0);
  assert.equal(f.goal("a")!.continuationCount, 30);
  await f.engine.dispose(); await f.tx.dispose();
});

test("R46-01: pause 落窗后显式 resume 仍解除并立即续跑（合法恢复不破坏)", async () => {
  const f = setup();
  f.seed("a");
  await f.engine.control({ agentId: "a", action: "set", text: "竞态目标" });
  const gate = f.armListGate();
  const pending = f.turnAfter("a", "t1", { kind: "completed" });
  await gate.entered;
  await f.engine.control({ agentId: "a", action: "pause" });
  gate.release();
  await pending; await flush();
  assert.equal(f.goal("a")!.paused, true);
  const resumed = await f.engine.control({ agentId: "a", action: "resume" });
  await flush();
  assert.notEqual(resumed.goal!.paused, true, "resume 清除暂停意图");
  assert.equal(f.sends.length, 1, "resume 立即续跑");
  await f.engine.dispose(); await f.tx.dispose();
});

// ---- 派单 137-B 返工 R1：双事务 TOCTOU 与停机后定时器泄漏（先红后绿） ----

test("R1-A: pause 插入原双事务间隙（守卫后/写resuming前）绝不照发 sendGoal", async () => {
  const f = setup();
  f.seed("a");
  await f.engine.control({ agentId: "a", action: "set", text: "竞态目标" });
  // 拦截 tx.run：在第 2 次事务（旧=写resuming，新=发送前终检）开始前注入真实 pause。
  const tx = f.tx as any;
  const origRun = tx.run.bind(tx);
  let n = 0; let inPause = false;
  tx.run = async (id: string, fn: any) => {
    if (!inPause) { n++; if (n === 2) { inPause = true; await f.engine.control({ agentId: "a", action: "pause" }); inPause = false; } }
    return origRun(id, fn);
  };
  await f.turnAfter("a", "t1", { kind: "completed" });
  await flush();
  assert.equal(f.goal("a")!.paused, true);
  assert.equal(f.sends.length, 0, "pause 落在事务间隙时绝不照发续跑");
  assert.equal(f.goal("a")!.continuationCount, 0);
  await f.engine.dispose(); await f.tx.dispose();
});

test("R1-B: sendGoal 期间 pause 成功返回后零 confirm 定时器且不泄漏确认状态", async () => {
  const f = setup();
  f.seed("a");
  await f.engine.control({ agentId: "a", action: "set", text: "竞态目标" });
  const eng = f.engine as any;
  const origSend = eng.sendGoal.bind(eng);
  eng.sendGoal = async (...args: any[]) => { await f.engine.control({ agentId: "a", action: "pause" }); return origSend(...args); };
  await f.turnAfter("a", "t1", { kind: "completed" });
  await flush();
  assert.equal(f.goal("a")!.paused, true);
  assert.equal(f.goal("a")!.continuationIntent, undefined, "停机后绝不泄漏确认意图");
  assert.equal(f.clock.pending(), 0, "停机后绝不挂 confirm 定时器");
  f.clock.advance(60_000);
  await flush();
  assert.equal(f.sends.length, 0, "停机后推进时间也不得触发任何确认或重发");
  await f.engine.dispose(); await f.tx.dispose();
});

test("R1-C: sendGoal 期间 pause 且发送失败时 stallAndRetry 不覆写 user_paused 且零 retry 定时器", async () => {
  const f = setup();
  f.seed("a");
  await f.engine.control({ agentId: "a", action: "set", text: "竞态目标" });
  const eng = f.engine as any;
  eng.sendGoal = async () => { await f.engine.control({ agentId: "a", action: "pause" }); throw new Error("宿主暂时不可用"); };
  await f.turnAfter("a", "t1", { kind: "completed" });
  await flush();
  assert.equal(f.goal("a")!.paused, true, "发送失败绝不覆写暂停态");
  assert.equal(f.goal("a")!.continuationCount, 0, "发送失败不消耗次数");
  assert.equal(f.clock.pending(), 0, "失败后绝不挂重试定时器");
  await f.engine.dispose(); await f.tx.dispose();
});

test("R46-01（143-B 改契约）: open.before 重开不再自动接力覆盖 user_stopped/失败等停止原因，只如实保持已停", async () => {
  const f = setup();
  f.seed("a", { provider: "antigravity" });
  await f.engine.control({ agentId: "a", action: "set", text: "竞态目标" });
  await f.injectStop("a", "user_stopped");
  f.engine.onOpenBefore({
    agentId: "a", provider: "antigravity", cwd: "/w", workspaceId: "ws", reason: "resume", purpose: "interactive", title: null,
    background: false, labels: {}, metadata: { ...(f.agents.get("a")?.metadata ?? {}) },
    capabilities: { tools: true, disabledTools: [], appendSystemPrompt: true, mcpServers: false },
    appendSystemPrompt: [], tools: [], env: {}, mcpServers: {},
  } as any);
  f.clock.advance(1500);
  f.clock.advance(60_000);
  await flush();
  assert.equal(f.sends.length, 0, "停止原因只能由用户继续/明确要求/真实用户回合正常结束解除，open.before 不得自动接力");
  assert.equal(f.goal("a")!.obstruction?.reason, "user_stopped", "已停阻碍保留，open.before 不改写也不据此自动接力");
  await f.engine.dispose(); await f.tx.dispose();
});
