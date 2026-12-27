import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import contribute from "../../index.server.ts";
import { GoalEngine } from "../../server/goal/engine.ts";
import { MetadataTransactionManager } from "../../server/metadata-tx.ts";
import { sessionWorkbenchSettings } from "../../shared/settings.ts";
import { GOAL_METADATA_KEY, newGoalDoc, type GoalDoc } from "../../shared/goal/contracts.ts";
import { METADATA_KEY as REQUIREMENTS_METADATA_KEY, type RequirementItem } from "../../shared/contracts.ts";
import { R57FakeHost, settle } from "./helpers/r57-round4-fake-host.ts";

/**
 * R186：彻底下线 R125「【提问未发卡 · 自检】」提醒（正则猜文本唤醒）。
 *
 * 本文件是新契约的唯一回归入口：不 import 已删除的 shared/ask-without-card.ts /
 * server/ask-without-card-guard.ts，只通过真实统一入口 contribute、真实 GoalEngine、
 * 真实设置定义与旧版历史数据字面量验证退役行为。在 v0.8.6 旧代码上本文件先红，
 * 失败断言同时证明旧实现确实会判定并投递自检提醒；R186 实现后全绿。
 */

const BASE = Date.parse("2026-02-05T00:00:00.000Z");
const MAIN = "main-root";
const REPO_ROOT = `${resolve(dirname(fileURLToPath(import.meta.url)), "../..")}/`;

/** 旧版持久数据字面量（R186 后仅作为历史兼容夹具，不再有任何生产导出）。 */
const LEGACY_STATE_KEY = "session-workbench-ask-guard";
const LEGACY_WAKE_PREFIX = "session-workbench:ask-without-card-wake:";
const LEGACY_REMINDER_TITLE = "【提问未发卡 · 自检】";
const LEGACY_GUIDANCE = "如果你刚才向用户提出了需要其处理、确认或线下配合的事项，请改用问答卡发出；若没有，忽略本提醒即可。";
const LEGACY_REMINDER_TEXT = `${LEGACY_REMINDER_TITLE}${LEGACY_GUIDANCE}需要发卡时请调用 request_user_choices。`;
const ASK_TEXT = "需要你帮忙确认的两件事：设备管理的显示名称和默认视图。方便时请找蒋澈问一下，其余我继续处理。";
const ASK_TEXTS = [
  ASK_TEXT,
  "新的问题：你更想先部署哪一台机器？\n\n其余我先准备脚本。",
  "请确认是否继续？",
  "由你来决定下一版发哪个。",
  "Please send me the latest log file.",
  "进度汇报：今天的整理工作已完成，测试全部通过，接下来我会继续关注后续反馈。",
];

function activeGoal(extra: Partial<GoalDoc> = {}): GoalDoc {
  const now = BASE;
  return {
    ...newGoalDoc(MAIN, "持续推进 R186 目标并保持续跑零回归", now - 10_000),
    lastActiveProvider: "claude",
    lastActiveModel: "m1",
    baselineTurnId: "seed-turn",
    baselineAt: now - 9_000,
    ...extra,
  };
}

function waitingRequirement(id: string): RequirementItem {
  return {
    id,
    title: `需求 ${id}`,
    detail: `需求 ${id} 完整说明`,
    status: "waiting",
    revision: 2,
    createdAt: BASE - 100_000,
    updatedAt: BASE - 100_000,
    latestNote: "已请用户确认",
  } as RequirementItem;
}

function requirementsDoc(items: RequirementItem[]): Record<string, unknown> {
  return { version: 1, agentId: MAIN, nextSeq: items.length + 1, archivedAt: null, updatedAt: BASE, items };
}

async function flush(rounds = 2): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await settle(120);
    await new Promise<void>(resolve => setTimeout(resolve, 0));
    await settle(80);
  }
}

interface HarnessOptions {
  metadata?: Record<string, unknown>;
  settings?: Record<string, unknown>;
}

