import { test } from "node:test";
import assert from "node:assert/strict";
import { GoalEngine, parseGoalDoc, type GoalPaseoApi } from "../../server/goal/engine.ts";
import { MetadataTransactionManager } from "../../server/metadata-tx.ts";
import { GOAL_METADATA_KEY, type GoalDoc } from "../../shared/goal/contracts.ts";

/**
 * 派单 63 REQ-19：插件离线期间输入的 /goal 不丢失。
 * 没有目标文档的交互式根会话，在插件启动扫描或 open.before（resume/create）时
 * 回查时间线最后 N 条 user_message（默认 50 可配置）：最后一条 /goal <文本> 且
 * 其后 assistant 消息无完成/取消标记（沿用 detectGoalMarker 代码块剥离规则）→
 * 补建 origin user 目标并按 reconcile 恢复；clear/cancel 或已有任何目标文档
 * （含 completed/cancelled/deleted/损坏）一律不回查，绝不复活删掉的目标。
 * 假宿主还原 0.22.0 时间线分页契约：tail/before + limit + wholeTurns +
 * startCursor/hasOlder；列表默认排除后台会话（includeBackground 显式才含）。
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
  id: string;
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

type FakeEntry = { turnId: string | null; seqStart: number; item: { type: string; text?: string } };

function createFakePaseo() {
  const agents = new Map<string, FakeAgent>();
  const timelines = new Map<string, FakeEntry[]>();
  const children: Array<{ agent: { status: string } }> = [];
  const sends: Array<{ agentId: string; text: string; messageId: string; activeTurnBehavior: string }> = [];
  const receipts = new Map<string, string>();
  const refreshFailures = new Map<string, Error>();
  const timelineFailures = new Map<string, Error>();
  const refetchCalls: Array<{ agentId: string; options: any }> = [];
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
            async refetch(options: any) {
              refetchCalls.push({ agentId, options });
              const failure = timelineFailures.get(agentId);
              if (failure) throw failure;
              const all = timelines.get(agentId) ?? [];
              const limit = options?.limit ?? 50;
              let slice: FakeEntry[];
              if (options?.direction === "before" && options.cursor) {
                slice = all.filter(entry => entry.seqStart < options.cursor.seq).slice(-limit);
              } else {
                slice = all.slice(-limit);
              }
              // wholeTurns：把页内最旧回合补全到回合起点。
              if (options?.wholeTurns && slice.length > 0) {
                const oldestTurn = slice[0]!.turnId;
                const firstSeq = slice[0]!.seqStart;
                const prefix = all.filter(entry => entry.turnId === oldestTurn && entry.seqStart < firstSeq);
                slice = [...prefix, ...slice];
              }
              const first = slice[0];
              const hasOlder = first ? all.some(entry => entry.seqStart < first.seqStart) : false;
              return { entries: slice, hasOlder, startCursor: first ? { epoch: "e", seq: first.seqStart } : null };
            },
          },
        };
      },
      async list(options: any) {
        if (options?.filter?.labels) return { entries: children, pageInfo: { hasMore: false } };
        // 宿主默认列表排除后台会话；includeBackground 显式才包含。
        const entries = [...agents.values()]
          .filter(agent => options?.filter?.includeBackground === true || agent.background !== true)
          .map(agent => ({ agent: { ...agent, metadata: { ...agent.metadata } } }));
        return { entries, pageInfo: { hasMore: false } };
      },
    },
  };
  return {
    api, agents, timelines, children, sends, receipts, refreshFailures, timelineFailures, refetchCalls,
    seed(agentId: string, patch: Partial<FakeAgent> = {}) {
      agents.set(agentId, { id: agentId, provider: "claude", model: "m1", status: "idle", metadata: {}, ...patch });
    },
    goal(agentId: string): GoalDoc | null { return parseGoalDoc(agents.get(agentId)?.metadata, agentId); },
    setTimeline(agentId: string, entries: FakeEntry[]) { timelines.set(agentId, entries); },
  };
}

function setup(enginePatch: Record<string, unknown> = {}) {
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
    ...enginePatch,
  });
  const openRequest = (agentId: string, provider: string, overrides: Record<string, unknown> = {}) => ({
    agentId, provider, cwd: "/w", workspaceId: "ws", reason: "resume", purpose: "interactive", title: null,
    background: false, labels: {}, metadata: { ...(fake.agents.get(agentId)?.metadata ?? {}) },
    capabilities: { tools: true, disabledTools: [], appendSystemPrompt: true, mcpServers: false },
    appendSystemPrompt: [] as string[], tools: [] as any[], env: {}, mcpServers: {},
    ...overrides,
  }) as any;
  return { ...fake, engine, clock, logs, tx, openRequest };
}

const flush = async (rounds = 16) => {
  for (let i = 0; i < rounds; i++) await new Promise(resolve => setImmediate(resolve));
};

/** 构造连续回合时间线：每回合一条 user_message + 一条 assistant_message。 */
function turns(spec: Array<{ user: string; assistant?: string }>): FakeEntry[] {
  const entries: FakeEntry[] = [];
  let seq = 1;
  spec.forEach((turn, index) => {
    const turnId = `t${index + 1}`;
    entries.push({ turnId, seqStart: seq++, item: { type: "user_message", text: turn.user } });
    entries.push({ turnId, seqStart: seq++, item: { type: "assistant_message", text: turn.assistant ?? "收到" } });
  });
  return entries;
}

