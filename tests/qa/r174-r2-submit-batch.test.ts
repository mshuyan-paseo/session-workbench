import { test } from "node:test";
import assert from "node:assert/strict";
import { createQaHarness, sleep } from "./helpers.ts";
import { CHOICES_METADATA_KEY, buildChoiceSubmitMessage, deriveChoiceCardView, type ChoicesDoc, type StoredChoiceCard } from "../../shared/choices.ts";
import { QA_TOPICS_METADATA_KEY, QA_STATE_METADATA_KEY, deriveReview, parseQaDocStrict, parseQaStoredProjection, type QaDoc, type QaTopic } from "../../shared/qa-contract.ts";

/**
 * R174 r2 module C: server-side atomic submit_batch.
 * Real MetadataTransactionManager + real ChoiceService + real QA v3 handlers; only the host Paseo API is the harness fake.
 */

const NOW0 = 2_400_000_000_000;
const TTL = 600_000;

function card(id: string, over: Partial<StoredChoiceCard> & { title?: string } = {}): StoredChoiceCard {
  const title = over.title ?? `卡片 ${id}`;
  return {
    cardId: id, inputKey: `r174-r2-${id}`, title, hint: "请确认", mode: "multi", allowNote: true,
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

function seed(h: Awaited<ReturnType<typeof createQaHarness>>, topics: QaTopic[], cards: StoredChoiceCard[], opts: { readUpToSeq?: number } = {}) {
  const T = NOW0 + 1000;
  const doc: QaDoc = {
    version: 1, agentId: "a1", revision: 1, nextSeq: Math.max(0, ...topics.map(t => t.seq)),
    ...(opts.readUpToSeq !== undefined ? { readUpToSeq: opts.readUpToSeq } : {}),
    archivedAt: null, updatedAt: T,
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

function metaOf(h: Awaited<ReturnType<typeof createQaHarness>>) {
  const meta = h.paseo.metadataOf("a1");
  return {
    meta,
    qa: parseQaStoredProjection(meta[QA_TOPICS_METADATA_KEY], meta[QA_STATE_METADATA_KEY], "a1", meta["session-workbench-qa-outbox"])?.qa as QaDoc,
    choices: structuredClone(meta[CHOICES_METADATA_KEY] as ChoicesDoc),
  };
}

function richScenario() {
  const expiresAt = NOW0 + TTL;
  const topics: QaTopic[] = [
    topic(1, { unreadAssistant: true, turnCount: 1 }),
    topic(2, { unreadAssistant: true, awaiting: { cardIds: ["c-1", "c-2"], expiresAt }, cardBindings: [
      { cardId: "c-1", callId: "call-c-1", turnId: "t-2", attachedAt: NOW0 },
      { cardId: "c-2", callId: "call-c-2", turnId: "t-2", attachedAt: NOW0 },
    ] }),
    topic(3, { unreadAssistant: true, awaiting: { cardIds: ["c-3"], expiresAt }, title: "第三问待确认", cardBindings: [
      { cardId: "c-3", callId: "call-c-3", turnId: "t-3", attachedAt: NOW0 },
    ] }),
  ];
  const cards: StoredChoiceCard[] = [
    card("c-1", { title: "卡片一", mode: "single", items: [{ id: "a", label: "选项 A", defaultChecked: true }, { id: "b", label: "选项 B" }] }),
    card("c-2", { title: "卡片二", mode: "multi", items: [{ id: "a", label: "选项 A" }, { id: "b", label: "选项 B", defaultChecked: true }] }),
    card("c-3", { title: "卡片三" }),
  ];
  return { topics, cards };
}

test("R174-r2 C1 schema: submit_batch 严格校验空批/重复卡/超 20 张/负游标/未知字段，零写入零发送", async () => {
  let now = NOW0;
  const h = await createQaHarness({ now: () => now });
  try {
    const { topics, cards } = richScenario();
    seed(h, topics, cards);
    const before = JSON.stringify(h.paseo.metadataOf("a1"));
    const sendsBefore = h.paseo.calls.send.length;
    const invalid: any[] = [
      { agentId: "a1", action: "submit_batch", cards: [] },
      { agentId: "a1", action: "submit_batch", cards: [], text: "   \n\t " },
      { agentId: "a1", action: "submit_batch", cards: [{ cardId: "c-1", actionId: "confirm", selectedIds: ["a"] }, { cardId: "c-1", actionId: "confirm", selectedIds: ["a"] }] },
      { agentId: "a1", action: "submit_batch", cards: Array.from({ length: 21 }, (_, i) => ({ cardId: `c-${i + 1}`, actionId: "confirm", selectedIds: ["a"] })) },
      { agentId: "a1", action: "submit_batch", cards: [{ cardId: "c-1", actionId: "confirm", selectedIds: ["a"] }], consumeUnreadUpToSeq: -1 },
      { agentId: "a1", action: "submit_batch", cards: [{ cardId: "c-1", actionId: "confirm", selectedIds: ["a"] }], extra: true },
      { agentId: "a1", action: "submit_batch", cards: [{ cardId: "c-1", actionId: "confirm", selectedIds: ["a"], unexpected: 1 }] },
    ];
    for (const input of invalid) {
      const res = await h.callControl(input);
      assert.equal(res.ok, false, `invalid input must be rejected: ${JSON.stringify(input).slice(0, 140)} -> ${JSON.stringify(res)}`);
    }
    assert.equal(h.paseo.calls.send.length, sendsBefore, "invalid batches never send");
    assert.equal(JSON.stringify(h.paseo.metadataOf("a1")), before, "invalid batches are zero-write");
  } finally { await h.dispose(); }
});

test("R174-r2 C2 多卡+批注+底栏文字：一次 submit_batch 只投递 1 条合并消息，全部已填卡 submitted、未填卡仍 pending、游标取大", async () => {
  let now = NOW0;
  const h = await createQaHarness({ now: () => now });
  try {
    const { topics, cards } = richScenario();
    seed(h, topics, cards, { readUpToSeq: 0 });
    now += 500;
    const text = "<chat-annotations>\n### 批注 1\n关注点\n</chat-annotations>\n\n底栏补充正文";
    const res = await h.callControl({
      agentId: "a1", action: "submit_batch",
      cards: [
        { cardId: "c-1", actionId: "confirm", selectedIds: ["a"], note: "第一条备注" },
        { cardId: "c-2", actionId: "revise_only", selectedIds: ["b"], note: "  只按备注修改  " },
      ],
      text, consumeUnreadUpToSeq: 2,
    });
    assert.equal(res.ok, true, `multi batch must succeed: ${JSON.stringify(res)}`);
    assert.equal(res.action, "submit_batch");
    assert.equal(res.delivery, "queued", "R184 first phase returns immediately; background delivery settles to sent");
    assert.equal(typeof res.messageId, "string");
    assert.equal(res.remainingActionable, 1);
    assert.equal(res.nextTopicId, "qa-3");
    await sleep(10);
    assert.equal(h.paseo.calls.send.length, 1, "exactly ONE merged message is delivered");
    const sent = h.paseo.calls.send[0]!;
    assert.equal(sent.activeTurnBehavior, "queue");
    const fences = sent.text.match(/<session-workbench-choices submitted>/g) ?? [];
    assert.equal(fences.length, 2, "two choice blocks in one message");
    assert.ok(sent.text.includes(text), "annotation block + bottom supplement preserved verbatim");
    const firstOpen = sent.text.indexOf("<session-workbench-choices submitted>");
    const secondOpen = sent.text.indexOf("<session-workbench-choices submitted>", firstOpen + 1);
    const firstClose = sent.text.indexOf("</session-workbench-choices>", firstOpen);
    const secondClose = sent.text.indexOf("</session-workbench-choices>", secondOpen);
    assert.ok(firstOpen >= 0 && firstClose > firstOpen && secondOpen > firstClose && secondClose > secondOpen, "blocks ordered and fenced");
    const p1 = JSON.parse(sent.text.slice(firstOpen + "<session-workbench-choices submitted>\n".length, firstClose).trim());
    const p2 = JSON.parse(sent.text.slice(secondOpen + "<session-workbench-choices submitted>\n".length, secondClose).trim());
    assert.deepEqual({ cardId: p1.cardId, action: p1.action, selectedIds: p1.selectedIds, note: p1.note }, { cardId: "c-1", action: "confirm", selectedIds: ["a"], note: "第一条备注" });
    assert.deepEqual({ cardId: p2.cardId, action: p2.action, selectedIds: p2.selectedIds, note: p2.note }, { cardId: "c-2", action: "revise_only", selectedIds: [], note: "只按备注修改" });
    assert.equal(p1.messageId, sent.messageId);
    assert.equal(p2.messageId, sent.messageId);
    assert.ok(sent.text.indexOf(text) > secondClose, "supplement text sits after the choice blocks");
    const after = metaOf(h);
    assert.equal(after.choices.cards["c-1"]!.submission!.delivery, "sent");
    assert.equal(after.choices.cards["c-1"]!.submission!.sendFailed, false);
    assert.deepEqual(after.choices.cards["c-1"]!.submission!.selectedIds, ["a"]);
    assert.equal(after.choices.cards["c-1"]!.submission!.note, "第一条备注");
    assert.equal(after.choices.cards["c-2"]!.submission!.action, "revise_only");
    assert.deepEqual(after.choices.cards["c-2"]!.submission!.selectedIds, [], "secondary action with submitsSelections:false carries no selections");
    assert.equal(after.choices.cards["c-2"]!.submission!.note, "只按备注修改");
    assert.equal(deriveChoiceCardView(after.choices.cards["c-1"]!, now, false).state, "submitted");
    assert.equal(deriveChoiceCardView(after.choices.cards["c-2"]!, now, false).state, "submitted");
    assert.equal(after.choices.cards["c-3"]!.submission, null, "unfilled card remains pending untouched");
    assert.equal(deriveChoiceCardView(after.choices.cards["c-3"]!, now, false).state, "awaiting");
    const t2 = after.qa.topics["qa-2"]!;
    assert.equal(t2.awaiting, null);
    assert.equal(t2.unreadAssistant, false);
    assert.equal(t2.settledAt, now);
    const t1 = after.qa.topics["qa-1"]!;
    assert.equal(t1.unreadAssistant, false, "pure Q&A entry up to consumeUnreadUpToSeq is consumed");
    assert.equal(t1.settledAt, now);
    const t3 = after.qa.topics["qa-3"]!;
    assert.deepEqual(t3.awaiting!.cardIds, ["c-3"], "unsubmitted pending topic never cleared by cursor");
    assert.equal(after.qa.readUpToSeq, 2, "CRDT max cursor advances to latest consumed entrySeq");
    assert.equal(after.qa.review.pendingCount, 1);
    assert.equal(after.qa.review.unreadCount, 0);
    assert.equal(after.qa.review.alertRevision, 1, "alertRevision untouched");
    assert.equal(after.qa.review.actionableCount, 1);
    assert.ok(after.qa.review.items.some(it => it.topicId === "qa-3"));
  } finally { await h.dispose(); }
});

test("R174-r2 C3 单卡且无 text：100% 保持原 <session-workbench-choices submitted> 单卡格式与确定性 messageId", async () => {
  let now = NOW0;
  const h = await createQaHarness({ now: () => now });
  try {
    const { topics, cards } = richScenario();
    seed(h, topics, cards);
    now += 300;
    const res = await h.callControl({ agentId: "a1", action: "submit_batch", cards: [{ cardId: "c-1", actionId: "confirm", selectedIds: ["b"] }] });
    assert.equal(res.ok, true, JSON.stringify(res));
    await sleep(10);
    assert.equal(h.paseo.calls.send.length, 1);
    const sent = h.paseo.calls.send[0]!;
    const after = metaOf(h);
    const sub = after.choices.cards["c-1"]!.submission!;
    assert.equal(sent.messageId, "session-workbench:choices:a1:c-1");
    assert.equal(sub.messageId, "session-workbench:choices:a1:c-1");
    assert.equal(sub.delivery, "sent");
    const expected = buildChoiceSubmitMessage(after.choices.cards["c-1"]!, sub);
    assert.equal(sent.text, expected, "single-card/no-text output is byte-for-byte the legacy format");
    assert.ok(sent.text.startsWith("<session-workbench-choices submitted>\n"));
    assert.equal(after.choices.cards["c-2"]!.submission, null);
    const t2 = after.qa.topics["qa-2"]!;
    assert.deepEqual(t2.awaiting!.cardIds, ["c-2"], "same-topic sibling card stays pending");
    assert.equal(t2.settledAt, null);
    assert.equal(after.qa.review.pendingCount, 2, "qa-2 still pending c-2 plus qa-3 c-3");
  } finally { await h.dispose(); }
});

test("R174-r2 C4 任一张校验失败整批拒绝零落盘：未知 action/越权选项/noteRequired/过期卡均不消费任何卡或游标", async () => {
  let now = NOW0;
  const h = await createQaHarness({ now: () => now });
  try {
    const { topics, cards } = richScenario();
    // c-2 is a text card with noteRequired true; c-4 expired; c-5 resolved.
    cards.push(card("c-4", { title: "过期卡", mode: "single", items: [{ id: "a", label: "A" }], createdAt: Date.now() - 10_000, expiresAt: Date.now() - 1 }));
    cards.push(card("c-5", { title: "已撤回卡", mode: "single", items: [{ id: "a", label: "A" }], resolved: { at: NOW0, reason: "withdrawn" } }));
    cards[1] = card("c-2", { title: "文字卡", mode: "text", items: [], noteRequired: true, actions: [{ id: "confirm", label: "提交回答", kind: "primary", submitsSelections: true }] });
    topics[1] = topic(2, { unreadAssistant: true, awaiting: { cardIds: ["c-1", "c-2", "c-4", "c-5"], expiresAt: NOW0 + TTL }, cardBindings: [
      { cardId: "c-1", callId: "call-c-1", turnId: "t-2", attachedAt: NOW0 },
      { cardId: "c-2", callId: "call-c-2", turnId: "t-2", attachedAt: NOW0 },
      { cardId: "c-4", callId: "call-c-4", turnId: "t-2", attachedAt: NOW0 },
      { cardId: "c-5", callId: "call-c-5", turnId: "t-2", attachedAt: NOW0 },
    ] });
    seed(h, topics, cards);
    const before = JSON.stringify(h.paseo.metadataOf("a1"));
    const cases: any[] = [
      [{ cardId: "c-1", actionId: "confirm", selectedIds: ["a"] }, { cardId: "c-2", actionId: "ghost", selectedIds: [] }],
      [{ cardId: "c-1", actionId: "confirm", selectedIds: ["a"] }, { cardId: "c-2", actionId: "confirm", selectedIds: [] }],
      [{ cardId: "c-1", actionId: "confirm", selectedIds: ["a"] }, { cardId: "c-2", actionId: "confirm", selectedIds: [], note: "   " }],
      [{ cardId: "c-1", actionId: "confirm", selectedIds: ["not-an-option"] }],
      [{ cardId: "c-1", actionId: "confirm", selectedIds: ["a"] }, { cardId: "c-4", actionId: "confirm", selectedIds: ["a"] }],
      [{ cardId: "c-1", actionId: "confirm", selectedIds: ["a"] }, { cardId: "c-5", actionId: "confirm", selectedIds: ["a"] }],
      [{ cardId: "c-1", actionId: "confirm", selectedIds: ["a"] }, { cardId: "c-missing", actionId: "confirm", selectedIds: ["a"] }],
    ];
    for (const batch of cases) {
      const res = await h.callControl({ agentId: "a1", action: "submit_batch", cards: batch, consumeUnreadUpToSeq: 3 });
      assert.equal(res.ok, false, `batch must be rejected atomically: ${JSON.stringify(batch)} -> ${JSON.stringify(res)}`);
      assert.equal(h.paseo.calls.send.length, 0, "no partial delivery");
      assert.equal(JSON.stringify(h.paseo.metadataOf("a1")), before, "zero metadata write on any failed card");
    }
  } finally { await h.dispose(); }
});

test("R174-r2 C5 后台投递确定性失败原子回翻 send_failed：保留填写内容可重试、QA pending/readUpToSeq 恢复快照；重试同 messageId 只成功投递一次", async () => {
  let now = NOW0;
  const h = await createQaHarness({ now: () => now });
  try {
    const { topics, cards } = richScenario();
    seed(h, topics, cards, { readUpToSeq: 1 });
    now += 200;
    h.paseo.failNextSend("宿主拒绝连接：token=abcdefghijklmnop");
    const accepted = await h.callControl({
      agentId: "a1", action: "submit_batch",
      cards: [{ cardId: "c-1", actionId: "confirm", selectedIds: ["a"], note: "保留我" }, { cardId: "c-3", actionId: "confirm", selectedIds: ["b"] }],
      text: "附加说明也要保留", consumeUnreadUpToSeq: 3,
    });
    assert.equal(accepted.ok, true, JSON.stringify(accepted));
    assert.equal(accepted.delivery, "queued");
    for (let i = 0; i < 100; i += 1) {
      const probe = metaOf(h);
      if (probe.choices.cards["c-1"]!.submission!.delivery === "failed" && probe.choices.cards["c-3"]!.submission!.delivery === "failed") break;
      await sleep(10);
    }
    assert.equal(h.paseo.calls.send.length, 1);
    const failedAt = metaOf(h);
    for (const id of ["c-1", "c-3"]) {
      const sub = failedAt.choices.cards[id]!.submission!;
      assert.equal(sub.delivery, "failed");
      assert.equal(sub.sendFailed, true);
      assert.equal(deriveChoiceCardView(failedAt.choices.cards[id]!, now, false).state, "send_failed");
    }
    assert.equal(failedAt.choices.cards["c-1"]!.submission!.note, "保留我", "user input retained");
    assert.equal(failedAt.choices.cards["c-1"]!.submission!.action, "confirm");
    assert.deepEqual(failedAt.choices.cards["c-1"]!.submission!.selectedIds, ["a"]);
    assert.equal(failedAt.choices.cards["c-2"]!.submission, null, "card not in batch untouched");
    const failedDoc = failedAt.qa;
    assert.deepEqual(failedDoc.topics["qa-2"]!.awaiting!.cardIds, ["c-1", "c-2"], "QA stays pending after failed delivery");
    assert.equal(failedDoc.topics["qa-2"]!.unreadAssistant, true);
    assert.deepEqual(failedDoc.topics["qa-3"]!.awaiting!.cardIds, ["c-3"]);
    assert.equal(failedDoc.topics["qa-1"]!.unreadAssistant, true, "pure Q&A unread cursor not advanced on failure");
    assert.equal(failedDoc.readUpToSeq, 1, "readUpToSeq not advanced on failure");
    assert.equal(failedDoc.review.pendingCount, 2);
    assert.equal(failedDoc.review.unreadCount, 1);
    const firstAttempt = h.paseo.calls.send[0]!;
    // Retry with the same filled form: reuses identical messageId; R174 r3 rebuilds the latest payload with a fresh
    // submittedAt (same real action/selection/note/text), one more send only.
    now += 100;
    const retry = await h.callControl({
      agentId: "a1", action: "submit_batch",
      cards: [{ cardId: "c-1", actionId: "confirm", selectedIds: ["a"], note: "保留我" }, { cardId: "c-3", actionId: "confirm", selectedIds: ["b"] }],
      text: "附加说明也要保留", consumeUnreadUpToSeq: 3,
    });
    assert.equal(retry.ok, true, JSON.stringify(retry));
    assert.equal(retry.delivery, "queued");
    for (let i = 0; i < 100; i += 1) {
      const probe = metaOf(h);
      if (probe.choices.cards["c-1"]!.submission!.delivery === "sent" && probe.choices.cards["c-3"]!.submission!.delivery === "sent") break;
      await sleep(10);
    }
    assert.equal(h.paseo.calls.send.length, 2, "retry delivers exactly once more");
    const retrySend = h.paseo.calls.send[1]!;
    assert.equal(retrySend.messageId, firstAttempt.messageId, "retry reuses deterministic messageId");
    const stablePayload = (s: string) => s.replace(/"submittedAt":"[^"]+"/g, '"submittedAt":"<retry-at>"');
    assert.equal(stablePayload(retrySend.text), stablePayload(firstAttempt.text), "retry resends the same real merged payload shape with the latest submittedAt");
    const okAt = metaOf(h);
    assert.equal(okAt.choices.cards["c-1"]!.submission!.delivery, "sent");
    assert.equal(okAt.choices.cards["c-3"]!.submission!.delivery, "sent");
    assert.equal(okAt.choices.cards["c-1"]!.submission!.note, "保留我");
    assert.equal(okAt.choices.cards["c-3"]!.submission!.selectedIds[0], "b");
    assert.equal(okAt.choices.cards["c-2"]!.submission, null);
    assert.deepEqual(okAt.qa.topics["qa-2"]!.awaiting!.cardIds, ["c-2"]);
    assert.equal(okAt.qa.topics["qa-3"]!.awaiting, null);
    assert.equal(okAt.qa.readUpToSeq, 3);
    assert.equal(okAt.qa.review.pendingCount, 1);
    // Idempotent replay of the now-sent batch never sends again.
    const replay = await h.callControl({
      agentId: "a1", action: "submit_batch",
      cards: [{ cardId: "c-1", actionId: "confirm", selectedIds: ["a"] }, { cardId: "c-3", actionId: "confirm", selectedIds: ["b"] }],
    });
    assert.equal(replay.ok, true, JSON.stringify(replay));
    assert.equal(h.paseo.calls.send.length, 2, "already-sent batch is idempotent zero-send");
  } finally { await h.dispose(); }
});

test("R174-r2 C6 纯文字+批注 submit_batch（cards=0）只发一条原文并仅推进纯问答未读游标；游标越过未提交待确认卡绝不清理 pending", async () => {
  let now = NOW0;
  const h = await createQaHarness({ now: () => now });
  try {
    const { topics, cards } = richScenario();
    seed(h, topics, cards, { readUpToSeq: 0 });
    now += 100;
    const text = "<chat-annotations>\n### 批注 1\n问题\n</chat-annotations>";
    const res = await h.callControl({ agentId: "a1", action: "submit_batch", cards: [], text, consumeUnreadUpToSeq: 1 });
    assert.equal(res.ok, true, JSON.stringify(res));
    await sleep(10);
    assert.equal(h.paseo.calls.send.length, 1);
    assert.equal(h.paseo.calls.send[0]!.text, text, "text-only batch sends the formatted annotation/supplement payload as-is");
    let after = metaOf(h);
    assert.equal(after.qa.readUpToSeq, 1);
    assert.equal(after.qa.topics["qa-1"]!.unreadAssistant, false);
    assert.equal(after.qa.topics["qa-1"]!.settledAt, now);
    assert.deepEqual(after.qa.topics["qa-2"]!.awaiting!.cardIds, ["c-1", "c-2"], "cursor never clears pending cards");
    assert.deepEqual(after.qa.topics["qa-3"]!.awaiting!.cardIds, ["c-3"]);
    assert.equal(after.choices.cards["c-1"]!.submission, null);
    assert.equal(after.qa.review.pendingCount, 2);
    // A later cursor larger than every pending entrySeq still leaves every pending card untouched.
    now += 100;
    const res2 = await h.callControl({ agentId: "a1", action: "submit_batch", cards: [], text: "补充：先看前两条", consumeUnreadUpToSeq: 99 });
    assert.equal(res2.ok, true, JSON.stringify(res2));
    await sleep(10);
    after = metaOf(h);
    assert.equal(after.qa.readUpToSeq, 1, "R174 r3 TCP ACK: a cursor over pending non-pure topics never advances the contiguous pure read prefix");
    assert.deepEqual(after.qa.topics["qa-2"]!.awaiting!.cardIds, ["c-1", "c-2"]);
    assert.deepEqual(after.qa.topics["qa-3"]!.awaiting!.cardIds, ["c-3"]);
    assert.equal(after.qa.topics["qa-2"]!.unreadAssistant, true, "unsubmitted pending topic itself is not silently marked read");
    assert.equal(after.qa.topics["qa-3"]!.unreadAssistant, true);
    assert.equal(after.qa.review.pendingCount, 2);
    assert.equal(after.choices.cards["c-1"]!.submission, null);
    // Cursor CRDT max: a lower candidate can never move it backwards.
    now += 100;
    const res3 = await h.callControl({ agentId: "a1", action: "submit_batch", cards: [{ cardId: "c-1", actionId: "confirm", selectedIds: ["a"] }], consumeUnreadUpToSeq: 1 });
    assert.equal(res3.ok, true, JSON.stringify(res3));
    await sleep(10);
    after = metaOf(h);
    assert.equal(after.qa.readUpToSeq, 1, "readUpToSeq stays at the contiguous already-read pure prefix; partial qa-2 still has pending c-2");
  } finally { await h.dispose(); }
});