interface Harness {
  host: R57FakeHost;
  hooks: Map<string, (...args: any[]) => any>;
  state: { settings: Record<string, unknown>; definition: any };
  logs: string[];
  context: { paseo: any };
  describe: (agentId: string) => any;
  cleanup: () => Promise<void>;
  open: (agentId?: string) => Promise<any>;
}

async function setup(options: HarnessOptions = {}): Promise<Harness> {
  const host = new R57FakeHost({ start: BASE, autoDispatchQueue: false });
  const metadata = structuredClone(options.metadata ?? {});
  host.addAgent(MAIN, { status: "idle", provider: "claude", model: "m1", labels: {}, metadata });
  const state = { settings: { ...(options.settings ?? {}) }, definition: null as any };
  const hooks = new Map<string, (...args: any[]) => any>();
  const logs: string[] = [];
  const server = {
    addHook(name: string, fn: (...args: any[]) => any) { hooks.set(name, fn); return () => { hooks.delete(name); }; },
    handle(_contract: { name: string }, _fn: (...args: any[]) => any) {},
    registerSettings(definition: any) {
      state.definition = definition;
      return {
        async read() {
          const values = definition.schema.parse(state.settings);
          return { status: "ready", revision: JSON.stringify(values), values };
        },
        subscribe() { return () => {}; },
      };
    },
  };
  const cleanup = contribute(server as any, { autoWake: false, log: line => logs.push(line), clock: host.clock }) as () => Promise<void>;
  const context = { paseo: host.api };
  const describe = (agentId: string) => {
    const a = host.agents.get(agentId)! as any;
    return {
      id: agentId, workspaceId: null, parentAgentId: a.labels?.["paseo.parent-agent-id"] ?? null,
      provider: a.provider, cwd: "/w", title: null, background: a.background === true, metadata: structuredClone(a.metadata),
    };
  };
  host.hookSink = async event => {
    const agent = describe(event.agentId);
    if (event.kind === "turn.before") await hooks.get("agent.turn.before")!({ agent, turnId: event.turnId }, context);
    else if (event.kind === "turn.after") await hooks.get("agent.turn.after")!({ agent, turnId: event.turnId, outcome: event.outcome }, context);
  };
  return {
    host, hooks, state, logs, context, describe, cleanup,
    async open(agentId = MAIN) {
      const request = {
        agentId, provider: "claude", cwd: "/w", workspaceId: null, reason: "resume", purpose: "interactive", title: null,
        background: false, labels: {}, metadata: structuredClone(host.metadata(agentId)), appendSystemPrompt: [], tools: [],
        capabilities: { tools: true, appendSystemPrompt: true, disabledTools: [] }, env: {}, mcpServers: {},
      };
      return await hooks.get("agent.open.before")!({ request }, context);
    },
  };
}

function seqFor(host: R57FakeHost, agentId: string, turnId: string): number {
  const entries = host.timelines.get(agentId) ?? [];
  return entries.filter((entry: any) => entry.turnId === turnId).reduce((max: number, entry: any) => Math.max(max, Number(entry.seqStart ?? 0)), 0) + 1;
}

async function beginTurn(h: Harness, turnId: string, userText = "继续推进"): Promise<void> {
  const agent = h.host.agents.get(MAIN)!;
  agent.status = "running";
  agent.attentionReason = null;
  h.host.pushEntries(MAIN, [{
    turnId, seqStart: seqFor(h.host, MAIN, turnId), timestamp: new Date(BASE).toISOString(),
    item: { type: "user_message", text: userText, messageId: `user-${turnId}`, clientMessageId: `user-${turnId}`, source: "user" },
  }]);
  await h.hooks.get("agent.turn.before")!({ agent: h.describe(MAIN), turnId }, h.context);
}

