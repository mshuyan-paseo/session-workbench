import { test } from "node:test";
import assert from "node:assert/strict";
import { GoalEngine, parseGoalDoc, type GoalPaseoApi } from "../../server/goal/engine.ts";
import { MetadataTransactionManager } from "../../server/metadata-tx.ts";
import { GOAL_METADATA_KEY, goalVisible, type GoalDoc } from "../../shared/goal/contracts.ts";
import { withPages } from "./helpers/timeline-pages.ts";

/**
 * 目标引擎回归套件：
 * 假宿主严格还原 Paseo 0.22.0 契约——refresh 权威新鲜读、send 的 messageId 判重
 * （同 id 同文本幂等、同 id 不同文本 agent_request_key_conflict）、tail wholeTurns
 * 时间线页、labels 子会话列表；时钟可注入，续跑延迟不靠真实 sleep。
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

interface FakeAgent {
  provider: string;
  model: string | null;
  status: string;
  metadata: Record<string, unknown>;
  backgroundWork?: { count: number };
  nextTurnPending?: boolean;
  waitingOn?: number;
  localWaitingOn?: number;
}

function createFakePaseo() {
  const agents = new Map<string, FakeAgent>();
  const timelines = new Map<string, Array<{ turnId: string | null; item: { type: string; text?: string; messageId?: string } }>>();
  const children: Array<{ agent: { status: string } }> = [];
  const sends: Array<{ agentId: string; text: string; messageId: string; activeTurnBehavior: string }> = [];
  // Paseo 0.22.0 send dedup contract: persistent receipt Map<messageId, text>.
  const receipts = new Map<string, string>();
  const refreshFailures = new Map<string, Error>();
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
          timeline: withPages({
            async refetch() { return { entries: timelines.get(agentId) ?? [] }; },
          }),
        };
      },
      async list() { return { entries: children, pageInfo: { hasMore: false } }; },
    },
  };
  return {
    api, agents, timelines, children, sends, receipts, refreshFailures,
    seed(agentId: string, patch: Partial<FakeAgent> = {}) {
      agents.set(agentId, { provider: "claude", model: "m1", status: "idle", metadata: {}, ...patch });
    },
    goal(agentId: string): GoalDoc | null {
      return parseGoalDoc(agents.get(agentId)?.metadata, agentId);
    },
    setTimeline(agentId: string, entries: Array<{ turnId: string | null; item: { type: string; text?: string; messageId?: string } }>) {
      timelines.set(agentId, entries);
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
  });
  const openRequest = (agentId: string, provider: string, overrides: Record<string, unknown> = {}) => ({
    agentId, provider, cwd: "/w", workspaceId: "ws", reason: "resume", purpose: "interactive", title: null,
    background: false, labels: {}, metadata: { ...(fake.agents.get(agentId)?.metadata ?? {}) },
    capabilities: { tools: true, disabledTools: [], appendSystemPrompt: true, mcpServers: false },
    appendSystemPrompt: [] as string[], tools: [] as any[], env: {}, mcpServers: {},
    ...overrides,
  }) as any;
  const turnBefore = (agentId: string, provider: string, turnId: string, userText: string, messageId?: string) => {
    fake.setTimeline(agentId, [{ turnId, item: { type: "user_message", text: userText, ...(messageId === undefined ? {} : { messageId }) } }]);
    return engine.onTurnBefore({ agent: { id: agentId, provider }, turnId });
  };
  const turnAfter = (agentId: string, provider: string, turnId: string, outcome: { kind: string }, assistantText = "普通回复") => {
    fake.setTimeline(agentId, [
      { turnId, item: { type: "user_message", text: "继续" } },
      { turnId, item: { type: "assistant_message", text: assistantText } },
    ]);
    return engine.onTurnAfter({ agent: { id: agentId, provider }, turnId, outcome });
  };
  return { ...fake, engine, clock, logs, tx, openRequest, turnBefore, turnAfter };
}

const flush = async (rounds = 12) => {
  for (let i = 0; i < rounds; i++) await new Promise(resolve => setImmediate(resolve));
};

// ---- /goal 识别与退出 ----

test("/goal 激活目标：记录 Provider/模型；原生段标记统一 null（派单 67 单轨）", async () => {
  const f = setup();
  f.seed("a", { provider: "antigravity", model: "gemini-3" });
  await f.turnBefore("a", "antigravity", "t1", "/goal 完成统一工作台");
  const goal = f.goal("a")!;
  assert.equal(goal.active, true);
  assert.equal(goal.status, "active");
  assert.equal(goal.text, "完成统一工作台");
  assert.equal(goal.revision, 1);
  assert.equal(goal.lastActiveProvider, "antigravity");
  assert.equal(goal.lastActiveModel, "gemini-3");
  assert.equal(goal.nativeGoalProvider, null, "单一权威引擎不再写原生段标记");
  assert.equal(goal.continuationCount, 0);
  assert.equal("maxContinuations" in goal, false, "R57 不再写总次数上限");
});

test("/goal clear 与 /goal cancel 退出目标模式", async () => {
  for (const command of ["/goal clear", "/goal cancel"]) {
    const f = setup();
    f.seed("a");
    await f.turnBefore("a", "claude", "t1", "/goal 目标");
    await f.turnBefore("a", "claude", "t2", command);
    const goal = f.goal("a")!;
    assert.equal(goal.active, false);
    assert.equal(goal.status, "cancelled");
    assert.equal(goalVisible(goal), false);
  }
});

test("turn.after 重复识别同一 /goal 不重复 bump revision（幂等）", async () => {
  const f = setup();
  f.seed("a");
  await f.turnBefore("a", "claude", "t1", "/goal 目标");
  f.setTimeline("a", [
    { turnId: "t1", item: { type: "user_message", text: "/goal 目标" } },
    { turnId: "t1", item: { type: "assistant_message", text: "收到" } },
  ]);
  await f.engine.onTurnAfter({ agent: { id: "a", provider: "claude" }, turnId: "t1", outcome: { kind: "completed" } });
  assert.equal(f.goal("a")!.revision, 1);
});

// ---- 面板控制：创建/编辑/删除 ----

test("面板 set 创建目标；update 默认发送权威变更通知（steer + 唯一 messageId）", async () => {
  const f = setup();
  f.seed("a");
  const created = await f.engine.control({ agentId: "a", action: "set", text: "目标甲" });
  assert.equal(created.goal!.text, "目标甲");
  assert.equal(created.goal!.active, true);
  assert.equal(f.sends.length, 0, "set 本身不发送通知");
  const updated = await f.engine.control({ agentId: "a", action: "update", text: "目标乙" });
  assert.equal(updated.goal!.revision, 2);
  assert.equal(f.sends.length, 1);
  assert.ok(f.sends[0]!.text.includes("目标乙"));
  assert.ok(f.sends[0]!.text.includes("revision 2"));
  assert.equal(f.sends[0]!.activeTurnBehavior, "steer");
  assert.match(f.sends[0]!.messageId, /^session-workbench:goal-update:a:2:n\d+$/);
});

test("update notify:false 只更新胶囊不发送；无目标时 update 明确报错", async () => {
  const f = setup();
  f.seed("a");
  await f.engine.control({ agentId: "a", action: "set", text: "目标" });
  await f.engine.control({ agentId: "a", action: "update", text: "新目标", notify: false });
  assert.equal(f.sends.length, 0);
  assert.equal(f.goal("a")!.text, "新目标");
  await assert.rejects(f.engine.control({ agentId: "b", action: "update", text: "x" }), /没有会话目标/);
});

test("SW-03: control(update) 拒绝 active===false（已删除/已完成/已取消）与已归档文档，零写入绝不复活旧计数/旧来源", async () => {
  for (const closeAction of ["delete", "complete", "cancel"] as const) {
    const f = setup();
    f.seed("a");
    await f.engine.control({ agentId: "a", action: "set", text: "旧目标" });
    const raw = f.agents.get("a")!.metadata[GOAL_METADATA_KEY] as GoalDoc;
    raw.continuationCount = 30;
    raw.origin = "ai";
    raw.history = [{ text: "旧历史", changeNote: "旧说明", source: "ai", at: 1 }];
    await f.engine.control({ agentId: "a", action: closeAction });
    const before = JSON.stringify(f.agents.get("a")!.metadata[GOAL_METADATA_KEY]);
    await assert.rejects(f.engine.control({ agentId: "a", action: "update", text: "尝试复活" }), /没有生效/);
    assert.equal(JSON.stringify(f.agents.get("a")!.metadata[GOAL_METADATA_KEY]), before, `${closeAction} 文档绝不被 update 修改`);
    assert.equal(f.sends.length, 0);
  }
  const fa = setup();
  fa.seed("a");
  await fa.engine.control({ agentId: "a", action: "set", text: "归档目标" });
  await fa.engine.archive("a");
  const beforeArchived = JSON.stringify(fa.agents.get("a")!.metadata[GOAL_METADATA_KEY]);
  await assert.rejects(fa.engine.control({ agentId: "a", action: "update", text: "尝试复活归档" }), /没有生效/);
  assert.equal(JSON.stringify(fa.agents.get("a")!.metadata[GOAL_METADATA_KEY]), beforeArchived);
});

test("删除目标：运行中同步发退出指令；空闲只关闭；取消待发续跑定时器", async () => {
  const f = setup();
  f.seed("a", { provider: "antigravity", status: "running" });
  await f.turnBefore("a", "antigravity", "t1", "/goal 目标");
  // 上一回合正常结束（切到 idle 让引擎判定）→ 发出一次续跑并挂确认窗口定时器；删除必须取消它。
  f.agents.get("a")!.status = "idle";
  await f.turnAfter("a", "antigravity", "t1", { kind: "completed" });
  await flush();
  assert.equal(f.sends.length, 1, "正常完成先有一次续跑");
  assert.ok(f.clock.pending() >= 1, "确认窗口定时器在位");
  f.agents.get("a")!.status = "running";
  const sentBeforeDelete = f.sends.length;
  const deleted = await f.engine.control({ agentId: "a", action: "delete" });
  assert.equal(deleted.goal!.active, false);
  assert.equal(deleted.goal!.status, "deleted");
  assert.equal(f.clock.pending(), 0);
  assert.equal(f.sends.length, sentBeforeDelete + 1);
  const exitSend = f.sends[f.sends.length - 1]!;
  assert.ok(exitSend.text.includes("<!-- GOAL_CANCELLED -->"));
  assert.match(exitSend.messageId, /^session-workbench:goal-exit:a:1:n\d+$/);
  f.clock.advance(2000);
  await flush();
  assert.equal(f.sends.length, sentBeforeDelete + 1, "删除后绝不续跑");

  const f2 = setup();
  f2.seed("a", { status: "idle" });
  await f2.engine.control({ agentId: "a", action: "set", text: "目标" });
  await f2.engine.control({ agentId: "a", action: "delete" });
  assert.equal(f2.sends.length, 0, "空闲删除不发退出指令");
});

test("complete/cancel 关闭目标并隐藏胶囊", async () => {
  const f = setup();
  f.seed("a");
  await f.engine.control({ agentId: "a", action: "set", text: "目标" });
  await f.engine.control({ agentId: "a", action: "complete" });
  assert.equal(f.goal("a")!.status, "completed");
  assert.equal(goalVisible(f.goal("a")), false);
  await f.engine.control({ agentId: "a", action: "set", text: "再来" });
  await f.engine.control({ agentId: "a", action: "cancel" });
  assert.equal(f.goal("a")!.status, "cancelled");
});

// ---- open.before 注入 ----

test("open.before 注入权威规则与启动/更新/完成/取消工具；目标文本为最高权威", async () => {
  const f = setup();
  f.seed("a");
  await f.engine.control({ agentId: "a", action: "set", text: "统一工作台目标全文" });
  const result = f.engine.onOpenBefore(f.openRequest("a", "claude"))!;
  assert.ok(result);
  // 派单 73-A：交互式根会话始终注入全部 4 个目标工具；目标生效时另注入完整权威规则。
  assert.equal(result.tools.length, 4);
  assert.deepEqual(result.tools.map((tool: any) => tool.name).sort(), ["session_goal_cancel", "session_goal_complete", "session_goal_start", "session_goal_update"]);
  const prompt = result.appendSystemPrompt!.join("\n");
  assert.ok(prompt.includes("统一工作台目标全文"));
  assert.ok(prompt.includes("最高权威"));
  assert.ok(prompt.includes("<!-- GOAL_COMPLETE -->"));
});

test("capabilities 降级：tools=false 只注入规则；appendSystemPrompt=false 不注入规则；两者皆 false 不注入", async () => {
  const f = setup();
  f.seed("a");
  await f.engine.control({ agentId: "a", action: "set", text: "目标" });
  const noTools = f.engine.onOpenBefore(f.openRequest("a", "claude", { capabilities: { tools: false, disabledTools: [], appendSystemPrompt: true, mcpServers: false } }))!;
  assert.equal(noTools.tools.length, 0);
  assert.ok(noTools.appendSystemPrompt!.length > 0);
  const noPrompt = f.engine.onOpenBefore(f.openRequest("a", "claude", { capabilities: { tools: true, disabledTools: [], appendSystemPrompt: false, mcpServers: false } }))!;
  assert.equal(noPrompt.tools.length, 4);
  assert.equal(noPrompt.appendSystemPrompt!.length, 0);
  const neither = f.engine.onOpenBefore(f.openRequest("a", "claude", { capabilities: { tools: false, disabledTools: [], appendSystemPrompt: false, mcpServers: false } }));
  assert.equal(neither, undefined);
  const disabled = f.engine.onOpenBefore(f.openRequest("a", "claude", { capabilities: { tools: true, disabledTools: ["session_goal_complete"], appendSystemPrompt: true, mcpServers: false } }))!;
  assert.deepEqual(disabled.tools.map((tool: any) => tool.name), ["session_goal_start", "session_goal_update", "session_goal_cancel"]);
});

test("后台/子会话/非交互会话不注入；无目标或已归档注入全部 4 工具但后三者确定性拒绝（派单 73-A）", async () => {
  const f = setup();
  f.seed("a");
  await f.engine.control({ agentId: "a", action: "set", text: "目标" });
  assert.equal(f.engine.onOpenBefore(f.openRequest("a", "claude", { background: true })), undefined);
  assert.equal(f.engine.onOpenBefore(f.openRequest("a", "claude", { purpose: "history" })), undefined);
  assert.equal(f.engine.onOpenBefore(f.openRequest("a", "claude", { labels: { "paseo.parent-agent-id": "parent" } })), undefined);
  // 无目标的交互式根会话：注入全部 4 个目标工具与简短提示，不注入权威规则（派单 73-A）；
  // 无生效目标时 update/complete/cancel 调用确定性拒绝零写入（见 mid-session.test.ts）。
  const noGoal = f.engine.onOpenBefore(f.openRequest("b", "claude"))!;
  assert.deepEqual(noGoal.tools.map((tool: any) => tool.name).sort(), ["session_goal_cancel", "session_goal_complete", "session_goal_start", "session_goal_update"]);
  assert.ok(!noGoal.appendSystemPrompt!.join("\n").includes("最高权威"));
  await f.engine.archive("a");
  // 已归档：目标不可见，同样注入全部 4 个工具（后三者调用确定性拒绝）。
  const archived = f.engine.onOpenBefore(f.openRequest("a", "claude"))!;
  assert.deepEqual(archived.tools.map((tool: any) => tool.name).sort(), ["session_goal_cancel", "session_goal_complete", "session_goal_start", "session_goal_update"]);
});

// ---- 跨 Provider 接力续跑 ----

test("R56 切换 Provider：上一回合 completed 也按切换接力（同 turnId 已续跑过不受阻）延迟发送一次并原子计数；不改写旧基线直到切换落定", async () => {
  const f = setup();
  f.seed("a", { provider: "antigravity", model: "gemini-3" });
  await f.turnBefore("a", "antigravity", "t1", "/goal 跨 Provider 目标");
  // 上一回合由宿主报告 completed 的事实（不是靠 idle 猜）。
  const doc = f.goal("a")!;
  doc.lastTurn = { turnId: "t1", outcome: "completed", at: BASE };
  f.agents.get("a")!.metadata[GOAL_METADATA_KEY] = doc;
  const result = f.engine.onOpenBefore(f.openRequest("a", "claude"))!;
  assert.ok(result.appendSystemPrompt!.join("\n").includes("跨 Provider 目标"));
  // 宿主应用 Provider 切换：快照 provider 随之变化。
  f.agents.get("a")!.provider = "claude";
  await flush();
  const afterOpen = f.goal("a")!;
  assert.equal(afterOpen.lastActiveProvider, "antigravity", "open.before 不提前改写基线；等待延迟判定确认切换");
  assert.equal("loop" in afterOpen, false, "不再写 loop.resuming 结论");
  assert.equal(f.sends.length, 0, "延迟未到不续跑");
  f.clock.advance(1500);
  await flush();
  assert.equal(f.sends.length, 1);
  assert.ok(f.sends[0]!.text.includes("跨 Provider 目标"));
  assert.ok(f.sends[0]!.text.includes("接力"));
  assert.match(f.sends[0]!.messageId, /^session-workbench:goal-relay:a:1:n\d+$/);
  const goal = f.goal("a")!;
  assert.equal(goal.continuationCount, 1);
  assert.equal(goal.lastActiveProvider, "claude");
});

test("切换 Provider 后会话运行中/已有新轮排队：不接力", async () => {
  for (const patch of [{ status: "running" }, { nextTurnPending: true }]) {
    const f = setup();
    f.seed("a", { provider: "antigravity" });
    await f.turnBefore("a", "antigravity", "t1", "/goal 目标");
    Object.assign(f.agents.get("a")!, patch);
    f.engine.onOpenBefore(f.openRequest("a", "claude"));
    f.clock.advance(1500);
    await flush();
    assert.equal(f.sends.length, 0);
  }
});

test("等待活跃子会话或后台工作：接力与回合续跑都不催促", async () => {
  const f = setup();
  f.seed("a", { provider: "antigravity" });
  await f.turnBefore("a", "antigravity", "t1", "/goal 目标");
  f.children.push({ agent: { status: "running" } });
  f.engine.onOpenBefore(f.openRequest("a", "claude"));
  f.clock.advance(1500);
  await flush();
  assert.equal(f.sends.length, 0, "活跃子会话不接力");
  f.children.length = 0;
  f.agents.get("a")!.backgroundWork = { count: 1 };
  await f.turnAfter("a", "claude", "t2", { kind: "completed" });
  await flush();
  assert.equal(f.sends.length, 0, "后台工作不续跑");
  f.agents.get("a")!.backgroundWork = { count: 0 };
  f.children.push({ agent: { status: "initializing" } });
  await f.turnAfter("a", "claude", "t3", { kind: "completed" });
  await flush();
  assert.equal(f.sends.length, 0, "initializing 子会话不续跑");
});

// ---- 回合续跑 ----

test("非 antigravity Provider 回合完成：通用续跑 + 原子计数 + turnId 防重", async () => {
  const f = setup();
  f.seed("a", { provider: "claude" });
  await f.engine.control({ agentId: "a", action: "set", text: "通用目标" });
  await f.turnAfter("a", "claude", "t1", { kind: "completed" });
  await flush();
  assert.equal(f.sends.length, 1);
  assert.ok(f.sends[0]!.text.includes("通用目标"));
  assert.ok(f.sends[0]!.text.includes("【目标模式续跑 1】"));
  assert.ok(!f.sends[0]!.text.includes("/30"));
  // 派单 73-A：续跑 ref 定长 r{revision}-c{序号}-{turnId sha256 前 8 位}，不再拼接原始 turnId。
  assert.match(f.sends[0]!.messageId, /^session-workbench:goal-continue:a:r1-c1-[0-9a-f]{8}:n\d+$/);
  const goal = f.goal("a")!;
  assert.equal(goal.continuationCount, 1);
  assert.equal(goal.lastContinuedTurnId, "t1");
  // 同一 turn 再来一次不重复续跑。
  await f.turnAfter("a", "claude", "t1", { kind: "completed" });
  await flush();
  assert.equal(f.sends.length, 1);
  // 新 turn 继续续跑。
  await f.turnAfter("a", "claude", "t2", { kind: "completed" });
  await flush();
  assert.equal(f.sends.length, 2);
  assert.equal(f.goal("a")!.continuationCount, 2);
});

test("同 Provider 切模型：回合完成后继续续跑", async () => {
  const f = setup();
  f.seed("a", { provider: "claude", model: "m1" });
  await f.engine.control({ agentId: "a", action: "set", text: "目标" });
  f.agents.get("a")!.model = "m2";
  await f.turnAfter("a", "claude", "t1", { kind: "completed" });
  await flush();
  assert.equal(f.sends.length, 1);
  assert.equal(f.goal("a")!.lastActiveModel, "m2");
});

test("canceled（用户 Stop）与 failed 回合绝不续跑", async () => {
  for (const outcome of [{ kind: "canceled", reason: "user" }, { kind: "failed", error: { message: "boom" } }]) {
    const f = setup();
    f.seed("a");
    await f.engine.control({ agentId: "a", action: "set", text: "目标" });
    await f.turnAfter("a", "claude", "t1", outcome);
    await flush();
    assert.equal(f.sends.length, 0);
    assert.equal(f.goal("a")!.active, true, "目标不因失败/取消回合而关闭");
  }
});

test("antigravity 同段回合结束由引擎统一续跑（派单 67 单轨，无原生宽限让出）", async () => {
  const f = setup();
  f.seed("a", { provider: "antigravity", model: "gemini-3" });
  await f.turnBefore("a", "antigravity", "t1", "/goal 原生目标");
  await f.turnAfter("a", "antigravity", "t1", { kind: "completed" });
  await flush();
  assert.equal(f.sends.length, 1, "回合结束引擎立即续跑，不再让位原生 Stop hook");
  assert.ok(f.sends[0]!.text.includes("原生目标"));
});

test("切号重开：上一回合 completed 事实在位时 resume 重开延迟接力续跑并原子计数", async () => {
  const f = setup();
  f.seed("a", { provider: "antigravity", model: "gemini-3" });
  await f.turnBefore("a", "antigravity", "t1", "/goal 切号后仍要完成的目标");
  assert.equal(f.goal("a")!.nativeGoalProvider, null, "派单 67 单轨：创建即不写原生段");
  const fact = f.goal("a")!;
  fact.lastTurn = { turnId: "t1", outcome: "completed", at: BASE };
  f.agents.get("a")!.metadata[GOAL_METADATA_KEY] = fact;
  // 模拟 antigravity-accounts 切号 server restart：agy 本地会话 DB 无独立 /goal 持久化，
  // 原生 Stop hook 随重启丢失；同 Provider、reason resume 重开，目标仍 active。
  const result = f.engine.onOpenBefore(f.openRequest("a", "antigravity", { reason: "resume" }))!;
  assert.ok(result.appendSystemPrompt!.join("\n").includes("切号后仍要完成的目标"));
  await flush();
  assert.equal(f.goal("a")!.nativeGoalProvider, null, "重开立即清空原生段，不再指望 agy 内存 Stop hook");
  assert.equal(f.goal("a")!.active, true);
  assert.equal(f.sends.length, 0, "短延迟未到不发送");
  f.clock.advance(1500);
  await flush();
  assert.equal(f.sends.length, 1, "插件接管空闲接力续跑");
  assert.ok(f.sends[0]!.text.includes("切号后仍要完成的目标"));
  assert.match(f.sends[0]!.messageId, /^session-workbench:goal-relay:a:1:n\d+$/);
  assert.equal(f.goal("a")!.continuationCount, 1);
  // 原生同段跳过不再适用：后续回合续跑同样由插件接管。
  // R2：真实宿主每回合都有 turn.before；t2 是 relay 消息被受理后的自动回合（同 messageId，不是新的真实用户回合）。
  f.agents.get("a")!.status = "running";
  await f.turnBefore("a", "antigravity", "t2", "继续", f.sends[0]!.messageId);
  f.agents.get("a")!.status = "idle";
  await f.turnAfter("a", "antigravity", "t2", { kind: "completed" });
  await flush();
  assert.equal(f.sends.length, 2);
  assert.equal(f.goal("a")!.continuationCount, 2);
});

test("切号重开：reason create 在 completed 事实在位时同样延迟接管；运行中重开不催促", async () => {
  const f = setup();
  f.seed("a", { provider: "antigravity", model: "gemini-3" });
  await f.turnBefore("a", "antigravity", "t1", "/goal 目标");
  const fact = f.goal("a")!;
  fact.lastTurn = { turnId: "t1", outcome: "completed", at: BASE };
  f.agents.get("a")!.metadata[GOAL_METADATA_KEY] = fact;
  f.engine.onOpenBefore(f.openRequest("a", "antigravity", { reason: "create" }));
  await flush();
  assert.equal(f.goal("a")!.nativeGoalProvider, null);
  f.clock.advance(1500);
  await flush();
  assert.equal(f.sends.length, 1);

  // 重开后用户已附带新 prompt 开新轮（running）：接力保守跳过。
  const f2 = setup();
  f2.seed("a", { provider: "antigravity", status: "running" });
  await f2.turnBefore("a", "antigravity", "t1", "/goal 目标");
  const fact2 = f2.goal("a")!;
  fact2.lastTurn = { turnId: "t1", outcome: "completed", at: BASE };
  f2.agents.get("a")!.metadata[GOAL_METADATA_KEY] = fact2;
  f2.engine.onOpenBefore(f2.openRequest("a", "antigravity", { reason: "resume" }));
  await flush();
  assert.equal(f2.goal("a")!.nativeGoalProvider, null, "运行中重开也立即清空原生段");
  f2.clock.advance(1500);
  await flush();
  assert.equal(f2.sends.length, 0, "运行中不催促");
});

test("续跑次数含义改为无人参与连续自动续跑次数：真实用户消息清零后重新续跑（达到上限停止见 reconcile 套件）", async () => {
  const f = setup();
  f.seed("a");
  await f.engine.control({ agentId: "a", action: "set", text: "目标" });
  (f.agents.get("a")!.metadata[GOAL_METADATA_KEY] as GoalDoc).continuationCount = 30;
  await f.turnAfter("a", "claude", "t1", { kind: "completed" });
  await flush();
  assert.equal(f.goal("a")!.continuationCount, 1, "真实用户回合正常结束清零旧计数并续跑一次（0→1）");
  assert.equal(f.sends.length, 1);
  assert.equal(f.goal("a")!.active, true);
});

test("GOAL_COMPLETE / GOAL_CANCELLED 标记自动关闭目标并隐藏胶囊", async () => {
  const f = setup();
  f.seed("a");
  await f.engine.control({ agentId: "a", action: "set", text: "目标" });
  await f.turnAfter("a", "claude", "t1", { kind: "completed" }, "工作完成 <!-- GOAL_COMPLETE -->");
  await flush();
  assert.equal(f.goal("a")!.status, "completed");
  assert.equal(goalVisible(f.goal("a")), false);
  assert.equal(f.sends.length, 0, "完成标记不再续跑");

  const f2 = setup();
  f2.seed("a");
  await f2.engine.control({ agentId: "a", action: "set", text: "目标" });
  await f2.turnAfter("a", "claude", "t1", { kind: "completed" }, "用户已取消 <!-- GOAL_CANCELLED -->");
  await flush();
  assert.equal(f2.goal("a")!.status, "cancelled");
  assert.equal(goalVisible(f2.goal("a")), false);
});

// ---- 进程安全 ----

test("send 判重契约：唯一 messageId 绝不冲突；替身严格还原 0.22.0 语义", async () => {
  const f = setup();
  f.seed("a");
  await f.engine.control({ agentId: "a", action: "set", text: "目标" });
  await f.turnAfter("a", "claude", "t1", { kind: "completed" });
  f.agents.get("a")!.status = "running";
  await f.turnBefore("a", "claude", "t2", "继续", "session-workbench:goal-update:a:r2-wait-t2");
  f.agents.get("a")!.status = "idle";
  await f.turnAfter("a", "claude", "t2", { kind: "completed" });
  await flush();
  assert.equal(f.sends.length, 2);
  assert.notEqual(f.sends[0]!.messageId, f.sends[1]!.messageId);
  for (const send of f.sends) {
    assert.ok(send.messageId.includes("a"));
    assert.ok(send.messageId.includes("goal-continue"));
  }
  // 替身契约自检：同 id 同文本幂等；同 id 不同文本永久冲突。
  const handle = f.api.agents.ref("a");
  await handle.send("文本", { messageId: "fixed" });
  await handle.send("文本", { messageId: "fixed" });
  await assert.rejects(handle.send("不同文本", { messageId: "fixed" }), /agent_request_key_conflict/);
});

test("后台失败零 unhandledRejection：统一捕获并脱敏记录", async () => {
  const unhandled: unknown[] = [];
  const listener = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", listener);
  try {
    const f = setup();
    f.seed("a", { provider: "antigravity" });
    await f.engine.control({ agentId: "a", action: "set", text: "目标" });
    f.refreshFailures.set("a", new Error("token=abcdefghijklmnop 刷新失败"));
    f.engine.onOpenBefore(f.openRequest("a", "claude"));
    f.clock.advance(1500);
    await flush();
    assert.equal(unhandled.length, 0);
    assert.equal(f.sends.length, 0);
    assert.ok(f.logs.some(line => line.includes("[REDACTED]")), "失败日志经统一脱敏");
    assert.ok(f.logs.every(line => !line.includes("abcdefghijklmnop")));
  } finally {
    process.off("unhandledRejection", listener);
  }
});

test("dispose 取消全部定时器：到期不再接力", async () => {
  const f = setup();
  f.seed("a", { provider: "antigravity" });
  await f.engine.control({ agentId: "a", action: "set", text: "目标" });
  const fact = f.goal("a")!;
  fact.lastTurn = { turnId: "t1", outcome: "completed", at: BASE };
  f.agents.get("a")!.metadata[GOAL_METADATA_KEY] = fact;
  f.engine.onOpenBefore(f.openRequest("a", "claude"));
  assert.equal(f.clock.pending(), 1);
  await f.engine.dispose();
  assert.equal(f.clock.pending(), 0);
  f.clock.advance(5000);
  await flush();
  assert.equal(f.sends.length, 0);
  await f.tx.dispose();
});

test("目标工具：session_goal_complete / session_goal_cancel 经引擎关闭目标", async () => {
  const f = setup();
  f.seed("a");
  await f.engine.control({ agentId: "a", action: "set", text: "目标" });
  const result = f.engine.onOpenBefore(f.openRequest("a", "claude"))!;
  const complete = result.tools.find((tool: any) => tool.name === "session_goal_complete")!;
  const cancel = result.tools.find((tool: any) => tool.name === "session_goal_cancel")!;
  const context = { agent: { id: "a" }, paseo: f.api, notifications: {}, signal: new AbortController().signal } as any;
  const ok = await complete.execute({}, context) as any;
  assert.equal(ok.structuredContent.ok, true);
  assert.equal(f.goal("a")!.status, "completed");
  await f.engine.control({ agentId: "a", action: "set", text: "再来" });
  const cancelled = await cancel.execute({}, context) as any;
  assert.equal(cancelled.structuredContent.ok, true);
  assert.equal(f.goal("a")!.status, "cancelled");
});

// ---- 第 2 轮验收返工回归（Dimension 0 真实宿主契约偏差） ----

test("跨主机子会话等待：waitingOn/localWaitingOn 优先于 idle 判定，不接力不续跑", async () => {
  const f = setup();
  // 真实 Paseo 0.22.0 agent-projections：等待远程子会话回调时 status 仍 idle、
  // backgroundWork 为空、本机 agents.list 查不到远程子会话，权威字段是 waitingOn。
  f.seed("a", { provider: "antigravity", waitingOn: 2 });
  await f.turnBefore("a", "antigravity", "t1", "/goal 跨主机目标");
  f.agents.get("a")!.backgroundWork = { count: 0 };
  f.engine.onOpenBefore(f.openRequest("a", "claude"));
  f.clock.advance(1500);
  await flush();
  assert.equal(f.sends.length, 0, "waitingOn>0 不接力");
  await f.turnAfter("a", "claude", "t2", { kind: "completed" });
  await flush();
  assert.equal(f.sends.length, 0, "waitingOn>0 不续跑");
  // localWaitingOn 同样权威。
  f.agents.get("a")!.waitingOn = 0;
  f.agents.get("a")!.localWaitingOn = 1;
  f.agents.get("a")!.status = "running";
  await f.turnBefore("a", "claude", "t3", "继续", "session-workbench:goal-update:a:r2-wait-t3");
  f.agents.get("a")!.status = "idle";
  await f.turnAfter("a", "claude", "t3", { kind: "completed" });
  await flush();
  assert.equal(f.sends.length, 0, "localWaitingOn>0 不续跑");
  // 等待清零后恢复正常续跑。
  f.agents.get("a")!.localWaitingOn = 0;
  f.agents.get("a")!.status = "running";
  await f.turnBefore("a", "claude", "t4", "继续", "session-workbench:goal-update:a:r2-wait-t4");
  f.agents.get("a")!.status = "idle";
  await f.turnAfter("a", "claude", "t4", { kind: "completed" });
  await flush();
  assert.equal(f.sends.length, 1, "等待清零后恢复续跑");
});

test("切模型续跑：插件接管后连续多回合持续续跑并清空原生段", async () => {
  const f = setup();
  f.seed("a", { provider: "antigravity", model: "gemini-3" });
  await f.turnBefore("a", "antigravity", "t1", "/goal 切模型目标");
  // 同 Provider 切模型（未重开）：turn-2 因模型不同触发续跑。
  f.agents.get("a")!.model = "gemini-4";
  f.agents.get("a")!.status = "running";
  await f.turnBefore("a", "antigravity", "t2", "继续", "session-workbench:goal-update:a:r2-model-t2");
  f.agents.get("a")!.status = "idle";
  await f.turnAfter("a", "antigravity", "t2", { kind: "completed" });
  await flush();
  assert.equal(f.sends.length, 1, "turn-2 切模型续跑");
  assert.equal(f.goal("a")!.nativeGoalProvider, null, "插件一旦接管续跑即清空原生段");
  // turn-3：模型已相等，若保留原生段会静默停跑。
  f.agents.get("a")!.status = "running";
  await f.turnBefore("a", "antigravity", "t3", "继续", "session-workbench:goal-update:a:r2-model-t3");
  f.agents.get("a")!.status = "idle";
  await f.turnAfter("a", "antigravity", "t3", { kind: "completed" });
  await flush();
  assert.equal(f.sends.length, 2, "turn-3 必须继续续跑，不得静默停跑");
  assert.equal(f.goal("a")!.continuationCount, 2);
});

test("代码块/行内代码中的标记不误关闭目标；真实正文标记正常关闭", async () => {
  const f = setup();
  f.seed("a");
  await f.engine.control({ agentId: "a", action: "set", text: "目标" });
  await f.turnAfter("a", "claude", "t1", { kind: "completed" }, "规则解释：不要随意输出 `<!-- GOAL_COMPLETE -->` 标记");
  await flush();
  assert.equal(f.goal("a")!.active, true, "行内代码引用不关闭目标");
  await f.turnAfter("a", "claude", "t2", { kind: "completed" }, "示例：\n```\n<!-- GOAL_COMPLETE -->\n<!-- GOAL_CANCELLED -->\n```\n解释结束");
  await flush();
  assert.equal(f.goal("a")!.active, true, "围栏代码块引用不关闭目标");
  await f.turnAfter("a", "claude", "t3", { kind: "completed" }, "全部工作完成 <!-- GOAL_COMPLETE -->");
  await flush();
  assert.equal(f.goal("a")!.status, "completed", "真实正文标记正常关闭");
});

test("set 通知：新建发启动通知；替换生效目标发变更通知（派单 67 语义收口）", async () => {
  const f = setup();
  f.seed("a");
  await f.engine.control({ agentId: "a", action: "set", text: "新目标" });
  assert.equal(f.sends.length, 0, "缺省 notify 仅保存");
  await f.engine.control({ agentId: "a", action: "set", text: "新目标2", notify: false });
  assert.equal(f.sends.length, 0, "notify:false 仅保存");
  // 新建（尚无目标）notify:true → 启动通知。
  const f2 = setup();
  f2.seed("a");
  await f2.engine.control({ agentId: "a", action: "set", text: "首个目标", notify: true });
  assert.equal(f2.sends.length, 1, "新建 notify:true 发送启动通知");
  assert.match(f2.sends[0]!.messageId, /^session-workbench:goal-set:a:1:n\d+$/);
  assert.ok(f2.sends[0]!.text.includes("首个目标"));
  assert.ok(f2.sends[0]!.text.includes("会话目标已设置"));
  assert.equal(f2.sends[0]!.activeTurnBehavior, "steer");
  // 替换已有生效目标 notify:true → 变更通知（不再误发启动通知）。
  await f2.engine.control({ agentId: "a", action: "set", text: "替换目标", notify: true });
  assert.equal(f2.sends.length, 2);
  assert.match(f2.sends[1]!.messageId, /^session-workbench:goal-update:a:2:n\d+$/);
  assert.ok(f2.sends[1]!.text.includes("替换目标"));
  assert.ok(f2.sends[1]!.text.includes("会话目标变更"));
  assert.equal(f2.sends[1]!.activeTurnBehavior, "steer");
});

test("set 通知发送失败：目标已保存并明确报错（与 update 同语义）", async () => {
  const f = setup();
  f.seed("a");
  const originalRef = f.api.agents.ref.bind(f.api.agents);
  f.api.agents.ref = (id: string) => {
    const handle = originalRef(id);
    return { ...handle, send: async () => { throw new Error("宿主暂时不可用"); } };
  };
  await assert.rejects(
    f.engine.control({ agentId: "a", action: "set", text: "目标", notify: true }),
    /目标已保存，但通知发送失败/,
  );
  assert.equal(f.goal("a")!.text, "目标", "目标本体已保存");
});

// ---- R109：旧目标已关闭后再次 set(notify:true) 是新建目标，不是整体替换 ----

/**
 * completed / deleted / cancelled 三种已关闭旧目标之后再次 set(notify:true)：
 * - 必须发 goal-set 启动通知（buildGoalStartMessage），绝不发 goal-update / "旧目标及未完成步骤作废"；
 * - revision 沿用旧文档单调递增（既有 REQ-18/20 契约，避免回退到 1 后与旧 revision 标识混淆）；
 * - createdAt 必须取本次 now（全新目标），绝不沿用已关闭旧目标的创建时间。
 */
