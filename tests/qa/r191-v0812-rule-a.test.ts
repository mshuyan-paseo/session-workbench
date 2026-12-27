import { test } from "node:test";
import assert from "node:assert/strict";
import { createQaHarness, sleep } from "./helpers.ts";
import { CHOICES_METADATA_KEY, choicesRpc, type ChoicesDoc, type StoredChoiceCard } from "../../shared/choices.ts";
import {
  QA_STATE_METADATA_KEY,
  QA_TOPICS_METADATA_KEY,
  deriveReview,
  parseQaStoredProjection,
  qaOutboxJobSchema,
  qaOutboxTopicEffectSchema,
  qaSubmitBatchInputSchema,
  type QaDoc,
  type QaTopic,
} from "../../shared/qa-contract.ts";
import { QA_IMAGE_SUBMISSIONS_METADATA_KEY, qaImageSubmissionRecordSchema, readQaImageSubmissions } from "../../server/qa/image-submissions.ts";

/**
 * R191 → v0.8.12 Rule A (red baseline before production implementation):
 * "send means done — panel leaves, capsule zeroes", with untouched default-checked cards honestly closed as
 * superseded/answered_by_followup inside the SAME submit_batch transaction (never fake selectedIds/submitted blocks).
 */

const NOW0 = 2_500_000_000_000;
const TTL = 600_000;
const OUTBOX_KEY = "session-workbench-qa-outbox";
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function pngImage(n: number) {
  const data = Buffer.concat([PNG_MAGIC, Buffer.from(`v0812-rule-a-image-${n}`)]).toString("base64");
  return { data, mimeType: "image/png" as const };
}

function card(id: string, over: Partial<StoredChoiceCard> & { title?: string } = {}): StoredChoiceCard {
  return {
    cardId: id, inputKey: `v0812-${id}`, title: over.title ?? `卡片 ${id}`, hint: "请确认", mode: "single", allowNote: true,
    groups: [], items: [{ id: "opt-a", label: "方案 A" }, { id: "opt-b", label: "默认推荐方案 B", defaultChecked: true }],
    actions: [{ id: "confirm", label: "确认", kind: "primary", submitsSelections: true }],
    createdAt: NOW0, expiresAt: NOW0 + TTL, submission: null, resolved: null, ...over,
  } as StoredChoiceCard;
}

function topic(seq: number, over: Partial<QaTopic> = {}): QaTopic {
  return {
    topicId: `qa-${seq}`, seq, entrySeq: seq, title: over.title ?? `事项 ${seq}`, createdAt: NOW0 + seq, updatedAt: NOW0 + seq * 10,
    settledAt: null, revision: 1, unreadAssistant: false, awaiting: null, turnCount: 1, turnIds: [`t-${seq}`],
    lastAssistantTurnId: `t-${seq}`, cardBindings: [], ...over,
  } as QaTopic;
}

function seed(
  h: Awaited<ReturnType<typeof createQaHarness>>,
  topics: QaTopic[],
  cards: StoredChoiceCard[],
  opts: { readUpToSeq?: number } = {},
) {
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

function stateOf(h: Awaited<ReturnType<typeof createQaHarness>>) {
  const meta = h.paseo.metadataOf("a1") as Record<string, any>;
  const projection = parseQaStoredProjection(meta[QA_TOPICS_METADATA_KEY], meta[QA_STATE_METADATA_KEY], "a1", meta[OUTBOX_KEY]);
  return {
    meta,
    qa: projection?.qa as QaDoc,
    choices: structuredClone(meta[CHOICES_METADATA_KEY] as ChoicesDoc),
    ledger: readQaImageSubmissions(meta, "a1"),
  };
}

async function waitForSendCount(h: Awaited<ReturnType<typeof createQaHarness>>, expected: number, timeoutMs = 1500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (h.paseo.calls.send.length >= expected) return;
    await sleep(5);
  }
  throw new Error(`waitForSendCount timeout: expected ${expected}, got ${h.paseo.calls.send.length}`);
}

function assertReviewZero(qa: QaDoc, label: string) {
  assert.equal(qa.review.pendingCount, 0, `${label}: pendingCount=0`);
  assert.equal(qa.review.unreadCount, 0, `${label}: unreadCount=0`);
  assert.equal(qa.review.actionableCount, 0, `${label}: actionableCount=0`);
  assert.equal(qa.review.earliestExpiresAt, null, `${label}: earliestExpiresAt=null`);
  assert.deepEqual(qa.review.items, [], `${label}: review.items=[]`);
}