async function finishTurn(h: Harness, turnId: string, assistantText: string): Promise<void> {
  const agent = h.host.agents.get(MAIN)!;
  h.host.pushEntries(MAIN, [{
    turnId, seqStart: seqFor(h.host, MAIN, turnId), timestamp: new Date(BASE + 100).toISOString(),
    item: { type: "assistant_message", text: assistantText, messageId: `assistant-${turnId}` },
  }]);
  agent.status = "idle";
  agent.attentionReason = "finished";
  await h.hooks.get("agent.turn.after")!({ agent: h.describe(MAIN), turnId, outcome: { kind: "completed" } }, h.context);
  await flush();
}

function selfCheckSends(h: Harness): any[] {
  return h.host.sendCalls.filter(call => call.agentId === MAIN && (
    String(call.messageId).startsWith(LEGACY_WAKE_PREFIX)
    || String(call.text).includes(LEGACY_REMINDER_TITLE)
    || String(call.text).includes(LEGACY_GUIDANCE)
  ));
}

test("R186-01 纯聊天任何正文不再触发自检：旧版命中文本、请求句、问号句零提醒零元数据", async () => {
  const h = await setup();
  try {
    await h.open();
    await flush();
    h.host.calls.length = 0;
    for (let index = 0; index < ASK_TEXTS.length; index += 1) {
      const turnId = `chat-r186-${index}`;
      await beginTurn(h, turnId, `普通聊天 ${index}`);
      await finishTurn(h, turnId, ASK_TEXTS[index]!);
      assert.equal(selfCheckSends(h).length, 0, `正文 ${index} 不得触发任何自检提醒；实际=${JSON.stringify(selfCheckSends(h).map(c => ({ messageId: c.messageId, text: c.text })))}`);
      assert.equal(h.host.metadata(MAIN)[LEGACY_STATE_KEY], undefined, `正文 ${index} 不得写入历史守卫元数据键`);
      assert.equal(h.host.goal(MAIN), undefined, "纯聊天不伪造目标文档");
    }
    assert.equal(h.host.sendCalls.filter(call => call.agentId === MAIN).length, 0, "纯聊天任何正文零发送");
  } finally {
    await h.cleanup();
  }
});

test("R186-02 活跃目标续跑只发目标正文：不再附加自检段，目标照常续跑", async () => {
  const h = await setup({ metadata: { [GOAL_METADATA_KEY]: activeGoal() } });
  try {
    await h.open();
    await flush();
    await beginTurn(h, "t-goal-r186");
    await finishTurn(h, "t-goal-r186", ASK_TEXT);
    for (let i = 0; i < 4; i += 1) await flush(1);
    const sends = h.host.sendCalls.filter(call => call.agentId === MAIN);
    assert.equal(sends.length, 1, `活跃目标照常只产生一条续跑；实际=${JSON.stringify(sends.map(c => ({ messageId: c.messageId, text: c.text })))}`);
    assert.ok(String(sends[0]!.messageId).startsWith("session-workbench:goal-continue:"), "载体仍是普通目标续跑");
    assert.ok(String(sends[0]!.text).includes("【目标模式续跑"), "仍是目标续跑正文");
    assert.equal(selfCheckSends(h).length, 0, `目标续跑正文不得包含任何自检段；实际正文=${sends[0]!.text}`);
    assert.equal(h.host.metadata(MAIN)[LEGACY_STATE_KEY], undefined, "不再写历史守卫元数据键");
  } finally {
    await h.cleanup();
  }
});

