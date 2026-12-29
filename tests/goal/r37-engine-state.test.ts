import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { GoalEngine, parseGoalDoc, type GoalPaseoApi, type GoalAgentSnapshot } from "../../server/goal/engine.ts";
import { createSwitchGuard, type SwitchGuard } from "../../server/goal/switch-guard.ts";
import { MetadataTransactionManager } from "../../server/metadata-tx.ts";
import { GOAL_METADATA_KEY, type GoalDoc } from "../../shared/goal/contracts.ts";
import { decide } from "../../shared/goal/runtime.ts";
import { withPages } from "./helpers/timeline-pages.ts";

/**
 * 派单 143-B：切号守卫与目标状态机（旧 R37-B 引擎测试按新契约改写）。
 * 新准则：任何失败都不自动重试/恢复；账号插件自己续上的回合由它负责。
 * 守卫只用于真实切号进行中暂缓发送、quota_wait 如实落盘阻碍、落定后只看事实（上一回合 completed 且无阻碍才可能续跑）。
 */

const BASE = Date.parse("2026-12-21T12:00:00Z");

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

function guardFixture() {
  const dir = mkdtempSync(join(tmpdir(), "r37b-sw-guard-"));
  const root = resolve(tmpdir());
  if (!resolve(dir).startsWith(root)) throw new Error("temp dir outside tmpdir");
  const filePath = join(dir, "switch-guard.json");
  const clock = createClock();
  const guard = createSwitchGuard({
    filePath, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
    isPidAlive: () => true, pollIntervalMs: 1500, settleDebounceMs: 350, log: () => {},
  });
  const write = (filePatch: Record<string, unknown> = {}) => {
    writeFileSync(filePath, JSON.stringify({
      version: 1, provider: "antigravity", pid: 4242, epoch: "epoch-1",
      active: true, phase: "draining", gateBlocked: true,
      allowedAgentIds: [], pendingResumeAgentIds: [], txId: "tx-1",
      updatedAt: clock.now(), ...filePatch,
    }));
  };
  const cleanup = () => { guard.dispose(); rmSync(dir, { recursive: true, force: true }); };
  return { dir, clock, guard, write, cleanup };
}

interface FakeAgent extends GoalAgentSnapshot { id: string; metadata: Record<string, unknown>; }

function createFakePaseo() {
  const agents = new Map<string, FakeAgent>();
  const timelines = new Map<string, Array<{ turnId: string | null; item: { type: string; text?: string; messageId?: string } }>>();
  const children: Array<{ agent: { status: string } }> = [];
  const sends: Array<{ agentId: string; text: string; messageId: string }> = [];
  const api: GoalPaseoApi = {
    agents: {
      ref(agentId: string) {
        return {
          async refresh() { const r = agents.get(agentId); if (!r) return null; return { agent: { ...r, metadata: { ...r.metadata } } }; },
          async send(text: string, options?: { messageId?: string }) { sends.push({ agentId, text, messageId: options?.messageId ?? "" }); },
          async setMetadata(patch: Record<string, unknown>) { const r = agents.get(agentId); if (!r) throw new Error("no agent"); for (const [k, v] of Object.entries(patch)) { if (v === null) delete r.metadata[k]; else r.metadata[k] = v; } },
          timeline: withPages({ async refetch() { return { entries: timelines.get(agentId) ?? [] }; } }),
        };
      },
      async list(options: any) {
        if (options?.filter?.labels) return { entries: children, pageInfo: { hasMore: false } };
        const entries = [...agents.values()].map(a => ({ agent: { ...a, metadata: { ...a.metadata } } }));
        return { entries, pageInfo: { hasMore: false } };
      },
    },
  };
  return {
    api, agents, timelines, children, sends,
    seed(agentId: string, patch: Partial<FakeAgent> = {}) { agents.set(agentId, { id: agentId, provider: "antigravity", model: "gemini-4-neon", status: "idle", metadata: {}, ...patch }); },
    goal(agentId: string): GoalDoc | null { return parseGoalDoc(agents.get(agentId)?.metadata, agentId); },
    setTimeline(agentId: string, entries: Array<{ turnId: string | null; item: { type: string; text?: string; messageId?: string } }>) { timelines.set(agentId, entries); },
    emitUpdate(agentId: string) {
      const record = agents.get(agentId);
      if (!record) return;
      for (const o of (api as any).__observers ?? []) o.update({ type: "agent_update", payload: { kind: "upsert", agent: { ...record, metadata: { ...record.metadata } } } });
    },
  };
}

