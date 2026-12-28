import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createQaHarness, sleep } from "./helpers.ts";
import { CHOICES_METADATA_KEY, type ChoicesDoc, type StoredChoiceCard } from "../../shared/choices.ts";
import {
  QA_TOPICS_METADATA_KEY, QA_STATE_METADATA_KEY, deriveReview, parseQaStoredProjection,
  type QaDoc, type QaTopic,
} from "../../shared/qa-contract.ts";

/**
 * R203 red→green suite (real MetadataTransactionManager + ChoiceService + QA v3 handlers; only host API faked).
 * A: terminal sent outbox slimming, bounded history, queued/failed retention, legacy fat document self-heal.
 * B: submit_batch synchronous IPC round-trip counts (pure text / cards / cards+text).
 * C: slim sent summaries still preserve R184 replay idempotency (including annotation recovery intent).
 */

const STATE_KEY = "session-workbench-qa-state";
const OUTBOX_KEY = "session-workbench-qa-outbox";
const NOW0 = 2_600_000_000_000;
const TTL = 600_000;
const SENT_HISTORY_LIMIT = 12;

const sha256 = (value: string): string => createHash("sha256").update(value, "utf8").digest("hex");

function card(id: string, over: Partial<StoredChoiceCard> = {}): StoredChoiceCard {
  return {
    cardId: id, inputKey: `r203-${id}`, title: `R203 卡片 ${id}`, hint: "请确认", mode: "single", allowNote: true,
    groups: [], items: [{ id: "a", label: "确认", defaultChecked: true }, { id: "b", label: "备选" }],
    actions: [{ id: "confirm", label: "确认", kind: "primary", submitsSelections: true }],
    createdAt: NOW0, expiresAt: NOW0 + TTL, submission: null, resolved: null, ...over,
  } as StoredChoiceCard;
}

function topic(seq: number, over: Partial<QaTopic> = {}): QaTopic {
  return {
    topicId: `qa-${seq}`, seq, entrySeq: seq, title: `R203 事项 ${seq}`, createdAt: NOW0 + seq, updatedAt: NOW0 + seq * 10,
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
  const meta = h.paseo.ensure("a1").metadata;
  const projection = parseQaStoredProjection(meta[QA_TOPICS_METADATA_KEY], meta[STATE_KEY], "a1", meta[OUTBOX_KEY]);
  const outbox = projection?.state.outbox ? structuredClone(projection.state.outbox) : null;
  return { meta, projection, state: projection?.state ?? null, outbox, jobs: (outbox?.jobs ?? []) as any[] };
}

async function waitFor<T>(predicate: () => T | null | undefined | false, timeoutMs: number, label: string): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: T | null | undefined | false;
  while (Date.now() < deadline) {
    last = predicate();
    if (last) return last;
    await sleep(8);
  }
  throw new Error(`waitFor timeout (${timeoutMs}ms): ${label}; last=${last === undefined ? "undefined" : "falsy"}`);
}

function instrumentMetadataCalls(h: Awaited<ReturnType<typeof createQaHarness>>): string[] {
  const events: string[] = [];
  const agents = h.paseo.api.agents as any;
  const originalRef = agents.ref.bind(agents);
  agents.ref = (agentId: string) => {
    const handle = originalRef(agentId);
    const originalRefresh = handle.refresh.bind(handle);
    const originalSetMetadata = handle.setMetadata.bind(handle);
    return {
      ...handle,
      async refresh() {
        events.push(`refresh:${agentId}`);
        return await originalRefresh();
      },
      async setMetadata(patch: Record<string, unknown>) {
        events.push(`setMetadata:${agentId}`);
        return await originalSetMetadata(patch);
      },
    };
  };
  return events;
}

function legacyFatSentJob(i: number, T: number) {
  const payload = `旧版胖 sent 载荷-${i}-` + "历史正文".repeat(120);
  const recoveryText = `旧版恢复快照-${i}-` + "恢复文本".repeat(40);
  return {
    jobId: `qj-${i}`, order: i, kind: "text", messageId: `session-workbench:qa:follow:qa-1:legacy-fat-${i}`,
    queuedPayloadText: payload, createdAt: T + i, submittedAt: T + i, status: "sent", attempts: 0, cardIds: [],
    consumeUnreadUpToSeq: 1, previousReadUpToSeq: 0, appliedReadUpToSeq: 1, followTopicId: "qa-1",
    payloadHash: sha256(payload), replayProgressFingerprint: sha256(`legacy-fat-fingerprint-${i}`),
    topicEffects: [{
      topicId: "qa-1", previousWatermark: 0, appliedWatermark: 1, previousUnreadAssistant: true,
      previousSettledAt: null, previousAwaitingCardIds: [], submittedCardIds: [], turnCountAfter: 1,
    }],
    recovery: { followText: recoveryText },
    sentAt: T + i + 1,
  };
}