test("R186-03 R112 waiting_without_card 守卫零回归：提醒照常送达且正文绝不附加自检段", async () => {
  const items = [waitingRequirement("R82")];
  const h = await setup({
    metadata: {
      [GOAL_METADATA_KEY]: activeGoal(),
      [REQUIREMENTS_METADATA_KEY]: requirementsDoc(items),
    },
  });
  try {
    await h.open();
    await flush();
    await beginTurn(h, "t-r112-r186");
    await finishTurn(h, "t-r112-r186", ASK_TEXT);
    for (let i = 0; i < 4; i += 1) await flush(1);
    const sends = h.host.sendCalls.filter(call => call.agentId === MAIN);
    assert.equal(sends.length, 1, `R112 等待卡片失联仍须及时提醒一次；实际=${JSON.stringify(sends.map(c => ({ messageId: c.messageId, text: c.text })))}`);
    assert.ok(String(sends[0]!.text).includes("waiting_without_card") || String(sends[0]!.text).includes("待确认失联"), "保留 R112 待确认失联正文");
    assert.ok(String(sends[0]!.text).includes("R82"), "R112 仍点名需求编号");
    assert.equal(selfCheckSends(h).length, 0, `R112 正文不得附加任何自检段；实际正文=${sends[0]!.text}`);
    const goal = h.host.goal(MAIN);
    assert.ok(goal?.requirementWake?.pending?.messageId || goal?.requirementWake?.remindedFingerprint, "R112 守卫事实仍进入 requirementWake");
    assert.equal(h.host.metadata(MAIN)[LEGACY_STATE_KEY], undefined, "不再写历史守卫元数据键");
  } finally {
    await h.cleanup();
  }
});

test("R186-04 历史 session-workbench-ask-guard 元数据安全忽略：合法 pending/损坏值均不报错不投递不改写", async () => {
  const legacyValues: unknown[] = [
    {
      version: 1,
      reminded: [{ key: "turn:old", at: BASE - 2_000 }],
      pending: {
        dedupeKey: "turn:old-pending",
        messageId: `${LEGACY_WAKE_PREFIX}main:deadbeef:old`,
        text: LEGACY_REMINDER_TEXT,
        at: BASE - 1_000,
        attempts: 0,
        deadline: BASE + 600_000,
        mode: "standalone",
      },
    },
    { version: 1, reminded: [], pending: { dedupeKey: "turn:x", messageId: `${LEGACY_WAKE_PREFIX}main:x:y`, text: LEGACY_REMINDER_TEXT, at: BASE - 100, mode: "merged" } },
    { version: 2, reminded: "corrupted" },
    "corrupted",
    null,
  ];
  for (let index = 0; index < legacyValues.length; index += 1) {
    const original = structuredClone(legacyValues[index]);
    const h = await setup({ metadata: { [LEGACY_STATE_KEY]: original } });
    try {
      await h.open();
      await flush();
      const beforeTurn = selfCheckSends(h);
      assert.equal(beforeTurn.length, 0, `历史值 #${index}: 启动恢复不得投递旧自检提醒；实际=${JSON.stringify(beforeTurn.map(c => c.text))}`);
      await beginTurn(h, `t-legacy-${index}`);
      await finishTurn(h, `t-legacy-${index}`, ASK_TEXT);
      assert.equal(selfCheckSends(h).length, 0, `历史值 #${index}: 新回合也不得因旧 pending 续投自检`);
      assert.deepEqual(h.host.metadata(MAIN)[LEGACY_STATE_KEY], original, `历史值 #${index}: 旧元数据键必须原样保留、不读不写不删`);
      assert.ok(h.logs.every(line => !line.includes("提问未发卡") && !line.includes("守卫")), `历史值 #${index}: 不得产生自检相关失败日志：${h.logs.join("\n")}`);
    } finally {
      await h.cleanup();
    }
  }
});

test("R186-05 旧设置 askWithoutCardGuard 安全忽略：schema 解析不报错且不再产出该字段", async () => {
  for (const legacy of [{}, { askWithoutCardGuard: false }, { askWithoutCardGuard: true }, { askWithoutCardGuard: "broken" }, { askWithoutCardGuard: null }]) {
    const parsed = sessionWorkbenchSettings.schema.parse(legacy);
    assert.deepEqual(parsed, {}, `旧设置 ${JSON.stringify(legacy)} 必须安全忽略为合法空设置`);
  }
  assert.equal(sessionWorkbenchSettings.id, "session-workbench");
  assert.equal(sessionWorkbenchSettings.scope, "host");
  assert.equal(sessionWorkbenchSettings.version, 1);
  // 统一入口仍注册同一宿主设置定义；旧设置文件读取为 ready 空对象，之后任何正文都不触发自检、不报错。
  const h = await setup({ settings: { askWithoutCardGuard: false } });
  try {
    await h.open();
    await flush();
    assert.equal(h.state.definition.id, "session-workbench");
    assert.deepEqual(h.state.definition.schema.parse(h.state.settings), {});
    await beginTurn(h, "t-legacy-settings");
    await finishTurn(h, "t-legacy-settings", ASK_TEXT);
    assert.equal(selfCheckSends(h).length, 0, "旧设置关闭态/开启态均不再影响已退役提醒");
    assert.ok(h.logs.every(line => !line.includes("提问未发卡") && !line.includes("设置解析失败")), `旧设置不得引发错误日志：${h.logs.join("\n")}`);
  } finally {
    await h.cleanup();
  }
});

