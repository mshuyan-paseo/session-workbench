import { test } from "node:test";
import assert from "node:assert/strict";
import { createQaHarness, sleep, validCardInput, userEntry, assistantEntry, toolEntry } from "./helpers.ts";
import { CHOICES_METADATA_KEY, type ChoicesDoc, type StoredChoiceCard } from "../../shared/choices.ts";
import {
  QA_TOPICS_METADATA_KEY, QA_STATE_METADATA_KEY, deriveReview, parseQaStoredProjection, qaSubmitBatchInputSchema,
  type QaDoc, type QaTopic,
} from "../../shared/qa-contract.ts";
import {
  QA_IMAGE_MAX_COUNT, QA_IMAGE_MAX_JSON_BYTES, QA_IMAGE_MAX_TOTAL_JSON_BYTES, QA_IMAGE_MIME_TYPES, isCanonicalQaImageBase64,
} from "../../shared/qa-images.ts";

/**
 * R185 phase 2 server stack red→green suite: real MetadataTransactionManager + real ChoiceService +
 * real QA v3 handlers; only the Paseo host transport is the harness double.
 * Covers schema hard limits, pure-image/text+image/card+image direct host delivery with real images,
 * failure rollback + same-key retry, single-agent FIFO ordering behind earlier no-image outbox jobs,
 * and the P0 frozen public contract / no-image-bytes-in-metadata guard.
 */

const NOW0 = 2_500_000_000_000;
const TTL = 600_000;
const OUTBOX_KEY = "session-workbench-qa-outbox";
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** R185 r2: fixture bytes carry the real raster magic for the declared MIME (server sniffs actual content). */
function rasterBytes(n: number, mimeType: string): Buffer {
  const tail = Buffer.from(`r185-wiring-image-${n}`);
  if (mimeType === "image/jpeg") return Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), tail]);
  if (mimeType === "image/gif") return Buffer.concat([Buffer.from("GIF89a", "ascii"), tail]);
  if (mimeType === "image/webp") return Buffer.concat([Buffer.from("RIFF", "ascii"), Buffer.alloc(4), Buffer.from("WEBP", "ascii"), tail]);
  return Buffer.concat([PNG_MAGIC, tail]);
}

function imageData(n: number, mimeType = "image/png"): string {
  return rasterBytes(n, mimeType).toString("base64");
}

function hostImage(n: number, mimeType = "image/png") {
  return { data: imageData(n, mimeType), mimeType };
}

function card(id: string, over: Partial<StoredChoiceCard> & { title?: string } = {}): StoredChoiceCard {
  return {
    cardId: id, inputKey: `r185-${id}`, title: over.title ?? `卡片 ${id}`, hint: "请确认", mode: "multi", allowNote: true,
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
    await sleep(10);
  }
  throw new Error(`waitFor timeout (${timeoutMs}ms): ${label}`);
}

const TOP_KEYS = ["agentId", "archivedAt", "nextSeq", "review", "revision", "topics", "updatedAt", "version"];
const TOPIC_KEYS = [
  "awaiting", "cardBindings", "createdAt", "lastAssistantTurnId", "revision", "seq", "settledAt", "title",
  "topicId", "turnCount", "turnIds", "unreadAssistant", "updatedAt",
];
const REVIEW_KEYS = ["actionableCount", "alertRevision", "earliestExpiresAt", "items", "pendingCount", "unreadCount"];
const REVIEW_ITEM_KEYS = ["awaitingExpiresAt", "topicId", "unreadAssistant"];
const AWAITING_KEYS = ["cardIds", "expiresAt"];
const BINDING_KEYS = ["attachedAt", "callId", "cardId", "turnId"];