test("V0812-RA-S0 schema: supersedeCardIds 可选且严格校验（旧客户端缺省不变；重复/与 cards 重叠/非法 id 拒绝）", async () => {
  const base = { agentId: "a1", action: "submit_batch", cards: [], text: "追问" };
  assert.equal(qaSubmitBatchInputSchema.safeParse(base).success, true, "旧客户端省略 supersedeCardIds 仍合法");
  assert.equal(qaSubmitBatchInputSchema.safeParse({ ...base, supersedeCardIds: ["c-1", "c-2"] }).success, true, "新字段合法");
  assert.equal(qaSubmitBatchInputSchema.safeParse({ ...base, supersedeCardIds: ["c-1", "c-1"] }).success, false, "重复 id 拒绝");
  assert.equal(qaSubmitBatchInputSchema.safeParse({ ...base, supersedeCardIds: ["Invalid ID"] }).success, false, "非法 id 拒绝");
  assert.equal(
    qaSubmitBatchInputSchema.safeParse({
      ...base,
      cards: [{ cardId: "c-1", actionId: "confirm", selectedIds: ["opt-a"] }],
      supersedeCardIds: ["c-1"],
    }).success,
    false,
    "同一张卡不可既提交又 supersede",
  );
});

test("V0812-RA-S1 分支1：空底栏提交默认勾选卡 → 正常选中项送达、pending/actionable=0", async () => {
  let now = NOW0;
  const h = await createQaHarness({ now: () => now });
  try {
    seed(h, [topic(1, {
      unreadAssistant: true, awaiting: { cardIds: ["c-1"], expiresAt: NOW0 + TTL },
      cardBindings: [{ cardId: "c-1", callId: "call-1", turnId: "t-1", attachedAt: NOW0 }],
    })], [card("c-1")]);
    now += 100;
    const res: any = await h.callControl({ agentId: "a1", action: "submit_batch", cards: [{ cardId: "c-1", actionId: "confirm", selectedIds: ["opt-b"] }] });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.remainingActionable, 0);
    await waitForSendCount(h, 1);
    const sent: any = h.paseo.calls.send[0];
    assert.ok(sent.text.includes("<session-workbench-choices submitted>"));
    assert.ok(sent.text.includes("\"selectedIds\":[\"opt-b\"]"));
    const after = stateOf(h);
    assert.ok(after.choices.cards["c-1"]!.submission?.delivery === "sent" || after.choices.cards["c-1"]!.submission?.delivery === "queued", "已受理（同步假宿主可能已 sent）");
    assert.equal(after.choices.cards["c-1"]!.submission?.sendFailed, false);
    assert.deepEqual(after.choices.cards["c-1"]!.submission?.selectedIds, ["opt-b"]);
    assert.equal(after.qa.topics["qa-1"]!.awaiting, null);
    assert.equal(after.qa.topics["qa-1"]!.unreadAssistant, false);
    assert.ok(after.qa.topics["qa-1"]!.settledAt !== null);
    assertReviewZero(after.qa, "scenario1");
  } finally { await h.dispose(); }
});

test("V0812-RA-S2 分支2：触碰卡 A + 追问文字 + 图片 → 同一消息提交 A 与图文；未触碰卡 B 原子 superseded，绝不发送伪造 B 选择块", async () => {
  let now = NOW0;
  const h = await createQaHarness({ now: () => now });
  try {
    const img = pngImage(2);
    seed(h, [
      topic(1, { unreadAssistant: true, title: "纯问答未读也在本屏" }),
      topic(2, {
        unreadAssistant: true, title: "两卡同话题",
        awaiting: { cardIds: ["c-1", "c-2"], expiresAt: NOW0 + TTL },
        cardBindings: [
          { cardId: "c-1", callId: "call-1", turnId: "t-2", attachedAt: NOW0 },
          { cardId: "c-2", callId: "call-2", turnId: "t-2", attachedAt: NOW0 },
        ],
      }),
    ], [
      card("c-1", { title: "已触碰卡 A", mode: "multi", items: [{ id: "opt-a", label: "方案 A", defaultChecked: true }, { id: "opt-b", label: "方案 B" }] }),
      card("c-2", { title: "未触碰默认卡 B" }),
    ]);
    now += 100;
    const res: any = await h.callControl({
      agentId: "a1", action: "submit_batch",
      cards: [{ cardId: "c-1", actionId: "confirm", selectedIds: ["opt-b"], note: "改选 B" }],
      text: "顺带看图说明", images: [img], submissionId: "qisv0812scenario20001",
      consumeUnreadUpToSeq: 1, supersedeCardIds: ["c-2"],
    });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.delivery, "sent", "带图卡片走真实同步直发成功回执");
    assert.equal(res.remainingActionable, 0);
    await waitForSendCount(h, 1);
    const sent: any = h.paseo.calls.send[0];
    const fences = sent.text.match(/<session-workbench-choices submitted>/g) ?? [];
    assert.equal(fences.length, 1, "只发送用户显式触碰的 c-1 一个选择块");
    assert.ok(sent.text.includes("\"cardId\":\"c-1\""), "包含 c-1 选择");
    assert.ok(sent.text.includes("\"selectedIds\":[\"opt-b\"]"), "包含用户改选后的 opt-b");
    assert.equal(sent.text.includes("\"cardId\":\"c-2\""), false, "绝不能为未触碰 c-2 伪造 submitted 选择块");
    assert.equal(sent.text.includes("默认推荐方案 B"), false);
    assert.ok(sent.text.includes("顺带看图说明"), "追问文字随同到达");
    assert.deepEqual(sent.images, [{ data: img.data, mimeType: "image/png" }], "图片随同到达");
    const after = stateOf(h);
    assert.equal(after.choices.cards["c-1"]!.submission?.delivery, "sent");
    assert.deepEqual(after.choices.cards["c-1"]!.submission?.selectedIds, ["opt-b"]);
    const c2 = after.choices.cards["c-2"]!;
    assert.equal(c2.submission, null, "c-2 从未被提交任何选项");
    assert.equal(c2.resolved?.reason, "superseded", "c-2 原子收口为 superseded 终态");
    assert.equal(after.qa.topics["qa-1"]!.unreadAssistant, false);
    assert.equal(after.qa.topics["qa-2"]!.awaiting, null);
    assert.equal(after.qa.topics["qa-2"]!.unreadAssistant, false);
    assert.ok(after.qa.topics["qa-2"]!.settledAt !== null);
    assertReviewZero(after.qa, "scenario2");
  } finally { await h.dispose(); }
});

