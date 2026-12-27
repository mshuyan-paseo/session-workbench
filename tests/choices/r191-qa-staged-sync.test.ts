import test from "node:test";
import assert from "node:assert/strict";
import {
  isPublicQaAwaitingCard,
  isTimelineChoiceQaActionable,
} from "../../client/choices/qa-staged-sync.ts";
import { CHOICES_METADATA_KEY, choiceCardPayloadSchema, choiceInputKey } from "../../shared/choices.ts";
import {
  QA_STAGED_METADATA_KEY,
  QA_STATE_METADATA_KEY,
  QA_TOPICS_METADATA_KEY,
  deriveReview,
  parseQaDocStrict,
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
const CHOICES_KEY = CHOICES_METADATA_KEY;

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

function publicDoc(params: {
  awaitingCardId?: string;
  bindingOnlyCardId?: string;
  callId?: string;
  archived?: boolean;
  expiresDelta?: number;
} = {}) {
  const T = NOW + 10;
  const pending = params.awaitingCardId !== undefined;
  const bindingCardId = params.awaitingCardId ?? params.bindingOnlyCardId;
  const topic: any = {
    topicId: "qa-1", seq: 1, title: "发布窗口", createdAt: NOW - 1000, updatedAt: T,
    settledAt: pending ? null : T, revision: 1, unreadAssistant: false,
    awaiting: pending ? { cardIds: [params.awaitingCardId!], expiresAt: T + (params.expiresDelta ?? 600_000) } : null,
    turnCount: 1, turnIds: ["turn-1"], lastAssistantTurnId: null,
    cardBindings: bindingCardId
      ? [{ cardId: bindingCardId, callId: params.callId ?? "call-1", turnId: "turn-1", attachedAt: T }]
      : [],
  };
  const doc: any = {
    version: 1, agentId: "a1", revision: 1, nextSeq: 1, archivedAt: params.archived ? T : null, updatedAt: T,
    review: { alertRevision: 1, pendingCount: 0, unreadCount: 0, actionableCount: 0, earliestExpiresAt: null, items: [] },
    topics: { "qa-1": topic },
  };
  doc.review = deriveReview(doc, T, 1);
  if (params.archived) doc.review = deriveReview(doc, T, 1);
  return doc;
}

test("R191 r2 正向证据: v3 只有公开 QA 活跃 awaiting 明确包含本卡 cardId 才可点击；staged/binding-only/过期/归档均不可点击", () => {
  const base = { metadata: null as Record<string, unknown> | null, agentId: "a1", inputKey: INPUT_KEY, state: "awaiting" as const, now: NOW + 20 };
  const choices = { version: 1, agentId: "a1", nextSeq: 2, archivedAt: null, updatedAt: NOW, cards: {} };
  const previewStaged = {
    [CHOICES_KEY]: choices,
    [QA_STAGED_METADATA_KEY]: stagedDoc([stagedDraft()]),
  };
  // staged 草稿存在只是“尚未公开”，缺失/为空也只是“不在公开等待态”；两者都不是可点击证据。
  assert.equal(isTimelineChoiceQaActionable({ ...base, metadata: previewStaged, resolved: false }), false);
  assert.equal(isTimelineChoiceQaActionable({ ...base, metadata: { [QA_STAGED_METADATA_KEY]: stagedDoc([]) }, resolved: false }), false);
  assert.equal(isTimelineChoiceQaActionable({ ...base, metadata: { ...previewStaged, [QA_STAGED_METADATA_KEY]: stagedDoc([stagedDraft("c-2")]) }, resolved: true, cardId: "c-1" }), false);

  // 唯一正向放行：公开 QA awaiting.cardIds 命中。正式卡按 cardId；纯预览可按 binding callId 或合法 staged 草稿映射候选 cardId。
  const committed = { ...previewStaged, [QA_TOPICS_METADATA_KEY]: publicDoc({ awaitingCardId: "c-1", callId: "call-1" }) };
  assert.equal(isTimelineChoiceQaActionable({ ...base, metadata: committed, resolved: true, cardId: "c-1" }), true);
  assert.equal(isTimelineChoiceQaActionable({ ...base, metadata: committed, resolved: false, callId: "call-1" }), true);
  assert.equal(isTimelineChoiceQaActionable({ ...base, metadata: committed, resolved: false }), true, "仅预览时可凭合法 staged 草稿 inputKey 映射到公开 awaiting cardId");
  assert.equal(isTimelineChoiceQaActionable({ ...base, metadata: { ...committed, [QA_STAGED_METADATA_KEY]: undefined }, resolved: false, callId: "call-1" }), true, "无 staged 时公开 cardBinding callId 仍能正向定位");

  // cardBindings 只用于定位，不在公开 awaiting 中绝不放行；other callId/cardId 不匹配也不放行。
  const bindingOnly = { ...previewStaged, [QA_TOPICS_METADATA_KEY]: publicDoc({ bindingOnlyCardId: "c-1", callId: "call-1" }) };
  assert.equal(isTimelineChoiceQaActionable({ ...base, metadata: bindingOnly, resolved: true, cardId: "c-1" }), false);
  assert.equal(isTimelineChoiceQaActionable({ ...base, metadata: bindingOnly, resolved: false, callId: "call-1" }), false);
  assert.equal(isTimelineChoiceQaActionable({ ...base, metadata: committed, resolved: true, cardId: "c-9" }), false);

  // 过期、归档：公开 awaiting 不再代表可行动等待态。
  assert.equal(isTimelineChoiceQaActionable({ ...base, metadata: committed, resolved: true, cardId: "c-1", now: NOW + 10 + 600_000 }), false);
  const archivedDoc = publicDoc({ awaitingCardId: "c-1", callId: "call-1", archived: true });
  assert.ok(parseQaDocStrict(archivedDoc, "a1"), "前提：归档公开文档本身仍是合法严格 QA 文档");
  assert.equal(isTimelineChoiceQaActionable({ ...base, metadata: { ...previewStaged, [QA_TOPICS_METADATA_KEY]: archivedDoc }, resolved: true, cardId: "c-1" }), false);
  assert.equal(isPublicQaAwaitingCard(parseQaDocStrict(archivedDoc, "a1"), "c-1", NOW + 20), false);
});

test("R191 r2 兼容与 fail-closed: 无 v3 文档的存量 legacy 卡照常可点击；v3 元数据损坏/错属/仅私有 state/无公开等待态一律不可点击", () => {
  const base = { metadata: null as Record<string, unknown> | null, agentId: "a1", inputKey: INPUT_KEY, state: "awaiting" as const, now: NOW + 20 };
  // 存量旧版 choices 卡：没有任何 v3 QA 文档键 → 保持可点击处理。
  assert.equal(isTimelineChoiceQaActionable({ ...base, metadata: {}, resolved: true, cardId: "c-1" }), true);
  assert.equal(isTimelineChoiceQaActionable({ ...base, metadata: { [CHOICES_KEY]: { version: 1, agentId: "a1", nextSeq: 2, archivedAt: null, updatedAt: NOW, cards: {} } }, resolved: true, cardId: "c-1" }), true);
  assert.equal(isTimelineChoiceQaActionable({ ...base, metadata: { "session-workbench-qa-answers": { version: 1, agentId: "a1", seq: 1, answers: {}, tombstones: {} } }, resolved: false }), true);
  assert.equal(isTimelineChoiceQaActionable({ ...base, metadata: null, resolved: false }), true);

  // 出现任意 v3 键即进入正向证据模式；无合法公开 awaiting 命中时全部 fail-closed 不可点击。
  for (const metadata of [
    { [QA_STAGED_METADATA_KEY]: stagedDoc([stagedDraft()]) },
    { [QA_STAGED_METADATA_KEY]: { ...stagedDoc([stagedDraft()]), drafts: [{ broken: true }] } },
    { [QA_STAGED_METADATA_KEY]: stagedDoc([stagedDraft()], { agentId: "other" }) },
    { [QA_STATE_METADATA_KEY]: { version: 1, agentId: "a1" } },
    { [QA_TOPICS_METADATA_KEY]: { broken: true } },
  ] as Array<Record<string, unknown>>) {
    assert.equal(isTimelineChoiceQaActionable({ ...base, metadata, resolved: true, cardId: "c-1" }), false);
  }
  // 错属公开文档即使内容看似命中也不放行。
  const wrongAgentPublic = { ...publicDoc({ awaitingCardId: "c-1", callId: "call-1" }), agentId: "other" };
  assert.equal(isTimelineChoiceQaActionable({ ...base, metadata: { [QA_TOPICS_METADATA_KEY]: wrongAgentPublic }, resolved: true, cardId: "c-1" }), false);
});

test("R191 F-01 v3+legacy 混合会话：未被 v3 接管且非 staged 的正式 legacy awaiting 卡照常可点，与胶囊 deriveLegacyQaEntries 严格同源", () => {
  const legacyCard = {
    cardId: "c-9",
    inputKey: INPUT_KEY,
    title: "旧版待确认单选卡",
    hint: "旧数据兼容",
    mode: "single",
    allowNote: false,
    groups: [],
    items: [{ id: "fast", label: "快速发布", defaultChecked: true }, { id: "safe", label: "稳妥发布" }],
    actions: [{ id: "confirm", label: "确认", kind: "primary", submitsSelections: true }],
    createdAt: NOW - 5000,
    expiresAt: NOW + 600_000,
    submission: null,
    resolved: null,
  };
  const v3UnreadDoc: any = {
    version: 1, agentId: "a1", revision: 2, nextSeq: 1, archivedAt: null, updatedAt: NOW + 10,
    review: { alertRevision: 1, pendingCount: 0, unreadCount: 0, actionableCount: 0, earliestExpiresAt: null, items: [] },
    topics: {
      "qa-1": {
        topicId: "qa-1", seq: 1, title: "v3 纯问答未读", createdAt: NOW - 1000, updatedAt: NOW + 10,
        settledAt: null, revision: 1, unreadAssistant: true, awaiting: null,
        turnCount: 1, turnIds: ["turn-1"], lastAssistantTurnId: "turn-1", cardBindings: [],
      },
    },
  };
  v3UnreadDoc.review = deriveReview(v3UnreadDoc, NOW + 10, 1);

  const mixedMetadata = {
    [QA_TOPICS_METADATA_KEY]: v3UnreadDoc,
    [CHOICES_KEY]: { version: 1, agentId: "a1", nextSeq: 10, archivedAt: null, updatedAt: NOW, cards: { "c-9": legacyCard } },
  };
  assert.equal(
    isTimelineChoiceQaActionable({
      metadata: mixedMetadata,
      agentId: "a1",
      inputKey: INPUT_KEY,
      callId: "legacy-call-9",
      state: "awaiting",
      cardId: "c-9",
      resolved: true,
      now: NOW + 20,
    }),
    true,
    "v3+legacy 混合会话里正式落盘且未被 v3 接管的 legacy awaiting 卡必须可点击",
  );

  // 若同一 cardId 已被 v3 cardBindings 接管（且不在 awaiting）或仍在 qa-staged 中，绝不能误当 legacy 放行
  const coveredByBinding = {
    ...mixedMetadata,
    [QA_TOPICS_METADATA_KEY]: publicDoc({ bindingOnlyCardId: "c-9", callId: "call-9" }),
  };
  assert.equal(
    isTimelineChoiceQaActionable({
      metadata: coveredByBinding,
      agentId: "a1",
      inputKey: INPUT_KEY,
      callId: "call-9",
      state: "awaiting",
      cardId: "c-9",
      resolved: true,
      now: NOW + 20,
    }),
    false,
    "已被 v3 cardBindings 覆盖的卡仍受 v3 正向等待闸门约束",
  );
  const stillStaged = {
    ...mixedMetadata,
    [QA_STAGED_METADATA_KEY]: stagedDoc([stagedDraft("c-9")]),
  };
  assert.equal(
    isTimelineChoiceQaActionable({
      metadata: stillStaged,
      agentId: "a1",
      inputKey: INPUT_KEY,
      callId: "call-9",
      state: "awaiting",
      cardId: "c-9",
      resolved: true,
      now: NOW + 20,
    }),
    false,
    "仍在合法 qa-staged 草稿中的卡绝不提前放行",
  );
});