test("R203-A1 已发送历史有界：64 条 sent 后 outbox 仅保留最近 12 条轻量摘要且体积坍缩", async () => {
  let now = NOW0 + 10_000;
  const h = await createQaHarness({ now: () => now, queueRetryDelaysMs: [], queueSendTimeoutMs: 10_000 });
  try {
    seedClean(h, [topic(1, { unreadAssistant: true })]);
    h.paseo.setSendImpl(async () => {});
    const sentIds: string[] = [];
    const TOTAL = 64;
    for (let i = 0; i < TOTAL; i += 1) {
      now += 1;
      const text = `R203 长会话历史任务 ${String(i).padStart(2, "0")}-` + "长内容".repeat(150);
      const res = await h.callControl({ agentId: "a1", action: "submit_batch", cards: [], text, recovery: { followText: text } });
      assert.equal(res.ok, true, `submit ${i}: ${JSON.stringify(res)}`);
      assert.equal(res.delivery, "queued");
      sentIds.push(res.messageId);
      // Simulate real completed turns: wait for this job to settle before the next one, staying far below the 32 queued cap.
      await waitFor(() => {
        const s = readPersisted(h);
        return s.jobs.find(job => job.order === i + 1)?.status === "sent" ? s : null;
      }, 1500, `job ${i + 1} sent`);
    }
    const drained = await waitFor(() => {
      const s = readPersisted(h);
      if (h.paseo.calls.send.length !== TOTAL) return null;
      const last = s.jobs.find(job => job.messageId === sentIds[TOTAL - 1]);
      return last?.status === "sent" ? s : null;
    }, 15_000, "64 个纯文字任务全部送达");
    const outboxBytes = Buffer.byteLength(JSON.stringify(drained.outbox), "utf8");
    const sentJobs = drained.jobs.filter(job => job.status === "sent");
    assert.equal(sentJobs.length, SENT_HISTORY_LIMIT,
      `R203 sent 历史必须立即有界裁剪${SENT_HISTORY_LIMIT}条；实际 ${sentJobs.length} 条，outbox=${outboxBytes} 字节，`
      + `仍保留大字段=${sentJobs.filter(job => "queuedPayloadText" in job || "recovery" in job || "topicEffects" in job).length}条`);
    assert.deepEqual(sentJobs.map(job => job.messageId), sentIds.slice(-SENT_HISTORY_LIMIT), "保留最近按顺序发送的 12 条摘要");
    assert.ok(sentJobs.every(job => !("queuedPayloadText" in job) && !("recovery" in job) && !("topicEffects" in job)),
      "每条 sent 摘要都不得保留 queuedPayloadText/recovery/topicEffects");
    assert.ok(sentJobs.every(job => typeof job.sentAt === "number" && typeof job.payloadHash === "string"
      && typeof job.replayProgressFingerprint === "string"), "sent 摘要仍保留 sentAt/payloadHash/replayProgressFingerprint");
    assert.ok(outboxBytes < 16 * 1024, `64 条 sent 后 outbox 应坍缩到 16KiB 以内，实际 ${outboxBytes} 字节`);
    assert.equal(JSON.stringify(drained.outbox).includes("长内容长内容长内容长内容"), false, "已送达历史正文不再留在 metadata");
  } finally { await h.dispose(); }
});

