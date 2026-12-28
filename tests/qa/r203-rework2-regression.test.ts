import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createQaHarness, sleep, userEntry, assistantEntry } from "./helpers.ts";
import {
  QA_TOPICS_METADATA_KEY, QA_STATE_METADATA_KEY, deriveReview, parseQaStoredProjection,
  type QaOutboxJob, type QaTopic,
} from "../../shared/qa-contract.ts";

/**
 * R203 rework #2 cross-machine review regressions (real MetadataTransactionManager + real QA v3 outbox worker).
 * Covers:
 *  - R2-MF-01: older sent (order < failed.order, same messageId + same payloadHash) must atomically compensate a
 *    newer failed record during server canonicalization, even after 13 unrelated sends evict the older sent summary;
 *  - R2-MF-02: samePayload whole-intent coverage is strictly limited to the same followTopicId and witnesses created
 *    at/after failedAt; cross-topic / pre-failure identical text never kills an unresolved failed draft, while a
 *    later same-topic identical resend still compensates correctly.
 */

const STATE_KEY = "session-workbench-qa-state";
const OUTBOX_KEY = "session-workbench-qa-outbox";
const NOW0 = 2_620_000_000_000;

const sha256 = (value: string): string => createHash("sha256").update(value, "utf8").digest("hex");

function topic(seq: number, over: Partial<QaTopic> = {}): QaTopic {
  return {
    topicId: `qa-${seq}`, seq, entrySeq: seq, title: `R203 返工#2 事项 ${seq}`, createdAt: NOW0 + seq, updatedAt: NOW0 + seq * 10,
    settledAt: null, revision: 1, unreadAssistant: false, awaiting: null, turnCount: 1, turnIds: [`t-${seq}`],
    lastAssistantTurnId: `t-${seq}`, cardBindings: [], ...over,
  } as QaTopic;
}

function seedClean(h: Awaited<ReturnType<typeof createQaHarness>>, topics: QaTopic[]) {
  const T = NOW0 + 1000;
  const doc: any = {
    version: 1, agentId: "a1", revision: 1, nextSeq: Math.max(0, ...topics.map(t => t.seq)),
    archivedAt: null, updatedAt: T,
    review: { alertRevision: 1, pendingCount: 0, unreadCount: 0, actionableCount: 0, earliestExpiresAt: null, items: [] },
    topics: Object.fromEntries(topics.map(t => [t.topicId, {
      topicId: t.topicId, seq: t.seq, title: t.title, createdAt: t.createdAt, updatedAt: t.updatedAt, settledAt: t.settledAt,
      revision: t.revision, unreadAssistant: t.unreadAssistant,
      awaiting: t.awaiting === null ? null : { cardIds: [...t.awaiting.cardIds], expiresAt: t.awaiting.expiresAt },
      turnCount: t.turnCount, turnIds: [...t.turnIds], lastAssistantTurnId: t.lastAssistantTurnId,
      cardBindings: t.cardBindings.map(binding => ({
        cardId: binding.cardId, callId: binding.callId, turnId: binding.turnId, attachedAt: binding.attachedAt,
      })),
    }])),
  };
  doc.review = deriveReview(doc, T, 1);
  const meta = h.paseo.ensure("a1").metadata as any;
  meta[QA_TOPICS_METADATA_KEY] = doc;
}

function readPersisted(h: Awaited<ReturnType<typeof createQaHarness>>) {
  const meta = h.paseo.ensure("a1").metadata as any;
  const projection = parseQaStoredProjection(meta[QA_TOPICS_METADATA_KEY], meta[STATE_KEY], "a1", meta[OUTBOX_KEY]);
  const outbox = projection?.state.outbox ? structuredClone(projection.state.outbox) : null;
  return { meta, projection, outbox, jobs: (outbox?.jobs ?? []) as any[] };
}

async function waitFor<T>(predicate: () => T | null | undefined | false, timeoutMs: number, label: string): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: T | null | undefined | false;
  while (Date.now() < deadline) {
    last = predicate();
    if (last) return last;
    await sleep(8);
  }
  throw new Error(`waitFor timeout (${timeoutMs}ms): ${label}`);
}

function roundTrip(): { firstTransport: { release?: () => void }; impl: () => Promise<void>; calls: () => number } {
  const firstTransport: { release?: () => void } = {};
  let calls = 0;
  const impl = async () => {
    calls += 1;
    if (calls === 1) {
      await new Promise<void>(resolve => { firstTransport.release = resolve; });
      throw new Error("host_rejected deterministic R203 返工#2 挂起任务失败");
    }
  };
  return { firstTransport, impl, calls: () => calls };
}

