import { test } from "node:test";
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { createQaHarness, sleep, validCardInput, userEntry, assistantEntry, toolEntry, sleep as wait } from "./helpers.ts";
import { CHOICES_METADATA_KEY, buildChoiceBatchSubmitMessage, type ChoicesDoc, type StoredChoiceCard } from "../../shared/choices.ts";
import { QA_TOPICS_METADATA_KEY, QA_STATE_METADATA_KEY, deriveReview, parseQaStoredProjection, type QaDoc, type QaTopic } from "../../shared/qa-contract.ts";

/**
 * R184 server red→green suite: real MetadataTransactionManager + real ChoiceService + real QA v3 handlers.
 * Only the Paseo host transport is the harness double. Covers:
 *  A. same-topic second round must not re-show explicitly consumed round one;
 *  B. submit_batch returns queued locally (<200ms) while a slow host send finishes in background;
 *  C. transient failure is probed and retried with the exact same messageId + byte-identical payload;
 *  D. exhausted delivery rolls back to send_failed/awaiting/review with every user input preserved and retryable;
 *  E. cards:[] uses the same instant durable queue and concurrent double-click never double-sends;
 *  F. a cold handler restart drains a residual persisted delivery:"queued" record (never loses messages).
 */

const NOW0 = 2_500_000_000_000;
const TTL = 600_000;
const OUTBOX_KEY = "session-workbench-qa-outbox";

function card(id: string, over: Partial<StoredChoiceCard> & { title?: string } = {}): StoredChoiceCard {
  return {
    cardId: id, inputKey: `r184-${id}`, title: over.title ?? `卡片 ${id}`, hint: "请确认", mode: "multi", allowNote: true,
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
  } as QaTopic;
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

function readState(h: Awaited<ReturnType<typeof createQaHarness>>) {
  const meta = h.paseo.metadataOf("a1");
  const projection = parseQaStoredProjection(meta[QA_TOPICS_METADATA_KEY], meta[QA_STATE_METADATA_KEY], "a1", meta[OUTBOX_KEY]);
  return {
    meta,
    projection,
    qa: projection?.qa as QaDoc,
    choices: structuredClone(meta[CHOICES_METADATA_KEY] as ChoicesDoc),
    outbox: (projection?.state.outbox ? structuredClone(projection.state.outbox) : null) as any,
  };
}

async function waitFor<T>(predicate: () => T | null | undefined | false, timeoutMs: number, label: string): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: T | null | undefined | false = undefined;
  while (Date.now() < deadline) {
    last = predicate();
    if (last) return last;
    await wait(10);
  }
  throw new Error(`waitFor timeout (${timeoutMs}ms): ${label}`);
}

async function commitTurn(
  h: Awaited<ReturnType<typeof createQaHarness>>,
  turnId: string,
  userText: string,
  aiText: string,
  input: Record<string, unknown>,
): Promise<any> {
  h.startTurn("a1", turnId);
  const staged = await h.requestChoices("a1", input);
  assert.equal(staged.ok, true, `stage ${turnId}: ${JSON.stringify(staged)}`);
  h.endTurn("a1");
  const prev = h.paseo.timelineEntries.get("a1") ?? [];
  const base = prev.reduce((m, e) => Math.max(m, e.seqEnd ?? e.seqStart), 0);
  let seq = base;
  const entries = [userEntry(turnId, ++seq, userText)];
  entries.push(toolEntry(turnId, ++seq, input, { callId: `call-${turnId}` }));
  entries.push(assistantEntry(turnId, ++seq, aiText));
  h.paseo.setTimeline("a1", [...prev, ...entries]);
  await h.turnAfter("a1", turnId);
  return staged;
}

function singleCardTopicScenario(note?: string) {
  const expiresAt = NOW0 + TTL;
  return {
    topics: [topic(1, {
      title: "R184 待确认", unreadAssistant: true,
      awaiting: { cardIds: ["c-1"], expiresAt },
      cardBindings: [{ cardId: "c-1", callId: "call-c-1", turnId: "t-1", attachedAt: NOW0, roundSeq: 1 } as any],
    })],
    cards: [card("c-1", { title: "R184 卡片", ...(note ? { hint: note } : {}) })],
  };
}

test("R184-a 同话题续轮：第 1 轮发送显式消费后第 2 轮延续同一 topicId，get_topic 只返回新轮次且绝不重显旧轮", async () => {
  let now = NOW0 + 10_000;
  const h = await createQaHarness({ now: () => now });
  try {
    const firstInput = validCardInput({
      title: "第一轮方案确认", shortTitle: "R184 同话题续轮", mode: "single",
      items: [{ id: "a", label: "方案 A", defaultChecked: true }, { id: "b", label: "方案 B" }],
      actions: [{ id: "confirm", label: "确认", kind: "primary", submitsSelections: true }],
    });
    await commitTurn(h, "t-r184-r1", "第一轮问题：选择哪个方案？", "ROUND-ONE-ASSISTANT-MARKER 第一轮完整回答。", firstInput);
    let st = readState(h);
    assert.deepEqual(Object.keys(st.qa.topics), ["qa-1"]);
    assert.deepEqual(st.qa.topics["qa-1"]!.awaiting?.cardIds, ["c-1"]);
    const sentRound1 = await h.callControl({ agentId: "a1", action: "submit_batch", cards: [{ cardId: "c-1", actionId: "confirm", selectedIds: ["a"] }] });
    assert.equal(sentRound1.ok, true, JSON.stringify(sentRound1));
    await sleep(20);
    st = readState(h);
    assert.equal(st.qa.topics["qa-1"]!.awaiting, null, "round 1 card consumed");
    assert.equal(st.qa.topics["qa-1"]!.unreadAssistant, false);
    assert.equal(st.qa.review.actionableCount, 0);

    now += 5000;
    const secondInput = validCardInput({
      title: "第二轮补充确认", shortTitle: "R184 同话题续轮", mode: "single",
      items: [{ id: "x", label: "继续执行", defaultChecked: true }, { id: "y", label: "暂停" }],
      actions: [{ id: "confirm", label: "确认", kind: "primary", submitsSelections: true }],
    });
    await commitTurn(h, "t-r184-r2", "第二轮问题：是否继续按新方案执行？", "ROUND-TWO-ASSISTANT-MARKER 第二轮全新回答。", secondInput);
    st = readState(h);
    assert.deepEqual(Object.keys(st.qa.topics), ["qa-1"], "continuation stays under the exact same topicId");
    assert.equal(st.qa.topics["qa-1"]!.turnCount, 2);
    assert.deepEqual((st.qa.topics["qa-1"] as any).awaiting?.cardIds, ["c-2"]);
    const got = await h.callControl({ agentId: "a1", action: "get_topic", topicId: "qa-1" });
    assert.equal(got.ok, true, JSON.stringify(got));
    const dumped = JSON.stringify(got.rounds);
    assert.ok(dumped.includes("ROUND-TWO-ASSISTANT-MARKER"), "new round content returned");
    assert.ok(!dumped.includes("ROUND-ONE-ASSISTANT-MARKER"), `old consumed round must never be re-served: ${dumped.slice(0, 500)}`);
    assert.ok(!dumped.includes("第一轮完整回答"), "old round prose hidden");
    assert.equal(got.rounds.length, 1);
    assert.equal((got.rounds[0] as any).roundSeq, 2, "rendered round carries explicit monotonic ordinal > consumed boundary");
    assert.equal((st.qa.topics["qa-1"] as any).consumedUpToRoundSeq, 1, "explicit send advanced consumed round boundary to round 1");
  } finally { await h.dispose(); }
});

