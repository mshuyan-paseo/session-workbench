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
import { hostTurnBaseline } from "../../server/goal/delivery.ts";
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

test("T6: 系统回拨后未来 lastAttemptAt/at 以当前时间为起点收敛并持久生效，不无限后移重试与10分钟出口", async () => {
  const now = BASE - 3_600_000; // clock rolled back one hour
  const pending = { key: "t", turnId: "t", at: BASE, messageId: "m", text: "body", action: "goal-continue" as const, attempts: 1, lastAttemptAt: BASE };
  assert.ok(goalDeliveryNextAt(pending, now) <= now + 2000, "第一次失败退避应从现在起2秒，而非未来戳+2秒");
  const doc: any = { ...newGoalDoc("p", "回拨目标", BASE - 60_000), obstruction: { reason: "send_failed", since: BASE }, continuationIntent: pending };
  const fresh = decide({ doc, live: { status: "idle" } }, now);
  assert.equal(fresh.state, "verifying");
  assert.equal(fresh.recheckAt, now + 2000, "回拨后的下一次重试应从现在起2秒，而非未来戳+2秒");
  const host = new R57FakeHost({ start: now });
  const oldId = "session-workbench:goal-continue:p:r1-c1-1234abcd:rollback";
  host.addAgent("p", { metadata: { [GOAL_METADATA_KEY]: { ...doc, continuationIntent: { ...pending, messageId: oldId } } } });
  const engine = createEngine(host);
  try {
    await engine.startupScan();
    await settle();
    const firstAt = host.clock.pendingAt();
    assert.ok(firstAt.length >= 1 && firstAt.some(at => at <= now + 2000), "回拨后首个重试唤醒必须从现在起不超过2秒");
    await host.clock.advance(5000, 100);
    await settle(100);
    assert.ok(host.sendCalls.some(call => call.messageId === oldId), "退避2秒后必须真实重试原编号，不能每轮把未来戳重新垫到当前之后");
    // Advance across real elapsed time; the written confirmation deadline must also be
    // measured from clamped current time, not the future persisted authorization stamp.
    await host.clock.advance(10 * 60_000, 5000);
    await settle(120);
    const decision = decide({ doc: host.goal("p"), live: { status: "idle" } }, host.clock.now());
    assert.equal(decision.state, "blocked", "回拨不延后人工 delivery_unknown 出口");
    assert.equal(decision.reason, "delivery_unknown");
  } finally { await engine.dispose(); }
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

test("T2/方案A: 离线窗口 finished（完整 assistant＋tool failed/canceled）不盲猜补判，零续跑零 recovered", async () => {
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
      // 派单173 方案 A：宿主取消不回滚已流出的 assistant，finished 无法区分完成/取消，离线一律不盲猜补判。
      assert.ok(!(goal.lastTurn?.outcome === "completed" && goal.lastTurn?.recovered === true), `${toolStatus}: 离线 finished 不得盲猜补判 completed/recovered`);
      const queued = host.sendCalls.filter(call => call.text.includes("【目标模式续跑"));
      assert.equal(queued.length, 0, `${toolStatus}: 方案A 离线窗口不自动续跑（在线实时 completed 的 tool 过程不推翻整轮另由实时钩子路径覆盖）`);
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

test("续派2/方案A: tool_call-only 回合仍是合法基线证据（不限 user_message），但离线窗口不盲猜补判续跑", async () => {
  const host = new R57FakeHost({ start: BASE });
  host.addAgent("p");
  host.setTimeline("p", [
    { turnId: "t-baseline", seqStart: 1, item: { type: "user_message", text: "旧回合", messageId: "u-b", clientMessageId: "u-b" } },
    { turnId: "t-baseline", seqStart: 2, item: { type: "assistant_message", text: "旧完成" } },
  ]);
  const engine = createEngine(host);
  try {
    await engine.control({ agentId: "p", action: "set", text: "等待子会话通知后继续目标", notify: false });
    // 子会话完成通知唤醒父代理：这一轮没有 user_message，时间线只有 tool_call。
    host.pushEntries("p", [
      { turnId: "t-child-wake", seqStart: 3, item: { type: "tool_call", name: "child_notification", status: "completed", callId: "c1" } },
    ]);
    host.agents.get("p")!.attentionReason = "finished";
    // 基线识别仍不限条目类型：hostTurnBaseline 必须能取到 tool_call-only 回合的 turnId。
    const baseline = await hostTurnBaseline(host.api, "p");
    assert.equal(baseline.ok, true);
    assert.equal(baseline.turnId, "t-child-wake", "tool_call-only 回合仍是合法基线/最新回合证据");
    await emitUpdate(engine, host);
    // 派单173 方案 A：离线 finished 不盲猜补判，零续跑零 recovered。
    assert.ok(!(host.goal("p")?.lastTurn?.outcome === "completed" && host.goal("p")?.lastTurn?.recovered === true), "tool_call-only 离线回合不得盲猜补判完成");
    assert.equal(host.sendCalls.filter(call => call.text.includes("【目标模式续跑")).length, 0, "方案A 离线窗口不自动续跑");
  } finally { await engine.dispose(); }
});

test("续派3: 升级前旧目标无 baselineAt —— 有 lastTurn 以它作基线；无 lastTurn 首次核对登记当前最新回合，绝不回填历史", async () => {
  // Parse/migration half: recorded lastTurn is the historical baseline.
  const raw = {
    ...newGoalDoc("p", "旧版已运行目标", BASE - 60_000),
    lastTurn: { turnId: "t-recorded", outcome: "completed", at: BASE - 10_000 },
    continuedTurnIds: ["t-recorded"], lastContinuedTurnId: "t-recorded",
  };
  const parsed = goalDocSchema.parse(raw);
  assert.equal(parsed.baselineTurnId, "t-recorded", "解析时为无 baseline 的旧目标补 lastTurn 基线 turnId");
  assert.equal(parsed.baselineAt, BASE - 10_000, "基线时间取已记录 lastTurn.at，不得重置为当前");

  // Runtime half: a legacy draft without any recorded turn registers the current latest
  // turn as its starting baseline. That old/new-to-document turn is not backfilled.
  const host = new R57FakeHost({ start: BASE });
  const legacy = { ...newGoalDoc("p", "无 lastTurn 的旧目标", BASE - 60_000) };
  delete (legacy as any).baselineAt; delete (legacy as any).baselineTurnId;
  host.addAgent("p", { metadata: { [GOAL_METADATA_KEY]: legacy } });
  host.setTimeline("p", [
    { turnId: "t-before-first-seen", seqStart: 1, item: { type: "tool_call", name: "scheduled_wake", status: "completed", callId: "old" } },
    { turnId: "t-before-first-seen", seqStart: 2, item: { type: "assistant_message", text: "在插件首次看见之前已经完成。" } },
  ]);
  host.agents.get("p")!.attentionReason = "finished";
  const engine = createEngine(host);
  try {
    await engine.startupScan();
    await settle();
    assert.equal(host.sendCalls.length, 0, "首次见到且没有既有 lastTurn 的旧目标不得把当前历史当新完成自动续跑");
    const migrated = host.goal("p");
    assert.equal(migrated?.baselineTurnId, "t-before-first-seen", "首次核对登记当前最新回合为基线");
    assert.equal(typeof migrated?.baselineAt, "number");
  } finally { await engine.dispose(); }
});

test("续派1: 操作已开始但尚未落盘时（同步前缀已 bump gen/inflight）发送最终闸门必须放弃旧授权", async () => {
  // Black-box schedule: pause control reaches its metadata write RPC; hold that write
  // until after the completion hook's delivery decision has passed earlier awaits.
  const host = new R57FakeHost({ start: BASE });
  host.addAgent("p");
  const engine = createEngine(host);
  try {
    await engine.control({ agentId: "p", action: "set", text: "暂停未落盘时不可发旧消息", notify: false });
    host.pushEntries("p", [{ turnId: "t1", seqStart: 1, item: { type: "user_message", text: "完成", messageId: "u1", clientMessageId: "u1" } }]);
    let pausePromise: Promise<unknown> | undefined;
    let releaseWrite!: () => void;
    const writeGate = new Promise<void>(resolve => { releaseWrite = resolve; });
    let gated = false;
    host.api.agents.ref = ((original: any) => (agentId: string) => {
      const handle = original(agentId);
      return { ...handle, async setMetadata(patch: any) {
        if (!gated && pausePromise && patch?.[GOAL_METADATA_KEY]?.paused === true) { gated = true; await writeGate; }
        return handle.setMetadata(patch);
      } };
    })(host.api.agents.ref.bind(host.api.agents));
    // Start a real delivery decision first, then launch pause while its async reads are outstanding.
    const completing = engine.onTurnAfter({ agent: { id: "p", provider: "claude" }, turnId: "t1", outcome: { kind: "completed" } });
    // Yielding once lets onTurnAfter enter its own first host RPC; pause's synchronous
    // prefix runs before its disk write reaches the held setMetadata boundary.
    await Promise.resolve();
    pausePromise = engine.control({ agentId: "p", action: "pause" }).catch(error => error);
    await settle(40);
    // Allow the held pause write to finish after the delivery decision has had every
    // chance to observe the already-started operation.
    releaseWrite();
    await pausePromise;
    await completing;
    await settle(80);
    await host.clock.advance(500, 50);
    assert.equal(host.sendCalls.filter(call => call.text.includes("【目标模式续跑")).length, 0, "暂停已开始即使尚未写盘，旧授权也不可送达");
    assert.equal(host.goal("p")?.paused, true);
    assert.equal(host.goal("p")?.continuationCount ?? 0, 0);
  } finally { await engine.dispose(); }
});

test("续派4/5: 排队后宿主跑起别的回合→撤回并回到未发；撤回查询异常→结果未知不计数不自动重发", async () => {
  for (const withdrawFailure of [false, true]) {
    const host = new R57FakeHost({ start: BASE });
    host.addAgent("p");
    const engine = createEngine(host);
    host.hookSink = null;
    try {
      await engine.control({ agentId: "p", action: "set", text: "排队后不可混入其他回合", notify: false });
      host.pushEntries("p", [{ turnId: "t-old", seqStart: 1, item: { type: "user_message", text: "旧请求", messageId: "u-old", clientMessageId: "u-old" } }]);
      let injected = false;
      const originalRef = host.api.agents.ref.bind(host.api.agents);
      host.api.agents.ref = (agentId: string) => {
        const handle = originalRef(agentId);
        return { ...handle, queue: {
          async list() {
            const items = host.pendingQueueFor(agentId);
            if (!injected && host.sendCalls.some(call => call.outcome === "queued")) {
              injected = true;
              // Generation unchanged: the host itself starts a different, human turn.
              const a = host.agents.get(agentId)!;
              a.status = "running";
              host.pushEntries(agentId, [{ turnId: "host-other-turn", seqStart: 2, item: { type: "user_message", text: "用户新的人类请求", messageId: "human-new", clientMessageId: "human-new" } }]);
            }
            return { items: items.map(item => ({ ...item })) };
          },
          async withdraw(messageId: string) { return handle.queue.withdraw(messageId); },
        } };
      };
      if (withdrawFailure) host.withdrawMode = "throw";
      await engine.onTurnAfter({ agent: { id: "p", provider: "claude" }, turnId: "t-old", outcome: { kind: "completed" } });
      await settle(100);
      assert.equal(injected, true, "发送后必须查询排队身份以决定是否撤回");
      assert.equal(host.sendCalls.filter(call => call.outcome === "queued").length, 1);
      const goal = host.goal("p");
      if (!withdrawFailure) {
        assert.equal(host.pendingQueueFor("p").length, 0, "宿主运行别的回合时本引擎排队消息必须被移除");
        assert.equal(goal?.continuationCount ?? 0, 0, "成功撤回按未发处理，不虚增计数");
        assert.equal(goal?.continuationIntent?.sentAt, undefined, "撤回后不得标为已受理");
      } else {
        assert.ok(host.calls.some(call => call.method === "queue.withdraw"), "即使撤回查询抛错也必须尝试撤回并留下结果未知路径");
        assert.equal(goal?.continuationCount ?? 0, 0, "撤回异常不能静默当已受理计数");
        assert.equal(goal?.continuationIntent?.sentAt, undefined, "结果未知不得写受理 sentAt");
        // Unknown delivery may only confirm from timeline; it must not blindly resend a new body/id.
        const before = host.sendCalls.length;
        await host.clock.advance(31_000, 1000); await settle();
        assert.ok(host.sendCalls.slice(before).every(call => call.text.includes("【目标模式续跑") === false || call.messageId === host.sendCalls[0]?.messageId), "异常后只能核对原编号，不得换号重发");
      }
    } finally { await engine.dispose(); }
  }
});

test("T3: 远端探测按 parent 标签完整翻页；目标子在第2页仍等待，全部结束后解除并只续跑一次", async () => {
  const host = new R57FakeHost({ start: BASE });
  const remoteWait = { hosts: [{ serverId: "srv-remote", label: "remote", connectedAt: new Date(BASE - 60_000).toISOString() }] };
  const doc = { ...newGoalDoc("p", "等待远端分页子会话", BASE - 60_000), remoteWait, lastTurn: { turnId: "t-old", outcome: "completed", at: BASE - 2000 }, continuedTurnIds: [] as string[] };
  host.addAgent("p", { metadata: { [GOAL_METADATA_KEY]: doc } });
  const children: Array<{ id: string; status: string; labels: Record<string, string> }> = Array.from({ length: 205 }, (_, index) => ({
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