test("R203-A2 结算为 sent 立即剥离 queuedPayloadText/recovery/topicEffects 并保留幂等摘要与重放指纹", async () => {
  let now = NOW0 + 30_000;
  const h = await createQaHarness({ now: () => now, queueRetryDelaysMs: [], queueSendTimeoutMs: 10_000 });
  try {
    seedClean(h, [topic(1, { unreadAssistant: true })]);
    h.paseo.setSendImpl(async () => {});
    now += 5;
    const text = "R203 发送成功后立即瘦身-" + "可剥离长正文".repeat(120);
    const recovery = {
      followText: text,
      annotations: [{
        question: "R203 待剥离批注问题-".repeat(20),
        anchor: { messageId: "qa-round-message-1", rowId: "", start: 0, end: 4, quote: "引用", prefix: "", suffix: "" },
      }],
    };
    const res = await h.callControl({ agentId: "a1", action: "submit_batch", cards: [], text, consumeUnreadUpToSeq: 1, recovery });
    assert.equal(res.ok, true, JSON.stringify(res));
    const sent = await waitFor(() => {
      const s = readPersisted(h);
      return s.jobs[0]?.status === "sent" ? s : null;
    }, 1500, "单条纯文字任务 sent");
    const job = sent.jobs[0];
    const heavy = ["queuedPayloadText", "recovery", "topicEffects"].filter(key => key in job);
    assert.deepEqual(heavy, [], `sent 必须立即剥离大体积字段，仍滞留=[${heavy.join(",")}]；实际 keys=[${Object.keys(job).join(",")}]`);
    assert.equal(job.jobId, "qj-1");
    assert.equal(job.order, 1);
    assert.equal(job.kind, "text");
    assert.equal(job.messageId, res.messageId);
    assert.equal(job.status, "sent");
    assert.equal(job.attempts, 0);
    assert.equal(job.payloadHash, sha256(text), "保留线缆载荷哈希供重放去重");
    assert.match(String(job.replayProgressFingerprint), /^[a-f0-9]{64}$/, "保留轻量进度指纹供 2 秒重放守卫");
    assert.match(String(job.recoveryIntentHash), /^[a-f0-9]{64}$/, "recovery 仅压缩为意图哈希");
    assert.equal(typeof job.sentAt, "number");
    assert.deepEqual(job.cardIds, []);
    const serialized = JSON.stringify(sent.outbox);
    assert.equal(serialized.includes("可剥离长正文可剥离长正文"), false, "线缆正文不随 sent 持久化");
    assert.equal(serialized.includes("R203 待剥离批注问题"), false, "恢复快照不随 sent 持久化");
  } finally { await h.dispose(); }
});

test("R203-A2b 带卡片已送达任务同样立即剥离大字段并保留 cardIds/payloadHash/sentAt", async () => {
  let now = NOW0 + 40_000;
  const h = await createQaHarness({ now: () => now, queueRetryDelaysMs: [], queueSendTimeoutMs: 10_000 });
  try {
    seedClean(h, [topic(1, {
      unreadAssistant: true, awaiting: { cardIds: ["c-1"], expiresAt: NOW0 + TTL },
      cardBindings: [{ cardId: "c-1", callId: "call-r203-c1", turnId: "t-1", attachedAt: NOW0, roundSeq: 1 } as any],
    })], [card("c-1")]);
    h.paseo.setSendImpl(async () => {});
    now += 5;
    const res = await h.callControl({
      agentId: "a1", action: "submit_batch", cards: [{ cardId: "c-1", actionId: "confirm", selectedIds: ["a"], note: "带卡片已送达" }],
      recovery: { followText: "带卡片原始恢复快照-" + "恢复长文本".repeat(40) },
    });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.delivery, "queued");
    const sent = await waitFor(() => {
      const s = readPersisted(h);
      return s.jobs[0]?.status === "sent" && (s.meta[CHOICES_METADATA_KEY] as any)?.cards?.["c-1"]?.submission?.delivery === "sent" ? s : null;
    }, 1500, "卡片任务 sent");
    const job = sent.jobs[0];
    const heavy = ["queuedPayloadText", "recovery", "topicEffects"].filter(key => key in job);
    assert.deepEqual(heavy, [], `带卡片 sent 同样必须剥离大字段，仍滞留=[${heavy.join(",")}]；实际 keys=[${Object.keys(job).join(",")}]`);
    assert.equal(job.kind, "cards");
    assert.deepEqual(job.cardIds, ["c-1"]);
    assert.equal(job.payloadHash, sha256(h.paseo.calls.send[0]!.text), "payloadHash 对应真实送达线缆字节");
    assert.equal(typeof job.sentAt, "number");
    assert.equal(typeof job.attempts, "number");
  } finally { await h.dispose(); }
});