// ---- 补建与恢复 ----

test("离线回查：无目标文档且最后 /goal X 无完成标记 → 启动扫描补建 origin user 并续跑", async () => {
  const f = setup();
  f.seed("a");
  f.setTimeline("a", turns([{ user: "/goal 离线期间设置的目标", assistant: "好的，开始执行" }]));
  await f.engine.startupScan();
  await flush();
  const goal = f.goal("a")!;
  assert.ok(goal, "必须补建目标");
  assert.equal(goal.text, "离线期间设置的目标");
  assert.equal(goal.origin, "user");
  assert.equal(goal.rationale, undefined);
  assert.equal(goal.triggerMessageId, undefined);
  assert.equal(goal.active, true);
  assert.equal(goal.revision, 1);
// R57 第三轮 B：插件不在场时结束的回合由公开时间线末尾回合补判（t1 有正常 assistant 终态）→ 走同一处理并续跑一次。
assert.equal(f.sends.length, 1, "启动补建后从官方时间线权威完成事实恢复并续跑一次");
assert.equal(goal.lastTurn?.turnId, "t1");
assert.equal(goal.lastTurn?.recovered, true);
// 迟到的真实 turn.after 同 turnId 幂等，不再多续跑。
await f.engine.onTurnAfter({ agent: { id: "a", provider: "claude" }, turnId: "t1", outcome: { kind: "completed" } });
await flush();
assert.equal(f.sends.length, 1, "迟到的 turn.after 同 turnId 不重复推进");
assert.ok(f.sends[0]!.text.includes("离线期间设置的目标"));
});

test("离线回查：open.before resume 异步补建不 await 写入，补建本身不自动接力（无 completed 事实）；宿主补报正常结束后续跑；refresh 不回查", async () => {
  const f = setup();
  f.seed("a");
  f.setTimeline("a", turns([{ user: "/goal 重开时要找回的目标" }]));
  const result = f.engine.onOpenBefore(f.openRequest("a", "claude", { reason: "resume" }));
  assert.ok(result, "钩子同步返回注入结果，绝不 await 对正在打开会话的写入");
  assert.equal(f.goal("a"), null, "钩子返回时补建尚未落盘（异步）");
  await flush();
  assert.ok(f.goal("a"), "异步回查补建目标");
  assert.equal(f.goal("a")!.text, "重开时要找回的目标");
assert.equal(f.sends.length, 0, "刚补建短延迟未到不发送");
f.clock.advance(1500);
await flush();
assert.equal(f.sends.length, 1, "R57 第三轮 B：已补建的目标从时间线末尾正常完成恢复，自动续跑一次");
assert.equal(f.goal("a")!.lastTurn?.recovered, true);
await f.engine.onTurnAfter({ agent: { id: "a", provider: "claude" }, turnId: "t1", outcome: { kind: "completed" } });
await flush();
assert.equal(f.sends.length, 1, "迟到的同 turnId turn.after 幂等，不重复续跑");
  assert.ok(f.sends[0]!.text.includes("重开时要找回的目标"));

  // reason refresh 不属于设计指定的 resume/create 触发源。
  const f2 = setup();
  f2.seed("a");
  f2.setTimeline("a", turns([{ user: "/goal 不该被 refresh 找回的目标" }]));
  f2.engine.onOpenBefore(f2.openRequest("a", "claude", { reason: "refresh" }));
  await flush();
  f2.clock.advance(3000);
  await flush();
  assert.equal(f2.goal("a"), null, "refresh 不触发离线回查");
});