/** Independent hard-coded 8/13/6/3/2/4 frozen whitelist (never derived from production projection). */
function assertFrozenPublicAndNoImageLeak(h: Awaited<ReturnType<typeof createQaHarness>>, imageDatas: readonly string[], label: string): void {
  const meta = h.paseo.metadataOf("a1");
  const pub = meta[QA_TOPICS_METADATA_KEY] as Record<string, any>;
  assert.ok(pub && typeof pub === "object", `${label}: public qa doc exists`);
  assert.deepEqual(Object.keys(pub).sort(), [...TOP_KEYS].sort(), `${label}: public top-level keys strictly 8`);
  for (const [topicId, t] of Object.entries<any>(pub.topics)) {
    assert.deepEqual(Object.keys(t).sort(), [...TOPIC_KEYS].sort(), `${label}: topic ${topicId} keys strictly 13`);
    if (t.awaiting !== null) assert.deepEqual(Object.keys(t.awaiting).sort(), [...AWAITING_KEYS].sort(), `${label}: awaiting keys strictly 2`);
    for (const b of t.cardBindings) assert.deepEqual(Object.keys(b).sort(), [...BINDING_KEYS].sort(), `${label}: binding keys strictly 4`);
  }
  assert.deepEqual(Object.keys(pub.review).sort(), [...REVIEW_KEYS].sort(), `${label}: review keys strictly 6`);
  for (const item of pub.review.items) assert.deepEqual(Object.keys(item).sort(), [...REVIEW_ITEM_KEYS].sort(), `${label}: review item keys strictly 3`);
  const serialized = JSON.stringify(meta);
  for (const data of imageDatas) {
    assert.equal(serialized.includes(data), false, `${label}: metadata must not contain any image base64`);
    if (data.length >= 64) assert.equal(serialized.includes(data.slice(0, 48)), false, `${label}: metadata must not contain image base64 fragments`);
  }
  assert.equal(serialized.includes("\"images\""), false, `${label}: metadata must not add any images field`);
  // Private state/outbox live only under the plugin-owned state key, stay small, and never carry image bytes.
  const stateJson = JSON.stringify(meta[QA_STATE_METADATA_KEY] ?? null);
  for (const data of imageDatas) assert.equal(stateJson.includes(data.slice(0, 24)), false, `${label}: private state must not carry image bytes`);
  assert.ok(Buffer.byteLength(stateJson, "utf8") < 64 * 1024, `${label}: private state stays tiny without images`);
  const outboxJson = JSON.stringify(readState(h).outbox ?? null);
  for (const data of imageDatas) assert.equal(outboxJson.includes(data.slice(0, 24)), false, `${label}: outbox must not carry image bytes`);
}