test("R203-A3 failed/queued 永不提前裁剪：长 sent 历史后仍保留失败任务完整恢复快照与排队任务", async () => {
  let now = NOW0 + 50_000;
  const h = await createQaHarness({ now: () => now, queueRetryDelaysMs: [], queueSendTimeoutMs: 10_000 });
  try {
    seedClean(h, [topic(1, { unreadAssistant: true })]);
    let calls = 0;
    h.paseo.setSendImpl(async () => {
      calls += 1;
      if (calls === 1) throw new Error("host_rejected deterministic 模拟确定性拒绝");
    });
    now += 5;
    const failText = "R203 必须完整保留的失败任务-" + "失败正文".repeat(80);
    const recovery = { followText: "R203 失败恢复原文-" + "恢复正文".repeat(40) };
    const first = await h.callControl({ agentId: "a1", action: "submit_batch", cards: [], text: failText, consumeUnreadUpToSeq: 1, recovery });
    assert.equal(first.ok, true, JSON.stringify(first));
    const failedState = await waitFor(() => {
      const s = readPersisted(h);
      return s.jobs[0]?.status === "failed" ? s : null;
    }, 1500, "首条确定性失败落盘");
    assert.equal(failedState.jobs[0].queuedPayloadText, failText);
    assert.equal(failedState.jobs[0].recovery.followText, recovery.followText);
    assert.ok(Array.isArray(failedState.jobs[0].topicEffects) && failedState.jobs[0].topicEffects.length > 0);
    // Mark qa-1 read so the 70 subsequent sends target an unrelated followTopicId (qa-2) instead of superseding qa-1.
    const revAfterFail = (h.paseo.ensure("a1").metadata as any)[QA_TOPICS_METADATA_KEY].topics["qa-1"].revision;
    const marked = await h.callControl({ agentId: "a1", action: "mark_read", topicId: "qa-1", expectedRevision: revAfterFail });
    assert.equal(marked.ok, true, JSON.stringify(marked));

    for (let i = 0; i < 70; i += 1) {
      now += 1;
      const text = `R203 失败后成功任务 ${String(i).padStart(2, "0")}-` + "后续正文".repeat(60);
      const res = await h.callControl({ agentId: "a1", action: "submit_batch", cards: [], text, recovery: { followText: text } });
      assert.equal(res.ok, true, `submit ${i}: ${JSON.stringify(res)}`);
      await waitFor(() => {
        const s = readPersisted(h);
        return s.jobs.find(job => job.order === i + 2)?.status === "sent" ? s : null;
      }, 1500, `success job ${i + 2} sent`);
    }
    const drained = await waitFor(() => {
      const s = readPersisted(h);
      return h.paseo.calls.send.length === 71 && s.jobs.some(job => job.status === "sent" && job.order === 71) ? s : null;
    }, 15_000, "失败任务后 70 条成功任务全部送达");
    const failed = drained.jobs.find(job => job.status === "failed");
    assert.ok(failed, `failed 任务绝不因 sent 历史上限被淘汰；现有=${drained.jobs.map(j => `${j.order}:${j.status}`).join(",")}`);
    assert.equal(failed.queuedPayloadText, failText, "failed 保留原始线缆正文供同键同字节重试");
    assert.equal(failed.recovery.followText, recovery.followText, "failed 保留恢复快照");
    assert.deepEqual(failed.topicEffects, failedState.jobs[0].topicEffects, "failed 保留完整主题回翻快照");
    const sentJobs = drained.jobs.filter(job => job.status === "sent");
    assert.equal(sentJobs.length, SENT_HISTORY_LIMIT, "同时 sent 历史仍有界为 12 条");
    assert.ok(sentJobs.every(job => !("queuedPayloadText" in job) && !("recovery" in job) && !("topicEffects" in job)));
  } finally { await h.dispose(); }
});