test("R186-06 重启前排队旧自检提醒不得再投递：启动扫描撤回 legacy ask-without-card-wake 队列项且不误伤其他队列消息", async () => {
  const host = new R57FakeHost({ start: BASE, autoDispatchQueue: false });
  host.addAgent(MAIN, { status: "idle", provider: "claude", model: "m1", labels: {}, metadata: { [LEGACY_STATE_KEY]: { version: 1, reminded: [{ key: "turn:old-delivered", at: BASE - 1_000 }] } } });
  const oldAskId = `${LEGACY_WAKE_PREFIX}main:digest:queued`;
  const otherId = "session-workbench:choices:a1:c-1";
  host.queue.push(
    { agentId: MAIN, messageId: oldAskId, text: LEGACY_REMINDER_TEXT, state: "queued" },
    { agentId: MAIN, messageId: otherId, text: "用户卡片回执", state: "queued" },
  );
  const tx = new MetadataTransactionManager(host.api.agents);
  const engine = new GoalEngine({
    tx, paseo: host.api, clock: host.clock, nonce: () => "r186q", log: () => {},
    continuationDelayMs: 0, getOpenRequirements: async () => [], getAllRequirements: async () => [],
  });
  try {
    await engine.startupScan();
    const legacyItem = host.queue.find(item => item.messageId === oldAskId);
    assert.equal(legacyItem?.state, "withdrawn", "重启前排队的旧自检提醒必须由启动扫描主动撤回，绝不再投递");
    assert.equal(await host.dispatchQueued(MAIN, oldAskId), false, "已撤回旧自检提醒不可被宿主再次派发");
    assert.equal(host.actualDeliveriesFor(MAIN).some(d => d.messageId === oldAskId), false, "旧自检提醒不得进入宿主时间线/回合");
    const otherItem = host.queue.find(item => item.messageId === otherId);
    assert.equal(otherItem?.state, "queued", "启动兼容清理只撤回旧自检命名空间，不误伤其他队列消息");
  } finally {
    await engine.dispose();
  }
});

