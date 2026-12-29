import { test } from "node:test";
import assert from "node:assert/strict";
import { GoalEngine, type GoalPaseoApi } from "../../server/goal/engine.ts";
import { MetadataTransactionManager } from "../../server/metadata-tx.ts";
import { GOAL_METADATA_KEY, newGoalDoc, type GoalDoc } from "../../shared/goal/contracts.ts";
import { R57FakeHost } from "./helpers/r57-round4-fake-host.ts";
import { createBoundedTimeline } from "../shared/r221-faithful-host.ts";
import { withPages } from "./helpers/timeline-pages.ts";

const BASE = Date.parse("2026-03-01T00:00:00.000Z");
const MAIN = "a";
const ORIGINAL = "持续升级：每一轮都真实闭环并留证。";
const STAGE = "### 新阶段\n\n- 完成大回合读取修复";

function reasoningEntry(turnId: string, seq: number, index: number) {
  return { turnId, seqStart: seq, item: { type: "reasoning", text: `推理片段 ${index}`, messageId: `r-${turnId}-${index}` } };
}
function toolEntry(turnId: string, seq: number, index: number) {
  return { turnId, seqStart: seq, item: { type: "tool_call", callId: `call-${turnId}-${index}`, status: "completed", error: null, detail: { type: "unknown", input: {}, output: null } } };
}
function assistantEntry(turnId: string, seq: number, text: string) {
  return { turnId, seqStart: seq, item: { type: "assistant_message", text, messageId: `assistant-${turnId}-${seq}` } };
}
function userEntry(turnId: string, seq: number, text: string, messageId = `user-${turnId}-${seq}`) {
  return { turnId, seqStart: seq, item: { type: "user_message", text, messageId, clientMessageId: messageId, source: "user" } };
}

function installBoundedTimeline(host: R57FakeHost, agentId: string, options: { pages?: boolean; maxRows?: number; maxBytes?: number } = {}) {
  const originalRef = host.api.agents.ref.bind(host.api.agents);
  const bounded = createBoundedTimeline(() => host.timelines.get(agentId) ?? [], options);
  host.api.agents.ref = (id: string) => {
    const real = originalRef(id);
    if (id !== agentId) return real;
    return {
      ...real,
      timeline: {
        ...real.timeline,
        refetch: bounded.refetch,
        ...(bounded.pages ? { pages: bounded.pages } : {}),
      },
    };
  };
  return bounded;
}

function makeEngine(host: R57FakeHost, logs: string[] = []) {
  const tx = new MetadataTransactionManager(host.api.agents);
  const engine = new GoalEngine({
    tx,
    paseo: host.api,
    clock: host.clock,
    log: line => logs.push(line),
    continuationDelayMs: 1500,
    reconcileDebounceMs: 200,
    random: () => 0,
  });
  return { tx, engine };
}

function bigTurn(turnId: string, userText: string, options: { assistant?: string; earlyTool?: boolean; filler?: number; userMessageId?: string } = {}) {
  const entries: any[] = [];
  let seq = 1;
  entries.push(userEntry(turnId, seq++, userText, options.userMessageId));
  if (options.earlyTool) entries.push(toolEntry(turnId, seq++, 1));
  const count = options.filler ?? 240;
  for (let i = 0; i < count; i += 1) entries.push(reasoningEntry(turnId, seq++, i));
  if (options.assistant !== undefined) entries.push(assistantEntry(turnId, seq++, options.assistant));
  return entries;
}

test("R221 D-C3 快路径大回合不丢 /goal：>200 行整轮跨页读完才判定，正常完成仍进入目标模式", async () => {
  const host = new R57FakeHost({ start: BASE, autoDispatchQueue: false });
  host.addAgent(MAIN, { status: "idle", provider: "dsh-managed", model: "deepseek-v4.1-flash-1214", metadata: {} });
  host.setTimeline(MAIN, bigTurn("t-big-goal", "/goal 完成大回合目标", { assistant: "收到，目标已启动。" }));
  const bounded = installBoundedTimeline(host, MAIN, { pages: true });
  const { tx, engine } = makeEngine(host);
  try {
    const agent = { id: MAIN, provider: "dsh-managed", metadata: {}, labels: {}, background: false, status: "running" } as any;
    await engine.onTurnBefore({ agent, turnId: "t-big-goal" });
    await engine.onTurnAfter({ agent: { ...agent, status: "idle" }, turnId: "t-big-goal", outcome: { kind: "completed" } });
    const goal = host.goal(MAIN);
    assert.ok(goal, "/goal in an early page must not be swallowed by the fast path");
    assert.equal(goal.active, true);
    assert.equal(goal.status, "active");
    assert.equal(goal.text, "完成大回合目标");
    assert.ok(bounded.stats.pagesCalls >= 1, "0.23 host pages() iterator is preferred");
  } finally {
    await engine.dispose();
    await tx.dispose();
  }
});