test("离线回查：补建后会话运行中不催促", async () => {
  const f = setup();
  f.seed("a", { status: "running" });
  f.setTimeline("a", turns([{ user: "/goal 运行中的目标" }]));
  await f.engine.startupScan();
  await flush();
  assert.ok(f.goal("a"), "目标仍补建");
  assert.equal(f.sends.length, 0, "运行中绝不催促");
});

// ---- 完成/取消标记与 clear ----

test("离线回查：/goal 之后出现 GOAL_COMPLETE → 不补建", async () => {
  const f = setup();
  f.seed("a");
  f.setTimeline("a", turns([{ user: "/goal 已经完成的目标", assistant: "全部完成 <!-- GOAL_COMPLETE -->" }]));
  await f.engine.startupScan();
  await flush();
  assert.equal(f.goal("a"), null);
  assert.equal(f.sends.length, 0);
});

test("离线回查：代码块包裹的 GOAL_COMPLETE 不算 → 仍补建", async () => {
  const f = setup();
  f.seed("a");
  f.setTimeline("a", turns([{
    user: "/goal 未完成的目标",
    assistant: "规则示例：\n```\n<!-- GOAL_COMPLETE -->\n```\n这只是解释，目标还在继续",
  }]));
  await f.engine.startupScan();
  await flush();
  assert.ok(f.goal("a"), "代码块里的标记不算完成");
  assert.equal(f.goal("a")!.text, "未完成的目标");
});

test("离线回查：/goal 之后出现 GOAL_CANCELLED → 不补建", async () => {
  const f = setup();
  f.seed("a");
  f.setTimeline("a", turns([{ user: "/goal 被取消的目标", assistant: "用户已取消 <!-- GOAL_CANCELLED -->" }]));
  await f.engine.startupScan();
  await flush();
  assert.equal(f.goal("a"), null);
});

test("离线回查：最后一条命令是 /goal clear 或 cancel → 不补建", async () => {
  for (const command of ["/goal clear", "/goal cancel"]) {
    const f = setup();
    f.seed("a");
    f.setTimeline("a", turns([
      { user: "/goal 先设置的目标" },
      { user: command },
    ]));
    await f.engine.startupScan();
    await flush();
    assert.equal(f.goal("a"), null, `${command} 之后绝不补建`);
    assert.equal(f.sends.length, 0);
  }
});

// ---- 已有文档一律不复活 ----

test("离线回查：已有 deleted 文档绝不复活（completed/cancelled/损坏同样）", async () => {
  for (const status of ["deleted", "completed", "cancelled"] as const) {
    const f = setup();
    f.seed("a");
    await f.engine.control({ agentId: "a", action: "set", text: "用户处置过的目标" });
    await f.engine.control({ agentId: "a", action: status === "deleted" ? "delete" : status === "completed" ? "complete" : "cancel" });
    const before = f.goal("a")!;
    f.setTimeline("a", turns([{ user: "/goal 离线期间又输入的目标" }]));
    await f.engine.startupScan();
    await flush();
    const after = f.goal("a")!;
    assert.equal(after.status, status, `${status} 文档状态不变`);
    assert.equal(after.active, false);
    assert.equal(after.revision, before.revision, "revision 不变，绝不覆盖");
    assert.equal(after.text, "用户处置过的目标");
    assert.equal(f.sends.length, 0);
  }
  // 损坏文档同样视为已有文档：保守不覆盖、不复活。
  const f = setup();
  f.seed("a", { metadata: { [GOAL_METADATA_KEY]: { broken: true } } });
  f.setTimeline("a", turns([{ user: "/goal 损坏文档旁的目标" }]));
  await f.engine.startupScan();
  await flush();
  assert.deepEqual(f.agents.get("a")!.metadata[GOAL_METADATA_KEY], { broken: true }, "损坏文档原样保留");
});

