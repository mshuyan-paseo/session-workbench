import { test } from "node:test";
import assert from "node:assert/strict";
import contribute from "../../index.server.ts";
import { CHOICES_METADATA_KEY } from "../../shared/choices.ts";
import { GOAL_METADATA_KEY, newGoalDoc, type GoalDoc } from "../../shared/goal/contracts.ts";
import { METADATA_KEY as REQUIREMENTS_METADATA_KEY, type RequirementItem } from "../../shared/contracts.ts";
import {
  ASK_WITHOUT_CARD_GUARD_STATE_KEY,
  ASK_WITHOUT_CARD_WAKE_MESSAGE_PREFIX,
  readAskGuardState,
  type AskGuardState,
} from "../../shared/ask-without-card.ts";
import { R57FakeHost, settle } from "./helpers/r57-round4-fake-host.ts";

/**
 * R125 r2 协调与恢复回归（在 8101ee9 旧实现上先红）：
 * - M-4 活跃目标 autoDispatchQueue=true 时，自检段合并进目标续跑正文且不另发；
 * - 修复引入-1 waiting_without_card + ask 只发一条合并正文（普通续跑与 R112 专用提醒两条路径）；
 * - 合并正文身份也纳入自触发识别，自动续跑下一回合不再次带自检段；
 * - M-5 独立 ask 发送抛错/false 后保留 pending，退避用同一幂等 messageId 重试或经时间线核对转已送达；
 * - 修复引入-2 独立 ask 提醒作为入站消息的回合不清 waitingLocal。
 */

const MAIN = "main-root";
const WAKE_PREFIX = "session-workbench:ask-without-card-wake:";
const R112_PREFIX = "session-workbench:goal-requirement-wake:";
const GUIDANCE = "如果你刚才向用户提出了需要其处理、确认或线下配合的事项，请改用问答卡发出；若没有，忽略本提醒即可。";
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
  settings?: Record<string, unknown>;
  mutate?: (host: R57FakeHost) => void;
}

interface Harness {
  host: R57FakeHost;
  hooks: Map<string, (...args: any[]) => any>;
  logs: string[];
  guardState: () => AskGuardState;
  cleanup: () => Promise<void>;
}

async function setup(options: HarnessOptions = {}): Promise<Harness> {
  const host = new R57FakeHost({ start: Date.now(), autoDispatchQueue: options.autoDispatchQueue ?? false });
  const logs: string[] = [];
  const state = { settings: { ...(options.settings ?? {}) } as Record<string, unknown> };
  const hooks = new Map<string, (...args: any[]) => any>();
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
  const cleanup = contribute(server as any, { autoWake: false, log: line => logs.push(line), clock: host.clock }) as () => Promise<void>;
  host.hookSink = async event => {
    const agent = describe(event.agentId);
    if (event.kind === "turn.before") await hooks.get("agent.turn.before")!({ agent, turnId: event.turnId }, context);
    else if (event.kind === "turn.after") await hooks.get("agent.turn.after")!({ agent, turnId: event.turnId, outcome: event.outcome }, context);
  };
  options.mutate?.(host);
  return {
    host, hooks, logs,
    cleanup,
    guardState: () => readAskGuardState(host.metadata(MAIN)),
  };
}