test("R221 D-C3 AI 自启：用户触发消息位于大回合首页时 startVerified 跨页核实成功而非误拒", async () => {
  const host = new R57FakeHost({ start: BASE, autoDispatchQueue: false });
  host.addAgent(MAIN, { status: "idle", provider: "dsh-managed", model: "m", metadata: {} });
  host.setTimeline(MAIN, bigTurn("t-big-start", "请以目标模式持续升级自检优化", { assistant: "我将持续执行。" }));
  installBoundedTimeline(host, MAIN, { pages: true });
  const { tx, engine } = makeEngine(host);
  try {
    const verdict = await engine.startVerified(MAIN, ORIGINAL, "用户明确要求持续以目标模式运营", { parentAgentId: null, background: false });
    assert.equal(verdict.ok, true, `AI start must verify the complete big turn: ${JSON.stringify(verdict)}`);
    if (verdict.ok) {
      assert.equal(verdict.goal.origin, "ai");
      assert.equal(verdict.goal.originalGoal, ORIGINAL);
    }
  } finally {
    await engine.dispose();
    await tx.dispose();
  }
});

test("R221 D-C3 用户改写归因：大回合首页真实用户消息仍被识别，更新重置进度/阻碍并建立恢复标记", async () => {
  const host = new R57FakeHost({ start: BASE, autoDispatchQueue: false });
  const doc: GoalDoc = {
    ...newGoalDoc(MAIN, "旧目标", BASE - 10_000),
    noProgressCount: 2,
    continuationCount: 2,
    obstruction: { reason: "user_stopped", since: BASE - 5000 },
  };
  host.addAgent(MAIN, { status: "idle", provider: "claude", model: "m", metadata: { [GOAL_METADATA_KEY]: doc } });
  host.setTimeline(MAIN, bigTurn("t-big-update", "请把目标改为新的阶段计划", { assistant: "好的，已按用户要求更新。" }));
  installBoundedTimeline(host, MAIN, { pages: true });
  const { tx, engine } = makeEngine(host);
  try {
    const verdict = await engine.updateVerified(MAIN, STAGE, "用户要求调整", { parentAgentId: null, background: false });
    assert.equal(verdict.ok, true, JSON.stringify(verdict));
    const fresh = host.goal(MAIN);
    assert.equal(fresh.text, STAGE);
    assert.equal(fresh.noProgressCount, 0, "user-requested rewrite resets progress");
    assert.equal(fresh.obstruction, undefined, "user-requested rewrite clears old stop obstruction");
    assert.equal(fresh.resumeRequestedAt, BASE, "user-requested rewrite marks resume");
  } finally {
    await engine.dispose();
    await tx.dispose();
  }
});

test("R221 D-C3 无进展计数：大回合早期 tool_call 不被尾页截掉，自动续跑正常有进展不误增/误停", async () => {
  const host = new R57FakeHost({ start: BASE, autoDispatchQueue: false });
  const doc: GoalDoc = {
    ...newGoalDoc(MAIN, ORIGINAL, BASE - 10_000),
    continuationCount: 2,
    noProgressCount: 2,
    autoTurn: { turnId: "t-big-auto" },
  };
  host.addAgent(MAIN, { status: "idle", provider: "dsh-managed", model: "m", metadata: { [GOAL_METADATA_KEY]: doc } });
  const entries = bigTurn("t-big-auto", "session-workbench:goal-continue:a:r:nonce", { assistant: "工作继续推进。", earlyTool: true, filler: 240, userMessageId: "session-workbench:goal-continue:a:r:nonce" });
  host.setTimeline(MAIN, entries);
  installBoundedTimeline(host, MAIN, { pages: true });
  const { tx, engine } = makeEngine(host);
  try {
    await engine.onTurnAfter({ agent: { id: MAIN, provider: "dsh-managed" }, turnId: "t-big-auto", outcome: { kind: "completed" } });
    const fresh = host.goal(MAIN);
    assert.equal(fresh.lastTurn?.turnId, "t-big-auto");
    assert.equal(fresh.noProgressCount, 0, "early tool_call proves progress for the full turn");
    assert.equal(fresh.obstruction, undefined, "goal must not be falsely stopped as no_progress");
  } finally {
    await engine.dispose();
    await tx.dispose();
  }
});

