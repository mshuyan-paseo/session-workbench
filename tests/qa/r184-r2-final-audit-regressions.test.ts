import { test } from "node:test";
import assert from "node:assert/strict";
import { createQaHarness, userEntry, assistantEntry, markToolEntry, sleep } from "./helpers.ts";
import { QA_TOPICS_METADATA_KEY, deriveReview, parseQaDocStrict, parseQaStoredProjection, type QaDoc } from "../../shared/qa-contract.ts";
import { CHOICES_METADATA_KEY, type ChoicesDoc, type StoredChoiceCard } from "../../shared/choices.ts";

/**
 * R184 r2 cross-machine final audit regressions (M1/M2/M3). Red baseline first on ae79e3d, green after root fixes.
 * These are real production QA v3 + ChoiceService + MetadataTransactionManager handlers with only the host API faked.
 */

const STATE_KEY = "session-workbench-qa-state";
const NOW0 = 2_560_000_000_000;
const TTL = 600_000;

function card(id: string, title = `卡片 ${id}`): StoredChoiceCard {
  return {
    cardId: id, inputKey: `r2-${id}`, title, hint: "请确认", mode: "single", allowNote: true,
    groups: [], items: [{ id: "a", label: "确认", defaultChecked: true }],
    actions: [{ id: "confirm", label: "确认", kind: "primary", submitsSelections: true }],
    createdAt: NOW0, expiresAt: NOW0 + TTL, submission: null, resolved: null,
  } as StoredChoiceCard;
}

function seedRaw(
  h: Awaited<ReturnType<typeof createQaHarness>>,
  opts: { unread?: boolean; awaiting?: string[]; bindings?: Array<Record<string, unknown>>; cards?: StoredChoiceCard[] } = {},
) {
  const T = NOW0 + 1000;
  const dirty: any = {
    version: 1, agentId: "a1", revision: 1, nextSeq: 1, archivedAt: null, updatedAt: T, readUpToSeq: 0,
    topics: {
      "qa-1": {
        topicId: "qa-1", seq: 1, entrySeq: 1, title: "R2 终审回归", createdAt: NOW0, updatedAt: NOW0 + 10,
        settledAt: null, revision: 1, unreadAssistant: opts.unread ?? true,
        awaiting: opts.awaiting && opts.awaiting.length > 0 ? { cardIds: opts.awaiting, expiresAt: NOW0 + TTL } : null,
        turnCount: 1, turnIds: ["t-r2-seed"], lastAssistantTurnId: "t-r2-seed", cardBindings: opts.bindings ?? [],
      },
    },
    review: { alertRevision: 1, pendingCount: 0, unreadCount: 0, actionableCount: 0, earliestExpiresAt: null, items: [] },
  };
  dirty.review = deriveReview(dirty, T, 1);
  const meta = h.paseo.ensure("a1").metadata;
  meta[QA_TOPICS_METADATA_KEY] = dirty;
  if (opts.cards && opts.cards.length > 0) {
    const choices: ChoicesDoc = {
      version: 1, agentId: "a1", nextSeq: opts.cards.length + 1, archivedAt: null, updatedAt: T,
      cards: Object.fromEntries(opts.cards.map(c => [c.cardId, c])),
    };
    meta[CHOICES_METADATA_KEY] = choices;
  }
}

function readWorking(h: Awaited<ReturnType<typeof createQaHarness>>) {
  const meta = h.paseo.ensure("a1").metadata;
  const state = meta[STATE_KEY] as any;
  const projection = parseQaStoredProjection(meta[QA_TOPICS_METADATA_KEY], state, "a1", meta["session-workbench-qa-outbox"]);
  const rawPublic = meta[QA_TOPICS_METADATA_KEY] as any;
  return { meta, state, projection, qa: projection?.qa as QaDoc, rawPublic };
}

async function waitFor<T>(fn: () => T | null | undefined | false, timeoutMs: number, label: string): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = fn();
    if (value) return value;
    await sleep(8);
  }
  throw new Error(`waitFor timeout: ${label}`);
}

