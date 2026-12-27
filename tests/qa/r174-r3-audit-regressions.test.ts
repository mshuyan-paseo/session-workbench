import { test } from "node:test";
import assert from "node:assert/strict";
import { createQaHarness, sleep, userEntry, assistantEntry } from "./helpers.ts";
import { CHOICES_METADATA_KEY, deriveChoiceCardView, type ChoicesDoc, type StoredChoiceCard } from "../../shared/choices.ts";
import { QA_TOPICS_METADATA_KEY, QA_STATE_METADATA_KEY, deriveReview, parseQaDocStrict, parseQaStoredProjection, type QaDoc, type QaTopic } from "../../shared/qa-contract.ts";

/**
 * R174 r3 cross-machine adversarial audit (89dcd2ec) red→green suite for the server transaction state machine,
 * unread single source of truth, and focus follow-up admission. Real MetadataTransactionManager + real ChoiceService
 * + real QA v3; only the host Paseo API is the harness double.
 */

const NOW0 = 2_410_000_000_000;
const TTL = 600_000;

function card(id: string, over: Partial<StoredChoiceCard> & { title?: string } = {}): StoredChoiceCard {
  return {
    cardId: id, inputKey: `r174-r3-${id}`, title: over.title ?? `卡片 ${id}`, hint: "请确认", mode: "multi", allowNote: true,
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

function readState(h: Awaited<ReturnType<typeof createQaHarness>>) {
  const meta = h.paseo.metadataOf("a1");
  const projection = parseQaStoredProjection(meta[QA_TOPICS_METADATA_KEY], meta[QA_STATE_METADATA_KEY], "a1", meta["session-workbench-qa-outbox"]);
  return {
    meta,
    qa: projection?.qa as QaDoc,
    choices: structuredClone(meta[CHOICES_METADATA_KEY] as ChoicesDoc),
    outbox: projection?.state.outbox ? structuredClone(projection.state.outbox) : null,
  };
}

function batchScenario() {
  const expiresAt = NOW0 + TTL;
  const topics: QaTopic[] = [
    topic(1, { unreadAssistant: true, title: "前置纯问答" }),
    topic(2, { title: "批量目标事项", unreadAssistant: true, awaiting: { cardIds: ["c-1", "c-2"], expiresAt }, cardBindings: [
      { cardId: "c-1", callId: "call-c-1", turnId: "t-2", attachedAt: NOW0 },
      { cardId: "c-2", callId: "call-c-2", turnId: "t-2", attachedAt: NOW0 },
    ] }),
    topic(3, { title: "后续待确认", unreadAssistant: true, awaiting: { cardIds: ["c-3"], expiresAt }, cardBindings: [
      { cardId: "c-3", callId: "call-c-3", turnId: "t-3", attachedAt: NOW0 },
    ] }),
  ];
  const cards: StoredChoiceCard[] = [
    card("c-1", { title: "卡片一" }),
    card("c-2", { title: "卡片二" }),
    card("c-3", { title: "卡片三" }),
  ];
  return { topics, cards };
}

test("R174-r3 A5 批量幂等键绑定完整真实载荷：卡片顺序/选中项/备注/正文任一变化都是新 messageId，绝不 key_conflict 或静默回放旧内容", async () => {
  let now = NOW0;
  const h = await createQaHarness({ now: () => now });
  try {
    const { topics, cards } = batchScenario();
    seed(h, topics, cards, { readUpToSeq: 0 });
    now += 100;
    h.paseo.failNextSend("宿主第一次拒绝");
    const first = await h.callControl({
      agentId: "a1", action: "submit_batch",
      cards: [
        { cardId: "c-1", actionId: "confirm", selectedIds: ["a"], note: "旧备注一" },
        { cardId: "c-2", actionId: "confirm", selectedIds: ["a"], note: "旧备注二" },
      ],
      text: "旧正文", consumeUnreadUpToSeq: 1,
    });
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal(first.delivery, "queued");
    // R184: deterministic rejection is observed asynchronously; wait for terminal rollback before editing.
    for (let i = 0; i < 100; i += 1) {
      if (readState(h).choices.cards["c-1"]!.submission?.delivery === "failed") break;
      await sleep(5);
    }
    assert.equal(h.paseo.calls.send.length, 1);
    assert.equal(readState(h).choices.cards["c-1"]!.submission!.delivery, "failed");
    const firstId = h.paseo.calls.send[0]!.messageId;
    assert.equal(typeof firstId, "string");
    // Same cards, reversed order + different selections/notes + different supplement text = a different real payload.
    now += 100;
    const second = await h.callControl({
      agentId: "a1", action: "submit_batch",
      cards: [
        { cardId: "c-2", actionId: "confirm", selectedIds: ["b"], note: "新备注二" },
        { cardId: "c-1", actionId: "confirm", selectedIds: ["a"], note: "新备注一" },
      ],
      text: "新正文", consumeUnreadUpToSeq: 1,
    });
    assert.equal(second.ok, true, `edited payload must be accepted as a new attempt: ${JSON.stringify(second)}`);
    for (let i = 0; i < 100; i += 1) {
      if (h.paseo.calls.send.length >= 2 && readState(h).choices.cards["c-1"]!.submission?.delivery === "sent") break;
      await sleep(5);
    }
    assert.equal(h.paseo.calls.send.length, 2);
    const secondSend = h.paseo.calls.send[1]!;
    assert.notEqual(secondSend.messageId, firstId, "full payload key must differ for changed order/fields/text");
    assert.equal(second.messageId, secondSend.messageId);
    assert.ok(secondSend.text.includes("新正文") && !secondSend.text.includes("旧正文"), "new supplement travels");
    assert.ok(secondSend.text.includes("新备注二") && secondSend.text.includes("新备注一") && !secondSend.text.includes("旧备注"), "new notes travel");
    const i2 = secondSend.text.indexOf('"cardId":"c-2"');
    const i1 = secondSend.text.indexOf('"cardId":"c-1"');
    assert.ok(i2 >= 0 && i1 > i2, "original cards order is preserved in the merged message");
    assert.ok(secondSend.text.includes('"selectedIds":["b"]'), "new selection travels");
    const after = readState(h);
    assert.equal(after.choices.cards["c-1"]!.submission!.messageId, secondSend.messageId);
    assert.equal(after.choices.cards["c-2"]!.submission!.messageId, secondSend.messageId);
    assert.equal(after.choices.cards["c-1"]!.submission!.note, "新备注一");
    assert.equal(after.choices.cards["c-2"]!.submission!.note, "新备注二");
    assert.equal(after.choices.cards["c-2"]!.submission!.delivery, "sent");
  } finally { await h.dispose(); }
});

test("R174-r3 A4 send_failed 编辑后重试：按最新选项/次动作/备注生成新 messageId 与新提交记录并真实发新内容，绝不回放旧失败载荷", async () => {
  let now = NOW0;
  const h = await createQaHarness({ now: () => now });
  try {
    const { topics, cards } = batchScenario();
    seed(h, topics, cards, { readUpToSeq: 0 });
    now += 100;
    h.paseo.failNextSend("首次投递确定失败");
    const failed = await h.callControl({
      agentId: "a1", action: "submit_batch",
      cards: [{ cardId: "c-1", actionId: "confirm", selectedIds: ["a"], note: "旧A备注" }],
    });
    assert.equal(failed.ok, true, JSON.stringify(failed));
    assert.equal(failed.delivery, "queued");
    for (let i = 0; i < 100; i += 1) {
      if (readState(h).choices.cards["c-1"]!.submission?.delivery === "failed") break;
      await sleep(5);
    }
    const oldId = h.paseo.calls.send[0]!.messageId;
    const failedCard = readState(h).choices.cards["c-1"]!;
    assert.equal(failedCard.submission!.delivery, "failed");
    assert.equal(failedCard.submission!.note, "旧A备注");
    // User edits: switches to the business secondary (submitsSelections:false), new note. Also adds sibling c-2 to the batch.
    now += 100;
    const retry = await h.callControl({
      agentId: "a1", action: "submit_batch",
      cards: [
        { cardId: "c-1", actionId: "revise_only", selectedIds: ["b"], note: "新B备注" },
        { cardId: "c-2", actionId: "confirm", selectedIds: ["b"] },
      ],
    });
    assert.equal(retry.ok, true, JSON.stringify(retry));
    assert.equal(retry.delivery, "queued");
    for (let i = 0; i < 100; i += 1) {
      if (h.paseo.calls.send.length >= 2 && readState(h).choices.cards["c-1"]!.submission?.delivery === "sent") break;
      await sleep(5);
    }
    assert.equal(h.paseo.calls.send.length, 2, "edited retry sends the latest content");
    const retrySend = h.paseo.calls.send[1]!;
    assert.notEqual(retrySend.messageId, oldId, "edited retry must use a brand-new messageId");
    assert.equal(retry.messageId, retrySend.messageId);
    assert.ok(retrySend.text.includes('"action":"revise_only"'), "latest secondary action sent");
    assert.ok(retrySend.text.includes('"note":"新B备注"'), "latest note sent");
    assert.ok(retrySend.text.includes('"selectedIds":[]'), "submitsSelections:false carries no selected options");
    assert.ok(retrySend.text.includes('"cardId":"c-2"'), "newly added batch card sent");
    assert.ok(!retrySend.text.includes("旧A备注"), "old failed note must never be replayed");
    assert.ok(!retrySend.text.includes('"action":"confirm","selectedIds":["a"]'), "old failed action/selection not replayed");
    const after = readState(h);
    const sub1 = after.choices.cards["c-1"]!.submission!;
    assert.equal(sub1.messageId, retrySend.messageId);
    assert.equal(sub1.action, "revise_only");
    assert.deepEqual(sub1.selectedIds, []);
    assert.equal(sub1.note, "新B备注");
    assert.equal(sub1.delivery, "sent");
    assert.equal(after.choices.cards["c-2"]!.submission!.delivery, "sent");
    assert.equal(after.qa.topics["qa-2"]!.awaiting, null);
  } finally { await h.dispose(); }
});

test("R174-r3 A6 后台投递超时后迟到成功：onLateSuccess 在原任务仍归属本次 messageId 时原子收敛 sent，不重发不滞留假失败", async () => {
  let now = NOW0;
  const h = await createQaHarness({ now: () => now, queueSendTimeoutMs: 30, queueRetryDelaysMs: [1000, 1000, 1000] });
  try {
    const { topics, cards } = batchScenario();
    seed(h, topics, cards, { readUpToSeq: 0 });
    now += 100;
    let lateResolve: (() => void) | undefined;
    h.paseo.setSendImpl(() => new Promise<void>(resolve => { lateResolve = resolve; }));
    const res = await h.callControl({
      agentId: "a1", action: "submit_batch",
      cards: [
        { cardId: "c-1", actionId: "confirm", selectedIds: ["a"], note: "迟到也要成功" },
        { cardId: "c-2", actionId: "confirm", selectedIds: ["b"] },
      ],
      text: "超时迟到正文", consumeUnreadUpToSeq: 1,
    });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.delivery, "queued", "first phase already accepted locally; host promise remains pending");
    // Let the background bounded wait expire. The host has not accepted yet, so the durable job stays queued for retry.
    await sleep(65);
    const timedOut = readState(h);
    assert.equal(h.paseo.calls.send.length, 1, "timed-out attempt was not blindly duplicated during backoff");
    assert.equal(timedOut.choices.cards["c-1"]!.submission!.delivery, "queued");
    assert.equal((timedOut as any).outbox?.jobs?.[0]?.status, "queued");
    assert.equal((timedOut as any).outbox?.jobs?.[0]?.attempts, 1);
    assert.equal(timedOut.qa.review.pendingCount, 1, "only untouched c-3 remains pending");
    assert.equal(timedOut.qa.review.unreadCount, 0);
    // Underlying transport actually accepted the message after our local bounded wait expired.
    lateResolve?.();
    for (let i = 0; i < 100; i += 1) {
      if (readState(h).choices.cards["c-1"]!.submission?.delivery === "sent") break;
      await sleep(5);
    }
    const after = readState(h);
    for (const id of ["c-1", "c-2"]) {
      assert.equal(after.choices.cards[id]!.submission!.delivery, "sent", `${id} late success converges to sent`);
      assert.equal(after.choices.cards[id]!.submission!.sendFailed, false);
      assert.equal(deriveChoiceCardView(after.choices.cards[id]!, now, false).state, "submitted");
    }
    assert.equal(after.qa.topics["qa-2"]!.awaiting, null, "QA pending consumed exactly once");
    assert.equal(after.qa.topics["qa-2"]!.unreadAssistant, false);
    assert.ok(after.qa.topics["qa-2"]!.settledAt !== null);
    assert.equal(after.qa.topics["qa-1"]!.unreadAssistant, false, "pure visible entry consumed by same batch");
    assert.ok((after.qa.readUpToSeq ?? 0) >= 2);
    assert.equal(after.qa.review.pendingCount, 1, "only untouched c-3 remains pending");
    assert.equal(after.qa.review.unreadCount, 0);
    assert.equal(h.paseo.calls.send.length, 1, "late convergence never re-sends");
  } finally { await h.dispose(); }
});

test("R174-r3 A7 sendPrompt 成功但 sent 落盘失败：内存确认只重试持久化、绝不重发，最终原子收口为 sent", async () => {
  let now = NOW0;
  const h = await createQaHarness({ now: () => now, queuePersistRetryMs: 12, queueRetryDelaysMs: [] });
  try {
    const { topics, cards } = batchScenario();
    seed(h, topics, cards, { readUpToSeq: 0 });
    now += 100;
    h.paseo.setSendImpl(async () => { h.paseo.failNextWrite("模拟写盘失败"); });
    const payload = {
      agentId: "a1", action: "submit_batch" as const,
      cards: [
        { cardId: "c-1", actionId: "confirm", selectedIds: ["a"], note: "已真实送达" },
        { cardId: "c-2", actionId: "confirm", selectedIds: ["b"] },
      ],
      text: "落盘失败但已送达正文", consumeUnreadUpToSeq: 1,
    };
    const first = await h.callControl(payload);
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal(first.delivery, "queued", "local acceptance was already durable before the host send");
    for (let i = 0; i < 200; i += 1) {
      if (readState(h).choices.cards["c-1"]!.submission?.delivery === "sent") break;
      await sleep(5);
    }
    assert.equal(h.paseo.calls.send.length, 1, "host send happened exactly once; persistence retry never resends");
    const after = readState(h);
    for (const id of ["c-1", "c-2"]) {
      assert.equal(after.choices.cards[id]!.submission!.delivery, "sent");
      assert.equal(after.choices.cards[id]!.submission!.sendFailed, false);
      assert.equal(deriveChoiceCardView(after.choices.cards[id]!, now, false).state, "submitted");
    }
    assert.equal(after.choices.cards["c-1"]!.submission!.note, "已真实送达");
    assert.equal(after.qa.topics["qa-2"]!.awaiting, null);
    assert.equal(after.qa.topics["qa-2"]!.unreadAssistant, false);
    assert.equal(after.qa.topics["qa-1"]!.unreadAssistant, false);
    assert.equal(after.qa.review.pendingCount, 1);
    assert.equal(after.qa.review.unreadCount, 0);
    assert.equal(after.qa.topics["qa-1"]!.unreadAssistant, false);
  } finally { await h.dispose(); }
});

test("R174-r3 A7b 进程重启后遗留 delivery:pending 且内存无 inFlight：允许确定性恢复重试，绝不永久卡死正在发送中", async () => {
  let now = NOW0;
  const h = await createQaHarness({ now: () => now });
  try {
    const { topics, cards } = batchScenario();
    const orphanSub = { action: "confirm", selectedIds: ["a"], note: "重启前遗留", messageId: "session-workbench:choices:batch:orphan-restart", submittedAt: NOW0 - 10, delivery: "pending" as const, sendFailed: false };
    cards[0] = { ...cards[0]!, submission: orphanSub };
    seed(h, topics, cards, { readUpToSeq: 0 });
    now += 100;
    const res = await h.callControl({
      agentId: "a1", action: "submit_batch",
      cards: [{ cardId: "c-1", actionId: "confirm", selectedIds: ["a"], note: "重启后最新编辑" }],
    });
    assert.equal(res.ok, true, `orphan persisted pending must be recoverable, not stuck: ${JSON.stringify(res)}`);
    assert.equal(res.delivery, "queued", "R184 orphan upgrade is accepted into the durable FIFO");
    for (let i = 0; i < 100; i += 1) {
      if (readState(h).choices.cards["c-1"]!.submission?.delivery === "sent") break;
      await sleep(5);
    }
    assert.equal(h.paseo.calls.send.length, 1, "orphan recovery deterministically retries delivery once");
    assert.notEqual(h.paseo.calls.send[0]!.messageId, orphanSub.messageId);
    assert.ok(h.paseo.calls.send[0]!.text.includes("重启后最新编辑"));
    const after = readState(h);
    assert.equal(after.choices.cards["c-1"]!.submission!.delivery, "sent");
    assert.equal(after.choices.cards["c-1"]!.submission!.note, "重启后最新编辑");
    assert.deepEqual(after.qa.topics["qa-2"]!.awaiting!.cardIds, ["c-2"], "sibling c-2 remains pending");
  } finally { await h.dispose(); }
});

test("R174-r3 A8 纯文字/批注 submit_batch 并发双击单飞不双发：同载荷共享同一排队任务，不同载荷严格 FIFO 排在后面", async () => {
  let now = NOW0;
  const h = await createQaHarness({ now: () => now });
  try {
    const topics = [topic(1, { title: "纯文字单飞", unreadAssistant: true })];
    seed(h, topics, [], { readUpToSeq: 0 });
    now += 100;
    const releases: Array<() => void> = [];
    h.paseo.setSendImpl(() => new Promise<void>(resolve => { releases.push(resolve); }));
    const payload = { agentId: "a1", action: "submit_batch", cards: [], text: "并发双击只发一次", consumeUnreadUpToSeq: 1 };
    const p1 = h.callControl(payload);
    const r1 = await p1;
    // The durable queued job still exists after the first fast local receipt; a replay must not create a second job.
    const p2 = h.callControl(payload);
    const r2 = await p2;
    const p3 = h.callControl({ ...payload, text: "另一个不同载荷" });
    const r3 = await p3;
    assert.equal(r1.ok, true, JSON.stringify(r1));
    assert.equal(r2.ok, true, JSON.stringify(r2));
    assert.equal(r3.ok, true, JSON.stringify(r3));
    assert.equal(r1.delivery, "queued");
    assert.equal(r2.delivery, "queued");
    assert.equal(r3.delivery, "queued");
    assert.equal(r1.messageId, r2.messageId, "same payload replay returns the same durable job/messageId");
    assert.notEqual(r3.messageId, r1.messageId, "different payload gets its own job");
    assert.equal(h.paseo.calls.send.length, 1, "only the first FIFO job is in flight; no concurrent double send");
    assert.deepEqual(h.paseo.calls.send.map(c => c.text), ["并发双击只发一次"]);
    const mid = readState(h);
    assert.equal(mid.qa.topics["qa-1"]!.unreadAssistant, false);
    assert.equal(mid.qa.readUpToSeq, 1);
    assert.equal((mid as any).outbox?.jobs?.length, 2, "two distinct payloads => two durable jobs, duplicate click => zero extra job");
    // Release the first host send: the strict FIFO lane then starts the queued second distinct payload exactly once.
    releases[0]!();
    for (let i = 0; i < 100 && releases.length < 2; i += 1) await sleep(5);
    assert.equal(h.paseo.calls.send.length, 2, "second distinct payload starts only after the first job settles");
    releases[1]!();
    for (let i = 0; i < 100; i += 1) {
      const out = (readState(h) as any).outbox;
      if (out?.jobs?.every((job: any) => job.status === "sent")) break;
      await sleep(5);
    }
    assert.equal(h.paseo.calls.send.length, 2);
    // After the lane is idle a new explicit payload is still allowed normally.
    h.paseo.setSendImpl(async () => {});
    const r4 = await h.callControl({ agentId: "a1", action: "submit_batch", cards: [], text: "第三条不同载荷" });
    assert.equal(r4.ok, true, JSON.stringify(r4));
    for (let i = 0; i < 100 && h.paseo.calls.send.length < 3; i += 1) await sleep(5);
    assert.equal(h.paseo.calls.send.length, 3);
  } finally { await h.dispose(); }
});

test("R174-r3 B9 逐条已读 TCP 累积 ACK：标记较后条目绝不跳过更早未读，readUpToSeq 只推进连续已读前缀且 review/胶囊无幽灵", async () => {
  let now = NOW0;
  const h = await createQaHarness({ now: () => now });
  try {
    const topics = [
      topic(1, { title: "最早未读", unreadAssistant: true, entrySeq: 1 }),
      topic(2, { title: "中间先点已读", unreadAssistant: true, entrySeq: 2 }),
      topic(3, { title: "最后未读", unreadAssistant: true, entrySeq: 3 }),
    ];
    seed(h, topics, [], { readUpToSeq: 0 });
    now += 100;
    const r2 = await h.callControl({ agentId: "a1", action: "mark_read", topicId: "qa-2", expectedRevision: 1 });
    assert.equal(r2.ok, true, JSON.stringify(r2));
    let st = readState(h);
    assert.equal(st.qa.topics["qa-2"]!.unreadAssistant, false, "only explicitly clicked entry becomes read");
    assert.equal(st.qa.topics["qa-1"]!.unreadAssistant, true, "earlier unread is NEVER hidden or skipped");
    assert.equal(st.qa.topics["qa-3"]!.unreadAssistant, true);
    assert.equal(st.qa.readUpToSeq, 0, "TCP prefix cannot advance over earlier unread qa-1");
    assert.equal(st.qa.review.unreadCount, 2, "server review still counts both genuinely unread entries (no ghost mismatch)");
    assert.equal(st.qa.review.actionableCount, 2);
    assert.deepEqual(st.qa.review.items.map(i => i.topicId).sort(), ["qa-1", "qa-3"]);
    // Ack the earliest: cumulative prefix now covers consecutive read qa-1 + already-read qa-2 => 2, stops at unread qa-3.
    now += 100;
    const r1 = await h.callControl({ agentId: "a1", action: "mark_read", topicId: "qa-1", expectedRevision: 1 });
    assert.equal(r1.ok, true, JSON.stringify(r1));
    st = readState(h);
    assert.equal(st.qa.topics["qa-1"]!.unreadAssistant, false);
    assert.equal(st.qa.readUpToSeq, 2, "cumulative ACK advances through consecutive read entries only");
    assert.equal(st.qa.review.unreadCount, 1);
    assert.deepEqual(st.qa.review.items.map(i => i.topicId), ["qa-3"]);
    now += 100;
    const r3 = await h.callControl({ agentId: "a1", action: "mark_read", topicId: "qa-3", expectedRevision: 1 });
    assert.equal(r3.ok, true, JSON.stringify(r3));
    st = readState(h);
    assert.equal(st.qa.readUpToSeq, 3);
    assert.equal(st.qa.review.unreadCount, 0);
    assert.equal(st.qa.review.actionableCount, 0);
  } finally { await h.dispose(); }
});

test("R174-r3 B9b submit_batch 提交较后卡片/游标越过：仅按各自已读与连续前缀推进，绝不把更早未读纯问答藏成幽灵", async () => {
  let now = NOW0;
  const h = await createQaHarness({ now: () => now });
  try {
    const expiresAt = NOW0 + TTL;
    const topics = [
      topic(1, { title: "更早纯问答未读", unreadAssistant: true, entrySeq: 1 }),
      topic(2, { title: "较后待确认", unreadAssistant: true, entrySeq: 2, awaiting: { cardIds: ["c-1"], expiresAt }, cardBindings: [{ cardId: "c-1", callId: "call-c-1", turnId: "t-2", attachedAt: NOW0 }] }),
    ];
    const cards = [card("c-1", { title: "较后卡" })];
    seed(h, topics, cards, { readUpToSeq: 0 });
    now += 100;
    const res = await h.callControl({ agentId: "a1", action: "submit_batch", cards: [{ cardId: "c-1", actionId: "confirm", selectedIds: ["a"] }] });
    assert.equal(res.ok, true, JSON.stringify(res));
    await sleep(15);
    const st = readState(h);
    assert.equal(st.qa.topics["qa-2"]!.unreadAssistant, false);
    assert.equal(st.qa.topics["qa-2"]!.awaiting, null);
    assert.equal(st.qa.topics["qa-1"]!.unreadAssistant, true, "earlier pure unread remains unread");
    assert.equal(st.qa.readUpToSeq, 0, "cursor must not jump over earlier unread qa-1 to submitted qa-2");
    assert.equal(st.qa.review.unreadCount, 1, "capsule count still shows qa-1");
    assert.equal(st.qa.review.pendingCount, 0);
    assert.deepEqual(st.qa.review.items.map(i => i.topicId), ["qa-1"]);
  } finally { await h.dispose(); }
});

test("R174-r3 B回1 恢复专注页追问自动入栏：submit_batch 底栏文字/批注携带 follow 前缀，主控回复自动入栏并点亮未读；旧 follow_up 同样恢复", async () => {
  let now = NOW0;
  const h = await createQaHarness({ now: () => now });
  try {
    const topics = [topic(1, { title: "专注页追问续写", unreadAssistant: true, entrySeq: 1 })];
    seed(h, topics, [], { readUpToSeq: 0 });
    now += 100;
    const sent = await h.callControl({ agentId: "a1", action: "submit_batch", cards: [], text: "请继续解释这个方案的风险", consumeUnreadUpToSeq: 1 });
    assert.equal(sent.ok, true, JSON.stringify(sent));
    for (let i = 0; i < 100 && h.paseo.calls.send.length < 1; i += 1) await sleep(5);
    assert.equal(h.paseo.calls.send.length, 1, "background worker starts the signed focus follow-up");
    const outgoing = h.paseo.calls.send[0]!;
    assert.match(String(outgoing.messageId), /^session-workbench:qa:follow:qa-1:/, "focus follow-up messageId must be signed for automatic admission");
    // Main controller replies in this turn: the user part carries the signed messageId/clientMessageId.
    h.startTurn("a1", "t-follow-1");
    h.paseo.setTimeline("a1", [
      userEntry("t-follow-1", 1, outgoing.text, { messageId: outgoing.messageId!, clientMessageId: outgoing.messageId! }),
      assistantEntry("t-follow-1", 2, "主控自动入栏的完整回复：风险与回滚步骤。"),
    ]);
    h.endTurn("a1");
    await h.turnAfter("a1", "t-follow-1");
    let st = readState(h);
    assert.ok(st.qa.topics["qa-1"]!.turnIds.includes("t-follow-1"), "focus follow-up reply is automatically admitted into qa-1");
    assert.equal(st.qa.topics["qa-1"]!.unreadAssistant, true, "admitted reply lights unread again");
    assert.equal(st.qa.topics["qa-1"]!.settledAt, null);
    assert.equal(st.qa.topics["qa-1"]!.lastAssistantTurnId, "t-follow-1");
    assert.equal(st.qa.topics["qa-1"]!.turnCount, 2);
    assert.equal(st.qa.review.unreadCount, 1);
    assert.ok(st.qa.review.pendingCount === 0);
    // Legacy follow_up path retains the same automatic admission behavior (v0.8.5 contract).
    now += 100;
    const follow = await h.callControl({ agentId: "a1", action: "follow_up", topicId: "qa-1", text: "旧追问入口也要自动入栏", clientRequestId: "r3-follow-2" });
    assert.equal(follow.ok, true, JSON.stringify(follow));
    assert.match(follow.messageId, /^session-workbench:qa:follow:qa-1:/);
    h.startTurn("a1", "t-follow-2");
    h.paseo.setTimeline("a1", [
      ...(h.paseo.timelineEntries.get("a1") ?? []),
      userEntry("t-follow-2", 3, "旧追问入口也要自动入栏", { messageId: follow.messageId, clientMessageId: follow.messageId }),
      assistantEntry("t-follow-2", 4, "旧追问的第二轮完整回复。"),
    ]);
    h.endTurn("a1");
    await h.turnAfter("a1", "t-follow-2");
    st = readState(h);
    assert.ok(st.qa.topics["qa-1"]!.turnIds.includes("t-follow-2"), "follow_up reply is also automatically admitted");
    assert.equal(st.qa.topics["qa-1"]!.unreadAssistant, true);
    assert.equal(st.qa.topics["qa-1"]!.lastAssistantTurnId, "t-follow-2");
  } finally { await h.dispose(); }
});
