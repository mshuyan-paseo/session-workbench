import { test } from "node:test";
import assert from "node:assert/strict";
import { createQaHarness as createBaseQaHarness, validCardInput, userEntry, assistantEntry, toolEntry, markToolEntry, sleep } from "./helpers.ts";
import { CHOICES_METADATA_KEY, buildChoiceSubmitMessage, deriveChoiceCardView } from "../../shared/choices.ts";
import { QA_TOPICS_METADATA_KEY, QA_STAGED_METADATA_KEY, parseQaDocStrict, parseQaStagedDocStrict, projectQaReview } from "../../shared/qa-contract.ts";

/**
 * R235：本文件历史主聊 mark_qa_topic 入栏/归并/已读用例验证的是长任务运行中（回答可能被后续输出刷走）的入栏路径；
 * 统一在隔离宿主替身补充 Paseo 0.23.0 真实运行态 waitingOn=1。纯问答答完即停拦截矩阵见 r235-qa-mark-gate.test.ts。
 */
async function createQaHarness(options: Parameters<typeof createBaseQaHarness>[0] = {}) {
  const h = await createBaseQaHarness(options);
  h.paseo.ensure("a1").waitingOn = 1;
  return h;
}

async function commitAnswer(h: Awaited<ReturnType<typeof createQaHarness>>, agentId: string, turnId: string, userText: string, aiText: string, card?: Record<string, unknown>) {
  h.startTurn(agentId, turnId);
  let staged: any;
  const markInput = card ? null : {};
  if (card) {
    staged = await h.requestChoices(agentId, card);
    assert.equal(staged.ok, true, JSON.stringify(staged));
  } else {
    // R162：主聊真实问答必须显式 mark_qa_topic 才入栏；空提示标记保留既有确定性续问归并测试语义。
    const marked = await h.requestMark(agentId, markInput);
    assert.equal(marked.ok, true, JSON.stringify(marked));
  }
  h.endTurn(agentId);
  const entries = [userEntry(turnId, 1, userText)];
  if (card && staged) entries.push(toolEntry(turnId, 2, card, { callId: `call-${turnId}` }));
  else if (markInput) entries.push(markToolEntry(turnId, 2, markInput, { callId: `call-mark-${turnId}` }));
  entries.push(assistantEntry(turnId, 3, aiText));
  // append preserving timeline order
  const existing = h.paseo.timelineEntries.get(agentId) ?? [];
  const baseSeq = existing.reduce((m, e) => Math.max(m, e.seqEnd ?? e.seqStart), 0);
  const shifted = entries.map((e, i) => ({ ...e, seqStart: baseSeq + i + 1, seqEnd: baseSeq + i + 1 }));
  h.paseo.setTimeline(agentId, [...existing, ...shifted]);
  await h.turnAfter(agentId, turnId);
  return staged;
}