const flush = async (rounds = 24) => { for (let i = 0; i < rounds; i++) await new Promise(r => setImmediate(r)); };

function engineFixture() {
  const fake = createFakePaseo();
  const clock = createClock();
  const gf = guardFixture();
  const tx = new MetadataTransactionManager(fake.api.agents);
  let nonceSeq = 0;
  const engine = new GoalEngine({
    tx, paseo: fake.api, clock, switchGuard: gf.guard,
    nonce: () => `n${++nonceSeq}`, log: () => {},
    continuationDelayMs: 1500, resumeWindowMs: 30_000, reconcileDebounceMs: 200,
  });
  const openRequest = (agentId: string, provider: string, overrides: Record<string, unknown> = {}) => ({
    agentId, provider, cwd: "/w", workspaceId: "ws", reason: "resume", purpose: "interactive", title: null,
    background: false, labels: {}, metadata: { ...(fake.agents.get(agentId)?.metadata ?? {}) },
    capabilities: { tools: true, disabledTools: [], appendSystemPrompt: true, mcpServers: false },
    appendSystemPrompt: [] as string[], tools: [] as any[], env: {}, mcpServers: {}, ...overrides,
  }) as any;
  const turnAfter = (agentId: string, turnId: string, outcome: { kind: string }, assistantText = "普通回复") => {
    fake.setTimeline(agentId, [
      { turnId, item: { type: "user_message", text: "继续" } },
      { turnId, item: { type: "assistant_message", text: assistantText } },
    ]);
    return engine.onTurnAfter({ agent: { id: agentId, provider: fake.agents.get(agentId)!.provider }, turnId, outcome });
  };
  /** 派单145：守卫空闲文件写入账号插件持久编号并让引擎补判一次（首次只记基线）。 */
  const baseline = async (agentId = "a", id = "s0") => {
    gf.write({ active: false, phase: "idle", gateBlocked: false, pendingResumeAgentIds: [], txId: null, lastSwitch: { id, at: gf.clock.now() } });
    await engine.startupScan();
    await flush();
  };
  const settleGuard = async (lastSwitchId?: string) => {
    gf.write({ active: false, phase: "idle", gateBlocked: false, pendingResumeAgentIds: [], txId: null, ...(lastSwitchId ? { lastSwitch: { id: lastSwitchId, at: gf.clock.now() } } : {}) });
    gf.clock.advance(1500 + 350);
    await flush();
  };
  const cleanup = async () => { await engine.dispose(); await tx.dispose(); gf.cleanup(); };
  const decision = (agentId = "a") => {
    const snap = fake.agents.get(agentId)!;
    return decide({ doc: fake.goal(agentId), live: { status: snap.status, nextTurnPending: snap.nextTurnPending, waitingOn: snap.waitingOn, localWaitingOn: snap.localWaitingOn, backgroundWork: snap.backgroundWork ?? null } }, clock.now());
  };
  const setFacts = (agentId: string, patch: Partial<GoalDoc>) => {
    const doc = fake.goal(agentId)!;
    fake.agents.get(agentId)!.metadata[GOAL_METADATA_KEY] = { ...doc, ...patch };
  };
  return { ...fake, engine, clock, tx, gf, openRequest, turnAfter, baseline, settleGuard, cleanup, decision, setFacts };
}

const QUOTA_WAIT_FILE = { active: false, phase: "idle", gateBlocked: false, allowedAgentIds: [], pendingResumeAgentIds: ["a"], txId: null, quotaWaiting: true };

test("R37-B0: 非 antigravity provider 不受守卫影响，回合完成照常续跑", async () => {
  const f = engineFixture();
  try {
    f.seed("a", { provider: "claude", model: "m1" });
    await f.engine.control({ agentId: "a", action: "set", text: "跨 provider 目标" });
    f.gf.write();
    await f.turnAfter("a", "t1", { kind: "completed" });
    await flush();
    assert.equal(f.sends.length, 1);
  } finally { await f.cleanup(); }
});

