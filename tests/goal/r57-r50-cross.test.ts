/**
 * 派单 207-A S-01（R50 × R57 交叉回归）：确认卡片回传消息不得被目标引擎误判为
 * 「本插件自动续跑」。答题卡是用户主动交互回合：不置 autoTurn、不累计 noProgressCount，
 * 与真实用户消息同级清零无进展计数并清除可恢复阻碍；goal-continue/goal-relay 仍按自动续跑计数。
 *
 * 使用忠实的 R57FakeHost + 真实 GoalEngine / MetadataTransactionManager，经真实宿主钩子
 * turn.before / turn.after 驱动（不 monkey-patch 生产代码）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { GoalEngine } from "../../server/goal/engine.ts";
import { MetadataTransactionManager } from "../../server/metadata-tx.ts";
import { GOAL_METADATA_KEY, newGoalDoc, type GoalDoc } from "../../shared/goal/contracts.ts";
import { buildChoiceSubmitMessage, choiceSubmitMessageId, type StoredChoiceCard } from "../../shared/choices.ts";
import { R57FakeHost, settle } from "./helpers/r57-round4-fake-host.ts";

const BASE = Date.parse("2026-01-23T00:00:00.000Z");

function goalDoc(patch: Partial<GoalDoc> = {}): GoalDoc {
  return {
    ...newGoalDoc("p", "持续完成 R50 × R57 交叉验收", BASE - 60_000),
    lastTurn: { turnId: "t1", outcome: "completed", at: BASE - 1_000 },
    ...patch,
  };
}

function createEngine(host: R57FakeHost): GoalEngine {
  const tx = new MetadataTransactionManager(host.api.agents);
  let nonce = 0;
  const engine = new GoalEngine({
    tx, paseo: host.api, clock: host.clock, nonce: () => `x${++nonce}`,
    log: () => {},
    continuationDelayMs: 1500, resumeWindowMs: 30_000, reconcileDebounceMs: 20,
    random: () => 0,
  });
  host.hookSink = async event => {
    if (event.kind === "turn.before") {
      await engine.onTurnBefore({ agent: { id: event.agentId, provider: "claude" }, turnId: event.turnId });
    } else {
      await engine.onTurnAfter({ agent: { id: event.agentId, provider: "claude" }, turnId: event.turnId, outcome: event.outcome });
    }
  };
  return engine;
}

function storedCard(cardId: string): StoredChoiceCard {
  return {
    cardId, inputKey: `k-${cardId}`, title: `请确认 ${cardId}`, mode: "multi", allowNote: false,
    groups: [], items: [{ id: "opt-a", label: "A" }],
    actions: [{ id: "send", label: "发送所选", kind: "primary", submitsSelections: true }],
    createdAt: BASE - 10_000, expiresAt: BASE + 600_000, submission: null, resolved: null,
  };
}

/** 按真实宿主路径送达一条 choices 回传消息并走完一次 completed 纯文本回合。 */
async function answerCardTurn(host: R57FakeHost, cardId: string, round: number): Promise<void> {
  const messageId = choiceSubmitMessageId("p", cardId);
  const text = buildChoiceSubmitMessage(storedCard(cardId), {
    action: "send", selectedIds: ["opt-a"], messageId, submittedAt: BASE + round * 1000, sendFailed: false,
  });
  const admitted = host.admitSend("p", text, { messageId, activeTurnBehavior: "queue" });
  await admitted;
  const dispatched = await host.dispatchQueued("p", messageId);
  assert.equal(dispatched, true, `第 ${round} 次答卡消息必须被宿主队列受理并物化成回合`);
  await settle();
  const turnId = [...(host.timelines.get("p") ?? [])].reverse().find((entry: any) => typeof entry.turnId === "string")?.turnId;
  await host.finishTurn("p", { kind: "completed" }, { assistantText: `已按第 ${round} 次选择继续，本轮仅文字回复。` });
  await settle();
  assert.ok(turnId, "答卡回合必须带有真实 turnId");
}

test("S-01 红绿基线：活跃目标下连续 3 次纯文本答卡不计入 no_progress，不置 autoTurn，目标不被误停", async () => {
  const host = new R57FakeHost({ start: BASE });
  host.addAgent("p", { status: "idle", metadata: { [GOAL_METADATA_KEY]: goalDoc() } });
  const engine = createEngine(host);
  try {
    for (let round = 1; round <= 3; round += 1) {
      await answerCardTurn(host, `c-${round}`, round);
      const doc = host.goal("p");
      assert.equal(doc.autoTurn, undefined, `第 ${round} 次答卡不得被标为自动续跑回合`);
      assert.equal(doc.noProgressCount ?? 0, 0, `第 ${round} 次答卡不得累计 noProgressCount`);
      assert.notEqual(doc.obstruction?.reason, "no_progress", `第 ${round} 次答卡后不得出现 no_progress 终态`);
      assert.equal(doc.lastTurn?.outcome, "completed", `第 ${round} 次答卡回合事实应正常落盘`);
    }
    const final = host.goal("p");
    assert.equal(final.active, true, "目标保持生效");
    assert.equal(final.obstruction, undefined, "答卡回合结束后无任何阻碍");
    assert.equal(final.noProgressCount ?? 0, 0);
  } finally { await engine.dispose(); }
});

