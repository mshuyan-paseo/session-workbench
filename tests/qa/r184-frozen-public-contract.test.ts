import { test } from "node:test";
import assert from "node:assert/strict";
import { createQaHarness, validCardInput, userEntry, assistantEntry, toolEntry, markToolEntry } from "./helpers.ts";
import {
  QA_TOPICS_METADATA_KEY, QA_OUTBOX_METADATA_KEY, QA_LIMITS,
  deriveReview, parseQaDocStrict, projectQaReview, qaDocBytes,
} from "../../shared/qa-contract.ts";

const QA_STATE_METADATA_KEY = "session-workbench-qa-state";

/**
 * R184 amendment P0 contract oracle. Mirrors the STRICT CLOSED key whitelists of the two downstream plugins:
 *   remote-workspaces-sidebar/client/session-workbench-qa.ts (QA review projection)
 *   paseo-island-reporter/server/session-workbench-review.ts (island review projection)
 * Any additional own key at any level fails closed in both consumers; these arrays are intentionally hard-coded
 * independent of our Zod schemas so a future accidental public field leaks as a red test instead of a live regression.
 */
const RWS_PIR_DOC_KEYS = ["version", "agentId", "revision", "nextSeq", "archivedAt", "updatedAt", "review", "topics"] as const;
const RWS_PIR_TOPIC_KEYS = [
  "topicId", "seq", "title", "createdAt", "updatedAt", "settledAt", "revision", "unreadAssistant", "awaiting",
  "turnCount", "turnIds", "lastAssistantTurnId", "cardBindings",
] as const;
const RWS_PIR_REVIEW_KEYS = ["alertRevision", "pendingCount", "unreadCount", "actionableCount", "earliestExpiresAt", "items"] as const;
const RWS_PIR_REVIEW_ITEM_KEYS = ["topicId", "unreadAssistant", "awaitingExpiresAt"] as const;
const RWS_PIR_AWAITING_KEYS = ["cardIds", "expiresAt"] as const;
const RWS_PIR_BINDING_KEYS = ["cardId", "callId", "turnId", "attachedAt"] as const;
const PRIVATE_FIELDS = ["readUpToSeq", "entrySeq", "consumedUpToRoundSeq", "roundSeq", "outbox", "recovery", "payloadHash"] as const;

function exactKeys(value: unknown, allowed: readonly string[], where: string): Record<string, unknown> {
  assert.ok(value !== null && typeof value === "object" && !Array.isArray(value), `${where} must be a plain object`);
  const record = value as Record<string, unknown>;
  assert.deepEqual(Object.keys(record).sort(), [...allowed].sort(), `${where} must contain exactly the frozen ${allowed.length} keys`);
  return record;
}

function assertFrozenPublic(raw: unknown, label: string): void {
  const doc = exactKeys(raw, RWS_PIR_DOC_KEYS, `${label}: session-workbench-qa`);
  for (const key of PRIVATE_FIELDS) assert.equal(Object.hasOwn(doc, key), false, `${label}: private field ${key} leaked to public doc`);
  const review = exactKeys(doc.review, RWS_PIR_REVIEW_KEYS, `${label}: review`);
  assert.ok(Array.isArray(review.items), `${label}: review.items array`);
  for (const [index, item] of (review.items as unknown[]).entries()) exactKeys(item, RWS_PIR_REVIEW_ITEM_KEYS, `${label}: review.items[${index}]`);
  assert.ok(doc.topics !== null && typeof doc.topics === "object" && !Array.isArray(doc.topics), `${label}: topics object`);
  for (const [topicId, rawTopic] of Object.entries(doc.topics as Record<string, unknown>)) {
    const topic = exactKeys(rawTopic, RWS_PIR_TOPIC_KEYS, `${label}: topics[${topicId}]`);
    assert.equal(topic.topicId, topicId, `${label}: topic key/identity`);
    for (const key of PRIVATE_FIELDS) assert.equal(Object.hasOwn(topic, key), false, `${label}: ${topicId} leaked private field ${key}`);
    if (topic.awaiting !== null) {
      const awaiting = exactKeys(topic.awaiting, RWS_PIR_AWAITING_KEYS, `${label}: ${topicId}.awaiting`);
      assert.ok(Array.isArray(awaiting.cardIds), `${label}: awaiting.cardIds array`);
    }
    assert.ok(Array.isArray(topic.cardBindings), `${label}: cardBindings array`);
    for (const [index, binding] of (topic.cardBindings as unknown[]).entries()) {
      exactKeys(binding, RWS_PIR_BINDING_KEYS, `${label}: ${topicId}.cardBindings[${index}]`);
    }
  }
  // Both downstream validators are strict-parser-compatible: our own strict public parser/projection must agree, and
  // the serialized public object must fit the frozen 64 KiB cap.
  assert.ok(parseQaDocStrict(doc, "a1"), `${label}: public doc must pass strict clean parse`);
  assert.ok(qaDocBytes(doc) <= QA_LIMITS.maxMetadataBytes, `${label}: public bytes <=64KiB`);
}

