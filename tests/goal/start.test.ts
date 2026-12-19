import { test } from "node:test";
import assert from "node:assert/strict";
import { GoalEngine, parseGoalDoc, type GoalPaseoApi } from "../../server/goal/engine.ts";
import { MetadataTransactionManager } from "../../server/metadata-tx.ts";
import { GOAL_METADATA_KEY, type GoalDoc } from "../../shared/goal/contracts.ts";

/**
 * 派单 63 REQ-18：session_goal_start 确定性核实回归。
 * 假宿主严格还原 Paseo 0.22.0 契约（与 engine.test.ts 同源）：refresh 权威新鲜读
 * （含 labels/background）、send messageId 判重、tail wholeTurns 时间线页。
 * 核实三件事全部程序判定：原话逐字出现在最新 user_message（统一空白）、
 * 原话含意图词（目标模式 / /goal / goal mode，不区分大小写）、调用方是交互式根会话。
 * 任何一项不过 → 明确中文拒绝且不写入任何数据。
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
  labels?: Record<string, string>;
  background?: boolean;
  backgroundWork?: { count: number };
  nextTurnPending?: boolean;
  waitingOn?: number;
  localWaitingOn?: number;
}

type FakeEntry = { turnId: string | null; item: { type: string; text?: string } };

function createFakePaseo() {
  const agents = new Map<string, FakeAgent>();
  const timelines = new Map<string, FakeEntry[]>();
  const children: Array<{ agent: { status: string } }> = [];
  const sends: Array<{ agentId: string; text: string; messageId: string; activeTurnBehavior: string }> = [];
  const receipts = new Map<string, string>();
  const refreshFailures = new Map<string, Error>();
  const timelineFailures = new Map<string, Error>();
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
          timeline: {
            async refetch() {
              const failure = timelineFailures.get(agentId);
              if (failure) throw failure;
              return { entries: timelines.get(agentId) ?? [] };
            },
          },
        };
      },
      async list() { return { entries: children, pageInfo: { hasMore: false } }; },
    },
  };
  return {
    api, agents, timelines, children, sends, receipts, refreshFailures, timelineFailures,
    seed(agentId: string, patch: Partial<FakeAgent> = {}) {
      agents.set(agentId, { provider: "claude", model: "m1", status: "idle", metadata: {}, ...patch });
    },
    goal(agentId: string): GoalDoc | null {
      return parseGoalDoc(agents.get(agentId)?.metadata, agentId);
    },
    setTimeline(agentId: string, entries: FakeEntry[]) { timelines.set(agentId, entries); },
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
  /** 从注入结果取 start 工具（无目标根会话也必须能拿到）。 */
  const startTool = (agentId = "a", overrides: Record<string, unknown> = {}) => {
    const result = engine.onOpenBefore(openRequest(agentId, "claude", overrides));
    assert.ok(result, "交互式根会话必须拿到注入结果");
    const tool = result!.tools.find((t: any) => t.name === "session_goal_start");
    assert.ok(tool, "必须注入 session_goal_start");
    return tool!;
  };
  const context = (agentId: string, patch: Record<string, unknown> = {}) => ({
    agent: { id: agentId, parentAgentId: null, background: false, ...patch },
    paseo: fake.api, notifications: {}, signal: new AbortController().signal,
  }) as any;
  return { ...fake, engine, clock, logs, tx, openRequest, startTool, context };
}

const flush = async (rounds = 12) => {
  for (let i = 0; i < rounds; i++) await new Promise(resolve => setImmediate(resolve));
};

/** 最新一条 user_message 含目标模式要求的标准时间线。 */
const askTimeline = (text = "请用目标模式帮我完成季度报表，直到全部实测验证通过"): FakeEntry[] => [
  { turnId: "t1", item: { type: "user_message", text } },
];

// ---- 核实通过 ----

