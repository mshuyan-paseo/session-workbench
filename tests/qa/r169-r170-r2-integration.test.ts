import { test } from "node:test";
import assert from "node:assert/strict";
import { createQaHarness, validCardInput, userEntry, assistantEntry, toolEntry } from "./helpers.ts";
import { CHOICES_METADATA_KEY } from "../../shared/choices.ts";
import { QA_TOPICS_METADATA_KEY, parseQaDocStrict } from "../../shared/qa-contract.ts";

/**
 * SWV085-R169-01 r2: real server/qa/v3 integration (no test host double).
 * The optional follow_up.preservePending contract keeps unresolved choice cards pending while the
 * follow-up message is delivered; default/omitted/false retains the historical answered_in_chat path.
 */

async function commitPendingCard(h: Awaited<ReturnType<typeof createQaHarness>>) {
  h.startTurn("a1", "t-1");
  const card = validCardInput({ title: "选择发布方案" });
  const staged = await h.requestChoices("a1", card);
  assert.equal(staged.ok, true, JSON.stringify(staged));
  h.endTurn("a1");
  const entries = [
    userEntry("t-1", 1, "请给一个发布方案并让我确认"),
    toolEntry("t-1", 2, card, { callId: "call-t-1" }),
    assistantEntry("t-1", 3, "已准备好方案，请先确认卡片；也欢迎补充追问。"),
  ];
  h.paseo.setTimeline("a1", [...(h.paseo.timelineEntries.get("a1") ?? []), ...entries]);
  await h.turnAfter("a1", "t-1");
}

function readServerState(h: Awaited<ReturnType<typeof createQaHarness>>) {
  const meta = h.paseo.metadataOf("a1");
  return {
    meta,
    qa: parseQaDocStrict(meta[QA_TOPICS_METADATA_KEY], "a1")!,
    choices: meta[CHOICES_METADATA_KEY] as any,
  };
}

test("R169-r2 真实 server/qa/v3 preservePending=true：待确认态追问保留 awaiting 与卡片 pending/草稿，随后 submit_choice 携带原 selectedIds 成功提交", async () => {
  let now = 2_340_000_000_000;
  const h = await createQaHarness({ now: () => now });
  try {
    await commitPendingCard(h);
    const before = readServerState(h);
    const topicBefore = before.qa.topics["qa-1"]!;
    const awaitingBefore = structuredClone(topicBefore.awaiting);
    assert.ok(awaitingBefore && awaitingBefore.cardIds.length === 1, "真实服务端先处于待确认态");
    assert.equal(before.qa.review.pendingCount, 1);
    assert.equal(before.qa.review.alertRevision, 1);
    assert.equal(before.choices.cards["c-1"].resolved, null);
    assert.equal(before.choices.cards["c-1"].submission, null);
    const selectedIds = ["opt-a"];
    const rawText = "先补充一句：我倾向方案 A，请保留卡片让我提交";

    now += 1000;
    const receipt = await h.callControl({
      agentId: "a1", action: "follow_up", topicId: "qa-1", text: rawText,
      clientRequestId: "r169-r2-preserve-1", preservePending: true,
    });
    assert.equal(receipt.ok, true, `preservePending follow_up must succeed: ${JSON.stringify(receipt)}`);
    assert.equal(receipt.action, "follow_up");
    assert.match(receipt.messageId, /^session-workbench:qa:follow:qa-1:/);
    assert.equal(receipt.topicRevision, topicBefore.revision + 1, "仍然推进 topic revision");
    assert.equal(receipt.remainingActionable, 1, "真实待确认态回执仍报告 1 条可处理");
    assert.equal(receipt.nextTopicId, "qa-1", "当前待确认主题仍活跃，客户端不会误顺切/离队");
    assert.equal(h.paseo.calls.send.length, 1, "追问仍真实发往当前会话");
    assert.equal(h.paseo.calls.send[0]!.text, rawText, "发送原文不因 preservePending 改写");
    assert.equal(h.paseo.calls.send[0]!.messageId, receipt.messageId);
    assert.equal(h.paseo.calls.send[0]!.activeTurnBehavior, "queue");

    const preserved = readServerState(h);
    const topicAfter = preserved.qa.topics["qa-1"]!;
    assert.deepEqual(topicAfter.awaiting, awaitingBefore, "topic.awaiting 原封保留（cardIds/expiresAt 零变化）");
    assert.equal(topicAfter.unreadAssistant, topicBefore.unreadAssistant, "不因保留待确认而误改 unreadAssistant");
    assert.equal(topicAfter.settledAt, topicBefore.settledAt, "不写 settledAt、不结算当前主题");
    assert.equal(topicAfter.revision, topicBefore.revision + 1);
    assert.equal(preserved.qa.review.pendingCount, 1);
    assert.equal(preserved.qa.review.alertRevision, 1, "保留待确认不误改 alertRevision");
    const cardAfterFollow = preserved.choices.cards["c-1"];
    assert.equal(cardAfterFollow.resolved, null, "不得写 answered_in_chat");
    assert.equal(cardAfterFollow.submission, null, "未提交卡片保持 pending，不得伪造 submission");

    // 随后用户点「提交」：真实 submit_choice 必须仍能受理这张卡，并携带原已选草稿 selectedIds。
    now += 1000;
    const submitted = await h.callControl({
      agentId: "a1", action: "submit_choice", topicId: "qa-1", cardId: "c-1", actionId: "send_selected",
      selectedIds, note: "按已选方案执行", expectedRevision: receipt.topicRevision,
    });
    assert.equal(submitted.ok, true, `submit_choice after preserved follow_up must succeed: ${JSON.stringify(submitted)}`);
    const final = readServerState(h);
    const finalTopic = final.qa.topics["qa-1"]!;
    assert.equal(finalTopic.awaiting, null, "真正提交后 awaiting 才清空");
    assert.equal(final.qa.review.pendingCount, 0);
    const submittedCard = final.choices.cards["c-1"];
    assert.deepEqual(submittedCard.submission.selectedIds, selectedIds, "提交携带原已选草稿 opt-a");
    assert.equal(submittedCard.submission.action, "send_selected");
    assert.equal(submittedCard.submission.note, "按已选方案执行");
    assert.equal(submittedCard.submission.sendFailed, false);
  } finally { await h.dispose(); }
});