test("R203-R2-MF-01 旧 sent 同键同载荷补偿较新 failed：服务端 canonical 原子消解为墓碑，13 条无关发送挤出旧 sent 后仍不复胖", async () => {
  const T = NOW0 + 200_000;
  const h = await createQaHarness({ now: () => T + 500, queueRetryDelaysMs: [], queueSendTimeoutMs: 10_000 });
  try {
    seedClean(h, [topic(1, { unreadAssistant: true })]);
    const text = "R203 返工#2 旧 sent 反向补偿较新 failed 的正文";
    const messageId = "session-workbench:qa:follow:qa-1:rework2-older-sent";
    const payloadHash = sha256(text);
    const olderSent = {
      jobId: "qj-1", order: 1, kind: "text", messageId,
      createdAt: T - 5000, submittedAt: T - 4999, status: "sent", attempts: 0, cardIds: [],
      followTopicId: "qa-1", payloadHash, recoveryFollowTextHash: sha256(text), sentAt: T - 4900,
    };
    const laterFailed = {
      jobId: "qj-2", order: 2, kind: "text", messageId,
      queuedPayloadText: text, createdAt: T - 3000, submittedAt: T - 3000, status: "failed", attempts: 1, cardIds: [],
      followTopicId: "qa-1", payloadHash, recovery: { followText: text }, topicEffects: [],
      failedAt: T - 2000, failureReason: "宿主确定性拒绝，已回翻待重试",
    };
    const unrelated = Array.from({ length: 13 }, (_, index) => ({
      jobId: `qj-${3 + index}`, order: 3 + index, kind: "text",
      messageId: `session-workbench:qa:follow:qa-2:rework2-unrelated-${index}`,
      createdAt: T - 1500 + index, submittedAt: T - 1500 + index, status: "sent", attempts: 0, cardIds: [],
      followTopicId: "qa-2", payloadHash: sha256(`rework2-unrelated-${index}`), sentAt: T - 1000 + index,
    }));
    (h.paseo.ensure("a1").metadata as any)[STATE_KEY] = {
      version: 1, agentId: "a1", updatedAt: T, readUpToSeq: 0,
      topics: { "qa-1": { entrySeq: 1 } },
      outbox: { version: 1, agentId: "a1", nextSeq: 15, updatedAt: T - 900, jobs: [olderSent, laterFailed, ...unrelated] },
    };
    const got = await h.callControl({ agentId: "a1", action: "get_topic", topicId: "qa-1" });
    assert.equal(got.ok, true, JSON.stringify(got));
    const after = readPersisted(h);
    assert.equal(after.jobs.some(job => job.order === 1), false, "旧 sent 已被 13 条无关成功任务挤出最近 12 条窗口");
    assert.equal(after.jobs.filter(job => job.status === "sent").length, 12, "sent 窗口有界 12 条");
    const tombstone = after.jobs.find(job => job.order === 2);
    assert.ok(tombstone, "较新 failed 以已消解墓碑留痕，不得被裁剪也不得保持胖记录");
    assert.equal(tombstone.status, "failed");
    assert.equal(typeof tombstone.recoveryResolvedAt, "number", "服务端 canonical 必须用更早同键同载荷 sent 原子消解较新 failed");
    assert.equal(tombstone.recoveryResolvedAt, olderSent.sentAt, "消解时刻取更早 sent.sentAt（回退 failedAt/updatedAt）");
    assert.equal("recovery" in tombstone, false, "已消解 failed 不得保留 recovery");
    assert.equal("queuedPayloadText" in tombstone, false, "已消解 failed 不得保留线缆正文");
    assert.equal("topicEffects" in tombstone, false, "已消解 failed 不得保留主题快照");
    assert.equal(tombstone.messageId, messageId);
    assert.equal(tombstone.payloadHash, payloadHash);
    const mod: any = await import("../../shared/qa-contract.ts");
    assert.equal(typeof mod.findOlderSentCompensatingJob, "function", "统一辅助 findOlderSentCompensatingJob 必须导出");
    const compensating = mod.findOlderSentCompensatingJob(laterFailed as QaOutboxJob, [olderSent, laterFailed] as QaOutboxJob[]);
    assert.equal(compensating?.jobId, olderSent.jobId, "客户端判定与服务端 canonical 共用同一旧 sent 补偿查找");
    assert.equal(mod.isQaOutboxFailedCompensatedByOlderSent(laterFailed as QaOutboxJob, [olderSent, laterFailed] as QaOutboxJob[]), true);
    const view = mod.resolveQaOutboxRecovery(tombstone as QaOutboxJob, after.jobs as QaOutboxJob[], { includeUnsent: true });
    assert.equal(view.resolved, true, "已消解墓碑在客户端视图中零可回灌内容");
    assert.equal(view.recovery, undefined);
  } finally { await h.dispose(); }
});