test("start 核实通过：原话逐字存在且含意图词 → 创建 ai-verified 目标并记录脱敏原话", async () => {
  const f = setup();
  f.seed("a");
  f.setTimeline("a", askTimeline());
  const tool = f.startTool();
  const result = await tool.execute({ text: "完成季度报表并实测验证", userQuote: "用目标模式帮我完成季度报表" }, f.context("a")) as any;
  assert.equal(result.isError, undefined);
  assert.equal(result.structuredContent.ok, true);
  const goal = f.goal("a")!;
  assert.ok(goal, "必须写入目标");
  assert.equal(goal.text, "完成季度报表并实测验证");
  assert.equal(goal.active, true);
  assert.equal(goal.status, "active");
  assert.equal(goal.revision, 1);
  assert.equal(goal.origin, "ai-verified");
  assert.equal(goal.originQuote, "用目标模式帮我完成季度报表");
  assert.equal(f.sends.length, 0, "AI 正处回合中，绝不发送 set 通知消息");
});

test("start 之后回合结束由 reconcile 照常接管续跑", async () => {
  const f = setup();
  f.seed("a");
  f.setTimeline("a", askTimeline());
  const tool = f.startTool();
  await tool.execute({ text: "目标全文", userQuote: "用目标模式帮我完成季度报表" }, f.context("a"));
  f.setTimeline("a", [
    { turnId: "t1", item: { type: "user_message", text: "请用目标模式帮我完成季度报表" } },
    { turnId: "t1", item: { type: "assistant_message", text: "好的，开始执行" } },
  ]);
  await f.engine.onTurnAfter({ agent: { id: "a", provider: "claude" }, turnId: "t1", outcome: { kind: "completed" } });
  await flush();
  assert.equal(f.sends.length, 1, "reconcile 照常续跑");
  assert.ok(f.sends[0]!.text.includes("目标全文"));
  assert.match(f.sends[0]!.messageId, /^session-workbench:goal-continue:a:t1:n\d+$/);
});

// ---- 核实拒绝：原话不在最新用户消息 ----

test("start 拒绝：原话出现在更早消息而非最新 user_message → 不写入", async () => {
  const f = setup();
  f.seed("a");
  f.setTimeline("a", [
    { turnId: "t1", item: { type: "user_message", text: "请用目标模式帮我完成季度报表" } },
    { turnId: "t1", item: { type: "assistant_message", text: "好的" } },
    { turnId: "t2", item: { type: "user_message", text: "继续" } },
  ]);
  const tool = f.startTool();
  const result = await tool.execute({ text: "编造的目标", userQuote: "用目标模式帮我完成季度报表" }, f.context("a")) as any;
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent.ok, false);
  assert.ok(typeof result.structuredContent.reason === "string" && result.structuredContent.reason.length > 0, "直白中文拒绝原因");
  assert.equal(f.goal("a"), null, "拒绝绝不写入");
  assert.equal(f.agents.get("a")!.metadata[GOAL_METADATA_KEY], undefined);
});

test("start 拒绝：原话是 AI 编造（最新用户消息里不存在）→ 不写入", async () => {
  const f = setup();
  f.seed("a");
  f.setTimeline("a", [{ turnId: "t1", item: { type: "user_message", text: "帮我看看这个报错" } }]);
  const tool = f.startTool();
  const result = await tool.execute({ text: "编造的目标", userQuote: "请用目标模式运行" }, f.context("a")) as any;
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent.ok, false);
  assert.equal(f.goal("a"), null);
});

test("start 拒绝：原话存在但不含意图词 → 不写入", async () => {
  const f = setup();
  f.seed("a");
  f.setTimeline("a", [{ turnId: "t1", item: { type: "user_message", text: "帮我完成季度报表，越快越好" } }]);
  const tool = f.startTool();
  const result = await tool.execute({ text: "完成季度报表", userQuote: "帮我完成季度报表" }, f.context("a")) as any;
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent.ok, false);
  assert.equal(f.goal("a"), null);
});

// ---- 核实拒绝：调用方不是交互式根会话 ----

