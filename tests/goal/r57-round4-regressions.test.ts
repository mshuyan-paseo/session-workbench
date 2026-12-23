/**
 * R57 round-4 independent review regressions (dispatch-162/163). These tests were written by
 * the review/test side from evidence-e probes; they intentionally fail on pre-fix commits.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { GoalEngine } from "../../server/goal/engine.ts";
import { MetadataTransactionManager } from "../../server/metadata-tx.ts";
import { GOAL_METADATA_KEY, newGoalDoc, goalDocSchema } from "../../shared/goal/contracts.ts";
import { classifyGoalFailure } from "../../shared/goal/cadence.ts";
import { decide, goalDeliveryNextAt } from "../../shared/goal/runtime.ts";
import { R57FakeHost, settle, type HostCall } from "./helpers/r57-round4-fake-host.ts";

const BASE = Date.parse("2026-01-23T00:00:00.000Z");

function createEngine(host: R57FakeHost, warnings: string[] = []): GoalEngine {
  const tx = new MetadataTransactionManager(host.api.agents);
  let nonce = 0;
  const engine = new GoalEngine({
    tx, paseo: host.api, clock: host.clock, nonce: () => `r${++nonce}`,
    log: message => warnings.push(String(message)),
    continuationDelayMs: 1500, resumeWindowMs: 30_000, reconcileDebounceMs: 20,
    cadence: { transientBackoffMs: [60_000], transientSteadyMs: 60_000, transientWindowMs: 86_400_000, jitterMaxMs: 0, frequencyWindowMs: 300_000, frequencyLimit: 5 },
    random: () => 0,
  });
  host.hookSink = async event => {
    if (event.kind === "turn.before") await engine.onTurnBefore({ agent: { id: event.agentId, provider: "claude" }, turnId: event.turnId });
    else await engine.onTurnAfter({ agent: { id: event.agentId, provider: "claude" }, turnId: event.turnId, outcome: event.outcome });
  };
  return engine;
}

test("Triage R1: 限流含 token/maximum、auth 后端503 临时；无效密钥/incorrect key 永久；月度消费限额为 quota", () => {
  const cases: Array<[string, string | null, string, string]> = [
    ["Rate limit exceeded: too many tokens per minute. Please retry after 20 seconds.", null, "idle", "transient"],
    ["Rate limit reached: request exceeds the maximum tokens per minute. Retry in 20 seconds.", null, "idle", "transient"],
    ["503 Service Unavailable, please retry shortly.", "auth_service_unavailable", "idle", "transient"],
    ["API key not valid. Please pass a valid API key.", "API_KEY_INVALID", "idle", "unrecoverable"],
    ["Incorrect API key provided: sk-test-redacted.", null, "idle", "unrecoverable"],
    ["Invalid API key · Please run /login", null, "quota_wait", "unrecoverable"],
    ["You have exceeded your organization's monthly spending limit.", "rate_limit_error", "idle", "quota"],
  ];
  for (const [message, code, guard, expected] of cases) {
    assert.equal(classifyGoalFailure(message, code, guard as any).kind, expected, `${code ?? "no-code"} / ${message.slice(0, 55)}`);
  }
});

test("T5: d472 带 messageId 无正文的待发记录在解析/判定入口统一为 delivery_unknown，不猜测重发或显示正在续跑", () => {
  const raw = {
    ...newGoalDoc("p", "旧崩溃待发目标", BASE - 60_000),
    lastTurn: { turnId: "t-old", outcome: "completed", at: BASE - 1000 },
    continuedTurnIds: ["t-old"], lastContinuedTurnId: "t-old",
    continuationIntent: { key: "t-old", turnId: "t-old", at: BASE - 1000, messageId: "session-workbench:goal-continue:p:r1-c1-1234abcd:oldnonce" },
  };
  const parsed = goalDocSchema.parse(raw);
  assert.equal(parsed.obstruction?.reason, "delivery_unknown", "旧 d472 崩溃记录必须进入人工确认态");
  const decision = decide({ doc: parsed, live: { status: "idle" } }, BASE);
  assert.equal(decision.state, "blocked");
  assert.equal(decision.reason, "delivery_unknown");
  assert.equal(decision.action, "none");
});

test("T6: 系统回拨后未来 lastAttemptAt/at 以当前时间为起点收敛，不把退避或10分钟出口整体后移", () => {
  const now = BASE - 3_600_000; // clock rolled back one hour
  const pending = { key: "t", turnId: "t", at: BASE, messageId: "m", text: "body", action: "goal-continue" as const, attempts: 1, lastAttemptAt: BASE };
  assert.ok(goalDeliveryNextAt(pending, now) <= now + 2000, "第一次失败退避应从现在起2秒，而非未来戳+2秒");
  const doc: any = { ...newGoalDoc("p", "回拨目标", BASE - 60_000), obstruction: { reason: "send_failed", since: BASE }, continuationIntent: pending };
  const fresh = decide({ doc, live: { status: "idle" } }, now);
  assert.equal(fresh.state, "verifying");
  assert.equal(fresh.recheckAt, now + 2000, "回拨后的下一次重试应从现在起2秒，而非未来戳+2秒");
  const due = decide({ doc, live: { status: "idle" } }, now + 2001);
  assert.equal(due.action, "continue", "从现在起经过真实退避时长必须可重试");
  const old = decide({ doc, live: { status: "idle" } }, now + 10 * 60_000 + 1);
  assert.equal(old.state, "blocked", "经过真实10分钟后必须能进入 delivery_unknown");
  assert.equal(old.reason, "delivery_unknown");
});

async function emitUpdate(engine: GoalEngine, host: R57FakeHost, agentId = "p"): Promise<void> {
  const agent = host.agents.get(agentId)!;
  engine.onAgentUpdate({ kind: "upsert", agent: { ...structuredClone(agent), metadata: structuredClone(agent.metadata) } });
  await settle();
  await host.clock.advance(50, 25);
  await settle();
}

test("T2: 新建目标之前的旧完成历史不补判、不自动续跑", async () => {
  const host = new R57FakeHost({ start: BASE });
  host.addAgent("p");
  host.setTimeline("p", [
    { turnId: "old-user-turn", seqStart: 1, item: { type: "user_message", text: "一周前旧请求", messageId: "old-u", clientMessageId: "old-u" } },
    { turnId: "old-user-turn", seqStart: 2, item: { type: "assistant_message", text: "一周前已经回答完毕。" } },
  ]);
  const engine = createEngine(host);
  try {
    await engine.control({ agentId: "p", action: "set", text: "用户刚新建的目标", notify: false });
    await emitUpdate(engine, host);
    assert.equal(host.sendCalls.length, 0, "目标创建前的旧回答不能触发新目标续跑");
    assert.equal(host.goal("p")?.continuationCount ?? 0, 0);
  } finally { await engine.dispose(); }
});

test("T2: 整轮 attentionReason=finished 时，工具 failed/canceled 只是过程，必须补判 completed 且恰好续跑一次", async () => {
  for (const toolStatus of ["failed", "canceled"] as const) {
    const host = new R57FakeHost({ start: BASE });
    host.addAgent("p");
    host.setTimeline("p", [{ turnId: "t-baseline", seqStart: 1, item: { type: "user_message", text: "早先回合", messageId: "u-old", clientMessageId: "u-old" } }, { turnId: "t-baseline", seqStart: 2, item: { type: "assistant_message", text: "早先完成" } }]);
    const engine = createEngine(host);
    try {
      await engine.control({ agentId: "p", action: "set", text: "把测试修绿并实测", notify: false });
      host.pushEntries("p", [
        { turnId: "t-new", seqStart: 3, item: { type: "user_message", text: "继续处理测试", messageId: "u-new", clientMessageId: "u-new" } },
        { turnId: "t-new", seqStart: 4, item: { type: "tool_call", status: toolStatus, error: toolStatus === "failed" ? { message: "Command failed with exit code 1", code: "tool_error" } : null, text: "npm test" } },
        { turnId: "t-new", seqStart: 5, item: { type: "assistant_message", text: "测试曾失败，我改用其他方法已修正并复验，全部完成。" } },
      ]);
      host.agents.get("p")!.attentionReason = "finished";
      await emitUpdate(engine, host);
      const goal = host.goal("p");
      assert.equal(goal.lastTurn?.outcome, "completed", `${toolStatus}: 整轮权威 finished 不得被工具过程推翻`);
      const queued = host.sendCalls.filter(call => call.text.includes("【目标模式续跑"));
      assert.equal(queued.length, 1, `${toolStatus}: 正常完成只续跑一次，不能因工具失败排重试`);
    } finally { await engine.dispose(); }
  }
});

test("T2: 无整轮 attention、只有部分 assistant 文本的已中止回合保持未知，不补判完成、不发消息", async () => {
  const host = new R57FakeHost({ start: BASE });
  host.addAgent("p");
  host.setTimeline("p", [{ turnId: "t-baseline", seqStart: 1, item: { type: "user_message", text: "早先回合", messageId: "u-old", clientMessageId: "u-old" } }, { turnId: "t-baseline", seqStart: 2, item: { type: "assistant_message", text: "早先完成" } }]);
  const engine = createEngine(host);
  try {
    await engine.control({ agentId: "p", action: "set", text: "不要猜中止回合成功", notify: false });
    host.pushEntries("p", [
      { turnId: "t-new", seqStart: 3, item: { type: "user_message", text: "开始", messageId: "u-new", clientMessageId: "u-new" } },
      { turnId: "t-new", seqStart: 4, item: { type: "assistant_message", text: "我已改完第一个文件，接下来正在继续处理第二个文件时被中止了。" } },
    ]);
    host.agents.get("p")!.attentionReason = null;
    await emitUpdate(engine, host);
    assert.equal(host.sendCalls.length, 0, "部分文本不是整轮完成事实");
    assert.notEqual(host.goal("p")?.lastTurn?.outcome, "completed");
  } finally { await engine.dispose(); }
});

test("T3: 远端探测按 parent 标签完整翻页；目标子在第2页仍等待，全部结束后解除并只续跑一次", async () => {
  const host = new R57FakeHost({ start: BASE });
  const remoteWait = { hosts: [{ serverId: "srv-remote", label: "remote", connectedAt: new Date(BASE - 60_000).toISOString() }] };
  const doc = { ...newGoalDoc("p", "等待远端分页子会话", BASE - 60_000), remoteWait, lastTurn: { turnId: "t-old", outcome: "completed", at: BASE - 2000 }, continuedTurnIds: [] as string[] };
  host.addAgent("p", { metadata: { [GOAL_METADATA_KEY]: doc } });
  const children = Array.from({ length: 205 }, (_, index) => ({
    id: `child-${index + 1}`, status: index === 204 ? "running" : "idle",
    labels: index % 2 === 0 ? { "paseo.parent-agent-id": "p" } : { "paseo.parent-agent-id": "other-parent" },
  }));
  const listCalls: any[] = [];
  host.api.hosts = {
    async list() { return { self: { serverId: "srv-self" }, hosts: [{ serverId: "srv-remote", label: "remote", status: "online", enabled: true, connectedAt: new Date(BASE - 60_000).toISOString() }] }; },
    async client() {
      return {
        agents: {
          async list(options: any) {
            listCalls.push(options);
            let filtered = children;
            const labels = options?.filter?.labels;
            if (labels) filtered = filtered.filter(child => Object.entries(labels).every(([key, value]) => child.labels[key] === value));
            const limit = Math.min(50, options?.page?.limit ?? 50);
            const offset = Number(String(options?.page?.cursor ?? "offset:0").split(":")[1] ?? 0);
            const slice = filtered.slice(offset, offset + limit);
            const next = offset + slice.length;
            return { entries: slice.map(agent => ({ agent: structuredClone(agent) })), pageInfo: { hasMore: next < filtered.length, ...(next < filtered.length ? { nextCursor: `offset:${next}` } : {}) } };
          },
        },
        async dispose() {},
      };
    },
  };
  const engine = createEngine(host);
  try {
    await engine.startupScan();
    await settle();
    await host.clock.advance(40_000, 1000);
    await settle();
    assert.ok(listCalls.length > 0, "必须实际探测远端");
    assert.ok(listCalls.every(call => JSON.stringify(call?.filter?.labels ?? null) === JSON.stringify({ "paseo.parent-agent-id": "p" })), "每次远端查询都必须携带 parent 标签过滤，不能扫描无关代理");
    assert.equal(host.goal("p")?.remoteWait?.hosts?.length, 1, "第2页的 running 子会话必须阻止解除等待");
    assert.equal(host.sendCalls.length, 0, "等待未解除零发送");
    for (const child of children) child.status = "idle";
    await host.clock.advance(90_000, 1000);
    await settle();
    assert.equal(host.goal("p")?.remoteWait, undefined, "遍历所有页确认无运行子后必须解除等待");
    const continuations = host.sendCalls.filter(call => call.text.includes("【目标模式续跑"));
    assert.equal(continuations.length, 1, "解除后只续跑一次");
  } finally { await engine.dispose(); }
});

test("T4/B: 每会话最多一个定时器（假时钟计数）；本地稳定窗结束后自然清零，不靠多套账本", async () => {
  const host = new R57FakeHost({ start: BASE });
  const doc = { ...newGoalDoc("p", "等待本机子会话收尾", BASE - 60_000), lastTurn: { turnId: "t-old", outcome: "completed", at: BASE - 2000 }, continuedTurnIds: ["t-old"], waitingLocal: true };
  host.addAgent("p", { metadata: { [GOAL_METADATA_KEY]: doc } });
  const engine = createEngine(host);
  try {
    await engine.startupScan();
    await settle();
    assert.ok(host.clock.pendingCount() <= 1, `单会话待处理定时器应≤1，实际 ${host.clock.pendingCount()} at=${host.clock.pendingAt().join(",")}`);
    await host.clock.advance(900, 50);
    await settle();
    assert.ok(host.clock.pendingCount() <= 1, "稳定窗/兜底轮询不得为同一会话各挂多个定时器");
    assert.equal(host.goal("p")?.waitingLocal ?? undefined, undefined, "本机子已结束且超过稳定窗后应解除等待");
  } finally { await engine.dispose(); }
});
