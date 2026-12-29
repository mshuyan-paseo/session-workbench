import { test } from "node:test";
import assert from "node:assert/strict";
import contribute from "../../index.server.ts";
import { GOAL_METADATA_KEY, newGoalDoc, type GoalDoc } from "../../shared/goal/contracts.ts";
import { METADATA_KEY as REQUIREMENTS_METADATA_KEY, type RequirementItem } from "../../shared/contracts.ts";
import { R57FakeHost, settle } from "./helpers/r57-round4-fake-host.ts";

/**
 * R186：原 R125 r2 协调回归中与目标续跑 / R112 共存的部分保留并迁移到退役契约：
 * - 活跃目标 autoDispatchQueue=true/false 时只发一条纯目标续跑，自动/手动入队行为不变；
 * - waiting_without_card 普通续跑与等待子会话专用 R112 提醒各只发一条纯 R112 正文；
 * - 自动续跑下一回合不再追加任何自检段，后续正文命中旧规则也零自检。
 *
 * 仅删除纯自检投递/重试/独立 outbox 用例（M-5 抛错重试、sendGoal false 核对、
 * 修复引入-2 独立 ask 入站保留 waitingLocal）；目标续跑、R112 绑卡失联提醒与等待子会话断言零削弱。
 */

const MAIN = "main-root";
const LEGACY_WAKE_PREFIX = "session-workbench:ask-without-card-wake:";
const LEGACY_STATE_KEY = "session-workbench-ask-guard";
const LEGACY_TITLE = "【提问未发卡 · 自检】";
const LEGACY_GUIDANCE = "如果你刚才向用户提出了需要其处理、确认或线下配合的事项，请改用问答卡发出；若没有，忽略本提醒即可。";
const R112_PREFIX = "session-workbench:goal-requirement-wake:";
const ASK_TEXT = "需要你帮忙确认的两件事：设备管理的显示名称和默认视图。方便时请找蒋澈问一下，其余我继续处理。";

async function flush(rounds = 1): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await settle(160);
    await new Promise<void>(resolve => setTimeout(resolve, 0));
  }
  await settle(160);
}

interface HarnessOptions {
  autoDispatchQueue?: boolean;
  goal?: GoalDoc;
  requirements?: RequirementItem[];
  mutate?: (host: R57FakeHost) => void;
}

interface Harness {
  host: R57FakeHost;
  hooks: Map<string, (...args: any[]) => any>;
  logs: string[];
  cleanup: () => Promise<void>;
}

async function setup(options: HarnessOptions = {}): Promise<Harness> {
  const host = new R57FakeHost({ start: Date.now(), autoDispatchQueue: options.autoDispatchQueue ?? false });
  const logs: string[] = [];
  const hooks = new Map<string, (...args: any[]) => any>();
  const server = {
    paseo: host.api,
    addHook(name: string, fn: (...args: any[]) => any) { hooks.set(name, fn); return () => { hooks.delete(name); }; },
    handle(_contract: { name: string }, _fn: (...args: any[]) => any) {},
    registerSettings(definition: any) {
      return {
        async read() { const values = definition.schema.parse({}); return { status: "ready", revision: JSON.stringify(values), values }; },
        subscribe() { return () => {}; },
      };
    },
  };
  const metadata: Record<string, any> = {};
  if (options.goal) metadata[GOAL_METADATA_KEY] = options.goal;
  if (options.requirements) {
    metadata[REQUIREMENTS_METADATA_KEY] = {
      version: 1, agentId: MAIN, nextSeq: options.requirements.length + 1, archivedAt: null, updatedAt: Date.now(), items: options.requirements,
    };
  }
  host.addAgent(MAIN, { status: "idle", provider: "claude", model: "m1", labels: {}, metadata });
  const context = { paseo: host.api };
  const describe = (agentId: string) => {
    const a = host.agents.get(agentId)! as any;
    return {
      id: agentId, workspaceId: null, parentAgentId: a.labels?.["paseo.parent-agent-id"] ?? null,
      provider: a.provider, cwd: "/w", title: null, background: a.background === true, metadata: structuredClone(a.metadata),
    };
  };
  const cleanup = contribute(server as any, { log: line => logs.push(line), clock: host.clock }) as () => Promise<void>;
  host.hookSink = async event => {
    const agent = describe(event.agentId);
    if (event.kind === "turn.before") await hooks.get("agent.turn.before")!({ agent, turnId: event.turnId }, context);
    else if (event.kind === "turn.after") await hooks.get("agent.turn.after")!({ agent, turnId: event.turnId, outcome: event.outcome }, context);
  };
  options.mutate?.(host);
  return { host, hooks, logs, cleanup };
}

function activeGoal(extra: Partial<GoalDoc> = {}): GoalDoc {
  const now = Date.now();
  return {
    ...newGoalDoc(MAIN, "持续完成 R186 目标并继续推进", now),
    lastActiveProvider: "claude",
    lastActiveModel: "m1",
    baselineTurnId: "seed-turn",
    baselineAt: now - 1_000,
    ...extra,
  };
}