async function appendNewRoundOnSameTopic(h: Awaited<ReturnType<typeof createQaHarness>>, turnId: string, answer: string) {
  h.startTurn("a1", turnId);
  const markInput = { topicId: "qa-1" };
  const marked = await h.requestMark("a1", markInput);
  assert.equal(marked.ok, true, JSON.stringify(marked));
  h.endTurn("a1");
  const prev = h.paseo.timelineEntries.get("a1") ?? [];
  const base = prev.reduce((max, entry) => Math.max(max, entry.seqEnd ?? entry.seqStart), 0);
  h.paseo.setTimeline("a1", [
    ...prev,
    userEntry(turnId, base + 1, "新的独立提问回合"),
    markToolEntry(turnId, base + 2, markInput, { callId: `call-mark-${turnId}` }),
    assistantEntry(turnId, base + 3, answer),
  ]);
  await h.turnAfter("a1", turnId);
}

test("R184-r2-M1a 纯文字 effects=[] 且旧任务仍 queued：同主题新助手轮到达后再次发送相同「继续」必须新任务并真实二发", async () => {
  let now = NOW0 + 100;
  const h = await createQaHarness({ now: () => now });
  let release: (() => void) | undefined;
  try {
    seedRaw(h, { unread: true });
    now += 50;
    let released = false;
    let releaseGate!: () => void;
    const gate = new Promise<void>(resolve => { releaseGate = () => { released = true; resolve(); }; });
    release = releaseGate;
    let sends = 0;
    const sentIds: string[] = [];
    h.paseo.setSendImpl(async (_agentId: string, text: string, options?: any) => {
      sends += 1;
      sentIds.push(options?.messageId);
      await gate;
      void text;
    });
    const text = "继续";
    const first = await h.callControl({ agentId: "a1", action: "submit_batch", cards: [], text, recovery: { followText: text } });
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal(first.delivery, "queued");
    const queued = readWorking(h);
    const firstJob = queued.state.outbox.jobs[0];
    assert.deepEqual(firstJob.topicEffects, [], "precondition: first pure-text job records zero topicEffects");

    await appendNewRoundOnSameTopic(h, "t-r2-m1-queued", "主控新回答：任务已推进，但旧纯文字任务仍停留 queued。");
    const advanced = readWorking(h);
    assert.equal(advanced.qa.topics["qa-1"]!.turnCount, 2);
    assert.equal(advanced.qa.topics["qa-1"]!.unreadAssistant, true);
    assert.equal(queued.state.outbox.jobs[0].status, "queued", "old job still pending while newer progress arrives");

    now += 25;
    const second = await h.callControl({ agentId: "a1", action: "submit_batch", cards: [], text, consumeUnreadUpToSeq: 2, recovery: { followText: text } });
    assert.equal(second.ok, true, JSON.stringify(second));
    assert.equal(second.delivery, "queued");
    assert.notEqual(second.messageId, first.messageId, "new assistant progress invalidates queued replay merge even when topicEffects=[]");
    const two = readWorking(h);
    assert.equal(two.state.outbox.jobs.length, 2, "both intents persisted as two durable jobs");
    assert.equal(two.state.outbox.jobs[0].messageId, first.messageId);
    assert.equal(two.state.outbox.jobs[1].messageId, second.messageId);
    assert.match(String(firstJob.replayProgressFingerprint), /^[a-f0-9]{64}$/, "new job records a lightweight enqueue progress fingerprint even with topicEffects=[]");
    assert.notEqual(two.state.outbox.jobs[1].replayProgressFingerprint, firstJob.replayProgressFingerprint);
    assert.equal(two.qa.topics["qa-1"]!.unreadAssistant, false);
    assert.equal((two.qa.topics["qa-1"] as any).consumedUpToRoundSeq, 2);

    releaseGate();
    const drained = await waitFor(() => {
      const s = readWorking(h);
      return s.state.outbox.jobs.length === 2 && s.state.outbox.jobs.every((job: any) => job.status === "sent") ? s : null;
    }, 2500, "both queued pure-text intents delivered");
    assert.equal(sends, 2, "identical 继续 actually reaches host send twice");
    assert.deepEqual(sentIds, [first.messageId, second.messageId], "FIFO sends old then new intent under distinct messageIds");
    assert.equal(drained.qa.topics["qa-1"]!.unreadAssistant, false);
    assert.equal((drained.qa.topics["qa-1"] as any).consumedUpToRoundSeq, 2);
  } finally {
    release?.();
    await h.dispose();
  }
});