test("V0812-RA-S3 分支3：从未触碰的默认卡+未填必填卡 + 纯文字追问 → 文字真实送达、零伪造 selectedIds、两卡原子 superseded、actionable=0；失败可回翻重试", async () => {
  let now = NOW0;
  const h = await createQaHarness({ now: () => now });
  try {
    seed(h, [
      topic(1, {
        unreadAssistant: true, title: "默认勾选卡绝不能被吐槽消息误提交",
        awaiting: { cardIds: ["c-1", "c-2"], expiresAt: NOW0 + TTL },
        cardBindings: [
          { cardId: "c-1", callId: "call-1", turnId: "t-1", attachedAt: NOW0 },
          { cardId: "c-2", callId: "call-2", turnId: "t-1", attachedAt: NOW0 },
        ],
      }),
    ], [
      card("c-1", { title: "默认勾选 bug 已修复？" }),
      card("c-2", { title: "必填文字卡", mode: "text", allowNote: true, noteRequired: true, items: [], actions: [{ id: "submit", label: "提交回答", kind: "primary", submitsSelections: true }] }),
    ]);
    // 第一次投递确定性失败：卡片必须回翻为待确认（绝不丢失），且无伪造提交记录。
    now += 100;
    h.paseo.failNextSend("宿主确定性拒绝");
    const accepted: any = await h.callControl({
      agentId: "a1", action: "submit_batch", cards: [], text: "这个 bug 其实是这样：我点了发送后底栏被键盘盖住了",
      consumeUnreadUpToSeq: 1, supersedeCardIds: ["c-1", "c-2"],
    });
    assert.equal(accepted.ok, true, JSON.stringify(accepted));
    assert.equal(accepted.delivery, "queued");
    let failed: ReturnType<typeof stateOf> | null = null;
    for (let i = 0; i < 200; i += 1) {
      const probe = stateOf(h);
      if (probe.qa.topics["qa-1"]!.awaiting?.cardIds.includes("c-1")) { failed = probe; break; }
      await sleep(10);
    }
    assert.ok(failed, "确定性失败后主题 awaiting 必须回翻");
    assert.equal(failed!.choices.cards["c-1"]!.resolved ?? null, null, "失败后未触碰 c-1 回到待确认而非终态");
    assert.equal(failed!.choices.cards["c-2"]!.resolved ?? null, null, "失败后未填必填 c-2 回到待确认");
    assert.equal(failed!.choices.cards["c-1"]!.submission, null);
    assert.equal(failed!.choices.cards["c-2"]!.submission, null);
    assert.equal(failed!.qa.topics["qa-1"]!.unreadAssistant, true, "失败后未读恢复");
    assert.ok(failed!.qa.review.actionableCount >= 1);
    assert.equal(failed!.qa.review.pendingCount, 1);
    assert.ok(failed!.ledger.submissions.length === 0, "纯文字不写带图账本");

    // 重试成功：同一追问真实送达；两卡原子收口；计数全归零。
    now += 100;
    const retry: any = await h.callControl({
      agentId: "a1", action: "submit_batch", cards: [], text: "这个 bug 其实是这样：我点了发送后底栏被键盘盖住了",
      consumeUnreadUpToSeq: 1, supersedeCardIds: ["c-1", "c-2"],
    });
    assert.equal(retry.ok, true, JSON.stringify(retry));
    assert.equal(retry.delivery, "queued");
    assert.equal(retry.remainingActionable, 0, "回执 remainingActionable 立即为 0");
    await waitForSendCount(h, 2);
    const sent: any = h.paseo.calls.send[h.paseo.calls.send.length - 1];
    assert.equal(sent.text, "这个 bug 其实是这样：我点了发送后底栏被键盘盖住了", "只真实送达用户原文");
    assert.equal(sent.text.includes("<session-workbench-choices"), false, "绝不发送伪造的 <session-workbench-choices submitted>");
    assert.equal(sent.text.includes("opt-b"), false);
    const after = stateOf(h);
    for (const id of ["c-1", "c-2"]) {
      const c = after.choices.cards[id]!;
      assert.equal(c.submission, null, `${id}: 不伪造 submission/selectedIds`);
      assert.equal(c.resolved?.reason, "superseded", `${id}: 原子收口 superseded`);
    }
    assert.equal(after.qa.topics["qa-1"]!.awaiting, null);
    assert.equal(after.qa.topics["qa-1"]!.unreadAssistant, false);
    assert.ok(after.qa.topics["qa-1"]!.settledAt !== null);
    assert.equal(after.qa.review.pendingCount, 0);
    assert.equal(after.qa.review.unreadCount, 0);
    assert.equal(after.qa.review.actionableCount, 0);
    assert.deepEqual(after.qa.review.items, []);
    const outbox = after.meta[QA_STATE_METADATA_KEY]?.outbox ?? after.meta[OUTBOX_KEY];
    assert.ok(outbox && Array.isArray(outbox.jobs));
    assert.deepEqual(outbox.jobs[outbox.jobs.length - 1].supersededCardIds?.slice().sort(), ["c-1", "c-2"], "任务记录 supersededCardIds 以便失败回翻/迟到成功收敛");
  } finally { await h.dispose(); }
});

