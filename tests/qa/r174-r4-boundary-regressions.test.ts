import { test } from "node:test";
import assert from "node:assert/strict";
import { createQaHarness, sleep } from "./helpers.ts";
import {
  CHOICES_METADATA_KEY, buildChoiceBatchSubmitMessage, choiceBatchSubmitMessageId, choiceSubmitMessageId,
  type ChoicesDoc, type ChoiceSubmission, type StoredChoiceCard,
} from "../../shared/choices.ts";
import { QA_TOPICS_METADATA_KEY, QA_STATE_METADATA_KEY, deriveReview, parseQaDocStrict, parseQaFollowupMessageId, parseQaStoredProjection, type QaDoc, type QaTopic } from "../../shared/qa-contract.ts";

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
  const projection = parseQaStoredProjection(meta[QA_TOPICS_METADATA_KEY], meta[QA_STATE_METADATA_KEY], "a1", meta["session-workbench-qa-outbox"]);
  return {
    qa: projection?.qa as QaDoc,
    choices: structuredClone(meta[CHOICES_METADATA_KEY] as ChoicesDoc),
    outbox: projection?.state.outbox ? structuredClone(projection.state.outbox) : null,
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

test("R174-r4 #1 旧超时迟到成功绝不覆写新编辑 attempt：旧任务失败回翻后新编辑排队，旧迟到收敛严格 no-op", async () => {
  let now = NOW0;
  // No automatic retry in this focused stale-success test: one timed-out host promise remains unresolved while the
  // job rolls back terminally and the user edits/re-submits a newer attempt.
  // The 180ms local wait is long enough that after the OLD attempt times out and rolls back, the NEW attempt is
  // still genuinely in-flight while we release the old transport, then explicitly reject the new one.
  const h = await createQaHarness({ now: () => now, queueSendTimeoutMs: 180, queueRetryDelaysMs: [] });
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
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal(first.delivery, "queued");
    for (let i = 0; i < 300; i += 1) {
      if (readState(h).choices.cards["c-1"]!.submission?.delivery === "failed") break;
      await sleep(5);
    }
    assert.equal(h.paseo.calls.send.length, 1, "timed-out old attempt is not duplicated after uncertain probe");
    const oldMessageId = h.paseo.calls.send[0]!.messageId;
    const oldText = h.paseo.calls.send[0]!.text;
    assert.ok(oldText.includes("旧尝试-已超时"));
    const failedOld = readState(h);
    assert.equal(failedOld.choices.cards["c-1"]!.submission!.messageId, oldMessageId);
    assert.equal(failedOld.choices.cards["c-1"]!.submission!.delivery, "failed");
    assert.deepEqual(failedOld.qa.topics["qa-2"]!.awaiting!.cardIds, ["c-1", "c-2"]);
    assert.equal(failedOld.qa.topics["qa-2"]!.unreadAssistant, true, "failure rollback restores unread before late old promise settles");

    // User edits the failed card and submits a NEW attempt while the old transport is still unresolved.
    now += 200;
    const newPayload = { agentId: "a1", action: "submit_batch", cards: [{ cardId: "c-1", actionId: "confirm", selectedIds: ["a"], note: "新编辑-独立尝试" }] };
    const second = await h.callControl(newPayload);
    assert.equal(second.ok, true, JSON.stringify(second));
    assert.equal(second.delivery, "queued");
    for (let i = 0; i < 100 && h.paseo.calls.send.length < 2; i += 1) await sleep(5);
    assert.equal(h.paseo.calls.send.length, 2, "new edited attempt reached host send");
    const newMessageId = h.paseo.calls.send[1]!.messageId;
    assert.notEqual(newMessageId, oldMessageId, "edited attempt has a new messageId");
    assert.ok(h.paseo.calls.send[1]!.text.includes("新编辑-独立尝试"));
    const pendingNew = readState(h);
    assert.equal(pendingNew.choices.cards["c-1"]!.submission!.messageId, newMessageId);
    assert.equal(pendingNew.choices.cards["c-1"]!.submission!.note, "新编辑-独立尝试");
    assert.equal(pendingNew.choices.cards["c-1"]!.submission!.delivery, "queued");
    assert.deepEqual(pendingNew.qa.topics["qa-2"]!.awaiting!.cardIds, ["c-2"], "new accepted attempt consumes only its own card");
    assert.equal(pendingNew.qa.topics["qa-2"]!.unreadAssistant, false);

    // The OLD transport finally resolves successfully. It must be a complete no-op: newer attempt owns cards/outbox/QA.
    releaseOld?.();
    await sleep(80);
    const afterOldLate = readState(h);
    assert.equal(h.paseo.calls.send.length, 2, "stale late success never sends or retries anything");
    assert.equal(afterOldLate.choices.cards["c-1"]!.submission!.messageId, newMessageId, "stale old success must not overwrite new card attempt");
    assert.equal(afterOldLate.choices.cards["c-1"]!.submission!.note, "新编辑-独立尝试");
    assert.equal(afterOldLate.choices.cards["c-1"]!.submission!.delivery, "queued", "new attempt remains owned by its own queued job");
    assert.equal(afterOldLate.choices.cards["c-1"]!.submission!.sendFailed, false);
    assert.equal((afterOldLate as any).outbox.jobs.find((j: any) => j.jobId === "qj-1")?.status, "failed", "old job stays failed; late success did not rewrite it");
    assert.equal((afterOldLate as any).outbox.jobs.find((j: any) => j.jobId === "qj-2")?.status, "queued");
    assert.deepEqual(afterOldLate.qa.topics["qa-2"]!.awaiting!.cardIds, ["c-2"], "old late success did NOT re-consume or overwrite new attempt state");
    assert.equal(afterOldLate.qa.topics["qa-2"]!.unreadAssistant, false);
    assert.equal(afterOldLate.qa.topics["qa-1"]!.unreadAssistant, true);

    // The new attempt itself then fails; no stale callback may have consumed its QA state.
    rejectNew?.(new Error("新尝试宿主拒绝"));
    for (let i = 0; i < 200; i += 1) {
      const probe = readState(h);
      if (probe.choices.cards["c-1"]!.submission?.delivery === "failed" && probe.choices.cards["c-1"]!.submission?.messageId === newMessageId) break;
      await sleep(5);
    }
    const afterNewFailed = readState(h);
    assert.equal(h.paseo.calls.send.length, 2, "certain rejection of new attempt does not resend");
    assert.equal(afterNewFailed.choices.cards["c-1"]!.submission!.messageId, newMessageId);
    assert.equal(afterNewFailed.choices.cards["c-1"]!.submission!.delivery, "failed");
    assert.equal(afterNewFailed.choices.cards["c-1"]!.submission!.sendFailed, true);
    assert.equal(afterNewFailed.choices.cards["c-1"]!.submission!.note, "新编辑-独立尝试");
    assert.deepEqual(afterNewFailed.qa.topics["qa-2"]!.awaiting!.cardIds, ["c-1", "c-2"], "new attempt failure restores QA pending");
    assert.equal(afterNewFailed.qa.topics["qa-2"]!.unreadAssistant, true);
    assert.equal(afterNewFailed.qa.topics["qa-2"]!.settledAt, null);
    assert.equal(afterNewFailed.qa.topics["qa-1"]!.unreadAssistant, true, "cursor consumption never fired for card-only attempt");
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
    assert.equal(failed.ok, true, JSON.stringify(failed));
    assert.equal(failed.delivery, "queued");
    for (let i = 0; i < 200; i += 1) {
      if (readState(h).choices.cards["c-1"]!.submission?.delivery === "failed") break;
      await sleep(5);
    }
    assert.equal(h.paseo.calls.send.length, 1);
    const firstSend = { ...h.paseo.calls.send[0]! };
    const oldSubmittedAt1 = readState(h).choices.cards["c-1"]!.submission!.submittedAt;
    const oldSubmittedAt2 = readState(h).choices.cards["c-2"]!.submission!.submittedAt;
    assert.equal(oldSubmittedAt1, oldSubmittedAt2);
    await sleep(12);
    now += 777;
    const retried = await h.callControl(payload);
    assert.equal(retried.ok, true, JSON.stringify(retried));
    assert.equal(retried.delivery, "queued");
    for (let i = 0; i < 200; i += 1) {
      if (h.paseo.calls.send.length >= 2 && readState(h).choices.cards["c-1"]!.submission?.delivery === "sent") break;
      await sleep(5);
    }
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
    assert.equal(recovered.delivery, "queued");
    for (let i = 0; i < 200; i += 1) {
      if (h.paseo.calls.send.length >= 1 && readState(h).choices.cards["c-1"]!.submission?.delivery === "sent") break;
      await sleep(5);
    }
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

test("R174-r5 R4-H05 批量路径：窗口内重访同号逐字节一致；256 条 FIFO 淘汰后双 miss 重访绝不复用旧号配新时间戳，换新号且不破坏 qa:follow 路由，立即重试同新号逐字节一致", async () => {
  let now = NOW0;
  const h = await createQaHarness({ now: () => now });
  const originalWarn = console.warn;
  console.warn = () => {};
  try {
    const { topics, cards } = batchScenario();
    seed(h, topics, cards, 0);
    now += 100;
    const itemsFor = (note: string) => [
      { cardId: "c-1", actionId: "confirm", selectedIds: ["a"], note },
      { cardId: "c-2", actionId: "confirm", selectedIds: ["b"] },
    ];
    const sendBatch = async (note: string, fail: boolean) => {
      if (fail) h.paseo.failNextSend(`R5-H05 batch fail ${note}`);
      return h.choices.submitBatchForQa(h.paseo.api as any, "a1", itemsFor(note), "R5-H05 专注页补充说明", { followTopicId: "qa-2" });
    };
    const targetNote = "R5-H05-BATCH-ORIGINAL-TARGET";
    const originalOutcome = await sendBatch(targetNote, true);
    assert.equal(originalOutcome.ok, false, "original target attempt fails deterministically and stays persisted failed");
    assert.equal(h.paseo.calls.send.length, 1);
    const originalSend = { ...h.paseo.calls.send[0]! };
    const originalMessageId = originalSend.messageId!;
    const originalText = originalSend.text;
    assert.equal(parseQaFollowupMessageId(originalMessageId), "qa-2", "original batch follow messageId matches qa:follow route");
    assert.ok(originalText.includes(targetNote));

    // Branch 3: within the 256-entry window, switch to another payload then revisit target -> same id + byte-identical text.
    const detour = await sendBatch("R5-H05-BATCH-WINDOW-DETOUR", true);
    assert.equal(detour.ok, false);
    await sleep(5);
    now += 1_000;
    const inWindowRevisit = await sendBatch(targetNote, true);
    assert.equal(inWindowRevisit.ok, false);
    const inWindowSend = h.paseo.calls.send[2]!;
    assert.equal(inWindowSend.messageId, originalMessageId, "within 256 window revisit reuses original deterministic messageId");
    assert.equal(inWindowSend.text, originalText, "within 256 window revisit keeps original submittedAt (byte-identical)");

    // Branch 4: push 256 OTHER distinct deterministic payload IDs through the bounded FIFO history to evict target.
    for (let i = 0; i < 256; i += 1) {
      const padOutcome = await sendBatch(`R5-H05-BATCH-PAD-${String(i).padStart(3, "0")}`, true);
      assert.equal(padOutcome.ok, false, `pad ${i} fails and records its own deterministic id/timestamp`);
    }
    assert.equal(h.paseo.calls.send.length, 259, "target + detour + in-window revisit + 256 distinct pad attempts");
    const persistedBeforeRevisit = readState(h).choices;
    assert.ok(persistedBeforeRevisit.cards["c-1"]!.submission!.messageId !== originalMessageId, "current persisted card points to the latest pad, not original target");
    await sleep(5);
    now += 50_000;
    // Revisit the original payload after its history entry was evicted; fail once to verify immediate retry identity.
    const revisitOutcome = await sendBatch(targetNote, true);
    assert.equal(revisitOutcome.ok, false);
    assert.equal(h.paseo.calls.send.length, 260);
    const revisitSend = { ...h.paseo.calls.send[259]! };
    const sameMessageId = revisitSend.messageId === originalMessageId;
    const byteIdenticalToOriginal = revisitSend.text === originalText;
    assert.ok(!sameMessageId || byteIdenticalToOriginal, `R4-H05 regression: reused evicted messageId ${originalMessageId} with different timestamp/text; sameId=${sameMessageId} byteIdentical=${byteIdenticalToOriginal}`);
    assert.notEqual(revisitSend.messageId, originalMessageId, "dual miss after eviction MUST allocate a brand-new collision-safe messageId");
    assert.equal(parseQaFollowupMessageId(revisitSend.messageId!), "qa-2", "collision-safe suffix keeps qa:follow route regex intact");
    assert.ok(revisitSend.text.includes(targetNote));
    assert.ok(revisitSend.text.includes(`"messageId":${JSON.stringify(revisitSend.messageId)}`), "new id paired in fresh payload");

    // Immediately retry the same revisited payload: must reuse the NEW id from the failed revisit with byte-identical text.
    await sleep(5);
    now += 1_000;
    const immediateRetry = await sendBatch(targetNote, false);
    assert.equal(immediateRetry.ok, true, JSON.stringify(immediateRetry));
    assert.equal(h.paseo.calls.send.length, 261);
    const retrySend = { ...h.paseo.calls.send[260]! };
    assert.equal(retrySend.messageId, revisitSend.messageId, "immediate retry reuses whichever id the revisit persisted");
    assert.equal(retrySend.text, revisitSend.text, "immediate retry of the new id is byte-identical (same submittedAt)");
    const finalChoices = readState(h).choices;
    for (const id of ["c-1", "c-2"]) {
      assert.equal(finalChoices.cards[id]!.submission!.messageId, retrySend.messageId);
      assert.equal(finalChoices.cards[id]!.submission!.delivery, "sent");
      assert.equal(finalChoices.cards[id]!.submission!.sendFailed, false);
    }
    assert.equal(finalChoices.cards["c-1"]!.submission!.note, targetNote);
  } finally {
    console.warn = originalWarn;
    await h.dispose();
  }
});

test("R174-r5 R4-H05 单卡路径：窗口内重访同号逐字节一致；256 条 FIFO 淘汰后双 miss 重访旧载荷绝不复用旧号配新时间戳，换新号且立即重试同新号逐字节一致", async () => {
  let now = NOW0;
  const h = await createQaHarness({ now: () => now });
  const originalWarn = console.warn;
  console.warn = () => {};
  try {
    seed(h, [], [card("c-1", { title: "R5-H05 单卡容量淘汰目标" })], 0);
    now += 100;
    const submitSingle = async (note: string, fail: boolean, actionId = "confirm", selectedIds: string[] = ["a"]) => {
      if (fail) h.paseo.failNextSend(`R5-H05 single fail ${note}`);
      return h.choices.submitForQa(h.paseo.api as any, "a1", "c-1", actionId, selectedIds, note, {});
    };
    // First fresh attempt uses the legacy deterministic single-card id and occupies one FIFO slot.
    const seededFail = await submitSingle("R5-H05-SINGLE-SEED", true);
    assert.equal(seededFail.state, "send_failed");
    assert.equal(h.paseo.calls.send.length, 1);
    assert.equal(h.paseo.calls.send[0]!.messageId, choiceSubmitMessageId("a1", "c-1"), "fresh single card keeps legacy deterministic id");
    // Edited target payload gets its own payload-bound id; fail it so it becomes the historical target.
    const targetNote = "R5-H05-SINGLE-ORIGINAL-TARGET";
    const targetFail = await submitSingle(targetNote, true);
    assert.equal(targetFail.state, "send_failed");
    assert.equal(h.paseo.calls.send.length, 2);
    const originalSend = { ...h.paseo.calls.send[1]! };
    const originalMessageId = originalSend.messageId!;
    const originalText = originalSend.text;
    assert.ok(originalText.includes(targetNote));
    assert.notEqual(originalMessageId, choiceSubmitMessageId("a1", "c-1"), "edited target uses its payload-bound id");

    // Branch 3: within 256 window, edit away then revisit target -> reuses exact same id + original submittedAt.
    const detour = await submitSingle("R5-H05-SINGLE-WINDOW-DETOUR", true);
    assert.equal(detour.state, "send_failed");
    await sleep(5);
    now += 1_000;
    const inWindowRevisit = await submitSingle(targetNote, true);
    assert.equal(inWindowRevisit.state, "send_failed");
    const inWindowSend = h.paseo.calls.send[3]!;
    assert.equal(inWindowSend.messageId, originalMessageId, "within 256 window single revisit reuses tracked id");
    assert.equal(inWindowSend.text, originalText, "within 256 window single revisit stays byte-identical");

    // Branch 4: 256 more distinct edited payloads evict the target from the 256-entry FIFO.
    for (let i = 0; i < 256; i += 1) {
      const padFail = await submitSingle(`R5-H05-SINGLE-PAD-${String(i).padStart(3, "0")}`, true);
      assert.equal(padFail.state, "send_failed", `single pad ${i} persisted failed`);
    }
    assert.equal(h.paseo.calls.send.length, 260, "seed + target + detour + in-window revisit + 256 distinct pad attempts");
    const persistedBeforeRevisit = readState(h).choices.cards["c-1"]!.submission!;
    assert.ok(persistedBeforeRevisit.messageId !== originalMessageId, "current persisted single card points to latest pad, not evicted target");
    assert.equal((persistedBeforeRevisit as any).delivery, "failed");
    await sleep(5);
    now += 50_000;
    const revisit = await submitSingle(targetNote, true);
    assert.equal(revisit.state, "send_failed");
    assert.equal(h.paseo.calls.send.length, 261);
    const revisitSend = { ...h.paseo.calls.send[260]! };
    const sameMessageId = revisitSend.messageId === originalMessageId;
    const byteIdenticalToOriginal = revisitSend.text === originalText;
    assert.ok(!sameMessageId || byteIdenticalToOriginal, `R4-H05 legacy single regression: reused evicted messageId ${originalMessageId} with different timestamp/text; sameId=${sameMessageId} byteIdentical=${byteIdenticalToOriginal}`);
    assert.notEqual(revisitSend.messageId, originalMessageId, "dual miss after eviction MUST allocate a brand-new collision-safe single-card messageId");
    assert.ok(revisitSend.text.includes(targetNote));
    assert.ok(revisitSend.text.includes(`"messageId":${JSON.stringify(revisitSend.messageId)}`), "new single id paired in fresh payload");

    // Immediate retry of the revisited payload reuses the NEW id+timestamp persisted by the failed revisit, byte-identical.
    await sleep(5);
    now += 1_000;
    const immediateRetry = await submitSingle(targetNote, false);
    assert.equal(immediateRetry.state, "submitted", JSON.stringify(immediateRetry));
    assert.equal(h.paseo.calls.send.length, 262);
    const retrySend = { ...h.paseo.calls.send[261]! };
    assert.equal(retrySend.messageId, revisitSend.messageId, "immediate single retry reuses whichever id the revisit persisted");
    assert.equal(retrySend.text, revisitSend.text, "immediate single retry of the new id is byte-identical (same submittedAt)");
    const finalSubmission = readState(h).choices.cards["c-1"]!.submission!;
    assert.equal(finalSubmission.messageId, retrySend.messageId);
    assert.equal(finalSubmission.action, "confirm");
    assert.deepEqual(finalSubmission.selectedIds, ["a"]);
    assert.equal(finalSubmission.note, targetNote);
    assert.equal((finalSubmission as any).delivery, "sent");
    assert.equal(finalSubmission.sendFailed, false);
  } finally {
    console.warn = originalWarn;
    await h.dispose();
  }
});