test("SW-M1 专注页追问: follow_up 原文发送 + 确定性 messageId 路由清旧 awaiting，新回合追加同一 topic 不新建", async () => {
  let now = 2_300_000_000_000;
  const h = await createQaHarness({ now: () => now });
  try {
    await commitAnswer(h, "a1", "t-1", "先问一个问题", "AI 第一轮原文", validCardInput({ title: "选一个方案" }));
    let qa = parseQaDocStrict(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY], "a1")!;
    assert.equal(qa.review.pendingCount, 1);
    const revBefore = qa.topics["qa-1"]!.revision;
    const rawText = "  继续追问：这个方案在 390px 手机怎样？\n第二行保留  ";
    const receipt = await h.callControl({ agentId: "a1", action: "follow_up", topicId: "qa-1", text: rawText });
    assert.equal(receipt.ok, true, JSON.stringify(receipt));
    assert.match(receipt.messageId, /^session-workbench:qa:follow:qa-1:/);
    assert.equal(receipt.topicRevision, revBefore + 1);
    assert.equal(receipt.remainingActionable, 0);
    assert.equal(h.paseo.calls.send.length, 1);
    assert.equal(h.paseo.calls.send[0]!.text, rawText, "发送文本保留用户原文，不 trim 改写");
    assert.equal(h.paseo.calls.send[0]!.messageId, receipt.messageId, "确定性 messageId 写入宿主");
    assert.equal(h.paseo.calls.send[0]!.activeTurnBehavior, "queue");
    const meta = h.paseo.metadataOf("a1");
    const choices: any = meta[CHOICES_METADATA_KEY];
    assert.equal(choices.cards["c-1"].resolved.reason, "answered_in_chat", "旧 awaiting 自动 answered_in_chat");
    assert.equal(choices.cards["c-1"].resolved.at, now);
    qa = parseQaDocStrict(meta[QA_TOPICS_METADATA_KEY], "a1")!;
    const t = qa.topics["qa-1"]!;
    assert.equal(t.awaiting, null);
    assert.equal(t.unreadAssistant, false);
    assert.equal(t.settledAt, now);
    assert.equal(t.revision, revBefore + 1);
    assert.equal(qa.review.alertRevision, 1, "追问清橙不改 alertRevision");
    assert.equal(projectQaReview(meta[QA_TOPICS_METADATA_KEY], "a1", now)!.actionableCount, 0);

    // R174 r3 regression #1: signed focus follow-up replies are auto-admitted again exactly like v0.8.5;
    // they extend qa-1, re-light unread and enter the readable archive without any explicit mark_qa_topic.
    now += 5000;
    h.startTurn("a1", "t-2");
    h.endTurn("a1");
    h.paseo.setTimeline("a1", [
      ...(h.paseo.timelineEntries.get("a1") ?? []),
      userEntry("t-2", 40, rawText, { messageId: receipt.messageId, clientMessageId: receipt.messageId }),
      assistantEntry("t-2", 41, "第二轮完整执行回复原文"),
    ]);
    await h.turnAfter("a1", "t-2");
    qa = parseQaDocStrict(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY], "a1")!;
    assert.deepEqual(Object.keys(qa.topics), ["qa-1"], "专注页追问确定性续写同一主题，不新建");
    assert.equal(qa.nextSeq, 1);
    const afterAuto = qa.topics["qa-1"]!;
    assert.equal(afterAuto.turnCount, 2, "自动入栏追加已收录回合");
    assert.deepEqual(afterAuto.turnIds, ["t-1", "t-2"]);
    assert.equal(afterAuto.lastAssistantTurnId, "t-2");
    assert.equal(afterAuto.unreadAssistant, true, "新回复重新点亮未读");
    assert.equal(afterAuto.settledAt, null);
    assert.equal(qa.review.alertRevision, 2, "新 AI 原文 alertRevision +1");
    assert.equal(qa.review.unreadCount, 1);
    assert.equal(qa.review.pendingCount, 0);
    const gotAuto = await h.callControl({ agentId: "a1", action: "get_topic", topicId: "qa-1" });
    assert.equal(gotAuto.rounds.length, 2, "专注页追问回复进入可读归档轮次");
    assert.equal(gotAuto.rounds[1].turnId, "t-2");
    const autoUserBlock = gotAuto.rounds[1].blocks.find((b: any) => b.role === "user" && b.kind === "text");
    assert.equal(autoUserBlock.text, rawText, "原文逐字符保留");

    // 后续专注页追问回合由 AI 显式 mark_qa_topic(topicId=qa-1) → 准入并确定性追加同一 topic 不新建
    now += 1000;
    const markedReceipt = await h.callControl({ agentId: "a1", action: "follow_up", topicId: "qa-1", text: rawText, clientRequestId: "r174-explicit-mark-follow" });
    assert.equal(markedReceipt.ok, true, JSON.stringify(markedReceipt));
    assert.match(markedReceipt.messageId, /^session-workbench:qa:follow:qa-1:/);
    assert.notEqual(markedReceipt.messageId, receipt.messageId, "新的追问回合使用新的确定性 messageId");
    assert.equal(h.paseo.calls.send.length, 2);
    h.startTurn("a1", "t-2m");
    // 后续回合同样自动准入；本轮 AI 还显式 mark_qa_topic(topicId=qa-1)，不得重复计入或新建主题。
    const followMark = await h.requestMark("a1", { topicId: "qa-1" });
    assert.equal(followMark.ok, true, JSON.stringify(followMark));
    h.endTurn("a1");
    h.paseo.setTimeline("a1", [
      ...(h.paseo.timelineEntries.get("a1") ?? []),
      userEntry("t-2m", 50, rawText, { messageId: markedReceipt.messageId, clientMessageId: markedReceipt.messageId }),
      markToolEntry("t-2m", 51, { topicId: "qa-1" }, { callId: "call-mark-t-2m" }),
      assistantEntry("t-2m", 52, "第二轮完整回答原文"),
    ]);
    await h.turnAfter("a1", "t-2m");
    qa = parseQaDocStrict(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY], "a1")!;
    assert.deepEqual(Object.keys(qa.topics), ["qa-1"], "同一件事不新建主题");
    assert.equal(qa.nextSeq, 1);
    const t2 = qa.topics["qa-1"]!;
    assert.equal(t2.turnCount, 3);
    assert.deepEqual(t2.turnIds, ["t-1", "t-2", "t-2m"]);
    assert.equal(t2.lastAssistantTurnId, "t-2m");
    assert.equal(t2.unreadAssistant, true);
    assert.equal(qa.review.alertRevision, 3, "新 AI 原文 alertRevision +1");
    assert.equal(qa.review.unreadCount, 1);
    assert.equal(qa.review.pendingCount, 0);
    const got = await h.callControl({ agentId: "a1", action: "get_topic", topicId: "qa-1" });
    assert.equal(got.rounds.length, 3);
    assert.equal(got.rounds[1].turnId, "t-2");
    assert.equal(got.rounds[2].turnId, "t-2m");
    const blocks = got.rounds[2].blocks;
    const userBlock = blocks.find((b: any) => b.role === "user" && b.kind === "text");
    assert.equal(userBlock.text, rawText, "原文逐字符保留");
    // 再追加第三轮：用户通过（旧内联/专注页）卡片提交回传 → 展示为自然 userAction 而非机器围栏正文
    now += 1000;
    const submittedCard = (h.paseo.metadataOf("a1")[CHOICES_METADATA_KEY] as any).cards["c-1"];
    const submitMsg = buildChoiceSubmitMessage(submittedCard, {
      action: "send_selected", selectedIds: ["opt-a"], note: "请优先处理", messageId: "session-workbench:choices:a1:c-1", submittedAt: now, sendFailed: false, delivery: "sent",
    });
    h.startTurn("a1", "t-3");
    // R162：纯卡片回执默认不入栏；本用例要验证「已收录回合」的选择回传路由归并，故显式标记为本轮真实问答。
    const receiptMark = await h.requestMark("a1", {});
    assert.equal(receiptMark.ok, true, JSON.stringify(receiptMark));
    h.endTurn("a1");
    h.paseo.setTimeline("a1", [
      ...(h.paseo.timelineEntries.get("a1") ?? []),
      userEntry("t-3", 60, submitMsg, { messageId: "session-workbench:choices:a1:c-1", clientMessageId: "session-workbench:choices:a1:c-1" }),
      markToolEntry("t-3", 61, {}, { callId: "call-mark-t-3" }),
      assistantEntry("t-3", 62, "已按你的选择继续。"),
    ]);
    await h.turnAfter("a1", "t-3");
    qa = parseQaDocStrict(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY], "a1")!;
    assert.equal(qa.topics["qa-1"]!.turnCount, 4, "选择回传路由归并同主题");
    const got3 = await h.callControl({ agentId: "a1", action: "get_topic", topicId: "qa-1" });
    const blocks3 = got3.rounds[3].blocks;
    const actionBlock = blocks3.find((b: any) => b.role === "user" && b.kind === "user_action");
    assert.ok(actionBlock, "旧选择回传作为 userAction 展示");
    assert.equal(actionBlock.actionLabel, "发送所选");
    assert.deepEqual(actionBlock.selectedLabels, ["方案 A"]);
    assert.equal(actionBlock.note, "请优先处理");
    assert.equal(JSON.stringify(blocks3).includes("<session-workbench-choices submitted>"), false, "机器围栏不进原文");
  } finally { await h.dispose(); }
});