test("R186-07 重启前旧合并载体残留自检段不再投递：待发目标续跑仅保留原载体正文并照常送达", async () => {
  const host = new R57FakeHost({ start: BASE, autoDispatchQueue: false });
  const baseText = "【目标模式续跑】继续推进旧载体任务并核对结果。";
  const legacyText = `${baseText}\n\n${LEGACY_REMINDER_TEXT}`;
  const messageId = `session-workbench:goal-continue:${MAIN}:r1-c1:nonceold`;
  const goal: GoalDoc = activeGoal({
    lastTurn: { turnId: "t-old", outcome: "completed", at: BASE - 1_000 },
    continuationIntent: {
      key: "t-old", turnId: "t-old", at: BASE - 500, messageId, text: legacyText,
      action: "goal-continue", attempts: 0, lastAttemptAt: BASE - 500,
    },
  });
  host.addAgent(MAIN, {
    status: "idle", provider: "claude", model: "m1", labels: {},
    metadata: {
      [GOAL_METADATA_KEY]: goal,
      [LEGACY_STATE_KEY]: {
        version: 1, reminded: [],
        pending: { dedupeKey: "turn:t-old", messageId, text: LEGACY_REMINDER_TEXT, at: BASE - 500, attempts: 0, deadline: BASE + 600_000, mode: "merged" },
      },
    },
  });
  const tx = new MetadataTransactionManager(host.api.agents);
  const logs: string[] = [];
  const engine = new GoalEngine({
    tx, paseo: host.api, clock: host.clock, nonce: () => "r186", log: line => logs.push(line),
    continuationDelayMs: 0, getOpenRequirements: async () => [], getAllRequirements: async () => [],
  });
  try {
    await engine.startupScan();
    for (let i = 0; i < 4; i += 1) await flush(1);
    const sends = host.sendCalls.filter(call => call.agentId === MAIN);
    assert.equal(sends.length, 1, `旧待发目标续跑应照常送达一次（不因下线自检而丢失合法续跑）；实际=${JSON.stringify(sends.map(c => c.text))} calls=${JSON.stringify(host.calls.map(c => c.method))} logs=${JSON.stringify(logs)} goal=${JSON.stringify(host.goal(MAIN)?.continuationIntent ?? null)}`);
    assert.equal(sends[0]!.messageId, messageId, "沿用原载体幂等 messageId");
    assert.equal(sends[0]!.text, baseText, `下发正文必须剥离旧合并的自检残留段，只保留原载体正文；实际=${sends[0]!.text}`);
    assert.equal(sends[0]!.text.includes(LEGACY_REMINDER_TITLE) || sends[0]!.text.includes(LEGACY_GUIDANCE), false, "旧自检段绝不再随载体投递");
    assert.ok(logs.every(line => !line.includes("失败")), `不得产生失败日志：${logs.join("\n")}`);
  } finally {
    await engine.dispose();
  }
});

test("R186-08 重启前旧 R112 合并待发正文剥离残留自检段：专用提醒照常按原编号送达且只保留 R112 正文", async () => {
  const host = new R57FakeHost({ start: BASE, autoDispatchQueue: false });
  const baseText = "【需求守卫 · 待确认失联（waiting_without_card）请立即处理】\nR82 等待确认卡已失联，请补发卡片。";
  const messageId = `session-workbench:goal-requirement-wake:${MAIN}:legacyfp01:nonceold`;
  const goal: GoalDoc = activeGoal({
    lastTurn: { turnId: "t-old", outcome: "completed", at: BASE - 1_000 },
    requirementWake: {
      pending: {
        fingerprint: "legacyfp01", messageId, text: `${baseText}\n\n${LEGACY_REMINDER_TEXT}`, at: BASE - 500, attempts: 0,
        deadline: BASE + 600_000, turnId: "t-old",
      },
    },
  });
  host.addAgent(MAIN, { status: "idle", provider: "claude", model: "m1", labels: {}, metadata: { [GOAL_METADATA_KEY]: goal } });
  const tx = new MetadataTransactionManager(host.api.agents);
  const logs: string[] = [];
  const engine = new GoalEngine({
    tx, paseo: host.api, clock: host.clock, nonce: () => "r186rw", log: line => logs.push(line),
    continuationDelayMs: 0, getOpenRequirements: async () => [], getAllRequirements: async () => [],
  });
  try {
    await engine.startupScan();
    for (let i = 0; i < 4; i += 1) await flush(1);
    const allSends = host.sendCalls.filter(call => call.agentId === MAIN);
    const sends = allSends.filter(call => String(call.messageId).startsWith("session-workbench:goal-requirement-wake:"));
    assert.equal(sends.length, 1, `旧待发 R112 专用提醒应照常送达一次；实际=${JSON.stringify(allSends.map(c => ({ messageId: c.messageId, text: c.text })))}`);
    assert.equal(sends[0]!.messageId, messageId, "沿用原载体幂等 messageId");
    assert.equal(sends[0]!.text, baseText, `下发正文必须剥离旧合并的自检残留段，只保留 R112 正文；实际=${sends[0]!.text}`);
    assert.ok(allSends.every(call => !String(call.text).includes(LEGACY_REMINDER_TITLE) && !String(call.text).includes(LEGACY_GUIDANCE)), "旧自检段绝不再随 R112 专用提醒或后续续跑投递");
    assert.equal(host.metadata(MAIN)[LEGACY_STATE_KEY], undefined, "不写历史守卫元数据键");
    assert.ok(logs.every(line => !line.includes("失败")), `不得产生失败日志：${logs.join("\n")}`);
  } finally {
    await engine.dispose();
  }
});