test("R184-b 慢 sendPrompt 3000ms：submit_batch <200ms 返回 queued、review 立刻归零，后台约 3s 后静默 sent 且只发一次", async () => {
  let now = NOW0 + 20_000;
  const h = await createQaHarness({ now: () => now });
  try {
    const { topics, cards } = singleCardTopicScenario();
    seed(h, topics, cards);
    now += 100;
    h.paseo.setSendImpl(async () => { await sleep(3000); });
    const started = performance.now();
    const res = await h.callControl({
      agentId: "a1", action: "submit_batch",
      cards: [{ cardId: "c-1", actionId: "confirm", selectedIds: ["a"], note: "慢发送备注" }],
    });
    const elapsed = performance.now() - started;
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.delivery, "queued", "first phase must return queued without waiting for sendPrompt");
    assert.ok(elapsed < 200, `local durable acceptance must return in <200ms, got ${elapsed.toFixed(1)}ms`);
    const immediate = readState(h);
    const queuedSub = immediate.choices.cards["c-1"]!.submission as any;
    assert.equal(queuedSub.delivery, "queued");
    assert.equal(queuedSub.sendFailed, false);
    assert.equal(queuedSub.messageId, res.messageId);
    assert.equal(queuedSub.note, "慢发送备注");
    assert.ok(typeof queuedSub.queuedPayloadText === "string" && queuedSub.queuedPayloadText.includes("慢发送备注"));
    assert.ok(Array.isArray(queuedSub.queuedWatermarkSnapshot) && queuedSub.queuedWatermarkSnapshot.length > 0, "consumption watermark snapshot persisted with the card attempt");
    assert.equal(immediate.qa.review.actionableCount, 0, "capsule projection drops immediately after first phase");
    assert.equal(immediate.qa.review.pendingCount, 0);
    assert.equal(immediate.qa.review.unreadCount, 0);
    assert.equal(immediate.qa.topics["qa-1"]!.awaiting, null);
    assert.equal((immediate.qa.topics["qa-1"] as any).consumedUpToRoundSeq, 1);
    assert.equal(immediate.outbox?.jobs?.length, 1);
    assert.equal(immediate.outbox.jobs[0].status, "queued");
    assert.equal(immediate.outbox.jobs[0].queuedPayloadText, queuedSub.queuedPayloadText);
    await waitFor(() => h.paseo.calls.send.length === 1 ? true : null, 500, "background delivery wakes once the local worker read completes");
    assert.equal(h.paseo.calls.send.length, 1, "background delivery already started once");
    const sent = await waitFor(() => {
      const s = readState(h);
      return s.choices.cards["c-1"]!.submission!.delivery === "sent" ? s : null;
    }, 4500, "background queued -> sent");
    assert.equal(sent.qa.review.actionableCount, 0, "success keeps capsule hidden");
    assert.equal(sent.outbox.jobs[0].status, "sent");
    assert.equal(h.paseo.calls.send.length, 1, "slow host send is invoked exactly once");
    const call = h.paseo.calls.send[0]!;
    assert.equal(call.messageId, res.messageId);
    assert.equal(call.text, queuedSub.queuedPayloadText, "sent payload byte-identical to persisted queuedPayloadText");
    assert.equal(call.activeTurnBehavior, "queue");
  } finally { await h.dispose(); }
});

test("R184-c 后台瞬时失败：probe 确认未送达后同 messageId + 逐字节同 queuedPayloadText 自动静默重试成功", async () => {
  let now = NOW0 + 30_000;
  const h = await createQaHarness({ now: () => now, queueRetryDelaysMs: [25, 25, 25] });
  try {
    const { topics, cards } = singleCardTopicScenario();
    seed(h, topics, cards);
    now += 100;
    let attempts = 0;
    h.paseo.setSendImpl(async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("模拟瞬时网络超时");
    });
    const res = await h.callControl({
      agentId: "a1", action: "submit_batch",
      cards: [{ cardId: "c-1", actionId: "confirm", selectedIds: ["a"], note: "瞬时失败重试备注" }],
    });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.delivery, "queued");
    const queued = readState(h);
    const sub = queued.choices.cards["c-1"]!.submission as any;
    assert.equal(sub.delivery, "queued");
    const sent = await waitFor(() => {
      const s = readState(h);
      return s.choices.cards["c-1"]!.submission!.delivery === "sent" ? s : null;
    }, 1500, "transient failure retried to sent");
    assert.equal(h.paseo.calls.send.length, 2, "exactly one automatic retry was needed");
    assert.equal(h.paseo.calls.send[0]!.messageId, sub.messageId);
    assert.equal(h.paseo.calls.send[1]!.messageId, sub.messageId, "retry reuses the exact same messageId");
    assert.equal(h.paseo.calls.send[0]!.text, h.paseo.calls.send[1]!.text, "retry payload byte-identical");
    assert.equal(h.paseo.calls.send[1]!.text, sub.queuedPayloadText);
    assert.equal(sent.choices.cards["c-1"]!.submission!.note, "瞬时失败重试备注");
    assert.equal(sent.outbox.jobs[0].status, "sent");
    assert.equal(sent.outbox.jobs[0].attempts, 1, "one automatic retry consumed");
    assert.equal(sent.qa.review.actionableCount, 0);
  } finally { await h.dispose(); }
});