test("SW-T1 follow_up: 空/纯空白/超长拒绝零发送零写；发送失败补偿恢复橙与旧卡 resolved；同 clientRequestId 幂等", async () => {
  let now = 2_310_000_000_000;
  const h = await createQaHarness({ now: () => now });
  try {
    await commitAnswer(h, "a1", "t-1", "问题", "回答", validCardInput({ title: "待选" }));
    const metaBefore = JSON.stringify(h.paseo.metadataOf("a1"));
    for (const text of ["", "   \n\t ", "x".repeat(8001)]) {
      const bad = await h.callControl({ agentId: "a1", action: "follow_up", topicId: "qa-1", text });
      assert.equal(bad.ok, false);
      assert.equal(bad.code, "INVALID_INPUT");
    }
    assert.equal(h.paseo.calls.send.length, 0);
    assert.equal(JSON.stringify(h.paseo.metadataOf("a1")), metaBefore);
    // 发送失败（确定拒绝）→ 补偿恢复旧 awaiting/unread/resolved
    now += 100;
    h.paseo.failNextSend("host rejected message");
    const fail = await h.callControl({ agentId: "a1", action: "follow_up", topicId: "qa-1", text: "请继续" });
    assert.equal(fail.ok, false);
    assert.equal(fail.code, "SEND_FAILED");
    const meta = h.paseo.metadataOf("a1");
    const qa = parseQaDocStrict(meta[QA_TOPICS_METADATA_KEY], "a1")!;
    const t = qa.topics["qa-1"]!;
    assert.deepEqual(t.awaiting, { cardIds: ["c-1"], expiresAt: now + 72 * 3600_000 - 100 }, "补偿恢复原 awaiting 到期不变");
    assert.equal(t.unreadAssistant, true);
    assert.equal(t.settledAt, null);
    assert.equal(qa.review.pendingCount, 1);
    assert.equal(qa.review.alertRevision, 1, "失败补偿不改 alertRevision");
    assert.equal((meta[CHOICES_METADATA_KEY] as any).cards["c-1"].resolved, null, "旧卡恢复未解决");
    assert.equal(t.revision > 1, true);
    // 成功发送一次
    const ok = await h.callControl({ agentId: "a1", action: "follow_up", topicId: "qa-1", text: "成功追问", clientRequestId: "req-1" });
    assert.equal(ok.ok, true, JSON.stringify(ok));
    assert.equal(h.paseo.calls.send.length, 2);
    // 同 clientRequestId 重试幂等：不重复发送、返回同一 messageId
    const again = await h.callControl({ agentId: "a1", action: "follow_up", topicId: "qa-1", text: "成功追问", clientRequestId: "req-1" });
    assert.equal(again.ok, true);
    assert.equal(again.messageId, ok.messageId);
    assert.equal(h.paseo.calls.send.length, 2, "幂等不重复发送");
    // 未知 topic 拒绝
    const missing = await h.callControl({ agentId: "a1", action: "follow_up", topicId: "qa-99", text: "hi" });
    assert.equal(missing.ok, false);
    assert.equal(missing.code, "NOT_FOUND");
  } finally { await h.dispose(); }
});

test("SW-T1 submit_choice: 复用 ChoiceService 语义，阶段一原子清 QA awaiting，回执受理自动返回所需计数；alertRevision 不变", async () => {
  let now = 2_320_000_000_000;
  const h = await createQaHarness({ now: () => now });
  try {
    await commitAnswer(h, "a1", "t-1", "选哪个？", "请选择", validCardInput({ title: "选择方案", allowNote: true }));
    let qa = parseQaDocStrict(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY], "a1")!;
    const rev = qa.topics["qa-1"]!.revision;
    // 过期 revision 拒绝零写
    const writesBefore = h.paseo.calls.setMetadata.length;
    const stale = await h.callControl({ agentId: "a1", action: "submit_choice", topicId: "qa-1", cardId: "c-1", actionId: "send_selected", selectedIds: ["opt-a"], expectedRevision: rev + 1 });
    assert.equal(stale.ok, false);
    assert.equal(stale.code, "STALE_REVISION");
    assert.equal(stale.currentMeta.revision, rev);
    assert.equal(h.paseo.calls.setMetadata.length, writesBefore, "STALE 零写");
    assert.equal(h.paseo.calls.send.length, 0);
    // 非法 action 拒绝且不清橙
    const badAction = await h.callControl({ agentId: "a1", action: "submit_choice", topicId: "qa-1", cardId: "c-1", actionId: "ghost", selectedIds: ["opt-a"], expectedRevision: rev });
    assert.equal(badAction.ok, false);
    await sleep(5);
    qa = parseQaDocStrict(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY], "a1")!;
    assert.equal(qa.review.pendingCount, 1, "校验失败不得清橙");
    assert.equal(h.paseo.calls.send.length, 0);
    // 正常提交
    now += 10;
    const ok = await h.callControl({ agentId: "a1", action: "submit_choice", topicId: "qa-1", cardId: "c-1", actionId: "send_selected", selectedIds: ["opt-a"], note: "  补充说明  ", expectedRevision: rev });
    assert.equal(ok.ok, true, JSON.stringify(ok));
    assert.equal(ok.delivery, "pending");
    assert.equal(ok.remainingActionable, 0);
    assert.equal(ok.topicRevision, rev + 1);
    await sleep(5);
    const meta = h.paseo.metadataOf("a1");
    const card = (meta[CHOICES_METADATA_KEY] as any).cards["c-1"];
    assert.equal(card.submission.action, "send_selected");
    assert.deepEqual(card.submission.selectedIds, ["opt-a"]);
    assert.equal(card.submission.note, "补充说明");
    assert.equal(card.submission.delivery, "sent");
    assert.equal(h.paseo.calls.send.length, 1);
    assert.equal(h.paseo.calls.send[0]!.messageId, "session-workbench:choices:a1:c-1");
    assert.equal(h.paseo.calls.send[0]!.activeTurnBehavior, "queue");
    qa = parseQaDocStrict(meta[QA_TOPICS_METADATA_KEY], "a1")!;
    const t = qa.topics["qa-1"]!;
    assert.equal(t.awaiting, null);
    assert.equal(t.unreadAssistant, false);
    assert.equal(t.settledAt, now);
    assert.equal(qa.review.pendingCount, 0);
    assert.equal(qa.review.unreadCount, 0);
    assert.equal(qa.review.alertRevision, 1, "提交清橙不改 alertRevision");
    // 重复提交幂等（同卡已 sent，不重发）
    const again = await h.callControl({ agentId: "a1", action: "submit_choice", topicId: "qa-1", cardId: "c-1", actionId: "send_selected", selectedIds: ["opt-b"], expectedRevision: t.revision });
    assert.equal(again.ok, true);
    assert.equal(h.paseo.calls.send.length, 1);
  } finally { await h.dispose(); }
});

