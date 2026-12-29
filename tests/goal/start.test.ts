import { test } from "node:test";
import assert from "node:assert/strict";
import { GoalEngine, parseGoalDoc, type GoalPaseoApi } from "../../server/goal/engine.ts";
import { MetadataTransactionManager } from "../../server/metadata-tx.ts";
import { GOAL_METADATA_KEY, type GoalDoc } from "../../shared/goal/contracts.ts";
import { withPages } from "./helpers/timeline-pages.ts";

/**
 * 派单 63 返工 1 REQ-18/REQ-20：session_goal_start(text, rationale) 与
 * session_goal_update(text, changeNote) 回归。
 * AI 判断意图，程序只守确定性边界：交互式根会话、start 时不得已有生效目标、
 * 本回合必须由真实用户消息触发（判定依据见 _scratch/trigger-source-evidence.md，
 * 替身条目形状取自真实宿主时间线样本）。任何一项不过拒绝且不写数据。
 * update 覆写正文并写修订历史（source ai，不发变更消息）；用户手动编辑仍发通知（source user）。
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

type FakeItem = { type: string; text?: string; messageId?: string; clientMessageId?: string; callId?: string; name?: string };
type FakeEntry = { turnId: string | null; item: FakeItem };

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
          timeline: withPages({
            async refetch() {
              const failure = timelineFailures.get(agentId);
              if (failure) throw failure;
              return { entries: timelines.get(agentId) ?? [] };
            },
          }),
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
  const toolNamed = (name: string, agentId = "a", overrides: Record<string, unknown> = {}) => {
    const result = engine.onOpenBefore(openRequest(agentId, "claude", overrides));
    assert.ok(result, "交互式根会话必须拿到注入结果");
    const tool = result!.tools.find((t: any) => t.name === name);
    assert.ok(tool, `必须注入 ${name}`);
    return tool!;
  };
  const context = (agentId: string, patch: Record<string, unknown> = {}) => ({
    agent: { id: agentId, parentAgentId: null, background: false, ...patch },
    paseo: fake.api, notifications: {}, signal: new AbortController().signal,
  }) as any;
  return { ...fake, engine, clock, logs, tx, openRequest, toolNamed, context };
}

const flush = async (rounds = 12) => {
  for (let i = 0; i < rounds; i++) await new Promise(resolve => setImmediate(resolve));
};

/** 真实用户消息形状（样本 logs-self-400.json：客户端 UUID，messageId=clientMessageId）。 */
const realUserTurn = (text = "帮我把季度报表做完，一直做到全部验证通过为止"): FakeEntry[] => [
  { turnId: "t1", item: { type: "user_message", text, messageId: "1438a8aa-bf6f-4a76-a731-3d5d2ba858e1", clientMessageId: "1438a8aa-bf6f-4a76-a731-3d5d2ba858e1" } },
];

// ---- REQ-18：start ----

test("start 成功：根会话 + 真实用户消息触发 → origin ai、rationale、triggerMessageId 落盘，不发通知", async () => {
  const f = setup();
  f.seed("a");
  f.setTimeline("a", realUserTurn());
  const tool = f.toolNamed("session_goal_start");
  const result = await tool.execute({ text: "完成季度报表：全部数据核对通过并实测验证", rationale: "用户要求持续做到全部验证通过，符合目标模式运营意图" }, f.context("a")) as any;
  assert.equal(result.isError, undefined);
  assert.equal(result.structuredContent.ok, true);
  const goal = f.goal("a")!;
  assert.ok(goal, "必须写入目标");
  assert.equal(goal.text, "完成季度报表：全部数据核对通过并实测验证");
  assert.equal(goal.active, true);
  assert.equal(goal.status, "active");
  assert.equal(goal.revision, 1);
  assert.equal(goal.origin, "ai");
  assert.equal(goal.rationale, "用户要求持续做到全部验证通过，符合目标模式运营意图");
  assert.equal(goal.triggerMessageId, "1438a8aa-bf6f-4a76-a731-3d5d2ba858e1");
  assert.equal(f.sends.length, 0, "AI 正处回合中，绝不发送 set 通知消息");
});