test("R169-r2 真实 server/qa/v3 默认契约兼容：preservePending 省略或 false 时 follow_up 仍清 awaiting 并写 answered_in_chat", async () => {
  for (const preservePending of [undefined, false] as const) {
    let now = 2_350_000_000_000;
    const h = await createQaHarness({ now: () => now });
    try {
      await commitPendingCard(h);
      const before = readServerState(h);
      const rev = before.qa.topics["qa-1"]!.revision;
      now += 500;
      const receipt = await h.callControl({
        agentId: "a1", action: "follow_up", topicId: "qa-1", text: `历史默认路径 ${String(preservePending)}`,
        ...(preservePending !== undefined ? { preservePending } : {}),
      });
      assert.equal(receipt.ok, true, JSON.stringify(receipt));
      assert.equal(receipt.topicRevision, rev + 1);
      assert.equal(receipt.remainingActionable, 0);
      assert.equal(receipt.nextTopicId, undefined);
      const after = readServerState(h);
      assert.equal(after.qa.topics["qa-1"]!.awaiting, null);
      assert.equal(after.qa.topics["qa-1"]!.unreadAssistant, false);
      assert.equal(after.qa.topics["qa-1"]!.settledAt, now);
      assert.equal(after.qa.review.pendingCount, 0);
      assert.equal(after.choices.cards["c-1"].resolved.reason, "answered_in_chat");
      assert.equal(after.choices.cards["c-1"].resolved.at, now);
      assert.equal(after.choices.cards["c-1"].submission, null);
    } finally { await h.dispose(); }
  }
});

test("R169-r2 真实 server/qa/v3 preservePending=true 且发送失败：补偿不得丢失 awaiting/待选卡，随后可再次追问并提交", async () => {
  let now = 2_360_000_000_000;
  const h = await createQaHarness({ now: () => now });
  try {
    await commitPendingCard(h);
    const before = readServerState(h);
    const awaitingBefore = structuredClone(before.qa.topics["qa-1"]!.awaiting);
    now += 100;
    h.paseo.failNextSend("r2 host rejected follow-up");
    const failed = await h.callControl({
      agentId: "a1", action: "follow_up", topicId: "qa-1", text: "发送失败也不能吞卡", clientRequestId: "r2-preserve-fail", preservePending: true,
    });
    assert.equal(failed.ok, false);
    assert.equal(failed.code, "SEND_FAILED");
    const afterFail = readServerState(h);
    const topicAfterFail = afterFail.qa.topics["qa-1"]!;
    assert.deepEqual(topicAfterFail.awaiting, awaitingBefore, "失败补偿后 awaiting 仍原样保留");
    assert.equal(topicAfterFail.unreadAssistant, before.qa.topics["qa-1"]!.unreadAssistant);
    assert.equal(topicAfterFail.settledAt, before.qa.topics["qa-1"]!.settledAt);
    assert.equal(afterFail.qa.review.pendingCount, 1, "失败补偿后仍橙待确认");
    assert.equal(afterFail.choices.cards["c-1"].resolved, null, "失败补偿不得把卡标 answered_in_chat");
    assert.equal(afterFail.choices.cards["c-1"].submission, null);
    assert.equal(afterFail.qa.review.alertRevision, 1);

    now += 500;
    const retry = await h.callControl({
      agentId: "a1", action: "follow_up", topicId: "qa-1", text: "发送失败也不能吞卡", clientRequestId: "r2-preserve-fail", preservePending: true,
    });
    assert.equal(retry.ok, true, JSON.stringify(retry));
    const retried = readServerState(h);
    assert.deepEqual(retried.qa.topics["qa-1"]!.awaiting, awaitingBefore);
    assert.equal(retried.qa.review.pendingCount, 1);
    const submitted = await h.callControl({
      agentId: "a1", action: "submit_choice", topicId: "qa-1", cardId: "c-1", actionId: "send_selected", selectedIds: ["opt-b"], expectedRevision: retry.topicRevision,
    });
    assert.equal(submitted.ok, true, JSON.stringify(submitted));
    assert.deepEqual(readServerState(h).choices.cards["c-1"].submission.selectedIds, ["opt-b"]);
  } finally { await h.dispose(); }
});