test("SW-T1 submit_choice 多卡: 部分提交保留另一卡橙，全部提交后才 settled；发送失败重新标回待处理可重试", async () => {
  let now = 2_330_000_000_000;
  const h = await createQaHarness({ now: () => now });
  try {
    const inputA = validCardInput({ title: "卡 A" });
    const inputB = validCardInput({ title: "卡 B", items: [{ id: "x", label: "X" }], actions: [{ id: "go", label: "走", kind: "primary" }] });
    h.startTurn("a1", "t-two");
    await h.requestChoices("a1", inputA);
    await h.requestChoices("a1", inputB);
    h.endTurn("a1");
    h.paseo.setTimeline("a1", [
      userEntry("t-two", 1, "两个选择"), toolEntry("t-two", 2, inputA, { callId: "ca" }), assistantEntry("t-two", 3, "选 A"),
      toolEntry("t-two", 4, inputB, { callId: "cb" }), assistantEntry("t-two", 5, "选 B"),
    ]);
    await h.turnAfter("a1", "t-two");
    let qa = parseQaDocStrict(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY], "a1")!;
    let t = qa.topics["qa-1"]!;
    assert.deepEqual(t.awaiting!.cardIds, ["c-1", "c-2"]);
    const r1 = await h.callControl({ agentId: "a1", action: "submit_choice", topicId: "qa-1", cardId: "c-1", actionId: "send_selected", selectedIds: ["opt-a"], expectedRevision: t.revision });
    assert.equal(r1.ok, true, JSON.stringify(r1));
    assert.equal(r1.remainingActionable, 1, "还有 c-2 待选");
    await sleep(5);
    qa = parseQaDocStrict(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY], "a1")!;
    t = qa.topics["qa-1"]!;
    assert.deepEqual(t.awaiting!.cardIds, ["c-2"], "部分提交保留其余 awaiting");
    const choices: any = h.paseo.metadataOf("a1")[CHOICES_METADATA_KEY];
    assert.equal(t.awaiting!.expiresAt, choices.cards["c-2"].expiresAt);
    assert.equal(qa.review.pendingCount, 1);
    assert.equal(t.settledAt, null);
    // 第二张发送失败 → 重新标回待处理可重试
    h.paseo.failNextSend("网络中断");
    const r2 = await h.callControl({ agentId: "a1", action: "submit_choice", topicId: "qa-1", cardId: "c-2", actionId: "go", selectedIds: ["x"], expectedRevision: t.revision });
    assert.equal(r2.ok, true, "阶段一受理即返回");
    await sleep(30);
    qa = parseQaDocStrict(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY], "a1")!;
    t = qa.topics["qa-1"]!;
    assert.equal((h.paseo.metadataOf("a1")[CHOICES_METADATA_KEY] as any).cards["c-2"].submission.sendFailed, true);
    assert.ok(t.awaiting, "发送失败必须重新标回待处理，不静默吞答案");
    assert.deepEqual(t.awaiting!.cardIds, ["c-2"]);
    assert.equal(qa.review.pendingCount, 1);
    assert.equal(deriveChoiceCardView((h.paseo.metadataOf("a1")[CHOICES_METADATA_KEY] as any).cards["c-2"], now, false).state, "send_failed");
    // 重试成功 → 清橙 settled
    const retry = await h.callControl({ agentId: "a1", action: "submit_choice", topicId: "qa-1", cardId: "c-2", actionId: "go", selectedIds: ["x"], expectedRevision: t.revision });
    assert.equal(retry.ok, true, JSON.stringify(retry));
    await sleep(30);
    qa = parseQaDocStrict(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY], "a1")!;
    t = qa.topics["qa-1"]!;
    assert.equal(t.awaiting, null);
    assert.equal(t.settledAt, now);
    assert.equal(qa.review.pendingCount, 0);
    assert.equal((h.paseo.metadataOf("a1")[CHOICES_METADATA_KEY] as any).cards["c-2"].submission.delivery, "sent");
  } finally { await h.dispose(); }
});