test("R184-d 后台重试耗尽：原子回翻 send_failed、重新挂回 awaiting 与 review、完整保留选项/备注/补充正文并可手动重试成功", async () => {
  let now = NOW0 + 40_000;
  const h = await createQaHarness({ now: () => now, queueRetryDelaysMs: [15, 15, 15] });
  try {
    const expiresAt = NOW0 + TTL;
    const topics = [topic(1, {
      title: "R184 批量回翻", unreadAssistant: true,
      awaiting: { cardIds: ["c-1", "c-2"], expiresAt },
      cardBindings: [
        { cardId: "c-1", callId: "call-c-1", turnId: "t-1", attachedAt: NOW0, roundSeq: 1 } as any,
        { cardId: "c-2", callId: "call-c-2", turnId: "t-1", attachedAt: NOW0, roundSeq: 1 } as any,
      ],
    })];
    const cards = [card("c-1", { title: "保留卡片一" }), card("c-2", { title: "保留卡片二" })];
    seed(h, topics, cards);
    now += 100;
    h.paseo.setSendImpl(async () => { throw new Error("模拟网络超时持续存在"); });
    const payload = {
      agentId: "a1", action: "submit_batch",
      cards: [
        { cardId: "c-1", actionId: "confirm", selectedIds: ["a"], note: "第一张保留备注" },
        { cardId: "c-2", actionId: "revise_only", selectedIds: ["b"], note: "第二张按备注修改" },
      ],
      text: "保留补充正文：批注与底栏说明必须原样留下",
    };
    const initial = await h.callControl(payload);
    assert.equal(initial.ok, true, JSON.stringify(initial));
    assert.equal(initial.delivery, "queued");
    const accepted = readState(h);
    const acceptedText = (accepted.choices.cards["c-1"]!.submission as any).queuedPayloadText as string;
    assert.ok(acceptedText.includes("保留补充正文"));
    assert.equal(accepted.qa.review.actionableCount, 0, "accepted stage one hides capsule while background retries");
    assert.equal((accepted.qa.topics["qa-1"] as any).consumedUpToRoundSeq, 1);
    const failed = await waitFor(() => {
      const s = readState(h);
      return s.outbox?.jobs?.[0]?.status === "failed" ? s : null;
    }, 2500, "terminal background failure");
    assert.equal(h.paseo.calls.send.length, 4, "initial attempt + 3 bounded automatic retries");
    for (const call of h.paseo.calls.send) {
      assert.equal(call.messageId, initial.messageId);
      assert.equal(call.text, acceptedText, "every retry sends the exact same queued payload text");
    }
    for (const [id, action, selectedIds, note] of [
      ["c-1", "confirm", ["a"], "第一张保留备注"],
      ["c-2", "revise_only", [], "第二张按备注修改"],
    ] as const) {
      const sub = failed.choices.cards[id]!.submission as any;
      assert.equal(sub.delivery, "failed", `${id} rolled back to failed`);
      assert.equal(sub.sendFailed, true);
      assert.equal(sub.action, action);
      assert.deepEqual(sub.selectedIds, [...selectedIds]);
      assert.equal(sub.note, note);
      assert.equal(sub.queuedPayloadText, acceptedText, "queued payload retained on failed card");
    }
    assert.deepEqual([...(failed.qa.topics["qa-1"]!.awaiting?.cardIds ?? [])].sort(), ["c-1", "c-2"], "both cards re-attached to awaiting");
    assert.equal(failed.qa.topics["qa-1"]!.unreadAssistant, true, "previous unread state restored");
    assert.equal(failed.qa.topics["qa-1"]!.settledAt, null);
    assert.equal((failed.qa.topics["qa-1"] as any).consumedUpToRoundSeq ?? 0, 0, "failed consumption watermark rolled back to snapshot");
    assert.equal(failed.qa.review.pendingCount, 1);
    assert.equal(failed.qa.review.actionableCount, 1, "review capsule lights up again");
    assert.deepEqual(failed.qa.review.items.map(i => i.topicId), ["qa-1"]);
    assert.equal(failed.outbox.jobs[0].status, "failed");
    assert.equal(failed.outbox.jobs[0].attempts, 3);
    assert.equal(failed.outbox.jobs[0].queuedPayloadText, acceptedText);

    // Manual retry after inspecting the failed form: input is intact, so the same submission succeeds.
    h.paseo.setSendImpl(async () => {});
    now += 500;
    const retry = await h.callControl(payload);
    assert.equal(retry.ok, true, JSON.stringify(retry));
    assert.equal(retry.delivery, "queued");
    const sent = await waitFor(() => {
      const s = readState(h);
      return s.choices.cards["c-1"]!.submission!.delivery === "sent" && s.choices.cards["c-2"]!.submission!.delivery === "sent" ? s : null;
    }, 1500, "manual retry delivered");
    assert.equal(h.paseo.calls.send.length, 5, "manual retry delivers once more");
    const retrySend = h.paseo.calls.send[4]!;
    assert.equal(retrySend.messageId, initial.messageId, "same failed form reuses its identity");
    assert.equal(retrySend.text, acceptedText, "same failed form resends byte-identical payload");
    assert.equal(sent.choices.cards["c-1"]!.submission!.note, "第一张保留备注");
    assert.equal(sent.choices.cards["c-2"]!.submission!.note, "第二张按备注修改");
    assert.equal(sent.qa.topics["qa-1"]!.awaiting, null);
    assert.equal(sent.qa.review.actionableCount, 0);
  } finally { await h.dispose(); }
});

test("R184-e 纯文字/批注 cards:[]：同样秒级入队；同载荷并发双击共享一次投递绝不双发", async () => {
  let now = NOW0 + 50_000;
  const h = await createQaHarness({ now: () => now, queueRetryDelaysMs: [25, 25, 25] });
  try {
    const topics = [topic(1, { title: "R184 纯文字入队", unreadAssistant: true })];
    seed(h, topics, [], { readUpToSeq: 0 });
    now += 100;
    let actualSends = 0;
    h.paseo.setSendImpl(async () => { actualSends += 1; await sleep(350); });
    const payload = { agentId: "a1", action: "submit_batch", cards: [], text: "保留补充正文：纯文字与批注同样秒级入队", consumeUnreadUpToSeq: 1 };
    const started = performance.now();
    const [r1, r2] = await Promise.all([h.callControl(payload), h.callControl(payload)]);
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 200, `cards:[] local acceptance must also return in <200ms, got ${elapsed.toFixed(1)}ms`);
    assert.equal(r1.ok, true, JSON.stringify(r1));
    assert.equal(r2.ok, true, JSON.stringify(r2));
    assert.equal(r1.delivery, "queued");
    assert.equal(r2.delivery, "queued");
    assert.equal(r1.messageId, r2.messageId, "double-click shares one deterministic messageId");
    const queued = readState(h);
    assert.equal(queued.qa.review.actionableCount, 0, "cursor consumption and capsule drop happen at first phase");
    assert.equal(queued.qa.topics["qa-1"]!.unreadAssistant, false);
    assert.equal((queued.qa.topics["qa-1"] as any).consumedUpToRoundSeq, 1);
    assert.equal(queued.outbox?.jobs?.length, 1, "only one durable job exists for the double-click");
    assert.equal(queued.outbox.jobs[0].kind, "text");
    assert.equal(queued.outbox.jobs[0].queuedPayloadText, payload.text);
    assert.equal(queued.outbox.jobs[0].status, "queued");
    await waitFor(() => h.paseo.calls.send.length === 1 ? true : null, 500, "pure text background worker started");
    assert.equal(h.paseo.calls.send.length, 1, "host send triggered once, still sleeping");
    const sent = await waitFor(() => {
      const s = readState(h);
      return s.outbox?.jobs?.[0]?.status === "sent" ? s : null;
    }, 1500, "pure text background delivery");
    assert.equal(actualSends, 1, "exactly one actual transport send");
    assert.equal(h.paseo.calls.send.length, 1);
    assert.equal(h.paseo.calls.send[0]!.text, payload.text);
    assert.equal(h.paseo.calls.send[0]!.messageId, r1.messageId);
    assert.equal(h.paseo.calls.send[0]!.activeTurnBehavior, "queue");
    assert.equal(sent.qa.review.actionableCount, 0);
  } finally { await h.dispose(); }
});