test("R37-B1: 真实切号进行中（draining/switching/reloading/recovery）任何触发源零发送零结论写入", async () => {
  for (const phase of ["draining", "switching", "reloading", "recovery"]) {
    const f = engineFixture();
    try {
      f.seed("a");
      await f.engine.control({ agentId: "a", action: "set", text: `切号目标 ${phase}` });
      await f.engine.startObservation();
      f.gf.write({ active: true, phase, gateBlocked: true });
      await f.turnAfter("a", "t1", { kind: "completed" });
      await flush();
      await f.turnAfter("a", "t2", { kind: "failed" });
      await flush();
      await f.turnAfter("a", "t3", { kind: "canceled" });
      await flush();
      f.engine.onOpenBefore(f.openRequest("a", "antigravity"));
      await flush();
      f.emitUpdate("a");
      f.clock.advance(200);
      await flush();
      f.clock.advance(600_000);
      await flush();
      assert.equal(f.sends.length, 0, `${phase} 期间零发送`);
      assert.equal(f.clock.pending(), 0, `${phase} 期间引擎不排任何续跑/重试/确认定时器`);
      assert.equal("loop" in f.goal("a")!, false, "不再写回 loop 结论");
      assert.equal(f.goal("a")!.obstruction, undefined, "切号期间失败/中止暂不落阻碍，等落定按最后事实判断");
      assert.equal(f.goal("a")!.lastTurn?.outcome, "canceled", "最后回合事实如实记录");
    } finally { await f.cleanup(); }
  }
});

test("R37-B2（派单145 改契约）: 切号期间 canceled 是切换中断暂不落 user_stopped；落定且持久编号变化后清除/不落阻碍并空闲接力恰好一次", async () => {
  const f = engineFixture();
  try {
    f.seed("a");
    await f.engine.control({ agentId: "a", action: "set", text: "取消保护目标" });
    await f.baseline("a", "s0");
    f.gf.write({ active: true, phase: "switching", gateBlocked: true });
    await f.turnAfter("a", "t1", { kind: "canceled" });
    await flush();
    assert.equal(f.goal("a")!.obstruction, undefined, "切号诱发的取消先只记 lastTurn 事实");
    assert.equal(f.goal("a")!.lastTurn?.outcome, "canceled");
    assert.equal(f.sends.length, 0);
    await f.settleGuard("s1");
    assert.equal(f.sends.length, 1, "账号切号造成的中断不算用户手动停止，编号变化且落定空闲接力一条");
    assert.ok(f.sends[0]!.messageId.startsWith("session-workbench:goal-relay:"));
    assert.ok(f.sends[0]!.text.includes("取消保护目标"));
    assert.equal(f.goal("a")!.obstruction, undefined);
    assert.equal(f.goal("a")!.lastTurn?.interruptedBySwitch, true);
    assert.equal(f.goal("a")!.lastSwitchId, "s1");
    assert.equal(f.goal("a")!.continuationCount, 1);
    assert.equal(f.decision().state, "resuming");
  } finally { await f.cleanup(); }
});

test("R37-B3（R57改）：普通失败按临时错误排重试计划、零耗次；切号期间暂缓发送，守卫落定后按真实切号/计划处理", async () => {
  const f = engineFixture();
  try {
    f.seed("a");
    await f.engine.control({ agentId: "a", action: "set", text: "重试保护目标" });
    await f.turnAfter("a", "t0", { kind: "failed" });
    await flush();
    assert.equal(f.goal("a")!.obstruction?.reason, "turn_failed");
    assert.equal(f.goal("a")!.continuationCount, 0);
    assert.equal(f.clock.pending(), 1, "R57：临时失败排唯一重试唤醒定时器");
    assert.equal(f.goal("a")!.retryPlan?.reason, "turn_failed");
    f.gf.write({ active: true, phase: "draining", gateBlocked: true });
    f.clock.advance(30_000);
    await flush();
    assert.equal(f.sends.length, 0);
    assert.equal(f.goal("a")!.continuationCount, 0, "次数零消耗");
    await f.turnAfter("a", "t1", { kind: "failed" });
    await flush();
    assert.equal(f.goal("a")!.obstruction?.reason, "turn_failed", "已有阻碍不被切号期间事件覆写");
    f.agents.get("a")!.status = "error";
    await flush();
    assert.equal(f.sends.length, 0);
    assert.equal(f.goal("a")!.continuationCount, 0);
    await f.settleGuard();
    assert.equal(f.sends.length, 0, "未确认真实切号（无 lastSwitch/Provider/模型变化）不接力");
    assert.equal(f.decision().state, "waiting_retry", "切号期间临时失败仍保留重试计划，守卫已空闲可等待到点");
    const plan = f.goal("a")!.retryPlan!;
    f.clock.advance(plan.at - f.clock.now()); await flush();
    assert.equal(f.sends.length, 1, "到点自动重试恰好一次");
    assert.equal(f.goal("a")!.continuationCount, 1);
  } finally { await f.cleanup(); }
});