test("R203-R2-MF-02a 跨话题同文不误杀：qa-1 的「继续」挂起失败后 qa-2 的「继续」成功，qa-1 失败稿完整保留", async () => {
  let now = NOW0 + 210_000;
  const h = await createQaHarness({ now: () => now, queueRetryDelaysMs: [], queueSendTimeoutMs: 10_000 });
  const gate = roundTrip();
  try {
    seedClean(h, [topic(1, { unreadAssistant: true }), topic(2, { unreadAssistant: true })]);
    h.paseo.setSendImpl(gate.impl);
    now += 5;
    const first = await h.callControl({
      agentId: "a1", action: "submit_batch", cards: [], text: "继续", consumeUnreadUpToSeq: 1, recovery: { followText: "继续" },
    });
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal(first.delivery, "queued");
    await waitFor(() => h.paseo.calls.send.length === 1 ? true : null, 1500, "qa-1 首次发送进入挂起");
    const initial = readPersisted(h);
    const job1 = initial.jobs[0]!;
    assert.equal(job1.status, "queued");
    assert.equal(job1.followTopicId, "qa-1");
    assert.equal(job1.payloadHash, sha256("继续"));

    // A real new assistant round on qa-2 moves the full-document progress fingerprint, so the identical "继续"
    // becomes a distinct durable job routed to qa-2 instead of merging into the still-queued qa-1 job.
    now += 50;
    const qa2MessageId = "session-workbench:qa:follow:qa-2:r2-mf02a-round";
    h.startTurn("a1", "t-r2-mf02a-qa2-new");
    h.paseo.setTimeline("a1", [
      userEntry("t-r2-mf02a-qa2-new", 1, "继续", { messageId: qa2MessageId, clientMessageId: qa2MessageId }),
      assistantEntry("t-r2-mf02a-qa2-new", 2, "R2-MF-02a qa-2 新助手轮回答，用户转向另一个话题继续。"),
    ]);
    h.endTurn("a1");
    await h.turnAfter("a1", "t-r2-mf02a-qa2-new");
    const roundDoc = (h.paseo.ensure("a1").metadata as any)[QA_TOPICS_METADATA_KEY].topics;
    assert.equal(roundDoc["qa-2"].turnCount, 2, "预置：qa-2 已出现新助手轮");
    assert.equal(roundDoc["qa-2"].unreadAssistant, true);
    assert.equal(roundDoc["qa-1"].turnCount, 1, "qa-1 仍停在挂起任务入队时的进度基线");
    now += 50;
    const second = await h.callControl({
      agentId: "a1", action: "submit_batch", cards: [], text: "继续", consumeUnreadUpToSeq: 2, recovery: { followText: "继续" },
    });
    assert.equal(second.ok, true, JSON.stringify(second));
    assert.equal(second.delivery, "queued");
    assert.notEqual(second.messageId, first.messageId, "跨话题同文是不同宿主幂等键");
    const queuedBoth = readPersisted(h);
    const queued2 = queuedBoth.jobs.find(job => job.order === 2)!;
    assert.equal(queued2.status, "queued");
    assert.equal(queued2.followTopicId, "qa-2");
    assert.equal(queued2.payloadHash, job1.payloadHash, "预置：两任务线缆字节完全相同");
    assert.notEqual(queued2.messageId, job1.messageId);

    // Release the hanging qa-1 transport as a deterministic rejection: qa-1 turns terminally failed, then the FIFO
    // delivers the already-queued qa-2 "继续" successfully.
    gate.firstTransport.release?.();
    const settled = await waitFor(() => {
      const s = readPersisted(h);
      return s.jobs.find(job => job.order === 1)?.status === "failed"
        && s.jobs.find(job => job.order === 2)?.status === "sent" ? s : null;
    }, 2500, "qa-1 终态失败且 qa-2 成功送达");
    const failed1 = settled.jobs.find(job => job.order === 1)!;
    const sent2 = settled.jobs.find(job => job.order === 2)!;
    assert.equal(gate.calls(), 2);
    assert.equal(h.paseo.calls.send.length, 2);
    assert.equal(sent2.status, "sent");
    assert.equal("queuedPayloadText" in sent2, false);
    assert.equal(failed1.status, "failed");
    assert.equal(failed1.followTopicId, "qa-1");
    assert.equal(sent2.followTopicId, "qa-2");
    assert.equal(failed1.messageId, first.messageId);
    assert.equal(sent2.messageId, second.messageId);
    assert.equal("recoveryResolvedAt" in failed1, false, "不同话题的同文成功绝不消解 qa-1 失败稿");
    assert.equal(failed1.recovery?.followText, "继续", "qa-1 失败稿恢复正文完整保留");
    assert.equal(failed1.queuedPayloadText, "继续", "qa-1 失败稿原始线缆载荷完整保留供同键重试");
    assert.ok(Array.isArray(failed1.topicEffects), "qa-1 失败稿主题回翻快照完整保留");
    const mod: any = await import("../../shared/qa-contract.ts");
    const view = mod.resolveQaOutboxRecovery(failed1 as QaOutboxJob, settled.jobs as QaOutboxJob[], { includeUnsent: true });
    assert.equal(view.resolved, false, "客户端视图仍可回灌 qa-1 失败稿");
    assert.deepEqual(view.recovery, { followText: "继续" });
  } finally {
    gate.firstTransport.release?.();
    await h.dispose();
  }
});

