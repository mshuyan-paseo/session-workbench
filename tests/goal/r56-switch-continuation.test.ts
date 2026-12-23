import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { GoalEngine, GOAL_CLOSED_STABLE_MS, parseGoalDoc, type GoalPaseoApi, type GoalAgentSnapshot } from "../../server/goal/engine.ts";
import { createSwitchGuard } from "../../server/goal/switch-guard.ts";
import { MetadataTransactionManager } from "../../server/metadata-tx.ts";
import { GOAL_METADATA_KEY, type GoalDoc } from "../../shared/goal/contracts.ts";
import { decide } from "../../shared/goal/runtime.ts";
import type { GoalCadenceOverrides } from "../../shared/goal/cadence.ts";

/** 派单 143-B / R56（2026-12-23）：切换后目标必须延续。 */

const BASE = Date.parse("2026-12-23T00:00:00Z");
function createClock() {
  let current = BASE; let nextId = 1;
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
const flush = async (rounds = 30) => { for (let i = 0; i < rounds; i++) await new Promise(r => setImmediate(r)); };

function guardFixture() {
  const dir = mkdtempSync(join(tmpdir(), "r56-sw-guard-"));
  if (!resolve(dir).startsWith(resolve(tmpdir()))) throw new Error("temp outside tmpdir");
  const filePath = join(dir, "switch-guard.json");
  const clock = createClock();
  const guard = createSwitchGuard({ filePath, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer, isPidAlive: () => true, pollIntervalMs: 1500, settleDebounceMs: 350, log: () => {} });
  const write = (patch: Record<string, unknown> = {}) => writeFileSync(filePath, JSON.stringify({ version: 1, provider: "antigravity", pid: 4242, epoch: "e1", active: true, phase: "switching", gateBlocked: true, allowedAgentIds: [], pendingResumeAgentIds: [], txId: "tx", updatedAt: clock.now(), ...patch }));
  return { dir, clock, guard, write, cleanup: () => { guard.dispose(); rmSync(dir, { recursive: true, force: true }); } };
}

interface FakeAgent extends GoalAgentSnapshot { id: string; metadata: Record<string, unknown>; }
function setup(cadenceOptions: { cadence?: GoalCadenceOverrides; random?: () => number } = {}) {
  const agents = new Map<string, FakeAgent>();
  const timelines = new Map<string, Array<{ turnId: string | null; item: { type: string; text?: string; callId?: string; messageId?: string } }>>();
  const sends: Array<{ agentId: string; text: string; messageId: string }> = [];
  let sendFailure: Error | null = null;
  const api: GoalPaseoApi = {
    agents: {
      ref(agentId: string) {
        return {
          async refresh() { const r = agents.get(agentId); return r ? { agent: { ...r, metadata: { ...r.metadata } } } : null; },
          async send(text: string, options?: { messageId?: string }) { if (sendFailure) throw sendFailure; sends.push({ agentId, text, messageId: options?.messageId ?? "" }); },
          async setMetadata(patch: Record<string, unknown>) { const r = agents.get(agentId)!; for (const [k, v] of Object.entries(patch)) { if (v === null) delete r.metadata[k]; else r.metadata[k] = v; } },
          timeline: { async refetch() { return { entries: timelines.get(agentId) ?? [] }; } },
        };
      },
      async list(options: any) {
        if (options?.filter?.labels) return { entries: [], pageInfo: { hasMore: false } };
        return { entries: [...agents.values()].map(a => ({ agent: { ...a, metadata: { ...a.metadata } } })), pageInfo: { hasMore: false } };
      },
    },
  };
  agents.set("a", { id: "a", provider: "claude", model: "model-a", status: "idle", metadata: {}, labels: {}, backgroundWork: { count: 0 }, waitingOn: 0, localWaitingOn: 0, pendingPermissions: [] });
  const clock = createClock();
  let tx = new MetadataTransactionManager(api.agents);
  let nonce = 0;
  const gf = guardFixture();
  const make = () => new GoalEngine({ tx, paseo: api, clock, switchGuard: gf.guard, nonce: () => `n${++nonce}`, log: () => {}, continuationDelayMs: 1500, resumeWindowMs: 30_000, reconcileDebounceMs: 200, cadence: cadenceOptions.cadence, random: cadenceOptions.random ?? (() => 0) });
  let engine = make();
  const agent = () => agents.get("a")!;
  const goal = (): GoalDoc => parseGoalDoc(agent().metadata, "a")!;
  const setTimeline = (turnId: string, entries: Array<{ type: string; text?: string; callId?: string; messageId?: string }>) => timelines.set("a", entries.map(item => ({ turnId, item })));
  const turnAfter = async (turnId: string, outcome: { kind: string; error?: { message: string; code?: string }; reason?: string } = { kind: "completed" }, opts: { auto?: boolean; toolCall?: boolean; text?: string } = {}) => {
    const messageId = opts.auto ? `session-workbench:goal-continue:a:${turnId}` : undefined;
    setTimeline(turnId, [
      { type: "user_message", text: opts.text ?? "继续", ...(messageId ? { messageId } : {}) },
      ...(opts.toolCall ? [{ type: "tool_call", callId: `c-${turnId}` }] : []),
      { type: "assistant_message", text: "完成" },
    ]);
    await engine.onTurnAfter({ agent: { id: "a", provider: agent().provider }, turnId, outcome });
    await flush();
  };
  const emit = async () => {
    const a = agent();
    engine.onAgentUpdate({ kind: "upsert", agent: { ...a, metadata: { ...a.metadata } } });
    clock.advance(250);
    await flush();
  };
  const open = async (provider: string, reason: "create" | "resume" = "create") => {
    agent().provider = provider;
    engine.onOpenBefore({
      agentId: "a", provider, cwd: "/w", workspaceId: "ws", reason, purpose: "interactive", title: null,
      background: false, labels: {}, metadata: { ...agent().metadata },
      capabilities: { tools: true, disabledTools: [], appendSystemPrompt: true, mcpServers: false },
      appendSystemPrompt: [], tools: [], env: {}, mcpServers: {},
    } as any);
    await flush(10);
  };
  const cleanup = async () => { await engine.dispose(); await tx.dispose(); gf.cleanup(); };
  const restart = async () => {
    await engine.dispose();
    tx = new MetadataTransactionManager(api.agents);
    engine = make();
    await engine.startupScan();
    await flush();
  };
  const decision = () => decide({ doc: goal(), live: { status: agent().status, nextTurnPending: agent().nextTurnPending, waitingOn: agent().waitingOn, localWaitingOn: agent().localWaitingOn, backgroundWork: agent().backgroundWork ?? null, pendingPermissions: agent().pendingPermissions } }, clock.now());
  /** 派单145：在守卫空闲文件写入账号插件持久编号并让引擎补判一次基线（首次只记基线不当切换）。 */
  const baseline = async (id = "s0") => {
    gf.write({ active: false, phase: "idle", gateBlocked: false, pendingResumeAgentIds: [], txId: null, lastSwitch: { id, at: clock.now() } });
    await engine.startupScan();
    await flush();
  };
  const settleSwitch = async (id: string) => {
    gf.write({ active: false, phase: "idle", gateBlocked: false, pendingResumeAgentIds: [], txId: null, lastSwitch: { id, at: gf.clock.now() } });
    gf.clock.advance(1500 + 350);
    await flush();
  };
  return { agents, sends, api, clock, gf, get tx() { return tx; }, get engine() { return engine; }, agent, goal, setTimeline, turnAfter, emit, open, cleanup, restart, decision, baseline, settleSwitch, setSendFailure: (e: Error | null) => { sendFailure = e; }, setTimelineRaw: (entries: any[]) => timelines.set("a", entries) };
}
type F = ReturnType<typeof setup>;

/** 建立已完成一次正常回合且已续跑（同 turnId 幂等键已占用）的目标：R56 必须仍能在切换后接力。 */
async function continuedGoal(f: F, text = "切换后继续完成目标") {
  await f.engine.control({ agentId: "a", action: "set", text });
  await f.turnAfter("t1", { kind: "completed" }, { text: "真实用户初始要求" });
  assert.equal(f.sends.length, 1);
  assert.equal(f.goal().continuedTurnIds?.includes("t1"), true);
  f.sends.length = 0;
}

test("R56 空闲切 Provider：切换落定发送恰好一条含目标全文的接力；目标数据不变；同一 turnId 已续跑过也不被挡住", async () => {
  const f = setup();
  try {
    await continuedGoal(f);
    const before = f.goal();
    await f.open("dsh-managed");
    assert.equal(f.sends.length, 0, "延迟未到不发送");
    f.clock.advance(1500);
    await flush();
    assert.equal(f.sends.length, 1, "切换后空闲 → 恰好一条接力");
    assert.ok(f.sends[0]!.messageId.startsWith("session-workbench:goal-relay:"), "接力消息而非普通续跑");
    assert.ok(f.sends[0]!.text.includes("切换后继续完成目标"), "接力消息携带完整目标全文");
    const after = f.goal();
    assert.equal(after.text, before.text, "目标正文不变");
    assert.equal(after.active, true);
    assert.equal(after.paused ?? false, false);
    assert.equal(after.continuationCount, before.continuationCount + 1, "接力计入连续续跑次数");
    assert.equal(after.lastActiveProvider, "dsh-managed");
    assert.ok(["resuming", "running"].includes(f.decision().state), "接力意图等待生效中的展示为即将继续/运行；非已停受阻");
  } finally { await f.cleanup(); }
});

test("R56 模型切换（不重开会话）：会话状态更新识别 model 与 lastActiveModel 不同，同一流程恰一条接力；重复事件不重发", async () => {
  const f = setup();
  try {
    await continuedGoal(f, "模型切换后继续");
    assert.equal(f.goal().lastActiveModel, "model-a");
    f.agent().model = "model-b";
    await f.emit();
    assert.equal(f.sends.length, 1, "状态更新即识别模型切换并接力一次");
    assert.ok(f.sends[0]!.text.includes("模型切换后继续"));
    assert.ok(f.sends[0]!.messageId.startsWith("session-workbench:goal-relay:"));
    assert.equal(f.goal().lastActiveModel, "model-b");
    assert.equal(f.goal().continuationCount, 2);
    // 相同快照/重复状态事件不重发。
    await f.emit();
    f.agent().model = "model-b";
    await f.emit();
    assert.equal(f.sends.length, 1, "同一模型不变不重复接力");
    // 切回 model-a 是新的切换 → 新的一条接力。
    f.agent().model = "model-a";
    await f.emit();
    assert.equal(f.sends.length, 2, "再次真实切换模型可再接力一次");
    assert.equal(f.goal().continuationCount, 3);
  } finally { await f.cleanup(); }
});

test("R56 连续快速切换两次：只按最终 Provider 接力恰好一次，目标全文仍送达", async () => {
  const f = setup();
  try {
    await continuedGoal(f, "快速切换目标");
    await f.open("provider-b");
    await f.open("provider-c");
    f.clock.advance(1500);
    await flush();
    assert.equal(f.sends.length, 1, "两次切换只发一条");
    assert.ok(f.sends[0]!.text.includes("快速切换目标"));
    assert.equal(f.goal().lastActiveProvider, "provider-c", "按最终 Provider 记录与接力");
    f.clock.advance(60_000);
    await flush();
    assert.equal(f.sends.length, 1, "不再补发中间 Provider");
  } finally { await f.cleanup(); }
});

test("R56 等待子会话时切换：切换落定不发送；子会话结束后仍由本次切换接力一次", async () => {
  const f = setup();
  try {
    await continuedGoal(f, "等待子会话切换目标");
    f.agent().waitingOn = 1;
    await f.emit();
    assert.equal(f.sends.length, 0);
    f.agent().model = "model-b";
    await f.emit();
    assert.equal(f.sends.length, 0, "等待子会话期间不发");
    assert.equal(f.decision().state, "waiting");
    f.agent().waitingOn = 0;
    await f.emit();
    assert.equal(f.sends.length, 1, "子会话结束唤醒切换接力");
    assert.ok(f.sends[0]!.text.includes("等待子会话切换目标"));
  } finally { await f.cleanup(); }
});

test("R56 切换解除故障类受阻（额度/网络/Provider报错/发送失败/未送达）：空闲后接力一次并计数", async () => {
  const cases: Array<{ name: string; prep: (f: F) => Promise<void>; via: "provider" | "model" }> = [
    { name: "额度受阻后切 Provider", via: "provider", prep: async f => { await f.turnAfter("t1", { kind: "failed", error: { message: "insufficient quota", code: "insufficient_quota" } }); } },
    { name: "网络超时受阻后切模型", via: "model", prep: async f => { await f.turnAfter("t1", { kind: "failed", error: { message: "request timed out", code: "ETIMEDOUT" } }); } },
    { name: "Provider 报错受阻后切 Provider", via: "provider", prep: async f => { await f.turnAfter("t1", { kind: "failed", error: { message: "provider returned 500" } }); } },
    { name: "发送失败受阻后切模型", via: "model", prep: async f => { f.setSendFailure(new Error("send down")); await f.turnAfter("t1", { kind: "completed" }, { text: "用户回合正常完成" }); assert.equal(f.goal().obstruction?.reason, "send_failed"); f.setSendFailure(null); } },
  ];
  for (const c of cases) {
    const f = setup();
    try {
      await f.engine.control({ agentId: "a", action: "set", text: `故障切换-${c.name}` });
      await c.prep(f);
      assert.ok(f.goal().obstruction, `${c.name}: 切换前应有故障阻碍`);
      f.sends.length = 0;
      if (c.via === "provider") { await f.open("provider-new"); f.clock.advance(1500); await flush(); }
      else { f.agent().model = "model-new"; await f.emit(); }
      assert.equal(f.sends.length, 1, `${c.name}: 切换后空闲接力一条`);
      assert.ok(f.sends[0]!.text.includes(`故障切换-${c.name}`), `${c.name}: 校验目标全文`);
      assert.equal(f.goal().obstruction, undefined, `${c.name}: 故障类阻碍已清除`);
      assert.equal(f.goal().continuationCount, 1, `${c.name}: 接力计数+1`);
    } finally { await f.cleanup(); }
  }
});

test("R56 不解除暂停/用户手动停止/不可恢复/无进展：切换落定零接力，目标数据保留", async () => {
  const cases: Array<{ name: string; setupState: (f: F) => Promise<void>; check: (g: GoalDoc) => void }> = [
    { name: "手动暂停", setupState: async f => { await f.engine.control({ agentId: "a", action: "pause" }); }, check: g => { assert.equal(g.paused, true); assert.equal(g.text, "保护目标"); } },
    { name: "用户手动停止", setupState: async f => { await f.turnAfter("t1", { kind: "canceled", reason: "interrupted" }); }, check: g => { assert.equal(g.obstruction?.reason, "user_stopped"); } },
    { name: "不可恢复", setupState: async f => { const g = f.goal(); g.obstruction = { reason: "unrecoverable", since: BASE }; g.lastTurn = { turnId: "t30", outcome: "failed", at: BASE, message: "Invalid API key · Please run /login" }; f.agent().metadata[GOAL_METADATA_KEY] = g; }, check: g => { assert.equal(g.obstruction?.reason, "unrecoverable"); } },
    { name: "连续无进展", setupState: async f => { const g = f.goal(); g.obstruction = { reason: "no_progress", since: BASE }; g.noProgressCount = 3; f.agent().metadata[GOAL_METADATA_KEY] = g; }, check: g => { assert.equal(g.obstruction?.reason, "no_progress"); } },
  ];
  for (const c of cases) {
    const f = setup();
    try {
      await f.engine.control({ agentId: "a", action: "set", text: "保护目标" });
      await c.setupState(f);
      f.sends.length = 0;
      await f.open("provider-new"); f.clock.advance(1500); await flush();
      f.agent().model = "model-new"; await f.emit();
      assert.equal(f.sends.length, 0, `${c.name}: 切换后绝不接力`);
      c.check(f.goal());
    } finally { await f.cleanup(); }
  }
});

test("R56 切换后再次失败（R57改）：按临时错误转等待重试，不因同一轮切换立即重发；下一次真实切换才清故障并接力", async () => {
  const f = setup();
  try {
    await continuedGoal(f, "切换后再失败目标");
    f.agent().model = "model-b";
    await f.emit();
    assert.equal(f.sends.length, 1);
    // 模拟接力回合自动续跑开始并失败。
    await f.turnAfter("auto-1", { kind: "failed", error: { message: "provider crashed" } }, { auto: true });
    assert.equal(f.goal().obstruction?.reason, "turn_failed");
    assert.equal(f.sends.length, 1, "切换后再次失败不立即重发/不因同一轮切换再接力");
    assert.equal(f.decision().state, "waiting_retry", "R57 临时失败进入等待重试计划");
    assert.equal(f.goal().retryPlan?.reason, "turn_failed");
    await f.emit();
    assert.equal(f.sends.length, 1);
    // 下一次真实切换（模型再次变化）才清除故障并接力一次。
    f.agent().model = "model-c";
    await f.emit();
    assert.equal(f.sends.length, 2, "下一次真实切换解除受阻并接力");
    assert.equal(f.goal().obstruction, undefined);
  } finally { await f.cleanup(); }
});

test("R56 反复切换（R57改）：不限总次数，接力计入已续跑次数，每次真实切换仍继续发送一条", async () => {
  const f = setup();
  try {
    await f.engine.control({ agentId: "a", action: "set", text: "上限切换目标" });
    // 第一次切换（已用0→1）。
    f.agent().model = "m1"; await f.emit();
    assert.equal(f.sends.length, 1);
    assert.equal(f.goal().continuationCount, 1);
    // 模拟接力回合正常结束（有工具调用算进展）后第二次切换：先计数到2。
    await f.turnAfter("auto-1", { kind: "completed" }, { auto: true, toolCall: true });
    // 正常完成后引擎已发下一条普通续跑（计数2）；清掉发送记录再切模型。
    assert.equal(f.goal().continuationCount, 2);
    const sentBefore = f.sends.length;
    f.agent().model = "m2"; await f.emit();
    assert.equal(f.sends.length, sentBefore + 1, "R57 无总次数上限：第二次切换继续接力一条");
    assert.equal(f.goal().continuationCount, 3);
    assert.equal(f.goal().obstruction, undefined);
  } finally { await f.cleanup(); }
});

test("R56 账号切号守卫由忙转落定：切号期间 canceled/failed 不当成用户停止或受阻；落定后空闲接力一次", async () => {
  for (const outcome of [{ kind: "canceled", reason: "interrupted" }, { kind: "failed", error: { message: "provider crashed" } }] as const) {
    const f = setup();
    try {
      f.agent().provider = "antigravity";
      await f.engine.control({ agentId: "a", action: "set", text: "切号延续目标" });
      await f.baseline("s0");
      assert.equal(f.goal().lastSwitchId, "s0", "首次见到 lastSwitch 只记基线");
      assert.equal(f.sends.length, 0);
      f.gf.write({ active: true, phase: "switching", gateBlocked: true });
      await f.turnAfter("t1", outcome);
      assert.equal(f.goal().obstruction, undefined, "切号进行中的中断先不落阻碍");
      assert.equal(f.sends.length, 0);
      assert.equal(f.decision().state === "resuming" || f.decision().state === "running", false, "切号期间不发不判即将继续");
      // 落定：守卫转 idle 且持久编号 s0→s1（确有一次成功切号）。
      await f.settleSwitch("s1");
      assert.equal(f.goal().obstruction, undefined, "切号造成的中断不算停止或故障");
      assert.equal(f.sends.length, 1, "切号落定空闲 → 恰好一条接力");
      assert.ok(f.sends[0]!.text.includes("切号延续目标"));
      assert.equal(f.goal().continuationCount, 1, "接力计入续跑次数");
      assert.equal(f.goal().lastSwitchId, "s1", "已处理的切号编号持久化");
      assert.ok(!f.sends[0]!.messageId.startsWith("session-workbench:goal-exit"));
    } finally { await f.cleanup(); }
  }
});

// 派单146-S S-1：新版目标文档尚无 lastSwitchId（或守卫文件重建）时，首次见到编号必须按事实时间区分“新的真实切号”与“升级前历史编号”。
test("146-S/S1-① 从无编号到运行中首次切号：取消被识别为切号中断而非用户停止，落定清阻碍并接力一次", async () => {
  const f = setup();
  try {
    f.agent().provider = "antigravity";
    await f.engine.control({ agentId: "a", action: "set", text: "首次切号运行中目标全文" });
    assert.equal(f.goal().lastSwitchId, undefined);
    f.gf.write({ active: true, phase: "switching", gateBlocked: true });
    await f.turnAfter("t1", { kind: "canceled", reason: "interrupted" });
    assert.equal(f.goal().lastTurn?.interruptedBySwitch, true, "切号忙时先记为切号中断");
    assert.equal(f.goal().obstruction, undefined);
    f.gf.clock.advance(500); // 事务完成晚于回合结束事件
    await f.settleSwitch("tx-first-running");
    assert.equal(f.goal().lastSwitchId, "tx-first-running", "首次见到的较新编号按真实切号记录");
    assert.equal(f.goal().lastTurn?.interruptedBySwitch, true, "真实切号不撤掉 interruptedBySwitch");
    assert.equal(f.goal().obstruction, undefined, "切号造成的中断不算用户停止或故障");
    assert.equal(f.sends.length, 1, "首次真实切号落定空闲 → 恰好一条接力");
    assert.ok(f.sends[0]!.messageId.startsWith("session-workbench:goal-relay:"));
    assert.ok(f.sends[0]!.text.includes("<session-goal>\n首次切号运行中目标全文\n</session-goal>"));
    assert.equal(f.goal().continuationCount, 1);
    await f.emit();
    assert.equal(f.sends.length, 1, "同编号重复事件不重复接力");
  } finally { await f.cleanup(); }
});

test("146-S/S1-② 从无编号到额度失败受阻后首次切号：清额度阻碍并接力一次", async () => {
  const f = setup();
  try {
    f.agent().provider = "antigravity";
    await f.engine.control({ agentId: "a", action: "set", text: "首次切号解除额度受阻全文" });
    await f.turnAfter("t1", { kind: "failed", error: { message: "insufficient quota", code: "insufficient_quota" } });
    assert.equal(f.goal().obstruction?.reason, "quota_wait");
    assert.equal(f.goal().lastSwitchId, undefined);
    assert.equal(f.sends.length, 0, "受阻不自动重试");
    f.gf.clock.advance(700);
    await f.settleSwitch("tx-first-after-quota");
    await f.emit();
    assert.equal(f.goal().lastSwitchId, "tx-first-after-quota");
    assert.equal(f.goal().obstruction, undefined, "首次真实切号清故障类受阻");
    assert.equal(f.sends.length, 1, "解除后空闲恰好一条接力");
    assert.ok(f.sends[0]!.messageId.startsWith("session-workbench:goal-relay:"));
    assert.ok(f.sends[0]!.text.includes("<session-goal>\n首次切号解除额度受阻全文\n</session-goal>"));
    assert.equal(f.goal().continuationCount, 1);
    assert.equal(f.goal().lastTurn?.interruptedBySwitch, true, "失败回合标记为切号中断");
  } finally { await f.cleanup(); }
});

test("146-S/S1-③ 升级后首次读到早于最近回合/受阻的历史编号：只记基线，不接力不清阻碍", async () => {
  const f = setup();
  try {
    f.agent().provider = "antigravity";
    await f.engine.control({ agentId: "a", action: "set", text: "升级前历史编号目标" });
    await f.turnAfter("t1", { kind: "failed", error: { message: "insufficient quota", code: "insufficient_quota" } });
    assert.equal(f.goal().obstruction?.reason, "quota_wait");
    const at = f.goal().lastTurn!.at;
    f.gf.write({ active: false, phase: "idle", gateBlocked: false, pendingResumeAgentIds: [], txId: null, lastSwitch: { id: "old-history", at: at - 1000 } });
    await f.emit();
    assert.equal(f.goal().lastSwitchId, "old-history", "历史编号记作基线");
    assert.equal(f.goal().obstruction?.reason, "quota_wait", "历史切号不清当前受阻");
    assert.equal(f.sends.length, 0, "历史编号不接力不计数");
    assert.equal(f.goal().continuationCount, 0);
    // 重启再次读到同一历史编号也不得补发。
    await f.restart();
    await flush();
    assert.equal(f.goal().lastSwitchId, "old-history");
    assert.equal(f.goal().obstruction?.reason, "quota_wait");
    assert.equal(f.sends.length, 0);
  } finally { await f.cleanup(); }
});

test("146-S/S1-④ 空闲正常结束后首次切号：原普通续跑保留，本次切换另发且只发一条接力", async () => {
  const f = setup();
  try {
    f.agent().provider = "antigravity";
    await f.engine.control({ agentId: "a", action: "set", text: "空闲正常结束后首次切号目标" });
    await f.turnAfter("t1", { kind: "completed" }, { text: "真实用户正常结束" });
    assert.equal(f.sends.length, 1, "正常结束先有且仅有一条普通续跑");
    assert.ok(f.sends[0]!.text.startsWith("【目标模式续跑 1】"));
    assert.equal(f.goal().continuationCount, 1);
    f.sends.length = 0;
    f.gf.clock.advance(600);
    await f.settleSwitch("tx-first-after-idle-complete");
    await f.emit();
    assert.equal(f.goal().lastSwitchId, "tx-first-after-idle-complete");
    assert.equal(f.goal().obstruction, undefined);
    assert.equal(f.sends.length, 1, "首次真实切号只追加一条接力，不重发普通续跑");
    assert.ok(f.sends[0]!.messageId.startsWith("session-workbench:goal-relay:"));
    assert.ok(f.sends[0]!.text.includes("<session-goal>\n空闲正常结束后首次切号目标\n</session-goal>"));
    assert.equal(f.goal().continuationCount, 2, "已有 1 次普通续跑 + 本次切换 1 次");
    await f.emit();
    assert.equal(f.sends.length, 1, "重复事件不重发");
  } finally { await f.cleanup(); }
});

test("146-S/S1-⑤ 重启后补判：无 lastSwitchId 的切号中断 + 已落定较新编号，重启只接力一次", async () => {
  const f = setup();
  try {
    f.agent().provider = "antigravity";
    await f.engine.control({ agentId: "a", action: "set", text: "首次切号重启补判目标全文" });
    f.gf.write({ active: true, phase: "switching", gateBlocked: true });
    await f.turnAfter("t1", { kind: "canceled", reason: "interrupted" });
    assert.equal(f.goal().lastTurn?.interruptedBySwitch, true);
    const at = f.goal().lastTurn!.at;
    // 引擎未观察到落定即重启：守卫文件已经空闲且持久编号晚于回合结束时间。
    f.gf.write({ active: false, phase: "idle", gateBlocked: false, pendingResumeAgentIds: [], txId: null, lastSwitch: { id: "tx-first-after-restart", at: at + 800 } });
    await f.restart();
    await flush();
    assert.equal(f.goal().lastSwitchId, "tx-first-after-restart", "重启补判首次较新编号");
    assert.equal(f.goal().obstruction, undefined);
    assert.equal(f.goal().lastTurn?.interruptedBySwitch, true);
    assert.equal(f.sends.length, 1, "重启补判只接力一条");
    assert.ok(f.sends[0]!.text.includes("<session-goal>\n首次切号重启补判目标全文\n</session-goal>"));
    assert.equal(f.goal().continuationCount, 1);
    await f.restart();
    await flush();
    assert.equal(f.sends.length, 1, "再次重启同编号不重发");
  } finally { await f.cleanup(); }
});

test("146-S/S1-⑥ 手动暂停下首次较新编号：记录已处理但保持暂停、零接力零计数", async () => {
  const f = setup();
  try {
    f.agent().provider = "antigravity";
    await f.engine.control({ agentId: "a", action: "set", text: "暂停下首次切号不接力" });
    await f.turnAfter("t1", { kind: "completed" }, { text: "正常结束" });
    assert.equal(f.sends.length, 1);
    f.sends.length = 0;
    await f.engine.control({ agentId: "a", action: "pause" });
    assert.equal(f.goal().paused, true);
    const count = f.goal().continuationCount;
    f.gf.clock.advance(900);
    await f.settleSwitch("tx-paused-first");
    await f.emit();
    assert.equal(f.goal().lastSwitchId, "tx-paused-first", "已处理的较新编号仍记录");
    assert.equal(f.goal().paused, true, "暂停保持");
    assert.equal(f.goal().obstruction, undefined);
    assert.equal(f.sends.length, 0, "暂停不因首次切号解除，零接力");
    assert.equal(f.goal().continuationCount, count, "不计数");
  } finally { await f.cleanup(); }
});

test("R56 切号落定时账号插件已续上（running/nextTurnPending）：零重复发送，胶囊显示运行中；该回合完成后正常流程继续", async () => {
  const f = setup();
  try {
    f.agent().provider = "antigravity";
    await f.engine.control({ agentId: "a", action: "set", text: "账号插件已续上目标" });
    await f.baseline("s0");
    f.gf.write({ active: true, phase: "switching", gateBlocked: true });
    await f.turnAfter("t1", { kind: "canceled", reason: "interrupted" });
    f.agent().status = "running";
    await f.settleSwitch("s1");
    assert.equal(f.sends.length, 0, "已在跑 → 引擎零重复发送");
    assert.equal(f.decision().state, "running");
    assert.equal(f.goal().lastSwitchId, "s1");
    // 插件自己的回合正常结束（真实用户/外部插件续上的回合 completed）→ 正常流程可续跑一次。
    f.agent().status = "idle";
    await f.turnAfter("acct-turn", { kind: "completed" }, { auto: true, toolCall: true, text: "账号插件续上的回合" });
    assert.equal(f.sends.length, 1, "正常结束后按正常流程续跑一次");
    assert.ok(f.sends[0]!.text.includes("账号插件已续上目标"));
  } finally { await f.cleanup(); }
});

test("R56 自动切号解除额度受阻：守卫 quota_wait 落盘受阻 → 真实切号 switching→idle 落定清除并接力；单纯额度恢复 idle 不算切换", async () => {
  const f = setup();
  try {
    f.agent().provider = "antigravity";
    await f.engine.control({ agentId: "a", action: "set", text: "额度切号恢复目标" });
    await f.baseline("s0");
    f.agent().status = "error";
    f.gf.write({ active: false, phase: "idle", gateBlocked: false, pendingResumeAgentIds: [], txId: null, quotaWaiting: false, updatedAt: f.gf.clock.now() });
    await f.turnAfter("t1", { kind: "failed", error: { message: "quota exhausted", code: "insufficient_quota" } });
    // 模拟全账号耗尽守卫：quotaWaiting true + pendingResume。
    f.gf.write({ active: false, phase: "idle", gateBlocked: false, pendingResumeAgentIds: ["a"], txId: null, quotaWaiting: true });
    f.emit; // 让 watcher/下一次状态观察落盘
    f.agent().status = "error";
    await f.emit();
    // 等守卫轮询发现 quota_wait（即使尚未发现，failed 分类已是 quota_wait）。
    assert.equal(f.goal().obstruction?.reason, "quota_wait");
    f.sends.length = 0;
    // 实际切号事务进行中：switching。
    f.gf.write({ active: true, phase: "switching", gateBlocked: true, pendingResumeAgentIds: ["a"], quotaWaiting: false });
    f.gf.clock.advance(1500);
    await flush();
    assert.equal(f.sends.length, 0, "切号进行中绝不发");
    // 切号落定 → idle，新账号可用，状态恢复 idle（模拟宿主处理完新会话）。
    f.agent().status = "idle";
    f.gf.write({ active: false, phase: "idle", gateBlocked: false, pendingResumeAgentIds: [], txId: null, quotaWaiting: false, lastSwitch: { id: "s1", at: f.gf.clock.now() } });
    f.gf.clock.advance(1500 + 350);
    await flush();
    assert.equal(f.goal().obstruction, undefined, "切号落定清除额度受阻");
    assert.equal(f.sends.length, 1, "切号落定空闲接力一条");
    assert.ok(f.sends[0]!.text.includes("额度切号恢复目标"));
    assert.equal(f.goal().lastSwitchId, "s1");
  } finally { await f.cleanup(); }
  // 规则7：全账号额度耗尽没有切成（quota_wait→idle 直接恢复）不算切换，保持受阻不接力。
  const g = setup();
  try {
    g.agent().provider = "antigravity";
    await g.engine.control({ agentId: "a", action: "set", text: "全耗尽未切目标" });
    await g.baseline("s0");
    g.agent().status = "error";
    g.gf.write({ active: false, phase: "idle", gateBlocked: false, pendingResumeAgentIds: ["a"], txId: null, quotaWaiting: true, lastSwitch: { id: "s0", at: g.gf.clock.now() } });
    await g.turnAfter("t1", { kind: "failed", error: { message: "quota exhausted", code: "insufficient_quota" } });
    assert.equal(g.goal().obstruction?.reason, "quota_wait");
    g.sends.length = 0;
    g.agent().status = "idle";
    g.gf.write({ active: false, phase: "idle", gateBlocked: false, pendingResumeAgentIds: [], txId: null, quotaWaiting: false, lastSwitch: { id: "s0", at: g.gf.clock.now() } });
    g.gf.clock.advance(60_000);
    await flush();
    assert.equal(g.sends.length, 0, "额度恢复但未发生切号：不算切换，不自动续跑");
    assert.equal(g.goal().obstruction?.reason, "quota_wait");
    assert.equal(g.goal().lastSwitchId, "s0");
  } finally { await g.cleanup(); }
});

test("派单145-B4（R57改）旧版账号插件无 lastSwitch：仅 switching→idle 不算切号/零接力；取消已停，失败按临时错误等待重试", async () => {
  for (const outcome of [
    { kind: "canceled", reason: "interrupted" },
    { kind: "failed", error: { message: "provider crashed" } },
  ] as const) {
    const f = setup();
    try {
      f.agent().provider = "antigravity";
      await f.engine.control({ agentId: "a", action: "set", text: "旧写入器目标" });
      f.gf.write({ active: true, phase: "switching", gateBlocked: true });
      await f.turnAfter("t1", outcome);
      assert.equal(f.sends.length, 0);
      // 旧写入器落定：仍写合法 idle 文件，但没有 lastSwitch 字段。
      f.gf.write({ active: false, phase: "idle", gateBlocked: false, pendingResumeAgentIds: [], txId: null });
      f.gf.clock.advance(1500 + 350);
      await flush();
      assert.equal(f.goal().lastSwitchId, undefined, "无字段不记编号");
      assert.equal(f.sends.length, 0, "旧写入器：不识别为切号，绝不自动接力");
      assert.equal(f.goal().obstruction?.reason, outcome.kind === "canceled" ? "user_stopped" : "turn_failed", "未确认的切换中断按真实回合结果落盘等用户");
      assert.equal(f.decision().state, outcome.kind === "canceled" ? "stopped" : "waiting_retry");
      if (outcome.kind === "failed") {
        assert.equal(f.goal().retryPlan?.mode, "transient");
        assert.equal(f.goal().obstruction?.reason, "turn_failed");
      }
      assert.equal(f.goal().continuationCount, 0);
    } finally { await f.cleanup(); }
  }
});

test("派单145-B2/B5/B6 基线不接力；守卫忙时忽略新编号且不写文档；空闲后仅处理一次、重复事件与重启不重发", async () => {
  const f = setup();
  try {
    f.agent().provider = "antigravity";
    await f.engine.control({ agentId: "a", action: "set", text: "持久编号基线目标" });
    const before = f.goal();
    await f.baseline("s1");
    assert.equal(f.goal().lastSwitchId, "s1", "首次见到只记基线");
    assert.equal(f.goal().text, before.text);
    assert.equal(f.goal().active, true);
    assert.equal(f.goal().paused ?? false, false);
    assert.equal(f.goal().continuationCount, 0, "基线不计数");
    assert.equal(f.sends.length, 0, "基线不接力");
    // 守卫忙期间文件已写出新编号 s2：零发送、不更新目标基线。
    f.gf.write({ active: true, phase: "switching", gateBlocked: true, lastSwitch: { id: "s2", at: f.gf.clock.now() } });
    await f.emit();
    const agent = f.agent();
    f.agents.get("a")!.metadata = { ...agent.metadata };
    await f.emit();
    assert.equal(f.goal().lastSwitchId, "s1", "守卫忙时不处理新编号");
    assert.equal(f.sends.length, 0);
    assert.ok(f.gf.guard.isBusy("antigravity", "a"));
    // 空闲：编号 s2 与持久基线不同 → 处理一次。
    await f.settleSwitch("s2");
    assert.equal(f.goal().lastSwitchId, "s2");
    assert.equal(f.sends.length, 1, "编号变化且空闲 → 恰好一次接力");
    assert.ok(f.sends[0]!.messageId.startsWith("session-workbench:goal-relay:"));
    assert.ok(f.sends[0]!.text.includes("持久编号基线目标"));
    assert.equal(f.goal().continuationCount, 1);
    // 同一编号重复状态更新不重发。
    await f.emit();
    await f.emit();
    assert.equal(f.sends.length, 1, "同一编号不重复接力");
    // 重启后同编号仍不重发。
    await f.restart();
    await flush();
    assert.equal(f.goal().lastSwitchId, "s2");
    assert.equal(f.sends.length, 1, "重启后同编号不重发");
  } finally { await f.cleanup(); }
});

test("派单145-B7/B8 重启后补判新编号：故障受阻清一次并接力；手动暂停/手动停止/上限/无进展不解除；快速多次按最终编号一次", async () => {
  // 故障受阻（额度）：重启后守卫早已空闲且编号 s1→s2，补判切号并接力一条。
  const a = setup();
  try {
    a.agent().provider = "antigravity";
    await a.engine.control({ agentId: "a", action: "set", text: "重启补判目标全文" });
    await a.baseline("s1");
    await a.turnAfter("t1", { kind: "failed", error: { message: "insufficient quota", code: "insufficient_quota" } });
    assert.equal(a.goal().obstruction?.reason, "quota_wait");
    assert.equal(a.sends.length, 0);
    a.gf.write({ active: false, phase: "idle", gateBlocked: false, pendingResumeAgentIds: [], txId: null, lastSwitch: { id: "s2", at: a.gf.clock.now() } });
    await a.restart();
    await flush();
    assert.equal(a.goal().lastSwitchId, "s2", "重启后补判并持久记录新编号");
    assert.equal(a.goal().obstruction, undefined, "故障受阻由真实切号解除");
    assert.equal(a.sends.length, 1, "重启补判归档后空闲接力一条");
    assert.ok(a.sends[0]!.messageId.startsWith("session-workbench:goal-relay:"));
    assert.ok(a.sends[0]!.text.includes("<session-goal>\n重启补判目标全文\n</session-goal>"));
    assert.equal(a.goal().continuationCount, 1);
  } finally { await a.cleanup(); }
  // 暂停/手动停止/上限/无进展：编号更新记录已处理，但一律零接力且终态保留。
  for (const kind of ["paused", "user_stopped", "no_progress"] as const) {
    const f = setup();
    try {
      f.agent().provider = "antigravity";
      await f.engine.control({ agentId: "a", action: "set", text: `不解除-${kind}` });
      await f.baseline("s1");
      if (kind === "paused") await f.engine.control({ agentId: "a", action: "pause" });
      else if (kind === "user_stopped") await f.turnAfter("t1", { kind: "canceled", reason: "interrupted" });
      else {
        const g = f.goal();
        g.continuationCount = 1;
        g.obstruction = { reason: kind, since: BASE };
        g.lastTurn = { turnId: "t30", outcome: "completed", at: BASE };
        f.agents.get("a")!.metadata["session-workbench-goal"] = g;
      }
      await f.emit();
      f.gf.write({ active: false, phase: "idle", gateBlocked: false, pendingResumeAgentIds: [], txId: null, lastSwitch: { id: "s2", at: f.gf.clock.now() } });
      await f.restart();
      await flush();
      assert.equal(f.goal().lastSwitchId, "s2", `${kind}: 编号已记录为已处理`);
      assert.equal(f.sends.length, 0, `${kind}: 切号不解除，零接力`);
      if (kind === "paused") assert.equal(f.goal().paused, true);
      else assert.equal(f.goal().obstruction?.reason, kind);
      assert.equal(f.goal().continuationCount, kind === "no_progress" ? 1 : 0);
    } finally { await f.cleanup(); }
  }
  // 快速多次：未观察期间编号 s1→s2→s3，只按最终 s3 一次。
  const q = setup();
  try {
    q.agent().provider = "antigravity";
    await q.engine.control({ agentId: "a", action: "set", text: "快速多次切号目标" });
    await q.baseline("s1");
    q.gf.write({ active: false, phase: "idle", gateBlocked: false, pendingResumeAgentIds: [], txId: null, lastSwitch: { id: "s3", at: q.gf.clock.now() } });
    await q.restart();
    await flush();
    assert.equal(q.goal().lastSwitchId, "s3");
    assert.equal(q.sends.length, 1, "多个编号只按最终编号一条");
    assert.ok(q.sends[0]!.text.includes("快速多次切号目标"));
  } finally { await q.cleanup(); }
});

// ---- 派单150（设计四点六）：宿主 closed/error 只是实时状态，不是停止原因 ----
async function closedCompletedFixture() {
  const f = setup();
  f.agent().status = "closed";
  await f.engine.control({ agentId: "a", action: "set", text: "closed重启后续跑目标" });
  await f.turnAfter("t1", { kind: "completed" }, { text: "用户真实完成一轮" });
  return f;
}
test("150-A closed completed：稳定满10秒后重新读取才续跑1次；期间归档/运行/dispose 零发送", async () => {
  const f = await closedCompletedFixture();
  try {
    assert.equal(f.sends.length, 0, "closed 立即零发送");
    assert.equal(f.goal().obstruction, undefined, "closed 不落盘阻碍");
    assert.equal(f.goal().continuationCount, 0);
    f.emit(); f.emit(); f.clock.advance(9_000); await flush();
    assert.equal(f.sends.length, 0, "稳定期内任何触发不发送");
    assert.equal(f.clock.pending() > 0, true, "单一稳定期定时器在位");
    f.clock.advance(GOAL_CLOSED_STABLE_MS - 9_000); await flush();
    assert.equal(f.sends.length, 1, "满10秒仍closed/completed未归档 → 恰好1次");
    assert.ok(f.sends[0]!.text.includes("closed重启后续跑目标"));
    assert.equal(f.goal().continuationCount, 1);
    f.clock.advance(60_000); await flush();
    assert.equal(f.sends.length, 1, "长期观察无重复");
  } finally { await f.cleanup(); }
  for (const action of ["archive", "running", "dispose"] as const) {
    const g = await closedCompletedFixture();
    try {
      g.clock.advance(5_000); await flush();
      if (action === "archive") { (g.agent() as any).archivedAt = g.clock.now(); g.emit(); }
      if (action === "running") { g.agent().status = "running"; g.emit(); }
      if (action === "dispose") { await g.engine.dispose(); assert.equal(g.clock.pending(), 0, "dispose取消稳定期定时器"); }
      g.clock.advance(60_000); await flush();
      assert.equal(g.sends.length, 0, `稳定期内 ${action} → 零发送`);
    } finally { await g.cleanup(); }
  }
});

test("150-B closed×{failed,canceled,暂停,上限,无进展,等本机/远端子会话}：均不续跑", async () => {
  const f = setup();
  try {
    await f.engine.control({ agentId: "a", action: "set", text: "closed表驱动" });
    for (const outcome of ["failed", "canceled"] as const) {
      f.agent().status = "closed"; f.agent().metadata = {};
      await f.engine.control({ agentId: "a", action: "set", text: `closed-${outcome}` });
      await f.turnAfter(`t-${outcome}`, { kind: outcome });
      if (outcome === "failed") {
        assert.equal(f.goal().obstruction?.reason, "turn_failed");
        assert.equal(f.goal().retryPlan?.mode, "transient");
        assert.equal(f.decision().state, "waiting_retry");
        f.clock.advance(1_000); await flush();
        assert.equal(f.sends.length, 0, "closed 临时失败未到计划点零发送");
      } else {
        f.clock.advance(60_000); await flush();
        assert.equal(f.sends.length, 0, "closed canceled 零发送");
        assert.equal(f.goal().obstruction?.reason, "user_stopped");
      }
    }
    for (const mode of ["paused", "no_progress", "local", "remote"] as const) {
      f.agent().status = "closed"; f.agent().metadata = {}; f.agent().waitingOn = mode === "remote" ? 1 : 0; f.agent().localWaitingOn = mode === "local" ? 1 : 0;
      await f.engine.control({ agentId: "a", action: "set", text: `closed-${mode}` });
      if (mode === "paused") await f.engine.control({ agentId: "a", action: "pause" });
      const d0 = f.goal();
      f.agent().metadata[GOAL_METADATA_KEY] = {
        ...d0,
        ...(mode === "no_progress" ? { obstruction: { reason: "no_progress", since: f.clock.now() } } : {}),
        ...(mode === "remote" ? { remoteWait: { hosts: [{ serverId: "srv-r", label: "r", connectedAt: new Date(f.clock.now()).toISOString() }], offline: [] } } : {}),
        ...(mode !== "paused" ? { paused: undefined } : {}),
        lastTurn: { turnId: `t-${mode}`, outcome: "completed", at: f.clock.now() - 1 },
      };
      await f.api.agents.ref("a").refresh();
      await f.emit();
      f.clock.advance(60_000); await flush();
      assert.equal(f.sends.length, 0, `closed ${mode} 零发送`);
      if (mode === "paused" || mode === "no_progress") assert.equal(f.goal().paused === true || f.goal().obstruction?.reason === mode, true);
      else assert.equal(f.decision().state, "waiting", `closed ${mode} 等待事实保留`);
    }
  } finally { await f.cleanup(); }
});

test("150-C 已归档任何触发零发送、不被取消归档；error 有切换资格恰好接力1次、无资格零发送且不落盘", async () => {
  const f = setup();
  try {
    f.agent().provider = "antigravity";
    await f.engine.control({ agentId: "a", action: "set", text: "归档保护与错误接力目标" });
    await f.baseline("s0");
    f.agent().status = "error";
    await f.turnAfter("t1", { kind: "failed", error: { message: "provider returned 500" } });
    assert.equal(f.goal().obstruction?.reason, "turn_failed", JSON.stringify({ goal: f.goal(), raw: f.agent().metadata }));
    assert.equal(f.sends.length, 0, "error 无资格零发送");
    f.agent().provider = "dsh-managed"; // 真实 Provider 切换授予接力资格；实时 error 不得挡掉
    await f.emit();
    assert.equal(f.sends.length, 1, "error + 切换资格恰好接力一次");
    assert.ok(f.sends[0]!.text.includes("归档保护与错误接力目标"));
    assert.equal(f.goal().continuationCount, 1);
    await f.emit(); f.clock.advance(30_000); await flush();
    assert.equal(f.sends.length, 1, "资格一次消费不重发");
    (f.agent() as any).archivedAt = f.clock.now();
    const before = { ...f.agent() };
    await f.emit();
    await f.engine.startupScan(); await f.engine.control({ agentId: "a", action: "resume" }); await f.turnAfter("t2", { kind: "completed" }); await flush();
    f.clock.advance(60_000); await flush();
    assert.equal(f.sends.length, 1, "归档后 open/update/resume/startup/turn 任意触发零新增发送");
    assert.equal((f.agent() as any).archivedAt, (before as any).archivedAt, "归档标记原样保留，绝不被发送取消归档");
  } finally { await f.cleanup(); }
});

test("150-D 旧快照阻碍写入不覆盖新 turn_failed；旧文档 agent_closed/agent_error 兼容不再落盘", async () => {
  const f = setup();
  try {
    await f.engine.control({ agentId: "a", action: "set", text: "旧快照CAS" });
    const old = f.goal();
    const current: GoalDoc = { ...old, lastTurn: { turnId: "t-new", outcome: "failed", at: f.clock.now(), message: "new failure" }, updatedAt: f.clock.now() + 1 };
    f.agent().metadata[GOAL_METADATA_KEY] = { ...current, obstruction: { reason: "turn_failed", since: f.clock.now(), detail: "new failure" } };
    const wrote = await (f.engine as any).writeObstruction("a", { reason: "agent_error", since: old.updatedAt }, old);
    assert.equal(wrote, null, "旧快照不得覆盖期间落盘的更具体原因");
    assert.equal(f.goal().obstruction?.reason, "turn_failed");
    for (const legacy of ["agent_closed", "agent_error"] as const) {
      const raw = { ...old, obstruction: { reason: legacy, since: f.clock.now() }, lastTurn: { turnId: "tx", outcome: "failed", at: f.clock.now() } };
      assert.equal(parseGoalDoc({ [GOAL_METADATA_KEY]: raw }, "a")?.obstruction, undefined, `旧 ${legacy} 解析兼容且丢弃`);
      assert.equal(parseGoalDoc({ [GOAL_METADATA_KEY]: raw }, "a")?.text, "旧快照CAS", "旧文档其余字段完整");
    }
  } finally { await f.cleanup(); }
});

test("150-E 固定种子随机序列：closed 只有 completed 且持续稳定满期才续跑，其余状态恒零发送", async () => {
  let seed = 0x1505eed;
  const rnd = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 0x100000000; };
  const outcomes = ["completed", "failed", "canceled", "unknown"] as const;
  for (let i = 0; i < 80; i++) {
    const outcome = outcomes[Math.floor(rnd() * outcomes.length)]!;
    const status = rnd() < 0.8 ? "closed" : "idle";
    const paused = rnd() < 0.2;
    const f = setup();
    try {
      f.agent().status = status;
      await f.engine.control({ agentId: "a", action: "set", text: `随机-${i}-${outcome}` });
      if (paused) await f.engine.control({ agentId: "a", action: "pause" });
      if (outcome === "unknown") { f.agent().metadata[GOAL_METADATA_KEY] = { ...f.goal(), paused: paused || undefined, lastTurn: undefined }; }
      else await f.turnAfter("t1", { kind: outcome });
      f.clock.advance(Math.floor(rnd() * 12_000)); await flush();
      f.clock.advance(40_000); await flush();
      const expected = (status === "idle" || status === "closed") && outcome === "completed" && !paused ? 1 : 0;
      assert.equal(f.sends.length, expected, `seed case#${i} ${status}/${outcome}/paused=${paused} goal=${JSON.stringify(f.goal())} raw=${JSON.stringify(f.agent().metadata[GOAL_METADATA_KEY])} rawStatus=${f.agent().status} pending=${f.clock.pending()} sends=${JSON.stringify(f.sends)}`);
      if (f.sends.length) assert.ok(f.sends[0]!.text.includes(`随机-${i}-${outcome}`));
    } finally { await f.cleanup(); }
  }
});

