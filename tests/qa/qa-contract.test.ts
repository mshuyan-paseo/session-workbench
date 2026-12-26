import { test } from "node:test";
import assert from "node:assert/strict";
import {
  QA_LIMITS, QA_SCHEMA_VERSION, QA_TOPICS_METADATA_KEY, QA_STAGED_METADATA_KEY,
  newQaDoc, newStagedDoc, qaDocSchema, qaStagedDocSchema, projectQaReview, deriveReview,
  parseQaDocStrict, parseQaStagedDocStrict, normalizeQaTitle, deriveQaTitle,
  qaDocBytes, assertQaDocSize, assertStagedDocSize, qaFollowupMessageId, parseQaFollowupMessageId,
  type QaDoc, type QaTopic,
} from "../../shared/qa-contract.ts";
import { choiceInputKey, choiceCardInputSchema } from "../../shared/choices.ts";
import { validCardInput } from "./helpers.ts";

const NOW = 1_800_000_000_000;

function baseTopic(over: Partial<QaTopic> = {}): QaTopic {
  const seq = over.seq ?? 1;
  return {
    topicId: `qa-${seq}`,
    seq,
    title: "如何配置发布流程",
    createdAt: NOW,
    updatedAt: NOW,
    settledAt: null,
    revision: 1,
    unreadAssistant: true,
    awaiting: null,
    turnCount: 1,
    turnIds: ["t-1"],
    lastAssistantTurnId: "t-1",
    cardBindings: [],
    ...over,
  };
}

function makeDoc(topics: QaTopic[], alertRevision = 1, over: Partial<QaDoc> = {}): QaDoc {
  const draft: QaDoc = {
    version: 1,
    agentId: "a1",
    revision: 1,
    nextSeq: Math.max(0, ...topics.map(t => t.seq)),
    archivedAt: null,
    updatedAt: NOW,
    review: { alertRevision, pendingCount: 0, unreadCount: 0, actionableCount: 0, earliestExpiresAt: null, items: [] },
    topics: Object.fromEntries(topics.map(t => [t.topicId, t])),
    ...over,
  };
  draft.review = deriveReview(draft, NOW, alertRevision);
  return draft;
}

test("R145 contract: 新键/版本/限额与 newQaDoc/newStagedDoc 基线", () => {
  assert.equal(QA_TOPICS_METADATA_KEY, "session-workbench-qa");
  assert.equal(QA_STAGED_METADATA_KEY, "session-workbench-qa-staged");
  assert.equal(QA_SCHEMA_VERSION, 1);
  assert.equal(QA_LIMITS.maxMetadataBytes, 64 * 1024);
  assert.equal(QA_LIMITS.maxStagingBytes, 64 * 1024);
  assert.equal(QA_LIMITS.maxTopics, 40);
  assert.equal(QA_LIMITS.maxActiveTopics, 30);
  assert.equal(QA_LIMITS.maxProcessedTopics, 10);
  assert.equal(QA_LIMITS.maxMetaTurnRefsPerTopic, 8);
  assert.equal(QA_LIMITS.maxAwaitingCardsPerTopic, 8, "R145-r2 D9：与单回合 choices 暂存/成功上限统一为 8");
  const doc = newQaDoc("a1");
  assert.equal(qaDocSchema.safeParse(doc).success, true);
  assert.deepEqual(doc.review, { alertRevision: 0, pendingCount: 0, unreadCount: 0, actionableCount: 0, earliestExpiresAt: null, items: [] });
  const staged = newStagedDoc("a1");
  assert.equal(qaStagedDocSchema.safeParse(staged).success, true);
  assert.equal("review" in staged, false, "暂存文档不得含 review/计数/代际");
});