test("V0812-RA-S4 分支3 纯图片+未触碰默认卡：图片真实送达、卡原子 superseded、ledger 区分 requested 与 resolved 实际收口、actionable=0", async () => {
  let now = NOW0;
  const h = await createQaHarness({ now: () => now });
  try {
    const img = pngImage(4);
    seed(h, [topic(1, {
      unreadAssistant: true, title: "纯图追问收口默认卡",
      awaiting: { cardIds: ["c-1"], expiresAt: NOW0 + TTL },
      cardBindings: [{ cardId: "c-1", callId: "call-1", turnId: "t-1", attachedAt: NOW0 }],
    })], [card("c-1", { title: "未触碰默认卡" })]);
    now += 100;
    const res: any = await h.callControl({
      agentId: "a1", action: "submit_batch", cards: [], text: "看这张报错截图，先别确认修复",
      images: [img], submissionId: "qisv0812scenario40001", supersedeCardIds: ["c-1"],
    });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.delivery, "sent");
    assert.equal(res.remainingActionable, 0);
    await waitForSendCount(h, 1);
    const sent: any = h.paseo.calls.send[0];
    assert.equal(sent.text, "看这张报错截图，先别确认修复", "带图消息正文仅用户原文，不含选择围栏");
    assert.equal(sent.text.includes("<session-workbench-choices"), false);
    assert.deepEqual(sent.images, [{ data: img.data, mimeType: "image/png" }]);
    const after = stateOf(h);
    assert.equal(after.choices.cards["c-1"]!.submission, null);
    assert.equal(after.choices.cards["c-1"]!.resolved?.reason, "superseded");
    const record = after.ledger.submissions.find(item => item.submissionId === "qisv0812scenario40001");
    assert.ok(record && record.status === "sent");
    assert.deepEqual((record as any).requestedSupersedeCardIds, ["c-1"], "账本 requested 审计候选");
    assert.deepEqual((record as any).resolvedSupersededCardIds, ["c-1"], "账本 resolved 记录实际收口事实供冷重启/迟到成功使用");
    assert.equal((record as any).supersedeCardIds, undefined, "不再写含义含糊的请求全集字段");
    assert.equal(after.qa.topics["qa-1"]!.awaiting, null);
    assert.equal(after.qa.topics["qa-1"]!.unreadAssistant, false);
    assert.ok(after.qa.topics["qa-1"]!.settledAt !== null);
    assertReviewZero(after.qa, "scenario4");
    const serialized = JSON.stringify(after.meta);
    assert.equal(serialized.includes(img.data), false, "metadata 永不落图片字节");
    assert.equal(serialized.includes(img.data.slice(0, 32)), false);
    assert.equal(serialized.includes("data:image"), false);
  } finally { await h.dispose(); }
});

