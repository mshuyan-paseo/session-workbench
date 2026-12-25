import { test } from "node:test";
import assert from "node:assert/strict";
import { GoalEngine } from "../../server/goal/engine.ts";
import { MetadataTransactionManager } from "../../server/metadata-tx.ts";
import { GOAL_METADATA_KEY, newGoalDoc, type GoalDoc } from "../../shared/goal/contracts.ts";
import type { RequirementItem } from "../../shared/contracts.ts";
import { CHOICES_METADATA_KEY } from "../../shared/choices.ts";
import { R57FakeHost, settle } from "./helpers/r57-round4-fake-host.ts";

/**
 * R112 层2：待确认失联（waiting_without_card）守卫引擎集成回归。
 * 需求守卫从主控同一份 agent.metadata 用 listActiveChoiceCardIds 判定活跃卡片：
 * 未发卡/撤回/提交/过期导致活跃卡消失即唤醒主控并点名需求；重新发卡后静默。
 */

const BASE = Date.parse("2026-01-24T00:00:00.000Z");
const MAIN = "main-root";
const WAKE_PREFIX = "session-workbench:goal-requirement-wake:";

function req(id: string, over: Partial<RequirementItem> = {}): RequirementItem {
  return {
    id,
    title: `需求 ${id}`,
    detail: `需求 ${id} 的完整说明`,
    status: "pending",
    revision: 1,
    createdAt: BASE,
    updatedAt: BASE,
    ...over,
  };
}

function baseGoal(extra: Partial<GoalDoc> = {}): GoalDoc {
  return {
    ...newGoalDoc(MAIN, "完成 R112 待确认卡片守卫并持续朝目标推进", BASE),
    lastActiveProvider: "claude",
    lastActiveModel: "m1",
    baselineTurnId: "seed-turn",
    baselineAt: BASE,
    ...extra,
  };
}

function pendingCard(cardId: string, patch: Record<string, unknown> = {}) {
  return {
    cardId,
    inputKey: `key-${cardId}`,
    title: "请切换代理节点后确认",
    hint: "完成后点确认",
    mode: "single",
    allowNote: true,
    groups: [],
    items: [{ id: "done", label: "我已完成，请继续", recommended: true, defaultChecked: true }],
    actions: [
      { id: "confirm", label: "确认并继续", kind: "primary", submitsSelections: true },
      { id: "defer", label: "暂不处理", kind: "secondary", submitsSelections: false },
    ],
    createdAt: BASE - 5_000,
    expiresAt: BASE + 600_000,
    submission: null,
    resolved: null,
    ...patch,
  };
}

function choicesDoc(cards: Record<string, unknown>) {
  const maxSeq = Object.keys(cards).reduce((max, id) => Math.max(max, Number(/^c-(\d+)$/.exec(id)?.[1] ?? 0)), 0);
  return { version: 1, agentId: MAIN, nextSeq: maxSeq + 1, archivedAt: null, updatedAt: BASE, cards };
}

function installHosts(host: R57FakeHost): void {
  host.api.hosts = {
    async list() {
      return { self: { serverId: "srv_self" }, hosts: [] };
    },
    async client(serverId: string) {
      throw new Error(`no remote hosts in this fixture: ${serverId}`);
    },
  };
}

interface Harness {
  host: R57FakeHost;
  engine: GoalEngine;
  state: { items: RequirementItem[] };
  logs: string[];
  sends: () => any[];
  guardSends: () => any[];
  goal: () => any;
}

function setup(options: { goal?: GoalDoc; items?: RequirementItem[]; choices?: Record<string, unknown>; autoDispatchQueue?: boolean } = {}): Harness {
  const host = new R57FakeHost({ start: BASE, autoDispatchQueue: options.autoDispatchQueue ?? false });
  installHosts(host);
  const metadata: Record<string, unknown> = { [GOAL_METADATA_KEY]: options.goal ?? baseGoal() };
  if (options.choices) metadata[CHOICES_METADATA_KEY] = options.choices;
  host.addAgent(MAIN, { status: "idle", provider: "claude", model: "m1", labels: {}, metadata: metadata as any });
  const state = { items: options.items ?? [] };
  const logs: string[] = [];
  const tx = new MetadataTransactionManager(host.api.agents);
  let nonceSeq = 0;
  const engine = new GoalEngine({
    tx,
    paseo: host.api,
    clock: host.clock,
    nonce: () => `r112-${++nonceSeq}`,
    log: message => logs.push(message),
    continuationDelayMs: 1500,
    getOpenRequirements: async () => state.items,
  });
  host.hookSink = async event => {
    const provider = host.agents.get(event.agentId)?.provider ?? "claude";
    if (event.kind === "turn.before") await engine.onTurnBefore({ agent: { id: event.agentId, provider }, turnId: event.turnId });
    else await engine.onTurnAfter({ agent: { id: event.agentId, provider }, turnId: event.turnId, outcome: event.outcome });
  };
  return {
    host, engine, state, logs,
    sends: () => host.sendCalls.filter(call => call.agentId === MAIN),
    guardSends: () => host.sendCalls.filter(call => call.agentId === MAIN && (call.text.includes("【需求守卫") || String(call.messageId).startsWith(WAKE_PREFIX))),
    goal: () => host.goal(MAIN),
  };
}