test("R184-r2-M1b 纯文字 effects=[] 且首任务刚 sent（2 秒实钟窗口内）：新助手轮后相同「继续」绝不被旧 sent 指纹合并", async () => {
  let now = NOW0 + 20_000;
  const h = await createQaHarness({ now: () => now });
  try {
    seedRaw(h, { unread: true });
    now += 50;
    let sends = 0;
    h.paseo.setSendImpl(async () => { sends += 1; });
    const text = "继续";
    const first = await h.callControl({ agentId: "a1", action: "submit_batch", cards: [], text, recovery: { followText: text } });
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal(first.delivery, "queued");
    const firstSent = await waitFor(() => {
      const s = readWorking(h);
      return s.state.outbox?.jobs?.[0]?.status === "sent" ? s : null;
    }, 1500, "first pure text sent");
    const wallSentAt = Date.now();
    assert.equal(sends, 1);
    assert.equal("topicEffects" in firstSent.state.outbox.jobs[0], false, "R203 precondition: sent summary strips topicEffects; replay guard relies on the retained progress fingerprint");
    assert.match(String(firstSent.state.outbox.jobs[0].replayProgressFingerprint), /^[a-f0-9]{64}$/);

    await appendNewRoundOnSameTopic(h, "t-r2-m1-sent", "主控新回答：2 秒窗口内到达的新轮次。");
    const advanced = readWorking(h);
    assert.equal(advanced.qa.topics["qa-1"]!.turnCount, 2);
    assert.equal(advanced.qa.topics["qa-1"]!.unreadAssistant, true);
    assert.ok(Date.now() - wallSentAt < 1800, "precondition: still within the old 2s wall-clock replay window");
    now += 25;
    const second = await h.callControl({ agentId: "a1", action: "submit_batch", cards: [], text, consumeUnreadUpToSeq: 2, recovery: { followText: text } });
    assert.equal(second.ok, true, JSON.stringify(second));
    assert.equal(second.delivery, "queued", "new progress must enqueue a new task instead of returning old sent replay");
    assert.notEqual(second.messageId, first.messageId);
    const delivered = await waitFor(() => {
      const s = readWorking(h);
      return s.state.outbox.jobs.length === 2 && s.state.outbox.jobs[1]?.status === "sent" ? s : null;
    }, 2500, "second pure text intent delivered");
    assert.equal(sends, 2, "新助手轮后的相同 继续 必须真实发送第二次");
    assert.match(String(firstSent.state.outbox.jobs[0].replayProgressFingerprint), /^[a-f0-9]{64}$/);
    assert.equal(delivered.state.outbox.jobs[0].replayProgressFingerprint, firstSent.state.outbox.jobs[0].replayProgressFingerprint, "old job fingerprint is immutable");
    assert.notEqual(delivered.state.outbox.jobs[1].replayProgressFingerprint, delivered.state.outbox.jobs[0].replayProgressFingerprint);
    assert.equal(delivered.qa.topics["qa-1"]!.unreadAssistant, false);
    assert.equal((delivered.qa.topics["qa-1"] as any).consumedUpToRoundSeq, 2);
  } finally { await h.dispose(); }
});