test("R184-f 冷启动/重启恢复：残留 delivery:queued 的持久化记录在全新处理器实例启动后自动补发并推进 sent", async () => {
  let now = NOW0 + 60_000;
  const h1 = await createQaHarness({ now: () => now, queueRetryDelaysMs: [20, 20, 20] });
  const sharedPaseo = h1.paseo;
  const archiveRoot = h1.archiveRoot;
  let h2: Awaited<ReturnType<typeof createQaHarness>> | null = null;
  try {
    const expiresAt = NOW0 + TTL;
    const cardRecord = card("c-1", { title: "重启前已本地受理的卡片" });
    const messageId = "session-workbench:choices:a1:c-1";
    const submittedAt = NOW0 + 59_000;
    const baseSub = { action: "confirm", selectedIds: ["a"], note: "重启前待发备注", messageId, submittedAt };
    const payloadText = buildChoiceBatchSubmitMessage([{ card: cardRecord, submission: baseSub as any }], "重启前待发补充正文");
    const snapshot = [{ topicId: "qa-1", previous: 0, applied: 1 }];
    const queuedSub = {
      ...baseSub, delivery: "queued" as const, sendFailed: false,
      queuedPayloadText: payloadText, queuedWatermarkSnapshot: snapshot,
    };
    const cardWithQueued = { ...cardRecord, submission: queuedSub } as any;
    const T = NOW0 + 60_000;
    const qaTopic = topic(1, {
      title: "重启恢复事项", unreadAssistant: false, settledAt: T, revision: 2, updatedAt: T,
      awaiting: null,
      cardBindings: [{ cardId: "c-1", callId: "call-c-1", turnId: "t-1", roundSeq: 1, attachedAt: NOW0 } as any],
      ...( { consumedUpToRoundSeq: 1 } as any),
    } as any);
    const qaDoc: any = {
      version: 1, agentId: "a1", revision: 3, nextSeq: 1, readUpToSeq: 1, archivedAt: null, updatedAt: T,
      review: { alertRevision: 1, pendingCount: 0, unreadCount: 0, actionableCount: 0, earliestExpiresAt: null, items: [] },
      topics: { "qa-1": qaTopic },
    };
    qaDoc.review = deriveReview(qaDoc, T, 1);
    const choicesDoc: any = {
      version: 1, agentId: "a1", nextSeq: 2, archivedAt: null, updatedAt: T,
      cards: { "c-1": cardWithQueued },
    };
    const outboxDoc = {
      version: 1, agentId: "a1", nextSeq: 1, updatedAt: T,
      jobs: [{
        jobId: "qj-1", order: 1, kind: "cards", messageId, queuedPayloadText: payloadText,
        createdAt: T, submittedAt, status: "queued", attempts: 0, cardIds: ["c-1"],
        topicEffects: [{
          topicId: "qa-1", previousWatermark: 0, appliedWatermark: 1, previousUnreadAssistant: true,
          previousSettledAt: null, previousAwaitingCardIds: ["c-1"], submittedCardIds: ["c-1"],
        }],
      }],
    };
    const meta = sharedPaseo.ensure("a1").metadata;
    meta[QA_TOPICS_METADATA_KEY] = qaDoc;
    meta[CHOICES_METADATA_KEY] = choicesDoc;
    meta[OUTBOX_KEY] = outboxDoc;
    await h1.dispose();
    // Cold restart: brand-new tx/ChoiceService/QA handler over the same persisted host state.
    h2 = await createQaHarness({ now: () => now, paseo: sharedPaseo, archiveRoot, queueRetryDelaysMs: [20, 20, 20] });
    h2.qa.startRecovery(sharedPaseo.api as any);
    const sent = await waitFor(() => {
      const s = readState(h2!);
      return s.choices.cards["c-1"]!.submission!.delivery === "sent" ? s : null;
    }, 1500, "cold-start queued job drained");
    assert.equal(sharedPaseo.calls.send.length, 1, "residual queued record is sent exactly once after restart");
    const call = sharedPaseo.calls.send[0]!;
    assert.equal(call.messageId, messageId);
    assert.equal(call.text, payloadText, "recovered payload byte-identical to queuedPayloadText");
    assert.equal(call.activeTurnBehavior, "queue");
    assert.equal((sent.choices.cards["c-1"]!.submission as any).delivery, "sent");
    assert.equal((sent.choices.cards["c-1"]!.submission as any).note, "重启前待发备注");
    assert.equal(sent.outbox.jobs[0].status, "sent");
    assert.equal(sent.qa.review.actionableCount, 0);
  } finally {
    if (h2) await h2.dispose();
    else await h1.dispose();
  }
});