async function assertSetAfterClosedSendsStart(
  closeAction: "complete" | "delete" | "cancel",
  closedStatus: "completed" | "deleted" | "cancelled",
) {
  const f = setup();
  f.seed("a");
  await f.engine.control({ agentId: "a", action: "set", text: "旧目标" });
  const old = f.goal("a")!;
  assert.equal(old.revision, 1);
  assert.equal(old.createdAt, BASE);
  assert.equal(f.sends.length, 0);
  await f.engine.control({ agentId: "a", action: closeAction });
  const closed = f.goal("a")!;
  assert.equal(closed.status, closedStatus, `${closeAction} 应把旧目标关闭为 ${closedStatus}`);
  assert.equal(closed.active, false);
  assert.equal(goalVisible(closed), false, `${closedStatus} 旧目标不可见`);
  assert.equal(f.sends.length, 0, "空闲关闭不发退出/结束通知");
  f.clock.advance(60_000);
  const now = BASE + 60_000;
  const result = await f.engine.control({ agentId: "a", action: "set", text: `${closedStatus} 后的新目标`, notify: true });
  const goal = result.goal!;
  assert.equal(goal.text, `${closedStatus} 后的新目标`);
  assert.equal(goal.active, true);
  assert.equal(goal.status, "active");
  assert.equal(goal.archivedAt, null);
  assert.equal(goal.origin, "user");
  assert.equal(f.sends.length, 1, "set(notify:true) 应恰好发出一条通知");
  const sent = f.sends[0]!;
  assert.match(sent.messageId, /^session-workbench:goal-set:a:2:n\d+$/, `${closedStatus} 后必须发 goal-set 而不是 goal-update`);
  assert.equal(sent.activeTurnBehavior, "steer");
  assert.ok(sent.text.includes("会话目标已设置"), "必须使用启动文案");
  assert.ok(sent.text.includes(`${closedStatus} 后的新目标`));
  assert.ok(!sent.text.includes("会话目标变更"), "绝不能发变更文案");
  assert.ok(!sent.text.includes("旧目标及其未完成步骤作废"), "绝不能声明旧目标作废");
  assert.equal(goal.revision, 2, "revision 必须沿用旧文档单调递增，回退到 1 会与旧目标修订号冲突");
  assert.equal(goal.createdAt, now, "全新目标的 createdAt 必须取当前 now，绝不沿用已关闭旧目标的创建时间");
  assert.equal(goal.updatedAt, now);
}