async function commitCardTurn(h: Awaited<ReturnType<typeof createQaHarness>>, turnId: string, title: string) {
  const input = validCardInput({ title, shortTitle: "冻结契约发卡", mode: "single", items: [{ id: "a", label: "确认", defaultChecked: true }, { id: "b", label: "暂缓" }], actions: [{ id: "confirm", label: "确认", kind: "primary", submitsSelections: true }] });
  h.startTurn("a1", turnId);
  const staged = await h.requestChoices("a1", input);
  assert.equal(staged.ok, true, JSON.stringify(staged));
  h.endTurn("a1");
  const prev = h.paseo.timelineEntries.get("a1") ?? [];
  const base = prev.reduce((max, entry) => Math.max(max, entry.seqEnd ?? entry.seqStart), 0);
  h.paseo.setTimeline("a1", [
    ...prev,
    userEntry(turnId, base + 1, `${title}：请确认执行吗？`),
    toolEntry(turnId, base + 2, input, { callId: `call-${turnId}` }),
    assistantEntry(turnId, base + 3, `${title}的完整回答正文。`),
  ]);
  await h.turnAfter("a1", turnId);
  return { cardId: staged.cardId as string };
}

async function commitMarkTurn(h: Awaited<ReturnType<typeof createQaHarness>>, turnId: string, question: string, answer: string) {
  // R235：历史 mark_qa_topic 入栏正控代表长任务运行中（回答可能被后续输出刷走）的会话，补充真实运行态快照。
  h.paseo.ensure("a1").waitingOn = 1;
  h.startTurn("a1", turnId);
  const markInput = {};
  const marked = await h.requestMark("a1", markInput);
  assert.equal(marked.ok, true, JSON.stringify(marked));
  h.endTurn("a1");
  const prev = h.paseo.timelineEntries.get("a1") ?? [];
  const base = prev.reduce((max, entry) => Math.max(max, entry.seqEnd ?? entry.seqStart), 0);
  h.paseo.setTimeline("a1", [
    ...prev,
    userEntry(turnId, base + 1, question),
    markToolEntry(turnId, base + 2, markInput, { callId: `call-mark-${turnId}` }),
    assistantEntry(turnId, base + 3, answer),
  ]);
  await h.turnAfter("a1", turnId);
}

