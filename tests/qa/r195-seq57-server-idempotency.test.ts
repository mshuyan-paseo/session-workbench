import { test } from "node:test";
import assert from "node:assert/strict";
import { assistantEntry, createQaHarness, toolEntry, userEntry, validCardInput, type QaHarness } from "./helpers.ts";
import { QA_IMAGE_SUBMISSIONS_METADATA_KEY } from "../../server/qa/image-submissions.ts";
import { QA_IMAGE_DEFAULT_TEXT } from "../../shared/qa-images.ts";

/**
 * R195 seq57（服务端侧）：
 * 服务端以最新落盘状态为准，并与 R185 幂等账本统一成一套保证重复提交零发送：
 *  1) 卡片已被无图 submit_batch 入队（delivery:"queued"）后，旧快照重放带着图片与新 submissionId 再次提交同一卡片：
 *     必须以最新落盘状态为准幂等返回且零新增宿主发送、绝不写入悬空 pending 账本阻塞后续带图消息；
 *  2) 卡片已送达（delivery:"sent"）后，旧快照重放带图+新 submissionId 再次提交同一卡片：
 *     返回幂等已送达回执、宿主发送数不增加、不写悬空 pending 账本、后续正常带图消息不受影响；
 *  3) 卡片已被 withdraw 撤回后，旧快照重放带图+新 submissionId 再次提交：
 *     直接按最新落盘状态拒绝、零宿主发送、零脏账本记录。
 */

const VALID_PNG_BASE64 = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
]).toString("base64");

const sampleImage = [{ data: VALID_PNG_BASE64, mimeType: "image/png" as const }];

async function stageAndCommitOneCard(h: QaHarness, agentId: string, turnId: string) {
  h.startTurn(agentId, turnId);
  const input = validCardInput({ title: "R195 seq57 确认卡" });
  const staged = await h.requestChoices(agentId, input);
  assert.equal(staged.ok, true);
  h.paseo.setTimeline(agentId, [
    userEntry(turnId, 1, "请确认方案"),
    assistantEntry(turnId, 2, "这是方案对比说明"),
    toolEntry(turnId, 3, input),
  ]);
  await h.turnAfter(agentId, turnId, { kind: "completed" });
  return staged.cardId as string;
}

test("R195 seq57 服务端：已入队(queued)卡片收到带图+新 submissionId 旧快照重放时，零重复宿主发送且不留悬空 pending 账本", async () => {
  const h = await createQaHarness();
  try {
    h.paseo.ensure("a1");
    const cardId = await stageAndCommitOneCard(h, "a1", "t-q1");
    // 挂起宿主第一次发送，使卡片停留在 delivery:"queued" 状态
    let releaseFirst!: () => void;
    let firstSendEntered!: () => void;
    const firstEnteredPromise = new Promise<void>(resolve => { firstSendEntered = resolve; });
    let callIndex = 0;
    h.paseo.setSendImpl(async () => {
      callIndex += 1;
      if (callIndex === 1) {
        firstSendEntered();
        await new Promise<void>(resolve => { releaseFirst = resolve; });
      }
    });

    // 1) 无图提交入队
    const firstRes: any = await h.callControl({
      agentId: "a1", action: "submit_batch",
      cards: [{ cardId, actionId: "send_selected", selectedIds: ["opt-a"] }],
    });
    assert.equal(firstRes.ok, true, JSON.stringify(firstRes));
    assert.equal(firstRes.delivery, "queued");
    await firstEnteredPromise;
    assert.equal(h.paseo.calls.send.length, 1);

    // 2) 在第一条仍在队列/发送中时，旧快照重放以带图 + 全新 submissionId 再次提交同一卡片
    //    定时 120ms 后释放第一条，避免旧实现排队死锁并直接验证是否产生二次发送或悬空 pending 账本
    const releaseTimer = setTimeout(() => { releaseFirst(); }, 120);
    const replayRes: any = await h.callControl({
      agentId: "a1", action: "submit_batch",
      cards: [{ cardId, actionId: "send_selected", selectedIds: ["opt-a"] }],
      images: sampleImage,
      submissionId: "qis_seq57replayqueued0001",
    });
    clearTimeout(releaseTimer);
    releaseFirst();
    assert.equal(replayRes.ok, true, `已入队卡片旧快照重放应幂等收敛而非覆盖重发: ${JSON.stringify(replayRes)}`);
    assert.equal(replayRes.messageId, firstRes.messageId, "幂等返回原权威 messageId");
    assert.equal(h.paseo.calls.send.length, 1, "绝不能发出第二次宿主消息");

    // 账本中不得残留悬空 pending 记录
    const ledgerAfterReplay = (h.paseo.metadataOf("a1") as any)[QA_IMAGE_SUBMISSIONS_METADATA_KEY];
    const pendingInLedger = (ledgerAfterReplay?.submissions ?? []).filter((r: any) => r.status === "pending");
    assert.equal(pendingInLedger.length, 0, `不得留下悬空 pending 账本记录: ${JSON.stringify(pendingInLedger)}`);

    // 验证后续正常带图纯发不受阻塞
    await new Promise(resolve => setTimeout(resolve, 60));
    const followImg: any = await h.callControl({
      agentId: "a1", action: "submit_batch",
      cards: [],
      text: "后续正常纯图追问",
      images: sampleImage,
      submissionId: "qis_seq57followimg0001",
    });
    assert.equal(followImg.ok, true, `后续正常带图消息不得被脏 pending 阻塞: ${JSON.stringify(followImg)}`);
    assert.equal(followImg.delivery, "sent");
    assert.equal(h.paseo.calls.send.length, 2);
  } finally {
    await h.dispose();
  }
});

