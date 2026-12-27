import { test } from "node:test";
import assert from "node:assert/strict";
import { createQaHarness, createFakeQaPaseo, userEntry } from "./helpers.ts";
import { CHOICES_METADATA_KEY, type ChoicesDoc, type StoredChoiceCard } from "../../shared/choices.ts";
import { QA_TOPICS_METADATA_KEY, QA_STATE_METADATA_KEY, deriveReview, parseQaStoredProjection, type QaDoc, type QaTopic } from "../../shared/qa-contract.ts";
import { QA_IMAGE_SEND_TIMEOUT_MS } from "../../shared/qa-images.ts";
import { QA_IMAGE_SUBMISSIONS_METADATA_KEY } from "../../server/qa/image-submissions.ts";

/**
 * R191 独立终审 F-04 + S-02 真实 harness 回归：
 *  1. 冷重启后宿主已实际收到原 messageId：启动恢复或新发送触发对账收敛 sent（零重复发送），新带图发送不再被永久 SEND_UNKNOWN 卡死；
 *  2. 冷重启后宿主确认未送达且超过有界时限：自动结算 failed(reconcile_timeout) 并解锁后续带图发送；
 *  3. 冷重启丢失客户端旧 submissionId 且仍在有界时限内：提供受控 reconcile_pending_image(abandon) 终态出口解锁新发送，
 *     同时保证真正 in-flight 时拒绝放弃守住单飞底线、宿主其实已送达时诚实收敛 sent 不重复发；
 *  4. S-02：纯图进入 unknown 后立即释放服务端内存中的图片 base64 缓冲，只留哈希账本。
 */

const NOW0 = 2_480_000_000_000;
const TTL = 3_600_000;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

class VirtualClock {
  now = NOW0;
  private seq = 0;
  private timers: Array<{ id: number; due: number; callback: () => void }> = [];
  setTimer = (callback: () => void, ms: number): number => {
    const id = ++this.seq;
    this.timers.push({ id, due: this.now + Math.max(0, ms), callback });
    return id;
  };
  clearTimer = (handle: unknown): void => {
    this.timers = this.timers.filter(timer => timer.id !== handle);
  };
  async advance(ms: number): Promise<void> {
    const target = this.now + Math.max(0, ms);
    for (;;) {
      const due = this.timers.filter(timer => timer.due <= target).sort((a, b) => a.due - b.due || a.id - b.id)[0];
      if (!due) break;
      this.timers = this.timers.filter(timer => timer.id !== due.id);
      this.now = due.due;
      due.callback();
      await flush();
    }
    this.now = target;
    await flush();
  }
}

const flush = async (): Promise<void> => {
  for (let round = 0; round < 6; round += 1) {
    for (let index = 0; index < 16; index += 1) await Promise.resolve();
    await new Promise<void>(resolve => setImmediate(resolve));
  }
};

async function until(predicate: () => boolean, label: string): Promise<void> {
  for (let index = 0; index < 200; index += 1) {
    if (predicate()) return;
    await flush();
  }
  throw new Error(`until timeout: ${label}`);
}

function image(n: number, sizeBytes = 64): { data: string; mimeType: string } {
  const payload = Buffer.alloc(Math.max(16, sizeBytes), (n % 200) + 32);
  const bytes = Buffer.concat([PNG_MAGIC, Buffer.from(`f04-img-${n}-`), payload]);
  return { data: bytes.toString("base64"), mimeType: "image/png" };
}

function topic(seq: number, over: Partial<QaTopic> = {}): QaTopic {
  return {
    topicId: `qa-${seq}`, seq, entrySeq: seq, title: `事项 ${seq}`, createdAt: NOW0 + seq, updatedAt: NOW0 + seq * 10,
    settledAt: null, revision: 1, unreadAssistant: true, awaiting: null, turnCount: 1, turnIds: [`t-${seq}`],
    lastAssistantTurnId: `t-${seq}`, cardBindings: [], ...over,
  } as QaTopic;
}

function seed(h: Awaited<ReturnType<typeof createQaHarness>>, topics: QaTopic[], cards: StoredChoiceCard[] = []): void {
  const at = NOW0 + 1000;
  const doc: QaDoc = {
    version: 1, agentId: "a1", revision: 1, nextSeq: Math.max(0, ...topics.map(t => t.seq)),
    archivedAt: null, updatedAt: at,
    review: { alertRevision: 1, pendingCount: 0, unreadCount: 0, actionableCount: 0, earliestExpiresAt: null, items: [] },
    topics: Object.fromEntries(topics.map(t => [t.topicId, t])),
  };
  doc.review = deriveReview(doc, at, 1);
  const choices: ChoicesDoc = {
    version: 1, agentId: "a1", nextSeq: cards.length + 1, archivedAt: null, updatedAt: at,
    cards: Object.fromEntries(cards.map(c => [c.cardId, c])),
  };
  const meta = h.paseo.ensure("a1").metadata;
  meta[QA_TOPICS_METADATA_KEY] = doc;
  meta[CHOICES_METADATA_KEY] = choices;
}

