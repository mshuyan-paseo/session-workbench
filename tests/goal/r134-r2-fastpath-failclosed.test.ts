import { test } from "node:test";
import assert from "node:assert/strict";
import contribute from "../../index.server.ts";
import { GOAL_METADATA_KEY, newGoalDoc, type GoalDoc } from "../../shared/goal/contracts.ts";
import { R57FakeHost, settle } from "./helpers/r57-round4-fake-host.ts";

/**
 * R134 r2 / Y2：SW-H3 快路径严格 fail-closed。
 * 只有 outcome.kind === "completed" 且权威 refresh/timeline 全部成功返回、并明确确认无目标/无需求/非 /goal 才允许 handled:true；
 * 非 completed（failed/canceled）、读取抛错、返回 null 或空条目等状态不确定一律交回完整主路径，
 * 绝不吞掉回合进行中并发新建的目标回合。
 */

const BASE = Date.parse("2026-02-04T00:00:00.000Z");
const MAIN = "main-root";

interface Harness {
  host: R57FakeHost;
  hooks: Map<string, (...args: any[]) => any>;
  context: { paseo: any };
  cleanup: () => Promise<void>;
  describe: (agentId: string) => any;
}

async function flush(): Promise<void> {
  await settle(100);
  await new Promise<void>(resolve => setTimeout(resolve, 0));
  await settle(100);
}

function describeAgent(host: R57FakeHost, agentId: string) {
  const a = host.agents.get(agentId)! as any;
  return {
    id: agentId, workspaceId: null, parentAgentId: a.labels?.["paseo.parent-agent-id"] ?? null,
    provider: a.provider, cwd: "/w", title: null, background: a.background === true, metadata: structuredClone(a.metadata),
  };
}

async function setup(): Promise<Harness> {
  const host = new R57FakeHost({ start: BASE, autoDispatchQueue: false });
  const hooks = new Map<string, (...args: any[]) => any>();
  const state = { settings: {} as Record<string, unknown> };
  const server = {
    addHook(name: string, fn: (...args: any[]) => any) { hooks.set(name, fn); return () => { hooks.delete(name); }; },
    handle(_contract: { name: string }, _fn: (...args: any[]) => any) {},
    registerSettings(definition: any) {
      return {
        async read() { return { status: "ready", revision: JSON.stringify(state.settings), values: definition.schema.parse(state.settings) }; },
        subscribe() { return () => {}; },
      };
    },
  };
  host.addAgent(MAIN, { status: "idle", provider: "claude", model: "m1", labels: {}, metadata: {} });
  const cleanup = contribute(server as any, { autoWake: false, log: () => {}, clock: host.clock }) as unknown as () => Promise<void>;
  const context = { paseo: host.api };
  const h: Harness = { host, hooks, context, cleanup, describe: id => describeAgent(host, id) };
  host.hookSink = async event => {
    const agent = describeAgent(host, event.agentId);
    if (event.kind === "turn.before") await hooks.get("agent.turn.before")!({ agent, turnId: event.turnId }, context);
    else if (event.kind === "turn.after") await hooks.get("agent.turn.after")!({ agent, turnId: event.turnId, outcome: event.outcome }, context);
  };
  // 预热绑定并清空调用账本。
  await hooks.get("agent.open.before")!({
    request: {
      agentId: MAIN, provider: "claude", cwd: "/w", workspaceId: null, reason: "resume", purpose: "interactive", title: null,
      background: false, labels: {}, metadata: {}, appendSystemPrompt: [], tools: [],
      capabilities: { tools: true, appendSystemPrompt: true, disabledTools: [] }, env: {}, mcpServers: {},
    },
  }, context);
  await flush();
  host.calls.length = 0;
  return h;
}

function concurrentGoal(): GoalDoc {
  return {
    ...newGoalDoc(MAIN, "回合进行中被并发新建/恢复的目标", BASE - 1000),
    lastActiveProvider: "claude",
    lastActiveModel: "m1",
    baselineTurnId: "seed-turn",
    baselineAt: BASE - 900,
  };
}

