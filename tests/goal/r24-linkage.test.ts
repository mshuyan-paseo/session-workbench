import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GoalEngine, parseGoalDoc, type GoalPaseoApi } from "../../server/goal/engine.ts";
import { MetadataTransactionManager } from "../../server/metadata-tx.ts";
import { GOAL_METADATA_KEY, newGoalDoc } from "../../shared/goal/contracts.ts";
import { METADATA_KEY, type RequirementItem } from "../../shared/contracts.ts";
import contribute from "../../index.server.ts";
import { withPages } from "./helpers/timeline-pages.ts";

/**
 * 派单 77（R24）先红后绿回归 · 第 3 部分：需求清单 × 目标模式 3 合 1 联动。
 * ① 目标续跑消息附带精简未闭需求索引（零裸斜杠 goal 字样；读取失败安全降级不阻断续跑）；
 * ② session_goal_complete 关目标前置守卫：有未关需求默认 fail-closed 拒绝（零写入），
 *    allowOpenRequirements:true 必须附非空 openRequirementsReason 才放行（返回留痕摘要）；
 *    面板手动完成与 session_goal_cancel 畅通无阻；
 * ③ 统一入口 agent.turn.after：需求停滞累计与目标续跑共用同一串行事务管理器。
 * 假宿主契约与 engine.test.ts 同源（refresh 权威新鲜读、send messageId 判重、可注入时钟）。
 */

const BASE = Date.parse("2026-01-01T00:00:00Z");
const BARE_GOAL = /\/goal\b/i;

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
}

function createFakePaseo() {
  const agents = new Map<string, FakeAgent>();
  const timelines = new Map<string, Array<{ turnId: string | null; item: { type: string; text?: string } }>>();
  const sends: Array<{ agentId: string; text: string; messageId: string; activeTurnBehavior: string }> = [];
  const receipts = new Map<string, string>();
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
      async list() { return { entries: [], pageInfo: { hasMore: false } }; },
    },
  };
  return {
    api, agents, timelines, sends, receipts,
    seed(agentId: string, patch: Partial<FakeAgent> = {}) {
      agents.set(agentId, { provider: "claude", model: "m1", status: "idle", metadata: {}, ...patch });
    },
    goal(agentId: string) { return parseGoalDoc(agents.get(agentId)?.metadata, agentId); },
    setTimeline(agentId: string, entries: Array<{ turnId: string | null; item: { type: string; text?: string } }>) {
      timelines.set(agentId, entries);
    },
  };
}

const reqItem = (patch: Partial<RequirementItem> = {}): RequirementItem => ({
  id: "R1", title: "需求甲", detail: "", status: "in_progress", revision: 1, createdAt: 1, updatedAt: 1, ...patch,
});

function setup(options: { getOpenRequirements?: (agentId: string) => Promise<readonly RequirementItem[]> } = {}) {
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
    ...options,
  });
  const openRequest = (agentId: string, provider: string, overrides: Record<string, unknown> = {}) => ({
    agentId, provider, cwd: "/w", workspaceId: "ws", reason: "resume", purpose: "interactive", title: null,
    background: false, labels: {}, metadata: { ...(fake.agents.get(agentId)?.metadata ?? {}) },
    capabilities: { tools: true, disabledTools: [], appendSystemPrompt: true, mcpServers: false },
    appendSystemPrompt: [] as string[], tools: [] as any[], env: {}, mcpServers: {},
    ...overrides,
  }) as any;
  const context = (agentId: string, patch: Record<string, unknown> = {}) => ({
    agent: { id: agentId, parentAgentId: null, background: false, ...patch },
    paseo: fake.api, notifications: {}, signal: new AbortController().signal,
  }) as any;
  const turnAfter = (agentId: string, turnId: string, outcome: { kind: string }, assistantText = "普通回复") => {
    fake.setTimeline(agentId, [
      { turnId, item: { type: "user_message", text: "继续" } },
      { turnId, item: { type: "assistant_message", text: assistantText } },
    ]);
    return engine.onTurnAfter({ agent: { id: agentId, provider: "claude" }, turnId, outcome });
  };
  return { ...fake, engine, clock, logs, tx, openRequest, context, turnAfter };
}

const flush = async (rounds = 12) => {
  for (let i = 0; i < rounds; i++) await new Promise(resolve => setImmediate(resolve));
};