test("R37-B4（派单145 改契约）: 切号结束但 pendingResumeAgentIds 仍含该会话时继续等待；落定移除且编号变化后按切换接力恰好发送一条带目标全文的接力", async () => {
  const f = engineFixture();
  try {
    f.seed("a");
    await f.engine.control({ agentId: "a", action: "set", text: "等待落定目标" });
    await f.baseline("a", "s0");
    f.setFacts("a", { lastTurn: { turnId: "t0", outcome: "completed", at: BASE } });
    f.gf.write({ active: false, phase: "idle", gateBlocked: false, pendingResumeAgentIds: ["a"], txId: null, lastSwitch: { id: "s0", at: f.gf.clock.now() } });
    f.clock.advance(1500);
    await flush();
    await f.turnAfter("a", "t1", { kind: "completed" });
    await flush();
    f.clock.advance(600_000);
    await flush();
    assert.equal(f.sends.length, 0, "切号插件尚未完成该会话自己的续跑 → 绝不抢发");
    f.gf.write({ active: false, phase: "idle", gateBlocked: false, pendingResumeAgentIds: [], txId: null, lastSwitch: { id: "s1", at: f.gf.clock.now() } });
    f.gf.clock.advance(1500 + 350);
    await flush();
    assert.equal(f.sends.length, 1, "落定后按 completed 事实续跑恰好一次");
    assert.ok(f.sends[0]!.messageId.startsWith("session-workbench:goal-relay:"), "真实切号落定走切换接力");
    assert.equal(f.goal("a")!.continuationCount, 1);
    assert.ok(f.sends[0]!.text.includes("等待落定目标"));
    assert.equal(f.goal("a")!.lastSwitchId, "s1");
  } finally { await f.cleanup(); }
});

test("R37-B5a: 落定时切号插件已自动续跑（running/nextTurnPending）→ 零重复发送，胶囊显示运行中", async () => {
  for (const mode of ["running", "nextTurnPending"]) {
    const f = engineFixture();
    try {
      f.seed("a");
      await f.engine.control({ agentId: "a", action: "set", text: "已被续跑目标" });
      await f.baseline("a", "s0");
      f.gf.write({ active: true, phase: "reloading", gateBlocked: true });
      await f.turnAfter("a", "t1", { kind: "completed" });
      await flush();
      assert.equal(f.sends.length, 0);
      if (mode === "running") f.agents.get("a")!.status = "running";
      else f.agents.get("a")!.nextTurnPending = true;
      await f.settleGuard("s1");
      assert.equal(f.sends.length, 0, `${mode} 已被切号插件续跑 → 零重复发送`);
      assert.equal(f.decision().state, "running");
      assert.equal(f.goal("a")!.lastSwitchId, "s1");
    } finally { await f.cleanup(); }
  }
});

test("R37-B5b: 落定时会话在等待子任务 → 等待子任务零发送", async () => {
  const f = engineFixture();
  try {
    f.seed("a", { waitingOn: 1 });
    await f.engine.control({ agentId: "a", action: "set", text: "等待子任务目标" });
    await f.baseline("a", "s0");
    f.gf.write({ active: true, phase: "switching", gateBlocked: true });
    await f.turnAfter("a", "t1", { kind: "completed" });
    await flush();
    await f.settleGuard("s1");
    assert.equal(f.sends.length, 0);
    assert.equal(f.decision().state, "waiting");
    assert.equal(f.goal("a")!.lastSwitchId, "s1");
  } finally { await f.cleanup(); }
});

test("R37-B5c: 落定时目标已手动暂停 → 零发送保持已暂停", async () => {
  const f = engineFixture();
  try {
    f.seed("a");
    await f.engine.control({ agentId: "a", action: "set", text: "暂停保护目标" });
    await f.baseline("a", "s0");
    f.gf.write({ active: true, phase: "switching", gateBlocked: true });
    await f.turnAfter("a", "t1", { kind: "completed" });
    await flush();
    await f.engine.control({ agentId: "a", action: "pause" });
    await f.settleGuard("s1");
    assert.equal(f.sends.length, 0);
    assert.equal(f.goal("a")!.paused, true);
    assert.equal(f.decision().state, "paused");
  } finally { await f.cleanup(); }
});