test("SW-T1 旧内联卡提交与 AI 撤回: 经 choices 旧 RPC / resolve_user_choices 后 QA reconcile 清幻橙", async () => {
  let now = 2_340_000_000_000;
  const h = await createQaHarness({ now: () => now });
  try {
    await commitAnswer(h, "a1", "t-1", "第一问", "回答一", validCardInput({ title: "内联卡" }));
    // 旧内联卡提交（直接 choices RPC）
    const out = await h.choices.control({ agentId: "a1", action: "submit", cardId: "c-1", actionId: "send_selected", selectedIds: ["opt-a"] } as any);
    assert.equal(out.card?.state, "submitted");
    await sleep(20);
    let qa = parseQaDocStrict(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY], "a1")!;
    assert.equal(qa.topics["qa-1"]!.awaiting, null, "旧内联卡提交后不留幻橙");
    assert.equal(qa.topics["qa-1"]!.unreadAssistant, false);
    assert.equal(qa.review.pendingCount, 0);
    assert.equal(qa.review.alertRevision, 1, "提交不改代际");
    // AI 撤回旧卡：新回合蓝未读 + 待选；resolve_user_choices 后清橙回落蓝
    // R167：主聊无显式锚点不再盲合并；本用例专测旧卡撤回，用显式 topicId 轻提示延续 qa-1。
    now += 10_000;
    await commitAnswer(h, "a1", "t-2", "第二问", "回答二", validCardInput({ title: "会被撤回的卡", topicId: "qa-1" }));
    qa = parseQaDocStrict(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY], "a1")!;
    assert.equal(qa.review.pendingCount, 1);
    assert.equal(qa.review.unreadCount, 0);
    assert.equal(qa.topics["qa-1"]!.awaiting!.cardIds[0], "c-2");
    const resolved = await h.resolveChoices("a1", { cardId: "c-2", reason: "withdrawn" });
    assert.equal(resolved.ok, true, JSON.stringify(resolved));
    await sleep(20);
    qa = parseQaDocStrict(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY], "a1")!;
    assert.equal(qa.topics["qa-1"]!.awaiting, null, "撤回后清 awaiting");
    assert.equal(qa.topics["qa-1"]!.unreadAssistant, true);
    assert.equal(qa.review.pendingCount, 0);
    assert.equal(qa.review.unreadCount, 1, "仍保留未读 AI 原文回落蓝");
    assert.equal(qa.review.alertRevision, 2);
  } finally { await h.dispose(); }
});

test("SW-T1 mark_read: 仅蓝可已读、expectedRevision CAS 防旧已读吞新回复、不清橙不改 alertRevision", async () => {
  let now = 2_350_000_000_000;
  const h = await createQaHarness({ now: () => now });
  try {
    await commitAnswer(h, "a1", "t-1", "蓝问题", "蓝回答原文");
    let qa = parseQaDocStrict(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY], "a1")!;
    assert.equal(qa.review.unreadCount, 1);
    const rev = qa.topics["qa-1"]!.revision;
    now += 100;
    const ok = await h.callControl({ agentId: "a1", action: "mark_read", topicId: "qa-1", expectedRevision: rev });
    assert.equal(ok.ok, true, JSON.stringify(ok));
    assert.equal(ok.topicRevision, rev + 1);
    assert.equal(ok.remainingActionable, 0);
    qa = parseQaDocStrict(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY], "a1")!;
    assert.equal(qa.topics["qa-1"]!.unreadAssistant, false);
    assert.equal(qa.topics["qa-1"]!.settledAt, now);
    assert.equal(qa.review.actionableCount, 0);
    assert.equal(qa.review.alertRevision, 1, "已读不改 alertRevision");
    // 旧 revision 已读 → STALE 零写
    const writesBefore = h.paseo.calls.setMetadata.length;
    const stale = await h.callControl({ agentId: "a1", action: "mark_read", topicId: "qa-1", expectedRevision: rev });
    assert.equal(stale.ok, false);
    assert.equal(stale.code, "STALE_REVISION");
    assert.equal(stale.currentMeta.revision, rev + 1);
    assert.equal(h.paseo.calls.setMetadata.length, writesBefore);
    // 新 AI 回合重开同主题为蓝；旧 revision 已读不得吞新回复。
    // R167：主聊无显式锚点不再盲合并；这里经专注页追问的确定性 messageId 明确延续 qa-1。
    // R174：追问不再自动准入；本轮由 AI 显式 mark_qa_topic(topicId=qa-1) 准入后才可入栏重开未读。
    now += 1000;
    const follow = await h.callControl({ agentId: "a1", action: "follow_up", topicId: "qa-1", text: "再问一次", clientRequestId: "r167-mark-read-reopen" });
    assert.equal(follow.ok, true, JSON.stringify(follow));
    assert.match(follow.messageId, /^session-workbench:qa:follow:qa-1:/);
    h.startTurn("a1", "t-2");
    const reopenMark = await h.requestMark("a1", { topicId: "qa-1" });
    assert.equal(reopenMark.ok, true, JSON.stringify(reopenMark));
    h.endTurn("a1");
    h.paseo.setTimeline("a1", [
      ...(h.paseo.timelineEntries.get("a1") ?? []),
      userEntry("t-2", 50, "再问一次", { messageId: follow.messageId, clientMessageId: follow.messageId }),
      markToolEntry("t-2", 51, { topicId: "qa-1" }, { callId: "call-mark-t-2" }),
      assistantEntry("t-2", 52, "新回复未读"),
    ]);
    await h.turnAfter("a1", "t-2");
    qa = parseQaDocStrict(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY], "a1")!;
    assert.equal(qa.review.unreadCount, 1);
    assert.equal(qa.review.alertRevision, 2);
    const newRev = qa.topics["qa-1"]!.revision;
    assert.equal(newRev > ok.topicRevision, true);
    const stale2 = await h.callControl({ agentId: "a1", action: "mark_read", topicId: "qa-1", expectedRevision: ok.topicRevision });
    assert.equal(stale2.ok, false);
    assert.equal(stale2.code, "STALE_REVISION");
    assert.equal(parseQaDocStrict(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY], "a1")!.topics["qa-1"]!.unreadAssistant, true, "旧已读不得吞新回复");
    // 橙 pending 主题不能靠 mark_read 清橙（R167：主聊无锚点新卡独立开条 qa-2，橙主题动态定位）
    await commitAnswer(h, "a1", "t-3", "待选问题", "请选择", validCardInput({ title: "橙卡" }));
    qa = parseQaDocStrict(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY], "a1")!;
    assert.deepEqual(Object.keys(qa.topics), ["qa-1", "qa-2"], "R167：主聊新待选话题独立开条，不盲并进旧主题");
    const orangeTopic = Object.values(qa.topics).find(t => t.awaiting !== null)!;
    assert.ok(orangeTopic);
    assert.equal(orangeTopic.topicId, "qa-2");
    const orangeRead = await h.callControl({ agentId: "a1", action: "mark_read", topicId: orangeTopic.topicId, expectedRevision: orangeTopic.revision });
    assert.equal(orangeRead.ok, false);
    assert.equal(orangeRead.code, "PENDING_CHOICE");
    const afterOrange = parseQaDocStrict(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY], "a1")!.topics[orangeTopic.topicId]!;
    assert.ok(afterOrange.awaiting, "mark_read 不得清橙 awaiting");
    assert.equal(afterOrange.revision, orangeTopic.revision, "拒绝零写");
  } finally { await h.dispose(); }
});

