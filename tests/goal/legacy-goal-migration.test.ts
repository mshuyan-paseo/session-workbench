import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { GoalEngine, parseGoalDoc, type GoalAgentSnapshot, type GoalPaseoApi } from "../../server/goal/engine.ts";
import { MetadataTransactionManager } from "../../server/metadata-tx.ts";
import { GOAL_METADATA_KEY, goalDocSchema, type GoalDoc } from "../../shared/goal/contracts.ts";
import { decide } from "../../shared/goal/runtime.ts";

/**
 * 派单154-B：旧线上版（origin/main 24fc9b8）把执行结论写在 goal.loop。
 * 夹具 tests/goal/fixtures/legacy-goal-docs.json 由旧版 GoalEngine.control/writeLoop 真实落盘生成，
 * 以及 fix-154 真实隔离宿主 online-sw 原始快照；这里锁定唯一入口迁移、幂等、新字段优先及写入行为。
 */

interface FixtureDoc { id: string; provenance: string; doc: Record<string, any>; }
const fixture = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "fixtures/legacy-goal-docs.json"), "utf8")) as {
  sourceCommit: string;
  oldReasons: string[];
  generated: FixtureDoc[];
  realHostSamples: FixtureDoc[];
};
const NOW = Date.parse("2026-12-23T00:00:00Z");
const live = (status = "idle") => ({ status, waitingOn: 0, localWaitingOn: 0, backgroundWork: { count: 0 }, pendingPermissions: [] });
const expectedLastTurn = (raw: any) => ({ turnId: raw.loop.lastTurnId ?? null, outcome: "completed", at: raw.loop.since });
const expectedIntent = (raw: any) => ({ key: "legacy-resuming", turnId: raw.loop.lastTurnId ?? null, at: raw.loop.since, sentAt: raw.loop.since });

test("154-B 夹具来源：来自线上旧版 24fc9b8 的真实写入输出，覆盖旧版全部 loop 状态与旧原因", () => {
  assert.equal(fixture.sourceCommit, "24fc9b8a4dce79dddf884c74691aaf3b774fbacb");
  assert.deepEqual(fixture.oldReasons, ["user_stopped", "user_paused", "turn_failed", "max_continuations", "send_failed", "agent_error", "agent_closed", "quota_wait", "relay_missed", "native_loop_lost", "unknown"]);
  assert.equal(fixture.generated.length, 15, "running/waiting/resuming + stalled 的 11 个旧原因与 null");
  for (const state of ["running", "waiting", "resuming"]) assert.ok(fixture.generated.some(f => f.id === `${state}/null`), `覆盖 ${state}`);
  for (const reason of [...fixture.oldReasons, "null"]) assert.ok(fixture.generated.some(f => f.id === `stalled/${reason}`), `覆盖 stalled/${reason}`);
  assert.ok(fixture.realHostSamples.length >= 4, "真实隔离宿主线上插件写出的文档快照");
  for (const sample of fixture.realHostSamples) assert.ok(sample.doc.loop && !("paused" in sample.doc) && !("obstruction" in sample.doc), sample.id);
});