async function flush(): Promise<void> {
  await settle(48);
  await new Promise<void>(resolve => setImmediate(resolve));
  await settle(48);
}

async function runNormalMainTurn(h: Harness, turnId: string): Promise<void> {
  const agent = h.host.agents.get(MAIN)!;
  h.host.setTimeline(MAIN, [
    { turnId, seqStart: 1, item: { type: "user_message", text: "继续推进需求", messageId: `u-${turnId}`, clientMessageId: `u-${turnId}`, source: "user" } },
    { turnId, seqStart: 2, item: { type: "assistant_message", text: "本轮普通回复", messageId: `a-${turnId}`, clientMessageId: `a-${turnId}` } },
  ]);
  agent.status = "running";
  await h.engine.onTurnBefore({ agent: { id: MAIN, provider: "claude" }, turnId });
  agent.status = "idle";
  agent.attentionReason = "finished";
  await h.engine.onTurnAfter({ agent: { id: MAIN, provider: "claude" }, turnId, outcome: { kind: "completed" } });
  await flush();
}

function choicesMetadataOf(h: Harness): any {
  return h.host.metadata(MAIN)[CHOICES_METADATA_KEY];
}

test("R112 引擎：waiting 需求无任何活跃待确认卡片 → 守卫自动唤醒主控，点名编号/标题并要求补发卡或改状态", async () => {
  const h = setup({
    items: [req("R82", { title: "切换代理节点后继续真机验收", status: "waiting", revision: 2, latestNote: "已请用户切换节点" })],
  });
  try {
    await runNormalMainTurn(h, "t-waiting-no-card");
    const guards = h.guardSends();
    assert.equal(guards.length, 1, "无活跃卡的 waiting 需求必须触发需求守卫唤醒");
    const text: string = guards[0]!.text;
    assert.ok(text.includes("待确认失联"), "必须标注待确认失联");
    assert.ok(text.includes("waiting_without_card"), "必须明确状态名 waiting_without_card");
    assert.ok(text.includes("R82"), "必须点名需求编号");
    assert.ok(text.includes("切换代理节点后继续真机验收"), "必须点名需求标题");
    assert.ok(text.includes("request_user_choices"), "必须要求立即补发待确认卡片");
    assert.ok(text.includes("严禁只聊天") || text.includes("不要只"), "必须强调不能只在聊天文字提醒");
    assert.ok(text.includes("in_progress") && text.includes("done") && text.includes("cancelled"), "必须给出恢复/关闭状态出路");
    assert.ok(text.includes("requirement_upsert"), "必须指明用需求工具改状态");
    assert.equal(typeof h.goal().requirementWake?.remindedFingerprint === "string" || h.goal().requirementWake?.pending?.fingerprint !== undefined, true, "提醒须进入既有守卫去重状态");
  } finally {
    await h.engine.dispose();
  }
});