test("R184-p 冻结公开契约全写路径：发卡/标记问答/纯文字与卡片批量受理/标已读/同话题续轮/归档，每一步 session-workbench-qa 严格 8+13+6+3 键且内部状态只在 qa-state", async () => {
  let now = 2_530_000_000_000;
  const h = await createQaHarness({ now: () => now, queueRetryDelaysMs: [5, 5, 5] });
  try {
    const rawMeta = () => h.paseo.ensure("a1").metadata;
    const projection = (label: string) => {
      const meta = rawMeta();
      assertFrozenPublic(meta[QA_TOPICS_METADATA_KEY], label);
      const doc = meta[QA_TOPICS_METADATA_KEY] as any;
      const state = meta[QA_STATE_METADATA_KEY] as any;
      assert.ok(state && typeof state === "object", `${label}: private qa-state document exists`);
      assert.equal(state.agentId, "a1", `${label}: private state ownership`);
      assert.equal(meta[QA_OUTBOX_METADATA_KEY] ?? null, null, `${label}: interim outbox key must not be the persistence home`);
      assert.ok(Object.hasOwn(state, "outbox"), `${label}: outbox field belongs to private state`);
      // projectQaReview deliberately returns null for archived docs; active docs must project cleanly with zero invalid source.
      if (doc.archivedAt === null) assert.ok(projectQaReview(meta[QA_TOPICS_METADATA_KEY], "a1", now), `${label}: downstream review projection accepts clean public doc`);
      return { meta, doc, state };
    };

    // 1) 发卡：stageChoice + turn.after 原子提交公开主题/卡/归档。
    const { cardId } = await commitCardTurn(h, "t-contract-card", "冻结契约发卡");
    let cur = projection("发卡");
    assert.deepEqual(Object.keys(cur.doc.topics), ["qa-1"]);
    assert.equal(cur.state.topics["qa-1"]!.entrySeq, 1, "entrySeq isolated to private state");
    assert.equal(cur.state.topics["qa-1"]!.cardRounds?.[cardId], 1, "binding round isolated to private cardRounds");
    assert.deepEqual(Object.keys(cur.doc.topics["qa-1"]!.cardBindings[0]!).sort(), ["attachedAt", "callId", "cardId", "turnId"], "persisted public binding stays the frozen four keys");

    // 2) 标记问答：独立纯问答主题入栏。
    now += 1000;
    await commitMarkTurn(h, "t-contract-mark", "冻结契约标记问答的问题是什么？", "冻结契约完整回答 A。");
    cur = projection("标记问答");
    assert.deepEqual(Object.keys(cur.doc.topics), ["qa-1", "qa-2"]);
    assert.equal(cur.state.topics["qa-2"]!.entrySeq, 2);
    assert.equal(cur.doc.topics["qa-2"]!.unreadAssistant, true);

    // 3) 纯文字 cards:[] 批量受理：消费 qa-2 首轮并写 outbox/水位/游标到私有状态。
    now += 1000;
    const pureAccepted = await h.callControl({ agentId: "a1", action: "submit_batch", cards: [], text: "冻结契约纯文字追问与批注正文", consumeUnreadUpToSeq: 2 });
    assert.equal(pureAccepted.ok, true, JSON.stringify(pureAccepted));
    assert.equal(pureAccepted.delivery, "queued");
    cur = projection("纯文字批量受理");
    assert.equal(cur.state.readUpToSeq, 2, "curated cursor persisted only in private state");
    assert.equal(cur.state.topics["qa-2"]!.consumedUpToRoundSeq, 1, "round watermark persisted in private state");
    assert.equal(cur.state.outbox.jobs[0].status === "queued" || cur.state.outbox.jobs[0].status === "sent", true);
    assert.equal(cur.doc.topics["qa-2"]!.unreadAssistant, false);
    assert.equal(cur.meta["session-workbench-qa-outbox"], undefined, "no legacy/interim outbox key on fresh writes");

    // 4) 同话题续轮：主控携带签名 messageId 回复，自动入栏回同一 qa-2 且保留 entrySeq。
    now += 1000;
    h.startTurn("a1", "t-contract-continuation");
    h.paseo.setTimeline("a1", [
      ...(h.paseo.timelineEntries.get("a1") ?? []),
      userEntry("t-contract-continuation", 20, "冻结契约纯文字追问与批注正文", { messageId: pureAccepted.messageId, clientMessageId: pureAccepted.messageId }),
      assistantEntry("t-contract-continuation", 21, "冻结契约完整回答 B（同话题第二轮）。"),
    ]);
    h.endTurn("a1");
    await h.turnAfter("a1", "t-contract-continuation");
    cur = projection("同话题续轮");
    assert.deepEqual(cur.doc.topics["qa-2"]!.turnIds, ["t-contract-mark", "t-contract-continuation"]);
    assert.equal(cur.doc.topics["qa-2"]!.turnCount, 2);
    assert.equal(cur.doc.topics["qa-2"]!.unreadAssistant, true);
    assert.equal(cur.state.topics["qa-2"]!.entrySeq, 2, "continuation keeps private curated ordinal");
    assert.equal(cur.state.topics["qa-2"]!.consumedUpToRoundSeq, 1, "new round stays beyond explicit boundary until consumed");

    // 5) 标已读：推进第二轮水位并推进连续已读游标。
    now += 1000;
    const read = await h.callControl({ agentId: "a1", action: "mark_read", topicId: "qa-2", expectedRevision: cur.doc.topics["qa-2"]!.revision });
    assert.equal(read.ok, true, JSON.stringify(read));
    cur = projection("标已读");
    assert.equal(cur.state.topics["qa-2"]!.consumedUpToRoundSeq, 2);
    assert.equal(cur.state.readUpToSeq, 2);
    assert.equal(cur.doc.topics["qa-2"]!.unreadAssistant, false);

    // 6) 卡片批量提交：多卡场景只交本轮唯一卡，水位/卡轮次进私有状态，outbox 增为两个任务。
    now += 1000;
    const cardAccepted = await h.callControl({ agentId: "a1", action: "submit_batch", cards: [{ cardId, actionId: "confirm", selectedIds: ["a"] }] });
    assert.equal(cardAccepted.ok, true, JSON.stringify(cardAccepted));
    assert.equal(cardAccepted.delivery, "queued");
    cur = projection("卡片批量提交");
    assert.equal(cur.state.topics["qa-1"]!.consumedUpToRoundSeq, 1);
    assert.equal(cur.state.outbox.jobs.length, 2);
    assert.equal(cur.state.topics["qa-1"]!.cardRounds?.[cardId], 1, "private card round retained for rollback caps");
    assert.equal(cur.doc.topics["qa-1"]!.awaiting, null);
    const publicTopic = cur.doc.topics["qa-1"];
    assert.equal(Object.hasOwn(publicTopic, "entrySeq"), false);
    assert.equal(Object.hasOwn(publicTopic, "consumedUpToRoundSeq"), false);
    assert.equal(Object.hasOwn(publicTopic.cardBindings[0], "roundSeq"), false);

    // 7) 归档写路径：归档后公开/私有仍严格分离。
    now += 1000;
    await h.archiveAfter("a1");
    cur = projection("归档");
    assert.equal(typeof cur.doc.archivedAt, "number");
    assert.equal(cur.state.readUpToSeq, 2);
  } finally { await h.dispose(); }
});

