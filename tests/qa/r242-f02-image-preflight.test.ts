import { test } from "node:test";
import assert from "node:assert/strict";
import { createQaHarness } from "./helpers.ts";
import { CHOICES_METADATA_KEY, type ChoicesDoc, type StoredChoiceCard } from "../../shared/choices.ts";
import { QA_TOPICS_METADATA_KEY, deriveReview, type QaDoc, type QaTopic } from "../../shared/qa-contract.ts";
import { QA_IMAGE_SUBMISSIONS_METADATA_KEY } from "../../server/qa/image-submissions.ts";

/**
 * R2 F-02（必修）：带图卡片提交在预留 image-submissions 账本之前，必须先复用 ChoiceService 导出的
 * 单一纯输入校验辅助对全部待提交卡片做确定性预检。任何确定性校验失败都必须：
 *  - 直接返回失败（与无图路径一致 INVALID_ARGUMENT + 原始校验文案），
 *  - 零 metadata 写入（整个 metadata 逐字节不变、尤其不得出现 session-workbench-qa-image-submissions 账本），
 *  - 零外发。
 * 合法 allowNote!==false 零勾选 + 非空 note 带图提交仍完整走带图发送并成功。
 */

const NOW0 = 2_480_000_000_000;
const TTL = 3_600_000;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function png(n: number): { data: string; mimeType: "image/png" } {
  return { data: Buffer.concat([PNG_MAGIC, Buffer.from(`r2-f02-valid-png-${n}`)]).toString("base64"), mimeType: "image/png" };
}

function card(id: string, mode: "single" | "multi", allowNote: boolean): StoredChoiceCard {
  return {
    cardId: id, inputKey: `r2-f02-${id}`, title: `带图预检 ${id}`, hint: "请确认", mode, allowNote,
    groups: [], items: [{ id: "opt-a", label: "选项 A" }, { id: "opt-b", label: "选项 B" }],
    actions: [{ id: "confirm", label: "确认并提交", kind: "primary", submitsSelections: true }],
    createdAt: NOW0, expiresAt: NOW0 + TTL, submission: null, resolved: null,
  } as StoredChoiceCard;
}