test("R203-R2-MF-02b 同话题但早于 failedAt 的成功同文见证不误杀后失败稿", async () => {
  let now = NOW0 + 220_000;
  const h = await createQaHarness({ now: () => now, queueRetryDelaysMs: [], queueSendTimeoutMs: 10_000 });
  const gate = roundTrip();
  try {
    seedClean(h, [topic(1, { unreadAssistant: true })]);
    h.paseo.setSendImpl(gate.impl);
    now += 5;
    const first = await h.callControl({
      agentId: "a1", action: "submit_batch", cards: [], text: "继续", consumeUnreadUpToSeq: 1, recovery: { followText: "继续" },
    });
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal(first.delivery, "queued");
    await waitFor(() => h.paseo.calls.send.length === 1 ? true : null, 1500, "同话题首任务进入挂起");
    const outgoing1 = h.paseo.calls.send[0]!;
    assert.match(String(outgoing1.messageId), /^session-workbench:qa:follow:qa-1:/);
    const job1Before = readPersisted(h).jobs[0]!;
    assert.equal(job1Before.followTopicId, "qa-1");
    assert.equal(job1Before.status, "queued");

    // While job 1 is still hanging/queued, a fresh assistant round appears on the same topic qa-1.
    now += 100;
    h.startTurn("a1", "t-r2-mf02b-round");
    h.paseo.setTimeline("a1", [
      userEntry("t-r2-mf02b-round", 1, outgoing1.text, { messageId: outgoing1.messageId!, clientMessageId: outgoing1.messageId! }),
      assistantEntry("t-r2-mf02b-round", 2, "R2-MF-02b 同一话题的新助手轮回答，用户再次发送继续。"),
    ]);
    h.endTurn("a1");
    await h.turnAfter("a1", "t-r2-mf02b-round");
    const roundDoc = (h.paseo.ensure("a1").metadata as any)[QA_TOPICS_METADATA_KEY].topics["qa-1"];
    assert.equal(roundDoc.turnCount, 2, "预置：qa-1 已出现新助手轮");
    assert.equal(roundDoc.unreadAssistant, true);

    now += 50;
    const second = await h.callControl({
      agentId: "a1", action: "submit_batch", cards: [], text: "继续", consumeUnreadUpToSeq: 1, recovery: { followText: "继续" },
    });
    assert.equal(second.ok, true, JSON.stringify(second));
    assert.equal(second.delivery, "queued");
    assert.notEqual(second.messageId, first.messageId, "同话题第二次同文是新意图，分配不同幂等键");
    const both = readPersisted(h);
    const job1Queued = both.jobs.find(job => job.order === 1)!;
    const job2Queued = both.jobs.find(job => job.order === 2)!;
    assert.equal(job2Queued.status, "queued");
    assert.equal(job2Queued.followTopicId, "qa-1", "预置：同话题 qa-1");
    assert.equal(job2Queued.payloadHash, job1Queued.payloadHash, "预置：同线缆字节");
    assert.equal(job2Queued.payloadHash, sha256("继续"));
    assert.equal(job2Queued.createdAt, now, "job2 在 job1 终态失败之前已创建并入队");

    // Only now does the hanging first transport reject, so job 1 fails at a timestamp strictly later than job2.createdAt.
    now += 50;
    gate.firstTransport.release?.();
    const settled = await waitFor(() => {
      const s = readPersisted(h);
      return s.jobs.find(job => job.order === 1)?.status === "failed"
        && s.jobs.find(job => job.order === 2)?.status === "sent" ? s : null;
    }, 2500, "job1 终态失败后 job2 成功送达");
    const failed1 = settled.jobs.find(job => job.order === 1)!;
    const sent2 = settled.jobs.find(job => job.order === 2)!;
    assert.equal(failed1.status, "failed");
    assert.equal(sent2.status, "sent");
    assert.equal(typeof failed1.failedAt, "number");
    assert.ok(sent2.createdAt < failed1.failedAt, "预置：同话题同载荷见证的 createdAt 早于 failedAt");
    assert.equal(sent2.followTopicId, failed1.followTopicId);
    assert.equal(sent2.payloadHash, failed1.payloadHash);
    assert.notEqual(sent2.messageId, failed1.messageId, "不靠同 messageId，仅检验 samePayload 时序限定");
    assert.equal("recoveryResolvedAt" in failed1, false, "失败前已创建并成功的同话题同文见证绝不倒推补偿后失败任务");
    assert.equal(failed1.recovery?.followText, "继续", "后失败稿恢复内容完整保留");
    assert.equal(failed1.queuedPayloadText, "继续", "后失败稿原始载荷完整保留");
    assert.ok(Array.isArray(failed1.topicEffects) && failed1.topicEffects.length > 0, "后失败稿主题回翻快照完整保留");
    const mod: any = await import("../../shared/qa-contract.ts");
    const view = mod.resolveQaOutboxRecovery(failed1 as QaOutboxJob, settled.jobs as QaOutboxJob[], { includeUnsent: true });
    assert.equal(view.resolved, false);
    assert.deepEqual(view.recovery, { followText: "继续" });
  } finally {
    gate.firstTransport.release?.();
    await h.dispose();
  }
});