test("R185-W1 submit_batch images 契约严格校验：白名单 MIME、纯规范 base64、≤10 张、单张 2.5 MiB、总量 12 MiB、无额外字段", async () => {
  const good = hostImage(1);
  const base = { agentId: "a1", action: "submit_batch", cards: [], images: [good], text: "看图" };
  assert.equal(qaSubmitBatchInputSchema.safeParse(base).success, true, "合法图片载荷必须通过");
  assert.equal(qaSubmitBatchInputSchema.safeParse({ agentId: "a1", action: "submit_batch", cards: [], text: "无图" }).success, true, "无图载荷保持兼容");
  assert.equal(qaSubmitBatchInputSchema.safeParse({ agentId: "a1", action: "submit_batch", cards: [] }).success, false, "无卡片无文字无图仍拒绝");
  assert.equal(QA_IMAGE_MAX_COUNT, 10);
  assert.equal(QA_IMAGE_MAX_TOTAL_JSON_BYTES, 12 * 1024 * 1024);
  assert.equal(QA_IMAGE_MAX_JSON_BYTES, Math.floor(2.5 * 1024 * 1024));
  assert.deepEqual([...QA_IMAGE_MIME_TYPES].sort(), ["image/gif", "image/jpeg", "image/png", "image/webp"]);

  const rejects: Array<[string, unknown]> = [
    ["images 非数组", "not-array"],
    ["images 为 null", null],
    ["image 条目缺 mimeType", { data: imageData(2) }],
    ["image 条目缺 data", { mimeType: "image/png" }],
    ["image 条目额外 fileName 字段", { ...hostImage(3), fileName: "a.png" }],
    ["image 条目额外 id 字段", { ...hostImage(3), id: "x" }],
    ["非白名单 MIME svg", hostImage(4, "image/svg+xml")],
    ["非白名单 MIME bmp", hostImage(4, "image/bmp")],
    ["非白名单 MIME heic", hostImage(4, "image/heic")],
    ["image/jpg 别名不在服务端白名单", hostImage(4, "image/jpg")],
    ["MIME 带参数", hostImage(4, "image/png; charset=binary")],
    ["MIME 空串", hostImage(4, "")],
    ["data URL 前缀", { data: `data:image/png;base64,${imageData(5)}`, mimeType: "image/png" }],
    ["data 含换行空白", { data: `${imageData(6)}\n`, mimeType: "image/png" }],
    ["data 含空格", { data: `${imageData(6).slice(0, 8)} ${imageData(6).slice(8)}`, mimeType: "image/png" }],
    ["data 长度非 4 倍数", { data: "AAAAA", mimeType: "image/png" }],
    ["data 非法填充", { data: "AA=A", mimeType: "image/png" }],
    ["data URL-safe 字符", { data: "AA-A", mimeType: "image/png" }],
    ["data 空串", { data: "", mimeType: "image/png" }],
    ["data 非字符串", { data: 42, mimeType: "image/png" }],
    ["第 11 张超张数上限", Array.from({ length: 11 }, (_, i) => hostImage(20 + i))],
  ];
  for (const [label, images] of rejects) {
    const result = qaSubmitBatchInputSchema.safeParse({ ...base, images });
    assert.equal(result.success, false, `必须拒绝：${label}`);
  }

  // 单张 base64 JSON 超过 2.5 MiB（data 本身足够大）必须拒绝。
  const oversizedSingle = { data: "A".repeat(QA_IMAGE_MAX_JSON_BYTES), mimeType: "image/png" };
  assert.equal(isCanonicalQaImageBase64(oversizedSingle.data), true);
  assert.equal(qaSubmitBatchInputSchema.safeParse({ ...base, images: [oversizedSingle] }).success, false, "单张超过 2.5 MiB 必须拒绝");

  // 总量 12 MiB：每张接近但不超过 2.5 MiB，5 张 = 12.5 MiB 超总量；4 张 = 10 MiB 正常通过。
  const overhead = Buffer.byteLength(JSON.stringify({ data: "", mimeType: "image/png" }), "utf8");
  const nearMaxLen = Math.floor((QA_IMAGE_MAX_JSON_BYTES - overhead) / 4) * 4;
  const pngPrefix = Buffer.concat([PNG_MAGIC, Buffer.from([0])]).toString("base64");
  const nearMax = Array.from({ length: 5 }, (_, i) => {
    const suffix = Buffer.from(`R185TOTAL${i}`).toString("base64");
    return { data: pngPrefix + "A".repeat(nearMaxLen - pngPrefix.length - suffix.length) + suffix, mimeType: "image/png" };
  });
  const four = qaSubmitBatchInputSchema.safeParse({ ...base, images: nearMax.slice(0, 4) });
  assert.equal(four.success, true, "4 张近满额图（约 10 MiB）必须在 12 MiB 总量内被接受");
  const five = qaSubmitBatchInputSchema.safeParse({ ...base, images: nearMax });
  assert.equal(five.success, false, "5 张近满额图（约 12.5 MiB）超过 12 MiB 总量必须拒绝");

  // 真实控制入口同样按契约拒绝且零发送、零落盘。
  const h = await createQaHarness({ now: () => NOW0 + 2000 });
  try {
    seed(h, [topic(1, { unreadAssistant: true })], []);
    for (const [label, input] of [
      ["unsupported MIME", { ...base, images: [hostImage(4, "image/svg+xml")] }],
      ["data URL", { ...base, images: [{ data: `data:image/png;base64,${imageData(5)}`, mimeType: "image/png" }] }],
      ["too many", { ...base, images: Array.from({ length: 11 }, (_, i) => hostImage(20 + i)) }],
      ["too large single", { ...base, images: [oversizedSingle] }],
      ["too large total", { ...base, images: nearMax }],
      ["unknown key", { ...base, images: [good], metadata: { leaked: true } }],
    ] as Array<[string, any]>) {
      const res: any = await h.callControl(input);
      assert.equal(res.ok, false, `${label}: callControl must reject`);
      assert.equal(res.code, "INVALID_INPUT", `${label}: error code`);
    }
    assert.equal(h.paseo.calls.send.length, 0, "invalid payloads never reach host send");
    assert.equal(readState(h).outbox?.jobs.length ?? 0, 0, "invalid payloads never enqueue outbox jobs");
  } finally {
    await h.dispose();
  }
});

