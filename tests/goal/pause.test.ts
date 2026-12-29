import { test } from "node:test";
import assert from "node:assert/strict";
import { GoalEngine, parseGoalDoc, type GoalPaseoApi, type GoalAgentSnapshot } from "../../server/goal/engine.ts";
import { MetadataTransactionManager } from "../../server/metadata-tx.ts";
import type { GoalDoc } from "../../shared/goal/contracts.ts";
import { withPages } from "./helpers/timeline-pages.ts";

/**
 * 派单 74：暂停/继续/标记完成闭环回归（先红后绿）。
 * 假宿主严格还原 Paseo 0.22.0 契约（与 reconcile.test.ts 同型）：refresh 权威新鲜读、
 * send messageId 判重与失败注入、tail wholeTurns 时间线页、agents.list 分页 + subscribe
 * 观察（agent_update upsert/remove）、可注入时钟。
 *
 * 铁壁守卫：暂停（loop.state stalled + reason user_paused）期间，turn.before /
 * turn.after(completed) / agent-update / open.before（切 Provider 或重开）/ startupScan
 * 一律零覆写、零续跑；只有显式 resume（面板 RPC 或 /goal resume CLI 兜底）解除暂停。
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
          timeline: withPages({ async refetch() { return { entries: timelines.get(agentId) ?? [] }; } }),
        };
      },
      async list(options: any) {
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
  const turnAfter = (agentId: string, provider: string, turnId: string, outcome: { kind: string }, assistantText = "普通回复") => {
    fake.setTimeline(agentId, [
      { turnId, item: { type: "user_message", text: "继续" } },
      { turnId, item: { type: "assistant_message", text: assistantText } },
    ]);
    return engine.onTurnAfter({ agent: { id: agentId, provider }, turnId, outcome });
  };
  return { ...fake, engine, clock, logs, tx, openRequest, turnAfter };
}

const flush = async (rounds = 16) => { for (let i = 0; i < rounds; i++) await new Promise(resolve => setImmediate(resolve)); };

// ---- pause 写入与拒绝 ----

test("pause 写 user_paused 并取消全部待发续跑定时器；无生效目标拒绝", async () => {
  const f = setup();
  f.seed("a", { provider: "antigravity" });
  await f.engine.control({ agentId: "a", action: "set", text: "暂停目标" });
  // 上一回合正常结束 → 发出一次续跑并挂上确认窗口定时器；暂停必须取消待发/等待中的定时器与意图。
  await f.engine.onTurnAfter({ agent: { id: "a", provider: "antigravity" }, turnId: "t0", outcome: { kind: "completed" } });
  await flush();
  const sentBeforePause = f.sends.length;
  assert.equal(sentBeforePause, 1, "正常完成后照常续跑一次");
  assert.ok(f.clock.pending() >= 1, "确认窗口定时器在位");
  const paused = await f.engine.control({ agentId: "a", action: "pause" });
  assert.equal(paused.goal!.active, true, "暂停不关闭目标");
  assert.equal(paused.goal!.status, "active");
  assert.equal(paused.goal!.paused, true, "暂停写为意图事实 paused=true（不再写 loop 结论）");
  assert.equal("loop" in paused.goal!, false);
  assert.equal(paused.goal!.continuationIntent, undefined);
  assert.equal(f.clock.pending(), 0, "暂停立即取消全部定时器");
  f.clock.advance(600_000);
  await flush();
  assert.equal(f.sends.length, sentBeforePause, "暂停后绝不续跑/接力");
  assert.equal(f.goal("a")!.paused, true);
  // 无生效目标拒绝：无文档、已删除都不能暂停。
  await assert.rejects(f.engine.control({ agentId: "b", action: "pause" }), /没有生效目标/);
  await f.engine.control({ agentId: "a", action: "delete" });
  await assert.rejects(f.engine.control({ agentId: "a", action: "pause" }), /没有生效目标/);
});

test("pause 运行中发暂停通知（goal-pause 唯一 messageId）；空闲不发", async () => {
  const f = setup();
  f.seed("a", { status: "running" });
  await f.engine.control({ agentId: "a", action: "set", text: "运行中目标" });
  const paused = await f.engine.control({ agentId: "a", action: "pause" });
  assert.equal(f.sends.length, 1, "运行中同步发暂停通知");
  assert.match(f.sends[0]!.messageId, /^session-workbench:goal-pause:a:1:n\d+$/);
  assert.equal(f.sends[0]!.activeTurnBehavior, "steer");
  assert.ok(f.sends[0]!.text.includes("暂停"), "通知必须告知已暂停");
  assert.ok(!/\/goal\b/i.test(f.sends[0]!.text), "零裸 /goal");
  assert.equal(paused.goal!.paused, true);
  // 空闲不发通知。
  const f2 = setup();
  f2.seed("a", { status: "idle" });
  await f2.engine.control({ agentId: "a", action: "set", text: "空闲目标" });
  await f2.engine.control({ agentId: "a", action: "pause" });
  assert.equal(f2.sends.length, 0, "空闲暂停不发通知");
});

test("pause 通知发送失败：目标已暂停，统一脱敏报错", async () => {
  const f = setup();
  f.seed("a", { status: "running" });
  await f.engine.control({ agentId: "a", action: "set", text: "目标" });
  f.sendFailures.set("a", new Error("宿主暂时不可用 token=abcdefghijklmnop"));
  await assert.rejects(f.engine.control({ agentId: "a", action: "pause" }), /目标已暂停，但暂停通知发送失败/);
  assert.equal(f.goal("a")!.paused, true, "暂停本体已落盘");
  try {
    await f.engine.control({ agentId: "a", action: "pause" });
    assert.fail("应当抛出脱敏错误");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    assert.ok(!message.includes("abcdefghijklmnop"), "错误经统一脱敏");
    assert.ok(message.includes("[REDACTED]"));
  }
});

// ---- 暂停期间铁壁守卫：零覆写、零续跑 ----

test("暂停期间 turn.before / turn.after(completed) 保持 user_paused 零覆写零续跑", async () => {
  const f = setup();
  f.seed("a");
  await f.engine.control({ agentId: "a", action: "set", text: "暂停目标" });
  await f.engine.control({ agentId: "a", action: "pause" });
  // 用户发普通聊天消息：turn.before 绝不覆写 user_paused。
  f.setTimeline("a", [{ turnId: "t1", item: { type: "user_message", text: "普通聊天" } }]);
  await f.engine.onTurnBefore({ agent: { id: "a", provider: "claude" }, turnId: "t1" });
  await flush();
  assert.equal(f.goal("a")!.paused, true);
  assert.equal(f.sends.length, 0);
  // 回合结束（completed）：仍不续跑。
  await f.turnAfter("a", "claude", "t1", { kind: "completed" });
  await flush();
  assert.equal(f.goal("a")!.paused, true);
  assert.equal(f.sends.length, 0);
  f.clock.advance(600_000);
  await flush();
  assert.equal(f.sends.length, 0, "暂停期间绝不自动续跑");
});

test("暂停期间 agent-update 保持 user_paused 零续跑", async () => {
  const f = setup();
  f.seed("a");
  await f.engine.control({ agentId: "a", action: "set", text: "暂停目标" });
  await f.engine.startObservation();
  await f.engine.control({ agentId: "a", action: "pause" });
  // 宿主状态事件（含暂停自身 metadata 写入引发的 upsert）不得解除暂停。
  f.emitUpdate("a");
  f.clock.advance(200);
  await flush();
  assert.equal(f.goal("a")!.paused, true);
  assert.equal(f.sends.length, 0);
  // 状态再次变化（running → idle）同样不解除。
  f.agents.get("a")!.status = "running";
  f.emitUpdate("a");
  f.agents.get("a")!.status = "idle";
  f.emitUpdate("a");
  f.clock.advance(200);
  f.clock.advance(600_000);
  await flush();
  assert.equal(f.goal("a")!.paused, true);
  assert.equal(f.sends.length, 0);
});

test("暂停期间 open.before（切 Provider 或重开）不写 resuming、不排接力，仍注入 4 工具", async () => {
  const f = setup();
  f.seed("a", { provider: "antigravity" });
  await f.engine.control({ agentId: "a", action: "set", text: "暂停目标" });
  await f.engine.control({ agentId: "a", action: "pause" });
  // 切换 Provider。
  const switched = f.engine.onOpenBefore(f.openRequest("a", "claude"))!;
  await flush();
  assert.equal(f.goal("a")!.paused, true, "不写 loop 结论，暂停意图保持");
  assert.equal("loop" in f.goal("a")!, false);
  assert.equal(f.sends.length, 0, "暂停切换不立即发送");
  assert.equal(switched.tools.length, 4, "仍注入 4 工具以便点「继续」后立即可用");
  f.clock.advance(1500);
  await flush();
  assert.equal(f.sends.length, 0);
  assert.equal(f.goal("a")!.paused, true, "切换落定仍保持暂停");
  assert.equal(f.goal("a")!.lastActiveProvider, "antigravity", "暂停态不跑切换判定，也不改写目标/基线");
  assert.equal(f.goal("a")!.switchRelay, undefined);
  // 同 Provider 重开（reason resume）。
  const f2 = setup();
  f2.seed("a", { provider: "antigravity" });
  await f2.engine.control({ agentId: "a", action: "set", text: "暂停目标" });
  await f2.engine.control({ agentId: "a", action: "pause" });
  f2.engine.onOpenBefore(f2.openRequest("a", "antigravity", { reason: "resume" }));
  await flush();
  assert.equal(f2.goal("a")!.paused, true);
  f2.clock.advance(1500);
  await flush();
  assert.equal(f2.sends.length, 0);
});

test("暂停期间 startupScan 保持 user_paused 零续跑", async () => {
  const f = setup();
  f.seed("a");
  await f.engine.control({ agentId: "a", action: "set", text: "暂停目标" });
  await f.engine.control({ agentId: "a", action: "pause" });
  // 模拟插件重启：新引擎实例（内存态全丢）startupScan 同一持久化 metadata。
  const tx2 = new MetadataTransactionManager(f.api.agents);
  const engine2 = new GoalEngine({ tx: tx2, paseo: f.api, clock: f.clock, nonce: () => `r${Math.random()}`, log: () => {} });
  await engine2.startupScan();
  f.clock.advance(600_000);
  await flush();
  assert.equal(f.goal("a")!.paused, true, "启动扫描不解除暂停");
  assert.equal(f.sends.length, 0);
  await engine2.dispose();
  await tx2.dispose();
});

// ---- 仅显式 resume 解除暂停 ----

test("仅显式 resume 解除暂停并立即续跑（面板 RPC 与 /goal resume CLI 同语义）", async () => {
  const f = setup();
  f.seed("a");
  await f.engine.control({ agentId: "a", action: "set", text: "暂停目标" });
  await f.engine.control({ agentId: "a", action: "pause" });
  const resumed = await f.engine.control({ agentId: "a", action: "resume" });
  await flush();
  assert.notEqual(resumed.goal!.paused, true, "resume 清除暂停意图");
  assert.equal(f.sends.length, 1, "resume 立即续跑");
  assert.ok(f.sends[0]!.text.includes("暂停目标"));
  // CLI 兜底：/goal resume 同样解除暂停并立即续跑。
  const f2 = setup();
  f2.seed("a");
  await f2.engine.control({ agentId: "a", action: "set", text: "暂停目标" });
  await f2.engine.control({ agentId: "a", action: "pause" });
  f2.setTimeline("a", [{ turnId: "t1", item: { type: "user_message", text: "/goal resume" } }]);
  await f2.engine.onTurnBefore({ agent: { id: "a", provider: "claude" }, turnId: "t1" });
  await flush();
  assert.notEqual(f2.goal("a")!.paused, true);
  assert.equal(f2.sends.length, 1, "CLI resume 立即续跑");
});

// ---- complete 运行中结束通知 ----

test("complete 运行中发结束通知（goal-complete-exit）；空闲不发", async () => {
  const f = setup();
  f.seed("a", { status: "running" });
  await f.engine.control({ agentId: "a", action: "set", text: "运行中目标" });
  const completed = await f.engine.control({ agentId: "a", action: "complete" });
  assert.equal(completed.goal!.status, "completed");
  assert.equal(completed.goal!.active, false);
  assert.equal("loop" in completed.goal!, false, "关闭后新文档无旧 loop 结论");
  assert.equal(completed.goal!.paused, undefined, "关闭清空暂停事实");
  assert.equal(completed.goal!.obstruction, undefined, "关闭清空阻碍事实");
  assert.equal(f.sends.length, 1, "运行中同步发结束通知");
  assert.match(f.sends[0]!.messageId, /^session-workbench:goal-complete-exit:a:1:n\d+$/);
  assert.equal(f.sends[0]!.activeTurnBehavior, "steer");
  assert.ok(f.sends[0]!.text.includes("标记完成"), "通知必须告知已标记完成");
  assert.ok(f.sends[0]!.text.includes("停止目标循环"), "通知必须要求停止目标循环");
  assert.ok(!/\/goal\b/i.test(f.sends[0]!.text), "零裸 /goal");
  // 空闲不发通知。
  const f2 = setup();
  f2.seed("a", { status: "idle" });
  await f2.engine.control({ agentId: "a", action: "set", text: "空闲目标" });
  await f2.engine.control({ agentId: "a", action: "complete" });
  assert.equal(f2.sends.length, 0, "空闲完成不发通知");
});

test("complete 结束通知发送失败：目标已标记完成，统一脱敏报错", async () => {
  const f = setup();
  f.seed("a", { status: "running" });
  await f.engine.control({ agentId: "a", action: "set", text: "目标" });
  f.sendFailures.set("a", new Error("宿主暂时不可用 token=abcdefghijklmnop"));
  await assert.rejects(f.engine.control({ agentId: "a", action: "complete" }), /目标已标记完成，但结束通知发送失败/);
  assert.equal(f.goal("a")!.status, "completed", "目标本体已标记完成");
  assert.equal("loop" in f.goal("a")!, false);
  try {
    await f.engine.control({ agentId: "a", action: "complete" });
    assert.fail("应当抛出脱敏错误");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    assert.ok(!message.includes("abcdefghijklmnop"), "错误经统一脱敏");
  }
  f.clock.advance(600_000);
  await flush();
  assert.equal(f.sends.length, 0, "完成后绝不续跑");
});

// ---- 离线回查只对设目标生效 ----

test("离线回查：/goal pause 或 resume 绝不补建目标、绝不复活已关闭目标", async () => {
  const f = setup();
  f.seed("a");
  f.setTimeline("a", [{ turnId: "t1", item: { type: "user_message", text: "/goal pause" } }]);
  assert.equal(await f.engine.recoverOfflineGoal("a"), false);
  assert.equal(f.goal("a"), null);
  f.setTimeline("a", [{ turnId: "t1", item: { type: "user_message", text: "/goal resume" } }]);
  assert.equal(await f.engine.recoverOfflineGoal("a"), false);
  assert.equal(f.goal("a"), null);
  // 最后一条是 pause（此前有 set）：仍不补建（回查仅对设目标生效）。
  f.setTimeline("a", [
    { turnId: "t1", item: { type: "user_message", text: "/goal 早先目标" } },
    { turnId: "t2", item: { type: "user_message", text: "/goal pause" } },
  ]);
  assert.equal(await f.engine.recoverOfflineGoal("a"), false);
  assert.equal(f.goal("a"), null);
  // 已有已删除文档：绝不复活（真实新建再删除，确保文档结构合法）。
  await f.engine.control({ agentId: "a", action: "set", text: "已删除目标" });
  await f.engine.control({ agentId: "a", action: "delete" });
  f.setTimeline("a", [{ turnId: "t3", item: { type: "user_message", text: "/goal pause" } }]);
  assert.equal(await f.engine.recoverOfflineGoal("a"), false);
  assert.equal(f.goal("a")!.status, "deleted", "已删除目标绝不复活");
});
