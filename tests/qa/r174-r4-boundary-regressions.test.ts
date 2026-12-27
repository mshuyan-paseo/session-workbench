import { test } from "node:test";
import assert from "node:assert/strict";
import { createQaHarness, sleep } from "./helpers.ts";
import {
  CHOICES_METADATA_KEY, buildChoiceBatchSubmitMessage, choiceBatchSubmitMessageId, choiceSubmitMessageId,
  type ChoicesDoc, type ChoiceSubmission, type StoredChoiceCard,
} from "../../shared/choices.ts";
import { QA_TOPICS_METADATA_KEY, deriveReview, parseQaDocStrict, type QaDoc, type QaTopic } from "../../shared/qa-contract.ts";

/**
 * R174 r4 surgical boundary audit (company-laptop 89dcd2ec re-review of f2ed6d18):
 *  #1 stale late-success from a timed-out attempt must never overwrite a newer edited attempt/runtime or fire old QA hooks.
 *  #2 any retry/orphan recovery REUSING an existing messageId must reuse the original persisted submittedAt -> byte-identical text
 *     (single card failed retry, multi-card batch failed retry, and orphan delivery:"pending" deterministic recovery).
 *  #4 legacy choices.submit failed card edited retry follows exactly the same rule as submitBatch: changed triple -> new
 *     messageId + new submittedAt + new payload; same triple -> old messageId + old submittedAt (byte-identical).
 */

const NOW0 = 2_420_000_000_000;
const TTL = 600_000;

function card(id: string, over: Partial<StoredChoiceCard> = {}): StoredChoiceCard {
  return {
    cardId: id, inputKey: `r174-r4-${id}`, title: `卡片 ${id}`, hint: "请确认", mode: "multi", allowNote: true,
    groups: [], items: [{ id: "a", label: "选项 A" }, { id: "b", label: "选项 B" }],
    actions: [
      { id: "confirm", label: "确认", kind: "primary", submitsSelections: true },
      { id: "revise_only", label: "暂不定稿，按备注修改", kind: "secondary", submitsSelections: false },
    ],
    createdAt: NOW0, expiresAt: NOW0 + TTL, submission: null, resolved: null, ...over,
  } as StoredChoiceCard;
}

function topic(seq: number, over: Partial<QaTopic> = {}): QaTopic {
  return {
    topicId: `qa-${seq}`, seq, entrySeq: seq, title: `事项 ${seq}`, createdAt: NOW0 + seq, updatedAt: NOW0 + seq * 10,
    settledAt: null, revision: 1, unreadAssistant: false, awaiting: null, turnCount: 1, turnIds: [`t-${seq}`],
    lastAssistantTurnId: `t-${seq}`, cardBindings: [], ...over,
  };
}

function seed(h: Awaited<ReturnType<typeof createQaHarness>>, topics: QaTopic[], cards: StoredChoiceCard[], readUpToSeq?: number) {
  const T = NOW0 + 1000;
  const doc: QaDoc = {
    version: 1, agentId: "a1", revision: 1, nextSeq: Math.max(0, ...topics.map(t => t.seq)),
    ...(readUpToSeq !== undefined ? { readUpToSeq } : {}), archivedAt: null, updatedAt: T,
    review: { alertRevision: 1, pendingCount: 0, unreadCount: 0, actionableCount: 0, earliestExpiresAt: null, items: [] },
    topics: Object.fromEntries(topics.map(t => [t.topicId, t])),
  };
  doc.review = deriveReview(doc, T, 1);
  const choices: ChoicesDoc = {
    version: 1, agentId: "a1", nextSeq: cards.length + 1, archivedAt: null, updatedAt: T,
    cards: Object.fromEntries(cards.map(c => [c.cardId, c])),
  };
  const meta = h.paseo.ensure("a1").metadata;
  meta[QA_TOPICS_METADATA_KEY] = doc;
  meta[CHOICES_METADATA_KEY] = choices;
  return { doc, choices };
}

function readState(h: Awaited<ReturnType<typeof createQaHarness>>) {
  const meta = h.paseo.metadataOf("a1");
  return {
    qa: parseQaDocStrict(meta[QA_TOPICS_METADATA_KEY], "a1")!,
    choices: structuredClone(meta[CHOICES_METADATA_KEY] as ChoicesDoc),
  };
}