function seedLegacyFatState(h: Awaited<ReturnType<typeof createQaHarness>>) {
  const T = NOW0 + 60_000;
  const t = topic(1, { unreadAssistant: true, title: "R203 旧档自愈" });
  const doc: any = {
    version: 1, agentId: "a1", revision: 1, nextSeq: 1, archivedAt: null, updatedAt: T,
    review: { alertRevision: 1, pendingCount: 0, unreadCount: 0, actionableCount: 0, earliestExpiresAt: null, items: [] },
    topics: {
      "qa-1": {
        topicId: "qa-1", seq: 1, title: t.title, createdAt: t.createdAt, updatedAt: t.updatedAt, settledAt: null,
        revision: 1, unreadAssistant: true, awaiting: null, turnCount: 1, turnIds: ["t-1"], lastAssistantTurnId: "t-1", cardBindings: [],
      },
    },
  };
  doc.review = deriveReview(doc, T, 1);
  const sentJobs = Array.from({ length: 64 }, (_, index) => legacyFatSentJob(index + 1, T));
  const queuedPayload = "R203 旧档中的排队任务-" + "必须保留".repeat(50);
  const failedPayload = "R203 旧档中的失败任务-" + "必须保留失败".repeat(50);
  const queuedJob = {
    jobId: "qj-65", order: 65, kind: "text", messageId: "session-workbench:qa:follow:qa-1:legacy-queued-65",
    queuedPayloadText: queuedPayload, createdAt: T + 65, submittedAt: T + 65, status: "queued", attempts: 1,
    nextAttemptAt: T + 70_000, cardIds: [], consumeUnreadUpToSeq: 1, previousReadUpToSeq: 0, appliedReadUpToSeq: 1,
    followTopicId: "qa-1", payloadHash: sha256(queuedPayload), recovery: { followText: "排队任务恢复原文" }, topicEffects: [],
  };
  const failedJob = {
    jobId: "qj-66", order: 66, kind: "text", messageId: "session-workbench:qa:follow:qa-1:legacy-failed-66",
    queuedPayloadText: failedPayload, createdAt: T + 66, submittedAt: T + 66, status: "failed", attempts: 0, cardIds: [],
    consumeUnreadUpToSeq: 1, previousReadUpToSeq: 0, appliedReadUpToSeq: 1, followTopicId: "qa-1",
    payloadHash: sha256(failedPayload), recovery: { followText: "失败任务恢复原文" }, topicEffects: [],
    failedAt: T + 80, failureReason: "旧版失败原因",
  };
  const state = {
    version: 1, agentId: "a1", updatedAt: T, readUpToSeq: 0,
    topics: { "qa-1": { entrySeq: 1 } },
    outbox: { version: 1, agentId: "a1", nextSeq: 66, updatedAt: T + 80, jobs: [...sentJobs, queuedJob, failedJob] },
  };
  const meta = h.paseo.ensure("a1").metadata;
  meta[QA_TOPICS_METADATA_KEY] = doc;
  meta[STATE_KEY] = state;
  return { doc, state, queuedJob, failedJob, sentJobs };
}

test("R203-A4 旧版 64 条胖 sent 私档严格兼容读取并在下一次正常写入自动瘦身自愈", async () => {
  let now = NOW0 + 70_000;
  const h = await createQaHarness({ now: () => now, queueRetryDelaysMs: [], queueSendTimeoutMs: 10_000 });
  try {
    const seeded = seedLegacyFatState(h);
    const before = readPersisted(h);
    assert.ok(before.projection, "旧版 64 条胖 sent 的 qa-state 必须严格兼容解析且零报错");
    assert.equal(before.jobs.filter(job => job.status === "sent").length, 64, "旧档初始 64 条 sent");
    const beforeBytes = Buffer.byteLength(JSON.stringify(before.outbox), "utf8");
    assert.ok(beforeBytes > 64 * 1024, `旧档 outbox 应明显膨胀，实际 ${beforeBytes} 字节`);
    const got = await h.callControl({ agentId: "a1", action: "get_topic", topicId: "qa-1" });
    assert.equal(got.ok, true, `读取旧档不报错：${JSON.stringify(got)}`);
    const marked = await h.callControl({ agentId: "a1", action: "mark_read", topicId: "qa-1", expectedRevision: 1 });
    assert.equal(marked.ok, true, `正常读态更新：${JSON.stringify(marked)}`);
    const after = readPersisted(h);
    const afterBytes = Buffer.byteLength(JSON.stringify(after.outbox), "utf8");
    const sentJobs = after.jobs.filter(job => job.status === "sent");
    assert.equal(sentJobs.length, SENT_HISTORY_LIMIT, `旧档写后应自动裁剪为最近 12 条 sent；实际 ${sentJobs.length} 条，${afterBytes} 字节`);
    assert.ok(sentJobs.every(job => !("queuedPayloadText" in job) && !("recovery" in job) && !("topicEffects" in job)),
      "旧档胖 sent 下一次写入后全部瘦身");
    assert.deepEqual(sentJobs.map(job => job.jobId), seeded.sentJobs.slice(-SENT_HISTORY_LIMIT).map(job => job.jobId), "保留最近 12 条 sent");
    assert.ok(afterBytes < beforeBytes / 5, `旧档 ${beforeBytes} 字节应显著坍缩，实际 ${afterBytes} 字节`);
    assert.ok(afterBytes < 16 * 1024, `瘦身后 outbox 应小于 16KiB，实际 ${afterBytes} 字节`);
    const queued = after.jobs.find(job => job.jobId === seeded.queuedJob.jobId);
    assert.ok(queued, "queued 任务绝不因 sent 裁剪而丢失");
    assert.equal(queued.status, "queued");
    assert.equal(queued.queuedPayloadText, seeded.queuedJob.queuedPayloadText, "queued 完整保留原始载荷");
    assert.equal(queued.recovery.followText, seeded.queuedJob.recovery.followText, "queued 完整保留 recovery");
    assert.equal(queued.attempts, 1);
    assert.equal(queued.nextAttemptAt, seeded.queuedJob.nextAttemptAt);
    const failed = after.jobs.find(job => job.jobId === seeded.failedJob.jobId);
    assert.ok(failed, "failed 任务绝不因 sent 裁剪而丢失");
    assert.equal(failed.status, "failed");
    assert.equal(failed.queuedPayloadText, seeded.failedJob.queuedPayloadText, "failed 完整保留原始载荷");
    assert.equal(failed.recovery.followText, seeded.failedJob.recovery.followText, "failed 完整保留 recovery");
    assert.equal(failed.failureReason, seeded.failedJob.failureReason);
    const publicDoc = after.meta[QA_TOPICS_METADATA_KEY] as any;
    assert.deepEqual(Object.keys(publicDoc).sort(), ["agentId", "archivedAt", "nextSeq", "review", "revision", "topics", "updatedAt", "version"], "公开 8 键冻结契约不变");
  } finally { await h.dispose(); }
});