test("S-01 对照：本插件 goal-continue/goal-relay 自动回合仍置 autoTurn 并累计无进展；真实用户回合仍清零", async () => {
  for (const action of ["goal-continue", "goal-relay"] as const) {
    const host = new R57FakeHost({ start: BASE });
    host.addAgent("p", { status: "idle", metadata: { [GOAL_METADATA_KEY]: goalDoc({ noProgressCount: 1 }) } });
    const engine = createEngine(host);
    try {
      const messageId = `session-workbench:${action}:p:r1-c1-deadbeef:n1`;
      await host.admitSend("p", `【目标模式${action === "goal-relay" ? "接力" : "续跑"} 2】继续`, { messageId, activeTurnBehavior: "queue" });
      assert.equal(await host.dispatchQueued("p", messageId), true);
      await settle();
      assert.ok(host.goal("p").autoTurn, `${action}: onTurnBefore 必须标记 autoTurn`);
      await host.finishTurn("p", { kind: "completed" }, { assistantText: "仅文字回复，无工具调用。" });
      await settle();
      const doc = host.goal("p");
      assert.equal(doc.noProgressCount, 2, `${action}: 自动续跑无进展仍累计`);
      assert.equal(doc.autoTurn, undefined, "回合结束后清除 autoTurn 现场字段");
    } finally { await engine.dispose(); }
  }

  // 真实用户消息（UUID）完成后照旧清零并清除可恢复阻碍。
  const host = new R57FakeHost({ start: BASE });
  host.addAgent("p", {
    status: "idle",
    metadata: { [GOAL_METADATA_KEY]: goalDoc({ noProgressCount: 2, obstruction: { reason: "no_progress", since: BASE - 500 } }) },
  });
  const engine = createEngine(host);
  try {
    await host.admitSend("p", "继续处理，按新要求执行", { messageId: "1438a8aa-bf6f-4a76-a731-3d5d2ba858e1", activeTurnBehavior: "queue" });
    assert.equal(await host.dispatchQueued("p"), true);
    await settle();
    await host.finishTurn("p", { kind: "completed" }, { assistantText: "好的，继续。" });
    await settle();
    const doc = host.goal("p");
    assert.equal(doc.noProgressCount, 0);
    assert.equal(doc.obstruction, undefined);
    assert.equal(doc.autoTurn, undefined);
  } finally { await engine.dispose(); }
});

test("S-01 阻碍恢复：答卡回合与真实用户同级清除 no_progress / turn_failed 可恢复阻碍并重置计数", async () => {
  for (const reason of ["no_progress", "turn_failed"] as const) {
    const host = new R57FakeHost({ start: BASE });
    host.addAgent("p", {
      status: "idle",
      metadata: { [GOAL_METADATA_KEY]: goalDoc({ noProgressCount: 2, obstruction: { reason, since: BASE - 500 } }) },
    });
    const engine = createEngine(host);
    try {
      await answerCardTurn(host, `recover-${reason}`, 1);
      const doc = host.goal("p");
      assert.equal(doc.noProgressCount ?? 0, 0, `${reason}: 答卡完成后无进展计数清零`);
      assert.equal(doc.obstruction, undefined, `${reason}: 答卡完成后清除可恢复阻碍`);
      assert.equal(doc.paused, undefined, "答卡不解除手动暂停");
    } finally { await engine.dispose(); }
  }
});

test("S-01 暂停保护：答卡不解除手动暂停，仍保持 paused 且不计无进展", async () => {
  const host = new R57FakeHost({ start: BASE });
  host.addAgent("p", { status: "idle", metadata: { [GOAL_METADATA_KEY]: goalDoc({ paused: true, noProgressCount: 1 }) } });
  const engine = createEngine(host);
  try {
    await answerCardTurn(host, "paused-card", 1);
    const doc = host.goal("p");
    assert.equal(doc.paused, true, "手动暂停只能由继续/显式恢复解除");
    assert.equal(doc.noProgressCount ?? 0, 0, "答卡回合仍不得累计无进展");
    assert.equal(doc.autoTurn, undefined);
  } finally { await engine.dispose(); }
});