test("R203-R2-MF-02c 晚于 failedAt 的同话题原样重发才正确补偿旧失败稿（同载荷不同 messageId）", async () => {
  let now = NOW0 + 230_000;
  const h = await createQaHarness({ now: () => now, queueRetryDelaysMs: [], queueSendTimeoutMs: 10_000 });
  const gate = roundTrip();
  try {
    seedClean(h, [topic(1, { unreadAssistant: true })]);
    h.paseo.setSendImpl(gate.impl);
    now += 5;
    const first = await h.callControl({
      agentId: "a1", action: "submit_batch", cards: [], text: "继续", consumeUnreadUpToSeq: 1, recovery: { followText: "继续" },
    });
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal(first.delivery, "queued");
    await waitFor(() => h.paseo.calls.send.length === 1 ? true : null, 1500, "第三重发正控：首任务挂起");
    const outgoing1 = h.paseo.calls.send[0]!;
    // Round 2: identical follow-up on the same topic qa-1, created BEFORE job 1 eventually fails.
    now += 100;
    h.startTurn("a1", "t-r2-mf02c-round2");
    h.paseo.setTimeline("a1", [
      userEntry("t-r2-mf02c-round2", 1, outgoing1.text, { messageId: outgoing1.messageId!, clientMessageId: outgoing1.messageId! }),
      assistantEntry("t-r2-mf02c-round2", 2, "R2-MF-02c 第二轮新助手回答。"),
    ]);
    h.endTurn("a1");
    await h.turnAfter("a1", "t-r2-mf02c-round2");
    now += 50;
    const second = await h.callControl({
      agentId: "a1", action: "submit_batch", cards: [], text: "继续", consumeUnreadUpToSeq: 1, recovery: { followText: "继续" },
    });
    assert.equal(second.ok, true, JSON.stringify(second));
    assert.equal(second.delivery, "queued");
    assert.notEqual(second.messageId, first.messageId);
    const createdAt2 = readPersisted(h).jobs.find(job => job.order === 2)!.createdAt;
    assert.equal(createdAt2, now);
    now += 50;
    gate.firstTransport.release?.();
    const afterRound2 = await waitFor(() => {
      const s = readPersisted(h);
      return s.jobs.find(job => job.order === 1)?.status === "failed"
        && s.jobs.find(job => job.order === 2)?.status === "sent" ? s : null;
    }, 2500, "第二轮同文见证送达而首任务失败");
    const failed1 = afterRound2.jobs.find(job => job.order === 1)!;
    const sent2 = afterRound2.jobs.find(job => job.order === 2)!;
    assert.ok(createdAt2 < failed1.failedAt, "早于 failedAt 的第二轮成功见证不消解首任务（前置正控）");
    assert.equal("recoveryResolvedAt" in failed1, false);

    // Round 3: AFTER failedAt, the user deliberately sends identical "继续" on the same topic again. The new job has
    // a fresh messageId (the latest same-intent record is the sent round-2 job), so sameMessageId cannot be the
    // reason it compensates: the later same-topic witness must satisfy the samePayload / followText coverage rules.
    now += 100;
    h.startTurn("a1", "t-r2-mf02c-round3");
    h.paseo.setTimeline("a1", [
      userEntry("t-r2-mf02c-round3", 1, sent2.queuedPayloadText ?? "继续", { messageId: sent2.messageId, clientMessageId: sent2.messageId }),
      assistantEntry("t-r2-mf02c-round3", 2, "R2-MF-02c 第三轮新助手回答，失败后用户再次发送同样的继续。"),
    ]);
    h.endTurn("a1");
    await h.turnAfter("a1", "t-r2-mf02c-round3");
    now += 50;
    const third = await h.callControl({
      agentId: "a1", action: "submit_batch", cards: [], text: "继续", consumeUnreadUpToSeq: 1, recovery: { followText: "继续" },
    });
    assert.equal(third.ok, true, JSON.stringify(third));
    assert.equal(third.delivery, "queued");
    assert.notEqual(third.messageId, failed1.messageId, "晚于 failedAt 的原样重发是新任务，不继承旧 failed messageId");
    assert.notEqual(third.messageId, second.messageId);
    const settled = await waitFor(() => {
      const s = readPersisted(h);
      return s.jobs.find(job => job.order === 3)?.status === "sent" ? s : null;
    }, 2500, "晚于 failedAt 的同话题原样重发送达");
    const sent3 = settled.jobs.find(job => job.order === 3)!;
    const compensated = settled.jobs.find(job => job.order === 1)!;
    assert.equal(sent3.followTopicId, "qa-1");
    assert.equal(sent3.payloadHash, sha256("继续"));
    assert.ok(sent3.createdAt >= (failed1.failedAt ?? 0), "第三轮见证 createdAt 不早于 failedAt");
    assert.equal(h.paseo.calls.send.length, 3);
    assert.equal(compensated.status, "failed");
    assert.equal(typeof compensated.recoveryResolvedAt, "number", "晚于 failedAt 的同话题同载荷成功发送必须正确补偿消解旧失败稿");
    assert.ok(compensated.recoveryResolvedAt >= (failed1.failedAt ?? 0), "消解时刻取覆盖见证的送达时刻");
    assert.equal("recovery" in compensated, false);
    assert.equal("queuedPayloadText" in compensated, false);
    assert.equal("topicEffects" in compensated, false);
    assert.equal(settled.jobs.find(job => job.order === 2)!.status, "sent");
  } finally {
    gate.firstTransport.release?.();
    await h.dispose();
  }
});