function requirement(id: string, overrides: Partial<RequirementItem> = {}): RequirementItem {
  const now = Date.now();
  return {
    id, title: `需求 ${id}`, detail: `需求 ${id} 完整说明`, status: "waiting", revision: 2, createdAt: now - 1_000, updatedAt: now - 1_000,
    latestNote: "已请用户确认", ...overrides,
  } as RequirementItem;
}

function seqFor(host: R57FakeHost, agentId: string, turnId: string): number {
  const entries = host.timelines.get(agentId) ?? [];
  return entries.filter((entry: any) => entry.turnId === turnId).reduce((max: number, entry: any) => Math.max(max, Number(entry.seqStart ?? 0)), 0) + 1;
}

function describeAgent(host: R57FakeHost, agentId: string) {
  const a = host.agents.get(agentId)! as any;
  return {
    id: agentId, workspaceId: null, parentAgentId: a.labels?.["paseo.parent-agent-id"] ?? null,
    provider: a.provider, cwd: "/w", title: null, background: a.background === true, metadata: structuredClone(a.metadata),
  };
}

async function beginTurn(h: Harness, turnId: string, options: { userText?: string; userMessageId?: string } = {}): Promise<void> {
  const agent = h.host.agents.get(MAIN)!;
  agent.status = "running";
  agent.attentionReason = null;
  const userMessageId = options.userMessageId ?? `user-${turnId}`;
  h.host.pushEntries(MAIN, [{
    turnId, seqStart: seqFor(h.host, MAIN, turnId), timestamp: new Date().toISOString(),
    item: { type: "user_message", text: options.userText ?? "继续推进", messageId: userMessageId, clientMessageId: userMessageId, source: "user" },
  }]);
  await h.hooks.get("agent.turn.before")!({ agent: describeAgent(h.host, MAIN), turnId }, { paseo: h.host.api });
}

async function finishTurn(h: Harness, turnId: string, assistantText: string, options: { outcome?: any; assistantMessageId?: string } = {}): Promise<void> {
  const agent = h.host.agents.get(MAIN)!;
  const outcome = options.outcome ?? { kind: "completed" };
  h.host.pushEntries(MAIN, [{
    turnId, seqStart: seqFor(h.host, MAIN, turnId), timestamp: new Date().toISOString(),
    item: { type: "assistant_message", text: assistantText, messageId: options.assistantMessageId ?? `assistant-${turnId}` },
  }]);
  agent.status = outcome.kind === "failed" ? "error" : "idle";
  agent.attentionReason = outcome.kind === "completed" ? "finished" : outcome.kind === "failed" ? "error" : null;
  await h.hooks.get("agent.turn.after")!({ agent: describeAgent(h.host, MAIN), turnId, outcome }, { paseo: h.host.api });
  await flush();
}

function sendsFor(h: Harness, agentId = MAIN): any[] {
  return h.host.sendCalls.filter(call => call.agentId === agentId);
}

function legacyAskSends(h: Harness): any[] {
  return sendsFor(h).filter(call => String(call.messageId).startsWith(LEGACY_WAKE_PREFIX) || String(call.text).includes(LEGACY_TITLE));
}

function assertNoLegacyAskSegment(h: Harness, text: string, label = "正文"): void {
  assert.equal(text.includes(LEGACY_TITLE) || text.includes(LEGACY_GUIDANCE), false, `${label}不得包含已退役自检段：${text}`);
  assert.equal(legacyAskSends(h).length, 0, "不得产生任何旧自检前缀提醒");
  assert.equal(h.host.metadata(MAIN)[LEGACY_STATE_KEY], undefined, "不得写入历史守卫元数据键");
}

test("R186 协调 M-4 活跃目标 + autoDispatchQueue=true：只发一条纯目标续跑且下一回合自动开始，不附加自检段", async () => {
  const h = await setup({ autoDispatchQueue: true, goal: activeGoal() });
  try {
    await beginTurn(h, "t-goal-auto");
    await finishTurn(h, "t-goal-auto", ASK_TEXT);
    for (let i = 0; i < 6 && h.host.actualDeliveriesFor(MAIN).length === 0; i += 1) await flush();
    const sends = sendsFor(h);
    assert.equal(sends.length, 1, "本回合只能产生一条续跑消息");
    assert.ok(String(sends[0]!.messageId).startsWith("session-workbench:goal-continue:"), "载体是普通目标续跑消息");
    assert.ok(sends[0]!.text.includes("【目标模式续跑"), "仍是目标续跑正文");
    assertNoLegacyAskSegment(h, sends[0]!.text, "目标续跑");
    assert.equal(h.host.actualDeliveriesFor(MAIN).length, 1, "目标续跑已自动投递进入下一回合");
    assert.equal(h.host.agents.get(MAIN)!.status, "running", "下一回合已自动开始");
  } finally {
    await h.cleanup();
  }
});

