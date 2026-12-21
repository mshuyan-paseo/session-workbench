import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GoalEngine, parseGoalDoc, type GoalPaseoApi, type GoalAgentSnapshot } from "../../server/goal/engine.ts";
import { createSwitchGuard, RESUME_SETTLE_TTL_MS, STALE_GUARD_TTL_MS, type SwitchGuard } from "../../server/goal/switch-guard.ts";
import { MetadataTransactionManager } from "../../server/metadata-tx.ts";
import { GOAL_METADATA_KEY, newGoalDoc, type GoalDoc } from "../../shared/goal/contracts.ts";

/**
 * R37（派单 107-C）：切号期间禁止目标续跑打扰切号，落定后按需续跑。
 * 第一组覆盖守卫读取器 fail-open 契约（缺失/损坏/PID 死亡/TTL 陈旧/非 antigravity）、
 * allowedAgentIds 放行、pendingResumeAgentIds 短 TTL 与 watchAgent busy→idle 去抖落定；
 * 第二组以真实守卫文件 + 双注入时钟驱动 GoalEngine 最坏时序对抗：切号期间任何触发源
 * 零发送、canceled 不误判 user_stopped、闸门错误不消耗重试、落定后按权威快照恰好续跑一次、
 * 切号前已 user_stopped/max_continuations 保持阻断、生命周期释放监听。
 */

const BASE = Date.parse("2026-12-21T12:00:00Z");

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

type Clock = ReturnType<typeof createClock>;