test("R203-B1 纯文字 submit_batch 同步链路仅 1 次 refreshAgent + 1 次 setMetadata", async () => {
  let now = NOW0 + 100_000;
  const h = await createQaHarness({ now: () => now, queueRetryDelaysMs: [], queueSendTimeoutMs: 10_000 });
  const gate: { release?: () => void } = {};
  try {
    seedClean(h, [topic(1, { unreadAssistant: true })]);
    const blocked = new Promise<void>(resolve => { gate.release = resolve; });
    h.paseo.setSendImpl(async () => { await blocked; });
    const events = instrumentMetadataCalls(h);
    now += 5;
    const res = await h.callControl({ agentId: "a1", action: "submit_batch", cards: [], text: "R203 纯文字单飞刷新计数", consumeUnreadUpToSeq: 1 });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.delivery, "queued");
    const firstWrite = events.indexOf("setMetadata:a1");
    assert.ok(firstWrite >= 0, `同步受理必须写入 metadata；events=${events.join(",")}`);
    const refreshesBeforeWrite = events.slice(0, firstWrite).filter(event => event === "refresh:a1").length;
    assert.equal(refreshesBeforeWrite, 1, `纯文字同步链路必须仅 1 次 refreshAgent；实际 ${refreshesBeforeWrite} 次，events=${events.join(",")}`);
    assert.equal(events.filter(event => event === "setMetadata:a1").length, 1, `同步链路仅 1 次 setMetadata；events=${events.join(",")}`);
  } finally {
    gate.release?.();
    await h.dispose();
  }
});

test("R203-B2 带卡片 submit_batch（无文字）仅 1 次 refreshAgent + 1 次 setMetadata", async () => {
  let now = NOW0 + 110_000;
  const h = await createQaHarness({ now: () => now, queueRetryDelaysMs: [], queueSendTimeoutMs: 10_000 });
  const gate: { release?: () => void } = {};
  try {
    seedClean(h, [topic(1, {
      unreadAssistant: true, awaiting: { cardIds: ["c-1"], expiresAt: NOW0 + TTL },
      cardBindings: [{ cardId: "c-1", callId: "call-r203-b2", turnId: "t-1", attachedAt: NOW0, roundSeq: 1 } as any],
    })], [card("c-1")]);
    const blocked = new Promise<void>(resolve => { gate.release = resolve; });
    h.paseo.setSendImpl(async () => { await blocked; });
    const events = instrumentMetadataCalls(h);
    now += 5;
    const res = await h.callControl({
      agentId: "a1", action: "submit_batch", cards: [{ cardId: "c-1", actionId: "confirm", selectedIds: ["a"], note: "单次快照" }],
    });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.delivery, "queued");
    const firstWrite = events.indexOf("setMetadata:a1");
    assert.ok(firstWrite >= 0, `同步受理必须写入 metadata；events=${events.join(",")}`);
    const refreshesBeforeWrite = events.slice(0, firstWrite).filter(event => event === "refresh:a1").length;
    assert.equal(refreshesBeforeWrite, 1, `带卡片同步链路必须仅 1 次 refreshAgent；实际 ${refreshesBeforeWrite} 次，events=${events.join(",")}`);
    assert.equal(events.filter(event => event === "setMetadata:a1").length, 1, `同步链路仅 1 次 setMetadata；events=${events.join(",")}`);
  } finally {
    gate.release?.();
    await h.dispose();
  }
});