const toolNamed = (injected: any, name: string) => {
  const tool = injected.tools.find((t: any) => t.name === name);
  assert.ok(tool, `必须注入 ${name}`);
  return tool!;
};

// ---- ① 目标续跑附带精简未闭需求索引 ----

test("R24 续跑联动：有未闭需求时续跑消息附带 <session-requirements-open> 精简索引（零裸斜杠 goal）", async () => {
  const openItems = [
    reqItem({ doneWhen: "实测导出成功", staleTurns: 2 }),
    reqItem({ id: "R2", title: "需求乙", status: "waiting" }),
    reqItem({ id: "R3", title: "已结束", status: "done" }),
  ];
  const f = setup({ getOpenRequirements: async () => openItems });
  f.seed("a");
  await f.engine.control({ agentId: "a", action: "set", text: "目标甲" });
  await f.turnAfter("a", "t1", { kind: "completed" });
  await flush();
  assert.equal(f.sends.length, 1, "恰好一条续跑消息");
  const text = f.sends[0]!.text;
  assert.ok(text.includes("<session-requirements-open>"), "续跑必须附带未闭需求索引");
  assert.ok(text.includes("</session-requirements-open>"));
  // 派单169 R66：续跑附带同一新排序精简索引（编号/标题/大小/还差/等谁），不再输出 doneWhen、停滞轮数、状态与备注。
  assert.ok(text.includes("- R1 | 需求甲 | medium | 还差：未填写 | 等：无"));
  assert.ok(text.includes("- R2 | 需求乙 | medium | 还差：未填写 | 等：用户"));
  assert.ok(text.indexOf("- R1 ") < text.indexOf("- R2 "), "可推进的 R1 排在等用户的 R2 前");
  assert.ok(!text.includes("完成标准：实测导出成功"), "doneWhen 不再进入索引，仍可在面板展开查看");
  assert.ok(!text.includes("停滞 2 轮"), "按轮数停滞数不再展示");
  assert.ok(!text.includes("R3"), "已结束条目不进入索引");
  assert.ok(text.includes("doneWhen"), "续跑必须引导每轮自检并及时关闭已达成判据的条目");
  assert.ok(!BARE_GOAL.test(text), "零裸斜杠 goal 字样");
  assert.match(f.sends[0]!.messageId, /^session-workbench:goal-continue:a:r1-c1-[0-9a-f]{8}:n\d+$/, "续跑 messageId 定长契约不变");
});

test("R24 续跑联动：无未闭需求不附带索引；回调读取失败安全降级不阻断续跑", async () => {
  const f = setup({ getOpenRequirements: async () => [] });
  f.seed("a");
  await f.engine.control({ agentId: "a", action: "set", text: "目标甲" });
  await f.turnAfter("a", "t1", { kind: "completed" });
  await flush();
  assert.equal(f.sends.length, 1);
  assert.ok(!f.sends[0]!.text.includes("<session-requirements-open>"));

  const g = setup({ getOpenRequirements: async () => { throw new Error("读取失败 Bearer secret-xyz"); } });
  g.seed("b");
  await g.engine.control({ agentId: "b", action: "set", text: "目标乙" });
  await g.turnAfter("b", "t1", { kind: "completed" });
  await flush();
  assert.equal(g.sends.length, 1, "读取失败不阻断续跑");
  assert.ok(!g.sends[0]!.text.includes("<session-requirements-open>"));
  assert.ok(g.logs.some(line => line.includes("非致命")), "失败按非致命脱敏日志记录");
  assert.ok(g.logs.every(line => !line.includes("secret-xyz")), "日志脱敏");
});

// ---- ② session_goal_complete 关目标前置守卫 ----