test("154-B 唯一入口迁移：全部旧版状态×原因换算为新字段、去掉 loop、保留正文/历史且幂等", () => {
  for (const sample of [...fixture.generated, ...fixture.realHostSamples]) {
    const raw = sample.doc;
    const before = JSON.stringify(raw);
    const parsed = goalDocSchema.parse(raw);
    assert.equal(JSON.stringify(raw), before, `${sample.id}: 不修改原始持久化对象`);
    assert.equal(Object.prototype.hasOwnProperty.call(parsed, "loop"), false, `${sample.id}: 结果不含 loop`);
    assert.equal(parsed.text, raw.text, `${sample.id}: 正文保留`);
    assert.equal(parsed.revision, raw.revision);
    assert.equal(parsed.createdAt, raw.createdAt);
    assert.equal(parsed.updatedAt, raw.updatedAt);
    assert.equal(parsed.continuationCount, raw.continuationCount);
    assert.equal(parsed.maxContinuations, raw.maxContinuations);
    assert.equal(parsed.lastActiveProvider, raw.lastActiveProvider);
    assert.equal(parsed.lastActiveModel, raw.lastActiveModel);
    if (raw.history !== undefined) assert.deepEqual(parsed.history, raw.history, `${sample.id}: 修订历史原样保留`);
    const again = goalDocSchema.parse(parsed);
    assert.deepEqual(again, parsed, `${sample.id}: 迁移幂等`);

    const state = raw.loop.state;
    const reason = raw.loop.reason;
    const idle = decide({ doc: parsed, live: live() }, NOW);
    if (state === "running") {
      assert.equal(parsed.paused, undefined);
      assert.equal(parsed.obstruction, undefined);
      assert.equal(parsed.lastTurn, undefined);
      assert.equal(parsed.continuationIntent, undefined);
      assert.equal(idle.state, "unknown", `${sample.id}: 旧 running 空闲不猜不续跑`);
      assert.equal(idle.action, "none");
    } else if (state === "waiting") {
      assert.deepEqual(parsed.lastTurn, expectedLastTurn(raw), `${sample.id}: waiting 换算上一回合 completed`);
      assert.equal(parsed.paused, undefined);
      assert.equal(parsed.obstruction, undefined);
      assert.equal(parsed.continuationIntent, undefined);
      assert.equal(idle.state, "resuming");
      assert.equal(idle.action, "continue", `${sample.id}: 旧 waiting 正常续跑语义不变`);
    } else if (state === "resuming") {
      assert.deepEqual(parsed.lastTurn, expectedLastTurn(raw), `${sample.id}: resuming 换算 completed`);
      assert.deepEqual(parsed.continuationIntent, expectedIntent(raw), `${sample.id}: legacy-resuming 确认窗口`);
      assert.equal(parsed.paused, undefined);
      assert.equal(parsed.obstruction, undefined);
      const inside = decide({ doc: parsed, live: live() }, raw.loop.since + 1_000);
      assert.equal(inside.state, "resuming", `${sample.id}: 窗口内不重发`);
      assert.equal(inside.action, "none");
      assert.equal(inside.recheckAt, raw.loop.since + 30_000);
      const expired = decide({ doc: parsed, live: live() }, raw.loop.since + 40_000);
      assert.equal(expired.state, "blocked", `${sample.id}: 超窗转 relay_missed 不重发`);
      assert.equal(expired.reason, "relay_missed");
      assert.equal(expired.action, "none");
    } else if (state === "stalled") {
      assert.equal(parsed.lastTurn, undefined, `${sample.id}: stalled 无可靠上一回合结果不造 completed`);
      assert.equal(parsed.continuationIntent, undefined);
      if (reason === "user_paused") {
        assert.equal(parsed.paused, true);
        assert.equal(parsed.obstruction, undefined);
        assert.equal(idle.state, "paused");
        assert.equal(idle.action, "none");
      } else if (reason === "agent_closed" || reason === "agent_error" || reason === "max_continuations" || reason === null) {
        assert.equal(parsed.paused, undefined);
        assert.equal(parsed.obstruction, undefined, `${sample.id}: 旧实时镜像/空原因/已退役总次数上限丢弃结论`);
        assert.equal(idle.state, "unknown", `${sample.id}: 保持未知不自动续跑`);
        assert.equal(idle.action, "none");
      } else {
        assert.equal(parsed.paused, undefined);
        assert.deepEqual(parsed.obstruction, { reason, since: raw.loop.since }, `${sample.id}: stalled 原因无损换算`);
        const expectedState = reason === "user_stopped" ? "stopped" : "blocked";
        assert.equal(idle.state, expectedState);
        assert.equal(idle.reason, reason);
        assert.equal(idle.action, "none");
      }
    }
  }
});

