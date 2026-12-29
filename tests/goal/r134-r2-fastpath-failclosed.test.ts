import { test } from "node:test";
import assert from "node:assert/strict";
import contribute from "../../index.server.ts";
import { GoalEngine } from "../../server/goal/engine.ts";
import { MetadataTransactionManager } from "../../server/metadata-tx.ts";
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
const LEGACY_ASK_WAKE_PREFIX = "session-workbench:ask-without-card-wake:";
const LEGACY_ASK_GUARD_STATE_KEY = "session-workbench-ask-guard";
const LEGACY_ASK_TITLE = "【提问未发卡 · 自检】";
const ASK_TEXT = "需要你帮忙确认的两件事：设备管理的显示名称和默认视图。方便时请找蒋澈问一下，其余我继续处理。";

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
    paseo: host.api,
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
  const cleanup = contribute(server as any, { log: () => {}, clock: host.clock }) as unknown as () => Promise<void>;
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
  const fault = {
    refreshThrow: false, refreshNull: false, refreshResultOnce: undefined as any,
    timelineThrow: false, timelineMalformedOnce: null as null | "null-entry" | "partial-entry" | "user-only", timelineAlwaysNull: false,
    refreshCalls: 0, timelineCalls: 0,
  };
  h.host.api.agents.ref = (agentId: string) => {
    const real = originalRef(agentId);
    if (agentId !== MAIN) return real;
    return {
      ...real,
      refresh: async () => {
        fault.refreshCalls += 1;
        if (fault.refreshThrow) { fault.refreshThrow = false; throw new Error("authoritative refresh temporarily unavailable"); }
        if (fault.refreshNull) { fault.refreshNull = false; return null; }
        if (fault.refreshResultOnce !== undefined) {
          const result = fault.refreshResultOnce;
          fault.refreshResultOnce = undefined;
          return structuredClone(result);
        }
        return real.refresh();
      },
      timeline: {
        ...real.timeline,
        refetch: async (options: any) => {
          fault.timelineCalls += 1;
          if (fault.timelineThrow) { fault.timelineThrow = false; throw new Error("timeline temporarily unavailable"); }
          if (fault.timelineMalformedOnce !== null) {
            const kind = fault.timelineMalformedOnce;
            fault.timelineMalformedOnce = null;
            if (kind === "user-only") {
              return {
                entries: [{
                  turnId: "t-user-only", seqStart: 1, timestamp: new Date(BASE).toISOString(),
                  item: { type: "user_message", text: "请继续推进设备管理这件事，完成后把显示名称和默认视图告诉我。", messageId: "user-only", clientMessageId: "user-only", source: "user" },
                }],
              };
            }
            return { entries: kind === "null-entry" ? [null] : [{ turnId: "t-partial-entry" }] };
          }
          if (fault.timelineAlwaysNull) return { entries: [null] };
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

test("R134-r3-D4-01 快路径 timeline entries:[null] → 严格校验元素 fail-closed，绝不抛 TypeError 中断 hook；回落完整主路径仍处理并发新建目标", async () => {
  const h = await setup();
  try {
    const fault = installOneShotReadFault(h);
    await beginTurn(h, "t-d4-null-entry", "普通聊天进行中并发新建目标，快路径读到 null 条目");
    const stalePayload = h.describe(MAIN);
    h.host.metadata(MAIN)[GOAL_METADATA_KEY] = structuredClone(concurrentGoal());
    fault.timelineMalformedOnce = "null-entry";
    await finishTurnWithOutcome(h, "t-d4-null-entry", { kind: "completed" }, "进度正常完成。", stalePayload);
    assert.equal(fault.timelineMalformedOnce, null, "一次性残缺 entries 已被快路径读到");
    assert.ok(fault.timelineCalls >= 2, "快路径拒绝 [null] 后完整主路径必须再次权威读取 timeline");
    const goal = h.host.goal(MAIN);
    assert.equal(goal?.lastTurn?.turnId, "t-d4-null-entry", "不得抛 TypeError 中断 hook；完整主路径必须处理并发新建目标");
    assert.equal(goal?.lastTurn?.outcome, "completed");
  } finally {
    await h.cleanup();
  }
});

test("R134-r3-D4-02 快路径 entries 为残缺对象 [{turnId}]（无有效 item）→ 必须 fail-closed 回落完整主路径重读，且退役后零自检投递", async () => {
  const h = await setup();
  try {
    const fault = installOneShotReadFault(h);
    await beginTurn(h, "t-partial-entry", "请继续推进设备管理这件事，完成后把显示名称和默认视图告诉我。");
    const stalePayload = h.describe(MAIN);
    fault.timelineMalformedOnce = "partial-entry";
    await finishTurnWithOutcome(h, "t-partial-entry", { kind: "completed" }, ASK_TEXT, stalePayload);
    assert.equal(fault.timelineMalformedOnce, null);
    assert.ok(fault.timelineCalls >= 2, "快路径拒绝无 item 的残缺条目后完整主路径重新读取真实时间线");
    const legacySends = h.host.sendCalls.filter(call => call.agentId === MAIN && (String(call.messageId).startsWith(LEGACY_ASK_WAKE_PREFIX) || String(call.text).includes(LEGACY_ASK_TITLE)));
    assert.equal(legacySends.length, 0, "回落完整主路径后也不得投递任何已退役自检提醒");
    assert.equal(h.host.metadata(MAIN)[LEGACY_ASK_GUARD_STATE_KEY], undefined, "不得写入历史守卫元数据键");
  } finally {
    await h.cleanup();
  }
});

test("R134-r3-D4-03 快路径与回落主路径持续读到 entries:[null] → 全程零 TypeError/零发送/零去重状态，其他钩子正常完成本回合", async () => {
  const h = await setup();
  try {
    const fault = installOneShotReadFault(h);
    await beginTurn(h, "t-d4-always-null", "普通聊天持续读到畸形空条目，不应抛异常。");
    const stalePayload = h.describe(MAIN);
    fault.timelineAlwaysNull = true;
    await finishTurnWithOutcome(h, "t-d4-always-null", { kind: "completed" }, ASK_TEXT, stalePayload);
    assert.ok(fault.timelineCalls >= 2, "快路径拒绝后完整主路径也读取到持续畸形的 [null]");
    const sends = h.host.sendCalls.filter(call => call.agentId === MAIN && (String(call.messageId).startsWith(LEGACY_ASK_WAKE_PREFIX) || String(call.text).includes(LEGACY_ASK_TITLE)));
    assert.equal(sends.length, 0, "持续畸形时间线宁可不发提醒，不抛异常");
    assert.equal(h.host.metadata(MAIN)[LEGACY_ASK_GUARD_STATE_KEY], undefined, "畸形读取不得写入历史守卫元数据键");
  } finally {
    await h.cleanup();
  }
});

test("R134-r3-D5-01 快路径 refresh 返回缺 id/status 的畸形 agent 快照 → 必须 fail-closed 回落完整主路径，不误判 ordinary 吞掉并发新建目标", async () => {
  const h = await setup();
  try {
    const fault = installOneShotReadFault(h);
    await beginTurn(h, "t-d5-missing", "普通聊天进行中并发新建目标，首次 refresh 缺 id/status");
    const stalePayload = h.describe(MAIN);
    h.host.metadata(MAIN)[GOAL_METADATA_KEY] = structuredClone(concurrentGoal());
    fault.refreshResultOnce = { agent: { metadata: {}, labels: {} } };
    await finishTurnWithOutcome(h, "t-d5-missing", { kind: "completed" }, "进度正常完成。", stalePayload);
    assert.ok(fault.refreshCalls >= 2, "快路径发现 refresh 快照缺 id/status 后完整主路径必须再次权威 refresh");
    const goal = h.host.goal(MAIN);
    assert.equal(goal?.lastTurn?.turnId, "t-d5-missing", "畸形 refresh 快照不得被判 ordinary 吞掉并发新建目标");
    assert.equal(goal?.lastTurn?.outcome, "completed");
  } finally {
    await h.cleanup();
  }
});

test("R134-r3-D5-02 快路径 refresh 快照 status=running（非 completed 预期终态）或 id 不匹配均 fail-closed 回落完整主路径处理并发目标", async () => {
  const cases = [
    { label: "status-running", turnId: "t-d5-running", snapshot: { id: MAIN, status: "running", metadata: {}, labels: {} } },
    { label: "id-mismatch", turnId: "t-d5-id", snapshot: { id: "other-agent", status: "idle", metadata: {}, labels: {} } },
  ];
  for (const entry of cases) {
    const h = await setup();
    try {
      const fault = installOneShotReadFault(h);
      await beginTurn(h, entry.turnId, `普通聊天进行中并发新建目标，首次 refresh ${entry.label}`);
      const stalePayload = h.describe(MAIN);
      h.host.metadata(MAIN)[GOAL_METADATA_KEY] = structuredClone(concurrentGoal());
      fault.refreshResultOnce = { agent: entry.snapshot };
      await finishTurnWithOutcome(h, entry.turnId, { kind: "completed" }, "进度正常完成。", stalePayload);
      assert.ok(fault.refreshCalls >= 2, `${entry.label}: 快路径拒绝非预期终态/错 id 快照后完整主路径必须再次权威 refresh`);
      const goal = h.host.goal(MAIN);
      assert.equal(goal?.lastTurn?.turnId, entry.turnId, `${entry.label}: 必须回落完整主路径处理并发新建目标`);
      assert.equal(goal?.lastTurn?.outcome, "completed");
    } finally {
      await h.cleanup();
    }
  }
});

test("R134-r4-Z2 快路径权威快照矩阵：labels 缺省 / [] / 原始值 / null 与 metadata 缺失 / null / [] / 原始值 共 8 例全部 fail-closed 回落完整主路径处理并发新建目标", async () => {
  const cases: Array<{ label: string; snapshot: Record<string, unknown> }> = [
    { label: "labels-missing", snapshot: { id: MAIN, status: "idle", metadata: {} } },
    { label: "labels-array", snapshot: { id: MAIN, status: "idle", metadata: {}, labels: [] } },
    { label: "labels-primitive", snapshot: { id: MAIN, status: "idle", metadata: {}, labels: "x" } },
    { label: "labels-null", snapshot: { id: MAIN, status: "idle", metadata: {}, labels: null } },
    { label: "metadata-missing", snapshot: { id: MAIN, status: "idle", labels: {} } },
    { label: "metadata-null", snapshot: { id: MAIN, status: "idle", metadata: null, labels: {} } },
    { label: "metadata-array", snapshot: { id: MAIN, status: "idle", metadata: [], labels: {} } },
    { label: "metadata-primitive", snapshot: { id: MAIN, status: "idle", metadata: "x", labels: {} } },
  ];
  const failures: string[] = [];
  for (const entry of cases) {
    const h = await setup();
    try {
      const fault = installOneShotReadFault(h);
      const turnId = `t-r4-${entry.label}`;
      await beginTurn(h, turnId, `普通聊天进行中并发新建目标，首次 refresh ${entry.label}`);
      const stalePayload = h.describe(MAIN);
      h.host.metadata(MAIN)[GOAL_METADATA_KEY] = structuredClone(concurrentGoal());
      fault.refreshResultOnce = { agent: entry.snapshot };
      await finishTurnWithOutcome(h, turnId, { kind: "completed" }, "进度正常完成。", stalePayload);
      const goal = h.host.goal(MAIN);
      if (goal?.lastTurn?.turnId !== turnId || goal?.lastTurn?.outcome !== "completed") {
        failures.push(`${entry.label}: goalLastTurn=${JSON.stringify(goal?.lastTurn ?? null)} refreshCalls=${fault.refreshCalls}`);
      }
      if (fault.refreshCalls < 2) failures.push(`${entry.label}: refreshCalls=${fault.refreshCalls} (<2)`);
    } finally {
      await h.cleanup();
    }
  }
  assert.deepEqual(failures, [], `8 类 metadata/labels 缺失或畸形快照必须全部 fail-closed 回落完整主路径处理并发目标；旧实现吞目标明细：${failures.join(" | ")}`);
});

test("R134-r4-Z1 快路径时间线集合级完备性：合法但仅含 user_message、无任何可用 assistant_message 的残缺回合集必须 fail-closed 回落完整主路径重读，且退役后零自检投递", async () => {
  const h = await setup();
  try {
    const fault = installOneShotReadFault(h);
    await beginTurn(h, "t-user-only", "请继续推进设备管理这件事，完成后把显示名称和默认视图告诉我。");
    const stalePayload = h.describe(MAIN);
    fault.timelineMalformedOnce = "user-only";
    await finishTurnWithOutcome(h, "t-user-only", { kind: "completed" }, ASK_TEXT, stalePayload);
    assert.equal(fault.timelineMalformedOnce, null, "一次性仅 user_message 的残缺回合集已被快路径读到");
    assert.ok(fault.timelineCalls >= 2, `仅 user_message 无可用 assistant_message 的合法残缺回合集不得走快路径（实际 timelineCalls=${fault.timelineCalls}）`);
    const legacySends = h.host.sendCalls.filter(call => call.agentId === MAIN && (String(call.messageId).startsWith(LEGACY_ASK_WAKE_PREFIX) || String(call.text).includes(LEGACY_ASK_TITLE)));
    assert.equal(legacySends.length, 0, "回落完整主路径重读真实回合后，已退役自检提醒绝不再投递");
    assert.equal(h.host.metadata(MAIN)[LEGACY_ASK_GUARD_STATE_KEY], undefined, "不得写入历史守卫元数据键");
  } finally {
    await h.cleanup();
  }
});

test("R186-r2 严格快照 labels 校验直测（补 v0.8.6 Z2 盲区）：GoalEngine 快路径权威 refresh 返回 labels 缺省/数组/原始值/null 必须 fail-closed 回落完整主路径处理并发目标", async () => {
  const cases: Array<{ label: string; snapshot: Record<string, unknown> }> = [
    { label: "labels-missing", snapshot: { id: MAIN, status: "idle", metadata: {} } },
    { label: "labels-array", snapshot: { id: MAIN, status: "idle", metadata: {}, labels: [] } },
    { label: "labels-primitive", snapshot: { id: MAIN, status: "idle", metadata: {}, labels: "x" } },
    { label: "labels-null", snapshot: { id: MAIN, status: "idle", metadata: {}, labels: null } },
  ];
  const failures: string[] = [];
  for (const entry of cases) {
    const host = new R57FakeHost({ start: BASE, autoDispatchQueue: false });
    host.addAgent(MAIN, { status: "idle", provider: "claude", model: "m1", labels: {}, metadata: {} });
    const tx = new MetadataTransactionManager(host.api.agents);
    const engine = new GoalEngine({
      tx, paseo: host.api, clock: host.clock, nonce: () => `r186labels-${entry.label}`, log: () => {},
      continuationDelayMs: 0, getOpenRequirements: async () => [], getAllRequirements: async () => [],
    });
    try {
      const turnId = `t-labels-${entry.label}`;
      host.agents.get(MAIN)!.status = "running";
      host.pushEntries(MAIN, [{
        turnId, seqStart: 1, timestamp: new Date(BASE).toISOString(),
        item: { type: "user_message", text: "普通聊天进行中并发新建目标", messageId: `user-${turnId}`, clientMessageId: `user-${turnId}`, source: "user" },
      }]);
      const hookAgent = { id: MAIN, provider: "claude", metadata: {}, labels: {}, background: false };
      await engine.onTurnBefore({ agent: hookAgent, turnId });
      // 回合进行中宿主 metadata 被并发写入生效目标；快路径的权威 refresh 必须自行识别并回落，不能靠 QA 或陈旧 payload 兜底。
      host.metadata(MAIN)[GOAL_METADATA_KEY] = structuredClone(concurrentGoal());
      const realRef = host.api.agents.ref.bind(host.api.agents);
      let refreshCalls = 0;
      host.api.agents.ref = ((agentId: string) => {
        const real = realRef(agentId);
        if (agentId !== MAIN) return real;
        return {
          ...real,
          refresh: async () => {
            refreshCalls += 1;
            if (refreshCalls === 1) return { agent: structuredClone(entry.snapshot) };
            return await real.refresh();
          },
        };
      }) as typeof host.api.agents.ref;
      host.pushEntries(MAIN, [{
        turnId, seqStart: 2, timestamp: new Date(BASE + 100).toISOString(),
        item: { type: "assistant_message", text: "进度正常完成。", messageId: `assistant-${turnId}` },
      }]);
      host.agents.get(MAIN)!.status = "idle";
      host.agents.get(MAIN)!.attentionReason = "finished";
      await engine.onTurnAfter({ agent: hookAgent, turnId, outcome: { kind: "completed" } });
      await settle(60);
      const goal = host.goal(MAIN);
      if (goal?.lastTurn?.turnId !== turnId || goal?.lastTurn?.outcome !== "completed") {
        failures.push(`${entry.label}: goalLastTurn=${JSON.stringify(goal?.lastTurn ?? null)} refreshCalls=${refreshCalls}`);
      }
      if (refreshCalls < 2) failures.push(`${entry.label}: refreshCalls=${refreshCalls} (<2)`);
    } finally {
      await engine.dispose();
    }
  }
  assert.deepEqual(failures, [], `labels 缺省/数组/原始值/null 的权威 refresh 快照必须由 GoalEngine 自身严格校验 fail-closed 回落完整主路径；删除 labels 校验会走快路径吞掉并发目标：${failures.join(" | ")}`);
});

test("R195 seq105 严格快照 metadata 校验直测（server/goal/engine.ts:195）：GoalEngine 快路径权威 refresh 返回 metadata 缺省/null/数组/原始值/原型继承/非普通对象必须全部 fail-closed 回落完整主路径处理并发目标", async () => {
  const inheritedMetadataSnapshot = Object.create({ metadata: {} });
  inheritedMetadataSnapshot.id = MAIN;
  inheritedMetadataSnapshot.status = "idle";
  inheritedMetadataSnapshot.labels = {};

  const cases: Array<{ label: string; makeSnapshot: () => unknown }> = [
    { label: "metadata-missing", makeSnapshot: () => ({ id: MAIN, status: "idle", labels: {} }) },
    { label: "metadata-null", makeSnapshot: () => ({ id: MAIN, status: "idle", metadata: null, labels: {} }) },
    { label: "metadata-array", makeSnapshot: () => ({ id: MAIN, status: "idle", metadata: [], labels: {} }) },
    { label: "metadata-primitive", makeSnapshot: () => ({ id: MAIN, status: "idle", metadata: "x", labels: {} }) },
    { label: "metadata-inherited", makeSnapshot: () => inheritedMetadataSnapshot },
    { label: "metadata-date-nonplain", makeSnapshot: () => ({ id: MAIN, status: "idle", metadata: new Date(), labels: {} }) },
  ];
  const failures: string[] = [];
  for (const entry of cases) {
    const host = new R57FakeHost({ start: BASE, autoDispatchQueue: false });
    host.addAgent(MAIN, { status: "idle", provider: "claude", model: "m1", labels: {}, metadata: {} });
    const tx = new MetadataTransactionManager(host.api.agents);
    const engine = new GoalEngine({
      tx, paseo: host.api, clock: host.clock, nonce: () => `r195meta-${entry.label}`, log: () => {},
      continuationDelayMs: 0, getOpenRequirements: async () => [], getAllRequirements: async () => [],
    });
    try {
      const turnId = `t-meta-${entry.label}`;
      host.agents.get(MAIN)!.status = "running";
      host.pushEntries(MAIN, [{
        turnId, seqStart: 1, timestamp: new Date(BASE).toISOString(),
        item: { type: "user_message", text: "普通聊天进行中并发新建目标", messageId: `user-${turnId}`, clientMessageId: `user-${turnId}`, source: "user" },
      }]);
      const hookAgent = { id: MAIN, provider: "claude", metadata: {}, labels: {}, background: false };
      await engine.onTurnBefore({ agent: hookAgent, turnId });
      host.metadata(MAIN)[GOAL_METADATA_KEY] = structuredClone(concurrentGoal());
      const realRef = host.api.agents.ref.bind(host.api.agents);
      let refreshCalls = 0;
      host.api.agents.ref = ((agentId: string) => {
        const real = realRef(agentId);
        if (agentId !== MAIN) return real;
        return {
          ...real,
          refresh: async () => {
            refreshCalls += 1;
            if (refreshCalls === 1) return { agent: entry.makeSnapshot() as any };
            return await real.refresh();
          },
        };
      }) as typeof host.api.agents.ref;
      host.pushEntries(MAIN, [{
        turnId, seqStart: 2, timestamp: new Date(BASE + 100).toISOString(),
        item: { type: "assistant_message", text: "进度正常完成。", messageId: `assistant-${turnId}` },
      }]);
      host.agents.get(MAIN)!.status = "idle";
      host.agents.get(MAIN)!.attentionReason = "finished";
      await engine.onTurnAfter({ agent: hookAgent, turnId, outcome: { kind: "completed" } });
      await settle(60);
      const goal = host.goal(MAIN);
      if (goal?.lastTurn?.turnId !== turnId || goal?.lastTurn?.outcome !== "completed") {
        failures.push(`${entry.label}: goalLastTurn=${JSON.stringify(goal?.lastTurn ?? null)} refreshCalls=${refreshCalls}`);
      }
      if (refreshCalls < 2) failures.push(`${entry.label}: refreshCalls=${refreshCalls} (<2)`);
    } finally {
      await engine.dispose();
    }
  }
  assert.deepEqual(failures, [], `metadata 缺省/null/数组/原始值/原型继承/非普通对象的权威 refresh 快照必须由 GoalEngine:195 严格校验 fail-closed 回落完整主路径：${failures.join(" | ")}`);
});