function readRecords(h: Awaited<ReturnType<typeof createQaHarness>>): Array<any> {
  const ledger = h.paseo.metadataOf("a1")[QA_IMAGE_SUBMISSIONS_METADATA_KEY] as any;
  return (ledger?.submissions ?? []) as Array<any>;
}

test("R191 F-04-1 冷重启后宿主已实际送达：对账自动收敛原 pending 为 sent（零重复发送），客户端丢失旧 id 后新发送不再永久 SEND_UNKNOWN", async () => {
  const paseo = createFakeQaPaseo();
  const clock1 = new VirtualClock();
  clock1.now = NOW0 + 10_000;
  let firstMessageId = "";

  // 进程 1：宿主挂起超时，账本留 pending
  const h1 = await createQaHarness({ paseo, now: () => clock1.now, setTimer: clock1.setTimer, clearTimer: clock1.clearTimer });
  try {
    seed(h1, [topic(1, { title: "冷重启已送达对账" })]);
    paseo.setSendImpl(async () => { await new Promise<void>(() => {}); });
    const call = h1.callControl({
      agentId: "a1", action: "submit_batch", cards: [], text: "第一张图",
      images: [image(1)], submissionId: "qis_f04_lost_old_id_1",
    });
    await until(() => paseo.calls.send.length === 1, "first host send started");
    await clock1.advance(QA_IMAGE_SEND_TIMEOUT_MS);
    const pending: any = await call;
    assert.equal(pending.ok, true);
    assert.equal(pending.delivery, "unknown");
    firstMessageId = pending.messageId;
    assert.equal(readRecords(h1)[0]?.status, "pending");
  } finally {
    await h1.dispose();
  }

  // 模拟宿主实际上已收到原 messageId 并落入时间线
  paseo.setTimeline("a1", [userEntry("t-1", 1, "第一张图", { messageId: firstMessageId })]);
  paseo.setSendImpl(null);

  // 进程 2（冷重启）：客户端已丢失旧 submissionId，用全新 id 与新内容发送
  const clock2 = new VirtualClock();
  clock2.now = NOW0 + 60_000;
  const h2 = await createQaHarness({ paseo, now: () => clock2.now, setTimer: clock2.setTimer, clearTimer: clock2.clearTimer });
  try {
    const fresh: any = await h2.callControl({
      agentId: "a1", action: "submit_batch", cards: [], text: "冷重启后的新带图消息",
      images: [image(2)], submissionId: "qis_f04_fresh_after_delivered",
    });
    assert.equal(fresh.ok, true, `宿主已送达时冷重启后新带图发送不得被永久 SEND_UNKNOWN 卡死: ${JSON.stringify(fresh)}`);
    assert.equal(fresh.delivery, "sent");
    assert.equal(paseo.calls.send.length, 2, "原消息零重复发送，仅发新消息一次");
    assert.notEqual(paseo.calls.send[1]!.messageId, firstMessageId);
    const records = readRecords(h2);
    const oldRec = records.find((r: any) => r.submissionId === "qis_f04_lost_old_id_1");
    const newRec = records.find((r: any) => r.submissionId === "qis_f04_fresh_after_delivered");
    assert.equal(oldRec?.status, "sent", "原 pending 经对账收敛为 sent");
    assert.equal(newRec?.status, "sent");
  } finally {
    await h2.dispose();
  }
});

test("R191 F-04-2 冷重启后宿主确认未送达且超过有界时限：自动结算 failed(reconcile_timeout) 并解锁新带图发送", async () => {
  const paseo = createFakeQaPaseo();
  const clock1 = new VirtualClock();
  clock1.now = NOW0 + 100_000;

  const h1 = await createQaHarness({ paseo, now: () => clock1.now, setTimer: clock1.setTimer, clearTimer: clock1.clearTimer });
  try {
    seed(h1, [topic(1, { title: "冷重启超时过期解锁" })]);
    paseo.setSendImpl(async () => { await new Promise<void>(() => {}); });
    const call = h1.callControl({
      agentId: "a1", action: "submit_batch", cards: [], text: "永久丢失的旧提交",
      images: [image(3)], submissionId: "qis_f04_expired_old_id",
    });
    await until(() => paseo.calls.send.length === 1, "first host send started");
    await clock1.advance(QA_IMAGE_SEND_TIMEOUT_MS);
    const pending: any = await call;
    assert.equal(pending.delivery, "unknown");
    assert.equal(readRecords(h1)[0]?.status, "pending");
  } finally {
    await h1.dispose();
  }

  paseo.setSendImpl(null);
  // 冷重启并越过有界对账时限（例如 10 分钟后，宿主时间线仍 absent）
  const clock2 = new VirtualClock();
  clock2.now = NOW0 + 100_000 + 10 * 60_000;
  const h2 = await createQaHarness({ paseo, now: () => clock2.now, setTimer: clock2.setTimer, clearTimer: clock2.clearTimer });
  try {
    const fresh: any = await h2.callControl({
      agentId: "a1", action: "submit_batch", cards: [], text: "超时后新发送",
      images: [image(4)], submissionId: "qis_f04_fresh_after_ttl",
    });
    assert.equal(fresh.ok, true, `超过有界时限且宿主确认未送达后必须解锁新发送: ${JSON.stringify(fresh)}`);
    assert.equal(fresh.delivery, "sent");
    assert.equal(paseo.calls.send.length, 2, "仅发送本次新消息，不重发旧消息");
    const records = readRecords(h2);
    const oldRec = records.find((r: any) => r.submissionId === "qis_f04_expired_old_id");
    assert.equal(oldRec?.status, "failed");
    assert.equal(oldRec?.failureReason, "reconcile_timeout");
  } finally {
    await h2.dispose();
  }
});