test("R109：已完成旧目标后 set(notify:true) 发 goal-set 启动通知并新建目标（不发 goal-update）", async () => {
  await assertSetAfterClosedSendsStart("complete", "completed");
});

test("R109：已删除旧目标后 set(notify:true) 发 goal-set 启动通知并新建目标（不发 goal-update）", async () => {
  await assertSetAfterClosedSendsStart("delete", "deleted");
});

test("R109：已取消旧目标后 set(notify:true) 发 goal-set 启动通知并新建目标（不发 goal-update）", async () => {
  await assertSetAfterClosedSendsStart("cancel", "cancelled");
});

test("R109 对照：活跃旧目标被 set(notify:true) 整体替换仍发 goal-update 并沿用 createdAt", async () => {
  const f = setup();
  f.seed("a");
  await f.engine.control({ agentId: "a", action: "set", text: "旧目标" });
  f.clock.advance(60_000);
  const now = BASE + 60_000;
  const result = await f.engine.control({ agentId: "a", action: "set", text: "替换目标", notify: true });
  const goal = result.goal!;
  assert.equal(goal.revision, 2);
  assert.equal(goal.createdAt, BASE, "活跃旧目标整体替换沿用原 createdAt");
  assert.equal(goal.updatedAt, now);
  assert.equal(f.sends.length, 1);
  const sent = f.sends[0]!;
  assert.match(sent.messageId, /^session-workbench:goal-update:a:2:n\d+$/);
  assert.ok(sent.text.includes("会话目标变更"), "活跃替换仍发变更文案");
  assert.ok(sent.text.includes("旧目标及其未完成步骤作废"));
  assert.ok(sent.text.includes("替换目标"));
  assert.ok(!sent.text.includes("会话目标已设置"));
});

