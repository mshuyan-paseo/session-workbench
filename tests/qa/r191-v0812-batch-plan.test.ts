import { test } from "node:test";
import assert from "node:assert/strict";
import { planQaBatchSubmit, selectCardsForBatchSubmit, selectSupersedeCardIdsForBatchSubmit } from "../../client/qa/qa-focus-guards.ts";

/**
 * R191 → v0.8.12 Rule A pure selection plan (red baseline before production implementation).
 *  - bottom composer empty: v0.8.10 quick-confirm submits ALL filled cards (incl. default-checked / touched);
 *  - bottom composer has follow-up payload: submit only explicitly touched+filled cards; every other pending card
 *    is superseded by this send (never left behind, never fabricated as selected).
 */
const cards = [{ cardId: "c-1" }, { cardId: "c-2" }, { cardId: "c-3" }];
const draft = (o: { filled: boolean; touched: boolean }) => o;

test("V0812-PLAN-1 空底栏：默认勾选未触碰卡按 v0.8.10 一键确认；有 filled 时即使另有一张被触碰，也提交全部 filled", () => {
  const drafts = { "c-1": draft({ filled: true, touched: false }), "c-2": draft({ filled: false, touched: false }) };
  const plan = planQaBatchSubmit(cards.slice(0, 2), drafts, false);
  assert.deepEqual(plan.submitCards.map(c => c.cardId), ["c-1"]);
  assert.deepEqual(plan.supersedeCardIds, ["c-2"], "未填写的卡不留在面板导致不回主/胶囊不消失");

  const drafts2 = { "c-1": draft({ filled: true, touched: true }), "c-2": draft({ filled: true, touched: false }) };
  const plan2 = planQaBatchSubmit(cards.slice(0, 2), drafts2, false);
  assert.deepEqual(plan2.submitCards.map(c => c.cardId), ["c-1", "c-2"], "空底栏仍快捷提交全部 filled===true 的卡片");
  assert.deepEqual(plan2.supersedeCardIds, []);
});

test("V0812-PLAN-2 有底栏追问载荷：未触碰默认卡绝不进 submitCards，而是进入 supersedeCardIds", () => {
  const drafts = { "c-1": draft({ filled: true, touched: false }) };
  const plan = planQaBatchSubmit(cards.slice(0, 1), drafts, true);
  assert.deepEqual(plan.submitCards, []);
  assert.deepEqual(plan.supersedeCardIds, ["c-1"]);
  assert.deepEqual(selectCardsForBatchSubmit(cards.slice(0, 1), drafts, true), []);
  assert.deepEqual(selectSupersedeCardIdsForBatchSubmit(cards.slice(0, 1), drafts, true), ["c-1"]);
});

test("V0812-PLAN-3 有载荷：显式触碰且已填的卡提交；未触碰默认卡、未填必填卡、触碰后清空的卡全部随本单收口", () => {
  const drafts = {
    "c-1": draft({ filled: true, touched: true }),
    "c-2": draft({ filled: true, touched: false }),
    "c-3": draft({ filled: false, touched: true }),
  };
  const plan = planQaBatchSubmit(cards, drafts, true);
  assert.deepEqual(plan.submitCards.map(c => c.cardId), ["c-1"]);
  assert.deepEqual(plan.supersedeCardIds, ["c-2", "c-3"]);
});

test("V0812-PLAN-4 无任何 filled 且空底栏：send 禁用（计划为空）", () => {
  const drafts = { "c-1": draft({ filled: false, touched: true }), "c-2": draft({ filled: false, touched: false }) };
  const plan = planQaBatchSubmit(cards.slice(0, 2), drafts, false);
  assert.deepEqual(plan.submitCards, []);
  assert.deepEqual(plan.supersedeCardIds, ["c-1", "c-2"]);
  // 客户端 sendDisabled 由 filledPending===0 && !hasComposerPayload 把门，此计划不会触发发送。
  assert.equal(selectCardsForBatchSubmit(cards.slice(0, 2), drafts, false).length, 0);
});

test("V0812-PLAN-5 F-03 权威不可收口：已有 send_failed/未送达 submission 的卡绝不当 superseded；清空选择后只发追问必须留卡待重试，已填且触碰的失败卡进入真实重试", () => {
  const failed = { delivery: "failed", sendFailed: true, messageId: "old-failed", submittedAt: 1, action: "confirm", selectedIds: ["opt-a"] };
  const live = [
    { cardId: "c-1", submission: null },
    { cardId: "c-2", submission: failed },
    { cardId: "c-3", submission: null },
  ];
  const clearedThenFollowup = {
    "c-1": draft({ filled: true, touched: false }),
    "c-2": draft({ filled: false, touched: true }),
    "c-3": draft({ filled: true, touched: true }),
  };
  const plan = planQaBatchSubmit(live, clearedThenFollowup, true);
  assert.deepEqual(plan.submitCards.map(c => c.cardId), ["c-3"], "仅显式触碰且已填的正常卡真实提交");
  assert.deepEqual(plan.supersedeCardIds, ["c-1"], "失败卡 c-2 已有未送达 submission，绝不能被当作未触碰默认卡收口");
  assert.equal(plan.supersedeCardIds.includes("c-2"), false);

  const retryPlan = planQaBatchSubmit(live, { ...clearedThenFollowup, "c-2": draft({ filled: true, touched: true }) }, true);
  assert.deepEqual(retryPlan.submitCards.map(c => c.cardId), ["c-2", "c-3"], "已填且显式触碰的失败卡必须留在提交集合重试");
  assert.equal(retryPlan.supersedeCardIds.includes("c-2"), false);

  const emptyBottom = planQaBatchSubmit(live, {
    "c-1": draft({ filled: false, touched: false }),
    "c-2": draft({ filled: false, touched: true }),
    "c-3": draft({ filled: false, touched: true }),
  }, false);
  assert.deepEqual(emptyBottom.submitCards, [], "空底栏不自动重试未填的失败卡");
  assert.deepEqual(emptyBottom.supersedeCardIds, ["c-1", "c-3"], "未填普通卡行为暂缓保持现状；但失败卡 c-2 绝不得进入任何 supersede 路径");
  assert.equal(emptyBottom.supersedeCardIds.includes("c-2"), false);
});
