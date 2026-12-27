import { test } from "node:test";
import assert from "node:assert/strict";
import { createQaHarness, createFakeQaPaseo } from "./helpers.ts";
import { CHOICES_METADATA_KEY, type ChoicesDoc, type StoredChoiceCard } from "../../shared/choices.ts";
import { QA_TOPICS_METADATA_KEY, QA_STATE_METADATA_KEY, deriveReview, parseQaStoredProjection, type QaDoc, type QaTopic } from "../../shared/qa-contract.ts";
import { QA_IMAGE_DEFAULT_TEXT, QA_IMAGE_SEND_TIMEOUT_MS } from "../../shared/qa-images.ts";
import { QA_IMAGE_SUBMISSIONS_METADATA_KEY } from "../../server/qa/image-submissions.ts";

/**
 * R185 r2 independent audit #2/#3/#4 red→green matrix: one client submissionId bound to frozen content,
 * one deterministic host messageId across every retry, honest "unknown" at the single 30s timeout, late
 * success reconciled with zero duplicate host calls, and durable sent/failed/pending state across cold restart.
 * Time is a virtual clock injected into both ChoiceService and QA v3 so real 19/21/29/31s latencies are exact.
 */

const NOW0 = 2_460_000_000_000;
const TTL = 3_600_000;
const OUTBOX_KEY = "session-workbench-qa-outbox";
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
  pendingTimers(): number { return this.timers.length; }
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

function image(n: number, mimeType = "image/png"): { data: string; mimeType: string } {
  const tail = Buffer.from(`r185-r2-durability-image-${n}`);
  const bytes = mimeType === "image/jpeg" ? Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), tail])
    : Buffer.concat([PNG_MAGIC, tail]);
  return { data: bytes.toString("base64"), mimeType };
}