test("start 成功：antigravity 回放用户消息（user_message_chunk 形状）同样认可", async () => {
  const f = setup();
  f.seed("a", { provider: "antigravity", model: "gemini-3" });
  // 样本 logs-agy.json：provider 历史回放的真实用户消息只有 messageId。
  f.setTimeline("a", [{ turnId: "t1", item: { type: "user_message", text: "这个任务你持续跟到底", messageId: "user_message_chunk:97" } }]);
  const tool = f.toolNamed("session_goal_start");
  const result = await tool.execute({ text: "持续跟进任务直到完成", rationale: "用户要求持续跟到底" }, f.context("a")) as any;
  assert.equal(result.structuredContent.ok, true);
  assert.equal(f.goal("a")!.triggerMessageId, "user_message_chunk:97");
  assert.equal(f.goal("a")!.origin, "ai");
});

test("start 拒绝：子会话调用（parentAgentId 或 parent 标签）→ 不写数据", async () => {
  const f = setup();
  f.seed("root");
  f.seed("child", { labels: { "paseo.parent-agent-id": "root" } });
  f.setTimeline("child", realUserTurn());
  const tool = f.toolNamed("session_goal_start", "root");
  const byField = await tool.execute({ text: "目标", rationale: "理由" }, f.context("child", { parentAgentId: "root" })) as any;
  assert.equal(byField.isError, true);
  assert.equal(byField.structuredContent.ok, false);
  assert.equal(f.goal("child"), null);
  const byLabel = await tool.execute({ text: "目标", rationale: "理由" }, f.context("child")) as any;
  assert.equal(byLabel.isError, true);
  assert.equal(f.goal("child"), null, "两种判定都绝不写入");
});

test("start 拒绝：后台会话调用 → 不写数据", async () => {
  const f = setup();
  f.seed("a");
  f.seed("bg", { background: true });
  f.setTimeline("bg", realUserTurn());
  const tool = f.toolNamed("session_goal_start");
  const byContext = await tool.execute({ text: "目标", rationale: "理由" }, f.context("bg", { background: true })) as any;
  assert.equal(byContext.isError, true);
  assert.equal(f.goal("bg"), null);
  const bySnapshot = await tool.execute({ text: "目标", rationale: "理由" }, f.context("bg")) as any;
  assert.equal(bySnapshot.isError, true);
  assert.equal(f.goal("bg"), null);
});

test("start 拒绝：已有生效目标 → 拒绝并提示改用 session_goal_update，不写数据", async () => {
  const f = setup();
  f.seed("a");
  await f.engine.control({ agentId: "a", action: "set", text: "既有目标" });
  const before = f.goal("a")!;
  f.setTimeline("a", realUserTurn());
  const tool = f.toolNamed("session_goal_start");
  const result = await tool.execute({ text: "新目标", rationale: "理由" }, f.context("a")) as any;
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent.ok, false);
  assert.ok(String(result.structuredContent.reason).includes("session_goal_update"), "必须提示改用 update");
  const after = f.goal("a")!;
  assert.equal(after.revision, before.revision, "绝不写入");
  assert.equal(after.text, "既有目标");
});

test("start 允许：目标已完成/已删除（非生效）时可新建，revision 递增", async () => {
  for (const action of ["complete", "delete"] as const) {
    const f = setup();
    f.seed("a");
    await f.engine.control({ agentId: "a", action: "set", text: "旧目标" });
    await f.engine.control({ agentId: "a", action });
    f.setTimeline("a", realUserTurn());
    const tool = f.toolNamed("session_goal_start");
    const result = await tool.execute({ text: "新目标", rationale: "理由" }, f.context("a")) as any;
    assert.equal(result.structuredContent.ok, true, `${action} 后允许新建`);
    const goal = f.goal("a")!;
    assert.equal(goal.text, "新目标");
    assert.equal(goal.active, true);
    assert.equal(goal.revision, 2);
    assert.equal(goal.origin, "ai");
  }
});

test("start fail-closed：时间线读取失败 → 拒绝且不写入", async () => {
  const f = setup();
  f.seed("a");
  const tool = f.toolNamed("session_goal_start");
  f.timelineFailures.set("a", new Error("时间线读取超时"));
  const failed = await tool.execute({ text: "目标", rationale: "理由" }, f.context("a")) as any;
  assert.equal(failed.isError, true);
  assert.equal(failed.structuredContent.ok, false);
  assert.equal(f.goal("a"), null);
});