function batchScenario() {
  const expiresAt = NOW0 + TTL;
  const topics: QaTopic[] = [
    topic(1, { title: "前置纯问答", unreadAssistant: true }),
    topic(2, { title: "迟到隔离事项", unreadAssistant: true, awaiting: { cardIds: ["c-1", "c-2"], expiresAt }, cardBindings: [
      { cardId: "c-1", callId: "call-c-1", turnId: "t-2", attachedAt: NOW0 },
      { cardId: "c-2", callId: "call-c-2", turnId: "t-2", attachedAt: NOW0 },
    ] }),
  ];
  return { topics, cards: [card("c-1", { title: "卡片一" }), card("c-2", { title: "卡片二" })] };
}

test("R174-r4 #1 旧超时迟到成功绝不覆写新编辑 attempt：不写回旧 runtime、不改新 pending 卡、不调用旧 QA 消费 hooks", async () => {
  let now = NOW0;
  // Long enough that after the OLD attempt times out, the NEW attempt is still genuinely in-flight while we
  // release the old transport; then we explicitly reject the new one before its own timeout.
  const h = await createQaHarness({ now: () => now, choiceSendTimeoutMs: 150 });
  try {
    const { topics, cards } = batchScenario();
    seed(h, topics, cards, 0);
    now += 100;
    let call = 0;
    let releaseOld: (() => void) | undefined;
    let rejectNew: ((error: Error) => void) | undefined;
    h.paseo.setSendImpl(() => {
      call += 1;
      return new Promise<void>((resolve, reject) => {
        if (call === 1) releaseOld = resolve;
        else if (call === 2) rejectNew = reject;
        else resolve();
      });
    });
    const oldPayload = { agentId: "a1", action: "submit_batch", cards: [{ cardId: "c-1", actionId: "confirm", selectedIds: ["a"], note: "旧尝试-已超时" }] };
    const first = await h.callControl(oldPayload);
    assert.equal(first.ok, false, `old attempt times out first: ${JSON.stringify(first)}`);
    assert.equal(first.code, "SEND_FAILED");
    assert.equal(h.paseo.calls.send.length, 1);
    const oldMessageId = h.paseo.calls.send[0]!.messageId;
    const oldText = h.paseo.calls.send[0]!.text;
    assert.ok(oldText.includes("旧尝试-已超时"));
    const failedOld = readState(h);
    assert.equal(failedOld.choices.cards["c-1"]!.submission!.messageId, oldMessageId);
    assert.equal(failedOld.choices.cards["c-1"]!.submission!.delivery, "failed");
    assert.deepEqual(failedOld.qa.topics["qa-2"]!.awaiting!.cardIds, ["c-1", "c-2"]);

    // User edits the failed card and submits a NEW attempt while the old transport is still unresolved.
    now += 200;
    const newPayload = { agentId: "a1", action: "submit_batch", cards: [{ cardId: "c-1", actionId: "confirm", selectedIds: ["a"], note: "新编辑-独立尝试" }] };
    const secondPromise = h.callControl(newPayload);
    for (let i = 0; i < 50 && h.paseo.calls.send.length < 2; i += 1) await sleep(2);
    assert.equal(h.paseo.calls.send.length, 2, "new edited attempt reached host send");
    const newMessageId = h.paseo.calls.send[1]!.messageId;
    assert.notEqual(newMessageId, oldMessageId, "edited attempt has a new messageId");
    assert.ok(h.paseo.calls.send[1]!.text.includes("新编辑-独立尝试"));
    const pendingNew = readState(h);
    assert.equal(pendingNew.choices.cards["c-1"]!.submission!.messageId, newMessageId);
    assert.equal(pendingNew.choices.cards["c-1"]!.submission!.note, "新编辑-独立尝试");
    assert.equal(pendingNew.choices.cards["c-1"]!.submission!.delivery, "pending");

    // The OLD transport finally resolves successfully. It must be a complete no-op: newer attempt owns runtime/persistence.
    releaseOld?.();
    await sleep(55);
    const afterOldLate = readState(h);
    assert.equal(h.paseo.calls.send.length, 2, "stale late success never sends or retries anything");
    assert.equal(afterOldLate.choices.cards["c-1"]!.submission!.messageId, newMessageId, "stale old success must not overwrite new card attempt");
    assert.equal(afterOldLate.choices.cards["c-1"]!.submission!.note, "新编辑-独立尝试");
    assert.equal(afterOldLate.choices.cards["c-1"]!.submission!.delivery, "pending", "new attempt remains pending until its own transport settles");
    assert.equal(afterOldLate.choices.cards["c-1"]!.submission!.sendFailed, false);
    assert.deepEqual(afterOldLate.qa.topics["qa-2"]!.awaiting!.cardIds, ["c-1", "c-2"], "old QA hooks were NOT fired: qa-2 still awaits c-1/c-2");
    assert.equal(afterOldLate.qa.topics["qa-2"]!.unreadAssistant, true);
    assert.equal(afterOldLate.qa.topics["qa-2"]!.settledAt, null);
    assert.ok(afterOldLate.qa.review.items.some(item => item.topicId === "qa-2"), "review still surfaces qa-2 pending");

    // The new attempt itself then fails; no stale callback may have consumed QA in the meantime.
    rejectNew?.(new Error("新尝试宿主拒绝"));
    const second = await secondPromise;
    assert.equal(second.ok, false, JSON.stringify(second));
    assert.equal(second.code, "SEND_FAILED");
    await sleep(30);
    const afterNewFailed = readState(h);
    assert.equal(h.paseo.calls.send.length, 2);
    assert.equal(afterNewFailed.choices.cards["c-1"]!.submission!.messageId, newMessageId);
    assert.equal(afterNewFailed.choices.cards["c-1"]!.submission!.delivery, "failed");
    assert.equal(afterNewFailed.choices.cards["c-1"]!.submission!.sendFailed, true);
    assert.equal(afterNewFailed.choices.cards["c-1"]!.submission!.note, "新编辑-独立尝试");
    assert.deepEqual(afterNewFailed.qa.topics["qa-2"]!.awaiting!.cardIds, ["c-1", "c-2"], "new attempt failure keeps QA pending intact");
    assert.equal(afterNewFailed.qa.topics["qa-2"]!.unreadAssistant, true);
    assert.equal(afterNewFailed.qa.topics["qa-2"]!.settledAt, null);
    assert.equal(afterNewFailed.qa.topics["qa-1"]!.unreadAssistant, true, "old cursor consumption also never fired");
    assert.ok(afterNewFailed.qa.review.items.some(item => item.topicId === "qa-2"));
  } finally { await h.dispose(); }
});