function seed(h: Awaited<ReturnType<typeof createQaHarness>>, cards: StoredChoiceCard[]): void {
  const at = NOW0 + 1000;
  const topic: QaTopic = {
    topicId: "qa-1", seq: 1, entrySeq: 1, title: "带图提交预检", createdAt: NOW0 + 1, updatedAt: NOW0 + 10,
    settledAt: null, revision: 1, unreadAssistant: true,
    awaiting: { cardIds: cards.map(c => c.cardId), expiresAt: NOW0 + TTL },
    turnCount: 1, turnIds: ["t-1"], lastAssistantTurnId: "t-1",
    cardBindings: cards.map(c => ({ cardId: c.cardId, callId: `call-${c.cardId}`, turnId: "t-1", attachedAt: NOW0 })),
  };
  const doc: QaDoc = {
    version: 1, agentId: "a1", revision: 1, nextSeq: 1, archivedAt: null, updatedAt: at,
    review: { alertRevision: 1, pendingCount: 0, unreadCount: 0, actionableCount: 0, earliestExpiresAt: null, items: [] },
    topics: { "qa-1": topic },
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

async function withHarness<T>(cards: StoredChoiceCard[], fn: (h: Awaited<ReturnType<typeof createQaHarness>>) => Promise<T>): Promise<T> {
  const h = await createQaHarness({ now: () => NOW0 + 2000 });
  try {
    seed(h, cards);
    return await fn(h);
  } finally {
    await h.dispose();
  }
}

function metadataBytes(h: Awaited<ReturnType<typeof createQaHarness>>): string {
  return JSON.stringify(h.paseo.metadataOf("a1"));
}

async function assertDeterministicRejectNoWrite(
  h: Awaited<ReturnType<typeof createQaHarness>>,
  cards: Array<{ cardId: string; actionId: string; selectedIds: string[]; note?: string }>,
  expectedError: RegExp,
  label: string,
): Promise<void> {
  const before = metadataBytes(h);
  const beforeMeta = h.paseo.metadataOf("a1");
  assert.equal(Object.hasOwn(beforeMeta, QA_IMAGE_SUBMISSIONS_METADATA_KEY), false, `${label}: 前置无账本键`);
  const result: any = await h.callControl({ agentId: "a1", action: "submit_batch", cards, images: [png(1)] });
  assert.equal(result.ok, false, `${label}: 必须拒绝，实际 ${JSON.stringify(result)}`);
  assert.equal(result.code, "INVALID_ARGUMENT", `${label}: 与无图路径一致返回确定性校验失败码，实际 ${result.code}/${result.error}`);
  assert.match(String(result.error ?? ""), expectedError, `${label}: 保留单一权威校验文案`);
  assert.equal(h.paseo.calls.send.length, 0, `${label}: 零外发`);
  assert.equal(metadataBytes(h), before, `${label}: metadata 必须逐字节不变（不预留/不标记失败账本、不触碰卡片或 QA）`);
  assert.equal(Object.hasOwn(h.paseo.metadataOf("a1"), QA_IMAGE_SUBMISSIONS_METADATA_KEY), false, `${label}: 绝不写入 image-submissions 账本键`);
}

test("R2 F-02 带合法 PNG：allowNote=false single + selectedIds:[] + 非空 note 硬传绕过必须拒绝且零账本/零 metadata 写入/零外发", async () => {
  await withHarness([card("c-1", "single", false)], async h => {
    await assertDeterministicRejectNoWrite(
      h,
      [{ cardId: "c-1", actionId: "confirm", selectedIds: [], note: "禁备注卡硬塞的补充说明" }],
      /动作 confirm 需要至少勾选一项后再提交/,
      "allowNote=false 零勾选硬传 note",
    );
  });
});

test("R2 F-02 带合法 PNG：allowNote=false multi + 零勾选 + 非空 note 同样零落盘拒绝（不只 single）", async () => {
  await withHarness([card("c-1", "multi", false)], async h => {
    await assertDeterministicRejectNoWrite(
      h,
      [{ cardId: "c-1", actionId: "confirm", selectedIds: [], note: "多选禁备注卡硬塞的补充说明" }],
      /动作 confirm 需要至少勾选一项后再提交/,
      "multi allowNote=false 零勾选硬传 note",
    );
  });
});

test("R2 F-02 带合法 PNG：allowNote=true 双空（零勾选且无 note）仍拦截且零账本/零 metadata 写入/零外发", async () => {
  await withHarness([card("c-1", "single", true)], async h => {
    await assertDeterministicRejectNoWrite(
      h,
      [{ cardId: "c-1", actionId: "confirm", selectedIds: [] }],
      /请选择一个选项或填写补充说明后再提交/,
      "single 双空",
    );
  });
  await withHarness([card("c-1", "multi", true)], async h => {
    await assertDeterministicRejectNoWrite(
      h,
      [{ cardId: "c-1", actionId: "confirm", selectedIds: [], note: "   \n\t " }],
      /请至少勾选一项或填写补充说明后再提交/,
      "multi 纯空白 note 双空",
    );
  });
});

test("R2 F-02 带合法 PNG：非法 optionId 拦截且零账本/零 metadata 写入/零外发", async () => {
  await withHarness([card("c-1", "multi", true)], async h => {
    await assertDeterministicRejectNoWrite(
      h,
      [{ cardId: "c-1", actionId: "confirm", selectedIds: ["ghost-option"], note: "非空备注也不能放过非法 ID" }],
      /所选条目 ghost-option 不存在于卡片 c-1/,
      "非法 optionId",
    );
  });
});

test("R2 F-02 带合法 PNG：多卡整批预检 all-or-nothing——首卡合法零勾选+备注、次卡 allowNote=false 硬传 note，整批拒绝零账本零写入零外发", async () => {
  await withHarness([card("c-1", "single", true), card("c-2", "multi", false)], async h => {
    await assertDeterministicRejectNoWrite(
      h,
      [
        { cardId: "c-1", actionId: "confirm", selectedIds: [], note: "首卡本身合法" },
        { cardId: "c-2", actionId: "confirm", selectedIds: [], note: "次卡不允许备注" },
      ],
      /动作 confirm 需要至少勾选一项后再提交/,
      "混合整批预检",
    );
  });
});

test("R2 F-02 合法带图零勾选+备注：allowNote!==false 的 single + selectedIds:[] + 非空 note 仍走完整带图提交流程并成功送达", async () => {
  await withHarness([card("c-1", "single", true)], async h => {
    const image = png(9);
    const note = "  合法备注：不选方案，只按补充说明执行  ";
    const result: any = await h.callControl({
      agentId: "a1", action: "submit_batch",
      cards: [{ cardId: "c-1", actionId: "confirm", selectedIds: [], note }],
      images: [image],
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.delivery, "sent");
    assert.equal(h.paseo.calls.send.length, 1, "合法带图提交必须真实外发一次");
    assert.deepEqual(h.paseo.calls.send[0]!.images, [image], "真实 PNG 随消息送达宿主");
    const meta = h.paseo.metadataOf("a1");
    const choices = meta[CHOICES_METADATA_KEY] as ChoicesDoc;
    const sub = choices.cards["c-1"]!.submission!;
    assert.deepEqual(sub.selectedIds, []);
    assert.equal(sub.note, note.trim());
    assert.equal(sub.delivery, "sent");
    assert.equal(sub.sendFailed, false);
    const ledger = meta[QA_IMAGE_SUBMISSIONS_METADATA_KEY] as any;
    assert.ok(ledger && Array.isArray(ledger.submissions) && ledger.submissions.length === 1, "合法带图提交必须保留已送达账本记录");
    assert.equal(ledger.submissions[0].status, "sent");
    assert.equal(ledger.submissions[0].kind, "cards");
    assert.deepEqual(ledger.submissions[0].cardIds, ["c-1"]);
    assert.equal(JSON.stringify(meta).includes(image.data.slice(0, 32)), false, "metadata 绝不落图片基字节");
  });
});