test("R185-W2 纯发图无文字：宿主收到非空默认文本 + 真实 images 纯 base64，确认后消费轮次且公开契约/元数据零泄漏", async () => {
  const h = await createQaHarness({ now: () => NOW0 + 3000 });
  try {
    seed(h, [topic(1, { unreadAssistant: true, title: "待图片说明" })], []);
    const images = [hostImage(11), hostImage(12, "image/jpeg")];
    const res: any = await h.callControl({
      agentId: "a1", action: "submit_batch", cards: [], images, consumeUnreadUpToSeq: 1,
    });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.action, "submit_batch");
    assert.equal(res.delivery, "sent", "images path confirms delivery synchronously");
    assert.ok(typeof res.messageId === "string" && res.messageId.length > 0);
    assert.equal(h.paseo.calls.send.length, 1);
    const sent = h.paseo.calls.send[0]!;
    assert.equal(sent.agentId, "a1");
    assert.ok(sent.text.trim().length > 0, "pure image send must carry a clear non-empty default text");
    assert.equal(sent.text.includes(imageData(11)), false, "wire text never embeds base64");
    assert.equal(sent.messageId, res.messageId);
    assert.equal(sent.activeTurnBehavior, "queue");
    assert.deepEqual(sent.images, images, "host receives exact real images [{data,mimeType}] with pure base64");
    const st = readState(h);
    assert.equal(st.qa.topics["qa-1"]!.unreadAssistant, false, "explicitly consumed after host confirmed");
    assert.equal(st.qa.review.actionableCount, 0);
    assert.equal(st.outbox?.jobs.length ?? 0, 0, "images are never persisted to the durable outbox");
    assertFrozenPublicAndNoImageLeak(h, images.map(i => i.data), "pure-image success");
    // A deliberate identical send AFTER success is a fresh intent: new idempotency key, host really called again.
    const again: any = await h.callControl({ agentId: "a1", action: "submit_batch", cards: [], images });
    assert.equal(again.ok, true, JSON.stringify(again));
    assert.equal(again.delivery, "sent");
    assert.notEqual(again.messageId, res.messageId, "identical image send after success must not reuse the delivered key");
    assert.equal(h.paseo.calls.send.length, 2, "deliberate repeat reaches the host again");
    assert.equal(h.paseo.calls.send[1]!.text, sent.text);
    assert.deepEqual(h.paseo.calls.send[1]!.images, images);
    assertFrozenPublicAndNoImageLeak(h, images.map(i => i.data), "pure-image repeat success");
  } finally {
    await h.dispose();
  }
});

test("R185-W3 文字 + 图片：原样随同一 submit_batch 到达宿主，批注格式化正文不丢，确认后才消费", async () => {
  const h = await createQaHarness({ now: () => NOW0 + 4000 });
  try {
    seed(h, [topic(1, { unreadAssistant: true, title: "图文说明" })], []);
    const images = [hostImage(31), hostImage(32, "image/webp")];
    const text = "请结合截图排查\n<chat-annotations batch=\"b-1\">\n<annotation>第 1 张图里的报错</annotation>\n</chat-annotations>";
    const res: any = await h.callControl({
      agentId: "a1", action: "submit_batch", cards: [], text, images, consumeUnreadUpToSeq: 1,
    });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.delivery, "sent");
    assert.equal(h.paseo.calls.send.length, 1);
    const sent = h.paseo.calls.send[0]!;
    assert.equal(sent.text, text, "text + annotations travel byte-identically with images");
    assert.deepEqual(sent.images, images);
    assert.equal(sent.activeTurnBehavior, "queue");
    const st = readState(h);
    assert.equal(st.qa.topics["qa-1"]!.unreadAssistant, false);
    assert.equal(st.qa.readUpToSeq ?? 0, 1);
    assert.equal(st.outbox?.jobs.length ?? 0, 0);
    assertFrozenPublicAndNoImageLeak(h, images.map(i => i.data), "text+images success");
  } finally {
    await h.dispose();
  }
});