test("start 参数边界：text 1–8000 字、rationale 必填限长 500 由 schema 强制", async () => {
  const f = setup();
  f.seed("a");
  const tool = f.toolNamed("session_goal_start");
  const schema = tool.input as any;
  assert.equal(schema.safeParse({ text: "目标", rationale: "用户要求持续执行" }).success, true);
  assert.equal(schema.safeParse({ text: "目标" }).success, false, "rationale 必填");
  assert.equal(schema.safeParse({ text: "目标", rationale: "" }).success, false, "rationale 非空");
  assert.equal(schema.safeParse({ text: "目标", rationale: "理".repeat(501) }).success, false, "501 字理由拒绝");
  assert.equal(schema.safeParse({ text: "目标", rationale: "理".repeat(500) }).success, true, "500 字理由合法");
  assert.equal(schema.safeParse({ text: "", rationale: "理由" }).success, false, "空目标拒绝");
  assert.equal(schema.safeParse({ text: "目".repeat(8001), rationale: "理由" }).success, false, "8001 字目标拒绝");
  assert.equal(schema.safeParse({ text: "目".repeat(8000), rationale: "理由" }).success, true, "8000 字目标合法");
});

test("start 注入：无目标根会话拿全部 4 个目标工具；子会话/后台/非交互什么都拿不到（派单 73-A）", async () => {
  const f = setup();
  f.seed("a");
  const result = f.engine.onOpenBefore(f.openRequest("a", "claude"))!;
  assert.ok(result, "无目标的交互式根会话也要注入");
  // 派单 73-A：真实宿主仅触发一次 open.before，中途激活目标也要能更新/关闭，故始终注入全部 4 工具；
  // 无生效目标时 update/complete/cancel 调用确定性拒绝（见 mid-session.test.ts）。
  assert.deepEqual(result.tools.map((t: any) => t.name), ["session_goal_start", "session_goal_update", "session_goal_complete", "session_goal_cancel"]);
  const prompt = result.appendSystemPrompt!.join("\n");
  assert.ok(prompt.includes("session_goal_start"));
  assert.ok(!prompt.includes("最高权威"), "无目标时不注入完整目标权威规则");
  assert.equal(f.engine.onOpenBefore(f.openRequest("a", "claude", { labels: { "paseo.parent-agent-id": "root" } })), undefined);
  assert.equal(f.engine.onOpenBefore(f.openRequest("a", "claude", { background: true })), undefined);
  assert.equal(f.engine.onOpenBefore(f.openRequest("a", "claude", { purpose: "history" })), undefined);
});

test("start 之后回合结束由 reconcile 照常接管续跑", async () => {
  const f = setup();
  f.seed("a");
  f.setTimeline("a", realUserTurn());
  const tool = f.toolNamed("session_goal_start");
  await tool.execute({ text: "目标全文", rationale: "理由" }, f.context("a"));
  f.setTimeline("a", [
    ...realUserTurn(),
    { turnId: "t1", item: { type: "assistant_message", text: "好的，开始执行" } },
  ]);
  await f.engine.onTurnAfter({ agent: { id: "a", provider: "claude" }, turnId: "t1", outcome: { kind: "completed" } });
  await flush();
  assert.equal(f.sends.length, 1, "reconcile 照常续跑");
  assert.ok(f.sends[0]!.text.includes("目标全文"));
  // 派单 73-A：续跑 ref 定长 r{revision}-c{序号}-{turnId sha256 前 8 位}。
  assert.match(f.sends[0]!.messageId, /^session-workbench:goal-continue:a:r1-c1-[0-9a-f]{8}:n\d+$/);
});

// ---- REQ-20：update ----

test("update 成功：覆写正文、revision 递增、修订历史 source ai，绝不发送变更消息", async () => {
  const f = setup();
  f.seed("a");
  await f.engine.control({ agentId: "a", action: "set", text: "初始目标" });
  f.setTimeline("a", [{ turnId: "t2", item: { type: "user_message", text: "补充：还要导出 PDF", messageId: "22222222-2222-4222-8222-222222222222", clientMessageId: "22222222-2222-4222-8222-222222222222" } }]);
  const tool = f.toolNamed("session_goal_update");
  const result = await tool.execute({ text: "初始目标；补充：完成后导出 PDF", changeNote: "用户新增导出 PDF 要求" }, f.context("a")) as any;
  assert.equal(result.isError, undefined);
  assert.equal(result.structuredContent.ok, true);
  const goal = f.goal("a")!;
  assert.equal(goal.text, "初始目标；补充：完成后导出 PDF");
  assert.equal(goal.revision, 2);
  assert.equal(goal.active, true);
  assert.ok(Array.isArray(goal.history), "必须写入修订历史");
  const entry = goal.history!.at(-1)!;
  assert.equal(entry.text, "初始目标；补充：完成后导出 PDF");
  assert.equal(entry.changeNote, "用户新增导出 PDF 要求");
  assert.equal(entry.source, "ai");
  assert.equal(typeof entry.at, "number");
  assert.equal(f.sends.length, 0, "AI 更新绝不发目标变更消息（防自激循环）");
});