test("SW-T1 剩余计数与下一条: 蓝+橙并存（R167 主聊无锚点独立开条）mark_read 返回 remainingActionable 与 nextTopicId（橙优先）", async () => {
  let now = 2_360_000_000_000;
  const h = await createQaHarness({ now: () => now });
  try {
    await commitAnswer(h, "a1", "t-blue", "蓝色问题", "蓝色回答");
    now += 1000;
    await commitAnswer(h, "a1", "t-orange", "橙色问题", "请选择", validCardInput({ title: "橙卡" }));
    let qa = parseQaDocStrict(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY], "a1")!;
    // R167：t-orange 是主聊无显式锚点的新话题，必须独立开条 qa-2，不再因 qa-1 是唯一可行动而被盲合并。
    assert.deepEqual(Object.keys(qa.topics), ["qa-1", "qa-2"], "蓝未读 qa-1 与橙待选 qa-2 为两条独立主题");
    assert.equal(qa.topics["qa-1"]!.unreadAssistant, true);
    assert.equal(qa.topics["qa-1"]!.awaiting, null);
    assert.equal(qa.topics["qa-2"]!.awaiting?.cardIds[0], "c-1");
    assert.equal(qa.topics["qa-1"]!.turnCount, 1);
    assert.equal(qa.topics["qa-2"]!.turnCount, 1);
    assert.equal(qa.review.pendingCount, 1);
    assert.equal(qa.review.unreadCount, 1);
    assert.equal(qa.review.actionableCount, 2);
    // 已读蓝 qa-1：remainingActionable=1，nextTopicId 必须橙优先指向 qa-2
    const blueRev = qa.topics["qa-1"]!.revision;
    const read = await h.callControl({ agentId: "a1", action: "mark_read", topicId: "qa-1", expectedRevision: blueRev });
    assert.equal(read.ok, true);
    assert.equal(read.topicRevision, blueRev + 1);
    assert.equal(read.remainingActionable, 1, "还剩橙待选 qa-2 一条");
    assert.equal(read.nextTopicId, "qa-2", "下一条优先橙待选");
    qa = parseQaDocStrict(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY], "a1")!;
    assert.equal(qa.topics["qa-1"]!.unreadAssistant, false, "蓝 qa-1 已读");
    assert.equal(qa.topics["qa-2"]!.awaiting?.cardIds[0], "c-1", "橙 qa-2 保持待选");
    // 橙主题不能靠 mark_read 清橙
    const pendingRead = await h.callControl({ agentId: "a1", action: "mark_read", topicId: "qa-2", expectedRevision: qa.topics["qa-2"]!.revision });
    assert.equal(pendingRead.ok, false);
    assert.equal(pendingRead.code, "PENDING_CHOICE");
    // 提交橙卡 c-1 归属 qa-2 → 全部清零、无 nextTopicId
    const t2 = qa.topics["qa-2"]!;
    const submit = await h.callControl({ agentId: "a1", action: "submit_choice", topicId: "qa-2", cardId: "c-1", actionId: "send_selected", selectedIds: ["opt-a"], expectedRevision: t2.revision });
    assert.equal(submit.ok, true, JSON.stringify(submit));
    assert.equal(submit.remainingActionable, 0, "两条均处理完 remainingActionable 清零");
    assert.equal("nextTopicId" in submit ? submit.nextTopicId : undefined, undefined, "无剩余不返回 nextTopicId");
    await sleep(10);
    qa = parseQaDocStrict(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY], "a1")!;
    assert.equal(qa.review.actionableCount, 0);
    assert.equal(qa.review.pendingCount, 0);
    assert.equal(qa.review.unreadCount, 0);
  } finally { await h.dispose(); }
});