test("R184-g 部分提交绝不越过未提交卡所在轮次：第 2 轮只交一张仍保留第 2 轮，全部交完才推进边界并在重开隐藏整轮", async () => {
  let now = NOW0 + 70_000;
  const h = await createQaHarness({ now: () => now });
  try {
    const expiresAt = NOW0 + TTL;
    const r2 = topic(1, {
      title: "R184 部分提交水位", unreadAssistant: true, turnCount: 2, turnIds: ["t-r184-g1", "t-r184-g2"],
      lastAssistantTurnId: "t-r184-g2", consumedUpToRoundSeq: 1,
      awaiting: { cardIds: ["c-1", "c-2"], expiresAt },
      cardBindings: [
        { cardId: "c-1", callId: "call-g1", turnId: "t-r184-g2", roundSeq: 2, attachedAt: NOW0 } as any,
        { cardId: "c-2", callId: "call-g2", turnId: "t-r184-g2", roundSeq: 2, attachedAt: NOW0 } as any,
      ],
    });
    seed(h, [r2], [card("c-1", { title: "第二轮卡一" }), card("c-2", { title: "第二轮卡二" })]);
    h.paseo.setTimeline("a1", [
      userEntry("t-r184-g1", 1, "第一轮旧问题（已消费，不应重显）"),
      assistantEntry("t-r184-g1", 2, "OLD-G1-CONSUMED-MARKER"),
      userEntry("t-r184-g2", 3, "第二轮新问题（仍有待确认卡）"),
      assistantEntry("t-r184-g2", 4, "ROUND-G2-PENDING-MARKER"),
    ]);
    now += 100;
    const partial = await h.callControl({ agentId: "a1", action: "submit_batch", cards: [{ cardId: "c-1", actionId: "confirm", selectedIds: ["a"] }] });
    assert.equal(partial.ok, true, JSON.stringify(partial));
    assert.equal(partial.delivery, "queued");
    let st = readState(h);
    assert.equal((st.qa.topics["qa-1"] as any).consumedUpToRoundSeq, 1, "watermark stays below the pending sibling's round");
    assert.deepEqual(st.qa.topics["qa-1"]!.awaiting?.cardIds, ["c-2"]);
    assert.equal(st.qa.review.actionableCount, 1, "unsubmitted c-2 keeps the capsule alive");
    const partialView = await h.callControl({ agentId: "a1", action: "get_topic", topicId: "qa-1" });
    assert.equal(partialView.ok, true);
    assert.equal(partialView.rounds.length, 1, "pending round 2 still renders after partial submit");
    assert.equal((partialView.rounds[0] as any).roundSeq, 2);
    assert.ok(JSON.stringify(partialView.rounds).includes("ROUND-G2-PENDING-MARKER"));
    assert.ok(!JSON.stringify(partialView.rounds).includes("OLD-G1-CONSUMED-MARKER"));
    const round2Dump = JSON.stringify(partialView.rounds);

    now += 100;
    const rest = await h.callControl({ agentId: "a1", action: "submit_batch", cards: [{ cardId: "c-2", actionId: "confirm", selectedIds: ["b"] }] });
    assert.equal(rest.ok, true, JSON.stringify(rest));
    const done = await waitFor(() => {
      const s = readState(h);
      return s.choices.cards["c-2"]!.submission?.delivery === "sent" && s.choices.cards["c-1"]!.submission?.delivery === "sent" ? s : null;
    }, 1500, "both batch rounds delivered");
    assert.equal((done.qa.topics["qa-1"] as any).consumedUpToRoundSeq, 2, "watermark advances to round 2 only after every pending card is submitted");
    assert.equal(done.qa.topics["qa-1"]!.awaiting, null);
    assert.equal(done.qa.review.actionableCount, 0);
    const consumedView = await h.callControl({ agentId: "a1", action: "get_topic", topicId: "qa-1" });
    assert.equal(consumedView.ok, true);
    assert.equal(consumedView.rounds.length, 0, "reopening after full consumption hides the completed round entirely");
    assert.ok(round2Dump.includes("t-r184-g2"));
  } finally { await h.dispose(); }
});

test("R184-h 纯文字 cards:[] 后台重试耗尽：恢复 unread/readUpToSeq/水位并重亮胶囊，保留原文，手动重试复用原 ID 成功", async () => {
  let now = NOW0 + 80_000;
  const h = await createQaHarness({ now: () => now, queueRetryDelaysMs: [12, 12, 12] });
  try {
    seed(h, [topic(1, { title: "R184 纯文字失败回翻", unreadAssistant: true })], [], { readUpToSeq: 0 });
    now += 100;
    h.paseo.setSendImpl(async () => { throw new Error("模拟网络超时持续存在"); });
    const text = "纯文字补充正文必须完整保留用于重试";
    const accepted = await h.callControl({ agentId: "a1", action: "submit_batch", cards: [], text, consumeUnreadUpToSeq: 1 });
    assert.equal(accepted.ok, true, JSON.stringify(accepted));
    assert.equal(accepted.delivery, "queued");
    const immediate = readState(h);
    assert.equal(immediate.qa.topics["qa-1"]!.unreadAssistant, false);
    assert.equal(immediate.qa.readUpToSeq, 1);
    assert.equal((immediate.qa.topics["qa-1"] as any).consumedUpToRoundSeq, 1);
    assert.equal(immediate.qa.review.actionableCount, 0);
    const failed = await waitFor(() => {
      const s = readState(h);
      return s.outbox?.jobs?.[0]?.status === "failed" ? s : null;
    }, 2500, "pure text retries exhausted");
    assert.equal(h.paseo.calls.send.length, 4);
    for (const call of h.paseo.calls.send) {
      assert.equal(call.messageId, accepted.messageId);
      assert.equal(call.text, text);
    }
    assert.equal(failed.qa.topics["qa-1"]!.unreadAssistant, true, "pure unread re-lit for retry");
    assert.equal(failed.qa.topics["qa-1"]!.settledAt, null);
    assert.equal((failed.qa.topics["qa-1"] as any).consumedUpToRoundSeq ?? 0, 0, "round watermark restored");
    assert.equal(failed.qa.readUpToSeq ?? 0, 0, "cumulative cursor restored to pre-consumption snapshot");
    assert.equal(failed.qa.review.unreadCount, 1);
    assert.equal(failed.qa.review.actionableCount, 1, "capsule lights up again after pure-text terminal failure");
    assert.deepEqual(failed.qa.review.items.map(i => i.topicId), ["qa-1"]);
    assert.equal(failed.outbox.jobs[0].kind, "text");
    assert.equal(failed.outbox.jobs[0].queuedPayloadText, text, "original text kept in failed durable job");

    h.paseo.setSendImpl(async () => {});
    now += 200;
    const retry = await h.callControl({ agentId: "a1", action: "submit_batch", cards: [], text, consumeUnreadUpToSeq: 1 });
    assert.equal(retry.ok, true, JSON.stringify(retry));
    assert.equal(retry.delivery, "queued");
    assert.equal(retry.messageId, accepted.messageId, "manual retry reuses the failed idempotency key so a late old success can never double-deliver under a second key");
    const sent = await waitFor(() => {
      const s = readState(h);
      return s.outbox?.jobs?.[1]?.status === "sent" ? s : null;
    }, 1500, "pure text manual retry delivered");
    assert.equal(h.paseo.calls.send.length, 5);
    assert.equal(h.paseo.calls.send[4]!.text, text, "manual pure-text retry sends the original body again");
    assert.equal(h.paseo.calls.send[4]!.messageId, retry.messageId);
    assert.equal(retry.messageId, accepted.messageId);
    assert.equal(sent.qa.topics["qa-1"]!.unreadAssistant, false);
    assert.equal((sent.qa.topics["qa-1"] as any).consumedUpToRoundSeq, 1);
    assert.equal(sent.qa.review.actionableCount, 0);
  } finally { await h.dispose(); }
});