test("154-B 线上旧版 agent_closed/agent_error 不再消失：未知可见、正文历史完整、更新后无 loop", async () => {
  for (const reason of ["agent_closed", "agent_error"]) {
    const raw = fixture.generated.find(f => f.id === `stalled/${reason}`)!.doc;
    const f = setup({ raw });
    try {
      await f.engine.startupScan(); await flush();
      assert.equal(f.sends.length, 0, `${reason}: 无可靠上一回合不自动续跑`);
      const visible = f.parsed();
      assert.ok(visible, `${reason}: 升级后仍可见可解析`);
      assert.equal(visible.text, raw.text);
      assert.deepEqual(visible.history, raw.history);
      assert.equal("loop" in visible, false);
      assert.equal(f.decide().state, "unknown");
      const updated = await f.engine.control({ agentId: "a", action: "update", text: `${raw.text}·升级后修改`, changeNote: "升级后更新", notify: false });
      assert.equal(updated.goal?.revision, raw.revision + 1);
      assert.equal(updated.goal?.history?.length, raw.history.length + 1);
      assert.deepEqual(updated.goal?.history?.slice(0, raw.history.length), raw.history, `${reason}: 旧历史逐条保持`);
      assert.equal(updated.goal?.history?.at(-1)?.text, `${raw.text}·升级后修改`);
      assert.equal(f.sends.length, 0);
      const stored = f.agent.metadata[GOAL_METADATA_KEY] as Record<string, any>;
      assert.equal("loop" in stored, false, `${reason}: 首次新写入持久化已迁移文档，无 loop`);
      assert.equal(stored.text, updated.goal?.text);
      assert.deepEqual(stored.history, updated.goal?.history);
    } finally { await f.cleanup(); }
  }
});

test("154-B 旧 paused：真实用户消息与切模型都不续跑不解除，仅显式继续才发送", async () => {
  const raw = fixture.generated.find(f => f.id === "stalled/user_paused")!.doc;
  const f = setup({ raw });
  try {
    await f.engine.startupScan(); await flush();
    assert.equal(f.decide().state, "paused");
    assert.equal(f.sends.length, 0);
    // 普通真实用户消息开始并正常完成。
    f.agent.status = "running";
    f.timeline = [{ turnId: "u1", item: { type: "user_message", text: "普通对话，不是继续目标" } }];
    await f.engine.onTurnBefore({ agent: { id: "a", provider: "antigravity" }, turnId: "u1" }); await flush(10);
    let stored = f.agent.metadata[GOAL_METADATA_KEY] as Record<string, any>;
    assert.equal(stored.paused, true, "真实用户消息开始仍保留 paused");
    assert.equal("loop" in stored, false);
    assert.equal(stored.obstruction, undefined);
    assert.equal(f.sends.length, 0);
    f.agent.status = "idle";
    f.timeline.push({ turnId: "u1", item: { type: "assistant_message", text: "好的" } });
    await f.engine.onTurnAfter({ agent: { id: "a", provider: "antigravity" }, turnId: "u1", outcome: { kind: "completed" } }); await flush();
    stored = f.agent.metadata[GOAL_METADATA_KEY] as Record<string, any>;
    assert.equal(stored.paused, true);
    assert.equal(stored.continuationCount, raw.continuationCount, "普通用户回合完成不消耗续跑次数");
    assert.equal(stored.awaitingAutoTurn, undefined);
    assert.equal(f.decide().state, "paused");
    assert.equal(f.sends.length, 0, "旧 paused 普通消息后零续跑");
    // 仅切模型，不重开会话、不发消息。
    f.agent.model = "fake-slow";
    f.engine.onAgentUpdate({ kind: "upsert", agent: { ...f.agent, metadata: { ...f.agent.metadata } } });
    f.clock.advance(200); await flush();
    stored = f.agent.metadata[GOAL_METADATA_KEY] as Record<string, any>;
    assert.equal(stored.paused, true, "切模型不解除旧 paused");
    assert.equal(stored.obstruction, undefined);
    assert.equal(stored.switchRelay, undefined);
    assert.equal("loop" in stored, false);
    assert.equal(stored.lastActiveModel, "fake-slow");
    assert.equal(f.sends.length, 0, "旧 paused 切模型零接力");
    assert.equal(f.decide().state, "paused");
    // 只有显式「继续」才解除并续跑一次。
    await f.engine.control({ agentId: "a", action: "resume" }); await flush();
    stored = f.agent.metadata[GOAL_METADATA_KEY] as Record<string, any>;
    assert.equal(stored.paused, undefined);
    assert.equal(stored.switchRelay, undefined);
    assert.equal(f.sends.length, 1);
    assert.ok(f.sends[0]!.text.includes(raw.text), "显式继续后按最新目标续跑");
    assert.equal(stored.continuationCount, 1);
  } finally { await f.cleanup(); }
});