test("R109：关闭后连续重设 revision 单调递增、createdAt 每次取当前 now，goal-set messageId 不重复", async () => {
  const f = setup();
  f.seed("a");
  let expectedNow = BASE;
  const first = await f.engine.control({ agentId: "a", action: "set", text: "目标 1", notify: true });
  assert.equal(first.goal!.revision, 1);
  assert.equal(first.goal!.createdAt, expectedNow);
  const actualRevisions = [first.goal!.revision];
  const actualCreatedAt = [first.goal!.createdAt];
  for (const [index, closeAction] of (["complete", "delete", "cancel"] as const).entries()) {
    await f.engine.control({ agentId: "a", action: closeAction });
    f.clock.advance(60_000);
    expectedNow += 60_000;
    const result = await f.engine.control({ agentId: "a", action: "set", text: `目标 ${index + 2}`, notify: true });
    actualRevisions.push(result.goal!.revision);
    actualCreatedAt.push(result.goal!.createdAt);
    assert.equal(result.goal!.revision, index + 2, "每次关闭后重设 revision 持续单调递增");
    assert.equal(result.goal!.createdAt, expectedNow, "每次重设 createdAt 都取本次 now");
  }
  assert.equal(f.sends.length, 4);
  for (const [index, sent] of f.sends.entries()) {
    const rev = index + 1;
    assert.equal(sent.messageId, `session-workbench:goal-set:a:${rev}:n${rev}`, "四次重设都发 goal-set，且 messageId 随 revision 与 nonce 变化不重复");
    assert.ok(sent.text.includes("会话目标已设置"));
    assert.ok(!sent.text.includes("会话目标变更"));
  }
  assert.equal(new Set(f.sends.map(sent => sent.messageId)).size, 4, "四次 goal-set 的 messageId 互不相同");
  const finalGoal = f.goal("a")!;
  assert.equal(finalGoal.revision, 4);
  assert.equal(finalGoal.createdAt, expectedNow);
  assert.deepEqual(actualRevisions, [1, 2, 3, 4]);
  assert.deepEqual(actualCreatedAt, [BASE, BASE + 60_000, BASE + 120_000, BASE + 180_000]);
});