test("update 历史有上限：保留最近 20 条，超出丢弃最旧", async () => {
  const f = setup();
  f.seed("a");
  await f.engine.control({ agentId: "a", action: "set", text: "目标 v0" });
  const doc = f.goal("a")!;
  doc.history = Array.from({ length: 20 }, (_, i) => ({ text: `目标 v${i + 1}`, changeNote: `第 ${i + 1} 次修订`, source: "ai" as const, at: BASE + i }));
  f.agents.get("a")!.metadata[GOAL_METADATA_KEY] = doc;
  f.setTimeline("a", realUserTurn());
  const tool = f.toolNamed("session_goal_update");
  const result = await tool.execute({ text: "目标 v21", changeNote: "第 21 次修订" }, f.context("a")) as any;
  assert.equal(result.structuredContent.ok, true);
  const history = f.goal("a")!.history!;
  assert.equal(history.length, 20, "历史上限 20");
  assert.equal(history.at(-1)!.changeNote, "第 21 次修订");
  assert.equal(history[0]!.changeNote, "第 2 次修订", "最旧一条被丢弃");
});

test("update 拒绝：无生效目标时仍注入但调用确定性拒绝且不写数据（派单 73-A）", async () => {
  const f = setup();
  f.seed("a");
  const result = f.engine.onOpenBefore(f.openRequest("a", "claude"))!;
  assert.deepEqual(result.tools.map((t: any) => t.name), ["session_goal_start", "session_goal_update", "session_goal_complete", "session_goal_cancel"], "无目标也注入 update（调用确定性拒绝）");
  // 即使经其他途径拿到工具定义，执行也拒绝。
  f.seed("b");
  await f.engine.control({ agentId: "b", action: "set", text: "乙的目标" });
  const update = f.toolNamed("session_goal_update", "b");
  const rejected = await update.execute({ text: "篡改", changeNote: "无目标会话" }, f.context("a")) as any;
  assert.equal(rejected.isError, true);
  assert.equal(rejected.structuredContent.ok, false);
  assert.equal(f.goal("a"), null, "绝不写入");
});

test("update 拒绝：子会话调用 → 不写数据", async () => {
  const f = setup();
  f.seed("root");
  await f.engine.control({ agentId: "root", action: "set", text: "根目标" });
  f.seed("child", { labels: { "paseo.parent-agent-id": "root" } });
  const update = f.toolNamed("session_goal_update", "root");
  const result = await update.execute({ text: "篡改", changeNote: "子会话" }, f.context("child", { parentAgentId: "root" })) as any;
  assert.equal(result.isError, true);
  assert.equal(f.goal("root")!.text, "根目标");
});

test("update 注入：目标生效时根会话拿到 start/update/complete/cancel 与权威规则", async () => {
  const f = setup();
  f.seed("a");
  await f.engine.control({ agentId: "a", action: "set", text: "权威目标全文" });
  const result = f.engine.onOpenBefore(f.openRequest("a", "claude"))!;
  assert.deepEqual(result.tools.map((t: any) => t.name).sort(), ["session_goal_cancel", "session_goal_complete", "session_goal_start", "session_goal_update"]);
  const prompt = result.appendSystemPrompt!.join("\n");
  assert.ok(prompt.includes("权威目标全文"));
  assert.ok(prompt.includes("最高权威"), "既有权威规则不变");
  assert.ok(prompt.includes("session_goal_update"), "注入更新指引");
  assert.ok(prompt.includes("不得") && prompt.includes("验收标准"), "禁止借更新删要求/降标准");
});

test("用户手动编辑回归：仍发送变更消息，修订历史 source user", async () => {
  const f = setup();
  f.seed("a");
  await f.engine.control({ agentId: "a", action: "set", text: "旧目标" });
  const updated = await f.engine.control({ agentId: "a", action: "update", text: "新目标" });
  assert.equal(updated.goal!.revision, 2);
  assert.equal(f.sends.length, 1, "用户手动编辑仍发变更消息");
  assert.equal(f.sends[0]!.activeTurnBehavior, "steer");
  assert.match(f.sends[0]!.messageId, /^session-workbench:goal-update:a:2:n\d+$/);
  const entry = f.goal("a")!.history!.at(-1)!;
  assert.equal(entry.source, "user");
  assert.equal(entry.text, "新目标");
});