test("R145 contract: strict Zod 拒未知键/非法 topicId/错属/重复 awaiting/未读无指针", () => {
  const good = makeDoc([baseTopic()]);
  assert.equal(qaDocSchema.safeParse(good).success, true);
  assert.equal(qaDocSchema.safeParse({ ...good, extra: 1 }).success, false, "未知顶层键拒绝");
  assert.equal(parseQaDocStrict(good, "a2"), null, "错属文档整档不采信");
  assert.equal(qaDocSchema.safeParse({ ...good, version: 2 }).success, false);
  assert.equal(parseQaDocStrict({ ...good, agentId: "other" }, "a1"), null);
  assert.equal(parseQaDocStrict(good, "a1")?.agentId, "a1");
  const badKey = structuredClone(good) as any;
  Object.defineProperty(badKey.topics, "__proto__", { value: badKey.topics["qa-1"], enumerable: true, configurable: true, writable: true });
  assert.equal(parseQaDocStrict(badKey, "a1"), null);
  const dup = makeDoc([baseTopic({ awaiting: { cardIds: ["c-1", "c-1"], expiresAt: NOW + 1000 } })]);
  assert.equal(qaDocSchema.safeParse(dup).success, false);
  const noPointer = makeDoc([baseTopic({ unreadAssistant: true, lastAssistantTurnId: null })]);
  assert.equal(qaDocSchema.safeParse(noPointer).success, false);
  const mismatch = makeDoc([baseTopic()]) as any;
  mismatch.review.unreadCount = 0;
  mismatch.review.actionableCount = 0;
  mismatch.review.items = [];
  assert.equal(qaDocSchema.safeParse(mismatch).success, false, "review 必须与 topics/updatedAt 派生一致");
});

test("R145 contract: Proxy/抛错 getter/畸形对象 fail-closed 不抛异常", () => {
  const throwing = new Proxy({}, { get() { throw new Error("boom"); }, ownKeys() { throw new Error("boom"); } });
  assert.equal(parseQaDocStrict(throwing, "a1"), null);
  assert.equal(projectQaReview(throwing, "a1", NOW), null);
  const getter = { get version() { throw new Error("getter boom"); } };
  assert.equal(parseQaDocStrict(getter, "a1"), null);
  assert.equal(projectQaReview(null, "a1", NOW), null);
  assert.equal(projectQaReview("oops", "a1", NOW), null);
  const cyclic: any = { version: 1 };
  cyclic.self = cyclic;
  assert.equal(parseQaDocStrict(cyclic, "a1"), null);
});

test("R145 contract: projectQaReview 橙/蓝/同主题 pending+unread 只计橙、到期边界回落蓝", () => {
  const expires = NOW + 60_000;
  const orange = baseTopic({ seq: 1, topicId: "qa-1", awaiting: { cardIds: ["c-1"], expiresAt: expires }, unreadAssistant: true, updatedAt: NOW });
  const blue = baseTopic({ seq: 2, topicId: "qa-2", updatedAt: NOW + 1 });
  const doc = makeDoc([orange, blue], 5);
  const r = projectQaReview(doc, "a1", NOW);
  assert.ok(r);
  assert.equal(r!.pendingCount, 1);
  assert.equal(r!.unreadCount, 1);
  assert.equal(r!.actionableCount, 2);
  assert.equal(r!.earliestExpiresAt, expires);
  assert.equal(r!.alertRevision, 5);
  const atExpiry = projectQaReview(doc, "a1", expires);
  assert.equal(atExpiry!.pendingCount, 0, "now===expiresAt 视为到期");
  assert.equal(atExpiry!.unreadCount, 2, "pending+unread 主题到期回落蓝未读");
  assert.equal(atExpiry!.earliestExpiresAt, null);
  const archived = makeDoc([blue], 1, { archivedAt: NOW });
  assert.equal(projectQaReview(archived, "a1", NOW), null, "归档 fail-closed");
  const wrong = projectQaReview(doc, "a2", NOW);
  assert.equal(wrong, null, "错属 fail-closed");
});