test("R174-r4 #2a 单卡同内容失败重试：复用旧 messageId 且复用原 submittedAt，宿主正文逐字节一致", async () => {
  let now = NOW0;
  const h = await createQaHarness({ now: () => now });
  try {
    const expiresAt = NOW0 + TTL;
    const topics = [topic(2, { title: "单卡同文重试", unreadAssistant: true, awaiting: { cardIds: ["c-1"], expiresAt }, cardBindings: [{ cardId: "c-1", callId: "call-c-1", turnId: "t-2", attachedAt: NOW0 }] })];
    seed(h, topics, [card("c-1")], 0);
    now += 100;
    h.paseo.failNextSend("首次确定失败");
    const failed = await h.choices.submitForQa(h.paseo.api as any, "a1", "c-1", "confirm", ["a"], "同内容说明", {});
    assert.equal(failed.state, "send_failed");
    assert.equal(h.paseo.calls.send.length, 1);
    const firstSend = { ...h.paseo.calls.send[0]! };
    const oldSubmittedAt = readState(h).choices.cards["c-1"]!.submission!.submittedAt;
    assert.equal(oldSubmittedAt, readState(h).choices.cards["c-1"]!.submission!.submittedAt);
    // Much later retry with the SAME triple: messageId AND submittedAt AND full host text stay identical byte-for-byte.
    await sleep(12);
    now += 600;
    const retried = await h.choices.submitForQa(h.paseo.api as any, "a1", "c-1", "confirm", ["a"], "同内容说明", {});
    assert.equal(retried.state, "submitted");
    assert.equal(h.paseo.calls.send.length, 2);
    const secondSend = h.paseo.calls.send[1]!;
    assert.equal(secondSend.messageId, firstSend.messageId, "same triple reuses old messageId");
    assert.equal(secondSend.text, firstSend.text, "same messageId MUST send byte-identical text");
    assert.equal(readState(h).choices.cards["c-1"]!.submission!.submittedAt, oldSubmittedAt, "persisted submittedAt reused, not refreshed");
  } finally { await h.dispose(); }
});