test("R203-B3 带卡片+追问文字 submit_batch 仅 1 次 refreshAgent + 1 次 setMetadata（不再额外解析焦点话题刷新）", async () => {
  let now = NOW0 + 120_000;
  const h = await createQaHarness({ now: () => now, queueRetryDelaysMs: [], queueSendTimeoutMs: 10_000 });
  const gate: { release?: () => void } = {};
  try {
    seedClean(h, [topic(1, {
      unreadAssistant: false, awaiting: { cardIds: ["c-1"], expiresAt: NOW0 + TTL },
      cardBindings: [{ cardId: "c-1", callId: "call-r203-b3", turnId: "t-1", attachedAt: NOW0, roundSeq: 1 } as any],
    })], [card("c-1")]);
    const blocked = new Promise<void>(resolve => { gate.release = resolve; });
    h.paseo.setSendImpl(async () => { await blocked; });
    const events = instrumentMetadataCalls(h);
    now += 5;
    const res = await h.callControl({
      agentId: "a1", action: "submit_batch", cards: [{ cardId: "c-1", actionId: "confirm", selectedIds: ["a"], note: "卡片加追问" }],
      text: "R203 卡片加追问文字", consumeUnreadUpToSeq: 1,
    });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.delivery, "queued");
    assert.match(String(res.messageId), /^session-workbench:qa:follow:qa-1:/, "同一快照内解析出的 followTopicId 仍用于幂等 messageId");
    const firstWrite = events.indexOf("setMetadata:a1");
    assert.ok(firstWrite >= 0, `同步受理必须写入 metadata；events=${events.join(",")}`);
    const refreshesBeforeWrite = events.slice(0, firstWrite).filter(event => event === "refresh:a1").length;
    assert.equal(refreshesBeforeWrite, 1, `带卡片+文字同步链路必须仅 1 次 refreshAgent；实际 ${refreshesBeforeWrite} 次，events=${events.join(",")}`);
    assert.equal(events.filter(event => event === "setMetadata:a1").length, 1, `同步链路仅 1 次 setMetadata；events=${events.join(",")}`);
  } finally {
    gate.release?.();
    await h.dispose();
  }
});

test("R203-B4 内联事务快照守卫保持 M-01：background/已归档目标 submit_batch 零写盘拒绝且错误码语义不变", async () => {
  let now = NOW0 + 125_000;
  const h = await createQaHarness({ now: () => now, queueRetryDelaysMs: [], queueSendTimeoutMs: 10_000 });
  try {
    seedClean(h, [topic(1, {
      unreadAssistant: true, awaiting: { cardIds: ["c-1"], expiresAt: NOW0 + TTL },
      cardBindings: [{ cardId: "c-1", callId: "call-r203-b4", turnId: "t-1", attachedAt: NOW0, roundSeq: 1 } as any],
    })], [card("c-1")]);
    h.paseo.setSendImpl(async () => {});
    const meta = h.paseo.ensure("a1").metadata;
    const before = JSON.stringify(meta);
    h.paseo.ensure("a1").background = true;
    const bgText = await h.callControl({ agentId: "a1", action: "submit_batch", cards: [], text: "后台目标纯文字必须拒绝" });
    assert.equal(bgText.ok, false, JSON.stringify(bgText));
    assert.equal(bgText.code, "NOT_FOUND", `后台目标纯文字错误码语义保持：${JSON.stringify(bgText)}`);
    assert.match(String(bgText.error), /后台会话/, "后台目标拒绝文案保持");
    const bgCards = await h.callControl({ agentId: "a1", action: "submit_batch", cards: [{ cardId: "c-1", actionId: "confirm", selectedIds: ["a"] }] });
    assert.equal(bgCards.ok, false, JSON.stringify(bgCards));
    assert.equal(bgCards.code, "NOT_FOUND", `后台目标卡片错误码语义保持：${JSON.stringify(bgCards)}`);
    assert.match(String(bgCards.error), /后台会话/, "后台目标卡片拒绝文案保持");
    assert.equal(h.paseo.calls.setMetadata.length, 0, "后台目标零写盘");
    assert.equal(JSON.stringify(meta), before, "后台目标原 metadata 原样保留");
    h.paseo.ensure("a1").background = false;
    h.paseo.ensure("a1").archivedAt = new Date(NOW0 + 125_000).toISOString();
    const archived = await h.callControl({ agentId: "a1", action: "submit_batch", cards: [], text: "已归档目标纯文字必须拒绝" });
    assert.equal(archived.ok, false, JSON.stringify(archived));
    assert.equal(archived.code, "ARCHIVED", `已归档错误码语义保持：${JSON.stringify(archived)}`);
    assert.match(String(archived.error), /已归档/, "已归档拒绝文案保持");
    assert.equal(h.paseo.calls.setMetadata.length, 0, "已归档目标零写盘");
    assert.equal(h.paseo.calls.send.length, 0, "被守卫拒绝的提交零宿主发送");
  } finally { await h.dispose(); }
});

