import test from "node:test";
import assert from "node:assert/strict";
import { isTimelineChoiceStagedAwaitingCommit } from "../../client/choices/qa-staged-sync.ts";
import { CHOICES_METADATA_KEY, choiceCardPayloadSchema, choiceInputKey } from "../../shared/choices.ts";
import {
  QA_STAGED_METADATA_KEY,
  QA_TOPICS_METADATA_KEY,
  deriveReview,
} from "../../shared/qa-contract.ts";

const NOW = 1_800_000_000_000;
const INPUT = {
  title: "请确认今晚发布窗口",
  hint: "长提示只去问答面板",
  mode: "multi",
  allowNote: true,
  groups: [],
  items: [
    { id: "opt-a", label: "今晚 22:00 灰度" },
    { id: "opt-b", label: "明早 10:00 全量" },
  ],
  actions: [{ id: "confirm", label: "确认并提交", kind: "primary", submitsSelections: true }],
} as const;
const INPUT_KEY = choiceInputKey(INPUT as any);

function stagedDraft(cardId = "c-1", over: Record<string, unknown> = {}) {
  const clean = choiceCardPayloadSchema.parse(INPUT);
  return {
    stageId: "qs-1", cardId, turnId: "turn-1", inputKey: choiceInputKey(clean), createdAt: NOW - 100, input: clean,
    ...over,
  };
}

function stagedDoc(drafts: any[], over: Record<string, unknown> = {}) {
  return {
    version: 1, agentId: "a1", nextStageSeq: 1, updatedAt: NOW, drafts, marks: [], ...over,
  };
}

function publicDoc(params: { awaitingCardId?: string; bindingOnlyCardId?: string } = {}) {
  const T = NOW + 10;
  const pending = params.awaitingCardId !== undefined;
  const topic: any = {
    topicId: "qa-1", seq: 1, title: "发布窗口", createdAt: NOW - 1000, updatedAt: T,
    settledAt: pending ? null : T, revision: 1, unreadAssistant: false,
    awaiting: pending ? { cardIds: [params.awaitingCardId!], expiresAt: T + 600_000 } : null,
    turnCount: 1, turnIds: ["turn-1"], lastAssistantTurnId: null,
    cardBindings: params.awaitingCardId || params.bindingOnlyCardId
      ? [{ cardId: params.awaitingCardId ?? params.bindingOnlyCardId!, callId: "call-1", turnId: "turn-1", attachedAt: T }]
      : [],
  };
  const doc: any = {
    version: 1, agentId: "a1", revision: 1, nextSeq: 1, archivedAt: null, updatedAt: T,
    review: { alertRevision: 1, pendingCount: 0, unreadCount: 0, actionableCount: 0, earliestExpiresAt: null, items: [] },
    topics: { "qa-1": topic },
  };
  doc.review = deriveReview(doc, T, 1);
  return doc;
}

test("R191 同步判定: 真实 staged 预览/占号中间态返回等待，公开 QA 收录 awaiting 或 cardBindings 立即放行", () => {
  const base = { metadata: null as Record<string, unknown> | null, agentId: "a1", inputKey: INPUT_KEY, state: "awaiting" as const };
  // 真实 stageChoice 写盘：choices 只有 nextSeq 占号，无正式卡；公开 QA 尚未出现 → 按 inputKey 命中 staged 草稿。
  const previewMeta = {
    [CHOICES_METADATA_KEY]: { version: 1, agentId: "a1", nextSeq: 2, archivedAt: null, updatedAt: NOW, cards: {} },
    [QA_STAGED_METADATA_KEY]: stagedDoc([stagedDraft()]),
  };
  assert.equal(isTimelineChoiceStagedAwaitingCommit({ ...base, metadata: previewMeta, resolved: false }), true);

  // 即使 choices 卡已提前以 awaiting 出现，只要公开 QA 未收录该 cardId 仍是等待态。
  assert.equal(isTimelineChoiceStagedAwaitingCommit({ ...base, metadata: previewMeta, resolved: true, cardId: "c-1" }), true);

  // 原子提交后公开 QA awaiting 收录 → 立即放行；即便旧 staged 草稿清理延迟也不误藏。
  const committedAwaiting = {
    ...previewMeta,
    [QA_TOPICS_METADATA_KEY]: publicDoc({ awaitingCardId: "c-1" }),
  };
  assert.equal(isTimelineChoiceStagedAwaitingCommit({ ...base, metadata: committedAwaiting, resolved: true, cardId: "c-1" }), false);
  assert.equal(isTimelineChoiceStagedAwaitingCommit({ ...base, metadata: committedAwaiting, resolved: false }), false);

  // 已提交/已答后仅在 cardBindings 中收录，同样算已入栏公开 QA，不再显示等待占位。
  const committedBindingOnly = {
    ...previewMeta,
    [QA_TOPICS_METADATA_KEY]: publicDoc({ bindingOnlyCardId: "c-1" }),
  };
  assert.equal(isTimelineChoiceStagedAwaitingCommit({ ...base, metadata: committedBindingOnly, resolved: true, cardId: "c-1" }), false);
});

test("R191 同步判定: legacy/终态/错属/损坏/不匹配卡号绝不误隐藏", () => {
  const base = { metadata: null as Record<string, unknown> | null, agentId: "a1", inputKey: INPUT_KEY, state: "awaiting" as const };
  const staged = stagedDoc([stagedDraft()]);
  // Legacy：完全没有 qa-staged。
  assert.equal(isTimelineChoiceStagedAwaitingCommit({ ...base, metadata: {}, resolved: true, cardId: "c-1" }), false);
  // 损坏或归属不符的 staged fail-closed 为不隐藏。
  assert.equal(isTimelineChoiceStagedAwaitingCommit({ ...base, metadata: { [QA_STAGED_METADATA_KEY]: { ...staged, drafts: [{ broken: true }] } }, resolved: false }), false);
  assert.equal(isTimelineChoiceStagedAwaitingCommit({ ...base, metadata: { [QA_STAGED_METADATA_KEY]: stagedDoc([stagedDraft()], { agentId: "other" }) }, resolved: false }), false);
  // 正式卡已存在但卡号对不上当前草稿，或 inputKey 对不上预览。
  assert.equal(isTimelineChoiceStagedAwaitingCommit({ ...base, metadata: { [QA_STAGED_METADATA_KEY]: staged }, resolved: true, cardId: "c-9" }), false);
  assert.equal(isTimelineChoiceStagedAwaitingCommit({ ...base, metadata: { [QA_STAGED_METADATA_KEY]: staged }, resolved: false, inputKey: "other-input-key" }), false);
  // 仅 awaiting 才可能是等待入栏；终态与发送中绝不吞掉。
  for (const state of ["sending", "submitted", "send_failed", "resolved", "expired", "archived"] as const) {
    assert.equal(isTimelineChoiceStagedAwaitingCommit({ ...base, metadata: { [QA_STAGED_METADATA_KEY]: staged }, state, resolved: true, cardId: "c-1" }), false);
  }
  // 草稿全部清理完（正常 turn.after）不隐藏。
  assert.equal(isTimelineChoiceStagedAwaitingCommit({ ...base, metadata: { [QA_STAGED_METADATA_KEY]: stagedDoc([]) }, resolved: false }), false);
});