test("V0812-RA-S5 旧版未接管 legacy 卡片：随追问原子收口为 answered_in_chat；choices resolve RPC 同样可用且幂等", async () => {
  let now = NOW0;
  const h = await createQaHarness({ now: () => now });
  try {
    seed(h, [topic(1, { unreadAssistant: true, title: "纯未读 + legacy 卡" })], [
      card("c-51", { title: "旧版默认卡 1" }),
      card("c-52", { title: "旧版默认卡 2" }),
    ]);
    now += 100;
    const res: any = await h.callControl({
      agentId: "a1", action: "submit_batch", cards: [], text: "只追问，legacy 卡请按已回答收口",
      consumeUnreadUpToSeq: 1, supersedeCardIds: ["c-51"],
    });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.remainingActionable, 0);
    await waitForSendCount(h, 1);
    let after = stateOf(h);
    assert.equal(after.choices.cards["c-51"]!.submission, null);
    assert.equal(after.choices.cards["c-51"]!.resolved?.reason, "answered_in_chat", "未绑定 v3 的旧卡按 legacy 口径 answered_in_chat");
    assert.equal(after.qa.topics["qa-1"]!.unreadAssistant, false);
    assertReviewZero(after.qa, "legacy supersede");

    const resolved: any = await h.choices.control(
      { agentId: "a1", action: "resolve", cardId: "c-52", reason: "answered_in_chat" },
      { paseo: h.paseo.api } as any,
    );
    assert.equal(resolved.card?.state, "resolved", `choices.control resolve 必须返回已解决卡视图: ${JSON.stringify(resolved)}`);
    after = stateOf(h);
    assert.equal(after.choices.cards["c-52"]!.resolved?.reason, "answered_in_chat");
    assert.equal(after.choices.cards["c-52"]!.submission, null);
    const again: any = await h.choices.control(
      { agentId: "a1", action: "resolve", cardId: "c-52", reason: "answered_in_chat" },
      { paseo: h.paseo.api } as any,
    );
    assert.equal(again.card?.state, "resolved");
    assert.equal(h.paseo.calls.send.length, 1, "resolve 幂等零重发");
  } finally { await h.dispose(); }
});

const outboxOf = (h: Awaited<ReturnType<typeof createQaHarness>>) => {
  const meta = h.paseo.metadataOf("a1") as Record<string, any>;
  return meta[QA_STATE_METADATA_KEY]?.outbox ?? meta[OUTBOX_KEY] ?? null;
};

async function waitUntil(predicate: () => boolean, label: string, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(4);
  }
  throw new Error(`waitUntil timeout: ${label}`);
}

test("V0812-RA-S6 F-01 迟到成功不得抹掉之后明确提交又失败的卡：旧失败任务迟到仅收敛本次真正可收口的兄弟卡，较新失败尝试保持 send_failed 且主题仍 actionable", async () => {
  let now = NOW0;
  const h = await createQaHarness({ now: () => now, queueSendTimeoutMs: 40, queueRetryDelaysMs: [] });
  try {
    seed(h, [topic(1, {
      unreadAssistant: true, title: "旧失败迟到 × 新明确提交失败",
      awaiting: { cardIds: ["c-1", "c-2"], expiresAt: NOW0 + TTL },
      cardBindings: [
        { cardId: "c-1", callId: "call-1", turnId: "t-1", attachedAt: NOW0, roundSeq: 1 },
        { cardId: "c-2", callId: "call-2", turnId: "t-1", attachedAt: NOW0, roundSeq: 1 },
      ],
    })], [card("c-1"), card("c-2")]);
    now += 100;
    let releaseOld: (() => void) | undefined;
    let call = 0;
    h.paseo.setSendImpl(() => {
      call += 1;
      if (call === 1) return new Promise<void>((resolve) => { releaseOld = resolve; });
      return Promise.reject(new Error("host rejected newer explicit card submit"));
    });
    const old = await h.callControl({ agentId: "a1", action: "submit_batch", cards: [], text: "旧追问，传输悬挂迟到成功", supersedeCardIds: ["c-1", "c-2"] });
    assert.equal(old.ok, true, JSON.stringify(old));
    assert.equal(old.delivery, "queued");
    await waitUntil(() => outboxOf(h)?.jobs?.find((j: any) => j.jobId === "qj-1")?.status === "failed", "qj-1 terminal failed rollback");
    let probe = stateOf(h);
    assert.deepEqual(probe.qa.topics["qa-1"]!.awaiting?.cardIds, ["c-1", "c-2"], "旧任务失败先回翻两卡");
    assert.equal(probe.choices.cards["c-1"]!.resolved ?? null, null);
    assert.equal(probe.choices.cards["c-2"]!.resolved ?? null, null);

    now += 100;
    const newer = await h.callControl({ agentId: "a1", action: "submit_batch", cards: [{ cardId: "c-1", actionId: "confirm", selectedIds: ["opt-a"] }] });
    assert.equal(newer.ok, true, JSON.stringify(newer));
    assert.equal(newer.delivery, "queued");
    await waitUntil(() => outboxOf(h)?.jobs?.find((j: any) => j.jobId === "qj-2")?.status === "failed"
      && stateOf(h).choices.cards["c-1"]!.submission?.delivery === "failed", "newer explicit c-1 submit deterministically failed");
    probe = stateOf(h);
    assert.equal(probe.choices.cards["c-1"]!.submission?.sendFailed, true);
    assert.deepEqual(probe.choices.cards["c-1"]!.submission?.selectedIds, ["opt-a"]);
    assert.deepEqual(probe.qa.topics["qa-1"]!.awaiting?.cardIds, ["c-1", "c-2"], "新提交失败后 c-1 失败态与 c-2 待确认均保留");
    const failedMessageId = probe.choices.cards["c-1"]!.submission!.messageId;
    const failedActionable = probe.qa.review.actionableCount;
    assert.equal(failedActionable, 1, "失败后主题仍 actionable");

    now += 100;
    releaseOld?.();
    await waitUntil(() => outboxOf(h)?.jobs?.find((j: any) => j.jobId === "qj-1")?.status === "sent", "old transport late success converges qj-1 sent");
    const after = stateOf(h);
    const c1 = after.choices.cards["c-1"]!;
    assert.equal(c1.submission?.delivery, "failed", "旧迟到成功绝不覆盖 c-1 之后较新的明确提交");
    assert.equal(c1.submission?.sendFailed, true);
    assert.equal(c1.submission?.messageId, failedMessageId);
    assert.deepEqual(c1.submission?.selectedIds, ["opt-a"]);
    assert.equal(c1.resolved ?? null, null, "带失败 submission 的 c-1 不会被旧任务伪造成 superseded");
    assert.equal(after.choices.cards["c-2"]!.resolved?.reason, "superseded", "同旧任务且仍无 submission 的 c-2 可诚实收敛");
    assert.deepEqual(after.qa.topics["qa-1"]!.awaiting?.cardIds, ["c-1"], "QA 主题必须保留较新的失败卡 c-1");
    assert.equal(after.qa.review.pendingCount, 1, "胶囊/侧栏待确认不得被旧迟到成功清零");
    assert.equal(after.qa.review.actionableCount, 1);
    assert.equal(h.paseo.calls.send.length, 2, "旧迟到成功绝不重发或改写新尝试");
    await h.dispose();
  } catch (error) {
    await h.dispose().catch(() => {});
    throw error;
  }
});