test("R184-i 独立兄弟提交先推进水位后，前一张后台失败仍将水位压回待确认卡轮次之前并恢复该轮上下文", async () => {
  let now = NOW0 + 90_000;
  const h = await createQaHarness({ now: () => now, queueRetryDelaysMs: [15], queueSendTimeoutMs: 35, queuePersistRetryMs: 5 });
  try {
    const expiresAt = NOW0 + TTL;
    const r2 = topic(1, {
      title: "R184 兄弟失败水位封顶", unreadAssistant: true, consumedUpToRoundSeq: 1, turnCount: 2, turnIds: ["t-r184-i1", "t-r184-i2"],
      lastAssistantTurnId: "t-r184-i2", awaiting: { cardIds: ["c-1", "c-2"], expiresAt },
      cardBindings: [
        { cardId: "c-1", callId: "call-i1", turnId: "t-r184-i2", roundSeq: 2, attachedAt: NOW0 } as any,
        { cardId: "c-2", callId: "call-i2", turnId: "t-r184-i2", roundSeq: 2, attachedAt: NOW0 } as any,
      ],
    });
    seed(h, [r2], [card("c-1", { title: "第二轮卡一" }), card("c-2", { title: "第二轮卡二" })]);
    h.paseo.setTimeline("a1", [
      userEntry("t-r184-i1", 1, "第一轮旧问题（已消费）"),
      assistantEntry("t-r184-i1", 2, "OLD-I1-CONSUMED-MARKER"),
      userEntry("t-r184-i2", 3, "第二轮仍有兄弟卡待确认的问题"),
      assistantEntry("t-r184-i2", 4, "ROUND-I2-FAILED-SIBLING-CONTEXT-MARKER"),
    ]);
    h.paseo.setSendImpl(async (_agentId, text) => {
      if (text.includes('"cardId":"c-1"')) throw new Error("模拟网络超时持续存在");
    });
    now += 100;
    // Both first phases commit before the FIFO worker settles either transport send. The second submission advances
    // watermark to 2 because c-1 already left awaiting; when c-1 later fails that newer watermark must still be capped.
    const first = await h.callControl({ agentId: "a1", action: "submit_batch", cards: [{ cardId: "c-1", actionId: "confirm", selectedIds: ["a"] }] });
    const second = await h.callControl({ agentId: "a1", action: "submit_batch", cards: [{ cardId: "c-2", actionId: "confirm", selectedIds: ["b"] }] });
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal(second.ok, true, JSON.stringify(second));
    assert.equal(first.delivery, "queued");
    assert.equal(second.delivery, "queued");
    const rolledBack = await waitFor(() => {
      const s = readState(h);
      const jobs = s.outbox?.jobs ?? [];
      return jobs.length === 2 && jobs.every((job: any) => job.status === "failed" || job.status === "sent")
        && s.choices.cards["c-1"]!.submission?.delivery === "failed"
        && s.choices.cards["c-2"]!.submission?.delivery === "sent" ? s : null;
    }, 3000, "c-1 failed and c-2 sent under FIFO");
    assert.equal(rolledBack.outbox.jobs[0].status, "failed");
    assert.equal(rolledBack.outbox.jobs[1].status, "sent");
    assert.deepEqual(rolledBack.qa.topics["qa-1"]!.awaiting?.cardIds, ["c-1"], "only the failed card is awaiting again");
    assert.equal(rolledBack.choices.cards["c-1"]!.submission?.sendFailed, true);
    assert.equal(rolledBack.choices.cards["c-2"]!.submission?.sendFailed, false);
    assert.equal((rolledBack.qa.topics["qa-1"] as any).consumedUpToRoundSeq, 1, "newer sibling consumption is compensated back below the restored awaiting card's round");
    assert.equal(rolledBack.qa.topics["qa-1"]!.unreadAssistant, true);
    assert.equal(rolledBack.qa.review.actionableCount, 1);
    const view = await h.callControl({ agentId: "a1", action: "get_topic", topicId: "qa-1" });
    assert.equal(view.ok, true);
    assert.equal(view.rounds.length, 1, "the restored failed card's round context must remain visible");
    assert.equal((view.rounds[0] as any).roundSeq, 2);
    assert.ok(JSON.stringify(view.rounds).includes("ROUND-I2-FAILED-SIBLING-CONTEXT-MARKER"));
    assert.ok(!JSON.stringify(view.rounds).includes("OLD-I1-CONSUMED-MARKER"));
  } finally { await h.dispose(); }
});

test("R184-j 纯文字同文后续：新助手轮到达后再次发送完全相同的文字必须是新意图，绝不被旧 sent 任务吞掉", async () => {
  let now = NOW0 + 100_000;
  const h = await createQaHarness({ now: () => now, queueRetryDelaysMs: [15, 15, 15] });
  try {
    seed(h, [topic(1, { title: "R184 同文后续", unreadAssistant: true, entrySeq: 1 })], [], { readUpToSeq: 0 });
    now += 100;
    const text = "继续";
    const first = await h.callControl({ agentId: "a1", action: "submit_batch", cards: [], text, consumeUnreadUpToSeq: 1, recovery: { followText: text } });
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal(first.delivery, "queued");
    const firstSent = await waitFor(() => {
      const s = readState(h);
      return s.outbox?.jobs?.[0]?.status === "sent" ? s : null;
    }, 1500, "first pure text sent");
    assert.equal((firstSent.qa.topics["qa-1"] as any).consumedUpToRoundSeq, 1);
    assert.equal("recovery" in firstSent.outbox.jobs[0], false, "R203: sent summary strips the raw recovery snapshot");
    assert.equal("queuedPayloadText" in firstSent.outbox.jobs[0], false, "R203: sent summary strips raw wire bytes");
    assert.match(String(firstSent.outbox.jobs[0].payloadHash), /^[a-f0-9]{64}$/, "sent summary retains the wire payload hash");
    const outgoing = h.paseo.calls.send[0]!;
    assert.match(String(outgoing.messageId), /^session-workbench:qa:follow:qa-1:/);

    now += 5000;
    h.startTurn("a1", "t-r184-j-reply");
    h.paseo.setTimeline("a1", [
      userEntry("t-r184-j-reply", 1, outgoing.text, { messageId: outgoing.messageId!, clientMessageId: outgoing.messageId! }),
      assistantEntry("t-r184-j-reply", 2, "主控给出新的完整回答，用户再次要求继续。"),
    ]);
    h.endTurn("a1");
    await h.turnAfter("a1", "t-r184-j-reply");
    const newRound = readState(h);
    assert.equal(newRound.qa.topics["qa-1"]!.turnCount, 2);
    assert.equal(newRound.qa.topics["qa-1"]!.unreadAssistant, true);
    assert.equal((newRound.qa.topics["qa-1"] as any).consumedUpToRoundSeq, 1);

    now += 5000;
    const second = await h.callControl({ agentId: "a1", action: "submit_batch", cards: [], text, consumeUnreadUpToSeq: 1, recovery: { followText: text } });
    assert.equal(second.ok, true, JSON.stringify(second));
    assert.equal(second.delivery, "queued", "new unread assistant round makes the identical text a new durable job, not an old sent replay");
    assert.notEqual(second.messageId, first.messageId);
    const delivered = await waitFor(() => {
      const s = readState(h);
      return s.outbox?.jobs?.length === 2 && s.outbox.jobs[1]?.status === "sent" ? s : null;
    }, 1500, "second identical follow-up delivered");
    assert.equal(h.paseo.calls.send.length, 2, "both deliberate follow-ups are actually delivered");
    assert.equal(h.paseo.calls.send[0]!.text, text);
    assert.equal(h.paseo.calls.send[1]!.text, text);
    assert.equal(h.paseo.calls.send[1]!.messageId, second.messageId);
    assert.equal(delivered.qa.topics["qa-1"]!.unreadAssistant, false);
    assert.equal((delivered.qa.topics["qa-1"] as any).consumedUpToRoundSeq, 2, "second acceptance consumes the newly visible round too");
    assert.equal(delivered.qa.review.actionableCount, 0);
  } finally { await h.dispose(); }
});