test("R24 完成守卫：有未关需求默认拒绝（零写入、目标保持生效、返回待处理精简列表）", async () => {
  const f = setup({
    getOpenRequirements: async () => [
      reqItem({ doneWhen: "实测导出成功" }),
      reqItem({ id: "R2", title: "需求乙", status: "pending" }),
    ],
  });
  f.seed("a");
  await f.engine.control({ agentId: "a", action: "set", text: "目标甲" });
  const injected = f.engine.onOpenBefore(f.openRequest("a", "claude"))!;
  // open.before 的异步接力写入（loop.resuming，派单 58/74 既有契约）先落定，
  // 再取零写入基线快照——守卫拒绝本身必须零写入。
  await flush();
  const before = JSON.stringify(f.agents.get("a")!.metadata[GOAL_METADATA_KEY]);
  const complete = toolNamed(injected, "session_goal_complete");
  const rejected = await complete.execute({}, f.context("a")) as any;
  assert.equal(rejected.isError, true);
  assert.equal(rejected.structuredContent.ok, false);
  const reason = String(rejected.structuredContent.reason);
  assert.ok(reason.includes("未关闭需求"), "拒绝原因必须直白说明仍有未关闭需求");
  assert.ok(reason.includes("R1") && reason.includes("需求甲") && reason.includes("in_progress"));
  assert.ok(reason.includes("完成标准：实测导出成功"), "待处理列表携带 doneWhen");
  assert.ok(reason.includes("R2") && reason.includes("pending"));
  assert.ok(reason.includes("allowOpenRequirements"), "告知放行通道");
  assert.equal(JSON.stringify(f.agents.get("a")!.metadata[GOAL_METADATA_KEY]), before, "零写入");
  assert.equal(f.goal("a")!.active, true, "目标保持生效");
  assert.equal(f.sends.length, 0, "拒绝不发送任何消息");
});

test("R24 完成守卫：allowOpenRequirements:true 缺原因/纯空白原因一律拒绝零写入", async () => {
  const f = setup({ getOpenRequirements: async () => [reqItem()] });
  f.seed("a");
  await f.engine.control({ agentId: "a", action: "set", text: "目标甲" });
  const injected = f.engine.onOpenBefore(f.openRequest("a", "claude"))!;
  await flush(); // 同上：先落定 open.before 异步接力写入再取基线。
  const before = JSON.stringify(f.agents.get("a")!.metadata[GOAL_METADATA_KEY]);
  const complete = toolNamed(injected, "session_goal_complete");
  const noReason = await complete.execute({ allowOpenRequirements: true }, f.context("a")) as any;
  assert.equal(noReason.isError, true);
  assert.ok(String(noReason.structuredContent.reason).includes("openRequirementsReason"));
  const blankReason = await complete.execute({ allowOpenRequirements: true, openRequirementsReason: "   " }, f.context("a")) as any;
  assert.equal(blankReason.isError, true);
  assert.equal(JSON.stringify(f.agents.get("a")!.metadata[GOAL_METADATA_KEY]), before, "零写入");
  assert.equal(f.goal("a")!.active, true);
});

test("R24 完成守卫：allowOpenRequirements:true 且原因非空放行，返回留痕摘要", async () => {
  const f = setup({ getOpenRequirements: async () => [reqItem(), reqItem({ id: "R2", title: "需求乙", status: "waiting" })] });
  f.seed("a");
  await f.engine.control({ agentId: "a", action: "set", text: "目标甲" });
  const injected = f.engine.onOpenBefore(f.openRequest("a", "claude"))!;
  const complete = toolNamed(injected, "session_goal_complete");
  const allowed = await complete.execute({
    allowOpenRequirements: true,
    openRequirementsReason: "用户确认剩余需求转入下一个目标继续跟进",
  }, f.context("a")) as any;
  assert.equal(allowed.isError, undefined);
  assert.equal(allowed.structuredContent.ok, true);
  assert.equal(allowed.structuredContent.status, "completed");
  const message = String(allowed.structuredContent.message);
  assert.ok(message.includes("留痕"), "放行必须附带留痕摘要");
  assert.ok(message.includes("R1") && message.includes("R2"));
  assert.ok(message.includes("用户确认剩余需求转入下一个目标继续跟进"));
  assert.equal(f.goal("a")!.active, false);
  assert.equal(f.goal("a")!.status, "completed");
});