test("R37-B5d: 落定时空闲且未被自动续跑 → 只发一条最新续跑消息，重复落定不重发", async () => {
  const f = engineFixture();
  try {
    f.seed("a");
    await f.engine.control({ agentId: "a", action: "set", text: "空闲续跑目标" });
    await f.baseline("a", "s0");
    f.gf.write({ active: true, phase: "draining", gateBlocked: true });
    await f.turnAfter("a", "t1", { kind: "completed" });
    await flush();
    assert.equal(f.sends.length, 0);
    await f.settleGuard("s1");
    assert.equal(f.sends.length, 1);
    assert.ok(f.sends[0]!.messageId.startsWith("session-workbench:goal-relay:"), "编号变化落定走切换接力");
    assert.ok(f.sends[0]!.text.includes("<session-goal>\n空闲续跑目标\n</session-goal>"));
    assert.equal(f.goal("a")!.continuationIntent?.sentAt !== undefined, true);
    assert.equal(f.goal("a")!.continuationCount, 1);
    assert.equal(f.goal("a")!.lastSwitchId, "s1");
    f.gf.clock.advance(1500 + 350);
    await flush();
    assert.equal(f.sends.length, 1);
  } finally { await f.cleanup(); }
});

test("R37-B6（派单145 改契约）: 切号前已 user_stopped / max_continuations 的目标，真实切号落定后仍保持阻断不误恢复", async () => {
  const s = engineFixture();
  try {
    s.seed("a");
    await s.engine.control({ agentId: "a", action: "set", text: "已停止目标" });
    await s.baseline("a", "s0");
    await s.turnAfter("a", "t0", { kind: "canceled" });
    await flush();
    assert.equal(s.goal("a")!.obstruction?.reason, "user_stopped");
    s.gf.write({ active: true, phase: "switching", gateBlocked: true });
    await s.turnAfter("a", "t1", { kind: "canceled" });
    await flush();
    assert.equal(s.goal("a")!.obstruction?.reason, "user_stopped", "切号期间的取消不覆盖已有手动停止终态");
    await s.settleGuard("s1");
    assert.equal(s.goal("a")!.lastSwitchId, "s1", "编号已处理");
    assert.equal(s.sends.length, 0, "真实切号落定不解除手动停止");
    assert.equal(s.decision().state, "stopped");
    assert.equal(s.goal("a")!.continuationCount, 0);
  } finally { await s.cleanup(); }
  const m = engineFixture();
  try {
    m.seed("a");
    await m.engine.control({ agentId: "a", action: "set", text: "上限目标" });
    await m.baseline("a", "s0");
    m.setFacts("a", { continuationCount: 30, maxContinuations: 30, obstruction: { reason: "max_continuations", since: BASE }, lastTurn: { turnId: "t0", outcome: "completed", at: BASE } } as any);
    m.gf.write({ active: true, phase: "switching", gateBlocked: true });
    await m.turnAfter("a", "t1", { kind: "canceled" });
    await m.settleGuard("s1");
    assert.equal(m.sends.length, 1, "R57：旧 max_continuations 视为不存在，真实切号落定正常接力一次");
    assert.equal(m.goal("a")!.obstruction, undefined);
    assert.equal(m.goal("a")!.lastSwitchId, "s1");
    assert.equal(m.goal("a")!.continuationCount, 31, "R57 不限总次数：历史30次保留，接力后仅+1");
  } finally { await m.cleanup(); }
});