test("R184-k 纯文字超时后手动重试复用同一幂等键；旧传输迟到成功只收敛同一任务，绝不出现第二个不同 ID 的双发", async () => {
  let now = NOW0 + 110_000;
  const h = await createQaHarness({ now: () => now, queueRetryDelaysMs: [], queueSendTimeoutMs: 25, queuePersistRetryMs: 5 });
  try {
    seed(h, [topic(1, { title: "R184 迟到成功同键", unreadAssistant: true })], [], { readUpToSeq: 0 });
    now += 100;
    const firstTransport: { release?: () => void } = {};
    let actualCalls = 0;
    h.paseo.setSendImpl(async () => {
      actualCalls += 1;
      if (actualCalls === 1) await new Promise<void>(resolve => { firstTransport.release = resolve; });
    });
    const text = "同一条纯文字超时后手动重试";
    const accepted = await h.callControl({ agentId: "a1", action: "submit_batch", cards: [], text, consumeUnreadUpToSeq: 1, recovery: { followText: text } });
    assert.equal(accepted.ok, true, JSON.stringify(accepted));
    assert.equal(accepted.delivery, "queued");
    const failed = await waitFor(() => {
      const s = readState(h);
      return s.outbox?.jobs?.[0]?.status === "failed" ? s : null;
    }, 1500, "first timed-out pure text job terminally failed");
    assert.equal(failed.outbox.jobs[0].messageId, accepted.messageId);
    assert.equal(typeof firstTransport.release, "function", "old transport promise is still pending after terminal timeout");
    now += 200;
    const retry = await h.callControl({ agentId: "a1", action: "submit_batch", cards: [], text, consumeUnreadUpToSeq: 1, recovery: { followText: text } });
    assert.equal(retry.ok, true, JSON.stringify(retry));
    assert.equal(retry.delivery, "queued");
    assert.equal(retry.messageId, accepted.messageId, "manual retry reuses failed idempotency key, not a fresh suffix");
    const retrySent = await waitFor(() => {
      const s = readState(h);
      return s.outbox?.jobs?.length === 2 && s.outbox.jobs[1]?.status === "sent" ? s : null;
    }, 1500, "manual retry delivered");
    assert.equal(retrySent.outbox.jobs[1].messageId, accepted.messageId);
    assert.equal("queuedPayloadText" in retrySent.outbox.jobs[1], false, "R203: sent retry summary strips raw wire bytes");
    assert.equal(retrySent.outbox.jobs[1].payloadHash, retrySent.outbox.jobs[0].payloadHash, "sent retry summary keeps the failed original wire payload hash");
    // The old transport promise now reports late success after the retry already succeeded.
    firstTransport.release!();
    const converged = await waitFor(() => {
      const s = readState(h);
      return s.outbox?.jobs?.[0]?.status === "sent" && s.outbox?.jobs?.[1]?.status === "sent" ? s : null;
    }, 1500, "late success converged old failed job");
    assert.equal(h.paseo.calls.send.length, 2, "only the original timed-out call and the explicit manual retry invoked transport");
    assert.equal(h.paseo.calls.send[0]!.messageId, accepted.messageId);
    assert.equal(h.paseo.calls.send[1]!.messageId, accepted.messageId, "both transport invocations carry one identical idempotency key so the host can deliver at most once");
    assert.equal(h.paseo.calls.send[0]!.text, text);
    assert.equal(h.paseo.calls.send[1]!.text, text);
    assert.equal(converged.outbox.jobs[0].status, "sent");
    assert.equal(converged.outbox.jobs[1].status, "sent");
    assert.equal(converged.qa.topics["qa-1"]!.unreadAssistant, false);
    assert.equal((converged.qa.topics["qa-1"] as any).consumedUpToRoundSeq, 1);
    assert.equal(converged.qa.review.actionableCount, 0);
  } finally { await h.dispose(); }
});

test("R184-l 批注恢复快照接受真实空 rowId；重新格式化的手动重试仍复用失败 ID 且发送原始持久化字节，绝不触发宿主同键异指纹冲突", async () => {
  let now = NOW0 + 120_000;
  const h = await createQaHarness({ now: () => now, queueRetryDelaysMs: [], queueSendTimeoutMs: 25, queuePersistRetryMs: 5 });
  try {
    seed(h, [topic(1, { title: "R184 批注同键同字节", unreadAssistant: true })], [], { readUpToSeq: 0 });
    now += 100;
    const transport: { release?: () => void } = {};
    let actualCalls = 0;
    h.paseo.setSendImpl(async () => {
      actualCalls += 1;
      if (actualCalls === 1) await new Promise<void>(resolve => { transport.release = resolve; });
    });
    const recovery = {
      followText: "解释这几处风险",
      annotations: [{
        question: "这里的回滚边界是什么？",
        anchor: { messageId: "qa-round-message-1", rowId: "", start: 0, end: 4, quote: "回滚边界", prefix: "", suffix: "" },
      }],
    };
    const originalWire = "解释这几处风险\n\n<chat-annotations>\nbatch: batch-ORIGINAL\n### 批注 1\n问题：这里的回滚边界是什么？\n</chat-annotations>";
    const reformattedWire = "解释这几处风险\n\n<chat-annotations>\nbatch: batch-NEW-UUID\n### 批注 1\n问题：这里的回滚边界是什么？\n</chat-annotations>";
    const accepted = await h.callControl({ agentId: "a1", action: "submit_batch", cards: [], text: originalWire, consumeUnreadUpToSeq: 1, recovery });
    assert.equal(accepted.ok, true, `empty-rowId annotation recovery must pass strict input parsing: ${JSON.stringify(accepted)}`);
    assert.equal(accepted.delivery, "queued");
    const failed = await waitFor(() => {
      const s = readState(h);
      return s.outbox?.jobs?.[0]?.status === "failed" ? s : null;
    }, 1500, "annotation first attempt terminally failed");
    assert.equal(failed.outbox.jobs[0].queuedPayloadText, originalWire);
    assert.equal(failed.outbox.jobs[0].recovery.annotations[0].anchor.rowId, "", "empty rowId persisted in recovery snapshot");
    assert.equal(typeof transport.release, "function");
    now += 200;
    const retry = await h.callControl({ agentId: "a1", action: "submit_batch", cards: [], text: reformattedWire, consumeUnreadUpToSeq: 1, recovery });
    assert.equal(retry.ok, true, JSON.stringify(retry));
    assert.equal(retry.delivery, "queued");
    assert.equal(retry.messageId, accepted.messageId, "same raw annotation intent reuses the failed host key despite a new random batch id");
    const retrySent = await waitFor(() => {
      const s = readState(h);
      return s.outbox?.jobs?.length === 2 && s.outbox.jobs[1]?.status === "sent" ? s : null;
    }, 1500, "annotation retry delivered");
    assert.equal(retrySent.outbox.jobs[1].messageId, accepted.messageId);
    assert.equal("queuedPayloadText" in retrySent.outbox.jobs[1], false, "R203: sent retry summary strips raw wire bytes");
    assert.equal(retrySent.outbox.jobs[1].payloadHash, retrySent.outbox.jobs[0].payloadHash, "reused key keeps the original persisted wire payload hash, not reformatted bytes");
    assert.equal(h.paseo.calls.send.length, 2);
    assert.equal(h.paseo.calls.send[0]!.messageId, accepted.messageId);
    assert.equal(h.paseo.calls.send[1]!.messageId, accepted.messageId);
    assert.equal(h.paseo.calls.send[0]!.text, originalWire);
    assert.equal(h.paseo.calls.send[1]!.text, originalWire, "same id + byte-identical payload on manual retry");
    transport.release!();
    const converged = await waitFor(() => {
      const s = readState(h);
      return s.outbox?.jobs?.every((job: any) => job.status === "sent") ? s : null;
    }, 1500, "late old annotation success converges");
    assert.equal(h.paseo.calls.send.length, 2, "late success never triggers another send");
    assert.equal(converged.outbox.jobs[0].messageId, converged.outbox.jobs[1].messageId);
    assert.equal(converged.qa.topics["qa-1"]!.unreadAssistant, false);
    assert.equal(converged.qa.review.actionableCount, 0);
  } finally { await h.dispose(); }
});