test("V0812-RA-S7 F-02 纯图片追问不得用请求全集吞掉 send_failed 显式回答：仅实际 resolvedIds 收口，失败卡保持 awaiting/失败态，账本区分 requested/resolved", async () => {
  let now = NOW0;
  const h = await createQaHarness({ now: () => now });
  try {
    const img = pngImage(7);
    seed(h, [topic(1, {
      unreadAssistant: true, title: "失败卡 + 未触碰默认卡",
      awaiting: { cardIds: ["c-1", "c-2"], expiresAt: NOW0 + TTL },
      cardBindings: [
        { cardId: "c-1", callId: "call-1", turnId: "t-1", attachedAt: NOW0, roundSeq: 1 },
        { cardId: "c-2", callId: "call-2", turnId: "t-1", attachedAt: NOW0, roundSeq: 1 },
      ],
    })], [card("c-1"), card("c-2")]);
    now += 100;
    h.paseo.failNextSend("c-1 explicit submit rejected");
    const first: any = await h.callControl({ agentId: "a1", action: "submit_batch", cards: [{ cardId: "c-1", actionId: "confirm", selectedIds: ["opt-a"] }] });
    assert.equal(first.ok, true, JSON.stringify(first));
    await waitUntil(() => stateOf(h).choices.cards["c-1"]!.submission?.delivery === "failed" && stateOf(h).choices.cards["c-1"]!.submission?.sendFailed === true, "c-1 send_failed rollback");
    now += 100;
    const res: any = await h.callControl({
      agentId: "a1", action: "submit_batch", cards: [], text: "只看图追问，不替你重试失败的回答",
      images: [img], submissionId: "qisv0812scenario70001", supersedeCardIds: ["c-1", "c-2"],
    });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.delivery, "sent");
    assert.equal(res.remainingActionable, 1, "仍有失败卡 c-1 待用户处理");
    assert.deepEqual(res.resolvedSupersededCardIds, ["c-2"], "回执只报告本次实际收口的卡");
    await waitForSendCount(h, 2);
    const sent: any = h.paseo.calls.send[h.paseo.calls.send.length - 1];
    assert.equal(sent.text, "只看图追问，不替你重试失败的回答");
    assert.equal(sent.images?.length, 1);
    const after = stateOf(h);
    const c1 = after.choices.cards["c-1"]!;
    assert.equal(c1.submission?.delivery, "failed", "显式回答的失败提交完整保留");
    assert.equal(c1.submission?.sendFailed, true);
    assert.deepEqual(c1.submission?.selectedIds, ["opt-a"]);
    assert.equal(c1.resolved ?? null, null, "禁止写入 superseded 终态");
    assert.equal(after.choices.cards["c-2"]!.submission, null);
    assert.equal(after.choices.cards["c-2"]!.resolved?.reason, "superseded", "未触碰且无 submission 的 c-2 才可收口");
    assert.deepEqual(after.qa.topics["qa-1"]!.awaiting?.cardIds, ["c-1"], "QA 主题 awaiting 仅剩失败卡");
    assert.equal(after.qa.review.pendingCount, 1);
    assert.equal(after.qa.review.actionableCount, 1);
    const record: any = after.ledger.submissions.find(item => item.submissionId === "qisv0812scenario70001");
    assert.ok(record && record.status === "sent");
    assert.deepEqual(record.requestedSupersedeCardIds, ["c-1", "c-2"], "账本保留 requested 仅作审计");
    assert.deepEqual(record.resolvedSupersededCardIds, ["c-2"], "账本 resolved 只记录真正收口事实");
    assert.equal(record.supersedeCardIds, undefined, "不再用含糊的 supersedeCardIds 把请求全集冒充已收口");
    await h.dispose();
  } catch (error) {
    await h.dispose().catch(() => {});
    throw error;
  }
});