test("R37-B7（147-S B-2 改契约）: pause 保留唯一常驻观察并记录已处理编号；archive/close/dispose 无可见目标即释放，落定不再触发续跑", async () => {
  for (const action of ["pause", "archive", "close", "dispose"] as const) {
    const f = engineFixture();
    try {
      f.seed("a");
      await f.engine.control({ agentId: "a", action: "set", text: "生命周期目标" });
      await f.baseline("a", "s0");
      f.gf.write({ active: true, phase: "switching", gateBlocked: true });
      await f.turnAfter("a", "t1", { kind: "completed" });
      await flush();
      assert.equal(f.sends.length, 0);
      assert.ok(f.gf.clock.pending() > 0, "暂缓期间监听在位");
      if (action === "pause") await f.engine.control({ agentId: "a", action: "pause" });
      if (action === "archive") await f.engine.archive("a");
      if (action === "close") await f.engine.control({ agentId: "a", action: "delete" });
      if (action === "dispose") await f.engine.dispose();
      f.gf.write({ active: false, phase: "idle", gateBlocked: false, pendingResumeAgentIds: [], txId: null, lastSwitch: { id: "s1", at: f.gf.clock.now() } });
      f.gf.clock.advance(60_000);
      await flush();
      assert.equal(f.sends.length, 0, `${action} 后落定绝不触发续跑`);
      if (action === "pause") {
        assert.ok(f.gf.clock.pending() > 0, "暂停仍是可见 antigravity 目标：保留常驻守卫观察");
        assert.equal(f.goal("a")!.paused, true);
        assert.equal(f.goal("a")!.lastSwitchId, "s1", "常驻观察在暂停态记下已处理编号");
      } else {
        assert.equal(f.gf.clock.pending(), 0, `${action} 后无可见目标释放常驻观察定时器`);
      }
    } finally { await f.cleanup(); }
  }
});

test("R37-B8: open.before 撞切号——completed 事实在位才暂缓不排 1500ms 定时器，仍注入全部 4 工具与规则；暂停保护保留", async () => {
  const f = engineFixture();
  try {
    f.seed("a");
    await f.engine.control({ agentId: "a", action: "set", text: "重开保护目标" });
    f.setFacts("a", { lastTurn: { turnId: "t0", outcome: "completed", at: BASE } });
    f.gf.write({ active: true, phase: "reloading", gateBlocked: true });
    const result = f.engine.onOpenBefore(f.openRequest("a", "antigravity"));
    assert.ok(result, "仍注入工具与规则");
    assert.equal(result!.tools.length, 4);
    assert.ok(result!.appendSystemPrompt!.length >= 2);
    await flush();
    assert.equal(f.clock.pending(), 0, "严禁启动 1500ms open.before 续跑定时器");
    assert.equal(f.sends.length, 0);
    assert.equal("loop" in f.goal("a")!, false, "不再写 loop.resuming 结论");
    await f.engine.control({ agentId: "a", action: "pause" });
    f.engine.onOpenBefore(f.openRequest("a", "antigravity"));
    await flush();
    assert.equal(f.goal("a")!.paused, true, "暂停保护不被切号重开覆写");
    assert.equal(f.clock.pending(), 0);
  } finally { await f.cleanup(); }
});

test("R37-B9: 守卫文件缺失/陈旧时引擎放行，completed 事实照常触发续跑", async () => {
  const f = engineFixture();
  try {
    f.seed("a");
    await f.engine.control({ agentId: "a", action: "set", text: "无守卫目标" });
    await f.turnAfter("a", "t1", { kind: "completed" });
    await flush();
    assert.equal(f.sends.length, 1);
    f.gf.write({ updatedAt: BASE - 6 * 60_000 });
    await f.turnAfter("a", "t2", { kind: "completed" });
    await flush();
    assert.equal(f.sends.length, 2);
  } finally { await f.cleanup(); }
});

test("R37-B10（R57改）：全耗尽 quota_wait 期间零发送零耗次，落盘额度阻碍并进入等待重试计划", async () => {
  const f = engineFixture();
  try {
    f.seed("a", { status: "error" });
    await f.engine.control({ agentId: "a", action: "set", text: "全耗尽目标" });
    f.gf.write(QUOTA_WAIT_FILE);
    await f.turnAfter("a", "t1", { kind: "failed" });
    await flush();
    assert.equal(f.sends.length, 0, "quota_wait 期间绝不发送续跑");
    const loop = f.goal("a")!;
    assert.equal(loop.obstruction?.reason, "quota_wait");
    assert.equal(loop.continuationCount, 0, "不消耗次数");
    assert.equal("loop" in loop, false, "不再写旧 loop 结论");
    assert.equal(f.decision().state, "waiting_retry");
    assert.equal(f.decision().reason, "quota_wait");
    assert.ok(f.decision().text.startsWith("额度已用完 · ") && f.decision().text.endsWith(" 自动继续"));
    assert.equal(loop.retryPlan?.reason, "quota_wait");
    assert.equal(loop.retryPlan?.mode, "quota_unknown", "无重置文字/用量源时每30分钟重试");
    f.emitUpdate("a");
    await flush();
    assert.equal(f.goal("a")!.obstruction?.reason, "quota_wait");
    assert.equal(f.sends.length, 0);
  } finally { await f.cleanup(); }
});