test("start 拒绝：子会话调用（parentAgentId 或 parent 标签）→ 不写入", async () => {
  const f = setup();
  f.seed("root");
  f.seed("child", { labels: { "paseo.parent-agent-id": "root" } });
  f.setTimeline("child", askTimeline());
  const tool = f.startTool("root");
  // 官方 PluginHookAgent.parentAgentId 判定。
  const byField = await tool.execute({ text: "目标", userQuote: "用目标模式帮我完成季度报表" }, f.context("child", { parentAgentId: "root" })) as any;
  assert.equal(byField.isError, true);
  assert.equal(byField.structuredContent.ok, false);
  assert.equal(f.goal("child"), null);
  // 与 onOpenBefore 一致的 labels 判定（新鲜快照）。
  const byLabel = await tool.execute({ text: "目标", userQuote: "用目标模式帮我完成季度报表" }, f.context("child")) as any;
  assert.equal(byLabel.isError, true);
  assert.equal(byLabel.structuredContent.ok, false);
  assert.equal(f.goal("child"), null, "两种判定都绝不写入");
});

test("start 拒绝：后台会话调用 → 不写入", async () => {
  const f = setup();
  f.seed("bg", { background: true });
  f.setTimeline("bg", askTimeline());
  const tool = f.startTool("a");
  f.seed("a");
  const byContext = await tool.execute({ text: "目标", userQuote: "用目标模式帮我完成季度报表" }, f.context("bg", { background: true })) as any;
  assert.equal(byContext.isError, true);
  assert.equal(f.goal("bg"), null);
  const bySnapshot = await tool.execute({ text: "目标", userQuote: "用目标模式帮我完成季度报表" }, f.context("bg")) as any;
  assert.equal(bySnapshot.isError, true);
  assert.equal(f.goal("bg"), null);
});

// ---- 替换与意图词 ----

test("start 替换：已有目标 revision 递增并返回已替换旧目标", async () => {
  const f = setup();
  f.seed("a");
  await f.engine.control({ agentId: "a", action: "set", text: "旧目标" });
  assert.equal(f.goal("a")!.revision, 1);
  f.setTimeline("a", askTimeline("现在改用目标模式完成新报表"));
  const tool = f.startTool();
  const result = await tool.execute({ text: "新目标全文", userQuote: "改用目标模式完成新报表" }, f.context("a")) as any;
  assert.equal(result.structuredContent.ok, true);
  assert.equal(result.structuredContent.replaced, true);
  assert.ok(String(result.structuredContent.message ?? result.structuredContent.note ?? "").includes("已替换旧目标"), "返回必须说明已替换旧目标");
  const goal = f.goal("a")!;
  assert.equal(goal.text, "新目标全文");
  assert.equal(goal.revision, 2);
  assert.equal(goal.origin, "ai-verified");
  assert.equal(f.sends.length, 0, "替换同样不发 set 通知");
});

test("start 意图词：目标模式 / /goal / goal mode 之一即可（不区分大小写）", async () => {
  for (const [message, quote] of [
    ["请开启 GOAL MODE 一直跑到完成", "开启 GOAL MODE 一直跑"],
    ["输入 /GOAL 完成部署", "/GOAL 完成部署"],
    ["用目标模式运营这个会话", "用目标模式运营"],
  ] as Array<[string, string]>) {
    const f = setup();
    f.seed("a");
    f.setTimeline("a", [{ turnId: "t1", item: { type: "user_message", text: message } }]);
    const tool = f.startTool();
    const result = await tool.execute({ text: "目标", userQuote: quote }, f.context("a")) as any;
    assert.equal(result.structuredContent.ok, true, `意图词用例失败：${quote}`);
    assert.equal(f.goal("a")!.origin, "ai-verified");
  }
});

test("start 空白统一：原话与消息空白不同仍按逐字匹配", async () => {
  const f = setup();
  f.seed("a");
  f.setTimeline("a", [{ turnId: "t1", item: { type: "user_message", text: "请用  目标模式\n帮我完成报表" } }]);
  const tool = f.startTool();
  const result = await tool.execute({ text: "完成报表", userQuote: "目标模式 帮我完成报表" }, f.context("a")) as any;
  assert.equal(result.structuredContent.ok, true);
  assert.equal(f.goal("a")!.text, "完成报表");
});

// ---- fail-closed 与脱敏 ----

