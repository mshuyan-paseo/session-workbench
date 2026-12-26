import { test } from "node:test";
import assert from "node:assert/strict";
import { advanceQaReadUpToSeq, deriveMultilineInputScroll, firstQaActionableEntry, maxQaEntrySeq, nextQaEntrySeq, projectQaCuratedStream, QA_MULTILINE_NATURAL_MAX_LINES, qaNewMessageDividerSeq, qaReadUpToSeq, withQaReadUpToSeq } from "../../shared/qa-stream.ts";
import { deriveReview, newQaDoc, type QaDoc, type QaTopic } from "../../shared/qa-contract.ts";

const NOW = 10_000;
function topic(seq: number, over: Partial<QaTopic> = {}): QaTopic {
  return { topicId: `qa-${seq}`, seq, title: `事项 ${seq}`, createdAt: seq, updatedAt: seq, settledAt: null, revision: 1, unreadAssistant: true, awaiting: null, turnCount: 1, turnIds: [`t-${seq}`], lastAssistantTurnId: `t-${seq}`, cardBindings: [], ...over };
}
function doc(topics: QaTopic[], over: Partial<QaDoc> = {}): QaDoc {
  const d: QaDoc = { ...newQaDoc("a1"), updatedAt: NOW, topics: Object.fromEntries(topics.map(t => [t.topicId, t])), ...over };
  d.review = deriveReview(d, d.updatedAt, d.review.alertRevision);
  return d;
}

test("R174 单流兼容：旧多主题 QaDoc 按 entrySeq（缺省 seq）时间正序无损投影；新入栏 entrySeq 严格单调，历史不丢", () => {
  const legacy = doc([
    topic(3, { title: "第三个" }), topic(1, { title: "最早" }), topic(2, { title: "第二" }),
  ]);
  assert.deepEqual(projectQaCuratedStream(legacy).map(e => [e.entrySeq, e.topic.title]), [[1, "最早"], [2, "第二"], [3, "第三个"]]);
  assert.equal(projectQaCuratedStream(legacy).length, 3, "旧版全部条目保留");
  assert.equal(maxQaEntrySeq(legacy), 3);
  assert.equal(nextQaEntrySeq(legacy), 4);
  const afterDelete = doc([topic(2, { entrySeq: 5, title: "后建" })], { nextSeq: 5, readUpToSeq: 4 });
  assert.equal(nextQaEntrySeq(afterDelete), 6, "即使历史被清理，entrySeq 仍只前进");
  assert.deepEqual(projectQaCuratedStream(afterDelete).map(e => e.entrySeq), [5]);
});

test("R172 已读游标 CRDT max：多端并发较小/较旧候选绝不回退；新 QaDoc 缺省为0且保持 review 汇总权威形状", () => {
  const legacy = doc([topic(1), topic(2)]);
  assert.equal(qaReadUpToSeq(legacy), 0);
  const advanced = withQaReadUpToSeq(legacy, 2);
  assert.equal(advanced.readUpToSeq, 2);
  assert.equal(withQaReadUpToSeq(advanced, 1).readUpToSeq, 2, "较旧端不得回拨");
  assert.equal(advanceQaReadUpToSeq(undefined, 3), 3);
  assert.equal(advanceQaReadUpToSeq(5, 3), 5);
  assert.deepEqual(advanced.review.items, legacy.review.items, "单流投影不破坏跨插件 review 汇总");
  assert.equal(advanced.review.pendingCount, legacy.review.pendingCount);
  assert.equal(advanced.review.unreadCount, legacy.review.unreadCount);
  assert.equal(advanced.review.earliestExpiresAt, legacy.review.earliestExpiresAt);
});

test("R172 首次定位目标：待处理卡与未读中更早者优先；全读返回 null 由页面落到底部；游标推进后分隔线消失", () => {
  const pending = topic(1, { awaiting: { cardIds: ["c-1"], expiresAt: NOW + 5000 }, updatedAt: NOW });
  const unread = topic(2);
  const pendingOnly = doc([pending, unread], { updatedAt: NOW });
  assert.deepEqual(firstQaActionableEntry(pendingOnly, NOW), { topicId: "qa-1", entrySeq: 1, kind: "pending" });
  assert.equal(qaNewMessageDividerSeq(pendingOnly, NOW), 1);
  const unreadFirst = doc([topic(1), topic(2, { awaiting: { cardIds: ["c-2"], expiresAt: NOW + 5000 }, updatedAt: NOW })], { updatedAt: NOW });
  assert.deepEqual(firstQaActionableEntry(unreadFirst, NOW), { topicId: "qa-1", entrySeq: 1, kind: "unread" });
  // R174 r3: per-entry unread is authoritative; once qa-1 is explicitly read, the next actionable is pending qa-2.
  const cursored = {
    ...unreadFirst,
    readUpToSeq: 1,
    topics: { ...unreadFirst.topics, "qa-1": { ...unreadFirst.topics["qa-1"]!, unreadAssistant: false, settledAt: NOW } },
  };
  assert.deepEqual(firstQaActionableEntry(cursored, NOW), { topicId: "qa-2", entrySeq: 2, kind: "pending" });
  const settled = doc([topic(1, { unreadAssistant: false, lastAssistantTurnId: null, settledAt: NOW })], { readUpToSeq: 1 });
  assert.equal(firstQaActionableEntry(settled, NOW), null);
  assert.equal(qaNewMessageDividerSeq(settled, NOW), null);
});

test("R173 多行输入滚动策略：≤12行关闭内部滚动自然撑高，>12行才启用有界内部滚动", () => {
  assert.equal(QA_MULTILINE_NATURAL_MAX_LINES, 12);
  assert.equal(deriveMultilineInputScroll("第一行\n第二行\n第三行", true).scrollEnabled, false);
  assert.equal(deriveMultilineInputScroll(Array(12).fill("一行").join("\n"), true).scrollEnabled, false, "恰好12行仍自然撑高");
  assert.equal(deriveMultilineInputScroll(Array(13).fill("一行").join("\n"), true).scrollEnabled, true, "13行启用有界内部滚动");
  assert.equal(deriveMultilineInputScroll("x".repeat(22 * 12), true).scrollEnabled, false, "自动折行到12行仍自然撑高");
  assert.equal(deriveMultilineInputScroll("x".repeat(22 * 13), true).scrollEnabled, true, "自动折行超过12行才内部滚动");
});