test("154-B 旧 user_stopped：单纯切模型保持已停零接力；真实用户消息开始解除，正常完成后续跑", async () => {
  const raw = fixture.generated.find(f => f.id === "stalled/user_stopped")!.doc;
  const f = setup({ raw });
  try {
    await f.engine.startupScan(); await flush();
    assert.equal(f.decide().state, "stopped");
    assert.equal(f.decide().reason, "user_stopped");
    assert.equal(f.sends.length, 0);
    f.agent.model = "fake-slow";
    f.engine.onAgentUpdate({ kind: "upsert", agent: { ...f.agent, metadata: { ...f.agent.metadata } } });
    f.clock.advance(200); await flush();
    let stored = f.agent.metadata[GOAL_METADATA_KEY] as Record<string, any>;
    assert.deepEqual(stored.obstruction, { reason: "user_stopped", since: raw.loop.since }, "切模型保留手动停止阻碍");
    assert.equal(stored.switchRelay, undefined);
    assert.equal(stored.lastActiveModel, "fake-slow");
    assert.equal("loop" in stored, false);
    assert.equal(f.sends.length, 0, "旧 user_stopped 切模型不接力");
    assert.equal(f.decide().state, "stopped");
    // 真实用户消息开始新一轮：按派单145语义解除 user_stopped，正常结束后续跑一条。
    f.agent.status = "running";
    f.timeline = [{ turnId: "u2", item: { type: "user_message", text: "我发新消息继续把剩余工作做完" } }];
    await f.engine.onTurnBefore({ agent: { id: "a", provider: "antigravity" }, turnId: "u2" }); await flush(10);
    stored = f.agent.metadata[GOAL_METADATA_KEY] as Record<string, any>;
    assert.equal(stored.obstruction, undefined, "真实用户消息开始时解除旧 user_stopped");
    assert.equal(stored.continuationCount, 0);
    assert.equal(f.sends.length, 0);
    f.agent.status = "idle";
    f.timeline.push({ turnId: "u2", item: { type: "assistant_message", text: "已完成" } });
    await f.engine.onTurnAfter({ agent: { id: "a", provider: "antigravity" }, turnId: "u2", outcome: { kind: "completed" } }); await flush();
    stored = f.agent.metadata[GOAL_METADATA_KEY] as Record<string, any>;
    assert.equal(stored.obstruction, undefined);
    assert.equal(stored.lastTurn?.outcome, "completed");
    assert.equal(f.sends.length, 1);
    assert.ok(f.sends[0]!.text.startsWith("【目标模式续跑 1】"));
    assert.ok(f.sends[0]!.text.includes(raw.text));
    assert.equal(stored.continuationCount, 1);
  } finally { await f.cleanup(); }
});