test("V0812-RA-S8 F-02 卡片+图片成功同样只用实际 resolvedIds：提交 c-2 与图片，同时请求 supersede 失败卡 c-1 和未触碰 c-3，只收口 c-3", async () => {
  let now = NOW0;
  const h = await createQaHarness({ now: () => now });
  try {
    const img = pngImage(8);
    seed(h, [topic(1, {
      unreadAssistant: true, title: "卡+图 + 失败卡 + 未触碰卡",
      awaiting: { cardIds: ["c-1", "c-2", "c-3"], expiresAt: NOW0 + TTL },
      cardBindings: [
        { cardId: "c-1", callId: "call-1", turnId: "t-1", attachedAt: NOW0, roundSeq: 1 },
        { cardId: "c-2", callId: "call-2", turnId: "t-1", attachedAt: NOW0, roundSeq: 1 },
        { cardId: "c-3", callId: "call-3", turnId: "t-1", attachedAt: NOW0, roundSeq: 1 },
      ],
    })], [card("c-1"), card("c-2"), card("c-3")]);
    now += 100;
    h.paseo.failNextSend("c-1 rejected");
    const first: any = await h.callControl({ agentId: "a1", action: "submit_batch", cards: [{ cardId: "c-1", actionId: "confirm", selectedIds: ["opt-a"] }] });
    assert.equal(first.ok, true, JSON.stringify(first));
    await waitUntil(() => stateOf(h).choices.cards["c-1"]!.submission?.delivery === "failed", "c-1 failed");
    now += 100;
    const res: any = await h.callControl({
      agentId: "a1", action: "submit_batch",
      cards: [{ cardId: "c-2", actionId: "confirm", selectedIds: ["opt-a"], note: "用户改选 A" }],
      text: "附带截图说明", images: [img], submissionId: "qisv0812scenario80001", supersedeCardIds: ["c-1", "c-3"],
    });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.delivery, "sent");
    assert.equal(res.remainingActionable, 1);
    assert.deepEqual(res.resolvedSupersededCardIds, ["c-3"]);
    await waitForSendCount(h, 2);
    const sent: any = h.paseo.calls.send[h.paseo.calls.send.length - 1];
    assert.equal((sent.text.match(/<session-workbench-choices submitted>/g) ?? []).length, 1);
    assert.ok(sent.text.includes('"cardId":"c-2"'));
    assert.ok(sent.text.includes('"selectedIds":["opt-a"]'));
    assert.equal(sent.text.includes('"cardId":"c-1"'), false);
    assert.equal(sent.text.includes('"cardId":"c-3"'), false);
    assert.equal(sent.images?.length, 1);
    const after = stateOf(h);
    assert.equal(after.choices.cards["c-2"]!.submission?.delivery, "sent");
    assert.deepEqual(after.choices.cards["c-2"]!.submission?.selectedIds, ["opt-a"]);
    assert.equal(after.choices.cards["c-1"]!.submission?.delivery, "failed", "失败卡 c-1 不得被卡+图成功吞掉");
    assert.equal(after.choices.cards["c-1"]!.submission?.sendFailed, true);
    assert.equal(after.choices.cards["c-1"]!.resolved ?? null, null);
    assert.equal(after.choices.cards["c-3"]!.submission, null);
    assert.equal(after.choices.cards["c-3"]!.resolved?.reason, "superseded");
    assert.deepEqual(after.qa.topics["qa-1"]!.awaiting?.cardIds, ["c-1"]);
    assert.equal(after.qa.review.pendingCount, 1);
    assert.equal(after.qa.review.actionableCount, 1);
    const record: any = after.ledger.submissions.find(item => item.submissionId === "qisv0812scenario80001");
    assert.ok(record && record.status === "sent");
    assert.deepEqual(record.requestedSupersedeCardIds, ["c-1", "c-3"]);
    assert.deepEqual(record.resolvedSupersededCardIds, ["c-3"]);
    await h.dispose();
  } catch (error) {
    await h.dispose().catch(() => {});
    throw error;
  }
});