function activeGoal(extra: Partial<GoalDoc> = {}): GoalDoc {
  const now = Date.now();
  return {
    ...newGoalDoc(MAIN, "持续完成 R125 目标并继续推进", now),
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

async function beginTurn(h: Harness, turnId: string, options: { agentId?: string; userText?: string; userMessageId?: string } = {}): Promise<void> {
  const agentId = options.agentId ?? MAIN;
  const agent = h.host.agents.get(agentId)!;
  agent.status = "running";
  agent.attentionReason = null;
  const userMessageId = options.userMessageId ?? `user-${turnId}`;
  h.host.pushEntries(agentId, [{
    turnId, seqStart: seqFor(h.host, agentId, turnId), timestamp: new Date().toISOString(),
    item: { type: "user_message", text: options.userText ?? "继续推进", messageId: userMessageId, clientMessageId: userMessageId, source: "user" },
  }]);
  await h.hooks.get("agent.turn.before")!({ agent: describeAgent(h.host, agentId), turnId }, { paseo: h.host.api });
}

function describeAgent(host: R57FakeHost, agentId: string) {
  const a = host.agents.get(agentId)! as any;
  return {
    id: agentId, workspaceId: null, parentAgentId: a.labels?.["paseo.parent-agent-id"] ?? null,
    provider: a.provider, cwd: "/w", title: null, background: a.background === true, metadata: structuredClone(a.metadata),
  };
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

function standaloneAskSends(h: Harness): any[] {
  return sendsFor(h).filter(call => String(call.messageId).startsWith(WAKE_PREFIX));
}

test("R125 r2 M-4 活跃目标 + autoDispatchQueue=true：自检段合并进目标续跑，只发一条且下一回合自动开始", async () => {
  const h = await setup({ autoDispatchQueue: true, goal: activeGoal() });
  try {
    await beginTurn(h, "t-goal-auto");
    await finishTurn(h, "t-goal-auto", ASK_TEXT);
    // autoDispatchQueue=true：宿主异步立即受理队列里的目标续跑并开始下一回合。
    for (let i = 0; i < 6 && h.host.actualDeliveriesFor(MAIN).length === 0; i += 1) await flush();
    const sends = sendsFor(h);
    assert.equal(sends.length, 1, "本回合只能产生一条续跑消息（自检段并入，不另发 ask）");
    assert.ok(String(sends[0]!.messageId).startsWith("session-workbench:goal-continue:"), "载体是普通目标续跑消息");
    assert.ok(sends[0]!.text.includes("【目标模式续跑"), "仍是目标续跑正文");
    assert.ok(sends[0]!.text.includes(GUIDANCE), "续跑正文中合并自检段");
    assert.equal(standaloneAskSends(h).length, 0, "不得另发独立 ask 提醒");
    assert.equal(h.host.actualDeliveriesFor(MAIN).length, 1, "目标续跑已自动投递进入下一回合");
    assert.equal(h.host.agents.get(MAIN)!.status, "running", "下一回合已自动开始（旧实现此窗口 refresh=running 会漏报）");
    const askState = h.guardState();
    assert.equal(askState.pending, undefined, "载体受理后 ask pending 清除");
    assert.deepEqual(askState.reminded.map(entry => entry.key), ["turn:t-goal-auto"], "随载体送达记为已送达");
  } finally {
    await h.cleanup();
  }
});

test("R125 r2 活跃目标 + autoDispatchQueue=false：同样合并为一条续跑消息，入队可观察", async () => {
  const h = await setup({ autoDispatchQueue: false, goal: activeGoal() });
  try {
    await beginTurn(h, "t-goal-queue");
    await finishTurn(h, "t-goal-queue", ASK_TEXT);
    const sends = sendsFor(h);
    assert.equal(sends.length, 1, "目标续跑与自检只占一条消息");
    assert.ok(String(sends[0]!.messageId).startsWith("session-workbench:goal-continue:"));
    assert.ok(sends[0]!.text.includes(GUIDANCE));
    assert.equal(sends[0]!.outcome, "queued");
    assert.equal(h.host.pendingQueueFor(MAIN).length, 1);
    assert.equal(standaloneAskSends(h).length, 0);
    assert.deepEqual(h.guardState().reminded.map(entry => entry.key), ["turn:t-goal-queue"]);
    assert.equal(h.guardState().pending, undefined);
  } finally {
    await h.cleanup();
  }
});

test("R125 r2 修复引入-1：waiting_without_card + 提问未发卡只入队一条合并正文（普通续跑携带 R112）", async () => {
  const h = await setup({ autoDispatchQueue: false, goal: activeGoal(), requirements: [requirement("R82")] });
  try {
    await beginTurn(h, "t-r112-merge");
    await finishTurn(h, "t-r112-merge", ASK_TEXT);
    const sends = sendsFor(h);
    assert.equal(sends.length, 1, "R112 提醒与 ask 自检必须合并，绝不能入队两条");
    assert.ok(sends[0]!.text.includes("waiting_without_card") || sends[0]!.text.includes("待确认失联"), "保留 R112 待确认失联正文");
    assert.ok(sends[0]!.text.includes(GUIDANCE), "同一正文包含 ask 自检段");
    assert.ok(sends[0]!.text.includes("R82"), "R112 仍点名需求编号");
    assert.equal(standaloneAskSends(h).length, 0);
    const goal = h.host.goal(MAIN);
    assert.ok(goal.requirementWake?.pending?.messageId || goal.requirementWake?.remindedFingerprint, "R112 守卫事实仍进入 requirementWake");
    assert.deepEqual(h.guardState().reminded.map(entry => entry.key), ["turn:t-r112-merge"]);
  } finally {
    await h.cleanup();
  }
});

test("R125 r2 修复引入-1：R112 专用提醒（等待子会话）也合并 ask 为同一条 requirement-wake 消息", async () => {
  const h = await setup({ autoDispatchQueue: false, goal: activeGoal({ waitingLocal: true } as Partial<GoalDoc>), requirements: [requirement("R82")] });
  h.host.addAgent("child-running", { status: "running", provider: "claude", model: "m1", labels: { "paseo.parent-agent-id": MAIN }, metadata: {} as any });
  try {
    await beginTurn(h, "t-r112-dedicated");
    // 真实用户新消息的回合前清理由宿主回合产生；进入本回合后模拟目标引擎观察到本机等待事实 waitingLocal=true。
    h.host.goal(MAIN).waitingLocal = true;
    await finishTurn(h, "t-r112-dedicated", ASK_TEXT);
    const sends = sendsFor(h);
    assert.equal(sends.length, 1, "等待期 R112 专用提醒 + ask 自检只能一条消息");
    assert.ok(String(sends[0]!.messageId).startsWith(R112_PREFIX), "专用提醒身份仍是 R112 requirement-wake");
    assert.ok(sends[0]!.text.includes("waiting_without_card") || sends[0]!.text.includes("待确认失联"));
    assert.ok(sends[0]!.text.includes(GUIDANCE));
    assert.equal(standaloneAskSends(h).length, 0);
    assert.deepEqual(h.guardState().reminded.map(entry => entry.key), ["turn:t-r112-dedicated"]);
  } finally {
    await h.cleanup();
  }
});

test("R125 r2 自触发覆盖合并正文身份：目标续跑携带自检段触发的下一回合不再追加自检段", async () => {
  const h = await setup({ autoDispatchQueue: true, goal: activeGoal() });
  try {
    await beginTurn(h, "t-merged-first");
    await finishTurn(h, "t-merged-first", ASK_TEXT);
    for (let i = 0; i < 6 && h.host.actualDeliveriesFor(MAIN).length === 0; i += 1) await flush();
    assert.equal(h.host.actualDeliveriesFor(MAIN).length, 1);
    const first = sendsFor(h)[0]!;
    assert.ok(first.text.includes(GUIDANCE));
    assert.ok(first.messageId.startsWith("session-workbench:goal-continue:"));
    // 自动续跑产生的下一回合：入站是合并正文（载体 messageId 是 goal-continue，不是 ask 前缀）。
    const autoTurnId = h.host.timelines.get(MAIN)!.map((entry: any) => entry.turnId).filter((id: string) => id.startsWith("host-turn-")).pop()!;
    assert.ok(autoTurnId);
    const beforeCount = sendsFor(h).length;
    await finishTurn(h, autoTurnId, ASK_TEXT);
    const sends = sendsFor(h);
    assert.ok(sends.length >= beforeCount, "目标模式可继续产生普通续跑");
    const newSends = sends.slice(beforeCount);
    for (const call of newSends) {
      assert.ok(!call.text.includes(GUIDANCE), "由合并提醒自触发的回合不得再次追加自检段（防循环）");
      assert.ok(!String(call.messageId).startsWith(WAKE_PREFIX));
    }
    assert.deepEqual(h.guardState().reminded.map(entry => entry.key), ["turn:t-merged-first"], "只有首个回合记入 ask 已送达");
  } finally {
    await h.cleanup();
  }
});

test("R125 r2 M-5 独立 ask 发送抛错：保留 pending，退避后用同一幂等 messageId 重试并转已送达；错误日志脱敏", async () => {
  const h = await setup({
    mutate(host) {
      const originalRef = host.api.agents.ref.bind(host.api.agents);
      const attempts: Array<{ messageId: string; text: string }> = [];
      (host as any).__askAttempts = attempts;
      host.api.agents.ref = (agentId: string) => {
        const handle = originalRef(agentId);
        if (agentId === MAIN) {
          const originalSend = handle.send.bind(handle);
          handle.send = (text: string, options: any = {}) => {
            attempts.push({ messageId: options.messageId ?? "", text });
            if (attempts.length === 1) return Promise.reject(new Error("transport reset password=supersecret-token /home/alice/private/key.txt"));
            return originalSend(text, options);
          };
        }
        return handle;
      };
    },
  });
  try {
    await beginTurn(h, "t-retry");
    await finishTurn(h, "t-retry", ASK_TEXT);
    const attempts = (h as any).host.__askAttempts as Array<{ messageId: string; text: string }>;
    assert.equal(attempts.length, 1, "首次发送只尝试一次（不在同一轮同步轰炸）");
    const firstId = attempts[0]!.messageId;
    assert.ok(firstId.startsWith(WAKE_PREFIX));
    let askState = h.guardState();
    assert.equal(askState.reminded.length, 0, "抛错后绝不能标已送达");
    assert.ok(askState.pending, "必须保留 pending");
    assert.equal(askState.pending!.messageId, firstId);
    assert.equal(askState.pending!.dedupeKey, "turn:t-retry");
    assert.equal(askState.pending!.attempts, 1);
    assert.equal(askState.pending!.mode, "standalone");
    assert.ok(askState.pending!.deadline && askState.pending!.deadline > askState.pending!.at);
    assert.ok(h.logs.some(line => line.includes("失败") && line.includes("非致命")), "发送失败记非致命日志");
    assert.ok(!h.logs.join("\n").includes("supersecret-token") && !h.logs.join("\n").includes("/home/alice/private/key.txt"), "日志经共享脱敏");

    // 退避 2s（GOAL_REQUIREMENT_WAKE_BACKOFF_MS[0]）后用同一 messageId 重试，宿主幂等受理。
    await h.host.clock.advance(2_000, 250);
    await flush(2);
    assert.equal(attempts.length, 2, "到退避点应重试一次");
    assert.equal(attempts[1]!.messageId, firstId, "重试必须复用同一幂等 messageId");
    assert.equal(attempts[1]!.text, attempts[0]!.text, "重试正文不变");
    askState = h.guardState();
    assert.equal(askState.pending, undefined, "送达后清除 pending");
    assert.deepEqual(askState.reminded.map(entry => entry.key), ["turn:t-retry"]);
    assert.equal(standaloneAskSends(h).length, 1, "重试经宿主真实队列入队一次");
  } finally {
    await h.cleanup();
  }
});

test("R125 r2 M-5 sendGoal 返回 false（队列查询不确定）：保留 pending，宿主已送达时按同 messageId 时间线核对转已送达且不重发", async () => {
  const h = await setup();
  try {
    h.host.queueListError = new Error("queue.list temporarily unavailable");
    await beginTurn(h, "t-false");
    await finishTurn(h, "t-false", ASK_TEXT);
    const firstSends = standaloneAskSends(h);
    assert.equal(firstSends.length, 1, "首次已提交宿主队列但归属核对不确定");
    const firstId = firstSends[0]!.messageId;
    let askState = h.guardState();
    assert.equal(askState.reminded.length, 0, "false 返回不能冒充已送达");
    assert.ok(askState.pending, "false 返回必须保留 pending");
    assert.equal(askState.pending!.messageId, firstId);
    assert.ok((askState.pending!.attempts ?? 0) >= 1, "记录一次失败尝试");
    assert.equal(h.host.queueListError !== null, true);

    // 宿主实际已把队列消息送达并结束该轮；随后恢复队列查询能力。
    h.host.queueListError = null;
    assert.equal(await h.host.dispatchQueued(MAIN, firstId), true, "宿主确实送达了首次消息");
    await flush();
    await h.host.finishTurn(MAIN, { kind: "completed" }, { assistantText: "收到，这条不需要用户处理，已继续。" });
    await flush(2);
    assert.equal(standaloneAskSends(h).length, 1, "时间线核对已送达后绝不再重发");
    askState = h.guardState();
    assert.equal(askState.pending, undefined, "核对已送达后清 pending");
    assert.deepEqual(askState.reminded.map(entry => entry.key), ["turn:t-false"]);
  } finally {
    await h.cleanup();
  }
});

test("R125 r2 修复引入-2：独立 ask 提醒作为入站消息触发的回合不清 R112 保留的 waitingLocal", async () => {
  const h = await setup({ autoDispatchQueue: false, goal: activeGoal({ waitingLocal: true } as Partial<GoalDoc>) });
  try {
    await beginTurn(h, "t-waiting-local");
    // waitingLocal 是回合进行中由目标引擎观察到的等待事实；避免被真实用户回合开始的常规清理干扰。
    h.host.goal(MAIN).waitingLocal = true;
    await finishTurn(h, "t-waiting-local", ASK_TEXT);
    const sends = standaloneAskSends(h);
    assert.equal(sends.length, 1, "无其他续跑消息时发送独立 ask 自检");
    assert.equal(h.host.goal(MAIN).waitingLocal, true, "发送后目标文档仍保持 waitingLocal");
    const id = sends[0]!.messageId;
    assert.equal(await h.host.dispatchQueued(MAIN, id), true, "宿主投递独立 ask 提醒进入下一回合");
    await flush(3);
    assert.equal(h.host.goal(MAIN).waitingLocal, true, "一次性守卫事实通知入站回合必须保留 waitingLocal（旧实现仅认 R112 前缀会清掉）");
    assert.equal(h.host.actualDeliveriesFor(MAIN).length, 1);
  } finally {
    await h.cleanup();
  }
});