test("R203-C1 sent 轻量摘要仍保留最近纯文字重放幂等（批注原始 recovery 意图哈希匹配）", async () => {
  let now = NOW0 + 130_000;
  const h = await createQaHarness({ now: () => now, queueRetryDelaysMs: [], queueSendTimeoutMs: 10_000 });
  try {
    seedClean(h, [topic(1, { unreadAssistant: true })]);
    h.paseo.setSendImpl(async () => {});
    const recovery = {
      followText: "解释这几处风险",
      annotations: [{
        question: "这里的回滚边界是什么？",
        anchor: { messageId: "qa-round-message-1", rowId: "", start: 0, end: 4, quote: "回滚边界", prefix: "", suffix: "" },
      }],
    };
    const originalWire = "解释这几处风险\n\n<chat-annotations>\nbatch: batch-ORIGINAL\n### 批注 1\n问题：这里的回滚边界是什么？\n</chat-annotations>";
    const reformattedWire = "解释这几处风险\n\n<chat-annotations>\nbatch: batch-NEW-UUID\n### 批注 1\n问题：这里的回滚边界是什么？\n</chat-annotations>";
    now += 5;
    const first = await h.callControl({ agentId: "a1", action: "submit_batch", cards: [], text: originalWire, consumeUnreadUpToSeq: 1, recovery });
    assert.equal(first.ok, true, JSON.stringify(first));
    const sent = await waitFor(() => {
      const s = readPersisted(h);
      return s.jobs[0]?.status === "sent" ? s : null;
    }, 1500, "批注任务 sent");
    assert.equal("queuedPayloadText" in sent.jobs[0], false, "预置：已发送记录为轻量摘要");
    assert.equal("recovery" in sent.jobs[0], false, "预置：已发送记录不含原文 recovery");
    const replay = await h.callControl({ agentId: "a1", action: "submit_batch", cards: [], text: reformattedWire, consumeUnreadUpToSeq: 1, recovery });
    assert.equal(replay.ok, true, JSON.stringify(replay));
    assert.equal(replay.delivery, "sent", "2 秒内同 raw recovery 意图的重放合并到刚 sent 的轻量摘要");
    assert.equal(replay.messageId, first.messageId, "重放返回原 sent 任务同一 messageId");
    assert.equal(h.paseo.calls.send.length, 1, "重放绝不触发第二次宿主发送");
    assert.equal(readPersisted(h).jobs.length, 1, "重放不追加新任务");
  } finally { await h.dispose(); }
});

test("R203-C2 纯文字 sent 剥离 topicEffects 后仍靠进度指纹守卫 2 秒内防重，新轮次后照常二发", async () => {
  let now = NOW0 + 140_000;
  const h = await createQaHarness({ now: () => now, queueRetryDelaysMs: [], queueSendTimeoutMs: 10_000 });
  try {
    seedClean(h, [topic(1, { unreadAssistant: true })]);
    h.paseo.setSendImpl(async () => {});
    now += 5;
    const text = "继续";
    const first = await h.callControl({ agentId: "a1", action: "submit_batch", cards: [], text, consumeUnreadUpToSeq: 1, recovery: { followText: text } });
    assert.equal(first.ok, true, JSON.stringify(first));
    const sent = await waitFor(() => {
      const s = readPersisted(h);
      return s.jobs[0]?.status === "sent" ? s : null;
    }, 1500, "纯文字 sent");
    assert.equal("topicEffects" in sent.jobs[0], false, "sent 摘要不持久化 topicEffects");
    assert.match(String(sent.jobs[0].replayProgressFingerprint), /^[a-f0-9]{64}$/);
    const replay = await h.callControl({ agentId: "a1", action: "submit_batch", cards: [], text, consumeUnreadUpToSeq: 1, recovery: { followText: text } });
    assert.equal(replay.ok, true, JSON.stringify(replay));
    assert.equal(replay.delivery, "sent", "状态未变化时 2 秒内同文重放仍命中原 sent 任务");
    assert.equal(replay.messageId, first.messageId);
    assert.equal(h.paseo.calls.send.length, 1);
    assert.equal(readPersisted(h).jobs.length, 1);
  } finally { await h.dispose(); }
});