test("R24 完成守卫：无未关需求直接放行；面板手动完成与 session_goal_cancel 畅通无阻", async () => {
  // 无未关需求：默认放行。
  const f = setup({ getOpenRequirements: async () => [] });
  f.seed("a");
  await f.engine.control({ agentId: "a", action: "set", text: "目标甲" });
  const injected = f.engine.onOpenBefore(f.openRequest("a", "claude"))!;
  const ok = await toolNamed(injected, "session_goal_complete").execute({}, f.context("a")) as any;
  assert.equal(ok.structuredContent.ok, true);
  assert.equal(f.goal("a")!.status, "completed");

  // 有未关需求：面板手动完成（control complete）不受守卫阻断。
  const g = setup({ getOpenRequirements: async () => [reqItem()] });
  g.seed("b");
  await g.engine.control({ agentId: "b", action: "set", text: "目标乙" });
  const panel = await g.engine.control({ agentId: "b", action: "complete" });
  assert.equal(panel.goal!.status, "completed", "面板手动完成畅通");
  assert.equal(g.goal("b")!.active, false);

  // 有未关需求：session_goal_cancel 不受守卫阻断。
  const h = setup({ getOpenRequirements: async () => [reqItem()] });
  h.seed("c");
  await h.engine.control({ agentId: "c", action: "set", text: "目标丙" });
  const injectedH = h.engine.onOpenBefore(h.openRequest("c", "claude"))!;
  const cancelled = await toolNamed(injectedH, "session_goal_cancel").execute({}, h.context("c")) as any;
  assert.equal(cancelled.structuredContent.ok, true, "取消畅通");
  assert.equal(h.goal("c")!.status, "cancelled");

  // 未接入需求回调的独立引擎：行为与旧版完全一致（向后兼容）。
  const k = setup();
  k.seed("d");
  await k.engine.control({ agentId: "d", action: "set", text: "目标丁" });
  const injectedK = k.engine.onOpenBefore(k.openRequest("d", "claude"))!;
  const legacy = await toolNamed(injectedK, "session_goal_complete").execute({}, k.context("d")) as any;
  assert.equal(legacy.structuredContent.ok, true);
});

test("R24 完成守卫：工具入参 schema 严格（可选布尔/字符串，拒绝多余键）", async () => {
  const f = setup({ getOpenRequirements: async () => [reqItem()] });
  f.seed("a");
  const injected = f.engine.onOpenBefore(f.openRequest("a", "claude"))!;
  const complete = toolNamed(injected, "session_goal_complete");
  assert.equal(complete.input.safeParse({}).success, true);
  assert.equal(complete.input.safeParse({ allowOpenRequirements: true, openRequirementsReason: "理由" }).success, true);
  assert.equal(complete.input.safeParse({ allowOpenRequirements: "yes" }).success, false);
  assert.equal(complete.input.safeParse({ openRequirementsReason: 42 }).success, false);
  assert.equal(complete.input.safeParse({ bogus: 1 }).success, false);
  const cancel = toolNamed(injected, "session_goal_cancel");
  assert.equal(cancel.input.safeParse({ allowOpenRequirements: true }).success, false, "取消工具契约不变");
});

// ---- ③ 统一入口集成：turn.after 共用同一串行事务 ----

test("R24 统一入口：turn.after 停滞累计与目标续跑协同（同一 tx），续跑携带最新未闭索引", async () => {
  const previousHome = process.env.PASEO_HOME;
  const root = await mkdtemp(join(tmpdir(), "sw-r24-unified-"));
  process.env.PASEO_HOME = join(root, "home");
  try {
    const fake = createFakePaseo();
    const hooks = new Map<string, (...args: any[]) => any>();
    const handlers = new Map<string, (...args: any[]) => any>();
    const server = {
      paseo: fake.api,
      addHook(name: string, fn: (...args: any[]) => any) { hooks.set(name, fn); return () => hooks.delete(name); },
      handle(contract: { name: string }, fn: (...args: any[]) => any) { handlers.set(contract.name, fn); },
      registerSettings(definition: any) {
        return { read: async () => ({ status: "ready", revision: "test", values: definition.schema.parse({}) }), subscribe: () => () => {} };
      },
    };
    const cleanup = contribute(server as any, {});
    try {
      fake.seed("a");
      const record = fake.agents.get("a")!;
      record.metadata[GOAL_METADATA_KEY] = newGoalDoc("a", "目标甲", BASE);
      record.metadata[METADATA_KEY] = {
        version: 1, agentId: "a", nextSeq: 2, archivedAt: null, updatedAt: 100,
        items: [reqItem({ doneWhen: "实测导出成功", updatedAt: 100 })],
      };
      fake.setTimeline("a", [
        { turnId: "t1", item: { type: "user_message", text: "继续" } },
        { turnId: "t1", item: { type: "assistant_message", text: "普通回复" } },
      ]);
      await hooks.get("agent.turn.after")!(
        { agent: { id: "a", provider: "claude", metadata: { ...record.metadata } }, turnId: "t1", outcome: { kind: "completed" } },
        { paseo: fake.api },
      );
      await flush();
      // 需求侧：in_progress 停滞 +1，revision/updatedAt 不变。
      const doc = fake.agents.get("a")!.metadata[METADATA_KEY] as any;
      assert.equal(doc.items[0].staleTurns, 1);
      assert.equal(doc.items[0].revision, 1);
      assert.equal(doc.items[0].updatedAt, 100);
      assert.equal(doc.updatedAt, 100);
      // 目标侧：续跑已发送且携带同一事务落定后的最新未闭索引（派单169 R66 起不再展示停滞轮数，数据仍静默累计）。
      assert.equal(fake.sends.length, 1);
      const text = fake.sends[0]!.text;
      assert.ok(text.includes("<session-requirements-open>"));
      assert.ok(text.includes("- R1 | 需求甲 | medium | 还差：未填写 | 等：无"), "续跑索引反映同一回合后的最新未闭条目（新排序精简格式）");
      assert.ok(!text.includes("停滞 1 轮"), "停滞轮数仅兼容读取，不再展示");
      assert.ok(!text.includes("完成标准：实测导出成功"), "doneWhen 仍保留在完整数据与面板，但不进精简索引");
      assert.ok(!BARE_GOAL.test(text));
      assert.equal(fake.goal("a")!.continuationCount, 1);
      assert.equal(fake.goal("a")!.active, true);
    } finally {
      await cleanup();
    }
  } finally {
    if (previousHome === undefined) delete process.env.PASEO_HOME; else process.env.PASEO_HOME = previousHome;
    await rm(root, { recursive: true, force: true });
  }
});