function seqFor(host: R57FakeHost, agentId: string, turnId: string): number {
  const entries = host.timelines.get(agentId) ?? [];
  return entries.filter((entry: any) => entry.turnId === turnId).reduce((max: number, entry: any) => Math.max(max, Number(entry.seqStart ?? 0)), 0) + 1;
}

async function beginTurn(h: Harness, turnId: string, userText: string): Promise<void> {
  const agent = h.host.agents.get(MAIN)!;
  agent.status = "running";
  agent.attentionReason = null;
  h.host.pushEntries(MAIN, [{
    turnId, seqStart: seqFor(h.host, MAIN, turnId), timestamp: new Date(BASE).toISOString(),
    item: { type: "user_message", text: userText, messageId: `user-${turnId}`, clientMessageId: `user-${turnId}`, source: "user" },
  }]);
  await h.hooks.get("agent.turn.before")!({ agent: h.describe(MAIN), turnId }, h.context);
}

async function finishTurnWithOutcome(h: Harness, turnId: string, outcome: any, assistantText: string, staleAgentPayload?: any): Promise<void> {
  const agent = h.host.agents.get(MAIN)!;
  h.host.pushEntries(MAIN, [{
    turnId, seqStart: seqFor(h.host, MAIN, turnId), timestamp: new Date(BASE + 100).toISOString(),
    item: { type: "assistant_message", text: assistantText, messageId: `assistant-${turnId}` },
  }]);
  agent.status = outcome.kind === "failed" ? "error" : "idle";
  agent.attentionReason = outcome.kind === "completed" ? "finished" : outcome.kind === "failed" ? "error" : null;
  // Y2 场景：after 钩子携带的 agent metadata 可能是回合开始时的陈旧 payload（不含回合进行中并发写入的目标），
  // 必须以权威 refresh/timeline 为准；不可凭陈旧 payload 判断快路径后吞掉目标。
  await h.hooks.get("agent.turn.after")!({ agent: staleAgentPayload ?? h.describe(MAIN), turnId, outcome }, h.context);
  await flush();
}

/** 在宿主 ref 上注入一次性 refresh/timeline 故障（仅影响 MAIN）。 */
function installOneShotReadFault(h: Harness) {
  const originalRef = h.host.api.agents.ref.bind(h.host.api.agents);
  const fault = { refreshThrow: false, refreshNull: false, timelineThrow: false, refreshCalls: 0, timelineCalls: 0 };
  h.host.api.agents.ref = (agentId: string) => {
    const real = originalRef(agentId);
    if (agentId !== MAIN) return real;
    return {
      ...real,
      refresh: async () => {
        fault.refreshCalls += 1;
        if (fault.refreshThrow) { fault.refreshThrow = false; throw new Error("authoritative refresh temporarily unavailable"); }
        if (fault.refreshNull) { fault.refreshNull = false; return null; }
        return real.refresh();
      },
      timeline: {
        ...real.timeline,
        refetch: async (options: any) => {
          fault.timelineCalls += 1;
          if (fault.timelineThrow) { fault.timelineThrow = false; throw new Error("timeline temporarily unavailable"); }
          return real.timeline.refetch(options);
        },
      },
    };
  };
  return fault;
}

async function runNonCompletedOutcomeCase(outcome: { kind: "failed"; error: { message: string } } | { kind: "canceled"; reason: string }) {
  const h = await setup();
  try {
    await beginTurn(h, `t-${outcome.kind}`, "这条普通聊天在回合进行中并发出现了新目标");
    const stalePayload = h.describe(MAIN);
    // 回合进行中宿主 metadata 被并发写入一个生效目标（例如另一入口 set/工具启动）。
    h.host.metadata(MAIN)[GOAL_METADATA_KEY] = structuredClone(concurrentGoal());
    await finishTurnWithOutcome(h, `t-${outcome.kind}`, outcome, "收到，本回合以非 completed 结束。", stalePayload);
    const goal = h.host.goal(MAIN);
    assert.equal(goal?.lastTurn?.turnId, `t-${outcome.kind}`, `${outcome.kind} 回合必须由完整主路径落盘到并发新建目标，不得被快路径吞掉`);
    assert.equal(goal?.lastTurn?.outcome, outcome.kind);
  } finally {
    await h.cleanup();
  }
}