function card(id: string): StoredChoiceCard {
  return {
    cardId: id, inputKey: `r185-r2-${id}`, title: `卡片 ${id}`, hint: "请确认", mode: "multi", allowNote: true,
    groups: [], items: [{ id: "a", label: "选项 A" }, { id: "b", label: "选项 B" }],
    actions: [{ id: "confirm", label: "确认", kind: "primary", submitsSelections: true }],
    createdAt: NOW0, expiresAt: NOW0 + TTL, submission: null, resolved: null,
  } as StoredChoiceCard;
}
function topic(seq: number, over: Partial<QaTopic> = {}): QaTopic {
  return {
    topicId: `qa-${seq}`, seq, entrySeq: seq, title: `事项 ${seq}`, createdAt: NOW0 + seq, updatedAt: NOW0 + seq * 10,
    settledAt: null, revision: 1, unreadAssistant: false, awaiting: null, turnCount: 1, turnIds: [`t-${seq}`],
    lastAssistantTurnId: `t-${seq}`, cardBindings: [], ...over,
  } as QaTopic;
}
function seed(h: Awaited<ReturnType<typeof createQaHarness>>, topics: QaTopic[], cards: StoredChoiceCard[]): void {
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
function readState(h: Awaited<ReturnType<typeof createQaHarness>>) {
  const meta = h.paseo.metadataOf("a1");
  const projection = parseQaStoredProjection(meta[QA_TOPICS_METADATA_KEY], meta[QA_STATE_METADATA_KEY], "a1", meta[OUTBOX_KEY]);
  const ledger = meta[QA_IMAGE_SUBMISSIONS_METADATA_KEY] as any;
  return {
    meta, qa: projection!.qa as QaDoc, choices: structuredClone(meta[CHOICES_METADATA_KEY] as ChoicesDoc),
    ledger, records: (ledger?.submissions ?? []) as Array<any>,
  };
}
function assertNoImagePersistence(h: Awaited<ReturnType<typeof createQaHarness>>, images: readonly { data: string }[], label: string): void {
  const meta = h.paseo.metadataOf("a1");
  const serialized = JSON.stringify(meta);
  for (const img of images) {
    assert.equal(serialized.includes(img.data), false, `${label}: no full image base64 in metadata`);
    assert.equal(serialized.includes(img.data.slice(0, 48)), false, `${label}: no image fragment in metadata`);
  }
  assert.equal(serialized.includes("\"images\""), false, `${label}: no images field anywhere in metadata`);
  assert.equal(JSON.stringify(readState(h).ledger).includes(img0Prefix(images)), false, `${label}: ledger stores only hashes/ids`);
  assert.equal(JSON.stringify((meta[QA_STATE_METADATA_KEY] as any)?.outbox ?? {}).includes(img0Prefix(images)), false, `${label}: outbox image-free`);
}
const img0Prefix = (images: readonly { data: string }[]) => images[0]?.data.slice(0, 24) ?? "";

async function withClock<T>(fn: (clock: VirtualClock, h: Awaited<ReturnType<typeof createQaHarness>>) => Promise<T>, options: { paseo?: ReturnType<typeof createFakeQaPaseo>; start?: number } = {}): Promise<T> {
  const clock = new VirtualClock();
  clock.now = options.start ?? NOW0;
  const h = await createQaHarness({
    ...(options.paseo ? { paseo: options.paseo } : {}),
    now: () => clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
  });
  try { return await fn(clock, h); } finally { await h.dispose(); }
}

for (const latency of [19_000, 21_000, 29_000, 31_000]) {
  test(`R185-r2-L1 纯图/图文延迟 ${latency}ms 宿主接受：30s 内正常 sent；>30s 先结果待确认，迟到成功按同标识收敛零重发`, async () => {
    await withClock(async (clock, h) => {
      seed(h, [topic(1, { unreadAssistant: true, title: "迟到纯图" })], []);
      h.paseo.setSendImpl(async () => { await new Promise<void>(resolve => { clock.setTimer(resolve, latency); }); });
      const images = [image(1)];
      const payload = { agentId: "a1", action: "submit_batch", cards: [], images, consumeUnreadUpToSeq: 1, ...(latency > QA_IMAGE_SEND_TIMEOUT_MS ? { submissionId: `qis_late_pure_${latency}` } : {}) };
      let result: any = null;
      const call = h.callControl(payload).then((value: any) => { result = value; return value; });
      await until(() => h.paseo.calls.send.length === 1, "pure host send started");
      if (latency <= QA_IMAGE_SEND_TIMEOUT_MS) {
        await clock.advance(latency);
        await call;
        assert.equal(result.ok, true, JSON.stringify(result));
        assert.equal(result.delivery, "sent", "within unified 30s budget must be a normal confirmed success");
      } else {
        await clock.advance(QA_IMAGE_SEND_TIMEOUT_MS);
        const settledHonestly = await Promise.race([call.then(() => true), new Promise<boolean>(resolve => setTimeout(() => resolve(false), 250))]);
        assert.equal(settledHonestly, true, "RPC must return an honest result-pending receipt at the timeout instead of hanging or allocating a new key");
        assert.equal(result.ok, true, JSON.stringify(result));
        assert.equal(result.delivery, "unknown", "past 30s must be honest result-pending, never a fake failure");
        assert.ok(typeof result.submissionId === "string" && result.submissionId.length > 0, "server-allocated stable identifier returned for legacy callers");
        assert.equal(readState(h).qa.topics["qa-1"]!.unreadAssistant, true, "not consumed before confirmed");
        assert.equal(readState(h).records[0].status, "pending");
        await clock.advance(latency - QA_IMAGE_SEND_TIMEOUT_MS);
        await until(() => readState(h).records[0]?.status === "sent", "late pure image success converges durable ledger");
        assert.equal(h.paseo.calls.send.length, 1, "late success uses the already-in-flight call, zero resend");
        // Same identifier retry/query after late success is an idempotent receipt and MUST NOT hit the host again.
        const retry = await h.callControl(payload);
        assert.equal(retry.ok, true, JSON.stringify(retry));
        assert.equal(retry.delivery, "sent");
        assert.equal(retry.messageId, result.messageId);
        assert.equal(h.paseo.calls.send.length, 1, "same submission retry after confirmed late success never duplicates");
      }
      assert.equal(hostSentCount(h), 1);
      assert.equal(readState(h).records.length, 1);
      assert.equal(readState(h).records[0].status, "sent");
      assert.equal(readState(h).qa.topics["qa-1"]!.unreadAssistant, false);
      assertNoImagePersistence(h, images, `pure ${latency}ms`);
    }, { start: NOW0 + latency * 10 });
  });

  test(`R185-r2-L2 卡片+图片延迟 ${latency}ms 宿主接受：旧 20s 假失败根治，卡片/QA/账本同事务收敛`, async () => {
    await withClock(async (clock, h) => {
      seed(h, [topic(1, {
        title: "迟到卡片配图", unreadAssistant: true, awaiting: { cardIds: ["c-1"], expiresAt: NOW0 + TTL },
        cardBindings: [{ cardId: "c-1", callId: "call-c-1", turnId: "t-1", attachedAt: NOW0, roundSeq: 1 }],
      })], [card("c-1")]);
      h.paseo.setSendImpl(async () => { await new Promise<void>(resolve => { clock.setTimer(resolve, latency); }); });
      const images = [image(2), image(3, "image/jpeg")];
      const payload = {
        agentId: "a1", action: "submit_batch", ...(latency > QA_IMAGE_SEND_TIMEOUT_MS ? { submissionId: `qis_late_cards_${latency}` } : {}),
        cards: [{ cardId: "c-1", actionId: "confirm", selectedIds: ["a"], note: "迟到备注" }], images,
      };
      let result: any = null;
      const call = h.callControl(payload).then((value: any) => { result = value; return value; });
      await until(() => h.paseo.calls.send.length === 1, "card image host send started");
      if (latency <= QA_IMAGE_SEND_TIMEOUT_MS) {
        await clock.advance(latency);
        await call;
        assert.equal(result.ok, true, JSON.stringify(result));
        assert.equal(result.delivery, "sent", "21/29s must no longer be killed by the old 20s inner timeout");
      } else {
        await clock.advance(QA_IMAGE_SEND_TIMEOUT_MS);
        const settledHonestly = await Promise.race([call.then(() => true), new Promise<boolean>(resolve => setTimeout(() => resolve(false), 250))]);
        assert.equal(settledHonestly, true, "card+image RPC must settle honestly as result-pending at the unified timeout");
        assert.equal(result.ok, true, JSON.stringify(result));
        assert.equal(result.delivery, "unknown", "past 30s card+image returns result-pending, not SEND_FAILED");
        assert.equal(readState(h).choices.cards["c-1"]!.submission?.delivery, "pending", "cards stay pending, never falsely failed");
        assert.equal(readState(h).choices.cards["c-1"]!.submission?.sendFailed, false);
        assert.equal(readState(h).qa.topics["qa-1"]!.awaiting?.cardIds[0], "c-1");
        assert.equal(readState(h).records[0].status, "pending");
        await clock.advance(latency - QA_IMAGE_SEND_TIMEOUT_MS);
        await until(() => readState(h).choices.cards["c-1"]?.submission?.delivery === "sent" && readState(h).records[0]?.status === "sent", "late card success converges all durable state");
        assert.equal(h.paseo.calls.send.length, 1, "late card acceptance was the original single host call");
        const retry = await h.callControl(payload);
        assert.equal(retry.ok, true, JSON.stringify(retry));
        assert.equal(retry.delivery, "sent");
        assert.equal(retry.messageId, result.messageId);
        assert.equal(h.paseo.calls.send.length, 1, "retry after late success is idempotent receipt, no new host messageId");
      }
      assert.equal(hostSentCount(h), 1);
      const st = readState(h);
      assert.equal(st.choices.cards["c-1"]!.submission?.delivery, "sent");
      assert.equal(st.choices.cards["c-1"]!.submission?.messageId, h.paseo.calls.send[0]!.messageId);
      assert.equal(st.qa.topics["qa-1"]!.awaiting, null);
      assert.equal(st.qa.topics["qa-1"]!.unreadAssistant, false);
      assert.equal(st.qa.topics["qa-1"]!.consumedUpToRoundSeq, 1);
      assert.equal(st.records[0].status, "sent");
      assertNoImagePersistence(h, images, `cards ${latency}ms`);
    }, { start: NOW0 + latency * 100 });
  });
}

const hostSentCount = (h: Awaited<ReturnType<typeof createQaHarness>>) => h.paseo.calls.send.length;

test("R185-r2-F1 纯图确定性宿主拒绝→failed；原样重试同标识同 messageId 成功；断线/outcome_unknown 仅结果待确认并可同号恢复", async () => {
  await withClock(async (clock, h) => {
    seed(h, [topic(1, { unreadAssistant: true, title: "最终失败与断线" })], []);
    const images = [image(11)];
    const payload = { agentId: "a1", action: "submit_batch", cards: [], text: "看这张最终失败图", images, consumeUnreadUpToSeq: 1, submissionId: "qis_final_failure_pure" };
    h.paseo.failNextSend("宿主最终拒绝：附件通道关闭");
    const failed: any = await h.callControl(payload);
    assert.equal(failed.ok, false);
    assert.equal(failed.code, "SEND_FAILED");
    assert.equal(h.paseo.calls.send.length, 1);
    assert.equal(readState(h).records[0].status, "failed");
    assert.equal(readState(h).records[0].failureReason, "host_rejected");
    assert.equal(readState(h).qa.topics["qa-1"]!.unreadAssistant, true);
    const retried: any = await h.callControl(payload);
    assert.equal(retried.ok, true, JSON.stringify(retried));
    assert.equal(retried.delivery, "sent");
    assert.equal(h.paseo.calls.send.length, 2);
    assert.equal(h.paseo.calls.send[1]!.messageId, h.paseo.calls.send[0]!.messageId, "terminal failed retry reuses the same identifier key");
    assert.equal(h.paseo.calls.send[1]!.text, h.paseo.calls.send[0]!.text);
    assert.deepEqual(h.paseo.calls.send[1]!.images, images);
    assert.equal(readState(h).records[0].status, "sent");
    assertNoImagePersistence(h, images, "pure final failure then retry");
  }, { start: NOW0 + 500_000 });

  await withClock(async (clock, h) => {
    seed(h, [topic(1, { unreadAssistant: true, title: "断线恢复" })], []);
    const images = [image(12)];
    const payload = { agentId: "a1", action: "submit_batch", cards: [], images, consumeUnreadUpToSeq: 1, submissionId: "qis_disconnect_pure" };
    h.paseo.setSendImpl(async () => { throw new Error("socket hang up"); });
    const lost: any = await h.callControl(payload);
    assert.equal(h.paseo.calls.send.length, 1);
    assert.equal(lost.ok, true, JSON.stringify(lost));
    assert.equal(lost.delivery, "unknown", "disconnect is pending confirmation, not failure");
    assert.equal(readState(h).records[0].status, "pending");
    assert.equal(readState(h).qa.topics["qa-1"]!.unreadAssistant, true);
    h.paseo.setSendImpl(null);
    const recovered: any = await h.callControl(payload);
    assert.equal(recovered.ok, true, JSON.stringify(recovered));
    assert.equal(recovered.delivery, "sent");
    assert.equal(h.paseo.calls.send.length, 2);
    assert.equal(h.paseo.calls.send[1]!.messageId, h.paseo.calls.send[0]!.messageId, "same submissionId stays one host key after disconnect");
    assert.deepEqual(h.paseo.calls.send[1]!.images, images);
    assert.equal(readState(h).records[0].status, "sent");
    assert.equal(readState(h).qa.topics["qa-1"]!.unreadAssistant, false);
  }, { start: NOW0 + 600_000 });
});

test("R185-r2-F2 卡片+图片确定性失败回翻 send_failed，不断报待确认；断线保持 pending 并可同标识同键重试成功", async () => {
  const seedCards = (h: Awaited<ReturnType<typeof createQaHarness>>) => seed(h, [topic(1, {
    title: "卡片失败与断线", unreadAssistant: true, awaiting: { cardIds: ["c-1"], expiresAt: NOW0 + TTL },
    cardBindings: [{ cardId: "c-1", callId: "call-c-1", turnId: "t-1", attachedAt: NOW0, roundSeq: 1 }],
  })], [card("c-1")]);
  await withClock(async (clock, h) => {
    seedCards(h);
    const images = [image(21)];
    const payload = { agentId: "a1", action: "submit_batch", submissionId: "qis_final_failure_cards", cards: [{ cardId: "c-1", actionId: "confirm", selectedIds: ["a"], note: "失败备注" }], images };
    h.paseo.failNextSend("宿主最终拒绝：卡片配图失败");
    const failed: any = await h.callControl(payload);
    assert.equal(failed.ok, false, JSON.stringify(failed));
    assert.equal(failed.code, "SEND_FAILED");
    assert.equal(h.paseo.calls.send.length, 1);
    const st = readState(h);
    assert.equal(st.choices.cards["c-1"]!.submission?.delivery, "failed");
    assert.equal(st.choices.cards["c-1"]!.submission?.sendFailed, true);
    assert.equal(st.records[0].status, "failed");
    assert.equal(st.qa.topics["qa-1"]!.unreadAssistant, true);
    const retried: any = await h.callControl(payload);
    assert.equal(retried.ok, true, JSON.stringify(retried));
    assert.equal(retried.delivery, "sent");
    assert.equal(h.paseo.calls.send.length, 2);
    assert.equal(h.paseo.calls.send[1]!.messageId, h.paseo.calls.send[0]!.messageId);
    assert.deepEqual(h.paseo.calls.send[1]!.images, images);
    assert.equal(readState(h).choices.cards["c-1"]!.submission?.delivery, "sent");
    assert.equal(readState(h).records[0].status, "sent");
    assertNoImagePersistence(h, images, "card deterministic failure then retry");
  }, { start: NOW0 + 700_000 });

  await withClock(async (clock, h) => {
    seedCards(h);
    const images = [image(22)];
    const payload = { agentId: "a1", action: "submit_batch", submissionId: "qis_disconnect_cards", cards: [{ cardId: "c-1", actionId: "confirm", selectedIds: ["a"] }], images };
    h.paseo.setSendImpl(async () => { throw new Error("socket hang up"); });
    const lost: any = await h.callControl(payload);
    assert.equal(lost.ok, true, JSON.stringify(lost));
    assert.equal(lost.delivery, "unknown");
    assert.equal(h.paseo.calls.send.length, 1);
    let st = readState(h);
    assert.equal(st.choices.cards["c-1"]!.submission?.delivery, "pending", "disconnect keeps cards pending, not send_failed");
    assert.equal(st.records[0].status, "pending");
    assert.equal(st.qa.topics["qa-1"]!.awaiting?.cardIds[0], "c-1");
    h.paseo.setSendImpl(null);
    const recovered: any = await h.callControl(payload);
    assert.equal(recovered.ok, true, JSON.stringify(recovered));
    assert.equal(recovered.delivery, "sent");
    assert.equal(h.paseo.calls.send.length, 2);
    assert.equal(h.paseo.calls.send[1]!.messageId, h.paseo.calls.send[0]!.messageId);
    st = readState(h);
    assert.equal(st.choices.cards["c-1"]!.submission?.delivery, "sent");
    assert.equal(st.records[0].status, "sent");
    assert.equal(st.qa.topics["qa-1"]!.awaiting, null);
    assert.equal(st.qa.topics["qa-1"]!.consumedUpToRoundSeq, 1);
  }, { start: NOW0 + 800_000 });
});

test("R185-r2-F3 超时后宿主最终确定性拒绝：先 unknown 不伪造失败，迟到拒绝后落 failed，可用同标识同键重试", async () => {
  await withClock(async (clock, h) => {
    seed(h, [topic(1, { unreadAssistant: true, title: "迟到最终拒绝" })], []);
    const images = [image(31)];
    const payload = { agentId: "a1", action: "submit_batch", cards: [], images, consumeUnreadUpToSeq: 1, submissionId: "qis_late_final_reject" };
    let rejectHost!: (error: Error) => void;
    h.paseo.setSendImpl(async () => { await new Promise<void>((_resolve, reject) => { rejectHost = reject; }); });
    const call = h.callControl(payload);
    await until(() => h.paseo.calls.send.length === 1, "host call started");
    await clock.advance(QA_IMAGE_SEND_TIMEOUT_MS);
    const pending: any = await call;
    assert.equal(pending.ok, true, JSON.stringify(pending));
    assert.equal(pending.delivery, "unknown");
    assert.equal(readState(h).records[0].status, "pending");
    rejectHost(new Error("宿主最终拒绝：已取消"));
    await until(() => readState(h).records[0]?.status === "failed", "late deterministic reject converges failed");
    assert.equal(readState(h).qa.topics["qa-1"]!.unreadAssistant, true);
    h.paseo.setSendImpl(null);
    const retry: any = await h.callControl(payload);
    assert.equal(retry.ok, true, JSON.stringify(retry));
    assert.equal(retry.delivery, "sent");
    assert.equal(h.paseo.calls.send.length, 2);
    assert.equal(h.paseo.calls.send[1]!.messageId, h.paseo.calls.send[0]!.messageId);
    assert.equal(readState(h).records[0].status, "sent");
  }, { start: NOW0 + 900_000 });
});

test("R185-r2-C0 冷重启后无客户端标识的相同纯图旧调用方：服务端持久账本也必须分配全新 messageId，绝不复用上次成功键", async () => {
  const paseo = createFakeQaPaseo();
  const images = [image(40)];
  const payload = { agentId: "a1", action: "submit_batch", cards: [], images, consumeUnreadUpToSeq: 1 };
  let firstMessageId = "";
  await withClock(async (_clock, h) => {
    seed(h, [topic(1, { unreadAssistant: true, title: "冷重启旧调用方同图" })], []);
    const first: any = await h.callControl(payload);
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal(first.delivery, "sent");
    firstMessageId = first.messageId;
    assert.equal(readState(h).records[0].status, "sent");
  }, { paseo, start: NOW0 + 960_000 });
  await withClock(async (_clock, h) => {
    const again: any = await h.callControl(payload);
    assert.equal(again.ok, true, JSON.stringify(again));
    assert.equal(again.delivery, "sent");
    assert.notEqual(again.messageId, firstMessageId, "cold restart must not reuse the prior confirmed host key even without explicit submissionId");
    assert.equal(paseo.calls.send.length, 2, "deliberate repeated identical image reaches host again");
    assert.equal(paseo.calls.send[1]!.messageId, again.messageId);
    assert.equal(readState(h).records.length, 2);
  }, { paseo, start: NOW0 + 970_000 });
});

test("R185-r2-C1 冷重启后有意再发相同纯图：新提交标识获得全新 messageId 真实到达宿主；旧标识重试只返回幂等回执", async () => {
  const paseo = createFakeQaPaseo();
  const images = [image(41)];
  const first = { agentId: "a1", action: "submit_batch", cards: [], images, consumeUnreadUpToSeq: 1, submissionId: "qis_cold_first_intent" };
  let firstMessageId = "";
  await withClock(async (_clock, h) => {
    seed(h, [topic(1, { unreadAssistant: true, title: "冷重启重复纯图" })], []);
    const res: any = await h.callControl(first);
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.delivery, "sent");
    firstMessageId = res.messageId;
    assert.equal(readState(h).records[0].status, "sent");
    assert.equal(paseo.calls.send.length, 1);
  }, { paseo, start: NOW0 + 1_000_000 });

  await withClock(async (_clock, h) => {
    assert.equal(h.paseo.calls.send.length, 1, "same persisted fake host survived restart");
    // Same content, same explicit old id: idempotent query -> receipt sent, zero host call, zero duplicate delivery.
    const queryOld: any = await h.callControl(first);
    assert.equal(queryOld.ok, true, JSON.stringify(queryOld));
    assert.equal(queryOld.delivery, "sent");
    assert.equal(queryOld.messageId, firstMessageId);
    assert.equal(paseo.calls.send.length, 1, "old identifier after restart cannot send again");
    // A deliberate new click after restart carries a fresh client-generated submissionId.
    const second = { ...first, submissionId: "qis_cold_second_intent" };
    const repeated: any = await h.callControl(second);
    assert.equal(repeated.ok, true, JSON.stringify(repeated));
    assert.equal(repeated.delivery, "sent");
    assert.notEqual(repeated.messageId, firstMessageId, "cold restart must not derive/reuse the old successful host key");
    assert.equal(paseo.calls.send.length, 2, "deliberately repeated identical images after success reach host again with new key");
    assert.equal(paseo.calls.send[1]!.messageId, repeated.messageId);
    assert.equal(paseo.calls.send[1]!.text, QA_IMAGE_DEFAULT_TEXT);
    assert.deepEqual(paseo.calls.send[1]!.images, images);
    assert.equal(readState(h).records.length, 2);
    assert.deepEqual(readState(h).records.map((r: any) => r.status), ["sent", "sent"]);
    assertNoImagePersistence(h, images, "cold restart deliberate repeat");
  }, { paseo, start: NOW0 + 1_100_000 });
});

