import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createQaHarness, sleep } from "./helpers.ts";
import { CHOICES_METADATA_KEY, type ChoicesDoc, type StoredChoiceCard } from "../../shared/choices.ts";
import {
  QA_TOPICS_METADATA_KEY, QA_STATE_METADATA_KEY, deriveReview, parseQaStoredProjection,
  type QaDoc, type QaTopic,
} from "../../shared/qa-contract.ts";
import { ChoiceStore } from "../../server/choices/store.ts";

/**
 * R203 rework #1 cross-machine review regressions (real MetadataTransactionManager + ChoiceService + QA v3).
 * Covers MF-01/MF-04 legacy hash backfill before slimming, MF-02 server-side atomic failed-recovery compensation,
 * MF-03 slim annotation anchor keys, S-01 snapshot isolation and S-02 missing-target error compatibility.
 */

const STATE_KEY = "session-workbench-qa-state";
const OUTBOX_KEY = "session-workbench-qa-outbox";
const NOW0 = 2_610_000_000_000;
const TTL = 600_000;

const sha256 = (value: string): string => createHash("sha256").update(value, "utf8").digest("hex");
const annotationKey = (anchor: { messageId: string; rowId: string; start: number; end: number }): string =>
  sha256(JSON.stringify([anchor.messageId, anchor.rowId, anchor.start, anchor.end]));
const recoveryIntentKey = (recovery: { followText?: string; annotations?: Array<{ question: string; anchor: Record<string, unknown> }> }): string =>
  JSON.stringify({
    followText: recovery.followText ?? "",
    annotations: (recovery.annotations ?? []).map(item => ({
      question: item.question,
      anchor: [
        item.anchor.messageId, item.anchor.rowId, item.anchor.start, item.anchor.end,
        item.anchor.quote, item.anchor.prefix, item.anchor.suffix,
      ],
    })),
  });

type RecoveryAnnotation = {
  question: string;
  anchor: { messageId: string; rowId: string; start: number; end: number; quote: string; prefix: string; suffix: string };
};

function annotation(question: string, over: Partial<RecoveryAnnotation["anchor"]> = {}): RecoveryAnnotation {
  return {
    question,
    anchor: {
      messageId: "qa-round-message-1", rowId: "", start: 0, end: 4, quote: "回滚边界", prefix: "", suffix: "",
      ...over,
    },
  };
}

function card(id: string, over: Partial<StoredChoiceCard> = {}): StoredChoiceCard {
  return {
    cardId: id, inputKey: `r203-r1-${id}`, title: `R203 返工卡片 ${id}`, hint: "请确认", mode: "single", allowNote: true,
    groups: [], items: [{ id: "a", label: "确认", defaultChecked: true }],
    actions: [{ id: "confirm", label: "确认", kind: "primary", submitsSelections: true }],
    createdAt: NOW0, expiresAt: NOW0 + TTL, submission: null, resolved: null, ...over,
  } as StoredChoiceCard;
}

function topic(seq: number, over: Partial<QaTopic> = {}): QaTopic {
  return {
    topicId: `qa-${seq}`, seq, entrySeq: seq, title: `R203 返工事项 ${seq}`, createdAt: NOW0 + seq, updatedAt: NOW0 + seq * 10,
    settledAt: null, revision: 1, unreadAssistant: false, awaiting: null, turnCount: 1, turnIds: [`t-${seq}`],
    lastAssistantTurnId: `t-${seq}`, cardBindings: [], ...over,
  } as QaTopic;
}

function seedClean(
  h: Awaited<ReturnType<typeof createQaHarness>>,
  topics: QaTopic[],
  cards: StoredChoiceCard[] = [],
) {
  const T = NOW0 + 1000;
  const doc = {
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
  } as any;
  doc.review = deriveReview(doc as QaDoc, T, 1);
  const meta = h.paseo.ensure("a1").metadata;
  meta[QA_TOPICS_METADATA_KEY] = doc;
  if (cards.length > 0) {
    const choices: ChoicesDoc = {
      version: 1, agentId: "a1", nextSeq: cards.length + 1, archivedAt: null, updatedAt: T,
      cards: Object.fromEntries(cards.map(c => [c.cardId, c])),
    };
    meta[CHOICES_METADATA_KEY] = choices;
  }
}

function readPersisted(h: Awaited<ReturnType<typeof createQaHarness>>) {
  const meta = h.paseo.ensure("a1").metadata as any;
  const projection = parseQaStoredProjection(meta[QA_TOPICS_METADATA_KEY], meta[STATE_KEY], "a1", meta[OUTBOX_KEY]);
  const outbox = projection?.state.outbox ? structuredClone(projection.state.outbox) : null;
  return { meta, projection, outbox, jobs: (outbox?.jobs ?? []) as any[] };
}

