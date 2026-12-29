import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GoalEngine, parseGoalDoc, type GoalPaseoApi, type GoalAgentSnapshot } from "../../server/goal/engine.ts";
import { createSwitchGuard, RESUME_SETTLE_TTL_MS, STALE_GUARD_TTL_MS, type SwitchGuard } from "../../server/goal/switch-guard.ts";
import { MetadataTransactionManager } from "../../server/metadata-tx.ts";
import { GOAL_METADATA_KEY, newGoalDoc, type GoalDoc } from "../../shared/goal/contracts.ts";
import { withPages } from "./helpers/timeline-pages.ts";

/**
 * R37（派单 107-C）：切号期间禁止目标续跑打扰切号，落定后按需续跑。
 * 第一组覆盖守卫读取器 fail-open 契约（缺失/损坏/PID 死亡/TTL 陈旧/非 antigravity）、
 * allowedAgentIds 放行、pendingResumeAgentIds 短 TTL 与全局 observe busy→idle 去抖落定；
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

// ---- A6：全局 observe busy→idle 去抖落定（原 per-agent watchAgent 用例迁入） ----

test("R37-A6: observe 检测 busy→idle 经去抖二次确认后回调恰好一次且保持常驻", () => {
  const f = guardFixture();
  try {
    f.write();
    const events: string[] = [];
    const stop = f.guard.observe(e => { events.push(e.kind); });
    assert.equal(f.clock.pending() > 0, true, "有观察订阅才启动轮询");
    // 仍 busy：推进多个轮询周期不落定。
    f.clock.advance(10_000);
    assert.deepEqual(events, []);
    // 落定：idle 文件 → 下一个轮询周期（10500）发现 → 去抖 350ms 二次确认 → 回调。
    f.write({ active: false, phase: "idle", gateBlocked: false, pendingResumeAgentIds: [], txId: null });
    f.clock.advance(500);
    assert.deepEqual(events, [], "去抖窗口内不立即回调");
    f.clock.advance(350);
    assert.deepEqual(events, ["settled"], "二次确认后回调恰好一次");
    f.clock.advance(60_000);
    assert.deepEqual(events, ["settled"], "常驻观察不因落定重复回调");
    assert.ok(f.clock.pending() > 0, "全局观察保持常驻直到目标消失/取消订阅");
    stop();
    assert.equal(f.clock.pending(), 0, "取消订阅后零定时器零句柄");
  } finally { f.cleanup(); }
});

test("R37-A6b: observe 去抖窗口内回到 busy 则取消落定，恢复 idle 后重新去抖回调", () => {
  const f = guardFixture();
  try {
    f.write();
    const settled: string[] = [];
    const stop = f.guard.observe(e => { if (e.kind === "settled") settled.push(e.kind); });
    f.write({ active: false, phase: "idle", gateBlocked: false, pendingResumeAgentIds: [], txId: null });
    f.clock.advance(1500); // 发现 idle，进入去抖
    f.write(); // 去抖窗口内回到 busy
    f.clock.advance(350);
    assert.equal(settled.length, 0, "去抖二次确认仍 busy → 不落定");
    f.write({ active: false, phase: "idle", gateBlocked: false, pendingResumeAgentIds: [], txId: null });
    f.clock.advance(1500 + 350);
    assert.equal(settled.length, 1, "恢复 idle 后落定恰好一次");
    stop();
    assert.equal(f.clock.pending(), 0);
  } finally { f.cleanup(); }
});

// ---- A7：取消订阅/dispose 释放 ----

test("R37-A7: observe 返回的取消函数与 dispose 彻底释放监听，落定不再回调", () => {
  const f = guardFixture();
  try {
    f.write();
    const events: string[] = [];
    const stop = f.guard.observe(e => { events.push(e.kind); });
    stop();
    f.write({ active: false, phase: "idle", gateBlocked: false, pendingResumeAgentIds: [], txId: null });
    f.clock.advance(60_000);
    assert.equal(events.length, 0);
    assert.equal(f.clock.pending(), 0, "取消订阅后零常驻定时器");
    f.guard.observe(e => { events.push(e.kind); });
    f.guard.dispose();
    f.clock.advance(60_000);
    assert.equal(events.length, 0, "dispose 后绝不回调");
    assert.equal(f.clock.pending(), 0);
  } finally { f.cleanup(); }
});

test("R37-A8: 无 observe 订阅时零轮询零句柄，isBusy 仍按需读取", () => {
  const f = guardFixture();
  try {
    f.write();
    assert.equal(f.clock.pending(), 0, "未 observe → 零定时器");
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
          timeline: withPages({ async refetch() { return { entries: timelines.get(agentId) ?? [] }; } }),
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

// ---- 以下为纯守卫读取器/三态测试（派单 109-B/120-B 保留；引擎侧旧 B 组已按 143-B 改写至 r37-engine-state.test.ts） ----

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

test("R37-A10 (SW-01): observe 三态——switching ↔ quota_wait 动态跃迁立即回调 status 且保持常驻", () => {
  const f = guardFixture();
  try {
    f.write({ active: false, phase: "idle", gateBlocked: false, allowedAgentIds: [], pendingResumeAgentIds: ["a"], txId: null, quotaWaiting: false });
    const changes: string[] = [];
    const events: string[] = [];
    const stop = f.guard.observe(e => { events.push(e.kind); if (e.kind === "status") changes.push(e.status); });
    assert.equal(f.guard.status("antigravity", "a"), "switching");
    assert.deepEqual(changes, []);
    // switching → quota_wait
    f.write(QUOTA_WAIT_FILE);
    f.clock.advance(1500);
    assert.deepEqual(changes, ["quota_wait"], "switching → quota_wait 必须立即回调 onStatusChange");
    assert.equal(events.includes("settled"), false, "仍处于 busy 态，绝不触发 settled");
    assert.ok(f.clock.pending() > 0, "常驻观察必须保持武装");
    // 相同状态重复轮询不重复回调
    f.clock.advance(3000);
    assert.deepEqual(changes, ["quota_wait"]);
    // quota_wait → switching
    f.write({ active: true, phase: "switching", gateBlocked: true, allowedAgentIds: [], pendingResumeAgentIds: ["a"], txId: "tx-2", quotaWaiting: false });
    f.clock.advance(1500);
    assert.deepEqual(changes, ["quota_wait", "switching"], "quota_wait → switching 必须立即回调 onStatusChange");
    assert.equal(events.includes("settled"), false);
    // busy → idle 去抖落定
    f.write({ active: false, phase: "idle", gateBlocked: false, allowedAgentIds: [], pendingResumeAgentIds: [], txId: null, quotaWaiting: false });
    f.clock.advance(1500 + 350);
    assert.equal(events.filter(k => k === "settled").length, 1);
    assert.ok(f.clock.pending() > 0, "全局观察落定后仍保持");
    stop();
    assert.equal(f.clock.pending(), 0);
  } finally { f.cleanup(); }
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

// ---- 派单145-B1/B10：lastSwitch 可选持久编号契约（其余守卫语义不变） ----

test("派单145-B1: lastSwitch 可选持久编号——缺省/旧写入器返回 null，合法对象原样读取，非法形状 fail-open，非 antigravity 不读", () => {
  const f = guardFixture();
  try {
    // 旧写入器：文件完全合法但无 lastSwitch 字段。
    f.write({ active: false, phase: "idle", gateBlocked: false });
    assert.equal(f.guard.status("antigravity", "a"), "idle");
    assert.equal(f.guard.lastSwitch("antigravity", "a"), null, "缺省不识别任何切号事实");
    // 合法 lastSwitch：只取事务编号与时间，不含/不关心账号信息。
    f.write({ active: false, phase: "idle", gateBlocked: false, lastSwitch: { id: "tx-20261223-0001", at: BASE - 5 } });
    assert.deepEqual(f.guard.lastSwitch("antigravity", "a"), { id: "tx-20261223-0001", at: BASE - 5 });
    assert.deepEqual(f.guard.lastSwitch("antigravity/gemini-4", "other-agent"), { id: "tx-20261223-0001", at: BASE - 5 }, "文件级事实与 agentId 无关");
    assert.equal(f.guard.lastSwitch("claude", "a"), null, "非 antigravity 不读切号事实");
    assert.equal(f.guard.lastSwitch("dsh-managed", "a"), null);
    // 持久事实不因心跳陈旧或写入进程退出而消失（落定后补判与重启补判依赖它）。
    f.write({ active: false, phase: "idle", gateBlocked: false, updatedAt: BASE - 60 * 60_000, lastSwitch: { id: "old-but-real", at: BASE - 60 * 60_000 } });
    assert.equal(f.guard.status("antigravity", "a"), "idle");
    assert.deepEqual(f.guard.lastSwitch("antigravity", "a"), { id: "old-but-real", at: BASE - 60 * 60_000 });
    // 非法形状：整份文件按既有铁律 fail-open（idle + 无切号事实）。
    for (const bad of [null, "s1", 5, [], {}, { id: "", at: BASE }, { id: "   ", at: BASE }, { id: 7, at: BASE }, { id: "s1" }, { id: "s1", at: "now" }, { id: "s1", at: Number.NaN }, { id: "x".repeat(300), at: BASE }]) {
      f.write({ lastSwitch: bad });
      assert.equal(f.guard.status("antigravity", "a"), "idle", `lastSwitch=${JSON.stringify(bad)} 非法时放行`);
      assert.equal(f.guard.isBusy("antigravity", "a"), false);
      assert.equal(f.guard.lastSwitch("antigravity", "a"), null);
    }
    // 合法 busy 文件 + 合法 lastSwitch：忙闲语义不变，编号可读但引擎在忙时不处理。
    f.write({ active: true, phase: "switching", gateBlocked: true, lastSwitch: { id: "s-busy", at: BASE } });
    assert.equal(f.guard.status("antigravity", "a"), "switching");
    assert.equal(f.guard.isBusy("antigravity", "a"), true);
    assert.deepEqual(f.guard.lastSwitch("antigravity", "a"), { id: "s-busy", at: BASE });
  } finally { f.cleanup(); }
});