function guardFixture(patch: { pidAlive?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "r37-sw-guard-"));
  const filePath = join(dir, "switch-guard.json");
  const clock = createClock();
  const logs: string[] = [];
  const guard = createSwitchGuard({
    filePath,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    isPidAlive: () => patch.pidAlive !== false,
    pollIntervalMs: 1500,
    settleDebounceMs: 350,
    log: (m) => logs.push(m),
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
  return { dir, filePath, clock, guard, write, logs, cleanup };
}

const flush = async (rounds = 24) => { for (let i = 0; i < rounds; i++) await new Promise(resolve => setImmediate(resolve)); };

// ---- A1：fail-open——缺失/损坏/非法一律放行 ----

test("R37-A1: 文件缺失/损坏 JSON/version 不符/provider 不符/字段非法一律 fail-open 放行", () => {
  const f = guardFixture();
  try {
    assert.equal(f.guard.isBusy("antigravity", "a"), false, "文件缺失放行");
    writeFileSync(f.filePath, "{partial");
    assert.equal(f.guard.isBusy("antigravity", "a"), false, "损坏 JSON 放行");
    f.write({ version: 2 });
    assert.equal(f.guard.isBusy("antigravity", "a"), false, "version 不符放行");
    f.write({ provider: "other" });
    assert.equal(f.guard.isBusy("antigravity", "a"), false, "provider 不符放行");
    f.write({ active: "yes" });
    assert.equal(f.guard.isBusy("antigravity", "a"), false, "active 类型非法放行");
    f.write({ phase: "bogus" });
    assert.equal(f.guard.isBusy("antigravity", "a"), false, "phase 非法放行");
    f.write({ gateBlocked: 1 });
    assert.equal(f.guard.isBusy("antigravity", "a"), false, "gateBlocked 类型非法放行");
    f.write({ allowedAgentIds: "s1" });
    assert.equal(f.guard.isBusy("antigravity", "a"), false, "allowedAgentIds 类型非法放行");
    f.write({ pendingResumeAgentIds: [1] });
    assert.equal(f.guard.isBusy("antigravity", "a"), false, "pendingResumeAgentIds 元素非法放行");
    f.write({ updatedAt: "now" });
    assert.equal(f.guard.isBusy("antigravity", "a"), false, "updatedAt 类型非法放行");
    f.write({ pid: 0 });
    assert.equal(f.guard.isBusy("antigravity", "a"), false, "pid 非法放行");
    f.write({ txId: 5 });
    assert.equal(f.guard.isBusy("antigravity", "a"), false, "txId 类型非法放行");
    f.write();
    assert.equal(f.guard.isBusy("antigravity", "a"), true, "合法 busy 文件约束");
  } finally { f.cleanup(); }
});

// ---- A2：provider 作用域 ----

test("R37-A2: 仅 antigravity 与 antigravity/ 前缀受守卫约束，其他 provider 恒放行", () => {
  const f = guardFixture();
  try {
    f.write();
    assert.equal(f.guard.isBusy("claude", "a"), false);
    assert.equal(f.guard.isBusy("dsh", "a"), false);
    assert.equal(f.guard.isBusy("antigravity", "a"), true);
    assert.equal(f.guard.isBusy("antigravity/gemini-4", "a"), true);
  } finally { f.cleanup(); }
});

// ---- A3：PID 存活检测 ----

test("R37-A3: 写入进程 PID 已死一律放行；存活（含跨权限 EPERM 口径）才约束", () => {
  const dead = guardFixture({ pidAlive: false });
  try {
    dead.write();
    assert.equal(dead.guard.isBusy("antigravity", "a"), false, "PID 已死放行（插件崩溃不锁死目标）");
  } finally { dead.cleanup(); }
  const alive = guardFixture({ pidAlive: true });
  try {
    alive.write();
    assert.equal(alive.guard.isBusy("antigravity", "a"), true);
  } finally { alive.cleanup(); }
  // 默认存活检测：本进程 PID 必活（真实 process.kill(pid, 0) 路径）。
  const dir = mkdtempSync(join(tmpdir(), "r37-sw-pid-"));
  try {
    const filePath = join(dir, "switch-guard.json");
    const guard = createSwitchGuard({ filePath, now: () => BASE });
    writeFileSync(filePath, JSON.stringify({
      version: 1, provider: "antigravity", pid: process.pid, epoch: "e",
      active: true, phase: "switching", gateBlocked: true,
      allowedAgentIds: [], pendingResumeAgentIds: [], txId: null, updatedAt: BASE,
    }));
    assert.equal(guard.isBusy("antigravity", "a"), true, "真实存活 PID 约束");
    guard.dispose();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---- A4：TTL 陈旧判定（含 resume-settle 短 TTL） ----

test("R37-A4: 心跳陈旧超 5 分钟放行；仅 pendingResume 且非 active 非关闸时用 90 秒短 TTL", () => {
  const f = guardFixture();
  try {
    assert.equal(STALE_GUARD_TTL_MS, 5 * 60_000);
    assert.equal(RESUME_SETTLE_TTL_MS, 90_000);
    f.write({ updatedAt: BASE - 6 * 60_000 });
    assert.equal(f.guard.isBusy("antigravity", "a"), false, "活动态超 5 分钟陈旧放行");
    f.write({ updatedAt: BASE - 4 * 60_000 });
    assert.equal(f.guard.isBusy("antigravity", "a"), true, "活动态 4 分钟仍新鲜");
    // 仅 pendingResume 形态：90 秒短 TTL。
    f.write({ active: false, phase: "idle", gateBlocked: false, pendingResumeAgentIds: ["a"], txId: null, updatedAt: BASE - 100_000 });
    assert.equal(f.guard.isBusy("antigravity", "a"), false, "resume-settle 超 90 秒放行");
    f.write({ active: false, phase: "idle", gateBlocked: false, pendingResumeAgentIds: ["a"], txId: null, updatedAt: BASE - 80_000 });
    assert.equal(f.guard.isBusy("antigravity", "a"), true, "resume-settle 80 秒内仍约束");
    // active 文件即使含 pendingResume 也用 5 分钟 TTL。
    f.write({ active: true, phase: "resuming", gateBlocked: false, pendingResumeAgentIds: ["a"], updatedAt: BASE - 4 * 60_000 });
    assert.equal(f.guard.isBusy("antigravity", "a"), true, "active 形态用长 TTL");
  } finally { f.cleanup(); }
});

// ---- A5：busy 三条件与 recovery 放行 ----

test("R37-A5: active 四相位约束；recovery 关闸约束未放行会话、放行已核验会话；pendingResume 约束自身", () => {
  const f = guardFixture();
  try {
    for (const phase of ["draining", "switching", "reloading", "resuming"]) {
      f.write({ active: true, phase, gateBlocked: false });
      assert.equal(f.guard.isBusy("antigravity", "a"), true, `${phase} 约束`);
    }
    // recovery 且闸门开（无 gateBlocked）→ 条件 1 不含 recovery，放行。
    f.write({ active: true, phase: "recovery", gateBlocked: false });
    assert.equal(f.guard.isBusy("antigravity", "a"), false);
    // recovery 关闸：未放行会话约束，已核验放行且无待续跑的健康会话放行。
    f.write({ active: true, phase: "recovery", gateBlocked: true, allowedAgentIds: ["healthy"] });
    assert.equal(f.guard.isBusy("antigravity", "wedged"), true);
    assert.equal(f.guard.isBusy("antigravity", "healthy"), false);
    // 放行会话仍在 pendingResumeAgentIds → 等待切号插件自己的续跑落定。
    f.write({ active: true, phase: "recovery", gateBlocked: true, allowedAgentIds: ["healthy"], pendingResumeAgentIds: ["healthy"] });
    assert.equal(f.guard.isBusy("antigravity", "healthy"), true);
    // 切号结束闸门开，仅 pendingResume 约束名单内会话。
    f.write({ active: false, phase: "idle", gateBlocked: false, pendingResumeAgentIds: ["a"], txId: null });
    assert.equal(f.guard.isBusy("antigravity", "a"), true);
    assert.equal(f.guard.isBusy("antigravity", "b"), false);
    // 完全落定 → 放行。
    f.write({ active: false, phase: "idle", gateBlocked: false, pendingResumeAgentIds: [], txId: null });
    assert.equal(f.guard.isBusy("antigravity", "a"), false);
  } finally { f.cleanup(); }
});

// ---- A6：watchAgent busy→idle 去抖落定 ----

test("R37-A6: watchAgent 检测 busy→idle 经去抖二次确认后回调恰好一次并自动释放", () => {
  const f = guardFixture();
  try {
    f.write();
    let settled = 0;
    f.guard.watchAgent("a", "antigravity", () => { settled += 1; });
    assert.equal(f.clock.pending() > 0, true, "有暂缓会话才启动轮询");
    // 仍 busy：推进多个轮询周期不落定。
    f.clock.advance(10_000);
    assert.equal(settled, 0);
    // 落定：idle 文件 → 下一个轮询周期（10500）发现 → 去抖 350ms 二次确认 → 回调。
    f.write({ active: false, phase: "idle", gateBlocked: false, pendingResumeAgentIds: [], txId: null });
    f.clock.advance(500);
    assert.equal(settled, 0, "去抖窗口内不立即回调");
    f.clock.advance(350);
    assert.equal(settled, 1, "二次确认后回调恰好一次");
    f.clock.advance(60_000);
    assert.equal(settled, 1, "自动 unwatch，不再重复回调");
    assert.equal(f.clock.pending(), 0, "无暂缓会话时零常驻定时器");
  } finally { f.cleanup(); }
});

test("R37-A6b: 去抖窗口内回到 busy 则取消落定，恢复 idle 后重新去抖回调", () => {
  const f = guardFixture();
  try {
    f.write();
    let settled = 0;
    f.guard.watchAgent("a", "antigravity", () => { settled += 1; });
    f.write({ active: false, phase: "idle", gateBlocked: false, pendingResumeAgentIds: [], txId: null });
    f.clock.advance(1500); // 发现 idle，进入去抖
    f.write(); // 去抖窗口内回到 busy
    f.clock.advance(350);
    assert.equal(settled, 0, "去抖二次确认仍 busy → 不落定");
    f.write({ active: false, phase: "idle", gateBlocked: false, pendingResumeAgentIds: [], txId: null });
    f.clock.advance(1500 + 350);
    assert.equal(settled, 1, "恢复 idle 后落定恰好一次");
  } finally { f.cleanup(); }
});

// ---- A7：unwatch/dispose 释放 ----

test("R37-A7: unwatchAgent 与 dispose 彻底释放监听，落定不再回调", () => {
  const f = guardFixture();
  try {
    f.write();
    let settled = 0;
    f.guard.watchAgent("a", "antigravity", () => { settled += 1; });
    f.guard.unwatchAgent("a");
    f.write({ active: false, phase: "idle", gateBlocked: false, pendingResumeAgentIds: [], txId: null });
    f.clock.advance(60_000);
    assert.equal(settled, 0);
    assert.equal(f.clock.pending(), 0, "unwatch 后零常驻定时器");
    f.guard.watchAgent("a", "antigravity", () => { settled += 1; });
    f.guard.dispose();
    f.clock.advance(60_000);
    assert.equal(settled, 0, "dispose 后绝不回调");
    assert.equal(f.clock.pending(), 0);
  } finally { f.cleanup(); }
});

test("R37-A8: 无暂缓会话时零轮询零句柄，isBusy 仍按需读取", () => {
  const f = guardFixture();
  try {
    f.write();
    assert.equal(f.clock.pending(), 0, "未 watch 任何会话 → 零定时器");
    assert.equal(f.guard.isBusy("antigravity", "a"), true);
  } finally { f.cleanup(); }
});

// ---- B 组：GoalEngine 最坏时序对抗（真实守卫文件 + 双注入时钟） ----

interface FakeAgent extends GoalAgentSnapshot {
  id: string;
  metadata: Record<string, unknown>;
}

function createFakePaseo() {
  const agents = new Map<string, FakeAgent>();
  const timelines = new Map<string, Array<{ turnId: string | null; item: { type: string; text?: string } }>>();
  const children: Array<{ agent: { status: string } }> = [];
  const sends: Array<{ agentId: string; text: string; messageId: string; activeTurnBehavior: string }> = [];
  const observers: Array<{ snapshot: (s: any) => void; update: (m: any) => void }> = [];
  const api: GoalPaseoApi = {
    agents: {
      ref(agentId: string) {
        return {
          async refresh() {
            const record = agents.get(agentId);
            if (!record) return null;
            return { agent: { ...record, metadata: { ...record.metadata } } };
          },
          async send(text: string, options?: { messageId?: string; activeTurnBehavior?: string }) {
            sends.push({ agentId, text, messageId: options?.messageId ?? "", activeTurnBehavior: options?.activeTurnBehavior ?? "" });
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
        if (options?.filter?.labels) return { entries: children, pageInfo: { hasMore: false } };
        const entries = [...agents.values()].map(agent => ({ agent: { ...agent, metadata: { ...agent.metadata } } }));
        const subscription = {
          ready: Promise.resolve(),
          subscribe(observer: any) { observers.push(observer); return () => { const i = observers.indexOf(observer); if (i >= 0) observers.splice(i, 1); }; },
          release: async () => {},
        };
        return { entries, pageInfo: { hasMore: false }, subscription };
      },
    },
  };
  return {
    api, agents, timelines, children, sends, observers,
    seed(agentId: string, patch: Partial<FakeAgent> = {}) {
      agents.set(agentId, { id: agentId, provider: "antigravity", model: "gemini-4-neon", status: "idle", metadata: {}, ...patch });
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

function engineFixture() {
  const fake = createFakePaseo();
  const clock = createClock();
  const gf = guardFixture();
  const tx = new MetadataTransactionManager(fake.api.agents);
  let nonceSeq = 0;
  const engine = new GoalEngine({
    tx, paseo: fake.api, clock,
    switchGuard: gf.guard,
    nonce: () => `n${++nonceSeq}`,
    log: () => {},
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
  const turnAfter = (agentId: string, turnId: string, outcome: { kind: string }, assistantText = "普通回复") => {
    fake.setTimeline(agentId, [
      { turnId, item: { type: "user_message", text: "继续" } },
      { turnId, item: { type: "assistant_message", text: assistantText } },
    ]);
    return engine.onTurnAfter({ agent: { id: agentId, provider: fake.agents.get(agentId)!.provider }, turnId, outcome });
  };
  const settleGuard = async () => {
    gf.write({ active: false, phase: "idle", gateBlocked: false, pendingResumeAgentIds: [], txId: null });
    gf.clock.advance(1500 + 350);
    await flush();
  };
  const cleanup = async () => {
    await engine.dispose();
    await tx.dispose();
    gf.cleanup();
  };
  return { ...fake, engine, clock, tx, gf, openRequest, turnAfter, settleGuard, cleanup };
}

test("R37-B0: 非 antigravity provider 不受守卫影响，回合完成照常续跑", async () => {
  const f = engineFixture();
  try {
    f.seed("a", { provider: "claude", model: "m1" });
    await f.engine.control({ agentId: "a", action: "set", text: "跨 provider 目标" });
    f.gf.write(); // antigravity 切号 busy 文件在位
    await f.turnAfter("a", "t1", { kind: "completed" });
    await flush();
    assert.equal(f.sends.length, 1, "claude 会话照常续跑");
  } finally { await f.cleanup(); }
});

test("R37-B1: draining/switching/reloading/recovery 期间 turn.after/open.before/agent-update/retry 全部零发送", async () => {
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
      f.clock.advance(600_000); // 覆盖 retry/confirm/open.before 全部定时器窗口
      await flush();
      assert.equal(f.sends.length, 0, `${phase} 期间任何触发源零发送`);
      assert.equal(f.clock.pending(), 0, `${phase} 期间不排任何续跑/重试/接力定时器`);
      assert.equal(f.goal("a")!.loop?.state, "resuming", `${phase} 期间温和显示接力中`);
    } finally { await f.cleanup(); }
  }
});

test("R37-B2: 切号期间的 canceled 绝不误判为 user_stopped", async () => {
  const f = engineFixture();
  try {
    f.seed("a");
    await f.engine.control({ agentId: "a", action: "set", text: "取消保护目标" });
    f.gf.write({ active: true, phase: "switching", gateBlocked: true });
    await f.turnAfter("a", "t1", { kind: "canceled" });
    await flush();
    assert.equal(f.goal("a")!.loop?.reason, null, "切号诱发的取消不记 user_stopped");
    assert.equal(f.goal("a")!.loop?.state, "resuming");
    assert.equal(f.sends.length, 0);
    // 落定后空闲 → 恢复续跑。
    await f.settleGuard();
    assert.equal(f.sends.length, 1, "落定后按需续跑恰好一次");
  } finally { await f.cleanup(); }
});

test("R37-B3: 切号期间的闸门错误/failed/error/closed 绝不消耗 attempts 重试次数", async () => {
  const f = engineFixture();
  try {
    f.seed("a");
    await f.engine.control({ agentId: "a", action: "set", text: "重试保护目标" });
    // 切号前一次真实失败：stalled turn_failed attempts 0 + 30s 重试定时器。
    await f.turnAfter("a", "t0", { kind: "failed" });
    await flush();
    assert.equal(f.goal("a")!.loop?.reason, "turn_failed");
    assert.equal(f.goal("a")!.loop?.attempts, 0);
    // 重试到期前切号开始：retry 触发撞守卫 → 暂缓，不发送不计数。
    f.gf.write({ active: true, phase: "draining", gateBlocked: true });
    f.clock.advance(30_000);
    await flush();
    assert.equal(f.sends.length, 0);
    assert.equal(f.goal("a")!.loop?.attempts, 0, "切号期间 retry 不消耗次数");
    // 切号期间再次 failed / error / closed 一律不记 turn_failed/agent_error/agent_closed。
    await f.turnAfter("a", "t1", { kind: "failed" });
    await flush();
    f.agents.get("a")!.status = "error";
    f.emitUpdate("a");
    f.clock.advance(200);
    await flush();
    f.agents.get("a")!.status = "closed";
    f.emitUpdate("a");
    f.clock.advance(200);
    await flush();
    assert.equal(f.sends.length, 0);
    assert.equal(f.goal("a")!.loop?.attempts, 0, "闸门报错绝不消耗重试次数");
    assert.equal(f.goal("a")!.loop?.state, "resuming");
    assert.ok(!["turn_failed", "agent_error", "agent_closed"].includes(f.goal("a")!.loop?.reason ?? ""), "不落错误停止原因");
  } finally { await f.cleanup(); }
});

test("R37-B4: 切号结束但 pendingResumeAgentIds 仍含该会话时继续等待，落定移除后才恰好续跑一次", async () => {
  const f = engineFixture();
  try {
    f.seed("a");
    await f.engine.control({ agentId: "a", action: "set", text: "等待落定目标" });
    f.gf.write({ active: false, phase: "idle", gateBlocked: false, pendingResumeAgentIds: ["a"], txId: null });
    await f.turnAfter("a", "t1", { kind: "completed" });
    await flush();
    f.clock.advance(600_000);
    await flush();
    assert.equal(f.sends.length, 0, "切号插件尚未完成该会话自己的续跑 → 绝不抢发");
    // 切号插件续跑落定，名单移除 → watch 去抖落定 → 会话仍空闲 → 恰好一条最新续跑。
    f.gf.write({ active: false, phase: "idle", gateBlocked: false, pendingResumeAgentIds: [], txId: null });
    f.gf.clock.advance(1500 + 350);
    await flush();
    assert.equal(f.sends.length, 1, "落定后按需续跑恰好一次");
    assert.ok(f.sends[0]!.messageId.startsWith("session-workbench:goal-continue:"), "发送的是最新目标续跑消息");
    assert.ok(f.sends[0]!.text.includes("等待落定目标"));
  } finally { await f.cleanup(); }
});

test("R37-B5a: 落定时切号插件已自动续跑（running/nextTurnPending）→ 零重复发送", async () => {
  for (const mode of ["running", "nextTurnPending"]) {
    const f = engineFixture();
    try {
      f.seed("a");
      await f.engine.control({ agentId: "a", action: "set", text: "已被续跑目标" });
      f.gf.write({ active: true, phase: "reloading", gateBlocked: true });
      await f.turnAfter("a", "t1", { kind: "completed" });
      await flush();
      assert.equal(f.sends.length, 0);
      if (mode === "running") f.agents.get("a")!.status = "running";
      else f.agents.get("a")!.nextTurnPending = true;
      await f.settleGuard();
      assert.equal(f.sends.length, 0, `${mode} 已被切号插件续跑 → 零重复发送`);
      assert.equal(f.goal("a")!.loop?.state, "running");
    } finally { await f.cleanup(); }
  }
});

test("R37-B5b: 落定时会话在等待子任务 → 写 waiting 零发送", async () => {
  const f = engineFixture();
  try {
    f.seed("a", { waitingOn: 1 });
    await f.engine.control({ agentId: "a", action: "set", text: "等待子任务目标" });
    f.gf.write({ active: true, phase: "switching", gateBlocked: true });
    await f.turnAfter("a", "t1", { kind: "completed" });
    await flush();
    await f.settleGuard();
    assert.equal(f.sends.length, 0);
    assert.equal(f.goal("a")!.loop?.state, "waiting");
  } finally { await f.cleanup(); }
});

test("R37-B5c: 落定时目标已手动暂停 → 零发送保持 user_paused", async () => {
  const f = engineFixture();
  try {
    f.seed("a");
    await f.engine.control({ agentId: "a", action: "set", text: "暂停保护目标" });
    f.gf.write({ active: true, phase: "switching", gateBlocked: true });
    await f.turnAfter("a", "t1", { kind: "completed" });
    await flush();
    await f.engine.control({ agentId: "a", action: "pause" });
    await f.settleGuard();
    assert.equal(f.sends.length, 0);
    assert.equal(f.goal("a")!.loop?.reason, "user_paused");
  } finally { await f.cleanup(); }
});

test("R37-B5d: 落定时确实空闲且未被自动续跑 → 仅发一条最新续跑消息", async () => {
  const f = engineFixture();
  try {
    f.seed("a");
    await f.engine.control({ agentId: "a", action: "set", text: "空闲续跑目标" });
    f.gf.write({ active: true, phase: "draining", gateBlocked: true });
    await f.turnAfter("a", "t1", { kind: "completed" });
    await flush();
    assert.equal(f.sends.length, 0);
    await f.settleGuard();
    assert.equal(f.sends.length, 1);
    assert.equal(f.goal("a")!.loop?.state, "resuming");
    assert.equal(f.goal("a")!.continuationCount, 1);
    // 后续重复落定事件不重复发送（确认窗口内）。
    f.gf.clock.advance(1500 + 350);
    await flush();
    assert.equal(f.sends.length, 1);
  } finally { await f.cleanup(); }
});

test("R37-B6: 切号前已 user_stopped / max_continuations 的目标在落定后仍保持阻断不误恢复", async () => {
  // user_stopped：切号前用户手动 Stop。
  const s = engineFixture();
  try {
    s.seed("a");
    await s.engine.control({ agentId: "a", action: "set", text: "已停止目标" });
    await s.turnAfter("a", "t0", { kind: "canceled" });
    await flush();
    assert.equal(s.goal("a")!.loop?.reason, "user_stopped");
    s.gf.write({ active: true, phase: "switching", gateBlocked: true });
    await s.turnAfter("a", "t1", { kind: "completed" });
    await flush();
    assert.equal(s.goal("a")!.loop?.reason, "user_stopped", "切号期间不覆写用户停止");
    await s.settleGuard();
    assert.equal(s.sends.length, 0, "落定后也不误恢复");
    assert.equal(s.goal("a")!.loop?.reason, "user_stopped");
  } finally { await s.cleanup(); }
  // max_continuations：切号前已达续跑上限。
  const m = engineFixture();
  try {
    m.seed("a");
    await m.engine.control({ agentId: "a", action: "set", text: "上限目标" });
    (m.agents.get("a")!.metadata[GOAL_METADATA_KEY] as GoalDoc).continuationCount = 30;
    await m.turnAfter("a", "t0", { kind: "completed" });
    await flush();
    assert.equal(m.goal("a")!.loop?.reason, "max_continuations");
    m.gf.write({ active: true, phase: "switching", gateBlocked: true });
    await m.turnAfter("a", "t1", { kind: "completed" });
    await flush();
    await m.settleGuard();
    assert.equal(m.sends.length, 0, "上限目标落定后不误恢复");
    assert.equal(m.goal("a")!.loop?.reason, "max_continuations");
  } finally { await m.cleanup(); }
});

test("R37-B7: pause/archive/close/dispose 均释放切号监听，落定不再触发续跑", async () => {
  const cases = ["pause", "archive", "close", "dispose"] as const;
  for (const action of cases) {
    const f = engineFixture();
    try {
      f.seed("a");
      await f.engine.control({ agentId: "a", action: "set", text: "生命周期目标" });
      f.gf.write({ active: true, phase: "switching", gateBlocked: true });
      await f.turnAfter("a", "t1", { kind: "completed" });
      await flush();
      assert.equal(f.sends.length, 0);
      assert.ok(f.gf.clock.pending() > 0, "暂缓期间监听在位");
      if (action === "pause") await f.engine.control({ agentId: "a", action: "pause" });
      if (action === "archive") await f.engine.archive("a");
      if (action === "close") await f.engine.control({ agentId: "a", action: "delete" });
      if (action === "dispose") await f.engine.dispose();
      f.gf.write({ active: false, phase: "idle", gateBlocked: false, pendingResumeAgentIds: [], txId: null });
      f.gf.clock.advance(60_000);
      await flush();
      assert.equal(f.sends.length, 0, `${action} 后落定绝不触发续跑`);
      assert.equal(f.gf.clock.pending(), 0, `${action} 释放全部监听定时器`);
    } finally { await f.cleanup(); }
  }
});

test("R37-B8: open.before 撞切号——不排 1500ms 接力定时器，仍注入全部 4 工具与规则，暂停保护保留", async () => {
  const f = engineFixture();
  try {
    f.seed("a");
    await f.engine.control({ agentId: "a", action: "set", text: "重开保护目标" });
    f.gf.write({ active: true, phase: "reloading", gateBlocked: true });
    const result = f.engine.onOpenBefore(f.openRequest("a", "antigravity"));
    assert.ok(result, "仍注入工具与规则");
    assert.equal(result!.tools.length, 4, "全部 4 个目标工具照常注入");
    assert.ok(result!.appendSystemPrompt!.length >= 2, "启动提示与权威规则照常注入");
    await flush();
    assert.equal(f.clock.pending(), 0, "严禁启动 1500ms open.before 续跑定时器");
    assert.equal(f.sends.length, 0);
    assert.equal(f.goal("a")!.loop?.state, "resuming", "异步接力状态仍记录");
    // 暂停保护：已暂停目标撞切号重开不写 resuming。
    await f.engine.control({ agentId: "a", action: "pause" });
    f.engine.onOpenBefore(f.openRequest("a", "antigravity"));
    await flush();
    assert.equal(f.goal("a")!.loop?.reason, "user_paused", "暂停保护不被切号重开覆写");
    assert.equal(f.clock.pending(), 0);
  } finally { await f.cleanup(); }
});

test("R37-B9: 守卫文件缺失/陈旧时引擎行为与旧版完全一致（fail-open 不锁死目标模式）", async () => {
  const f = engineFixture();
  try {
    f.seed("a");
    await f.engine.control({ agentId: "a", action: "set", text: "无守卫目标" });
    // 无守卫文件：回合完成照常续跑。
    await f.turnAfter("a", "t1", { kind: "completed" });
    await flush();
    assert.equal(f.sends.length, 1);
    // 陈旧文件（超 5 分钟）：同样放行。
    f.gf.write({ updatedAt: BASE - 6 * 60_000 });
    await f.turnAfter("a", "t2", { kind: "completed" });
    await flush();
    assert.equal(f.sends.length, 2);
  } finally { await f.cleanup(); }
});

// ---- 派单 109-B（F4）：全耗尽 wait 诚实展示 quota_wait（读侧 + 引擎状态机） ----

const QUOTA_WAIT_FILE = {
  active: false, phase: "idle", gateBlocked: false,
  allowedAgentIds: [], pendingResumeAgentIds: ["a"], txId: null, quotaWaiting: true,
};

test("R37-A9: quotaWaiting 文件 → status quota_wait；非布尔 fail-open；缺省兼容旧写入器；PID 死放行", () => {
  const gf = guardFixture();
  try {
    gf.write(QUOTA_WAIT_FILE);
    assert.equal(gf.guard.status("antigravity", "a"), "quota_wait");
    assert.equal(gf.guard.isBusy("antigravity", "a"), true);
    assert.equal(gf.guard.status("antigravity", "other"), "idle", "不在待续跑名单的会话不受 quota_wait 约束");
    assert.equal(gf.guard.status("claude", "a"), "idle", "非 antigravity provider 恒放行");
    // 非布尔 quotaWaiting → 非法文件 fail-open。
    gf.write({ ...QUOTA_WAIT_FILE, quotaWaiting: "yes" });
    assert.equal(gf.guard.status("antigravity", "a"), "idle");
    assert.equal(gf.guard.isBusy("antigravity", "a"), false);
    // 缺省 quotaWaiting（旧写入器）+ pendingResume → 仍按 resume-only switching 约束。
    gf.write({ active: false, phase: "idle", gateBlocked: false, allowedAgentIds: [], pendingResumeAgentIds: ["a"], txId: null });
    assert.equal(gf.guard.status("antigravity", "a"), "switching");
    // quota_wait 用 5min 心跳 TTL：陈旧超 5min 放行。
    gf.write({ ...QUOTA_WAIT_FILE, updatedAt: BASE - 6 * 60_000 });
    assert.equal(gf.guard.status("antigravity", "a"), "idle");
  } finally { gf.cleanup(); }
  const dead = guardFixture({ pidAlive: false });
  try {
    dead.write(QUOTA_WAIT_FILE);
    assert.equal(dead.guard.status("antigravity", "a"), "idle", "PID 已死 fail-open");
  } finally { dead.cleanup(); }
});

test("R37-B10: 全耗尽 quota_wait 期间零发送零耗次，loop 写 stalled/quota_wait 而非假黄接力中", async () => {
  const f = engineFixture();
  try {
    f.seed("a", { status: "error" });
    await f.engine.control({ agentId: "a", action: "set", text: "全耗尽目标" });
    f.gf.write(QUOTA_WAIT_FILE);
    await f.turnAfter("a", "t1", { kind: "failed" });
    await flush();
    assert.equal(f.sends.length, 0, "quota_wait 期间绝不发送续跑");
    const loop = f.goal("a")!.loop!;
    assert.equal(loop.state, "stalled");
    assert.equal(loop.reason, "quota_wait", "诚实展示等待额度恢复，而非假黄接力中");
    assert.equal(loop.attempts, 0, "不消耗重试次数");
    // 重复触发不重复刷写（幂等）。
    f.emitUpdate("a");
    await flush();
    assert.equal(f.goal("a")!.loop!.reason, "quota_wait");
    assert.equal(f.sends.length, 0);
  } finally { await f.cleanup(); }
});

test("R37-B10b: quota_wait 落定（账号恢复）后 switch-settled 按需恰好续跑一次", async () => {
  const f = engineFixture();
  try {
    f.seed("a", { status: "error" });
    await f.engine.control({ agentId: "a", action: "set", text: "全耗尽目标" });
    f.gf.write(QUOTA_WAIT_FILE);
    await f.turnAfter("a", "t1", { kind: "failed" });
    await flush();
    assert.equal(f.sends.length, 0);
    // 账号恢复：切号插件续跑落定，guard 释放（idle + 空名单）。
    f.gf.write({ active: false, phase: "idle", gateBlocked: false, allowedAgentIds: [], pendingResumeAgentIds: [], txId: null, quotaWaiting: false });
    f.gf.clock.advance(1500 + 350);
    await flush();
    assert.equal(f.sends.length, 1, "落定后按需恰好续跑一次");
    assert.ok(f.sends[0]!.messageId.startsWith("session-workbench:goal-continue:"), "发送最新目标续跑消息");
  } finally { await f.cleanup(); }
});

test("R37-B11: quota_wait 不覆写 user_stopped/max_continuations 终态，暂停铁壁保留", async () => {
  const f = engineFixture();
  try {
    f.seed("a");
    await f.engine.control({ agentId: "a", action: "set", text: "终态目标" });
    await f.turnAfter("a", "t1", { kind: "canceled" });
    await flush();
    assert.equal(f.goal("a")!.loop!.reason, "user_stopped");
    f.gf.write(QUOTA_WAIT_FILE);
    f.emitUpdate("a");
    await flush();
    assert.equal(f.goal("a")!.loop!.reason, "user_stopped", "quota_wait 绝不覆写终态");
    assert.equal(f.sends.length, 0);
  } finally { await f.cleanup(); }
});

// ---- 派单 120-B（SW-01/SW-02/SW-05/SW-06）先红后绿回归 ----

test("R37-A10 (SW-01): watchAgent 三态 lastStatus——switching ↔ quota_wait 动态跃迁立即回调 onStatusChange 且不取消 watcher", () => {
  const f = guardFixture();
  try {
    f.write({ active: false, phase: "idle", gateBlocked: false, allowedAgentIds: [], pendingResumeAgentIds: ["a"], txId: null, quotaWaiting: false });
    const changes: string[] = [];
    let settled = 0;
    const watch = f.guard.watchAgent as (agentId: string, provider: string, onSettled: () => void, onStatusChange?: (s: "switching" | "quota_wait") => void) => void;
    watch("a", "antigravity", () => { settled += 1; }, (s) => { changes.push(s); });
    assert.equal(f.guard.status("antigravity", "a"), "switching");
    assert.deepEqual(changes, []);
    // switching → quota_wait
    f.write(QUOTA_WAIT_FILE);
    f.clock.advance(1500);
    assert.deepEqual(changes, ["quota_wait"], "switching → quota_wait 必须立即回调 onStatusChange");
    assert.equal(settled, 0, "仍处于 busy 态，绝不触发 onSettled");
    assert.ok(f.clock.pending() > 0, "watcher 必须保持武装不取消");
    // 相同状态重复轮询不重复回调
    f.clock.advance(3000);
    assert.deepEqual(changes, ["quota_wait"]);
    // quota_wait → switching
    f.write({ active: true, phase: "switching", gateBlocked: true, allowedAgentIds: [], pendingResumeAgentIds: ["a"], txId: "tx-2", quotaWaiting: false });
    f.clock.advance(1500);
    assert.deepEqual(changes, ["quota_wait", "switching"], "quota_wait → switching 必须立即回调 onStatusChange");
    assert.equal(settled, 0);
    // busy → idle 去抖落定
    f.write({ active: false, phase: "idle", gateBlocked: false, allowedAgentIds: [], pendingResumeAgentIds: [], txId: null, quotaWaiting: false });
    f.clock.advance(1500 + 350);
    assert.equal(settled, 1);
    assert.equal(f.clock.pending(), 0);
  } finally { f.cleanup(); }
});

test("R37-B12 (SW-01): 生产默认全耗尽时序——switching 先落盘 → 动态跃迁 quota_wait → 同步更新 stalled/quota_wait，落定后恰好续跑一次", async () => {
  const f = engineFixture();
  try {
    f.seed("a", { status: "error" });
    await f.engine.control({ agentId: "a", action: "set", text: "默认全耗尽时序目标" });
    // 第一步：recordQuotaStop 刚落盘，选举尚未完成 → switching（quotaWaiting: false）。
    f.gf.write({ active: false, phase: "idle", gateBlocked: false, allowedAgentIds: [], pendingResumeAgentIds: ["a"], txId: null, quotaWaiting: false });
    await f.turnAfter("a", "t1", { kind: "failed" });
    await flush();
    assert.equal(f.goal("a")!.loop?.state, "resuming");
    assert.equal(f.sends.length, 0);
    // 第二步：数秒后选举确认全耗尽，写侧更新 quotaWaiting: true（无新的 agent_update 或 turn.after）。
    f.gf.write(QUOTA_WAIT_FILE);
    f.gf.clock.advance(1500);
    await flush();
    const waitLoop = f.goal("a")!.loop!;
    assert.equal(waitLoop.state, "stalled", "动态跃迁后必须退出假黄 resuming");
    assert.equal(waitLoop.reason, "quota_wait", "必须同步更新为 stalled/quota_wait");
    assert.equal(waitLoop.attempts, 0);
    assert.equal(f.sends.length, 0);
    // 第三步：账号恢复切号落定 → watcher 仍在位 → switch-settled 恰好续跑一次。
    f.gf.write({ active: false, phase: "idle", gateBlocked: false, allowedAgentIds: [], pendingResumeAgentIds: [], txId: null, quotaWaiting: false });
    f.gf.clock.advance(1500 + 350);
    await flush();
    assert.equal(f.sends.length, 1, "账号恢复后必须经 switch-settled 按需续跑一次");
    assert.ok(f.sends[0]!.messageId.startsWith("session-workbench:goal-continue:"));
  } finally { await f.cleanup(); }
});

test("R37-B13 (SW-02): user_paused / user_stopped / max_continuations 三种停机终态在 onOpenBefore 切 Provider 与重开时不覆写为 resuming、不排接力定时器", async () => {
  for (const terminalReason of ["user_paused", "user_stopped", "max_continuations"] as const) {
    for (const scenario of ["provider-change", "resume", "create"] as const) {
      const f = engineFixture();
      try {
        f.seed("a", { provider: "antigravity" });
        await f.engine.control({ agentId: "a", action: "set", text: `终态重开保护 ${terminalReason} ${scenario}` });
        if (terminalReason === "user_paused") {
          await f.engine.control({ agentId: "a", action: "pause" });
        } else if (terminalReason === "user_stopped") {
          await f.turnAfter("a", "t0", { kind: "canceled" });
        } else {
          (f.agents.get("a")!.metadata[GOAL_METADATA_KEY] as GoalDoc).continuationCount = 30;
          await f.turnAfter("a", "t0", { kind: "completed" });
        }
        await flush();
        assert.equal(f.goal("a")!.loop?.reason, terminalReason);
        const targetProvider = scenario === "provider-change" ? "claude" : "antigravity";
        const openReason = scenario === "create" ? "create" : "resume";
        f.engine.onOpenBefore(f.openRequest("a", targetProvider, { reason: openReason }));
        await flush();
        const afterOpen = f.goal("a")!.loop!;
        assert.equal(afterOpen.state, "stalled", `${terminalReason}/${scenario} 不得覆写为 resuming`);
        assert.equal(afterOpen.reason, terminalReason, `${terminalReason}/${scenario} 必须保留停机终态`);
        assert.equal(f.clock.pending(), 0, `${terminalReason}/${scenario} 不得排接力定时器`);
        f.clock.advance(10_000);
        await flush();
        assert.equal(f.sends.length, 0, `${terminalReason}/${scenario} 绝不误续跑`);
      } finally { await f.cleanup(); }
    }
  }
});

test("R37-B14 (SW-02): quota_wait 下 onOpenBefore 重开会话写入/保持 stalled/quota_wait，不排 1500ms 定时器，落定后按需续跑", async () => {
  const f = engineFixture();
  try {
    f.seed("a", { provider: "antigravity", status: "error" });
    await f.engine.control({ agentId: "a", action: "set", text: "quota_wait 重开目标" });
    f.gf.write(QUOTA_WAIT_FILE);
    f.engine.onOpenBefore(f.openRequest("a", "antigravity", { reason: "resume" }));
    await flush();
    const loop = f.goal("a")!.loop!;
    assert.equal(loop.state, "stalled", "quota_wait 重开不得退回假黄 resuming");
    assert.equal(loop.reason, "quota_wait", "quota_wait 重开必须写入/保持 stalled/quota_wait");
    assert.equal(f.clock.pending(), 0, "不得排 1500ms 接力定时器");
    assert.equal(f.sends.length, 0);
    // 落定后持续 watch 生效 → switch-settled 恰好续跑一次。
    f.gf.write({ active: false, phase: "idle", gateBlocked: false, allowedAgentIds: [], pendingResumeAgentIds: [], txId: null, quotaWaiting: false });
    f.gf.clock.advance(1500 + 350);
    await flush();
    assert.equal(f.sends.length, 1);
  } finally { await f.cleanup(); }
});

test("R37-B15 (SW-05): closeVerified（AI 工具 complete/cancel）释放 switchGuard watcher，落定零发送", async () => {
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
      assert.equal(f.gf.clock.pending(), 0, `closeVerified(${status}) 必须释放 switchGuard watcher`);
      f.gf.write({ active: false, phase: "idle", gateBlocked: false, pendingResumeAgentIds: [], txId: null });
      f.gf.clock.advance(60_000);
      await flush();
      assert.equal(f.sends.length, 0);
    } finally { await f.cleanup(); }
  }
});

test("SW-06: GoalEngine.startObservation 与 dispose 竞态在 agents.list 返回后立即 release 订阅且不挂载", async () => {
  let resolveList!: (value: any) => void;
  let released = 0;
  let subscribed = 0;
  const api: GoalPaseoApi = {
    agents: {
      ref() { throw new Error("unexpected ref"); },
      list() {
        return new Promise((resolve) => { resolveList = resolve; });
      },
    },
  };
  const tx = new MetadataTransactionManager(api.agents);
  const engine = new GoalEngine({ tx, paseo: api, log: () => {} });
  const starting = engine.startObservation();
  await engine.dispose();
  resolveList({
    entries: [],
    pageInfo: { hasMore: false },
    subscription: {
      ready: Promise.resolve(),
      subscribe() { subscribed += 1; return () => {}; },
      async release() { released += 1; },
    },
  });
  await starting;
  await flush();
  assert.equal(subscribed, 0, "已 disposed 时不得注册 observer");
  assert.equal(released, 1, "已 disposed 时必须立即 release 订阅句柄");
  await tx.dispose();
});