test("R184-r2-M2a timeline ChoiceCard 的 choices.submit 清 awaiting 同事务推进轮次水位且公开严格净化/私有state落盘；同轮兄弟未提交时封顶", async () => {
  let now = NOW0 + 30_000;
  const h = await createQaHarness({ now: () => now });
  try {
    seedRaw(h, {
      unread: false, awaiting: ["c-1", "c-2"], cards: [card("c-1"), card("c-2")],
      bindings: [
        { cardId: "c-1", callId: "call-c-1", turnId: "t-r2-seed", attachedAt: NOW0, roundSeq: 1 },
        { cardId: "c-2", callId: "call-c-2", turnId: "t-r2-seed", attachedAt: NOW0, roundSeq: 1 },
      ],
    });
    now += 50;
    h.paseo.setSendImpl(async () => {});
    // Direct timeline ChoiceCard RPC path (not QA control submit_choice, not submit_batch): no QA stage hooks passed by caller.
    const first = await h.choices.control({ action: "submit", agentId: "a1", cardId: "c-1", actionId: "confirm", selectedIds: ["a"], note: "首卡" }, { paseo: h.paseo.api } as any);
    assert.equal(first.card?.cardId, "c-1");
    const partial = readWorking(h);
    assert.ok(partial.projection, "metadata remains readable strict public+private projection");
    assert.deepEqual(partial.qa.topics["qa-1"]!.awaiting?.cardIds, ["c-2"], "awaiting shrinks synchronously with choices stage-one");
    assert.equal((partial.qa.topics["qa-1"] as any).consumedUpToRoundSeq ?? 0, 0, "same-round pending sibling caps watermark below round 1");
    assert.equal(parseQaDocStrict(partial.rawPublic, "a1")?.topics["qa-1"]?.awaiting?.cardIds[0], "c-2");
    assertFrozenPublicKeys(partial.rawPublic, "M2 partial");

    now += 50;
    const second = await h.choices.control({ action: "submit", agentId: "a1", cardId: "c-2", actionId: "confirm", selectedIds: ["a"], note: "二卡" }, { paseo: h.paseo.api } as any);
    assert.equal(second.card?.cardId, "c-2");
    const done = readWorking(h);
    assert.ok(done.projection);
    assert.equal(done.qa.topics["qa-1"]!.awaiting, null, "last awaiting card cleared");
    assert.equal((done.qa.topics["qa-1"] as any).consumedUpToRoundSeq, 1, "choices.submit same metadata transaction advances consumedUpToRoundSeq to submitted round");
    assert.equal(done.state.topics["qa-1"].consumedUpToRoundSeq, 1, "private state holds advanced watermark");
    assert.equal(done.rawPublic.topics["qa-1"].consumedUpToRoundSeq, undefined, "private watermark never leaks into frozen public doc");
    assertFrozenPublicKeys(done.rawPublic, "M2 done");
    assert.equal(done.qa.review.actionableCount, 0);
  } finally { await h.dispose(); }
});

test("R184-r2-M2b choices.submit 对无 roundSeq 老绑定保持 fail-closed 不前推；单卡已知轮次成功仍需推进并能被 get_topic 隐藏旧轮", async () => {
  let now = NOW0 + 40_000;
  const h = await createQaHarness({ now: () => now });
  try {
    seedRaw(h, {
      unread: false, awaiting: ["c-1"], cards: [card("c-1")],
      bindings: [{ cardId: "c-1", callId: "call-c-1", turnId: "t-r2-seed", attachedAt: NOW0 }],
    });
    now += 50;
    h.paseo.setSendImpl(async () => {});
    const legacy = await h.choices.control({ action: "submit", agentId: "a1", cardId: "c-1", actionId: "confirm", selectedIds: ["a"], note: "老卡" }, { paseo: h.paseo.api } as any);
    assert.equal(legacy.card?.cardId, "c-1");
    const afterLegacy = readWorking(h);
    assert.equal(afterLegacy.qa.topics["qa-1"]!.awaiting, null, "legacy awaiting still clears");
    assert.equal((afterLegacy.qa.topics["qa-1"] as any).consumedUpToRoundSeq ?? 0, 0, "binding without roundSeq cannot prove round => never advance watermark");
    assert.equal(afterLegacy.state.topics["qa-1"].consumedUpToRoundSeq ?? 0, 0);
  } finally { await h.dispose(); }

  const h2 = await createQaHarness({ now: () => now });
  try {
    seedRaw(h2, {
      unread: false, awaiting: ["c-1"], cards: [card("c-1")],
      bindings: [{ cardId: "c-1", callId: "call-c-1", turnId: "t-r2-seed", attachedAt: NOW0, roundSeq: 1 }],
    });
    now += 50;
    h2.paseo.setSendImpl(async () => {});
    const known = await h2.choices.control({ action: "submit", agentId: "a1", cardId: "c-1", actionId: "confirm", selectedIds: ["a"], note: "新卡" }, { paseo: h2.paseo.api } as any);
    assert.equal(known.card?.cardId, "c-1");
    const afterKnown = readWorking(h2);
    assert.equal((afterKnown.qa.topics["qa-1"] as any).consumedUpToRoundSeq, 1);
    assert.equal(afterKnown.qa.topics["qa-1"]!.awaiting, null);
  } finally { await h2.dispose(); }
});