test("R221 D-C3 需求守卫让位：大回合新用户消息被尾页截掉时 hasUnprocessedUserMessage 保守返回 true", async () => {
  const host = new R57FakeHost({ start: BASE, autoDispatchQueue: false });
  host.addAgent(MAIN, { status: "idle", provider: "dsh-managed", model: "m", metadata: {} });
  const entries: any[] = [userEntry("old", 1, "旧用户消息"), assistantEntry("old", 2, "旧回复")];
  let seq = 3;
  entries.push(userEntry("new-big", seq++, "用户新抢发的大回合要求"));
  for (let i = 0; i < 240; i += 1) entries.push(reasoningEntry("new-big", seq++, i));
  entries.push(assistantEntry("new-big", seq++, "正在进行新要求。"));
  host.setTimeline(MAIN, entries);
  installBoundedTimeline(host, MAIN, { pages: true });
  const { tx, engine } = makeEngine(host);
  try {
    const pending = await (engine as any).hasUnprocessedUserMessage(MAIN, "old");
    assert.equal(pending, true, "truncated/forward-looking guard must yield to the user's new big turn");
  } finally {
    await engine.dispose();
    await tx.dispose();
  }
});

test("R221 D-C3 incomplete fail-closed：超过保护预算读取不完整时 startVerified 拒绝写入而不误认无入站", async () => {
  const host = new R57FakeHost({ start: BASE, autoDispatchQueue: false });
  host.addAgent(MAIN, { status: "idle", provider: "dsh-managed", model: "m", metadata: {} });
  // 2000-row guard budget is exceeded by the filler rows before the turn's beginning can be proven.
  host.setTimeline(MAIN, bigTurn("t-over-budget", "请以目标模式持续升级自检优化", { assistant: "已开始。", filler: 2100 }));
  installBoundedTimeline(host, MAIN, { pages: true });
  const { tx, engine } = makeEngine(host);
  try {
    const verdict = await engine.startVerified(MAIN, ORIGINAL, "用户明确要求持续以目标模式运营", { parentAgentId: null, background: false });
    assert.equal(verdict.ok, false);
    assert.match(verdict.ok ? "" : verdict.reason, /无法完整读取/);
    assert.equal(host.goal(MAIN), undefined, "no goal document may be written from incomplete evidence");
  } finally {
    await engine.dispose();
    await tx.dispose();
  }
});

test("R221 D-C8 GoalEngine establishObservation：状态键节流首条立即、恢复一条摘要，并彻底移除内嵌双前缀", async () => {
  let fail = true;
  let releaseCount = 0;
  const subscription = { ready: Promise.resolve(), subscribe: () => () => {}, release: async () => { releaseCount += 1; } };
  const api: GoalPaseoApi = {
    agents: {
      async list(options: any) {
        if (fail) throw new Error("list failed C:\\Users\\alice\\secret.txt");
        return { entries: [], pageInfo: { hasMore: false }, ...(options?.subscribe ? { subscription } : {}) };
      },
      ref() {
        return {
          async refresh() { return null; },
          async send() {},
          async setMetadata() {},
          timeline: withPages({ async refetch() { return { entries: [] }; } }),
        };
      },
    },
  };
  const logs: string[] = [];
  const tx = new MetadataTransactionManager(api.agents as any);
  const engine = new GoalEngine({ tx, paseo: api, log: line => logs.push(line), random: () => 0 });
  try {
    for (let i = 0; i < 3; i += 1) {
      assert.equal(await engine.startObservation(), false);
    }
    assert.equal(logs.length, 1, `establishObservation failures must be throttled: ${logs.join(" | ")}`);
    assert.ok(logs[0]!.includes("状态观察建立失败"));
    assert.ok(logs[0]!.includes("累计失败 1 次"), logs[0]);
    assert.equal(logs.some(line => line.includes("[session-workbench] [session-workbench]")), false);
    assert.equal(logs[0]!.includes("[session-workbench]"), false, "GoalEngine.fail must not embed the outer plugin prefix");
    assert.equal(logs[0]!.includes("secret.txt") || logs[0]!.includes("C:\\Users"), false, "failure log must be sanitized");
    fail = false;
    assert.equal(await engine.startObservation(), true);
    assert.equal(logs.length, 2, `one recovery summary expected: ${logs.join(" | ")}`);
    assert.ok(logs[1]!.includes("已恢复"));
    assert.ok(logs[1]!.includes("累计失败 3 次"));
  } finally {
    await engine.dispose();
    await tx.dispose();
  }
  assert.equal(releaseCount, 1, "observation subscription is released on dispose");
});