test("R134-r2-Y2 failed 非 completed 回合遇到运行中并发新建目标：不得快路径收口吞掉，必须回落完整主路径处理目标回合", async () => {
  await runNonCompletedOutcomeCase({ kind: "failed", error: { message: "provider stream failed" } });
});

test("R134-r2-Y2 canceled 非 completed 回合遇到运行中并发新建目标：不得快路径收口吞掉，必须回落完整主路径处理目标回合", async () => {
  await runNonCompletedOutcomeCase({ kind: "canceled", reason: "user_stop" });
});

test("R134-r2-Y2 权威 refresh 抛错 → 状态不确定必须 fail-closed 回落完整主路径，不吞并发新建目标", async () => {
  const h = await setup();
  try {
    const fault = installOneShotReadFault(h);
    await beginTurn(h, "t-refresh-throw", "普通聊天进行中并发新建目标");
    const stalePayload = h.describe(MAIN);
    h.host.metadata(MAIN)[GOAL_METADATA_KEY] = structuredClone(concurrentGoal());
    fault.refreshThrow = true;
    await finishTurnWithOutcome(h, "t-refresh-throw", { kind: "completed" }, "进度正常完成。", stalePayload);
    assert.equal(fault.refreshThrow, false, "一次性故障已被快路径权威读取遇到");
    assert.ok(fault.refreshCalls >= 2, "快路径刷新失败后完整主路径必须再次权威读取");
    const goal = h.host.goal(MAIN);
    assert.equal(goal?.lastTurn?.turnId, "t-refresh-throw", "完整主路径必须处理并发新建目标的本回合");
    assert.equal(goal?.lastTurn?.outcome, "completed");
  } finally {
    await h.cleanup();
  }
});

test("R134-r2-Y2 权威 refresh 返回 null（状态不确定）→ 必须 fail-closed 回落完整主路径，不吞并发新建目标", async () => {
  const h = await setup();
  try {
    const fault = installOneShotReadFault(h);
    await beginTurn(h, "t-refresh-null", "普通聊天进行中并发新建目标");
    const stalePayload = h.describe(MAIN);
    h.host.metadata(MAIN)[GOAL_METADATA_KEY] = structuredClone(concurrentGoal());
    fault.refreshNull = true;
    await finishTurnWithOutcome(h, "t-refresh-null", { kind: "completed" }, "进度正常完成。", stalePayload);
    assert.equal(fault.refreshNull, false);
    assert.ok(fault.refreshCalls >= 2, "null 结果不得当作已确认无目标；完整主路径再次权威读取");
    const goal = h.host.goal(MAIN);
    assert.equal(goal?.lastTurn?.turnId, "t-refresh-null");
    assert.equal(goal?.lastTurn?.outcome, "completed");
  } finally {
    await h.cleanup();
  }
});

test("R134-r2-Y2 权威 timeline 抛错 → 必须 fail-closed 回落完整主路径，不吞并发新建目标", async () => {
  const h = await setup();
  try {
    const fault = installOneShotReadFault(h);
    await beginTurn(h, "t-timeline-throw", "普通聊天进行中并发新建目标");
    const stalePayload = h.describe(MAIN);
    h.host.metadata(MAIN)[GOAL_METADATA_KEY] = structuredClone(concurrentGoal());
    fault.timelineThrow = true;
    await finishTurnWithOutcome(h, "t-timeline-throw", { kind: "completed" }, "进度正常完成。", stalePayload);
    assert.equal(fault.timelineThrow, false);
    assert.ok(fault.timelineCalls >= 2, "快路径时间线抛错后完整主路径必须再次读取");
    const goal = h.host.goal(MAIN);
    assert.equal(goal?.lastTurn?.turnId, "t-timeline-throw");
    assert.equal(goal?.lastTurn?.outcome, "completed");
  } finally {
    await h.cleanup();
  }
});