test("R185-W4 待确认卡片 + 图片：同一消息合并卡片回执与真实 images，宿主确认成功才提交卡片与轮次消费", async () => {
  const h = await createQaHarness({ now: () => NOW0 + 5000 });
  try {
    seed(h, [topic(1, {
      title: "卡片配图确认", unreadAssistant: true,
      awaiting: { cardIds: ["c-1"], expiresAt: NOW0 + TTL },
      cardBindings: [{ cardId: "c-1", callId: "call-c-1", turnId: "t-1", attachedAt: NOW0, roundSeq: 1 } as any],
    })], [card("c-1", { title: "选方案并看图" })]);
    const images = [hostImage(41), hostImage(42, "image/gif")];
    const res: any = await h.callControl({
      agentId: "a1", action: "submit_batch",
      cards: [{ cardId: "c-1", actionId: "confirm", selectedIds: ["a"], note: "备注也一起送达" }],
      images,
    });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.delivery, "sent");
    assert.equal(h.paseo.calls.send.length, 1);
    const sent = h.paseo.calls.send[0]!;
    assert.ok(sent.text.includes("session-workbench-choices"), "merged card receipt text present");
    assert.ok(sent.text.includes("c-1"), "card id present in wire text");
    assert.ok(sent.text.includes("备注也一起送达"), "note present in wire text");
    assert.deepEqual(sent.images, images, "images ride the exact same host send as the card receipt");
    assert.equal(sent.activeTurnBehavior, "queue");
    const st = readState(h);
    assert.equal(st.choices.cards["c-1"]!.submission?.delivery, "sent");
    assert.equal(st.choices.cards["c-1"]!.submission?.sendFailed, false);
    assert.equal(st.qa.topics["qa-1"]!.awaiting, null, "card removed from awaiting only after host success");
    assert.equal(st.qa.topics["qa-1"]!.unreadAssistant, false);
    assert.equal(st.qa.topics["qa-1"]!.consumedUpToRoundSeq, 1);
    assert.equal(st.qa.review.actionableCount, 0);
    assert.equal(st.outbox?.jobs.length ?? 0, 0);
    assertFrozenPublicAndNoImageLeak(h, images.map(i => i.data), "card+images success");
  } finally {
    await h.dispose();
  }
});

test("R185-W5 卡片 + 图片发送失败：卡片回翻 send_failed、轮次未误消费、元数据零图片；原样重试复用同一幂等键并成功", async () => {
  const h = await createQaHarness({ now: () => NOW0 + 6000 });
  try {
    seed(h, [topic(1, {
      title: "失败后重试", unreadAssistant: true,
      awaiting: { cardIds: ["c-1"], expiresAt: NOW0 + TTL },
      cardBindings: [{ cardId: "c-1", callId: "call-c-1", turnId: "t-1", attachedAt: NOW0, roundSeq: 1 } as any],
    })], [card("c-1")]);
    const images = [hostImage(51), hostImage(52)];
    const payload = {
      agentId: "a1", action: "submit_batch",
      cards: [{ cardId: "c-1", actionId: "confirm", selectedIds: ["a"] }], images,
    };
    h.paseo.failNextSend("测试宿主确定性拒绝图片消息");
    const failed: any = await h.callControl(payload);
    assert.equal(failed.ok, false, "host rejection must surface as failure");
    assert.ok(typeof failed.error === "string" && failed.error.length > 0);
    assert.equal(h.paseo.calls.send.length, 1);
    assert.deepEqual(h.paseo.calls.send[0]!.images, images, "failed attempt did carry the real images");
    let st = readState(h);
    assert.equal(st.choices.cards["c-1"]!.submission?.delivery, "failed");
    assert.equal(st.choices.cards["c-1"]!.submission?.sendFailed, true);
    assert.deepEqual(st.qa.topics["qa-1"]!.awaiting?.cardIds, ["c-1"], "card stays pending after failure");
    assert.equal(st.qa.topics["qa-1"]!.unreadAssistant, true, "unread not consumed on failure");
    assert.equal(st.qa.topics["qa-1"]!.consumedUpToRoundSeq ?? 0, 0, "round watermark not advanced on failure");
    assert.equal(st.qa.readUpToSeq ?? 0, 0);
    assert.ok(st.qa.review.pendingCount >= 1 && st.qa.review.actionableCount >= 1);
    assert.equal(st.outbox?.jobs.length ?? 0, 0);
    assertFrozenPublicAndNoImageLeak(h, images.map(i => i.data), "card+images failure");

    const retried: any = await h.callControl(payload);
    assert.equal(retried.ok, true, JSON.stringify(retried));
    assert.equal(retried.delivery, "sent");
    assert.equal(h.paseo.calls.send.length, 2);
    assert.equal(h.paseo.calls.send[1]!.messageId, h.paseo.calls.send[0]!.messageId, "manual retry reuses the same idempotency key");
    assert.equal(h.paseo.calls.send[1]!.text, h.paseo.calls.send[0]!.text, "same key carries identical payload bytes");
    assert.deepEqual(h.paseo.calls.send[1]!.images, images);
    st = readState(h);
    assert.equal(st.choices.cards["c-1"]!.submission?.delivery, "sent");
    assert.equal(st.qa.topics["qa-1"]!.awaiting, null);
    assert.equal(st.qa.topics["qa-1"]!.consumedUpToRoundSeq, 1);
    assert.equal(st.qa.review.actionableCount, 0);
    assert.equal(st.outbox?.jobs.length ?? 0, 0);
    assertFrozenPublicAndNoImageLeak(h, images.map(i => i.data), "card+images retry success");
  } finally {
    await h.dispose();
  }
});