test("R57-07 旧 running 次数用尽不再停/旧 waiting/旧 resuming 引擎启动语义", async () => {
  // R57-07：running 且 count=max 的旧文档已无总次数上限；没有真实上一回合结果，不猜不续跑、不写旧阻碍。
  const runningRaw = fixture.generated.find(f => f.id === "running/null")!.doc;
  const runningMax = { ...runningRaw, continuationCount: runningRaw.maxContinuations };
  {
    const f = setup({ raw: runningMax, start: NOW });
    try {
      await f.engine.startupScan(); await flush();
      assert.equal(f.decide().state, "unknown");
      assert.equal(f.decide().reason, null);
      assert.equal(f.parsed()?.obstruction, undefined);
      assert.equal(f.parsed()?.maxContinuations, runningRaw.maxContinuations);
      assert.equal(f.sends.length, 0);
    } finally { await f.cleanup(); }
  }
  // running count<max：旧运行结论不猜，空闲保持 unknown 零发送。
  {
    const f = setup({ raw: runningRaw, start: NOW });
    try {
      await f.engine.startupScan(); await flush();
      assert.equal(f.decide().state, "unknown");
      assert.equal(f.sends.length, 0);
    } finally { await f.cleanup(); }
  }
  // waiting：旧 waiting 换算上一回合 completed → 正常续跑一条。
  const waitingRaw = fixture.generated.find(f => f.id === "waiting/null")!.doc;
  {
    const f = setup({ raw: waitingRaw, start: waitingRaw.loop.since + 1_000 });
    try {
      await f.engine.startupScan(); await flush();
      assert.equal(f.sends.length, 1, "旧 waiting 空闲时正常续跑一次");
      assert.ok(f.sends[0]!.text.startsWith("【目标模式续跑 1】"));
      assert.ok(f.sends[0]!.text.includes(waitingRaw.text));
      assert.equal(f.parsed()?.continuationCount, 1);
    } finally { await f.cleanup(); }
  }
  // resuming：确认窗口内只等待不重发；超窗转 relay_missed，不重发不写 loop。
  const resumingRaw = fixture.generated.find(f => f.id === "resuming/null")!.doc;
  {
    const f = setup({ raw: resumingRaw, start: resumingRaw.loop.since + 1_000 });
    try {
      await f.engine.startupScan(); await flush();
      assert.equal(f.decide().state, "resuming");
      assert.equal(f.decide().action, "none");
      assert.equal(f.sends.length, 0, "旧 resuming 窗口内不重发");
      f.clock.advance(30_000); await flush();
      assert.equal(f.decide().state, "waiting_retry", "R57：旧 resuming 超窗仍不重发原意图，转为临时失败等待下一计划");
      assert.equal(f.decide().reason, "relay_missed");
      assert.equal(f.parsed()?.obstruction?.reason, "relay_missed");
      assert.equal(f.parsed()?.retryPlan?.reason, "relay_missed");
      assert.equal(f.sends.length, 0, "旧 resuming 超窗不重发");
      assert.equal("loop" in (f.agent.metadata[GOAL_METADATA_KEY] as Record<string, any>), false);
    } finally { await f.cleanup(); }
  }
});