test("delete 退出指令发送失败：目标已删除且执行态清空，统一脱敏报错，后续无续跑（R2-G5-04）", async () => {
  const f = setup();
  f.seed("a", { status: "running" });
  await f.engine.control({ agentId: "a", action: "set", text: "运行中目标" });
  const doc = f.goal("a")!;
  doc.continuationIntent = { key: "t0", turnId: "t0", at: BASE };
  doc.switchRelay = { id: "relay-t0", at: BASE };
  f.agents.get("a")!.metadata[GOAL_METADATA_KEY] = doc;
  const originalRef = f.api.agents.ref.bind(f.api.agents);
  f.api.agents.ref = (id: string) => {
    const handle = originalRef(id);
    return { ...handle, send: async () => { throw new Error("宿主暂时不可用 token=abcdefghijklmnop"); } };
  };
  await assert.rejects(
    f.engine.control({ agentId: "a", action: "delete" }),
    /目标已删除，但退出指令发送失败/,
  );
  const deleted = f.goal("a")!;
  assert.equal(deleted.active, false, "目标本体已删除");
  assert.equal(deleted.status, "deleted");
  assert.equal(deleted.continuationIntent, undefined, "续跑意图已清空");
  assert.equal(f.goal("a")!.paused, undefined);
  assert.equal(f.goal("a")!.obstruction, undefined);
  assert.equal("loop" in deleted, false, "新文档无旧 loop 字段");
  // 错误经统一脱敏：不含明文秘密。
  try {
    await f.engine.control({ agentId: "a", action: "delete" });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    assert.ok(!message.includes("abcdefghijklmnop"), "错误脱敏");
  }
  f.clock.advance(600_000);
  await flush();
  assert.equal(f.sends.length, 0, "删除后绝不续跑");
});