test("R24 统一入口：完成守卫经真实接线生效——有未关需求拒绝，面板完成畅通", async () => {
  const previousHome = process.env.PASEO_HOME;
  const root = await mkdtemp(join(tmpdir(), "sw-r24-guard-"));
  process.env.PASEO_HOME = join(root, "home");
  try {
    const fake = createFakePaseo();
    const hooks = new Map<string, (...args: any[]) => any>();
    const handlers = new Map<string, (...args: any[]) => any>();
    const server = {
      paseo: fake.api,
      addHook(name: string, fn: (...args: any[]) => any) { hooks.set(name, fn); return () => hooks.delete(name); },
      handle(contract: { name: string }, fn: (...args: any[]) => any) { handlers.set(contract.name, fn); },
      registerSettings(definition: any) {
        return { read: async () => ({ status: "ready", revision: "test", values: definition.schema.parse({}) }), subscribe: () => () => {} };
      },
    };
    const cleanup = contribute(server as any, {});
    try {
      fake.seed("a");
      const record = fake.agents.get("a")!;
      record.metadata[GOAL_METADATA_KEY] = newGoalDoc("a", "目标甲", BASE);
      record.metadata[METADATA_KEY] = {
        version: 1, agentId: "a", nextSeq: 2, archivedAt: null, updatedAt: 100,
        items: [reqItem({ doneWhen: "实测导出成功", updatedAt: 100 })],
      };
      // 经统一 open.before 注入目标工具（真实接线：需求回调已接入引擎）。
      const opened = await hooks.get("agent.open.before")!(
        { request: {
          agentId: "a", provider: "claude", cwd: "/w", workspaceId: "ws", reason: "resume", purpose: "interactive", title: null,
          background: false, labels: {}, metadata: { ...record.metadata },
          capabilities: { tools: true, disabledTools: [], appendSystemPrompt: true, mcpServers: false },
          appendSystemPrompt: [], tools: [], env: {}, mcpServers: {},
        } },
        { paseo: fake.api },
      );
      const complete = opened.tools.find((tool: any) => tool.name === "session_goal_complete");
      assert.ok(complete, "统一入口必须注入完成工具");
      const context = { agent: { id: "a", parentAgentId: null, background: false }, paseo: fake.api, notifications: {}, signal: new AbortController().signal };
      const rejected = await complete.execute({}, context) as any;
      assert.equal(rejected.isError, true, "真实接线下有未关需求默认拒绝");
      assert.ok(String(rejected.structuredContent.reason).includes("R1"));
      assert.equal(fake.goal("a")!.active, true);
      // 面板 RPC 完成畅通。
      const panel = await handlers.get("session-workbench.goal.control")!({ agentId: "a", action: "complete" }, { paseo: fake.api });
      assert.equal(panel.goal.status, "completed");
    } finally {
      await cleanup();
    }
  } finally {
    if (previousHome === undefined) delete process.env.PASEO_HOME; else process.env.PASEO_HOME = previousHome;
    await rm(root, { recursive: true, force: true });
  }
});