function assertFrozenPublicKeys(raw: any, label: string) {
  assert.deepEqual(Object.keys(raw).sort(), ["agentId", "archivedAt", "nextSeq", "review", "revision", "topics", "updatedAt", "version"].sort(), `${label}: doc exact 8 keys`);
  for (const [id, topic] of Object.entries<any>(raw.topics)) {
    assert.deepEqual(Object.keys(topic).sort(), ["topicId", "seq", "title", "createdAt", "updatedAt", "settledAt", "revision", "unreadAssistant", "awaiting", "turnCount", "turnIds", "lastAssistantTurnId", "cardBindings"].sort(), `${label}: ${id} exact 13 keys`);
    for (const binding of topic.cardBindings) assert.deepEqual(Object.keys(binding).sort(), ["cardId", "callId", "turnId", "attachedAt"].sort(), `${label}: binding exact 4 keys`);
    assert.equal(Object.hasOwn(topic, "consumedUpToRoundSeq"), false);
    assert.equal(Object.hasOwn(topic, "entrySeq"), false);
  }
  assert.equal(Object.hasOwn(raw, "readUpToSeq"), false);
  assert.equal(Object.hasOwn(raw, "outbox"), false);
}

test("R184-r2-M2c choices.submit 阶段一推进后宿主发送失败：reconcile 回挂 awaiting 同时把水位封顶回退，重试成功后再推进且公开契约始终严格", async () => {
  let now = NOW0 + 45_000;
  const h = await createQaHarness({ now: () => now });
  try {
    seedRaw(h, {
      unread: false, awaiting: ["c-1"], cards: [card("c-1")],
      bindings: [{ cardId: "c-1", callId: "call-c-1", turnId: "t-r2-seed", attachedAt: NOW0, roundSeq: 1 }],
    });
    now += 50;
    h.paseo.setSendImpl(async () => { throw new Error("模拟确定性宿主拒绝"); });
    const failedView = await h.choices.control({ action: "submit", agentId: "a1", cardId: "c-1", actionId: "confirm", selectedIds: ["a"], note: "失败重试" }, { paseo: h.paseo.api } as any);
    assert.equal(failedView.card?.state, "send_failed");
    const rolledBack = await waitFor(() => {
      const s = readWorking(h);
      return s.qa.topics["qa-1"]!.awaiting?.cardIds.includes("c-1") ? s : null;
    }, 1500, "direct submit failure re-attaches awaiting");
    assert.equal((rolledBack.meta[CHOICES_METADATA_KEY] as any).cards["c-1"].submission.delivery, "failed");
    assert.equal((rolledBack.qa.topics["qa-1"] as any).consumedUpToRoundSeq ?? 0, 0, "failed direct submit must not leave advanced watermark hiding retry context");
    assert.equal(rolledBack.state.topics["qa-1"].consumedUpToRoundSeq ?? 0, 0);
    assertFrozenPublicKeys(rolledBack.rawPublic, "M2c failed");
    assert.ok(parseQaStoredProjection(rolledBack.meta[QA_TOPICS_METADATA_KEY], rolledBack.state, "a1", rolledBack.meta["session-workbench-qa-outbox"]));

    now += 100;
    h.paseo.setSendImpl(async () => {});
    const retried = await h.choices.control({ action: "submit", agentId: "a1", cardId: "c-1", actionId: "confirm", selectedIds: ["a"], note: "失败重试" }, { paseo: h.paseo.api } as any);
    assert.equal(retried.card?.state, "submitted");
    const recovered = readWorking(h);
    assert.equal(recovered.qa.topics["qa-1"]!.awaiting, null);
    assert.equal((recovered.qa.topics["qa-1"] as any).consumedUpToRoundSeq, 1, "successful retry advances watermark again in stage one");
    assert.equal((recovered.meta[CHOICES_METADATA_KEY] as any).cards["c-1"].submission.delivery, "sent");
    assertFrozenPublicKeys(recovered.rawPublic, "M2c recovered");
  } finally { await h.dispose(); }
});