test("R185-r2-C2 断线待确认后冷重启：同一 submissionId 仍用原 messageId 补发并收敛；改内容复用同标识被拒绝", async () => {
  const paseo = createFakeQaPaseo();
  const images = [image(51)];
  const first = { agentId: "a1", action: "submit_batch", cards: [], text: "断线后重启仍待确认", images, consumeUnreadUpToSeq: 1, submissionId: "qis_cold_pending_resume" };
  let firstMessageId = "";
  await withClock(async (_clock, h) => {
    seed(h, [topic(1, { unreadAssistant: true, title: "冷重启待确认" })], []);
    h.paseo.setSendImpl(async () => { throw new Error("network error: connection reset"); });
    const lost: any = await h.callControl(first);
    assert.equal(lost.ok, true, JSON.stringify(lost));
    assert.equal(lost.delivery, "unknown");
    firstMessageId = lost.messageId;
    assert.equal(readState(h).records[0].status, "pending");
    assert.equal(paseo.calls.send.length, 1);
  }, { paseo, start: NOW0 + 1_200_000 });

  await withClock(async (_clock, h) => {
    h.paseo.setSendImpl(null);
    // Changed content under the same frozen identifier is an idempotency conflict, never a silent new send.
    const edited = { ...first, text: "用户改了文字想再发一次", images: [image(52)] };
    const conflict: any = await h.callControl(edited);
    assert.equal(conflict.ok, false, JSON.stringify(conflict));
    assert.equal(conflict.code, "IDEMPOTENCY_CONFLICT");
    assert.equal(paseo.calls.send.length, 1, "conflicting content under pending identifier sends nothing");
    // A brand-new identifier while an older submission is still pending is blocked with an explicit pending warning.
    const newIntent = { ...first, submissionId: "qis_cold_new_while_old_pending", text: "新内容新标识" };
    const blocked: any = await h.callControl(newIntent);
    assert.equal(blocked.ok, false, JSON.stringify(blocked));
    assert.equal(blocked.code, "SEND_UNKNOWN");
    assert.equal(paseo.calls.send.length, 1, "new identifier cannot bypass unresolved older submission");
    // Retry of the exact original identifier/content after restart uses the same durable messageId.
    const resumed: any = await h.callControl(first);
    assert.equal(resumed.ok, true, JSON.stringify(resumed));
    assert.equal(resumed.delivery, "sent");
    assert.equal(resumed.messageId, firstMessageId);
    assert.equal(paseo.calls.send.length, 2);
    assert.equal(paseo.calls.send[1]!.messageId, firstMessageId, "cold restart pending resume keeps identical host idempotency key");
    assert.equal(paseo.calls.send[1]!.text, first.text);
    assert.deepEqual(paseo.calls.send[1]!.images, images);
    assert.equal(readState(h).records[0].status, "sent");
    assert.equal(readState(h).qa.topics["qa-1"]!.unreadAssistant, false);
  }, { paseo, start: NOW0 + 1_300_000 });
});