test("R37-B10b（R57改）：账号恢复后额度计划仍在等待重试；到点自动续跑恰好一次（点继续可立即恢复另测）", async () => {
  const f = engineFixture();
  try {
    f.seed("a", { status: "error" });
    await f.engine.control({ agentId: "a", action: "set", text: "全耗尽目标" });
    f.gf.write(QUOTA_WAIT_FILE);
    await f.turnAfter("a", "t1", { kind: "failed" });
    await flush();
    assert.equal(f.sends.length, 0);
    f.gf.write({ active: false, phase: "idle", gateBlocked: false, allowedAgentIds: [], pendingResumeAgentIds: [], txId: null, quotaWaiting: false });
    f.gf.clock.advance(1500 + 350);
    await flush();
    assert.equal(f.sends.length, 0, "R57：守卫直接恢复不立即发送，仍等持久计划到点");
    assert.equal(f.goal("a")!.obstruction?.reason, "quota_wait");
    assert.equal(f.decision().state, "waiting_retry");
    assert.equal(f.decision().reason, "quota_wait");
    assert.ok(f.gf.clock.pending() > 0, "切号直接恢复后仍保留唯一常驻守卫观察");
    const plan = f.goal("a")!.retryPlan!;
    assert.equal(plan.mode, "quota_unknown");
    f.clock.advance(plan.at - f.clock.now()); await flush();
    assert.equal(f.sends.length, 1, "额度无重置每30分钟到点自动重试一次");
    assert.ok(f.sends[0]!.messageId.startsWith("session-workbench:goal-continue:"));
    assert.equal(f.goal("a")!.continuationCount, 1);
  } finally { await f.cleanup(); }
});

test("R37-B11: quota_wait 不覆写 user_stopped/max_continuations，暂停意图保留且不挂监听", async () => {
  const f = engineFixture();
  try {
    f.seed("a");
    await f.engine.control({ agentId: "a", action: "set", text: "终态目标" });
    await f.turnAfter("a", "t1", { kind: "canceled" });
    await flush();
    assert.equal(f.goal("a")!.obstruction?.reason, "user_stopped");
    f.gf.write(QUOTA_WAIT_FILE);
    f.emitUpdate("a");
    await flush();
    assert.equal(f.goal("a")!.obstruction?.reason, "user_stopped", "quota_wait 绝不覆写终态");
    assert.equal(f.sends.length, 0);
    await f.engine.control({ agentId: "a", action: "pause" });
    f.emitUpdate("a");
    await flush();
    assert.equal(f.goal("a")!.paused, true);
    assert.ok(f.gf.clock.pending() > 0, "暂停仍是可见目标：常驻守卫观察不按会话注销");
  } finally { await f.cleanup(); }
});

test("R37-B12（R56 改契约）: switching 动态跃迁 quota_wait → 同步落盘 quota_wait 并保留监听识别真实切号；quota_wait 直接恢复 idle 不算切换、不续跑", async () => {
  const f = engineFixture();
  try {
    f.seed("a", { status: "error" });
    await f.engine.control({ agentId: "a", action: "set", text: "默认全耗尽时序目标" });
    f.gf.write({ active: false, phase: "idle", gateBlocked: false, allowedAgentIds: [], pendingResumeAgentIds: ["a"], txId: null, quotaWaiting: false });
    await f.turnAfter("a", "t1", { kind: "failed" });
    await flush();
    assert.equal(f.goal("a")!.obstruction, undefined, "第一步仅暂缓落监听");
    assert.equal(f.sends.length, 0);
    f.gf.write(QUOTA_WAIT_FILE);
    f.gf.clock.advance(1500);
    await flush();
    const waitLoop = f.goal("a")!;
    assert.equal(waitLoop.obstruction?.reason, "quota_wait", "动态跃迁同步更新为受阻 quota_wait");
    assert.equal(waitLoop.continuationCount, 0);
    assert.equal(f.sends.length, 0);
    assert.ok(f.gf.clock.pending() > 0, "保留守卫监听：等待后续 switching→落定的真实切号事实，不按时间恢复");
    f.gf.write({ active: false, phase: "idle", gateBlocked: false, allowedAgentIds: [], pendingResumeAgentIds: [], txId: null, quotaWaiting: false });
    f.gf.clock.advance(1500 + 350);
    await flush();
    assert.equal(f.sends.length, 0, "账号恢复不自动续跑，等用户");
    assert.equal(f.decision().reason, "quota_wait");
  } finally { await f.cleanup(); }
});