test("R174-r4 #2b 多卡批量同内容失败重试：messageIdSame === true 且 textByteIdentical === true，持久化 submittedAt 全批保持原值", async () => {
  let now = NOW0;
  const h = await createQaHarness({ now: () => now });
  try {
    const { topics, cards } = batchScenario();
    seed(h, topics, cards, 0);
    now += 100;
    h.paseo.failNextSend("首次批量失败");
    const payload = {
      agentId: "a1", action: "submit_batch",
      cards: [
        { cardId: "c-1", actionId: "confirm", selectedIds: ["a"], note: "同内容一" },
        { cardId: "c-2", actionId: "confirm", selectedIds: ["b"], note: "同内容二" },
      ],
      text: "同内容补充正文", consumeUnreadUpToSeq: 1,
    };
    const failed = await h.callControl(payload);
    assert.equal(failed.ok, false, JSON.stringify(failed));
    assert.equal(h.paseo.calls.send.length, 1);
    const firstSend = { ...h.paseo.calls.send[0]! };
    const oldSubmittedAt1 = readState(h).choices.cards["c-1"]!.submission!.submittedAt;
    const oldSubmittedAt2 = readState(h).choices.cards["c-2"]!.submission!.submittedAt;
    assert.equal(oldSubmittedAt1, oldSubmittedAt2);
    await sleep(12);
    now += 777;
    const retried = await h.callControl(payload);
    assert.equal(retried.ok, true, JSON.stringify(retried));
    assert.equal(h.paseo.calls.send.length, 2);
    const secondSend = h.paseo.calls.send[1]!;
    const after = readState(h);
    assert.equal(secondSend.messageId, firstSend.messageId, "same payload retry reuses deterministic messageId");
    assert.equal(secondSend.text, firstSend.text, "same messageId MUST reuse original submittedAt => byte-identical fenced blocks and full text");
    assert.equal(after.choices.cards["c-1"]!.submission!.submittedAt, oldSubmittedAt1);
    assert.equal(after.choices.cards["c-2"]!.submission!.submittedAt, oldSubmittedAt2);
    assert.equal(after.choices.cards["c-1"]!.submission!.delivery, "sent");
    assert.equal(after.choices.cards["c-2"]!.submission!.delivery, "sent");
    assert.equal(after.choices.cards["c-1"]!.submission!.messageId, firstSend.messageId);
  } finally { await h.dispose(); }
});

test("R174-r4 #2c 孤儿 delivery:pending 同内容恢复：新进程无内存 runtime，仍复用原 messageId + 原 submittedAt，重发正文逐字节等于原尝试", async () => {
  let now = NOW0;
  const h = await createQaHarness({ now: () => now });
  try {
    const { topics, cards } = batchScenario();
    const text = "孤儿同文恢复正文";
    const entries = [
      { cardId: "c-1", actionId: "confirm", selectedIds: ["a"], note: "孤儿一" },
      { cardId: "c-2", actionId: "confirm", selectedIds: ["b"], note: "孤儿二" },
    ];
    const orphanMessageId = choiceBatchSubmitMessageId("a1", entries, text, "qa-1");
    const oldSubmittedAt = NOW0 - 12_345;
    const submissions: ChoiceSubmission[] = entries.map(entry => ({
      action: entry.actionId, selectedIds: [...entry.selectedIds], note: entry.note, messageId: orphanMessageId,
      submittedAt: oldSubmittedAt, delivery: "pending", sendFailed: false,
    }));
    const orphanCards = cards.map((c, index) => ({ ...c, submission: submissions[index]! }));
    const { topics: seededTopics } = batchScenario();
    const seeded = seed(h, seededTopics, orphanCards, 0);
    const expectedOriginalText = buildChoiceBatchSubmitMessage(
      orphanCards.map((c, index) => ({ card: { ...c, submission: null }, submission: submissions[index]! })),
      text,
    );
    assert.ok(seeded.choices.cards["c-1"]!.submission!.delivery === "pending");
    now += 900;
    // Fresh harness runtime has no inFlight/runtime for this orphan; same payload must recover deterministically.
    const recovered = await h.callControl({ agentId: "a1", action: "submit_batch", cards: entries, text });
    assert.equal(recovered.ok, true, JSON.stringify(recovered));
    assert.equal(h.paseo.calls.send.length, 1, "orphan recovery sends once");
    const send = h.paseo.calls.send[0]!;
    assert.equal(send.messageId, orphanMessageId, "existing deterministic messageId reused on same-content orphan recovery");
    assert.equal(send.text, expectedOriginalText, "reused messageId MUST send byte-identical original text (old submittedAt, not recovery time)");
    const after = readState(h);
    assert.equal(after.choices.cards["c-1"]!.submission!.submittedAt, oldSubmittedAt);
    assert.equal(after.choices.cards["c-2"]!.submission!.submittedAt, oldSubmittedAt);
    assert.equal(after.choices.cards["c-1"]!.submission!.delivery, "sent");
    assert.equal(after.choices.cards["c-2"]!.submission!.delivery, "sent");
  } finally { await h.dispose(); }
});