test("R191 F-04-3 受控放弃终态出口与单飞保护：in-flight 拒绝放弃；冷重启丢旧 id 后可显式放弃并恢复新发送", async () => {
  const paseo = createFakeQaPaseo();
  const clock1 = new VirtualClock();
  clock1.now = NOW0 + 200_000;
  let releaseInflight!: () => void;

  const h1 = await createQaHarness({ paseo, now: () => clock1.now, setTimer: clock1.setTimer, clearTimer: clock1.clearTimer });
  try {
    seed(h1, [topic(1, { title: "单飞与受控放弃" })]);
    paseo.setSendImpl(async () => { await new Promise<void>(resolve => { releaseInflight = resolve; }); });
    const call = h1.callControl({
      agentId: "a1", action: "submit_batch", cards: [], text: "正在路上的图片",
      images: [image(5)], submissionId: "qis_f04_inflight_then_abandon",
    });
    await until(() => paseo.calls.send.length === 1, "host send in-flight");
    // 真正 in-flight 期间：不允许放弃，守住单飞底线
    const rejectAbandon: any = await h1.callControl({
      agentId: "a1", action: "reconcile_pending_image", submissionId: "qis_f04_inflight_then_abandon", mode: "abandon",
    });
    assert.equal(rejectAbandon.ok, false, "真正 in-flight 时必须拒绝放弃以守住单飞");
    assert.equal(rejectAbandon.code, "BUSY");

    await clock1.advance(QA_IMAGE_SEND_TIMEOUT_MS);
    const pending: any = await call;
    assert.equal(pending.delivery, "unknown");
    // S-02：进入 unknown 后内存不再持有图片 base64 缓冲
    const buffered = h1.qa._internal.pureImageLiveBufferedBytes();
    assert.equal(buffered, 0, "S-02：纯图转 unknown 后必须立即释放服务端内存中的图片 base64");
  } finally {
    await h1.dispose();
  }
  void releaseInflight;

  paseo.setSendImpl(null);
  // 冷重启（仍在有界时限内，例如仅过 45 秒，宿主 absent）
  const clock2 = new VirtualClock();
  clock2.now = NOW0 + 200_000 + QA_IMAGE_SEND_TIMEOUT_MS + 45_000;
  const h2 = await createQaHarness({ paseo, now: () => clock2.now, setTimer: clock2.setTimer, clearTimer: clock2.clearTimer });
  try {
    // 1) 未显式放弃且未超有界时限前，新 id 仍返回 SEND_UNKNOWN 保护
    const blocked: any = await h2.callControl({
      agentId: "a1", action: "submit_batch", cards: [], text: "抢跑新发",
      images: [image(6)], submissionId: "qis_f04_blocked_before_abandon",
    });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.code, "SEND_UNKNOWN");
    assert.equal(paseo.calls.send.length, 1, "未放弃前宿主零重复发送");

    // 2) 用户显式调用受控放弃出口 -> 账本转 failed(user_abandoned)
    const abandoned: any = await h2.callControl({
      agentId: "a1", action: "reconcile_pending_image", submissionId: "qis_f04_inflight_then_abandon", mode: "abandon",
    });
    assert.equal(abandoned.ok, true, JSON.stringify(abandoned));
    assert.equal(abandoned.delivery, "failed");
    assert.equal(readRecords(h2).find((r: any) => r.submissionId === "qis_f04_inflight_then_abandon")?.failureReason, "user_abandoned");

    // 3) 随后客户端用新 id 带图发送立即成功
    const fresh: any = await h2.callControl({
      agentId: "a1", action: "submit_batch", cards: [], text: "放弃后重新发送",
      images: [image(6)], submissionId: "qis_f04_after_abandon_ok",
    });
    assert.equal(fresh.ok, true, JSON.stringify(fresh));
    assert.equal(fresh.delivery, "sent");
    assert.equal(paseo.calls.send.length, 2);
    const meta = h2.paseo.metadataOf("a1");
    const proj = parseQaStoredProjection(meta[QA_TOPICS_METADATA_KEY], meta[QA_STATE_METADATA_KEY], "a1");
    assert.ok(proj?.qa);
  } finally {
    await h2.dispose();
  }
});