test("V0812-RA-S9 F-05 容量与界面真实可持有卡数同源：supersede 输入/任务/主题效果/账本均取同一常量且覆盖上限，24 张合法默认卡纯追问不再 INVALID_INPUT", async () => {
  const contract: any = await import("../../shared/qa-contract.ts");
  const maxCards = contract.QA_MAX_CARDS_PER_BATCH;
  assert.equal(maxCards, contract.QA_LIMITS.maxActiveTopics * contract.QA_LIMITS.maxAwaitingCardsPerTopic, "统一常量必须等于界面最大活跃主题×每主题可持有待确认卡数");
  assert.ok(maxCards >= 24, `真实界面可持有至少 24 张，当前统一上限=${maxCards}`);
  const ids = Array.from({ length: maxCards }, (_, i) => `c-${i + 1}`);
  const base = { agentId: "a1", action: "submit_batch", cards: [], text: "满屏默认卡只追问", supersedeCardIds: ids };
  assert.equal(qaSubmitBatchInputSchema.safeParse(base).success, true, `输入 schema 必须接受界面可持有的 ${maxCards} 张`);
  assert.equal(qaSubmitBatchInputSchema.safeParse({ ...base, supersedeCardIds: [...ids, `c-${maxCards + 1}`] }).success, false, "超过统一上限才拒绝");
  const effect = { topicId: "qa-1", previousWatermark: 0, appliedWatermark: 0, previousUnreadAssistant: false, previousSettledAt: null, previousAwaitingCardIds: [], submittedCardIds: [], supersededCardIds: ids };
  assert.equal(qaOutboxTopicEffectSchema.safeParse(effect).success, true, "主题效果 schema 同源上限");
  const job = { jobId: "qj-1", order: 1, kind: "text", messageId: "m1", queuedPayloadText: "满屏默认卡只追问", createdAt: NOW0, submittedAt: NOW0, status: "queued", attempts: 0, cardIds: [], supersededCardIds: ids, topicEffects: [] };
  assert.equal(qaOutboxJobSchema.safeParse(job).success, true, "持久 outbox job schema 同源上限");
  const record = { submissionId: "qisv0812scenario90001", messageId: "m1", contentHash: "a".repeat(64), kind: "image", status: "pending", createdAt: NOW0, updatedAt: NOW0, submittedAt: NOW0, requestedSupersedeCardIds: ids, resolvedSupersededCardIds: ids };
  assert.equal(qaImageSubmissionRecordSchema.safeParse(record).success, true, "带图账本 schema 同源上限");

  let now = NOW0;
  const h = await createQaHarness({ now: () => now });
  try {
    const topics: QaTopic[] = [];
    const cards: StoredChoiceCard[] = [];
    for (let t = 1; t <= 3; t += 1) {
      const topicIds = Array.from({ length: 8 }, (_, i) => `c-${(t - 1) * 8 + i + 1}`);
      const topicCards = topicIds.map(id => card(id, { title: `默认卡 ${id}` }));
      cards.push(...topicCards);
      topics.push(topic(t, {
        unreadAssistant: true, awaiting: { cardIds: topicIds, expiresAt: NOW0 + TTL }, cardBindings: topicIds.map(id => ({ cardId: id, callId: `call-${id}`, turnId: `t-${t}`, attachedAt: NOW0 })),
      }));
      void topicCards;
    }
    const seeded = seed(h, topics, cards);
    const publicFixture = structuredClone(seeded.doc) as any;
    for (const t of Object.values(publicFixture.topics) as any[]) delete t.entrySeq;
    const parsedQa = (await import("../../shared/qa-contract.ts")).qaDocSchema.safeParse(publicFixture);
    assert.equal(parsedQa.success, true, `3×8=24 张都是合法会话: ${parsedQa.success ? "" : JSON.stringify(parsedQa.error.issues.slice(0, 6))}`);
    assert.equal(seeded.doc.review.pendingCount, 3);
    now += 100;
    const allIds = cards.map(c => c.cardId);
    const res: any = await h.callControl({ agentId: "a1", action: "submit_batch", cards: [], text: "整屏只追问一句，24 张默认卡不伪造提交", supersedeCardIds: allIds });
    assert.equal(res.ok, true, `24 张合法默认卡的追问必须被受理而不是 INVALID_INPUT: ${JSON.stringify(res)}`);
    assert.equal(res.delivery, "queued");
    assert.equal(res.remainingActionable, 0);
    assert.deepEqual(res.resolvedSupersededCardIds, allIds, "回执列出全部 24 张实际收口卡");
    await waitForSendCount(h, 1);
    assert.equal((h.paseo.calls.send[0] as any).text, "整屏只追问一句，24 张默认卡不伪造提交");
    const after = stateOf(h);
    for (const id of allIds) {
      assert.equal(after.choices.cards[id]!.submission, null, `${id} 不伪造 submission`);
      assert.equal(after.choices.cards[id]!.resolved?.reason, "superseded", `${id} 原子 superseded`);
    }
    assertReviewZero(after.qa, "24-card capacity");
    await h.dispose();
  } catch (error) {
    await h.dispose().catch(() => {});
    throw error;
  }
});