async function setupPendingPureFailure(h: Awaited<ReturnType<typeof createQaHarness>>, nowRef: { value: number }) {
  seedRaw(h, { unread: true });
  nowRef.value += 50;
  let openGate!: () => void;
  const gate = new Promise<void>(resolve => { openGate = resolve; });
  let calls = 0;
  h.paseo.setSendImpl(async () => { calls += 1; await gate; throw new Error("模拟网络超时持续存在"); });
  const accepted = await h.callControl({ agentId: "a1", action: "submit_batch", cards: [], text: "继续", consumeUnreadUpToSeq: 1, recovery: { followText: "继续" } });
  assert.equal(accepted.ok, true, JSON.stringify(accepted));
  assert.equal(accepted.delivery, "queued");
  await waitFor(() => calls === 1 ? true : null, 1500, "first background send entered");
  const immediate = readWorking(h);
  assert.equal((immediate.qa.topics["qa-1"] as any).consumedUpToRoundSeq, 1);
  assert.equal(immediate.qa.readUpToSeq, 1);
  assert.equal(immediate.qa.topics["qa-1"]!.unreadAssistant, false);
  assert.equal(immediate.state.outbox.jobs[0].topicEffects.length, 1);
  return { accepted, openGate, gate, calls: () => calls };
}

test("R184-r2-M3a 纯文字终态失败前同主题已有更新助手轮：水位/readUpToSeq 绝不回退，只重亮 unread/review 保留失败回灌", async () => {
  const nowRef = { value: NOW0 + 50_000 };
  const h = await createQaHarness({ now: () => nowRef.value, queueRetryDelaysMs: [12, 12, 12] });
  let open: (() => void) | undefined;
  try {
    const pending = await setupPendingPureFailure(h, nowRef);
    open = pending.openGate;
    await appendNewRoundOnSameTopic(h, "t-r2-m3-newer-round", "主控新回答：旧任务仍在途中时到达的新一轮。");
    const advanced = readWorking(h);
    assert.equal(advanced.qa.topics["qa-1"]!.turnCount, 2);
    assert.equal((advanced.qa.topics["qa-1"] as any).consumedUpToRoundSeq, 1, "new round itself does not rewind watermark");
    assert.equal(advanced.qa.readUpToSeq, 1);
    assert.equal(advanced.qa.topics["qa-1"]!.unreadAssistant, true);
    assert.equal(advanced.state.outbox.jobs[0].status, "queued");

    pending.openGate();
    const failed = await waitFor(() => {
      const s = readWorking(h);
      return s.state.outbox?.jobs?.[0]?.status === "failed" ? s : null;
    }, 3000, "pure text job terminal failed after newer round");
    assert.equal(pending.calls(), 4, "initial + 3 retries");
    assert.equal((failed.qa.topics["qa-1"] as any).consumedUpToRoundSeq, 1, "newer turnCount protects consumed watermark from rollback to 0");
    assert.equal(failed.qa.readUpToSeq, 1, "newer turnCount protects readUpToSeq from rollback to 0");
    assert.equal(failed.qa.topics["qa-1"]!.turnCount, 2);
    assert.equal(failed.qa.topics["qa-1"]!.unreadAssistant, true, "capsule stays lit");
    assert.equal(failed.qa.topics["qa-1"]!.settledAt, null);
    assert.ok(failed.qa.review.actionableCount >= 1);
    assert.equal(failed.state.outbox.jobs[0].status, "failed");
    assert.equal(failed.state.outbox.jobs[0].topicEffects[0].turnCountAfter, 1, "effect records post-consumption turnCount baseline");
    assert.equal(failed.state.outbox.jobs[0].recovery.followText, "继续", "failed raw input still available for retry");
  } finally {
    open?.();
    await h.dispose();
  }
});