test("SW-M1 归并: R167 主聊无提示一律独立开条——旧唯一蓝/最近已处理窗口/橙待确认均不再盲合并，各条标题清晰计数准确；显式新 shortTitle 独立成条", async () => {
  let now = 2_400_000_000_000;
  const h = await createQaHarness({ now: () => now, continuationWindowMs: 15 * 60_000 });
  try {
    // 1) 旧实现：唯一蓝 → 归并；新契约：连续两条主聊无提示各自独立开条。
    await commitAnswer(h, "a1", "t-1", "第一个问题", "回答一");
    now += 1000;
    await commitAnswer(h, "a1", "t-2", "接着问", "回答二");
    let qa = parseQaDocStrict(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY], "a1")!;
    assert.deepEqual(Object.keys(qa.topics), ["qa-1", "qa-2"], "主聊无提示不再因唯一蓝未读而合并");
    assert.equal(qa.topics["qa-1"]!.title, "第一个问题");
    assert.equal(qa.topics["qa-2"]!.title, "接着问");
    assert.equal(qa.topics["qa-1"]!.turnCount, 1);
    assert.equal(qa.topics["qa-2"]!.turnCount, 1);
    assert.deepEqual(qa.topics["qa-1"]!.turnIds, ["t-1"]);
    assert.deepEqual(qa.topics["qa-2"]!.turnIds, ["t-2"]);
    assert.equal(qa.nextSeq, 2);
    assert.equal(qa.review.pendingCount, 0);
    assert.equal(qa.review.unreadCount, 2);
    assert.equal(qa.review.actionableCount, 2, "两条蓝未读各自计数");
    // 2) 已读旧蓝后 15 分钟内主聊新消息：旧实现在“刚结束的唯一话题窗口”会吞并；新契约仍独立成条 qa-3。
    await h.callControl({ agentId: "a1", action: "mark_read", topicId: "qa-1", expectedRevision: qa.topics["qa-1"]!.revision });
    await sleep(5);
    now += 60_000;
    await commitAnswer(h, "a1", "t-3", "刚处理完继续问", "回答三");
    qa = parseQaDocStrict(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY], "a1")!;
    assert.deepEqual(Object.keys(qa.topics), ["qa-1", "qa-2", "qa-3"], "已处理刚结束的旧话题不被 15 分钟时间窗盲合并");
    assert.equal(qa.topics["qa-1"]!.turnCount, 1, "已读 qa-1 保持已处理不被重开");
    assert.equal(qa.topics["qa-1"]!.unreadAssistant, false);
    assert.equal(qa.topics["qa-3"]!.title, "刚处理完继续问");
    assert.equal(qa.topics["qa-3"]!.turnCount, 1);
    assert.equal(qa.topics["qa-2"]!.turnCount, 1, "qa-2 未被误并");
    assert.equal(qa.nextSeq, 3);
    assert.equal(qa.review.pendingCount, 0);
    assert.equal(qa.review.unreadCount, 2, "蓝未读 qa-2 与 qa-3");
    assert.equal(qa.review.actionableCount, 2);
    // 3) 主聊新消息自带新卡且无提示：即使已存在橙待确认 qa-4，也新开独立条目 qa-4（旧实现会橙优先并入旧橙）。
    now += 1000;
    await commitAnswer(h, "a1", "t-4", "另一个独立问题", "请选", validCardInput({ title: "独立选择" }));
    qa = parseQaDocStrict(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY], "a1")!;
    assert.deepEqual(Object.keys(qa.topics), ["qa-1", "qa-2", "qa-3", "qa-4"]);
    assert.equal(qa.topics["qa-4"]!.title, "另一个独立问题", "新条目标题从首条真实用户文本提炼");
    assert.equal(qa.topics["qa-4"]!.turnCount, 1);
    assert.deepEqual(qa.topics["qa-4"]!.awaiting?.cardIds, ["c-1"]);
    assert.equal(qa.review.pendingCount, 1);
    assert.equal(qa.review.unreadCount, 2, "qa-2/qa-3 蓝未读；qa-4 仅计橙");
    assert.equal(qa.review.actionableCount, 3);
    // 4) 紧接着主聊无提示“回复橙色那件事”：旧实现橙优先并入 qa-4 并 resolve 旧卡；新契约仍独立成条 qa-5，旧橙原样保留。
    now += 1000;
    await commitAnswer(h, "a1", "t-5", "回复橙色那件事", "橙色新回复");
    qa = parseQaDocStrict(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY], "a1")!;
    assert.deepEqual(Object.keys(qa.topics), ["qa-1", "qa-2", "qa-3", "qa-4", "qa-5"], "主聊无提示不因存在橙待确认而合并");
    assert.equal(qa.topics["qa-4"]!.turnCount, 1, "旧橙 qa-4 不得被塞入无关回合");
    assert.deepEqual(qa.topics["qa-4"]!.awaiting?.cardIds, ["c-1"], "旧橙待确认卡保持原样不被 answered_in_chat");
    assert.equal((h.paseo.metadataOf("a1")[CHOICES_METADATA_KEY] as any).cards["c-1"].resolved, null, "旧卡不得被误标已解决");
    assert.equal(qa.topics["qa-5"]!.title, "回复橙色那件事");
    assert.equal(qa.topics["qa-5"]!.turnCount, 1);
    assert.equal(qa.topics["qa-5"]!.awaiting, null);
    assert.equal(qa.nextSeq, 5);
    assert.equal(qa.review.pendingCount, 1);
    assert.equal(qa.review.unreadCount, 3, "qa-2/qa-3/qa-5 蓝未读");
    assert.equal(qa.review.actionableCount, 4);
    // 5) 显式 shortTitle 不匹配任何既有标题 → 按 shortTitle 新建独立 qa-6，标题清晰。
    now += 1000;
    await commitAnswer(h, "a1", "t-6", "再一个显式新主题", "请确认", validCardInput({ title: "独立橙主题卡", shortTitle: "独立橙主题" }));
    qa = parseQaDocStrict(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY], "a1")!;
    assert.equal(qa.topics["qa-6"]?.title, "独立橙主题", "shortTitle 不匹配已有则按它新建并作为清晰标题");
    assert.equal(qa.nextSeq, 6);
    assert.deepEqual(qa.topics["qa-6"]!.awaiting?.cardIds, ["c-2"]);
    assert.equal(qa.topics["qa-6"]!.turnCount, 1);
    assert.equal(qa.review.pendingCount, 2, "qa-4 与 qa-6 两张不同话题的橙卡各自独立计数");
    assert.equal(qa.review.actionableCount, 5);
  } finally { await h.dispose(); }
});

