/**
 * R117 增量（240-F4-v063 S-01）红基线：目标引擎需求守卫从同一 agent.metadata 解析活跃待确认卡时
 * 必须带入当前 agentId 校验 ChoicesDoc.agentId 归属；错属文档的 awaiting 卡按无活跃卡 fail-closed，
 * 不得让 waiting_without_card 被误判为合法 waiting_user 而静默漏提醒。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { GoalEngine } from "../../server/goal/engine.ts";
import { MetadataTransactionManager } from "../../server/metadata-tx.ts";
import { GOAL_METADATA_KEY, newGoalDoc, type GoalDoc } from "../../shared/goal/contracts.ts";
import type { RequirementItem } from "../../shared/contracts.ts";
import { CHOICES_METADATA_KEY, choicesDocSchema } from "../../shared/choices.ts";
import { R57FakeHost, settle } from "./helpers/r57-round4-fake-host.ts";

const BASE = Date.parse("2026-01-25T00:00:00.000Z");
const MAIN = "main-root";
const WAKE_PREFIX = "session-workbench:goal-requirement-wake:";

function req(id: string, over: Partial<RequirementItem> = {}): RequirementItem {
  return {
    id, title: `需求 ${id}`, detail: `需求 ${id} 的完整说明`, status: "pending", revision: 1, createdAt: BASE, updatedAt: BASE, ...over,
  };
}

function baseGoal(extra: Partial<GoalDoc> = {}): GoalDoc {
  return {
    ...newGoalDoc(MAIN, "完成 R117 活跃卡归属守卫并持续朝目标推进", BASE),
    lastActiveProvider: "claude", lastActiveModel: "m1", baselineTurnId: "seed-turn", baselineAt: BASE, ...extra,
  };
}

function activeChoicesDoc(docAgentId: string, cardId = "c-1") {
  return choicesDocSchema.parse({
    version: 1,
    agentId: docAgentId,
    nextSeq: 2,
    archivedAt: null,
    updatedAt: BASE,
    cards: {
      [cardId]: {
        cardId,
        inputKey: `owner-key-${cardId}`,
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
      },
    },
  });
}

function setup(options: { items: RequirementItem[]; choices: unknown }): { host: R57FakeHost; engine: GoalEngine; guardSends: () => any[]; goal: () => any } {
  const host = new R57FakeHost({ start: BASE, autoDispatchQueue: false });
  host.api.hosts = {
    async list() { return { self: { serverId: "srv_self" }, hosts: [] }; },
    async client(serverId: string) { throw new Error(`no remote hosts in fixture: ${serverId}`); },
  };
  host.addAgent(MAIN, {
    status: "idle", provider: "claude", model: "m1", labels: {},
    metadata: { [GOAL_METADATA_KEY]: baseGoal(), [CHOICES_METADATA_KEY]: options.choices } as any,
  });
  const items = options.items;
  const tx = new MetadataTransactionManager(host.api.agents);
  let nonceSeq = 0;
  const engine = new GoalEngine({
    tx, paseo: host.api, clock: host.clock, nonce: () => `r117s01-${++nonceSeq}`, log: () => {},
    continuationDelayMs: 1500, getOpenRequirements: async () => items,
  });
  host.hookSink = async event => {
    const provider = host.agents.get(event.agentId)?.provider ?? "claude";
    if (event.kind === "turn.before") await engine.onTurnBefore({ agent: { id: event.agentId, provider }, turnId: event.turnId });
    else await engine.onTurnAfter({ agent: { id: event.agentId, provider }, turnId: event.turnId, outcome: event.outcome });
  };
  return {
    host, engine,
    guardSends: () => host.sendCalls.filter(call => call.agentId === MAIN && (call.text.includes("【需求守卫") || String(call.messageId).startsWith(WAKE_PREFIX))),
    goal: () => host.goal(MAIN),
  };
}

async function flush(): Promise<void> {
  await settle(48);
  await new Promise<void>(resolve => setImmediate(resolve));
  await settle(48);
}

async function runNormalMainTurn(host: R57FakeHost, engine: GoalEngine, turnId: string): Promise<void> {
  const agent = host.agents.get(MAIN)!;
  host.setTimeline(MAIN, [
    { turnId, seqStart: 1, item: { type: "user_message", text: "继续推进需求", messageId: `u-${turnId}`, clientMessageId: `u-${turnId}`, source: "user" } },
    { turnId, seqStart: 2, item: { type: "assistant_message", text: "本轮普通回复", messageId: `a-${turnId}`, clientMessageId: `a-${turnId}` } },
  ]);
  agent.status = "running";
  await engine.onTurnBefore({ agent: { id: MAIN, provider: "claude" }, turnId });
  agent.status = "idle";
  agent.attentionReason = "finished";
  await engine.onTurnAfter({ agent: { id: MAIN, provider: "claude" }, turnId, outcome: { kind: "completed" } });
  await flush();
}

test("R117 S-01 引擎：错属 choices 文档的活跃卡不能让未绑定 waiting 合法化 → 按无卡判失联并唤醒守卫", async () => {
  const h = setup({
    items: [req("R82", { title: "切换代理节点后继续真机验收", status: "waiting", revision: 2, latestNote: "已请用户切换节点" })],
    choices: activeChoicesDoc("agent-other", "c-foreign"),
  });
  try {
    await runNormalMainTurn(h.host, h.engine, "t-owner-wrong-unbound");
    const guards = h.guardSends();
    assert.equal(guards.length, 1, "错属文档不是本会话活跃卡，waiting_without_card 必须唤醒守卫");
    const text: string = guards[0]!.text;
    assert.ok(text.includes("waiting_without_card"), "必须按待确认失联提醒");
    assert.ok(text.includes("R82") && text.includes("切换代理节点后继续真机验收"));
    assert.ok(text.includes("request_user_choices"), "仍须要求补发本会话自己的待确认卡");
    assert.equal(typeof h.goal().requirementWake?.remindedFingerprint === "string" || h.goal().requirementWake?.pending?.fingerprint !== undefined, true);
  } finally {
    await h.engine.dispose();
  }
});

test("R117 S-01 引擎：显式绑定卡号位于错属 choices 文档 → 精确判绑定失效并点名卡号，绝不当合法等待", async () => {
  const h = setup({
    items: [req("R82", { title: "绑定卡归属校验", status: "waiting", revision: 2, waitingCardId: "c-foreign" } as Partial<RequirementItem>)],
    choices: activeChoicesDoc("agent-other", "c-foreign"),
  });
  try {
    await runNormalMainTurn(h.host, h.engine, "t-owner-wrong-bound");
    const guards = h.guardSends();
    assert.equal(guards.length, 1, "绑定卡属于其他 agent 等同失效，必须唤醒守卫");
    const text: string = guards[0]!.text;
    assert.ok(text.includes("waiting_without_card"));
    assert.ok(text.includes("R82") && text.includes("c-foreign"), "正文点名需求与失效绑定卡便于改绑");
    assert.ok(text.includes("waitingCardId"));
  } finally {
    await h.engine.dispose();
  }
});

test("R117 S-01 引擎：同归属 choices 文档的活跃卡正常维持 waiting_user 静默（归属正控）", async () => {
  const h = setup({
    items: [req("R82", { title: "等用户切换代理节点", status: "waiting", revision: 2, waitingCardId: "c-own" } as Partial<RequirementItem>)],
    choices: activeChoicesDoc(MAIN, "c-own"),
  });
  try {
    await runNormalMainTurn(h.host, h.engine, "t-owner-match");
    assert.equal(h.guardSends().length, 0, "归属匹配的活跃卡使 waiting 合法，守卫必须静默");
    assert.equal(h.goal().requirementWake, undefined);
  } finally {
    await h.engine.dispose();
  }
});
