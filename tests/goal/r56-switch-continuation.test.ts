import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { GoalEngine, parseGoalDoc, type GoalPaseoApi, type GoalAgentSnapshot } from "../../server/goal/engine.ts";
import { createSwitchGuard } from "../../server/goal/switch-guard.ts";
import { MetadataTransactionManager } from "../../server/metadata-tx.ts";
import { GOAL_METADATA_KEY, type GoalDoc } from "../../shared/goal/contracts.ts";
import { decide } from "../../shared/goal/runtime.ts";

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
function setup() {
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
  const tx = new MetadataTransactionManager(api.agents);
  let nonce = 0;
  const gf = guardFixture();
  const engine = new GoalEngine({ tx, paseo: api, clock, switchGuard: gf.guard, nonce: () => `n${++nonce}`, log: () => {}, continuationDelayMs: 1500, resumeWindowMs: 30_000, reconcileDebounceMs: 200 });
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
  const decision = () => decide({ doc: goal(), live: { status: agent().status, nextTurnPending: agent().nextTurnPending, waitingOn: agent().waitingOn, localWaitingOn: agent().localWaitingOn, backgroundWork: agent().backgroundWork ?? null, pendingPermissions: agent().pendingPermissions } }, clock.now());
  return { agents, sends, api, clock, tx, gf, engine, agent, goal, setTimeline, turnAfter, emit, open, cleanup, decision, setSendFailure: (e: Error | null) => { sendFailure = e; }, setTimelineRaw: (entries: any[]) => timelines.set("a", entries) };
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

test("R56 切换解除故障类受阻（额度/网络/Provider报错/会话关闭/发送失败/未送达）：空闲后接力一次并计数", async () => {
  const cases: Array<{ name: string; prep: (f: F) => Promise<void>; via: "provider" | "model" }> = [
    { name: "额度受阻后切 Provider", via: "provider", prep: async f => { await f.turnAfter("t1", { kind: "failed", error: { message: "insufficient quota", code: "insufficient_quota" } }); } },
    { name: "网络超时受阻后切模型", via: "model", prep: async f => { await f.turnAfter("t1", { kind: "failed", error: { message: "request timed out", code: "ETIMEDOUT" } }); } },
    { name: "Provider 报错受阻后切 Provider", via: "provider", prep: async f => { await f.turnAfter("t1", { kind: "failed", error: { message: "provider returned 500" } }); } },
    { name: "发送失败受阻后切模型", via: "model", prep: async f => { f.setSendFailure(new Error("send down")); await f.turnAfter("t1", { kind: "completed" }, { text: "用户回合正常完成" }); assert.equal(f.goal().obstruction?.reason, "send_failed"); f.setSendFailure(null); } },
    { name: "会话关闭受阻后切 Provider", via: "provider", prep: async f => { f.agent().status = "closed"; await f.emit(); assert.equal(f.goal().obstruction?.reason, "agent_closed"); f.agent().status = "idle"; } },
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

test("R56 不解除暂停/用户手动停止/次数上限/无进展：切换落定零接力，目标数据保留", async () => {
  const cases: Array<{ name: string; setupState: (f: F) => Promise<void>; check: (g: GoalDoc) => void }> = [
    { name: "手动暂停", setupState: async f => { await f.engine.control({ agentId: "a", action: "pause" }); }, check: g => { assert.equal(g.paused, true); assert.equal(g.text, "保护目标"); } },
    { name: "用户手动停止", setupState: async f => { await f.turnAfter("t1", { kind: "canceled", reason: "interrupted" }); }, check: g => { assert.equal(g.obstruction?.reason, "user_stopped"); } },
    { name: "次数上限", setupState: async f => { const g = f.goal(); g.continuationCount = 30; g.maxContinuations = 30; g.obstruction = { reason: "max_continuations", since: BASE }; g.lastTurn = { turnId: "t30", outcome: "completed", at: BASE }; f.agent().metadata[GOAL_METADATA_KEY] = g; }, check: g => { assert.equal(g.obstruction?.reason, "max_continuations"); } },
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

test("R56 切换后再次失败：转受阻等用户，不因同一轮切换再接力；下一次真实切换才解除", async () => {
  const f = setup();
  try {
    await continuedGoal(f, "切换后再失败目标");
    f.agent().model = "model-b";
    await f.emit();
    assert.equal(f.sends.length, 1);
    // 模拟接力回合自动续跑开始并失败。
    await f.turnAfter("auto-1", { kind: "failed", error: { message: "provider crashed" } }, { auto: true });
    assert.equal(f.goal().obstruction?.reason, "turn_failed");
    assert.equal(f.sends.length, 1, "切换后再次失败绝不续跑/重试");
    assert.equal(f.decision().state, "blocked");
    await f.emit();
    assert.equal(f.sends.length, 1);
    // 下一次真实切换（模型再次变化）才清除故障并接力一次。
    f.agent().model = "model-c";
    await f.emit();
    assert.equal(f.sends.length, 2, "下一次真实切换解除受阻并接力");
    assert.equal(f.goal().obstruction, undefined);
  } finally { await f.cleanup(); }
});

test("R56 反复切换受次数上限约束：接力计入连续续跑次数，用尽后切换不再发送", async () => {
  const f = setup();
  try {
    await f.engine.control({ agentId: "a", action: "set", text: "上限切换目标" });
    let g = f.goal();
    g.maxContinuations = 2;
    f.agent().metadata[GOAL_METADATA_KEY] = g;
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
    assert.equal(f.sends.length, sentBefore, "次数已用尽：切换不再发送接力");
    assert.equal(f.goal().obstruction?.reason, "max_continuations");
  } finally { await f.cleanup(); }
});

test("R56 账号切号守卫由忙转落定：切号期间 canceled/failed 不当成用户停止或受阻；落定后空闲接力一次", async () => {
  for (const outcome of [{ kind: "canceled", reason: "interrupted" }, { kind: "failed", error: { message: "provider crashed" } }] as const) {
    const f = setup();
    try {
      f.agent().provider = "antigravity";
      await f.engine.control({ agentId: "a", action: "set", text: "切号延续目标" });
      f.gf.write({ active: true, phase: "switching", gateBlocked: true });
      await f.turnAfter("t1", outcome);
      assert.equal(f.goal().obstruction, undefined, "切号进行中的中断先不落阻碍");
      assert.equal(f.sends.length, 0);
      assert.equal(f.decision().state === "resuming" || f.decision().state === "running", false, "切号期间不发不判即将继续");
      // 落定：守卫转 idle。
      f.gf.write({ active: false, phase: "idle", gateBlocked: false, pendingResumeAgentIds: [], txId: null });
      f.gf.clock.advance(1500 + 350);
      await flush();
      assert.equal(f.goal().obstruction, undefined, "切号造成的中断不算停止或故障");
      assert.equal(f.sends.length, 1, "切号落定空闲 → 恰好一条接力");
      assert.ok(f.sends[0]!.text.includes("切号延续目标"));
      assert.equal(f.goal().continuationCount, 1, "接力计入续跑次数");
      assert.ok(!f.sends[0]!.messageId.startsWith("session-workbench:goal-exit"));
    } finally { await f.cleanup(); }
  }
});

test("R56 切号落定时账号插件已续上（running/nextTurnPending）：零重复发送，胶囊显示运行中；该回合完成后正常流程继续", async () => {
  const f = setup();
  try {
    f.agent().provider = "antigravity";
    await f.engine.control({ agentId: "a", action: "set", text: "账号插件已续上目标" });
    f.gf.write({ active: true, phase: "switching", gateBlocked: true });
    await f.turnAfter("t1", { kind: "canceled", reason: "interrupted" });
    f.agent().status = "running";
    f.gf.write({ active: false, phase: "idle", gateBlocked: false, pendingResumeAgentIds: [], txId: null });
    f.gf.clock.advance(1500 + 350);
    await flush();
    assert.equal(f.sends.length, 0, "已在跑 → 引擎零重复发送");
    assert.equal(f.decision().state, "running");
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
    f.gf.write({ active: false, phase: "idle", gateBlocked: false, pendingResumeAgentIds: [], txId: null, quotaWaiting: false });
    f.gf.clock.advance(1500 + 350);
    await flush();
    assert.equal(f.goal().obstruction, undefined, "切号落定清除额度受阻");
    assert.equal(f.sends.length, 1, "切号落定空闲接力一条");
    assert.ok(f.sends[0]!.text.includes("额度切号恢复目标"));
  } finally { await f.cleanup(); }
  // 规则7：全账号额度耗尽没有切成（quota_wait→idle 直接恢复）不算切换，保持受阻不接力。
  const g = setup();
  try {
    g.agent().provider = "antigravity";
    await g.engine.control({ agentId: "a", action: "set", text: "全耗尽未切目标" });
    g.agent().status = "error";
    g.gf.write({ active: false, phase: "idle", gateBlocked: false, pendingResumeAgentIds: ["a"], txId: null, quotaWaiting: true });
    await g.turnAfter("t1", { kind: "failed", error: { message: "quota exhausted", code: "insufficient_quota" } });
    assert.equal(g.goal().obstruction?.reason, "quota_wait");
    g.sends.length = 0;
    g.agent().status = "idle";
    g.gf.write({ active: false, phase: "idle", gateBlocked: false, pendingResumeAgentIds: [], txId: null, quotaWaiting: false });
    g.gf.clock.advance(60_000);
    await flush();
    assert.equal(g.sends.length, 0, "额度恢复但未发生切号：不算切换，不自动续跑");
    assert.equal(g.goal().obstruction?.reason, "quota_wait");
  } finally { await g.cleanup(); }
});