test("154-B 已有新字段时以新字段为准，仅丢弃 loop；未知原因/状态不使文档消失", () => {
  const pausedRaw = fixture.generated.find(f => f.id === "stalled/user_paused")!.doc;
  const stoppedRaw = fixture.generated.find(f => f.id === "stalled/user_stopped")!.doc;
  // 新 paused:false 优先于旧 loop.stalled/user_paused（旧 runtime 的 fallback 不得覆盖新字段）。
  {
    const raw = { ...pausedRaw, paused: false };
    const parsed = goalDocSchema.parse(raw);
    assert.equal(parsed.paused, false);
    assert.equal(parsed.obstruction, undefined);
    assert.equal("loop" in parsed, false);
    assert.equal(decide({ doc: parsed, live: live() }, NOW).state, "unknown");
    assert.deepEqual(goalDocSchema.parse(parsed), parsed);
  }
  // 新 obstruction 优先于旧 loop 原因，只丢掉 loop。
  {
    const obstruction = { reason: "quota_wait", since: 123456, detail: "新字段阻碍" };
    const raw = { ...stoppedRaw, obstruction };
    const parsed = goalDocSchema.parse(raw);
    assert.deepEqual(parsed.obstruction, obstruction);
    assert.equal(parsed.paused, undefined);
    assert.equal(parsed.lastTurn, undefined);
    assert.equal("loop" in parsed, false);
    assert.equal(decide({ doc: parsed, live: live() }, NOW).reason, "quota_wait");
  }
  // 新 lastTurn/continuationIntent 优先，不再由旧 waiting/resuming 覆写或制造 legacy intent。
  {
    const waitingRaw = fixture.generated.find(f => f.id === "waiting/null")!.doc;
    const lastTurn = { turnId: "new-turn", outcome: "failed", message: "new failure", at: 777 };
    const parsedWaiting = goalDocSchema.parse({ ...waitingRaw, lastTurn });
    assert.deepEqual(parsedWaiting.lastTurn, lastTurn);
    assert.equal(parsedWaiting.continuationIntent, undefined);
    assert.equal("loop" in parsedWaiting, false);
    const resumingRaw = fixture.generated.find(f => f.id === "resuming/null")!.doc;
    const continuationIntent = { key: "new-key", turnId: "new-turn", at: 888, sentAt: 899 };
    const parsedResuming = goalDocSchema.parse({ ...resumingRaw, continuationIntent });
    assert.deepEqual(parsedResuming.continuationIntent, continuationIntent);
    assert.equal(parsedResuming.lastTurn, undefined, "已有新字段时不从旧 resuming 造 lastTurn");
    assert.equal("loop" in parsedResuming, false);
  }
  // 未知旧原因不得让整份文档解析失败：归为 unknown 阻碍，正文与其他字段保留。
  for (const unknownReason of ["future_reason_vNext", "", 123]) {
    const raw = { ...stoppedRaw, loop: { ...stoppedRaw.loop, reason: unknownReason } };
    const parsed = goalDocSchema.parse(raw);
    assert.equal(parsed.text, stoppedRaw.text);
    assert.equal(parsed.paused, undefined);
    if (unknownReason === "") {
      assert.equal(parsed.obstruction, undefined, "空原因等同无可靠结论，保持未知");
      assert.equal(decide({ doc: parsed, live: live() }, NOW).state, "unknown");
    } else {
      assert.equal(parsed.obstruction?.reason, "unknown", `未知原因 ${JSON.stringify(unknownReason)} 安全归为 unknown`);
      assert.equal(parsed.obstruction?.since, stoppedRaw.loop.since);
      assert.equal(decide({ doc: parsed, live: live() }, NOW).state, "blocked");
      assert.equal(decide({ doc: parsed, live: live() }, NOW).reason, "unknown");
    }
    assert.equal("loop" in parsed, false);
    assert.deepEqual(goalDocSchema.parse(parsed), parsed);
  }
  // 未知/畸形 loop 状态：只丢旧 loop，不拖垮目标。
  for (const loop of [{ state: "future_state", reason: "x", since: 1 }, { state: "stalled", reason: null }, "broken", 42, null]) {
    const raw = { ...stoppedRaw, loop };
    const parsed = goalDocSchema.parse(raw);
    assert.equal(parsed.text, stoppedRaw.text);
    assert.equal(parsed.paused, undefined);
    assert.equal(parsed.obstruction, undefined);
    assert.equal("loop" in parsed, false);
    assert.deepEqual(goalDocSchema.parse(parsed), parsed);
  }
  // 旧顶层实时镜像仍按派单150丢弃，且与旧 loop 共存时不残留在结果中。
  for (const legacy of ["agent_closed", "agent_error"]) {
    const raw = { ...stoppedRaw, obstruction: { reason: legacy, since: 1 }, lastTurn: { turnId: "tx", outcome: "failed", at: 2 } };
    const parsed = goalDocSchema.parse(raw);
    assert.equal(parsed.obstruction, undefined);
    assert.equal(parsed.lastTurn?.outcome, "failed");
    assert.equal("loop" in parsed, false);
  }
});