test("SW-M1 归并: AI 轻提示 shortTitle 唯一匹配已有不改标题 / topicId 精确绑定已有；跨属不存在报错零写", async () => {
  let now = 2_410_000_000_000;
  const h = await createQaHarness({ now: () => now });
  try {
    await commitAnswer(h, "a1", "t-1", "发布窗口怎么定？", "建议两个窗口");
    let qa = parseQaDocStrict(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY], "a1")!;
    const title1 = qa.topics["qa-1"]!.title;
    now += 1000;
    // shortTitle 归一后唯一匹配已有 → 绑定 qa-1，不改标题
    await commitAnswer(h, "a1", "t-2", "补充：我倾向晚上", "请选择具体窗口", validCardInput({ title: "窗口选择", shortTitle: "  发布窗口怎么定?  " }));
    // 注意 "怎么定?" 与 "怎么定？" 标点不同，不匹配 → 新建 qa-2；改用完全一致标题版本
    qa = parseQaDocStrict(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY], "a1")!;
    assert.equal(qa.topics["qa-2"]?.title, "发布窗口怎么定?");
    // 再建一个明确用相同标题的：先读取 qa-2 的标题再传原样 shortTitle
    now += 1000;
    await commitAnswer(h, "a1", "t-3", "继续选择窗口", "请看选项", validCardInput({ title: "窗口选择二", shortTitle: qa.topics["qa-2"]!.title }));
    qa = parseQaDocStrict(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY], "a1")!;
    assert.equal(Object.keys(qa.topics).length, 2, "shortTitle 唯一匹配 qa-2 归并，不新建");
    assert.equal(qa.topics["qa-2"]!.title, "发布窗口怎么定?", "已有主题标题不改写");
    assert.equal(qa.topics["qa-2"]!.turnCount, 2);
    // topicId 精确绑定已有（即使有多条候选）
    now += 1000;
    await commitAnswer(h, "a1", "t-4", "明确回到第一件事", "第一件事的新选项", validCardInput({ title: "回到一", topicId: "qa-1" }));
    qa = parseQaDocStrict(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY], "a1")!;
    assert.equal(qa.topics["qa-1"]!.turnCount, 2, "topicId 精确归并 qa-1");
    assert.equal(qa.topics["qa-1"]!.title, title1);
    assert.equal(Object.keys(qa.topics).length, 2);
    // 阶段校验 topicId 不存在 → 工具 isError 零写
    now += 1000;
    h.startTurn("a1", "t-bad");
    const beforeWrites = h.paseo.calls.setMetadata.length;
    const bad = await h.requestChoices("a1", validCardInput({ topicId: "qa-999" }));
    assert.equal(bad.isError, true);
    assert.equal(bad.ok, false);
    assert.equal(h.paseo.calls.setMetadata.length, beforeWrites);
  } finally { await h.dispose(); }
});

test("SW-M1 turnIds 热尾最多 8 个，turnCount 仍累计；doc/topic revision 单调递增（R167：经专注页追问确定性路由续同题）", async () => {
  let now = 2_420_000_000_000;
  const h = await createQaHarness({ now: () => now });
  try {
    let prevTopicRev = 0;
    let prevDocRev = 0;
    for (let i = 1; i <= 11; i += 1) {
      let messageId: string | undefined;
      if (i > 1) {
        // R167：主聊无显式锚点不再盲合并；连续追问同题改由专注页追问的确定性 messageId 明确路由到 qa-1。
        const follow = await h.callControl({ agentId: "a1", action: "follow_up", topicId: "qa-1", text: `连续追问 ${i}`, clientRequestId: `r167-hot-tail-${i}` });
        assert.equal(follow.ok, true, JSON.stringify(follow));
        messageId = follow.messageId;
      }
      h.startTurn("a1", `t-${i}`);
      // R162×R167×R174：首轮普通主聊问答以空提示 mark_qa_topic 入栏并独立开条 qa-1；
      // 后续专注页追问不再自动入栏，须由 AI 显式 mark_qa_topic(topicId=qa-1) 准入（同时用户消息仍带确定性 follow messageId）。
      const markInput = i === 1 ? {} : { topicId: "qa-1" };
      const marked = await h.requestMark("a1", markInput);
      assert.equal(marked.ok, true, JSON.stringify(marked));
      h.endTurn("a1");
      h.paseo.setTimeline("a1", [
        ...(h.paseo.timelineEntries.get("a1") ?? []),
        userEntry(`t-${i}`, i * 10, i === 1 ? "最早的问题" : `连续追问 ${i}`, messageId ? { messageId, clientMessageId: messageId } : {}),
        markToolEntry(`t-${i}`, i * 10 + 1, markInput, { callId: `call-mark-t-${i}` }),
        assistantEntry(`t-${i}`, i * 10 + 2, `回答 ${i}`),
      ]);
      await h.turnAfter("a1", `t-${i}`);
      const current = parseQaDocStrict(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY], "a1")!;
      assert.ok(current.topics["qa-1"]!.revision > prevTopicRev, `第 ${i} 轮 topic revision 必须单调递增`);
      assert.ok(current.revision > prevDocRev, `第 ${i} 轮 doc revision 必须单调递增`);
      assert.equal(Object.keys(current.topics).length, 1, `第 ${i} 轮仍只有同一主题 qa-1`);
      prevTopicRev = current.topics["qa-1"]!.revision;
      prevDocRev = current.revision;
      now += 1000;
    }
    const qa = parseQaDocStrict(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY], "a1")!;
    assert.equal(Object.keys(qa.topics).length, 1, "连续追问始终同一件事");
    const t = qa.topics["qa-1"]!;
    assert.equal(t.turnCount, 11);
    assert.deepEqual(t.turnIds, ["t-4", "t-5", "t-6", "t-7", "t-8", "t-9", "t-10", "t-11"], "只留最近 8 个热尾");
    assert.equal(qa.review.alertRevision, 11);
    // 每轮 follow_up 自身使 topic/doc revision 各 +1，随后完稿提交再各 +1：1 + 2×10 = 21。
    assert.equal(t.revision, 21);
    assert.equal(qa.revision, 21);
    // 原文归档全量 11 轮可读
    const got = await h.callControl({ agentId: "a1", action: "get_topic", topicId: "qa-1" });
    assert.equal(got.ok, true);
    assert.equal(got.rounds.length, 11, "归档保留全量 rounds");
    assert.equal(got.contextComplete, true);
  } finally { await h.dispose(); }
});