function rawState(h: Awaited<ReturnType<typeof createQaHarness>>): any {
  return (h.paseo.ensure("a1").metadata as any)[STATE_KEY];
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

function deterministicFailureController() {
  let rejectNext = false;
  const setRejectNext = (value: boolean) => { rejectNext = value; };
  const impl = async () => {
    if (!rejectNext) return;
    rejectNext = false;
    throw new Error("host_rejected deterministic 模拟确定性拒绝");
  };
  return { impl, setRejectNext };
}

test("R203-R1-MF-01a 旧 queued 缺 payloadHash/recoveryIntentHash：sent 结算前无损回填，2 秒内同原始批注意图重放仍只发送一次", async () => {
  let now = NOW0 + 20_000;
  const h = await createQaHarness({ now: () => now, queueRetryDelaysMs: [], queueSendTimeoutMs: 10_000 });
  let release: (() => void) | undefined;
  try {
    seedClean(h, [topic(1, { unreadAssistant: true })]);
    const gate = new Promise<void>(resolve => { release = resolve; });
    h.paseo.setSendImpl(async () => { await gate; });
    now += 5;
    const recovery = { followText: "解释风险", annotations: [annotation("旧版批注问题")] };
    const wireOriginal = "解释风险\n\n<chat-annotations>\nbatch: batch-OLD\n### 批注 1\n问题：旧版批注问题\n</chat-annotations>";
    const accepted = await h.callControl({
      agentId: "a1", action: "submit_batch", cards: [], text: wireOriginal, consumeUnreadUpToSeq: 1, recovery,
    });
    assert.equal(accepted.ok, true, JSON.stringify(accepted));
    assert.equal(accepted.delivery, "queued");
    const legacyQueued = rawState(h).outbox.jobs[0];
    delete legacyQueued.payloadHash;
    delete legacyQueued.recoveryIntentHash;
    release?.();
    const sent = await waitFor(() => {
      const s = readPersisted(h);
      return s.jobs[0]?.status === "sent" ? s : null;
    }, 2000, "旧 queued 结算 sent");
    const job = sent.jobs[0];
    assert.equal(job.payloadHash, sha256(wireOriginal), "瘦身前必须从旧 queuedPayloadText 回填 payloadHash");
    assert.equal(job.recoveryIntentHash, sha256(recoveryIntentKey(recovery)), "瘦身前必须从旧 recovery 回填 recoveryIntentHash");
    assert.equal("queuedPayloadText" in job, false);
    assert.equal("recovery" in job, false);
    assert.equal(h.paseo.calls.send.length, 1);
    const wireReformatted = "解释风险\n\n<chat-annotations>\nbatch: batch-NEW\n### 批注 1\n问题：旧版批注问题\n</chat-annotations>";
    const replay = await h.callControl({
      agentId: "a1", action: "submit_batch", cards: [], text: wireReformatted, consumeUnreadUpToSeq: 1, recovery,
    });
    assert.equal(replay.ok, true, JSON.stringify(replay));
    assert.equal(replay.delivery, "sent", "2 秒内同原始 recovery 意图必须合并到刚 sent 的旧任务");
    assert.equal(replay.messageId, accepted.messageId, "重放返回原 messageId");
    assert.equal(h.paseo.calls.send.length, 1, "旧 queued 回填哈希后仍只发送一次");
    assert.equal(readPersisted(h).jobs.length, 1, "重放不得追加第二个任务");
  } finally {
    release?.();
    await h.dispose();
  }
});

test("R203-R1-MF-01b 旧胖 sent 缺哈希：canonical 瘦身前回填 payloadHash/recoveryIntentHash/supersededAnnotationKeys，2 秒内批注重放仍合并", async () => {
  let now = NOW0 + 30_000;
  const h = await createQaHarness({ now: () => now, queueRetryDelaysMs: [], queueSendTimeoutMs: 10_000 });
  try {
    seedClean(h, [topic(1, { unreadAssistant: true })]);
    h.paseo.setSendImpl(async () => {});
    now += 5;
    const recovery = { followText: "旧胖发送恢复意图", annotations: [annotation("旧胖 sent 批注问题")] };
    const wireOriginal = "旧胖发送恢复意图\n\n<chat-annotations>\nbatch: batch-FAT-OLD\n### 批注 1\n问题：旧胖 sent 批注问题\n</chat-annotations>";
    const accepted = await h.callControl({
      agentId: "a1", action: "submit_batch", cards: [], text: wireOriginal, consumeUnreadUpToSeq: 1, recovery,
    });
    assert.equal(accepted.ok, true, JSON.stringify(accepted));
    await waitFor(() => readPersisted(h).jobs[0]?.status === "sent" ? true : null, 1500, "初始 sent");
    const legacyFat = rawState(h).outbox.jobs[0];
    legacyFat.queuedPayloadText = wireOriginal;
    legacyFat.recovery = structuredClone(recovery);
    legacyFat.topicEffects = [];
    delete legacyFat.payloadHash;
    delete legacyFat.recoveryIntentHash;
    delete legacyFat.recoveryFollowTextHash;
    delete legacyFat.supersededAnnotationKeys;
    const got = await h.callControl({ agentId: "a1", action: "get_topic", topicId: "qa-1" });
    assert.equal(got.ok, true, JSON.stringify(got));
    const healed = readPersisted(h);
    const job = healed.jobs[0];
    assert.equal(job.status, "sent");
    assert.equal(job.payloadHash, sha256(wireOriginal), "旧胖 sent 压缩前必须从 queuedPayloadText 回填 payloadHash");
    assert.equal(job.recoveryIntentHash, sha256(recoveryIntentKey(recovery)), "旧胖 sent 压缩前必须回填 recoveryIntentHash");
    assert.deepEqual(job.supersededAnnotationKeys, [annotationKey(recovery.annotations[0]!.anchor)], "旧胖 sent 压缩前必须提取极简批注锚点键");
    assert.equal("queuedPayloadText" in job, false);
    assert.equal("recovery" in job, false);
    assert.equal("topicEffects" in job, false);
    assert.equal(JSON.stringify(job).includes("旧胖 sent 批注问题"), false, "slim sent 不得保存 question/quote/长文本");
    const wireReformatted = "旧胖发送恢复意图\n\n<chat-annotations>\nbatch: batch-FAT-NEW\n### 批注 1\n问题：旧胖 sent 批注问题\n</chat-annotations>";
    const replay = await h.callControl({
      agentId: "a1", action: "submit_batch", cards: [], text: wireReformatted, consumeUnreadUpToSeq: 1, recovery,
    });
    assert.equal(replay.ok, true, JSON.stringify(replay));
    assert.equal(replay.delivery, "sent", "旧胖 sent 回填哈希后 2 秒内同 recovery 意图仍合并");
    assert.equal(replay.messageId, accepted.messageId);
    assert.equal(h.paseo.calls.send.length, 1, "旧胖 sent 自愈重放不得二次发送");
    assert.equal(readPersisted(h).jobs.length, 1);
  } finally { await h.dispose(); }
});

test("R203-R1-MF-02a 失败重试成功后旧 failed 已被服务端消解：再发 15 条无关成功消息挤出 12 条 sent 窗口后旧稿绝不复活，独立失败稿完整保留", async () => {
  let now = NOW0 + 40_000;
  const h = await createQaHarness({ now: () => now, queueRetryDelaysMs: [], queueSendTimeoutMs: 10_000 });
  try {
    seedClean(h, [topic(1, { unreadAssistant: true }), topic(2, { unreadAssistant: true })]);
    const ctl = deterministicFailureController();
    h.paseo.setSendImpl(ctl.impl);
    ctl.setRejectNext(true);
    now += 5;
    const oldText = "R203 返工旧失败稿-同载荷重试成功后必须被补偿";
    const oldRecovery = { followText: oldText };
    const first = await h.callControl({ agentId: "a1", action: "submit_batch", cards: [], text: oldText, consumeUnreadUpToSeq: 1, recovery: oldRecovery });
    assert.equal(first.ok, true, JSON.stringify(first));
    const failed = await waitFor(() => {
      const s = readPersisted(h);
      return s.jobs[0]?.status === "failed" ? s : null;
    }, 1500, "旧稿终态失败");
    assert.equal(failed.jobs[0].recovery.followText, oldText);
    now += 10;
    const retry = await h.callControl({ agentId: "a1", action: "submit_batch", cards: [], text: oldText, consumeUnreadUpToSeq: 1, recovery: oldRecovery });
    assert.equal(retry.ok, true, JSON.stringify(retry));
    assert.equal(retry.messageId, first.messageId, "同载荷手动重试仍复用原 messageId");
    await waitFor(() => {
      const s = readPersisted(h);
      return s.jobs.find(job => job.order === 2)?.status === "sent" ? s : null;
    }, 2000, "同载荷重试成功");

    ctl.setRejectNext(true);
    now += 10;
    const independentText = "R203 独立失败稿-无关成功消息绝不能冲掉它";
    const independentRecovery = { followText: independentText, annotations: [annotation("独立失败批注", { messageId: "indep-msg", rowId: "row-1", start: 5, end: 9, quote: "独立", prefix: "p", suffix: "s" })] };
    const independent = await h.callControl({ agentId: "a1", action: "submit_batch", cards: [], text: independentText, consumeUnreadUpToSeq: 2, recovery: independentRecovery });
    assert.equal(independent.ok, true, JSON.stringify(independent));
    const indepFailed = await waitFor(() => {
      const s = readPersisted(h);
      return s.jobs.find(job => job.order === 3)?.status === "failed" ? s : null;
    }, 1500, "独立失败稿终态失败");
    assert.equal(indepFailed.jobs.find(job => job.order === 3)?.followTopicId, "qa-2");
    // Mark qa-2 read so the 15 subsequent unrelated sends land on a different topic (qa-3) rather than superseding qa-2.
    const revIndep = (h.paseo.ensure("a1").metadata as any)[QA_TOPICS_METADATA_KEY].topics["qa-2"].revision;
    const marked = await h.callControl({ agentId: "a1", action: "mark_read", topicId: "qa-2", expectedRevision: revIndep });
    assert.equal(marked.ok, true, JSON.stringify(marked));

    for (let i = 0; i < 15; i += 1) {
      now += 1;
      const text = `R203 无关成功消息 ${String(i).padStart(2, "0")}-` + "不同正文".repeat(8);
      const res = await h.callControl({ agentId: "a1", action: "submit_batch", cards: [], text, recovery: { followText: text } });
      assert.equal(res.ok, true, `unrelated ${i}: ${JSON.stringify(res)}`);
      await waitFor(() => {
        const s = readPersisted(h);
        return s.jobs.find(job => job.order === 4 + i)?.status === "sent" ? s : null;
      }, 1500, `无关成功消息 ${i} sent`);
    }
    const after = readPersisted(h);
    assert.equal(after.jobs.some(job => job.order === 2 && job.status === "sent"), false, "原 sent 见证已被挤出最近 12 条窗口");
    assert.equal(after.jobs.filter(job => job.status === "sent").length, 12, "sent 窗口有界 12 条");
    const resolved = after.jobs.find(job => job.order === 1);
    assert.ok(resolved, "已补偿 failed 仍以轻量已消解记录留痕（不复活、不滞留胖记录）");
    assert.equal(resolved.status, "failed");
    assert.equal(typeof resolved.recoveryResolvedAt, "number", "服务端必须明确标记该 failed 已消解");
    assert.equal("recovery" in resolved, false, "已消解 failed 不再保留 recovery");
    assert.equal("queuedPayloadText" in resolved, false, "已消解 failed 不滞留线缆正文");
    assert.equal("topicEffects" in resolved, false, "已消解 failed 不滞留主题快照");
    const independentJob = after.jobs.find(job => job.order === 3);
    assert.ok(independentJob, "独立失败稿必须保留");
    assert.equal(independentJob.status, "failed");
    assert.equal(independentJob.recovery.followText, independentText, "独立失败 followText 100% 保留");
    assert.deepEqual(independentJob.recovery.annotations, independentRecovery.annotations, "独立失败批注 100% 保留");
    assert.equal(independentJob.queuedPayloadText, independentText, "独立失败原始载荷保留供同键重试");
    assert.ok(Array.isArray(independentJob.topicEffects));
    assert.equal(typeof independentJob.recoveryResolvedAt, "undefined", "独立失败稿绝不被误标已消解");
    const mod: any = await import("../../shared/qa-contract.ts");
    if (typeof mod.resolveQaOutboxRecovery === "function") {
      const resolvedView = mod.resolveQaOutboxRecovery(resolved, after.jobs, { includeUnsent: true });
      assert.equal(resolvedView.recovery, undefined, "已消解 failed 客户端视图零可回灌内容");
      assert.equal(resolvedView.resolved, true);
      const independentView = mod.resolveQaOutboxRecovery(independentJob, after.jobs, { includeUnsent: true });
      assert.equal(independentView.resolved, false, "独立失败稿客户端仍可回灌");
      assert.deepEqual(independentView.recovery, independentRecovery);
    }
  } finally { await h.dispose(); }
});

test("R203-R1-MF-02b 部分覆盖：仅重发批注 A 成功时旧 failed 仅剪除已覆盖 followText/A 并保留未覆盖批注 B，全部覆盖后消解无残留", async () => {
  let now = NOW0 + 60_000;
  const h = await createQaHarness({ now: () => now, queueRetryDelaysMs: [], queueSendTimeoutMs: 10_000 });
  try {
    seedClean(h, [topic(1, { unreadAssistant: true })]);
    const ctl = deterministicFailureController();
    h.paseo.setSendImpl(ctl.impl);
    ctl.setRejectNext(true);
    now += 5;
    const followText = "R203 共同原始正文";
    const annA = annotation("批注 A 旧问题", { messageId: "msg-1", rowId: "row-a", start: 0, end: 2 });
    const annB = annotation("批注 B 必须保留的问题", { messageId: "msg-1", rowId: "row-b", start: 10, end: 14, quote: "批注B引用", prefix: "前", suffix: "后" });
    const fullRecovery = { followText, annotations: [annA, annB] };
    const first = await h.callControl({
      agentId: "a1", action: "submit_batch", cards: [], text: `${followText}\n\nA+B旧线缆`, consumeUnreadUpToSeq: 1, recovery: fullRecovery,
    });
    assert.equal(first.ok, true, JSON.stringify(first));
    await waitFor(() => readPersisted(h).jobs[0]?.status === "failed" ? true : null, 1500, "A+B 失败");
    now += 10;
    const sentA = await h.callControl({
      agentId: "a1", action: "submit_batch", cards: [], text: `${followText}\n\n仅重发批注A`,
      consumeUnreadUpToSeq: 1, recovery: { followText, annotations: [annotation("批注 A 编辑后新问题", { messageId: "msg-1", rowId: "row-a", start: 0, end: 2 })] },
    });
    assert.equal(sentA.ok, true, JSON.stringify(sentA));
    const partialState = await waitFor(() => {
      const s = readPersisted(h);
      return s.jobs.find(job => job.order === 2)?.status === "sent" ? s : null;
    }, 2000, "仅重发 A 成功");
    const sentAJob = partialState.jobs.find(job => job.order === 2)!;
    assert.deepEqual(sentAJob.supersededAnnotationKeys, [annotationKey(annA.anchor)], "slim sent 仅保存批注 A 的极简锚点键");
    assert.equal(JSON.stringify(sentAJob).includes("批注 A 编辑后新问题"), false, "sent 摘要绝不存批注问题原文");
    const partialFailed = partialState.jobs.find(job => job.order === 1)!;
    assert.equal(partialFailed.status, "failed");
    assert.equal(partialFailed.recovery.followText, undefined, "同 followTopicId 同原文 followText 已被成功发送覆盖并剪除");
    assert.deepEqual(partialFailed.recovery.annotations, [annB], "仅剪除已覆盖的批注 A，未覆盖的批注 B 及其原文完整保留");
    assert.equal(typeof partialFailed.recoveryTrimmedAt, "number", "部分补偿标记供后续不误复用旧原始字节");
    assert.equal(partialFailed.queuedPayloadText, `${followText}\n\nA+B旧线缆`, "部分补偿期间仍保留原载荷供失败回翻");
    const mod: any = await import("../../shared/qa-contract.ts");
    if (typeof mod.resolveQaOutboxRecovery === "function") {
      const view = mod.resolveQaOutboxRecovery(partialFailed, partialState.jobs, { includeUnsent: true });
      assert.equal(view.resolved, false);
      assert.deepEqual(view.recovery, { annotations: [annB] }, "重开客户端仅恢复未覆盖的批注 B");
    }

    now += 10;
    const sentB = await h.callControl({
      agentId: "a1", action: "submit_batch", cards: [], text: "仅重发未覆盖批注 B 的新线缆", recovery: { annotations: [annB] },
    });
    assert.equal(sentB.ok, true, JSON.stringify(sentB));
    assert.notEqual(sentB.messageId, first.messageId, "部分补偿后的剩余批注是新意图，不得沿用旧原始字节的失败 messageId");
    const finalState = await waitFor(() => {
      const s = readPersisted(h);
      return s.jobs.some(job => job.order === 3 && job.status === "sent") ? s : null;
    }, 2000, "重发 B 成功");
    const resolvedFailed = finalState.jobs.find(job => job.order === 1)!;
    assert.equal(typeof resolvedFailed.recoveryResolvedAt, "number", "全部覆盖后旧 failed 标记已消解");
    assert.equal("recovery" in resolvedFailed, false, "剪空后不残留 recovery");
    assert.equal("queuedPayloadText" in resolvedFailed, false, "消解后不滞留旧胖载荷");
    assert.equal("topicEffects" in resolvedFailed, false, "消解后不滞留旧主题快照");
  } finally { await h.dispose(); }
});

test("R203-R1-MF-02c 编辑失败正文后同话题重发成功立即消解（与 v0.8.17 同口径，挤出窗口不复活），同话题仅重发批注不误删未发正文", async () => {
  let now = NOW0 + 70_000;
  const h = await createQaHarness({ now: () => now, queueRetryDelaysMs: [], queueSendTimeoutMs: 10_000 });
  try {
    seedClean(h, [topic(1, { unreadAssistant: true })]);
    const ctl = deterministicFailureController();
    h.paseo.setSendImpl(ctl.impl);
    ctl.setRejectNext(true);
    now += 5;
    const ann = annotation("仅重发批注测试", { messageId: "msg-edit-ft", rowId: "", start: 1, end: 4 });
    const first = await h.callControl({
      agentId: "a1", action: "submit_batch", cards: [], text: "编辑前旧正文\n\n批注",
      consumeUnreadUpToSeq: 1, recovery: { followText: "编辑前旧正文", annotations: [ann] },
    });
    assert.equal(first.ok, true, JSON.stringify(first));
    await waitFor(() => readPersisted(h).jobs[0]?.status === "failed" ? true : null, 1500, "初始失败");

    // 1) Sending an annotation-only resend on the same topic (no followText) must prune only the annotation and preserve followText.
    now += 10;
    const annOnly = await h.callControl({
      agentId: "a1", action: "submit_batch", cards: [], text: "<chat-annotations>仅批注重发</chat-annotations>",
      recovery: { annotations: [annotation("仅批注编辑后", { messageId: "msg-edit-ft", rowId: "", start: 1, end: 4 })] },
    });
    assert.equal(annOnly.ok, true, JSON.stringify(annOnly));
    const afterAnnOnly = await waitFor(() => {
      const s = readPersisted(h);
      return s.jobs.find(job => job.order === 2)?.status === "sent" ? s : null;
    }, 2000, "仅批注重发成功");
    const partial = afterAnnOnly.jobs.find(job => job.order === 1)!;
    assert.equal(partial.recovery?.annotations, undefined, "已重发的批注被剪除");
    assert.equal(partial.recovery?.followText, "编辑前旧正文", "仅批注重发绝不误删未发的 followText");

    // 2) Editing followText and resending on the same topic supersedes the old followText and resolves the failed job permanently.
    now += 10;
    const editedResend = await h.callControl({
      agentId: "a1", action: "submit_batch", cards: [], text: "编辑后全新正文",
      consumeUnreadUpToSeq: 1, recovery: { followText: "编辑后全新正文" },
    });
    assert.equal(editedResend.ok, true, JSON.stringify(editedResend));
    const afterEdit = await waitFor(() => {
      const s = readPersisted(h);
      return s.jobs.find(job => job.order === 3)?.status === "sent" ? s : null;
    }, 2000, "编辑正文后同话题重发成功");
    const resolved = afterEdit.jobs.find(job => job.order === 1)!;
    assert.equal(typeof resolved.recoveryResolvedAt, "number", "同话题编辑后重发成功必须消解旧 failed 正文");
    assert.equal("recovery" in resolved, false, "消解后不残留旧正文");

    // Push 15 unrelated sent messages on qa-2 to evict order 2/3 from the 12-sent window: order 1 must stay resolved.
    for (let i = 0; i < 15; i += 1) {
      now += 1;
      const text = `无关成功-${i}`;
      const res = await h.callControl({ agentId: "a1", action: "submit_batch", cards: [], text, recovery: { followText: text } });
      assert.equal(res.ok, true, JSON.stringify(res));
      await waitFor(() => readPersisted(h).jobs.some(job => job.order === 4 + i && job.status === "sent") ? true : null, 1500, `unrelated ${i}`);
    }
    const finalState = readPersisted(h);
    const tombstone = finalState.jobs.find(job => job.order === 1)!;
    assert.equal(typeof tombstone.recoveryResolvedAt, "number");
    assert.equal("recovery" in tombstone, false, "挤出 12 条 sent 窗口后编辑前旧正文永不复活");
  } finally { await h.dispose(); }
});

test("R203-R1-MF-02d 已消解 failed 墓碑同样有界（≤12）避免长会话触发 CAPACITY 死锁，未补偿真实失败稿仍 100% 保留", async () => {
  let now = NOW0 + 75_000;
  const h = await createQaHarness({ now: () => now, queueRetryDelaysMs: [], queueSendTimeoutMs: 10_000 });
  try {
    seedClean(h, [topic(1, { unreadAssistant: true })]);
    const ctl = deterministicFailureController();
    h.paseo.setSendImpl(ctl.impl);
    ctl.setRejectNext(true);
    now += 5;
    const indep = await h.callControl({
      agentId: "a1", action: "submit_batch", cards: [], text: "始终未补偿的真实失败稿",
      consumeUnreadUpToSeq: 1, recovery: { followText: "始终未补偿的真实失败稿" },
    });
    assert.equal(indep.ok, true, JSON.stringify(indep));
    await waitFor(() => readPersisted(h).jobs[0]?.status === "failed" ? true : null, 1500, "未补偿失败稿落盘");
    const rev = (h.paseo.ensure("a1").metadata as any)[QA_TOPICS_METADATA_KEY].topics["qa-1"].revision;
    assert.equal((await h.callControl({ agentId: "a1", action: "mark_read", topicId: "qa-1", expectedRevision: rev })).ok, true);

    // 16 cycles of fail + retry succeed on qa-2: resolved tombstones must stay bounded to 12.
    let expectedOrder = 1;
    for (let i = 0; i < 16; i += 1) {
      const body = `循环失败后重试成功-${i}`;
      ctl.setRejectNext(true);
      now += 2;
      const f = await h.callControl({ agentId: "a1", action: "submit_batch", cards: [], text: body, recovery: { followText: body } });
      assert.equal(f.ok, true, JSON.stringify(f));
      expectedOrder += 1;
      const failOrder = expectedOrder;
      await waitFor(() => readPersisted(h).jobs.some(j => j.order === failOrder && j.status === "failed") ? true : null, 1500, `cycle fail ${i}`);
      now += 2;
      const s = await h.callControl({ agentId: "a1", action: "submit_batch", cards: [], text: body, recovery: { followText: body } });
      assert.equal(s.ok, true, JSON.stringify(s));
      expectedOrder += 1;
      const sentOrder = expectedOrder;
      await waitFor(() => readPersisted(h).jobs.some(j => j.order === sentOrder && j.status === "sent") ? true : null, 1500, `cycle sent ${i}`);
    }
    const after = readPersisted(h);
    const resolvedTombstones = after.jobs.filter(job => job.status === "failed" && typeof job.recoveryResolvedAt === "number");
    const unresolvedFailed = after.jobs.filter(job => job.status === "failed" && typeof job.recoveryResolvedAt !== "number");
    assert.equal(resolvedTombstones.length, 12, "已消解 failed 墓碑有界为最近 12 条，永不撑爆容量上限");
    assert.equal(unresolvedFailed.length, 1, "未补偿真实失败稿绝不被淘汰");
    assert.equal(unresolvedFailed[0].order, 1);
    assert.equal(unresolvedFailed[0].recovery.followText, "始终未补偿的真实失败稿");
  } finally { await h.dispose(); }
});

test("R203-R1-MF-03a 编辑批注后跨话题纯文本重发成功：slim sent 极简锚点键使旧 failed 批注被消解，sent 不存 question/quote，重开零旧批注回灌", async () => {
  let now = NOW0 + 80_000;
  const h = await createQaHarness({ now: () => now, queueRetryDelaysMs: [], queueSendTimeoutMs: 10_000 });
  try {
    seedClean(h, [topic(1, { unreadAssistant: true })]);
    const ctl = deterministicFailureController();
    h.paseo.setSendImpl(ctl.impl);
    ctl.setRejectNext(true);
    now += 5;
    const oldAnn = annotation("编辑前的旧批注问题", { messageId: "msg-cross", rowId: "", start: 3, end: 7, quote: "旧引用文本", prefix: "旧前缀", suffix: "旧后缀" });
    const failedRes = await h.callControl({
      agentId: "a1", action: "submit_batch", cards: [], text: "跨话题旧线缆正文\n\n<chat-annotations>旧批注</chat-annotations>",
      consumeUnreadUpToSeq: 1, recovery: { followText: "原始正文", annotations: [oldAnn] },
    });
    assert.equal(failedRes.ok, true, JSON.stringify(failedRes));
    const failedState = await waitFor(() => {
      const s = readPersisted(h);
      return s.jobs[0]?.status === "failed" ? s : null;
    }, 1500, "原始批注任务失败");
    assert.equal(failedState.jobs[0].followTopicId, "qa-1");
    // Mark qa-1 read so the edited resend targets a different topic (cross-topic).
    const rev = (h.paseo.ensure("a1").metadata as any)[QA_TOPICS_METADATA_KEY].topics["qa-1"].revision;
    const marked = await h.callControl({ agentId: "a1", action: "mark_read", topicId: "qa-1", expectedRevision: rev });
    assert.equal(marked.ok, true, JSON.stringify(marked));
    now += 10;
    const newAnn = annotation("编辑后的新批注问题-不得留在 sent", { messageId: "msg-cross", rowId: "", start: 3, end: 7, quote: "新引用文本", prefix: "新前缀", suffix: "新后缀" });
    const sentRes = await h.callControl({
      agentId: "a1", action: "submit_batch", cards: [], text: "跨话题新线缆正文\n\n<chat-annotations>编辑后的新批注问题-不得留在 sent</chat-annotations>",
      recovery: { followText: "跨话题新正文", annotations: [newAnn] },
    });
    assert.equal(sentRes.ok, true, JSON.stringify(sentRes));
    const state = await waitFor(() => {
      const s = readPersisted(h);
      return s.jobs.find(job => job.order === 2)?.status === "sent" ? s : null;
    }, 2000, "编辑批注后跨话题发送成功");
    const sentJob = state.jobs.find(job => job.order === 2)!;
    assert.notEqual(sentJob.followTopicId, failedState.jobs[0].followTopicId, "预置：重发走不同话题");
    assert.deepEqual(sentJob.supersededAnnotationKeys, [annotationKey(oldAnn.anchor)], "slim sent 必须携带与旧批注相同的极简定位键");
    const serializedSent = JSON.stringify(sentJob);
    assert.equal(serializedSent.includes("编辑后的新批注问题"), false, "sent 摘要绝不保存 question 原文");
    assert.equal(serializedSent.includes("新引用文本"), false, "sent 摘要绝不保存 quote 原文");
    assert.equal(serializedSent.includes("新前缀"), false, "sent 摘要绝不保存 prefix 原文");
    const failedAfter = state.jobs.find(job => job.order === 1)!;
    assert.equal(failedAfter.status, "failed");
    assert.equal(failedAfter.recovery.annotations, undefined, "已成功的同锚点批注必须从旧 failed.recovery 原子剪除");
    assert.equal(failedAfter.recovery.followText, "原始正文", "跨话题且正文不同的旧 followText 仍是未补偿失败稿（保留）");
    const mod: any = await import("../../shared/qa-contract.ts");
    if (typeof mod.resolveQaOutboxRecovery === "function") {
      const view = mod.resolveQaOutboxRecovery(failedAfter, state.jobs, { includeUnsent: true });
      assert.equal(view.resolved, false);
      assert.equal(view.recovery.annotations, undefined, "重开客户端零旧批注回灌");
      assert.equal(view.recovery.followText, "原始正文", "未覆盖的旧正文仍按失败稿规则保留");
    }
  } finally { await h.dispose(); }
});

test("R203-R1-MF-03b 编辑批注后同话题卡片+批注重发成功：旧 failed 批注与 followText 被完整消解，重开零旧批注回灌", async () => {
  let now = NOW0 + 90_000;
  const h = await createQaHarness({ now: () => now, queueRetryDelaysMs: [], queueSendTimeoutMs: 10_000 });
  try {
    seedClean(h, [topic(1, {
      unreadAssistant: true, awaiting: { cardIds: ["c-1"], expiresAt: NOW0 + TTL },
      cardBindings: [{ cardId: "c-1", callId: "call-r203-r1-c1", turnId: "t-1", attachedAt: NOW0, roundSeq: 1 } as any],
    })], [card("c-1")]);
    const ctl = deterministicFailureController();
    h.paseo.setSendImpl(ctl.impl);
    ctl.setRejectNext(true);
    now += 5;
    const oldAnn = annotation("同话题卡片旧批注问题", { messageId: "msg-card", rowId: "", start: 8, end: 12, quote: "旧卡片引用", prefix: "卡前", suffix: "卡后" });
    const failedRes = await h.callControl({
      agentId: "a1", action: "submit_batch", cards: [{ cardId: "c-1", actionId: "confirm", selectedIds: ["a"], note: "旧备注" }],
      text: "同话题卡片旧追问\n\n<chat-annotations>旧</chat-annotations>",
      recovery: { followText: "同话题卡片正文", annotations: [oldAnn] },
    });
    assert.equal(failedRes.ok, true, JSON.stringify(failedRes));
    const failedState = await waitFor(() => {
      const s = readPersisted(h);
      return s.jobs[0]?.status === "failed" ? s : null;
    }, 1500, "卡片+批注任务失败");
    assert.equal(failedState.jobs[0].kind, "cards");
    assert.equal(failedState.jobs[0].followTopicId, "qa-1");
    now += 10;
    const newAnn = annotation("同话题卡片编辑后新批注问题", { messageId: "msg-card", rowId: "", start: 8, end: 12, quote: "新卡片引用", prefix: "新卡前", suffix: "新卡后" });
    const sentRes = await h.callControl({
      agentId: "a1", action: "submit_batch", cards: [{ cardId: "c-1", actionId: "confirm", selectedIds: ["a"], note: "重发新备注" }],
      text: "同话题卡片新追问\n\n<chat-annotations>编辑后新批注问题</chat-annotations>",
      recovery: { followText: "同话题卡片正文", annotations: [newAnn] },
    });
    assert.equal(sentRes.ok, true, JSON.stringify(sentRes));
    const state = await waitFor(() => {
      const s = readPersisted(h);
      return s.jobs.find(job => job.order === 2)?.status === "sent" && (s.meta[CHOICES_METADATA_KEY] as any)?.cards?.["c-1"]?.submission?.delivery === "sent" ? s : null;
    }, 2000, "同话题卡片+批注重发成功");
    const sentJob = state.jobs.find(job => job.order === 2)!;
    assert.equal(sentJob.kind, "cards");
    assert.equal(sentJob.followTopicId, "qa-1");
    assert.deepEqual(sentJob.supersededAnnotationKeys, [annotationKey(oldAnn.anchor)]);
    const serializedSent = JSON.stringify(sentJob);
    assert.equal(serializedSent.includes("同话题卡片编辑后新批注问题"), false, "sent 摘要绝不保存编辑后 question");
    assert.equal(serializedSent.includes("新卡片引用"), false, "sent 摘要绝不保存 quote 长文本");
    const failedAfter = state.jobs.find(job => job.order === 1)!;
    assert.equal(failedAfter.status, "failed");
    assert.equal(typeof failedAfter.recoveryResolvedAt, "number", "旧 failed 的批注与 followText 均被覆盖后应完全消解");
    assert.equal("recovery" in failedAfter, false, "已消解旧 failed 不再保留旧批注 recovery");
    const mod: any = await import("../../shared/qa-contract.ts");
    if (typeof mod.resolveQaOutboxRecovery === "function") {
      const view = mod.resolveQaOutboxRecovery(failedAfter, state.jobs, { includeUnsent: true });
      assert.equal(view.resolved, true);
      assert.equal(view.recovery, undefined, "重开客户端零旧批注/旧稿回灌");
    }
  } finally { await h.dispose(); }
});

test("R203-R1-MF-04 旧胖 sent 缺 payloadHash 瘦身后回填：仍按同键同载荷抑制更晚 failed 稿回灌（客户端补偿依据）", async () => {
  const h = await createQaHarness({ now: () => NOW0 + 100_000, queueRetryDelaysMs: [], queueSendTimeoutMs: 10_000 });
  try {
    seedClean(h, [topic(1, { unreadAssistant: true })]);
    const T = NOW0 + 100_000;
    const text = "旧胖 sent 缺哈希也要抑制更晚失败稿";
    const messageId = "session-workbench:qa:follow:qa-1:legacy-sent-missing-hash";
    const legacySent = {
      jobId: "qj-1", order: 1, kind: "text", messageId,
      queuedPayloadText: text, createdAt: T - 1000, submittedAt: T - 1000, status: "sent", attempts: 0, cardIds: [],
      recovery: { followText: text }, topicEffects: [], sentAt: T - 900,
    };
    const laterFailed = {
      jobId: "qj-2", order: 2, kind: "text", messageId,
      queuedPayloadText: text, createdAt: T - 500, submittedAt: T - 500, status: "failed", attempts: 1, cardIds: [],
      recovery: { followText: text }, topicEffects: [], failedAt: T - 100, failureReason: "宿主确定性拒绝，已回翻待重试",
    };
    const meta = h.paseo.ensure("a1").metadata as any;
    meta[STATE_KEY] = {
      version: 1, agentId: "a1", updatedAt: T, readUpToSeq: 0,
      topics: { "qa-1": { entrySeq: 1 } },
      outbox: { version: 1, agentId: "a1", nextSeq: 2, updatedAt: T - 100, jobs: [legacySent, laterFailed] },
    };
    const got = await h.callControl({ agentId: "a1", action: "get_topic", topicId: "qa-1" });
    assert.equal(got.ok, true, JSON.stringify(got));
    const healed = readPersisted(h);
    const sentJob = healed.jobs.find(job => job.order === 1)!;
    const failedJob = healed.jobs.find(job => job.order === 2)!;
    assert.equal(sentJob.status, "sent");
    assert.equal(sentJob.payloadHash, sha256(text), "旧胖 sent 瘦身前必须从 queuedPayloadText 回填 payloadHash 供客户端补偿");
    assert.equal("queuedPayloadText" in sentJob, false);
    assert.equal(failedJob.status, "failed");
    assert.equal(failedJob.payloadHash, sha256(text), "旧 failed 也应回填 payloadHash 保持同键同字节可比较");
    // R203 rework #2 (R2-MF-01): backfill-first + shared findOlderSentCompensatingJob now atomically tombstones the
    // newer failed record during the same canonical heal instead of leaving the fat recovery for the client to hide.
    assert.equal(typeof failedJob.recoveryResolvedAt, "number", "旧胖 sent 回填 payloadHash 后服务端 canonical 反向补偿较新 failed 为墓碑");
    assert.equal(failedJob.recoveryResolvedAt, sentJob.sentAt, "墓碑消解时刻取更早 sent.sentAt");
    assert.equal("recovery" in failedJob, false, "已消解 failed 不保留恢复稿");
    assert.equal("queuedPayloadText" in failedJob, false, "已消解 failed 不保留线缆载荷");
    assert.equal("topicEffects" in failedJob, false, "已消解 failed 不保留主题快照");
    const mod: any = await import("../../shared/qa-contract.ts");
    assert.equal(typeof mod.isQaOutboxFailedCompensatedByOlderSent, "function", "客户端共享补偿判定必须存在");
    assert.equal(mod.isQaOutboxFailedCompensatedByOlderSent(failedJob, healed.jobs), true, "旧胖 sent 回填 payloadHash 后仍正确抑制更晚 failed 稿回灌");
    const tombstoneView = mod.resolveQaOutboxRecovery(failedJob, healed.jobs, { includeUnsent: true });
    assert.equal(tombstoneView.resolved, true);
    assert.equal(tombstoneView.recovery, undefined, "服务端墓碑使客户端零可回灌内容");
    const olderSentNoHash = { ...sentJob, payloadHash: undefined, queuedPayloadText: undefined };
    assert.equal(mod.isQaOutboxFailedCompensatedByOlderSent(failedJob, [olderSentNoHash, failedJob]), false, "无任何字节见证时绝不误抑制真实失败稿");
  } finally { await h.dispose(); }
});

test("R203-R1-S01 ChoiceStore.readSnapshotLocked 返回隔离快照视图，调用方无法误改活引用", async () => {
  const T = NOW0 + 110_000;
  const choices: ChoicesDoc = {
    version: 1, agentId: "a1", nextSeq: 2, archivedAt: null, updatedAt: T,
    cards: { "c-1": card("c-1") },
  };
  const liveMetadata: any = { [CHOICES_METADATA_KEY]: choices, nested: { flag: "live" }, nonCloneable: () => "ok" };
  const liveAgent: any = { id: "a1", metadata: liveMetadata, labels: { role: "root" }, archivedAt: null, background: false };
  const store = new ChoiceStore({
    ref: () => ({
      refresh: async () => ({ agent: liveAgent }),
      setMetadata: async () => {},
    }),
  });
  const snapshot = await store.readSnapshotLocked("a1");
  assert.ok(snapshot.doc, "合法快照应解析出 ChoicesDoc");
  (snapshot.metadata as any).nested.flag = "mutated";
  (snapshot.metadata as any)[CHOICES_METADATA_KEY].cards["c-1"].title = "被调用方误改";
  (snapshot.agent as any).labels.role = "mutated";
  (snapshot.agent as any).metadata.nested.flag = "mutated-again";
  assert.equal(liveMetadata.nested.flag, "live", "metadata 嵌套对象不得共享活引用（即使存在不可 clone 的无关插件字段）");
  assert.equal(liveMetadata[CHOICES_METADATA_KEY].cards["c-1"].title, "R203 返工卡片 c-1", "choices 文档不得共享活引用");
  assert.equal(liveAgent.labels.role, "root", "agent 快照字段不得共享活引用");
  assert.equal(snapshot.doc!.cards["c-1"]!.title, "R203 返工卡片 c-1", "解析返回的 doc 不受 metadata 视图改动影响");
});

test("R203-R1-S02 纯文字路径缺失目标会话恢复原始错误文案（NOT_FOUND 且零写盘零发送）", async () => {
  const h = await createQaHarness({ now: () => NOW0 + 120_000, queueRetryDelaysMs: [], queueSendTimeoutMs: 10_000 });
  try {
    h.paseo.ensure("a1").deleted = true;
    const res = await h.callControl({ agentId: "a1", action: "submit_batch", cards: [], text: "目标会话缺失时的纯文字提交" });
    assert.equal(res.ok, false, JSON.stringify(res));
    assert.equal(res.code, "NOT_FOUND", `必须保持 NOT_FOUND：${JSON.stringify(res)}`);
    assert.equal(res.error, "会话 a1 不存在或无法核验，已拒绝问答控制操作", "必须恢复 M-01 守卫原始缺失目标错误文案");
    assert.equal(h.paseo.calls.setMetadata.length, 0, "缺失目标零写盘");
    assert.equal(h.paseo.calls.send.length, 0, "缺失目标零宿主发送");
  } finally { await h.dispose(); }
});