test("R195 seq57 服务端：已送达(sent)卡片收到带图+新 submissionId 旧快照重放时，零宿主发送且不写悬空 pending 阻塞后续带图发送", async () => {
  const h = await createQaHarness();
  try {
    h.paseo.ensure("a1");
    const cardId = await stageAndCommitOneCard(h, "a1", "t-s1");

    // 先完成一次普通提交并等其真正送达 delivery:"sent"
    const firstRes: any = await h.callControl({
      agentId: "a1", action: "submit_batch",
      cards: [{ cardId, actionId: "send_selected", selectedIds: ["opt-a"] }],
    });
    assert.equal(firstRes.ok, true, JSON.stringify(firstRes));
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.equal(h.paseo.calls.send.length, 1);

    // 旧快照重放：对已 sent 卡片携带新 submissionId + 图片再次 submit_batch
    const replayRes: any = await h.callControl({
      agentId: "a1", action: "submit_batch",
      cards: [{ cardId, actionId: "send_selected", selectedIds: ["opt-a"] }],
      images: sampleImage,
      submissionId: "qis_seq57replaysent00001",
    });
    assert.equal(replayRes.ok, true, JSON.stringify(replayRes));
    assert.equal(replayRes.delivery, "sent");
    assert.equal(replayRes.messageId, firstRes.messageId);
    assert.equal(h.paseo.calls.send.length, 1, "已送达卡片重复提交必须零宿主发送");

    const ledger = (h.paseo.metadataOf("a1") as any)[QA_IMAGE_SUBMISSIONS_METADATA_KEY];
    const pendingInLedger = (ledger?.submissions ?? []).filter((r: any) => r.status === "pending");
    assert.equal(pendingInLedger.length, 0, "不得写悬空 pending 账本卡死会话");

    // 紧接着发起一笔全新的纯图发送必须成功，不能报 SEND_UNKNOWN
    const nextImg: any = await h.callControl({
      agentId: "a1", action: "submit_batch",
      cards: [],
      text: QA_IMAGE_DEFAULT_TEXT,
      images: sampleImage,
      submissionId: "qis_seq57nextpureimg0001",
    });
    assert.equal(nextImg.ok, true, `后续带图提交不应受阻: ${JSON.stringify(nextImg)}`);
    assert.equal(nextImg.delivery, "sent");
    assert.equal(h.paseo.calls.send.length, 2);
  } finally {
    await h.dispose();
  }
});

test("R195 seq57 服务端：已撤回(withdrawn)卡片收到带图+新 submissionId 旧快照重放时，直接基于最新落盘拒绝且零发送零脏账本", async () => {
  const h = await createQaHarness();
  try {
    h.paseo.ensure("a1");
    const cardId = await stageAndCommitOneCard(h, "a1", "t-w1");
    const resolved = await h.resolveChoices("a1", { cardId, reason: "withdrawn" });
    assert.equal(resolved.ok, true);

    const replayRes: any = await h.callControl({
      agentId: "a1", action: "submit_batch",
      cards: [{ cardId, actionId: "send_selected", selectedIds: ["opt-a"] }],
      images: sampleImage,
      submissionId: "qis_seq57replaywithdrawn1",
    });
    assert.equal(replayRes.ok, false, "已撤回卡片必须拒绝提交");
    assert.equal(h.paseo.calls.send.length, 0, "已撤回卡片必须零宿主发送");
    const ledger = (h.paseo.metadataOf("a1") as any)[QA_IMAGE_SUBMISSIONS_METADATA_KEY];
    assert.equal((ledger?.submissions ?? []).length, 0, "直接基于最新落盘拒绝时不得写入脏账本记录");
  } finally {
    await h.dispose();
  }
});