test("start fail-closed：时间线读取失败或无用户消息 → 拒绝且不写入", async () => {
  const f = setup();
  f.seed("a");
  const tool = f.startTool();
  // 无时间线（无 user_message）。
  const empty = await tool.execute({ text: "目标", userQuote: "用目标模式运行" }, f.context("a")) as any;
  assert.equal(empty.isError, true);
  assert.equal(empty.structuredContent.ok, false);
  assert.equal(f.goal("a"), null);
  // 读取失败。
  f.timelineFailures.set("a", new Error("时间线读取超时"));
  const failed = await tool.execute({ text: "目标", userQuote: "用目标模式运行" }, f.context("a")) as any;
  assert.equal(failed.isError, true);
  assert.equal(failed.structuredContent.ok, false);
  assert.equal(f.goal("a"), null);
});

test("start originQuote：写入前脱敏并截断到 200 字", async () => {
  const f = setup();
  f.seed("a");
  const secretQuote = "用目标模式运行 token=abcdefghijklmnopqrstuvwx 完成报表";
  f.setTimeline("a", [{ turnId: "t1", item: { type: "user_message", text: `请${secretQuote}` } }]);
  const tool = f.startTool();
  const result = await tool.execute({ text: "目标", userQuote: secretQuote }, f.context("a")) as any;
  assert.equal(result.structuredContent.ok, true);
  const quote = f.goal("a")!.originQuote!;
  assert.ok(quote.includes("[REDACTED]"), "秘密键值脱敏");
  assert.ok(!quote.includes("abcdefghijklmnopqrstuvwx"), "绝不写入明文秘密");
  assert.ok(quote.length <= 200, "截断到 200 字");

  const f2 = setup();
  f2.seed("a");
  const longQuote = `用目标模式运行${"长".repeat(400)}`;
  f2.setTimeline("a", [{ turnId: "t1", item: { type: "user_message", text: longQuote } }]);
  const tool2 = f2.startTool();
  const long = await tool2.execute({ text: "目标", userQuote: longQuote.slice(0, 500) }, f2.context("a")) as any;
  assert.equal(long.structuredContent.ok, true);
  assert.ok(f2.goal("a")!.originQuote!.length <= 200);
});

// ---- 注入与参数边界 ----

test("start 注入：无目标根会话只拿 start；子会话/后台/非交互什么都拿不到", async () => {
  const f = setup();
  f.seed("a");
  const result = f.engine.onOpenBefore(f.openRequest("a", "claude"))!;
  assert.ok(result, "无目标的交互式根会话也要注入");
  assert.deepEqual(result.tools.map((t: any) => t.name), ["session_goal_start"]);
  const prompt = result.appendSystemPrompt!.join("\n");
  assert.ok(prompt.includes("session_goal_start"));
  assert.ok(prompt.includes("最新消息"), "提示词必须约束只在用户最新消息明确要求时调用");
  assert.ok(!prompt.includes("最高权威"), "无目标时不注入完整目标权威规则");
  // 子会话/后台/非交互：一切照旧不注入。
  assert.equal(f.engine.onOpenBefore(f.openRequest("a", "claude", { labels: { "paseo.parent-agent-id": "root" } })), undefined);
  assert.equal(f.engine.onOpenBefore(f.openRequest("a", "claude", { background: true })), undefined);
  assert.equal(f.engine.onOpenBefore(f.openRequest("a", "claude", { purpose: "history" })), undefined);
});

test("start 参数边界：userQuote 4–500 字、text 1–8000 字由 schema 强制", async () => {
  const f = setup();
  f.seed("a");
  const tool = f.startTool();
  const schema = tool.input as any;
  assert.equal(schema.safeParse({ text: "目标", userQuote: "目标模式" }).success, true, "4 字原话合法");
  assert.equal(schema.safeParse({ text: "目标", userQuote: "目标模" }).success, false, "3 字原话拒绝");
  assert.equal(schema.safeParse({ text: "目标", userQuote: "目标模式".repeat(126) }).success, false, "504 字原话拒绝");
  assert.equal(schema.safeParse({ text: "", userQuote: "目标模式" }).success, false, "空目标拒绝");
  assert.equal(schema.safeParse({ text: "目".repeat(8001), userQuote: "目标模式" }).success, false, "8001 字目标拒绝");
  assert.equal(schema.safeParse({ text: "目".repeat(8000), userQuote: "目标模式" }).success, true, "8000 字目标合法");
});