test("R112 引擎：活跃卡存在时 waiting 静默；卡片撤回后守卫自动唤醒；重新发卡并送达后静默且清旧去重状态", async () => {
  const h = setup({
    items: [req("R82", { title: "等用户切换代理节点", status: "waiting", revision: 2 })],
    choices: choicesDoc({ "c-1": pendingCard("c-1") }),
  });
  try {
    // 发卡后的正常等待：不提醒、不续跑空转。
    await runNormalMainTurn(h, "t-active-card");
    assert.equal(h.guardSends().length, 0, "活跃待确认卡存在时守卫必须静默");
    assert.equal(h.sends().length, 0, "有效 waiting + 活跃卡由既有等待你确认逻辑接管，不空转");
    assert.equal(h.goal().requirementWake, undefined);

    // 用户/系统撤回卡片：顶部胶囊熄灭 → 守卫立即唤醒主控。
    const doc = choicesMetadataOf(h);
    doc.cards["c-1"].resolved = { at: h.host.clock.now(), reason: "withdrawn" };
    await h.engine.onChoicesChanged(MAIN);
    await flush();
    let guards = h.guardSends();
    assert.equal(guards.length, 1, "卡片撤回后守卫必须自动唤醒主控");
    assert.ok(String(guards[0]!.text).includes("R82") && String(guards[0]!.text).includes("等用户切换代理节点"));
    assert.ok(String(guards[0]!.text).includes("waiting_without_card"));

    // 主控消费提醒进入回合；随后补发新卡，回合正常结束时守卫应静默并清掉旧提醒状态。
    h.host.queueListError = null;
    assert.equal(await h.host.dispatchQueued(MAIN), true, "主控被提醒唤醒进入回合");
    await flush();
    doc.cards["c-2"] = pendingCard("c-2", { createdAt: BASE, expiresAt: BASE + 900_000 });
    doc.nextSeq = 3;
    await h.engine.onChoicesChanged(MAIN);
    await flush();
    const autoTurn = await h.host.finishTurn(MAIN, { kind: "completed" }, { assistantText: "已补发待确认卡片，请查看" });
    assert.ok(autoTurn);
    await flush();
    guards = h.guardSends();
    assert.equal(guards.length, 1, "补发活跃卡后不得再新增提醒");
    assert.equal(h.goal().requirementWake?.pending, undefined, "旧待发提醒不得残留");
    assert.equal(h.goal().requirementWake?.remindedFingerprint, undefined, "回到有效 waiting 后旧失联指纹应清除");
    assert.equal(h.goal().waitingLocal ?? undefined, undefined);
  } finally {
    await h.engine.dispose();
  }
});

test("R112 引擎：绑定 waitingCardId 的卡撤回而其他卡仍活跃 → 精确感知失联并经专用提醒唤醒，不被其他卡掩盖", async () => {
  const h = setup({
    items: [req("R82", { title: "绑定卡精确感知", status: "waiting", revision: 2, waitingCardId: "c-1" } as Partial<RequirementItem>)],
    choices: choicesDoc({
      "c-1": pendingCard("c-1"),
      "c-2": pendingCard("c-2", { title: "另一件无关确认", createdAt: BASE - 1_000, expiresAt: BASE + 1_200_000 }),
    }),
  });
  try {
    await runNormalMainTurn(h, "t-bound-active");
    assert.equal(h.guardSends().length, 0);
    const doc = choicesMetadataOf(h);
    doc.cards["c-1"].resolved = { at: h.host.clock.now(), reason: "withdrawn" };
    await h.engine.onChoicesChanged(MAIN);
    await flush();
    const guards = h.guardSends();
    assert.equal(guards.length, 1, "绑定卡失联即使还有其他活跃卡也必须唤醒主控");
    const text: string = guards[0]!.text;
    assert.ok(text.includes("R82") && text.includes("绑定卡精确感知"));
    assert.ok(text.includes("c-1"), "正文应点名失效的绑定卡，便于重新发卡并改绑");
    assert.ok(text.includes("waitingCardId"), "绑定失效时应提示把 waitingCardId 更新为新卡");
    assert.ok(String(guards[0]!.messageId).startsWith(WAKE_PREFIX), "其他卡仍使目标停在等待你确认时走专用提醒而不丢失");
    assert.equal(h.host.pendingQueueFor(MAIN).some(item => String(item.messageId).startsWith(WAKE_PREFIX)), true);
  } finally {
    await h.engine.dispose();
  }
});

test("R112 引擎：待确认卡自然到期后由唯一到期定时器自动唤醒守卫并点名 waiting 需求", async () => {
  const expiry = BASE + 10_000;
  const h = setup({
    items: [req("R82", { title: "等用户完成真机核验", status: "waiting", revision: 2 })],
    choices: choicesDoc({ "c-1": pendingCard("c-1", { expiresAt: expiry }) }),
  });
  try {
    await runNormalMainTurn(h, "t-before-expiry");
    assert.equal(h.guardSends().length, 0, "未到期前有效 waiting 静默");
    assert.equal(h.host.clock.pendingAt()[0], expiry, "只保留最早到期唤醒");
    await h.host.clock.advance(expiry - BASE - 100, 1_000);
    await flush();
    assert.equal(h.guardSends().length, 0, "到期前不提醒");
    await h.host.clock.advance(500, 50);
    await flush();
    const guards = h.guardSends();
    assert.equal(guards.length, 1, "卡到期后守卫自动唤醒");
    assert.ok(guards[0]!.text.includes("R82") && guards[0]!.text.includes("等用户完成真机核验"));
    assert.ok(guards[0]!.text.includes("waiting_without_card"));
  } finally {
    await h.engine.dispose();
  }
});