test("R145 contract: deriveReview 输出 review.items 与计数；alertRevision 只沿用传入代际", () => {
  const expires = NOW + 10_000;
  const t1 = baseTopic({ seq: 1, topicId: "qa-1", awaiting: { cardIds: ["c-1"], expiresAt: expires }, unreadAssistant: true });
  const t2 = baseTopic({ seq: 2, topicId: "qa-2", unreadAssistant: true, updatedAt: NOW + 5 });
  const t3 = baseTopic({ seq: 3, topicId: "qa-3", unreadAssistant: false, lastAssistantTurnId: null, settledAt: NOW });
  const review = deriveReview(makeDoc([t1, t2, t3]), NOW, 9);
  assert.equal(review.alertRevision, 9);
  assert.equal(review.items.length, 2);
  assert.deepEqual(review.items[0], { topicId: "qa-1", unreadAssistant: true, awaitingExpiresAt: expires });
  assert.deepEqual(review.items[1], { topicId: "qa-2", unreadAssistant: true, awaitingExpiresAt: null });
  assert.equal(review.pendingCount, 1);
  assert.equal(review.unreadCount, 1);
});

test("R145 contract: 标题归一空白/48 code points 含省略号，markdown 图片链接目标不进入标题", () => {
  assert.equal(normalizeQaTitle("  发布   方案\n第二行  "), "发布 方案 第二行");
  assert.equal(Array.from(normalizeQaTitle("😀".repeat(60))).length, 48);
  assert.ok(normalizeQaTitle("😀".repeat(60)).endsWith("…"));
  assert.equal(deriveQaTitle("![截图](file:///C:/secret/a.png) 请确认发布方案 `x`"), "请确认发布方案 `x`");
  assert.equal(deriveQaTitle("[本地图](file:///tmp/a.png)"), "");
  assert.equal(deriveQaTitle("普通链接 [文档](https://example.com) 保留"), "普通链接 文档 保留");
});

test("R145 contract: 64KiB UTF-8 红线 assertQaDocSize/assertStagedDocSize 有界拒绝", () => {
  const doc = newQaDoc("a1");
  assert.equal(typeof qaDocBytes(doc), "number");
  assert.doesNotThrow(() => assertQaDocSize(doc));
  const huge: any = structuredClone(doc);
  huge.topics = {};
  huge.blob = "x".repeat(QA_LIMITS.maxMetadataBytes + 1);
  assert.throws(() => assertQaDocSize(huge), /64|上限|体积/);
  const hugeStaged: any = newStagedDoc("a1");
  hugeStaged.blob = "x".repeat(QA_LIMITS.maxStagingBytes + 1);
  assert.throws(() => assertStagedDocSize(hugeStaged), /64|上限|体积/);
});

test("R145 contract: staged draft 严格校验 inputKey 一致/重复 stageId/cardId", () => {
  const input = choiceCardInputSchema.parse(validCardInput());
  const clean = { ...input };
  delete (clean as any).topicId;
  delete (clean as any).shortTitle;
  const draft = {
    stageId: "qs-1", cardId: "c-1", turnId: "t-1", inputKey: choiceInputKey(input),
    shortTitle: "发布方案", createdAt: NOW, input: clean,
  };
  const doc = { version: 1, agentId: "a1", nextStageSeq: 1, updatedAt: NOW, drafts: [draft] };
  assert.equal(qaStagedDocSchema.safeParse(doc).success, true);
  assert.equal(qaStagedDocSchema.safeParse({ ...doc, drafts: [{ ...draft, inputKey: "tampered" }] }).success, false);
  assert.equal(qaStagedDocSchema.safeParse({ ...doc, drafts: [draft, { ...draft, cardId: "c-2" }] }).success, false);
  assert.equal(parseQaStagedDocStrict(doc, "other"), null);
});

test("R145 contract: 跟进 messageId 路由命名空间可确定性解析", () => {
  const id = qaFollowupMessageId("qa-7", "req-1234");
  assert.match(id, /^session-workbench:qa:follow:qa-7:/);
  assert.equal(parseQaFollowupMessageId(id), "qa-7");
  assert.equal(parseQaFollowupMessageId("session-workbench:choices:a1:c-1"), null);
  assert.equal(parseQaFollowupMessageId("session-workbench:qa:follow:bad"), null);
});