// ---- 与真实 GoalEngine 共用最小忠实宿主替身 ----
function createClock(start: number) {
  let current = start; let nextId = 1; const timers = new Map<number, { callback: () => void; at: number }>();
  return {
    now: () => current,
    setTimer: (callback: () => void, ms: number) => { const id = nextId++; timers.set(id, { callback, at: current + Math.max(0, ms) }); return id; },
    clearTimer: (id: number) => timers.delete(id),
    advance(ms: number) {
      const target = current + ms;
      for (;;) {
        let earliest: { id: number; callback: () => void; at: number } | null = null;
        for (const [id, timer] of timers) if (timer.at <= target && (earliest === null || timer.at < earliest.at)) earliest = { id, ...timer };
        if (!earliest) break;
        current = earliest.at; timers.delete(earliest.id); earliest.callback();
      }
      current = target;
    },
  };
}
const flush = async (rounds = 30) => { for (let i = 0; i < rounds; i++) await new Promise(r => setImmediate(r)); };

function setup({ raw, start = NOW }: { raw: Record<string, any>; start?: number }) {
  const clock = createClock(start);
  const sends: Array<{ text: string; messageId: string }> = [];
  const testRaw = { ...JSON.parse(JSON.stringify(raw)), agentId: "a" };
  const agent: GoalAgentSnapshot & { id: string; metadata: Record<string, any>; model: string | null } = {
    id: "a", provider: "antigravity", model: "fake-fast", status: "idle",
    metadata: { [GOAL_METADATA_KEY]: testRaw }, labels: {},
    backgroundWork: { count: 0 }, waitingOn: 0, localWaitingOn: 0, pendingPermissions: [],
  };
  let timeline: any[] = [];
  const api: GoalPaseoApi = { agents: {
    ref() { return {
      async refresh() { return { agent: { ...agent, metadata: { ...agent.metadata } } }; },
      async send(text: string, options?: { messageId?: string }) { sends.push({ text, messageId: options?.messageId ?? "" }); },
      async setMetadata(patch: Record<string, unknown>) { for (const [k, v] of Object.entries(patch)) { if (v === null) delete agent.metadata[k]; else agent.metadata[k] = JSON.parse(JSON.stringify(v)); } },
      timeline: { async refetch() { return { entries: timeline }; } },
    }; },
    async list(options: any) {
      if (options?.filter?.labels) return { entries: [], pageInfo: { hasMore: false } } as any;
      return { entries: [{ agent: { ...agent, metadata: { ...agent.metadata } } }], pageInfo: { hasMore: false } } as any;
    },
  } };
  const tx = new MetadataTransactionManager(api.agents);
  const engine = new GoalEngine({ tx, paseo: api, clock, nonce: () => "legacy-test", log: () => {}, continuationDelayMs: 1500, resumeWindowMs: 30_000, reconcileDebounceMs: 200 });
  return {
    clock, sends, agent, tx, engine,
    get timeline() { return timeline; }, set timeline(v: any[]) { timeline = v; },
    parsed(): GoalDoc | null { return parseGoalDoc(agent.metadata, "a"); },
    decide() { return decide({ doc: parseGoalDoc(agent.metadata, "a"), live: { status: agent.status, nextTurnPending: agent.nextTurnPending, waitingOn: agent.waitingOn, localWaitingOn: agent.localWaitingOn, backgroundWork: agent.backgroundWork ?? null, pendingPermissions: agent.pendingPermissions } }, clock.now()); },
    async cleanup() { await engine.dispose(); await tx.dispose(); },
  };
}