test("R203-R2-MF-02d resolveQaOutboxRecovery samePayload 边界矩阵：仅同话题且 createdAt >= failedAt 才整单覆盖，同 messageId/cardOverlap 原语义不变", async () => {
  const mod: any = await import("../../shared/qa-contract.ts");
  const payloadHash = sha256("继续");
  const baseFailed = (over: Record<string, unknown> = {}): QaOutboxJob => ({
    jobId: "qj-1", order: 1, kind: "text", messageId: "m-r2-failed", queuedPayloadText: "继续",
    createdAt: 1000, submittedAt: 1000, status: "failed", attempts: 0, cardIds: [], followTopicId: "qa-1",
    payloadHash, recovery: { followText: "继续" }, topicEffects: [], failedAt: 2000, failureReason: "host_rejected",
    ...over,
  } as any);
  const sentWitness = (over: Record<string, unknown> = {}): QaOutboxJob => ({
    jobId: "qj-2", order: 2, kind: "text", messageId: "m-r2-witness", createdAt: 2500, submittedAt: 2500,
    status: "sent", attempts: 0, cardIds: [], followTopicId: "qa-1", payloadHash, sentAt: 2600, ...over,
  } as any);
  const resolve = (failedJob: QaOutboxJob, witness: QaOutboxJob) => mod.resolveQaOutboxRecovery(failedJob, [failedJob, witness], { includeUnsent: false });

  // Negative: same bytes, different topic -> never cross-topic whole-intent coverage.
  assert.equal(resolve(baseFailed(), sentWitness({ followTopicId: "qa-2" })).resolved, false, "不同话题同文绝不整单覆盖");
  // Negative: same bytes, failed topic qa-1 but witness has no topic -> not the same topic.
  assert.equal(resolve(baseFailed(), sentWitness({ followTopicId: undefined })).resolved, false, "见证无话题与 failed qa-1 不同话题");
  // Negative: same topic + same bytes, but witness created before failedAt -> cannot back-compensate a later failure.
  assert.equal(resolve(baseFailed(), sentWitness({ followTopicId: "qa-1", createdAt: 1999, submittedAt: 1999 })).resolved, false, "createdAt 早于 failedAt 的同文见证不整单覆盖");
  // Negative: same as above using createdAt fallback when failedAt is absent (createdAt === 1000 baseline).
  assert.equal(resolve(baseFailed({ failedAt: undefined, createdAt: 3000 }), sentWitness({ followTopicId: "qa-1", createdAt: 2999, submittedAt: 2999 })).resolved, false);

  // Positive: same topic + same bytes + witness.createdAt === failedAt boundary is accepted.
  const atBoundary = resolve(baseFailed(), sentWitness({ followTopicId: "qa-1", createdAt: 2000, submittedAt: 2000 }));
  assert.equal(atBoundary.resolved, true, "同话题同载荷且 createdAt >= failedAt 正确整单覆盖");
  assert.equal(atBoundary.resolvedAt, 2600);
  // Positive: both sides without a topic count as the same "" topic.
  assert.equal(resolve(baseFailed({ followTopicId: undefined }), sentWitness({ followTopicId: undefined, createdAt: 3000, submittedAt: 3000 })).resolved, true, "同为无话题且时序合法仍整单覆盖");
  // Positive: same topic + same bytes + later createdAt.
  assert.equal(resolve(baseFailed(), sentWitness({ followTopicId: "qa-1", createdAt: 3000, submittedAt: 3000 })).resolved, true);
  // Positive: a failed job without any recovery can still be wholly covered by qualified samePayload alone.
  assert.equal(resolve(baseFailed({ recovery: undefined }), sentWitness({ followTopicId: "qa-1", createdAt: 3000, submittedAt: 3000 })).resolved, true, "无 recovery 失败任务仅由同话题同载荷且时序合法的见证即整单覆盖");
  assert.equal(resolve(baseFailed({ recovery: undefined }), sentWitness({ followTopicId: "qa-2", createdAt: 3000, submittedAt: 3000 })).resolved, false, "无 recovery 失败任务也不得被跨话题同文误覆盖");

  // Unchanged semantics: sameMessageId covers regardless of topic/time/payload.
  const sameKey = resolve(baseFailed(), sentWitness({
    messageId: "m-r2-failed", payloadHash: sha256("完全不同的字节"), followTopicId: "qa-2", createdAt: 500, submittedAt: 500,
  }));
  assert.equal(sameKey.resolved, true, "sameMessageId 维持原语义：同键见证整单覆盖");
  // Unchanged semantics: overlapping cardIds covers regardless of topic/time/payload.
  const failedCards = baseFailed({ kind: "cards", cardIds: ["c-r2-1"], recovery: undefined });
  const witnessedCards = sentWitness({ kind: "cards", cardIds: ["c-r2-1"], payloadHash: sha256("卡片线缆"), followTopicId: "qa-2", createdAt: 500, submittedAt: 500 });
  assert.equal(resolve(failedCards, witnessedCards).resolved, true, "cardOverlap 维持原语义：同卡见证整单覆盖");
});