// ---- 窗口与失败 ----

test("离线回查：窗口内无 /goal 命令 → 不补建", async () => {
  const f = setup();
  f.seed("a");
  f.setTimeline("a", turns([{ user: "普通消息一" }, { user: "普通消息二" }]));
  await f.engine.startupScan();
  await flush();
  assert.equal(f.goal("a"), null);
});

test("离线回查：/goal 超出最后 N 条 user_message 窗口 → 不补建（有界回查）", async () => {
  const spec = [
    { user: "/goal 很久以前的目标" },
    { user: "消息二" }, { user: "消息三" }, { user: "消息四" }, { user: "消息五" },
  ];
  const out = setup({ offlineLookbackUsers: 3 });
  out.seed("a");
  out.setTimeline("a", turns(spec));
  await out.engine.startupScan();
  await flush();
  assert.equal(out.goal("a"), null, "/goal 在第 1 条，窗口只覆盖最后 3 条 user_message");

  const within = setup({ offlineLookbackUsers: 3 });
  within.seed("a");
  within.setTimeline("a", turns([
    { user: "消息一" }, { user: "消息二" },
    { user: "/goal 窗口内的目标" },
    { user: "消息四" }, { user: "消息五" },
  ]));
  await within.engine.startupScan();
  await flush();
  assert.ok(within.goal("a"), "窗口内的 /goal 必须补建");
  assert.equal(within.goal("a")!.text, "窗口内的目标");
});

test("离线回查：读取失败只记脱敏日志，不阻塞启动扫描与会话打开", async () => {
  const unhandled: unknown[] = [];
  const listener = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", listener);
  try {
    const f = setup();
    f.seed("a");
    f.seed("b");
    f.setTimeline("b", turns([{ user: "/goal 正常会话的目标" }]));
    f.timelineFailures.set("a", new Error("时间线读取超时 token=abcdefghijklmnop"));
    await f.engine.startupScan();
    await flush();
    assert.equal(f.goal("a"), null);
    assert.ok(f.goal("b"), "单个会话回查失败不影响其他会话");
    assert.ok(f.logs.some(line => line.includes("[REDACTED]")), "失败日志脱敏");
    assert.ok(f.logs.every(line => !line.includes("abcdefghijklmnop")));
    // open.before 同样不被阻塞：钩子同步返回，失败只记日志。
    const result = f.engine.onOpenBefore(f.openRequest("a", "claude", { reason: "resume" }));
    assert.ok(result, "回查失败不阻塞会话打开");
    await flush();
    assert.equal(unhandled.length, 0, "零 unhandledRejection");
  } finally {
    process.off("unhandledRejection", listener);
  }
});

test("离线回查：子会话与后台会话不参与回查", async () => {
  const f = setup();
  f.seed("root");
  f.seed("child", { labels: { "paseo.parent-agent-id": "root" } });
  f.seed("bg", { background: true });
  f.setTimeline("child", turns([{ user: "/goal 子会话的目标" }]));
  f.setTimeline("bg", turns([{ user: "/goal 后台会话的目标" }]));
  await f.engine.startupScan();
  await flush();
  assert.equal(f.goal("child"), null, "子会话不回查");
  assert.equal(f.goal("bg"), null, "后台会话不回查（宿主默认列表排除）");
  assert.equal(f.refetchCalls.some(call => call.agentId === "child" || call.agentId === "bg"), false, "绝不读取其时间线");
});