test("R186 协调 活跃目标 + autoDispatchQueue=false：同样只发一条纯目标续跑，入队可观察", async () => {
  const h = await setup({ autoDispatchQueue: false, goal: activeGoal() });
  try {
    await beginTurn(h, "t-goal-queue");
    await finishTurn(h, "t-goal-queue", ASK_TEXT);
    const sends = sendsFor(h);
    assert.equal(sends.length, 1, "目标续跑只占一条消息");
    assert.ok(String(sends[0]!.messageId).startsWith("session-workbench:goal-continue:"));
    assert.ok(sends[0]!.text.includes("【目标模式续跑"));
    assertNoLegacyAskSegment(h, sends[0]!.text, "目标续跑");
    assert.equal(sends[0]!.outcome, "queued");
    assert.equal(h.host.pendingQueueFor(MAIN).length, 1);
  } finally {
    await h.cleanup();
  }
});

test("R186 协调 waiting_without_card + 命中请求正文：只入队一条 R112 正文且绝不附加自检段", async () => {
  const h = await setup({ autoDispatchQueue: false, goal: activeGoal(), requirements: [requirement("R82")] });
  try {
    await beginTurn(h, "t-r112-merge");
    await finishTurn(h, "t-r112-merge", ASK_TEXT);
    const sends = sendsFor(h);
    assert.equal(sends.length, 1, "R112 提醒只入队一条，绝不双发");
    assert.ok(sends[0]!.text.includes("waiting_without_card") || sends[0]!.text.includes("待确认失联"), "保留 R112 待确认失联正文");
    assert.ok(sends[0]!.text.includes("R82"), "R112 仍点名需求编号");
    assertNoLegacyAskSegment(h, sends[0]!.text, "R112 正文");
    const goal = h.host.goal(MAIN);
    assert.ok(goal.requirementWake?.pending?.messageId || goal.requirementWake?.remindedFingerprint, "R112 守卫事实仍进入 requirementWake");
  } finally {
    await h.cleanup();
  }
});

test("R186 协调 R112 专用提醒（等待子会话）：等待期只发一条 requirement-wake 正文，不附加自检段", async () => {
  const h = await setup({ autoDispatchQueue: false, goal: activeGoal({ waitingLocal: true } as Partial<GoalDoc>), requirements: [requirement("R82")] });
  h.host.addAgent("child-running", { status: "running", provider: "claude", model: "m1", labels: { "paseo.parent-agent-id": MAIN }, metadata: {} as any });
  try {
    await beginTurn(h, "t-r112-dedicated");
    // 真实用户新消息的回合前清理由宿主回合产生；进入本回合后模拟目标引擎观察到本机等待事实 waitingLocal=true。
    h.host.goal(MAIN).waitingLocal = true;
    await finishTurn(h, "t-r112-dedicated", ASK_TEXT);
    const sends = sendsFor(h);
    assert.equal(sends.length, 1, "等待期 R112 专用提醒只能一条消息");
    assert.ok(String(sends[0]!.messageId).startsWith(R112_PREFIX), "专用提醒身份仍是 R112 requirement-wake");
    assert.ok(sends[0]!.text.includes("waiting_without_card") || sends[0]!.text.includes("待确认失联"));
    assertNoLegacyAskSegment(h, sends[0]!.text, "R112 专用提醒正文");
  } finally {
    await h.cleanup();
  }
});

test("R186 协调 自动续跑下一回合不再追加自检段：后续助手正文再次命中旧规则仍零自检", async () => {
  const h = await setup({ autoDispatchQueue: true, goal: activeGoal() });
  try {
    await beginTurn(h, "t-merged-first");
    await finishTurn(h, "t-merged-first", ASK_TEXT);
    for (let i = 0; i < 6 && h.host.actualDeliveriesFor(MAIN).length === 0; i += 1) await flush();
    assert.equal(h.host.actualDeliveriesFor(MAIN).length, 1);
    const first = sendsFor(h)[0]!;
    assertNoLegacyAskSegment(h, first.text, "首个目标续跑");
    assert.ok(first.messageId.startsWith("session-workbench:goal-continue:"));
    const autoTurnId = h.host.timelines.get(MAIN)!.map((entry: any) => entry.turnId).filter((id: string) => id.startsWith("host-turn-")).pop()!;
    assert.ok(autoTurnId);
    const beforeCount = sendsFor(h).length;
    await finishTurn(h, autoTurnId, ASK_TEXT);
    const sends = sendsFor(h);
    assert.ok(sends.length >= beforeCount, "目标模式可继续产生普通续跑");
    const newSends = sends.slice(beforeCount);
    for (const call of newSends) {
      assert.ok(!String(call.messageId).startsWith(LEGACY_WAKE_PREFIX));
      assert.ok(!call.text.includes(LEGACY_TITLE) && !call.text.includes(LEGACY_GUIDANCE), "后续自动续跑/回复回合不得追加任何自检段");
    }
    assertNoLegacyAskSegment(h, newSends.map((call: any) => call.text).join("\n"), "后续续跑");
  } finally {
    await h.cleanup();
  }
});