test("R174-r4 #4 legacy choices.submit send_failed 编辑：改 action/selectedIds/note 生成全新 messageId+新 submittedAt 并发新载荷；完全相同载荷重试仍旧 id+旧时间字节一致", async () => {
  let now = NOW0;
  const h = await createQaHarness({ now: () => now });
  try {
    seed(h, [], [card("c-1", { title: "旧版待确认卡" })], 0);
    now += 100;
    h.paseo.failNextSend("旧卡首次确定失败");
    const failed = await h.choices.submitForQa(h.paseo.api as any, "a1", "c-1", "confirm", ["a"], "旧备注", {});
    assert.equal(failed.state, "send_failed");
    assert.equal(h.paseo.calls.send.length, 1);
    const oldSend = { ...h.paseo.calls.send[0]! };
    const oldSubmission = readState(h).choices.cards["c-1"]!.submission!;
    assert.equal(oldSubmission.messageId, choiceSubmitMessageId("a1", "c-1"));
    const originalSubmittedAt = oldSubmission.submittedAt;
    assert.ok(oldSend.text.includes('"action":"confirm"') && oldSend.text.includes('"note":"旧备注"'));

    // Same triple retry (control): old messageId + old submittedAt + byte-identical text even after time advances.
    await sleep(12);
    now += 250;
    h.paseo.failNextSend("同内容重试仍失败");
    const sameRetry = await h.choices.submitForQa(h.paseo.api as any, "a1", "c-1", "confirm", ["a"], "旧备注", {});
    assert.equal(sameRetry.state, "send_failed");
    assert.equal(h.paseo.calls.send.length, 2);
    assert.equal(h.paseo.calls.send[1]!.messageId, oldSend.messageId, "same triple reuses old messageId");
    assert.equal(h.paseo.calls.send[1]!.text, oldSend.text, "same triple resends byte-identical old text");
    assert.equal(readState(h).choices.cards["c-1"]!.submission!.submittedAt, oldSubmission.submittedAt);
    assert.equal((readState(h).choices.cards["c-1"]!.submission as any).delivery, "failed");

    // Edit: switch to business secondary, different option/selection and note. Must be a brand-new attempt with new payload.
    await sleep(12);
    now += 500;
    const editedAtStart = Date.now();
    const edited = await h.choices.submitForQa(h.paseo.api as any, "a1", "c-1", "revise_only", ["b"], "新备注", {});
    const editedAtEnd = Date.now();
    assert.equal(edited.state, "submitted", JSON.stringify(edited));
    assert.equal(h.paseo.calls.send.length, 3);
    const newSend = h.paseo.calls.send[2]!;
    assert.notEqual(newSend.messageId, oldSend.messageId, "edited legacy retry must use a brand-new messageId");
    assert.ok(!newSend.text.includes("旧备注"), "old failed note must never be replayed");
    assert.ok(newSend.text.includes('"action":"revise_only"'), "latest action sent");
    assert.ok(newSend.text.includes('"selectedIds":[]'), "secondary submitsSelections:false normalized selection");
    assert.ok(newSend.text.includes('"note":"新备注"'), "latest note sent");
    assert.ok(newSend.text.includes(`"messageId":${JSON.stringify(newSend.messageId)}`), "host text carries the new id");
    const persisted = readState(h).choices.cards["c-1"]!.submission!;
    assert.equal(persisted.messageId, newSend.messageId);
    assert.equal(persisted.action, "revise_only");
    assert.deepEqual(persisted.selectedIds, []);
    assert.equal(persisted.note, "新备注");
    assert.ok(persisted.submittedAt >= editedAtStart && persisted.submittedAt <= editedAtEnd, "edited retry gets a fresh submittedAt");
    assert.ok(persisted.submittedAt > originalSubmittedAt, "fresh submittedAt is later than the old failed attempt timestamp");
    assert.equal((persisted as any).delivery, "sent");
    assert.equal(persisted.sendFailed, false);
  } finally { await h.dispose(); }
});