// ---- 派单151 / R57：守卫限额重分类、切号作废重试计划并只接力一次 ----
const R57_GUARD_CADENCE: GoalCadenceOverrides = { transientBackoffMs: [1_000, 2_000], transientSteadyMs: 3_000, transientWindowMs: 60_000, quotaUnknownIntervalMs: 5_000, quotaUnknownWindowMs: 60_000, quotaResetBaseDelayMs: 1_000, quotaResetMaxDelayMs: 2_000, jitterMaxMs: 0, frequencyLimit: 100 };
test("R57-G1 守卫转 quota_wait：已有普通 turn_failed 阻碍按限额重新分类为额度等待，保留失败串次数/首次时间，不重复加失败", async () => {
  const f = setup({ cadence: R57_GUARD_CADENCE, random: () => 0 });
  try {
    f.agent().provider = "antigravity";
    await f.engine.control({ agentId: "a", action: "set", text: "R57 守卫限额重分类" });
    await f.baseline("s0");
    f.gf.clock.advance(f.clock.now() - f.gf.clock.now());
    await f.turnAfter("t1", { kind: "failed", error: { message: "provider returned 500" } });
    assert.equal(f.goal().obstruction?.reason, "turn_failed");
    assert.equal(f.goal().retryPlan?.mode, "transient");
    assert.equal(f.goal().failureStreak?.count, 1);
    const firstFailureAt = f.goal().retryPlan!.firstFailureAt;
    // 外部账号插件守卫转 quota_wait（文件仍合法心跳）；全局 observe 触发 reconcile，旧阻碍应重分类。
    f.gf.write({ active: false, phase: "idle", gateBlocked: false, allowedAgentIds: [], pendingResumeAgentIds: ["a"], txId: null, quotaWaiting: true, lastSwitch: { id: "s0", at: f.gf.clock.now() } });
    f.gf.clock.advance(1_500);
    await flush(60);
    const g = f.goal();
    assert.equal(g.obstruction?.reason, "quota_wait", "普通失败阻碍按限额重新分类");
    assert.equal(g.retryPlan?.reason, "quota_wait");
    assert.equal(g.retryPlan?.mode, "quota_unknown");
    assert.equal(g.retryPlan?.failures, 1, "只是重新分类同一失败，不重复增加失败次数");
    assert.equal(g.retryPlan?.firstFailureAt, firstFailureAt);
    assert.equal(f.decision().state, "waiting_retry");
    assert.ok(f.decision().text.startsWith("额度已用完 · "));
    assert.equal(f.sends.length, 0, "守卫 quota_wait 期间绝不发送");
  } finally { await f.cleanup(); }
});