test("R184-r2-M3b 纯文字终态失败前新轮已被后续合法操作推进（水位2）：水位与游标绝不回退，unread 重新点亮展示失败重试", async () => {
  const nowRef = { value: NOW0 + 80_000 };
  const h = await createQaHarness({ now: () => nowRef.value, queueRetryDelaysMs: [12, 12, 12] });
  let open: (() => void) | undefined;
  try {
    const pending = await setupPendingPureFailure(h, nowRef);
    open = pending.openGate;
    await appendNewRoundOnSameTopic(h, "t-r2-m3-progressed", "主控新回答：第二轮到达。");
    const advanced = readWorking(h);
    const read = await h.callControl({ agentId: "a1", action: "mark_read", topicId: "qa-1", expectedRevision: advanced.qa.topics["qa-1"]!.revision });
    assert.equal(read.ok, true, JSON.stringify(read));
    const progressed = readWorking(h);
    assert.equal((progressed.qa.topics["qa-1"] as any).consumedUpToRoundSeq, 2);
    assert.equal(progressed.qa.readUpToSeq, 1, "same-entry newer round keeps cumulative entrySeq cursor at 1 until further entries");
    assert.equal(progressed.qa.topics["qa-1"]!.unreadAssistant, false);
    assert.equal(progressed.qa.review.unreadCount, 0);
    assert.equal(progressed.state.outbox.jobs[0].status, "queued");

    pending.openGate();
    const failed = await waitFor(() => {
      const s = readWorking(h);
      return s.state.outbox?.jobs?.[0]?.status === "failed" ? s : null;
    }, 3000, "pure text job terminal failed after newer legitimate progress");
    assert.equal((failed.qa.topics["qa-1"] as any).consumedUpToRoundSeq, 2, "further watermark advance 1->2 never rewinds");
    assert.equal(failed.qa.readUpToSeq, 1, "readUpToSeq is not rewound to 0 when watermark shows newer legitimate progress");
    assert.equal(failed.qa.topics["qa-1"]!.turnCount, 2);
    assert.equal(failed.qa.topics["qa-1"]!.unreadAssistant, true, "pure failure relights unread even though progress was not rolled back");
    assert.equal(failed.qa.topics["qa-1"]!.settledAt, null);
    assert.ok(failed.qa.review.unreadCount >= 1, "review/capsule lights up for failed raw-input recovery");
    assert.ok(failed.qa.review.actionableCount >= 1);
    assert.equal(failed.state.outbox.jobs[0].status, "failed");
    assert.equal(failed.state.outbox.jobs[0].recovery.followText, "继续");
  } finally {
    open?.();
    await h.dispose();
  }
});