test("R184-q v0.8.6 脏会话自愈：首次 get_topic 立即剥除公开 readUpToSeq/topic.entrySeq 并迁入 session-workbench-qa-state；零未知键且 review 投影恢复", async () => {
  let now = 2_540_000_000_000;
  const h = await createQaHarness({ now: () => now });
  try {
    const T = now + 500;
    // Exact v0.8.6 released layout: public doc carried its own readUpToSeq + per-topic entrySeq; no private state key.
    const dirty: any = {
      version: 1, agentId: "a1", revision: 4, nextSeq: 1, archivedAt: null, updatedAt: T, readUpToSeq: 9,
      topics: {
        "qa-1": {
          topicId: "qa-1", seq: 1, entrySeq: 9, title: "v0.8.6 老会话脏键自愈", createdAt: T - 10, updatedAt: T - 2,
          settledAt: null, revision: 1, unreadAssistant: true, awaiting: null, turnCount: 1, turnIds: ["t-legacy-dirty"],
          lastAssistantTurnId: "t-legacy-dirty", cardBindings: [],
        },
      },
      review: { alertRevision: 1, pendingCount: 0, unreadCount: 0, actionableCount: 0, earliestExpiresAt: null, items: [] },
    };
    dirty.review = deriveReview(dirty, T, 1);
    assert.ok(dirty.review.unreadCount === 1);
    const raw = h.paseo.ensure("a1").metadata;
    raw[QA_TOPICS_METADATA_KEY] = structuredClone(dirty);
    h.paseo.setTimeline("a1", [
      userEntry("t-legacy-dirty", 1, "v0.8.6 历史完整问题"),
      assistantEntry("t-legacy-dirty", 2, "V086-DIRTY-MIGRATION-MARKER 完整回答正文。"),
    ]);
    // Before heal the public doc is precisely the dirty case downstream would fail closed on.
    assert.equal((raw[QA_TOPICS_METADATA_KEY] as any).readUpToSeq, 9);
    assert.equal((raw[QA_TOPICS_METADATA_KEY] as any).topics["qa-1"].entrySeq, 9);
    assert.equal(raw[QA_STATE_METADATA_KEY], undefined);

    const got = await h.callControl({ agentId: "a1", action: "get_topic", topicId: "qa-1" });
    assert.equal(got.ok, true, JSON.stringify(got));
    assert.ok(JSON.stringify(got.rounds).includes("V086-DIRTY-MIGRATION-MARKER"), "old session content still readable on first load");
    const healed = h.paseo.ensure("a1").metadata;
    assertFrozenPublic(healed[QA_TOPICS_METADATA_KEY], "v0.8.6 首次加载自愈");
    assert.equal(Object.hasOwn(healed[QA_TOPICS_METADATA_KEY] as object, "readUpToSeq"), false, "dirty public readUpToSeq stripped");
    assert.equal(Object.hasOwn((healed[QA_TOPICS_METADATA_KEY] as any).topics["qa-1"], "entrySeq"), false, "dirty topic.entrySeq stripped");
    const state = healed[QA_STATE_METADATA_KEY] as any;
    assert.ok(state, "private state created on first load");
    assert.equal(state.readUpToSeq, 9, "legacy read cursor migrated into private state");
    assert.equal(state.topics["qa-1"].entrySeq, 9, "legacy entrySeq migrated into private state");
    assert.equal(state.outbox, null);
    const effective = projectQaReview(healed[QA_TOPICS_METADATA_KEY], "a1", now);
    assert.ok(effective, "RWS/PIR clean projection no longer invalid");
    assert.equal(effective.unreadCount, 1);
    assert.equal(effective.actionableCount, 1);
    // A second read is idempotent and writes nothing further.
    const writes = h.paseo.calls.setMetadata.length;
    const again = await h.callControl({ agentId: "a1", action: "get_topic", topicId: "qa-1" });
    assert.equal(again.ok, true);
    assert.equal(h.paseo.calls.setMetadata.length, writes, "clean session read has zero metadata writes");
    assertFrozenPublic(h.paseo.ensure("a1").metadata[QA_TOPICS_METADATA_KEY], "v0.8.6 自愈后复用");
  } finally { await h.dispose(); }
});