test("R57-G2 切号成功：作废原重试计划并立即接力恰好一次，旧计划到点/长期不再发送", async () => {
  const f = setup({ cadence: R57_GUARD_CADENCE, random: () => 0 });
  try {
    f.agent().provider = "antigravity";
    await f.engine.control({ agentId: "a", action: "set", text: "R57 切号作废重试计划" });
    await f.baseline("s0");
    await f.turnAfter("t1", { kind: "failed", error: { message: "socket hang up" } });
    const oldPlan = f.goal().retryPlan!;
    assert.equal(oldPlan.reason, "network_timeout");
    assert.equal(f.sends.length, 0);
    // 真实账号插件成功切换写出新 lastSwitch.id；全局守卫观察落定驱动引擎。
    f.gf.write({ active: false, phase: "idle", gateBlocked: false, allowedAgentIds: [], pendingResumeAgentIds: [], txId: "tx-ok", quotaWaiting: false, lastSwitch: { id: "s1", at: f.gf.clock.now() } });
    f.gf.clock.advance(1_500 + 350);
    await flush(80);
    assert.equal(f.sends.length, 1, "切号成功立即接力一次");
    assert.ok(f.sends[0]!.messageId.startsWith("session-workbench:goal-relay:"), "走切换接力而非重试计划");
    assert.ok(f.sends[0]!.text.includes("R57 切号作废重试计划"));
    assert.equal(f.goal().retryPlan, undefined, "原计划已作废");
    assert.equal(f.goal().lastSwitchId, "s1");
    const sentAt = f.clock.now();
    f.clock.advance(Math.max(60_000, oldPlan.at - sentAt + 10_000));
    await flush(80);
    assert.equal(f.sends.length, 1, "旧计划到点及长期均不再重发，切换接力只一次");
  } finally { await f.cleanup(); }
});
