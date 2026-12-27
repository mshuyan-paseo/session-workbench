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