test("R185-r2-S1 服务端嗅探真实栅格：PNG 字节声明 GIF/JPEG、纯文本伪装 PNG 一律 INVALID_INPUT 零发送", async () => {
  await withClock(async (_clock, h) => {
    seed(h, [topic(1, { unreadAssistant: true })], []);
    const png = image(61);
    for (const [label, bad] of [
      ["PNG bytes declared GIF", { data: png.data, mimeType: "image/gif" }],
      ["PNG bytes declared JPEG", { data: png.data, mimeType: "image/jpeg" }],
      ["plain text declared PNG", { data: Buffer.from("this is not an image at all").toString("base64"), mimeType: "image/png" }],
    ] as Array<[string, { data: string; mimeType: string }]>) {
      const res: any = await h.callControl({ agentId: "a1", action: "submit_batch", cards: [], images: [bad], submissionId: `qis_sniff_${label.replace(/[^a-z]/gi, "").slice(0, 24)}` });
      assert.equal(res.ok, false, label);
      assert.equal(res.code, "INVALID_INPUT", label);
    }
    assert.equal(h.paseo.calls.send.length, 0, "spoofed/misdeclared bytes never reach host");
    assert.equal(h.paseo.metadataOf("a1")[QA_IMAGE_SUBMISSIONS_METADATA_KEY], undefined, "invalid payload never reserves ledger");
  }, { start: NOW0 + 1_400_000 });
});