test("R184-m 宿主回执 pending→outcome_unknown：同键手动重试也耗尽后旧回执成功，原任务与所有同键同字节重试记录一并收敛 sent 且不再误判待重试", async () => {
  let now = NOW0 + 130_000;
  const h = await createQaHarness({ now: () => now, queueRetryDelaysMs: [5, 5], queueSendTimeoutMs: 25, queuePersistRetryMs: 5 });
  try {
    seed(h, [topic(1, { title: "R184 同键重试耗尽后旧成功", unreadAssistant: true })], [], { readUpToSeq: 0 });
    now += 100;
    const firstTransport: { release?: () => void } = {};
    let actualCalls = 0;
    h.paseo.setSendImpl(async () => {
      actualCalls += 1;
      // Authority contract: while the first receipt for this key is pending, same-key sends throw outcome_unknown.
      if (actualCalls === 1) await new Promise<void>(resolve => { firstTransport.release = resolve; });
      else throw new Error("agent_request_outcome_unknown");
    });
    const text = "同键回执未定期间重试也失败，稍后原始成功";
    const accepted = await h.callControl({ agentId: "a1", action: "submit_batch", cards: [], text, consumeUnreadUpToSeq: 1, recovery: { followText: text } });
    assert.equal(accepted.ok, true, JSON.stringify(accepted));
    assert.equal(accepted.delivery, "queued");
    const firstFailed = await waitFor(() => {
      const s = readState(h);
      return s.outbox?.jobs?.[0]?.status === "failed" ? s : null;
    }, 2500, "original attempt exhausted while host receipt still pending");
    assert.equal(firstFailed.outbox.jobs[0].attempts, 2);
    assert.equal(actualCalls, 3, "initial timeout + two automatic uncertain retries");
    assert.equal(typeof firstTransport.release, "function");
    assert.equal(firstFailed.qa.topics["qa-1"]!.unreadAssistant, true, "local failure rolled QA back awaiting manual retry");
    assert.equal(firstFailed.qa.review.actionableCount, 1);

    now += 200;
    const retry = await h.callControl({ agentId: "a1", action: "submit_batch", cards: [], text, consumeUnreadUpToSeq: 1, recovery: { followText: text } });
    assert.equal(retry.ok, true, JSON.stringify(retry));
    assert.equal(retry.delivery, "queued");
    assert.equal(retry.messageId, accepted.messageId);
    const bothFailed = await waitFor(() => {
      const s = readState(h);
      return s.outbox?.jobs?.length === 2 && s.outbox.jobs[1]?.status === "failed" ? s : null;
    }, 2500, "manual retry also exhausted under outcome_unknown");
    assert.equal(bothFailed.outbox.jobs[1].messageId, accepted.messageId);
    assert.equal(bothFailed.outbox.jobs[1].queuedPayloadText, text);
    assert.equal(bothFailed.outbox.jobs[1].attempts, 2);
    assert.equal(actualCalls, 6);
    assert.equal(bothFailed.qa.topics["qa-1"]!.unreadAssistant, true, "latest local failure still looks unsent before the late evidence arrives");
    assert.equal((bothFailed.qa.topics["qa-1"] as any).consumedUpToRoundSeq ?? 0, 0);

    // Original host receipt finally resolves successfully.
    firstTransport.release!();
    const converged = await waitFor(() => {
      const s = readState(h);
      return s.outbox?.jobs?.length === 2 && s.outbox.jobs.every((job: any) => job.status === "sent") ? s : null;
    }, 2000, "late receipt converges original and exhausted same-key manual retry");
    assert.equal(converged.outbox.jobs[0].status, "sent");
    assert.equal(converged.outbox.jobs[1].status, "sent", "latest durable same-key retry must no longer remain falsely failed");
    assert.equal(converged.outbox.jobs[1].failureReason, undefined, "failed terminal metadata cleared");
    assert.equal(converged.outbox.jobs[1].failedAt, undefined);
    assert.equal(actualCalls, 6, "late reconciliation invokes zero additional transport sends");
    for (const call of h.paseo.calls.send) {
      assert.equal(call.messageId, accepted.messageId);
      assert.equal(call.text, text);
    }
    assert.equal(converged.qa.topics["qa-1"]!.unreadAssistant, false);
    assert.equal((converged.qa.topics["qa-1"] as any).consumedUpToRoundSeq, 1);
    assert.equal(converged.qa.readUpToSeq, 1);
    assert.equal(converged.qa.review.actionableCount, 0, "no capsule prompt to resend an already delivered message");

    // Reconcile also records the recent same-key replay, so an immediate identical click returns sent idempotently.
    now += 50;
    const replay = await h.callControl({ agentId: "a1", action: "submit_batch", cards: [], text, consumeUnreadUpToSeq: 1, recovery: { followText: text } });
    assert.equal(replay.ok, true, JSON.stringify(replay));
    assert.equal(replay.delivery, "sent");
    assert.equal(replay.messageId, accepted.messageId);
    assert.equal(readState(h).outbox.jobs.length, 2, "no fresh retry job allocated after late convergence");
    assert.equal(actualCalls, 6, "no new host send after late convergence");
  } finally { await h.dispose(); }
});