test("R186-09 彻底清理静态契约：两文件已删除、入口/引擎/设置无判定投递重试与元数据写入；发卡规范与 QA 历史过滤保留", () => {
  assert.equal(existsSync(`${REPO_ROOT}shared/ask-without-card.ts`), false, "shared/ask-without-card.ts 必须删除");
  assert.equal(existsSync(`${REPO_ROOT}server/ask-without-card-guard.ts`), false, "server/ask-without-card-guard.ts 必须删除");
  const engine = readFileSync(`${REPO_ROOT}server/goal/engine.ts`, "utf8");
  for (const forbidden of [
    "ask-without-card.ts",
    "ask-without-card-guard.ts",
    "judgeAskWithoutCard",
    "detectAskWithoutCard",
    "buildAskWithoutCardReminder",
    "createAskWithoutCardGuard",
    "AskGuardEvaluator",
    "AskGuardOffer",
    "readAskGuardState",
    "claimAskGuardPending",
    "markAskGuardDelivered",
    "abandonAskGuardPending",
    "recordAskGuardAttempt",
    "askOffer",
    "askGuard",
    "sendAskWithoutCardReminder",
    "recoverAskPendingFromMetadata",
    "settleAskAfterTurn",
    "session-workbench-ask-guard\"", // 不得向旧元数据键写入
  ]) {
    assert.equal(engine.includes(forbidden), false, `server/goal/engine.ts 不得残留自检判定/投递/重试/元数据写入：${forbidden}`);
  }
  const index = readFileSync(`${REPO_ROOT}index.server.ts`, "utf8");
  for (const forbidden of [
    "ask-without-card-guard",
    "createAskWithoutCardGuard",
    "askGuard",
    "askWithoutCardGuard",
    "提问未发卡",
  ]) {
    assert.equal(index.includes(forbidden), false, `index.server.ts 不得残留自检接线：${forbidden}`);
  }
  const settings = readFileSync(`${REPO_ROOT}shared/settings.ts`, "utf8");
  for (const forbidden of ["askWithoutCardGuard", "isAskWithoutCardGuardEnabled", "提问未发卡守卫开关"]) {
    assert.equal(settings.includes(forbidden), false, `shared/settings.ts 不得残留开关字段/判定：${forbidden}`);
  }
  // 提示词中“用户需操作时必须发卡”的规范保留（R112/R167 硬规则，绝不随自检提醒一起删除）。
  const choices = readFileSync(`${REPO_ROOT}shared/choices.ts`, "utf8");
  assert.ok(choices.includes("必须调用") && choices.includes("发卡") && choices.includes("标 waiting 前必须先发卡"), "shared/choices.ts 必须保留用户需操作时发卡的硬规范");
  // QA 抽取仅保留对历史自检消息的最小识别，防止旧时间线消息混进问答栏，并注明理由。
  const extract = readFileSync(`${REPO_ROOT}server/qa/extract.ts`, "utf8");
  assert.ok(extract.includes(LEGACY_WAKE_PREFIX), "server/qa/extract.ts 保留历史自检 messageId 命名空间识别");
  assert.ok(extract.includes("R186") && extract.includes("历史"), "server/qa/extract.ts 必须注明保留历史识别的原因");
  assert.ok(extract.includes(LEGACY_REMINDER_TITLE) || extract.includes("【提问未发卡"), "server/qa/extract.ts 保留历史自检模板正文识别");
});