test("R184-r2-M3c 纯文字任务终态失败后原宿主 promise 迟到成功：只收敛 sent，绝不重新消费已保护的新助手轮；仅用户显式已读才消费", async () => {
  const nowRef = { value: NOW0 + 110_000 };
  const h = await createQaHarness({ now: () => nowRef.value, queueRetryDelaysMs: [5, 5], queueSendTimeoutMs: 25, queuePersistRetryMs: 5 });
  const transport: { release?: () => void } = {};
  let calls = 0;
  try {
    seedRaw(h, { unread: true });
    nowRef.value += 50;
    h.paseo.setSendImpl(async () => {
      calls += 1;
      if (calls === 1) await new Promise<void>(resolve => { transport.release = resolve; });
      else throw new Error("agent_request_outcome_unknown");
    });
    const accepted = await h.callControl({ agentId: "a1", action: "submit_batch", cards: [], text: "继续", consumeUnreadUpToSeq: 1, recovery: { followText: "继续" } });
    assert.equal(accepted.ok, true, JSON.stringify(accepted));
    assert.equal(accepted.delivery, "queued");
    const queued = readWorking(h);
    assert.equal((queued.qa.topics["qa-1"] as any).consumedUpToRoundSeq, 1);
    assert.equal(queued.state.outbox.jobs[0].topicEffects[0].turnCountAfter, 1);

    // The host transport for the first job is still pending while a newer assistant round arrives in the same topic.
    await appendNewRoundOnSameTopic(h, "t-r2-m3c-late", "M3C-NEW-ROUND-MARKER 新助手回答必须保持未读可见。");
    const advanced = readWorking(h);
    assert.equal(advanced.qa.topics["qa-1"]!.turnCount, 2);
    assert.equal(advanced.qa.topics["qa-1"]!.unreadAssistant, true);
    assert.equal((advanced.qa.topics["qa-1"] as any).consumedUpToRoundSeq, 1);
    assert.equal(advanced.qa.readUpToSeq, 1);

    const failed = await waitFor(() => {
      const s = readWorking(h);
      return s.state.outbox?.jobs?.[0]?.status === "failed" ? s : null;
    }, 2500, "old transport locally exhausted after newer round");
    assert.equal(calls, 3, "initial bounded timeout + two uncertain retries locally exhausted");
    assert.equal(typeof transport.release, "function");
    assert.equal((failed.qa.topics["qa-1"] as any).consumedUpToRoundSeq, 1, "M3 preserves newer-round consumption boundary");
    assert.equal(failed.qa.readUpToSeq, 1);
    assert.equal(failed.qa.topics["qa-1"]!.unreadAssistant, true);
    assert.ok(failed.qa.review.actionableCount >= 1);

    // Original host transport finally succeeds. It only proves the old task sent; it must not consume the newer round.
    transport.release!();
    const converged = await waitFor(() => {
      const s = readWorking(h);
      return s.state.outbox?.jobs?.[0]?.status === "sent" ? s : null;
    }, 2500, "late host success converges outbox task to sent");
    assert.equal(calls, 3, "late convergence adds zero sends");
    assert.equal(converged.state.outbox.jobs[0].status, "sent");
    assert.equal(converged.qa.topics["qa-1"]!.turnCount, 2);
    assert.equal((converged.qa.topics["qa-1"] as any).consumedUpToRoundSeq, 1, "late old success must not advance watermark over newer round to 2");
    assert.equal(converged.qa.readUpToSeq, 1, "late old success must not rewind or over-consume cursor");
    assert.equal(converged.qa.topics["qa-1"]!.unreadAssistant, true, "newer assistant answer stays unread after old late success");
    assert.equal(converged.qa.topics["qa-1"]!.settledAt, null, "newer unread round remains unsettled/actionable");
    assert.ok(converged.qa.review.unreadCount >= 1, "review still counts newer unseen answer");
    assert.ok(converged.qa.review.actionableCount >= 1, "capsule stays lit; old success does not hide new reply");
    assertFrozenPublicKeys(converged.rawPublic, "M3c late success");
    const visible = await h.callControl({ agentId: "a1", action: "get_topic", topicId: "qa-1" });
    assert.equal(visible.ok, true, JSON.stringify(visible));
    assert.ok(JSON.stringify(visible.rounds).includes("M3C-NEW-ROUND-MARKER"), "get_topic still returns newer assistant round after old task late success");
    assert.equal(JSON.stringify(visible.rounds).includes("t-r2-seed"), false, "already-consumed original round stays hidden");

    // Only a later explicit user action may consume the newer round.
    nowRef.value += 100;
    const read = await h.callControl({ agentId: "a1", action: "mark_read", topicId: "qa-1", expectedRevision: converged.qa.topics["qa-1"]!.revision });
    assert.equal(read.ok, true, JSON.stringify(read));
    const userRead = readWorking(h);
    assert.equal((userRead.qa.topics["qa-1"] as any).consumedUpToRoundSeq, 2, "explicit user mark_read advances protected newer round");
    assert.equal(userRead.qa.topics["qa-1"]!.unreadAssistant, false);
    assert.equal(userRead.qa.review.actionableCount, 0);
  } finally {
    transport.release?.();
    await h.dispose();
  }
});