test("R185-W6 纯文字 + 批注 + 图片发送失败：轮次/未读零消费，重试复用同键，成功后才消费", async () => {
  const h = await createQaHarness({ now: () => NOW0 + 7000 });
  try {
    seed(h, [topic(1, { unreadAssistant: true, title: "图文失败重试" })], []);
    const images = [hostImage(61), hostImage(62, "image/webp")];
    const text = "这条图文第一次会被宿主拒绝\n<chat-annotations batch=\"b-2\"><annotation>批注内容</annotation></chat-annotations>";
    const payload = { agentId: "a1", action: "submit_batch", cards: [], text, images, consumeUnreadUpToSeq: 1 };
    h.paseo.failNextSend("测试宿主拒绝图文");
    const failed: any = await h.callControl(payload);
    assert.equal(failed.ok, false);
    assert.equal(h.paseo.calls.send.length, 1);
    assert.deepEqual(h.paseo.calls.send[0]!.images, images);
    let st = readState(h);
    assert.equal(st.qa.topics["qa-1"]!.unreadAssistant, true, "unread survives failure");
    assert.equal(st.qa.topics["qa-1"]!.consumedUpToRoundSeq ?? 0, 0);
    assert.equal(st.qa.readUpToSeq ?? 0, 0);
    assert.equal(st.outbox?.jobs.length ?? 0, 0, "failed image send leaves no ghost outbox job");
    assertFrozenPublicAndNoImageLeak(h, images.map(i => i.data), "text+images failure");

    const retried: any = await h.callControl(payload);
    assert.equal(retried.ok, true, JSON.stringify(retried));
    assert.equal(h.paseo.calls.send.length, 2);
    assert.equal(h.paseo.calls.send[1]!.messageId, h.paseo.calls.send[0]!.messageId);
    assert.equal(h.paseo.calls.send[1]!.text, text);
    assert.deepEqual(h.paseo.calls.send[1]!.images, images);
    st = readState(h);
    assert.equal(st.qa.topics["qa-1"]!.unreadAssistant, false);
    assert.equal(st.qa.readUpToSeq ?? 0, 1);
    assert.equal(st.outbox?.jobs.length ?? 0, 0);
    assertFrozenPublicAndNoImageLeak(h, images.map(i => i.data), "text+images retry success");
  } finally {
    await h.dispose();
  }
});