test("R37-B13（R57改）: 暂停/被中止/无进展/不可恢复终态在 onOpenBefore 切 Provider 与重开时不覆写、不排接力定时器", async () => {
  for (const terminalReason of ["user_paused", "user_stopped", "no_progress", "unrecoverable"] as const) {
    for (const scenario of ["provider-change", "resume", "create"] as const) {
      const f = engineFixture();
      try {
        f.seed("a", { provider: "antigravity" });
        await f.engine.control({ agentId: "a", action: "set", text: `终态重开保护 ${terminalReason} ${scenario}` });
        if (terminalReason === "user_paused") await f.engine.control({ agentId: "a", action: "pause" });
        else if (terminalReason === "user_stopped") await f.turnAfter("a", "t0", { kind: "canceled" });
        else f.setFacts("a", { obstruction: { reason: terminalReason, since: BASE }, lastTurn: { turnId: "t0", outcome: "completed", at: BASE } });
        await flush();
        const before = f.goal("a")!;
        assert.equal(before.paused === true ? "user_paused" : before.obstruction?.reason, terminalReason);
        const targetProvider = scenario === "provider-change" ? "claude" : "antigravity";
        const openReason = scenario === "create" ? "create" : "resume";
        f.engine.onOpenBefore(f.openRequest("a", targetProvider, { reason: openReason }));
        await flush();
        const afterOpen = f.goal("a")!;
        assert.equal(afterOpen.paused === true ? "user_paused" : afterOpen.obstruction?.reason, terminalReason, `${terminalReason}/${scenario} 保留终态`);
        assert.equal(f.clock.pending(), 0, `${terminalReason}/${scenario} 不得排接力定时器`);
        f.clock.advance(10_000);
        await flush();
        assert.equal(f.sends.length, 0, `${terminalReason}/${scenario} 绝不误续跑`);
      } finally { await f.cleanup(); }
    }
  }
});

test("R37-B14: quota_wait 下 onOpenBefore 重开不排定时器、不自动恢复；阻碍保留等用户", async () => {
  const f = engineFixture();
  try {
    f.seed("a", { provider: "antigravity", status: "error" });
    await f.engine.control({ agentId: "a", action: "set", text: "quota_wait 重开目标" });
    f.gf.write(QUOTA_WAIT_FILE);
    f.engine.onOpenBefore(f.openRequest("a", "antigravity", { reason: "resume" }));
    await flush();
    const wrote = f.goal("a")!;
    assert.equal(wrote.obstruction?.reason, "quota_wait");
    assert.equal(f.clock.pending(), 0, "不得排 1500ms 接力定时器");
    assert.equal(f.sends.length, 0);
    f.gf.write({ active: false, phase: "idle", gateBlocked: false, allowedAgentIds: [], pendingResumeAgentIds: [], txId: null, quotaWaiting: false });
    f.gf.clock.advance(1500 + 350);
    await flush();
    assert.equal(f.sends.length, 0, "账号恢复不自动续跑");
    assert.equal(f.goal("a")!.obstruction?.reason, "quota_wait");
  } finally { await f.cleanup(); }
});

test("R37-B15: closeVerified（AI 工具 complete/cancel）释放 switchGuard watcher，落定零发送", async () => {
  for (const status of ["completed", "cancelled"] as const) {
    const f = engineFixture();
    try {
      f.seed("a");
      await f.engine.control({ agentId: "a", action: "set", text: `AI 关闭目标 ${status}` });
      f.gf.write({ active: true, phase: "switching", gateBlocked: true });
      await f.turnAfter("a", "t1", { kind: "completed" });
      await flush();
      assert.ok(f.gf.clock.pending() > 0, "暂缓期间守卫监听在位");
      const verdict = await f.engine.closeVerified("a", status, { parentAgentId: null, background: false });
      assert.equal(verdict.ok, true);
      assert.equal(f.gf.clock.pending(), 0, `closeVerified(${status}) 后目标不再可见，必须释放全局守卫观察`);
      f.gf.write({ active: false, phase: "idle", gateBlocked: false, pendingResumeAgentIds: [], txId: null });
      f.gf.clock.advance(60_000);
      await flush();
      assert.equal(f.sends.length, 0);
    } finally { await f.cleanup(); }
  }
});