test("R185-W7 同一单 agentId FIFO lane：先受理的无图任务未完成前，带图任务必须等待，不插队不并发；无图 R184 队列零回归", async () => {
  const h = await createQaHarness({ now: () => NOW0 + 8000, queueSendTimeoutMs: 5000, queueRetryDelaysMs: [10, 20] });
  try {
    seed(h, [topic(1, { unreadAssistant: true, title: "FIFO 首条无图" })], []);
    let started = 0;
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>(resolve => { releaseFirst = resolve; });
    const order: string[] = [];
    h.paseo.setSendImpl(async (_agentId, text) => {
      started += 1;
      order.push(text);
      if (started === 1) await firstGate;
    });
    const first: any = await h.callControl({ agentId: "a1", action: "submit_batch", cards: [], text: "第一条无图任务", consumeUnreadUpToSeq: 1 });
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal(first.delivery, "queued", "no-image R184 path still returns instantly queued");
    await waitFor(() => h.paseo.calls.send.length === 1, 2000, "first no-image host send started");
    let imagesSettled = false;
    const images = [hostImage(71)];
    const pendingImages = h.callControl({ agentId: "a1", action: "submit_batch", cards: [], text: "第二条带图任务", images, consumeUnreadUpToSeq: 1 })
      .then((value: any) => { imagesSettled = true; return value; });
    await sleep(80);
    assert.equal(h.paseo.calls.send.length, 1, "images send must not start while earlier no-image FIFO job is still in flight");
    assert.equal(imagesSettled, false, "images RPC waits for lane order and host confirmation");
    // A concurrent different no-image batch is rejected BUSY by the same per-agent single-flight, never interleaves.
    const busy: any = await h.callControl({ agentId: "a1", action: "submit_batch", cards: [], text: "插队尝试" });
    assert.equal(busy.ok, false);
    assert.equal(busy.code, "BUSY");
    releaseFirst();
    const second: any = await pendingImages;
    assert.equal(second.ok, true, JSON.stringify(second));
    assert.equal(second.delivery, "sent");
    await waitFor(() => readState(h).outbox?.jobs.every((job: any) => job.status === "sent"), 3000, "first queued job persisted sent");
    assert.equal(h.paseo.calls.send.length, 2);
    assert.equal(h.paseo.calls.send[0]!.text, "第一条无图任务");
    assert.equal(h.paseo.calls.send[0]!.images, undefined, "no-image path passes no images option");
    assert.equal(h.paseo.calls.send[1]!.text, "第二条带图任务");
    assert.deepEqual(h.paseo.calls.send[1]!.images, images, "images task ran strictly after earlier queued job");
    assert.deepEqual(order, ["第一条无图任务", "第二条带图任务"]);
    const st = readState(h);
    assert.equal(st.outbox.jobs[0].status, "sent");
    assert.equal(st.outbox.jobs[0].images, undefined, "outbox schema/jobs stay image-free");
    assertFrozenPublicAndNoImageLeak(h, images.map(i => i.data), "FIFO images job");
  } finally {
    await h.dispose();
  }
});

test("R185-W8 无图纯文字/卡片 submit_batch 行为零回归：仍走持久 outbox 秒返 queued，宿主载荷不含 images 字段", async () => {
  let now = NOW0 + 9000;
  const h = await createQaHarness({ now: () => now, queueSendTimeoutMs: 2000, queueRetryDelaysMs: [10, 20] });
  try {
    seed(h, [topic(1, { unreadAssistant: true, title: "无图兼容" })], []);
    const pure: any = await h.callControl({ agentId: "a1", action: "submit_batch", cards: [], text: "无图纯文字", consumeUnreadUpToSeq: 1 });
    assert.equal(pure.ok, true, JSON.stringify(pure));
    assert.equal(pure.delivery, "queued", "R184 no-image path remains two-phase queued");
    await waitFor(() => h.paseo.calls.send.length === 1 && readState(h).outbox?.jobs[0]?.status === "sent", 2000, "pure text sent in background");
    const sent = h.paseo.calls.send[0]!;
    assert.equal(sent.text, "无图纯文字");
    assert.equal(sent.images, undefined);
    assert.equal(Object.keys(sent).includes("images"), false, "no images key is passed on no-image sends");
    const st = readState(h);
    assert.equal(st.outbox?.jobs.length, 1);
    assert.equal(st.outbox?.jobs[0]?.kind, "text");
    assert.equal(st.outbox?.jobs[0]?.status, "sent");
    assertFrozenPublicAndNoImageLeak(h, [], "no-image pure text");
  } finally {
    await h.dispose();
  }
});
