import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createQaHarness, validCardInput, userEntry, assistantEntry, toolEntry, rawEntry, sleep,
} from "./helpers.ts";
import { buildChoiceSubmitMessage } from "../../shared/choices.ts";
import {
  QA_STAGED_METADATA_KEY, QA_TOPICS_METADATA_KEY, parseQaDocStrict, parseQaStagedDocStrict, projectQaReview,
} from "../../shared/qa-contract.ts";
import { deriveUnifiedQaInbox } from "../../client/qa/qa-model.ts";
import { QaArchive } from "../../server/qa/archive.ts";

const MARK_TOOL = "mark_qa_topic";

function markToolEntry(
  turnId: string,
  seq: number,
  input: Record<string, unknown>,
  callId = `call-mark-${turnId}`,
  opts: { status?: string; error?: unknown } = {},
) {
  return rawEntry(turnId, seq, {
    type: "tool_call",
    callId,
    status: opts.status ?? "completed",
    error: opts.error === undefined ? null : opts.error,
    name: `mcp__paseo__${MARK_TOOL}`,
    detail: { type: "unknown", input, output: null },
  });
}

function appendTimeline(h: Awaited<ReturnType<typeof createQaHarness>>, agentId: string, entries: any[]) {
  const prev = h.paseo.timelineEntries.get(agentId) ?? [];
  const base = prev.reduce((m, e) => Math.max(m, e.seqEnd ?? e.seqStart), 0);
  const shifted = entries.map((e, i) => ({ ...e, seqStart: base + i + 1, seqEnd: base + i + 1 }));
  h.paseo.setTimeline(agentId, [...prev, ...shifted]);
}

function assertPillHidden(meta: Record<string, unknown>, agentId: string, now: number) {
  const inbox = deriveUnifiedQaInbox(meta, agentId, parseQaDocStrict(meta[QA_TOPICS_METADATA_KEY], agentId), now);
  assert.equal(inbox.active.length, 0, "问答胶囊必须隐藏（无橙待选、无蓝未读）");
}

/**
 * R162-r4 有界条件等待：同时支持同步 metadata 谓词与异步 archive 落盘谓词（isTurnAccounted/loadJournal）。
 * 仅用于等待正向完整终态（metadata 可见 + archive 写穿 + journal 清理），默认 8s 上限，适配 2105 单测高并发负载；
 * 固定短 sleep 不得再作为正向异步落盘的完成判据。
 */
async function waitUntil(predicate: () => boolean | Promise<boolean>, timeoutMs = 8000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    if (await predicate()) return true;
    if (Date.now() >= deadline) return false;
    await sleep(10);
  }
}

/** 负向“绝不写入/绝不补亮/字节原样”断言的宽裕观察窗：只用于观察没有迟到的异步副作用，不用于等待正向完成。 */
const NEGATIVE_OBSERVATION_MS = 100;

test("R162-01 主聊传达信息/追加需求/操作指令：无卡无标记 → ignored，零 metadata 写入/零主题/胶囊隐藏", async () => {
  const cases: Array<[string, string, string]> = [
    ["纯传达信息", "我刚把发布窗口改到周四晚上，先同步给你这个信息，不需要你回答。", "收到，已记录。"],
    ["追加需求", "追加一个需求：导出按钮旁边再加一个筛选入口，稍后一起排期。", "明白，已追加到需求池。"],
    ["下达操作指令", "把 README 里的旧截图换成新版，然后跑一遍断链检查。", "收到，我现在去处理。"],
  ];
  for (const [name, userText, assistantText] of cases) {
    const h = await createQaHarness({ retryDelaysMs: [5, 10] });
    try {
      const writesBefore = h.paseo.calls.setMetadata.length;
      h.startTurn("a1", "t-ordinary");
      h.endTurn("a1");
      h.paseo.setTimeline("a1", [
        userEntry("t-ordinary", 1, userText),
        assistantEntry("t-ordinary", 2, assistantText),
      ]);
      await h.turnAfter("a1", "t-ordinary");
      await sleep(NEGATIVE_OBSERVATION_MS); // 负向观察窗：普通主聊绝不产生迟到写入
      const meta = h.paseo.metadataOf("a1");
      assert.equal(meta[QA_TOPICS_METADATA_KEY], undefined, `${name}: 普通回合不得建 QA 主题`);
      assert.equal(h.paseo.calls.setMetadata.length, writesBefore, `${name}: 普通主聊零 metadata 写入`);
      assert.equal(projectQaReview(meta[QA_TOPICS_METADATA_KEY], "a1", Date.now()), null);
      assert.equal(meta[QA_STAGED_METADATA_KEY], undefined, `${name}: 不制造 staged 残留`);
      assertPillHidden(meta, "a1", Date.now());
      // 重复 hook 仍幂等零写：ignored 是终态判定，不会在稍后补提交成未读。
      await h.turnAfter("a1", "t-ordinary");
      await sleep(NEGATIVE_OBSERVATION_MS); // 负向观察窗：重复 hook 后仍零写入
      assert.equal(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY], undefined, `${name}: 重复 hook 仍 Ignored`);
      assert.equal(h.paseo.calls.setMetadata.length, writesBefore, `${name}: 重复 hook 零写`);
    } finally {
      await h.dispose();
    }
  }
});

test("R162-02 确认卡片提交后的纯回执：主控仅简短回复且无新卡无标记 → ignored，不重亮已清零未读", async () => {
  let now = 2_700_000_000_000;
  const h = await createQaHarness({ now: () => now });
  try {
    h.startTurn("a1", "t-card");
    const input = validCardInput({ title: "确认发布" });
    const staged = await h.requestChoices("a1", input);
    assert.equal(staged.ok, true, JSON.stringify(staged));
    h.endTurn("a1");
    h.paseo.setTimeline("a1", [
      userEntry("t-card", 1, "今晚的发布可以开始吗？"),
      toolEntry("t-card", 2, input, { callId: "call-card" }),
      assistantEntry("t-card", 3, "请确认后我继续。"),
    ]);
    await h.turnAfter("a1", "t-card");
    let qa = parseQaDocStrict(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY], "a1");
    assert.ok(qa);
    assert.equal(qa!.review.pendingCount, 1);
    assert.equal(qa!.review.alertRevision, 1);
    const submitted = await h.callControl({
      agentId: "a1", action: "submit_choice", topicId: "qa-1", cardId: "c-1",
      actionId: "send_selected", selectedIds: ["opt-a"],
    });
    assert.equal(submitted.ok, true, JSON.stringify(submitted));
    const submittedSettled = await waitUntil(() => {
      const snapshot = h.paseo.metadataOf("a1");
      const doc = parseQaDocStrict(snapshot[QA_TOPICS_METADATA_KEY], "a1");
      const topic = doc?.topics["qa-1"];
      // 必须等 choices 服务把卡片提交回执状态由 pending 写穿为 sent（这会追加一笔 choices metadata 写入），
      // 不能只等 QA 视角清零：否则后续“纯回执零 metadata 写入”断言会把这笔迟到写穿误计入回执回合。
      const cardNow: any = (snapshot["session-workbench-choices"] as any)?.cards?.["c-1"];
      return doc?.review.pendingCount === 0 && topic?.awaiting === null && topic?.unreadAssistant === false
        && cardNow?.submission?.delivery === "sent";
    });
    assert.equal(submittedSettled, true, "提交后必须等 QA 对账清零且卡片回执状态异步写穿为 sent 的完整终态");
    qa = parseQaDocStrict(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY], "a1")!;
    assert.equal(qa.review.actionableCount, 0, "提交后待确认计数已清零");
    assert.equal(qa.topics["qa-1"]!.unreadAssistant, false);
    assert.equal(qa.topics["qa-1"]!.awaiting, null);
    const beforeTurn = JSON.stringify(h.paseo.metadataOf("a1"));
    const writesBefore = h.paseo.calls.setMetadata.length;

    now += 1000;
    const card = (h.paseo.metadataOf("a1")["session-workbench-choices"] as any).cards["c-1"];
    const submitMsg = buildChoiceSubmitMessage(card, {
      action: "send_selected", selectedIds: ["opt-a"], messageId: "session-workbench:choices:a1:c-1",
      submittedAt: now, sendFailed: false, delivery: "sent",
    });
    h.startTurn("a1", "t-receipt");
    h.endTurn("a1");
    appendTimeline(h, "a1", [
      userEntry("t-receipt", 50, submitMsg, {
        messageId: "session-workbench:choices:a1:c-1", clientMessageId: "session-workbench:choices:a1:c-1",
      }),
      assistantEntry("t-receipt", 51, "已收到，继续推进。"),
    ]);
    await h.turnAfter("a1", "t-receipt");
    await sleep(NEGATIVE_OBSERVATION_MS); // 负向观察窗：纯回执不得迟到写入或重亮未读
    const meta = h.paseo.metadataOf("a1");
    assert.equal(h.paseo.calls.setMetadata.length, writesBefore, "纯回执不得写 metadata");
    assert.equal(JSON.stringify(meta), beforeTurn, "已读状态、主题代数、turnCount 全部保持原样");
    qa = parseQaDocStrict(meta[QA_TOPICS_METADATA_KEY], "a1")!;
    assert.equal(qa.review.pendingCount, 0);
    assert.equal(qa.review.unreadCount, 0, "不得把刚清橙的话题重新点亮为蓝未读");
    assert.equal(qa.review.actionableCount, 0);
    assert.equal(qa.review.alertRevision, 1, "未读代际不递增");
    assert.equal(qa.topics["qa-1"]!.unreadAssistant, false);
    assert.equal(qa.topics["qa-1"]!.turnCount, 1, "纯回执不追加轮次");
    assert.deepEqual(qa.topics["qa-1"]!.turnIds, ["t-card"]);
    assertPillHidden(meta, "a1", now);
  } finally {
    await h.dispose();
  }
});

test("R162-02B 卡片备注礼貌请求「能不能…」但主控直接接受开始执行只发执行通知：无新卡无标记 → 100% ignored、不重亮原话题未读", async () => {
  let now = 2_701_000_000_000;
  const h = await createQaHarness({ now: () => now });
  try {
    const input = validCardInput({
      title: "确认实施范围",
      allowNote: true,
      items: [{ id: "opt-b", label: "方案 B", defaultChecked: true }, { id: "opt-d", label: "方案 D", defaultChecked: true }],
      actions: [{ id: "confirm", label: "确认并继续", kind: "primary", submitsSelections: true }],
    });
    h.startTurn("a1", "t-polite-card");
    const staged = await h.requestChoices("a1", input);
    assert.equal(staged.ok, true, JSON.stringify(staged));
    h.endTurn("a1");
    h.paseo.setTimeline("a1", [
      userEntry("t-polite-card", 1, "先确认这两种实施方案。"),
      toolEntry("t-polite-card", 2, input, { callId: "call-polite-card" }),
      assistantEntry("t-polite-card", 3, "请确认方案范围，有补充可以直接写在备注里。"),
    ]);
    await h.turnAfter("a1", "t-polite-card");
    let qa = parseQaDocStrict(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY], "a1");
    assert.ok(qa, "成功发卡建立原始待确认主题");
    assert.equal(qa!.review.pendingCount, 1);
    assert.equal(qa!.review.alertRevision, 1);

    // 用户真机场景：在确认卡备注里用「能不能…」礼貌请求，主控接受后直接开始实施并只回执行通知。
    const politeRequest = "能不能把方案 B 和 D 都做，并在设置里切换风格？";
    const submitted = await h.callControl({
      agentId: "a1", action: "submit_choice", topicId: "qa-1", cardId: "c-1",
      actionId: "confirm", selectedIds: ["opt-b", "opt-d"], note: politeRequest,
    });
    assert.equal(submitted.ok, true, JSON.stringify(submitted));
    const submittedSettled = await waitUntil(() => {
      const sent = h.paseo.calls.send.at(-1);
      if (!sent || !sent.text.includes(politeRequest)) return false;
      const snapshot = h.paseo.metadataOf("a1");
      const doc = parseQaDocStrict(snapshot[QA_TOPICS_METADATA_KEY], "a1");
      const topic = doc?.topics["qa-1"];
      const cardNow: any = (snapshot["session-workbench-choices"] as any)?.cards?.["c-1"];
      return doc?.review.pendingCount === 0 && topic?.awaiting === null && topic?.unreadAssistant === false
        && cardNow?.submission?.delivery === "sent";
    });
    assert.equal(submittedSettled, true, "submit_choice 必须在有界时间内完成真实回执发送、待处理状态清零且卡片回执状态异步写穿为 sent");
    const sent = h.paseo.calls.send.at(-1);
    assert.ok(sent, "submit_choice 必须发出真实卡片提交回执");
    assert.equal(sent!.messageId, "session-workbench:choices:a1:c-1", "回执 messageId 必须命中 choices 命名空间");
    assert.ok(sent!.text.includes(politeRequest), "真实回执正文携带卡片备注里的礼貌请求");
    qa = parseQaDocStrict(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY], "a1")!;
    assert.equal(qa.review.pendingCount, 0);
    assert.equal(qa.review.unreadCount, 0);
    assert.equal(qa.topics["qa-1"]!.awaiting, null);
    assert.equal(qa.topics["qa-1"]!.unreadAssistant, false);
    const beforeTurn = JSON.stringify(h.paseo.metadataOf("a1"));
    const writesBefore = h.paseo.calls.setMetadata.length;

    now += 1000;
    h.startTurn("a1", "t-exec-notice");
    h.endTurn("a1");
    appendTimeline(h, "a1", [
      userEntry("t-exec-notice", 50, sent!.text, {
        messageId: sent!.messageId, clientMessageId: sent!.messageId,
      }),
      // 主控直接接受并开始实施：无 request_user_choices、无 mark_qa_topic，仅执行通知。
      assistantEntry("t-exec-notice", 51, "收到，完全可以！已合并进 R160 实施：方案 B 和 D 都会做，并在设置里提供风格切换；已开始处理，完成后同步结果。"),
    ]);
    await h.turnAfter("a1", "t-exec-notice");
    await sleep(NEGATIVE_OBSERVATION_MS); // 负向观察窗：执行通知纯回复不得迟到写入或重亮未读
    const meta = h.paseo.metadataOf("a1");
    assert.equal(h.paseo.calls.setMetadata.length, writesBefore, "执行通知回合必须 100% markIgnored：零 metadata 写入");
    assert.equal(JSON.stringify(meta), beforeTurn, "原话题已读/已处理状态、代数、轮次与字节保持原样");
    qa = parseQaDocStrict(meta[QA_TOPICS_METADATA_KEY], "a1")!;
    assert.equal(qa.review.pendingCount, 0);
    assert.equal(qa.review.unreadCount, 0, "绝不能因备注里的「能不能…」重新点亮原话题蓝未读");
    assert.equal(qa.review.actionableCount, 0);
    assert.equal(qa.review.alertRevision, 1, "未读代际不递增");
    assert.equal(qa.topics["qa-1"]!.unreadAssistant, false);
    assert.equal(qa.topics["qa-1"]!.settledAt, now - 1000, "已处理完成时间保持不变");
    assert.equal(qa.topics["qa-1"]!.turnCount, 1, "执行通知不追加为问答轮次");
    assert.deepEqual(qa.topics["qa-1"]!.turnIds, ["t-polite-card"]);
    assertPillHidden(meta, "a1", now);
    await h.turnAfter("a1", "t-exec-notice");
    await sleep(NEGATIVE_OBSERVATION_MS); // 负向观察窗：重复 hook 仍幂等零写
    assert.equal(h.paseo.calls.setMetadata.length, writesBefore, "重复 hook 仍幂等零写");
  } finally {
    await h.dispose();
  }
});

test("R162-03 主聊明确提问 + mark_qa_topic：零正文抄写，自定义短标题/归并 topicId 原子入栏且完整原文保留", async () => {
  let now = 2_710_000_000_000;
  const h = await createQaHarness({ now: () => now });
  try {
    const userQuestion = "为什么发布流水线在 Node 24 下会卡住？\n请把原理、排查步骤和两个方案的取舍都讲清楚。";
    const assistantAnswer = "## 原理\n\n第一段完整原文，保留 `code` 与 emoji 🚀。\n\n## 方案对比\n\n- 方案 A：先升级依赖\n- 方案 B：固定运行时\n\n末尾空白保留   ";
    const markInput = { title: "  Node 24 发布卡顿排查  " };
    const markTool = h.tools.find((tool: any) => tool.name === MARK_TOOL);
    assert.ok(markTool, "交互式顶层根会话应附着 mark_qa_topic");
    const toolDescription = String((markTool as any).description ?? "");
    for (const token of [
      "仅当用户在主聊天区明确提问求知识/原理/排查结论/方案利弊对比",
      "需要专门阅读或回看你的实质解答",
      "且本轮未发确认卡",
      "严禁在以下场景调用",
      "传达信息、追加需求、下指令、确认回执或普通反馈",
      "能不能 / 可不可以 / 帮我看看能不能…",
      "礼貌请求句式",
      "直接接受并开始执行",
      "通知一声已安排/已开始做",
      "用户无需阅读该回复来做决策或进一步回答",
      "绝不抄写回答正文",
      "子会话禁用",
    ]) {
      assert.ok(toolDescription.includes(token), `mark_qa_topic 工具描述缺「${token}」`);
    }
    const markPrompt = ((h.opened?.appendSystemPrompt ?? []) as string[]).join("\n");
    assert.ok(markPrompt.includes("【问答入栏标记规范】"), "应注入精简问答入栏标记规范");
    for (const token of [
      "mark_qa_topic({ title })",
      "仅当用户在主聊天区明确提问求知识/原理/排查结论/方案利弊对比",
      "需要专门阅读或回看你的实质解答",
      "且本轮未发确认卡",
      "严禁在以下场景调用",
      "传达信息、追加需求、下指令、确认回执或普通反馈",
      "能不能 / 可不可以 / 帮我看看能不能…",
      "礼貌请求句式",
      "直接接受并开始执行",
      "通知一声已安排/已开始做",
      "用户无需阅读该回复来做决策或进一步回答",
      "已发确认卡或专注页追问由程序自动入栏",
      "不要抄写回答正文",
    ]) {
      assert.ok(markPrompt.includes(token), `问答入栏标记规范缺「${token}」`);
    }
    h.startTurn("a1", "t-question");
    const marked = await h.callTool(MARK_TOOL, "a1", markInput);
    assert.equal(marked.isError, false, JSON.stringify(marked));
    assert.equal(marked.ok, true, JSON.stringify(marked));
    assert.equal(marked.state, "staged", "工具只暂存标记，不提前点亮胶囊");
    const stagedMetaDump = JSON.stringify(h.paseo.metadataOf("a1"));
    assert.equal(stagedMetaDump.includes("第一段完整原文"), false, "暂存期绝不抄写 AI 回答正文");
    assert.equal(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY], undefined, "回合未结束不写 QA 正式文档");
    const staged = parseQaStagedDocStrict(h.paseo.metadataOf("a1")[QA_STAGED_METADATA_KEY], "a1");
    assert.ok(staged, "标记必须落在既有 qa-staged 文档");
    assert.equal(staged!.marks.length, 1);
    assert.equal(staged!.drafts.length, 0);
    assert.equal(staged!.marks[0]!.turnId, "t-question");
    assert.equal("answer" in (staged!.marks[0] as any), false, "暂存结构零回答正文字段");

    // 输入边界：schema 极简且严格；超 80 字/带回答正文字段/非法 topicId 一律 isError 零副作用。
    const writesBeforeInvalid = h.paseo.calls.setMetadata.length;
    for (const bad of [{ title: "字".repeat(81) }, { title: "x", answer: "不应接受的正文" }, { topicId: "qa-99" }]) {
      const rejected = await h.callTool(MARK_TOOL, "a1", bad);
      assert.equal(rejected.isError, true, `非法入参必须拒绝: ${JSON.stringify(bad)}`);
      assert.equal(rejected.ok, false);
    }
    assert.equal(h.paseo.calls.setMetadata.length, writesBeforeInvalid, "非法入参零写盘");

    h.endTurn("a1");
    h.paseo.setTimeline("a1", [
      userEntry("t-question", 1, userQuestion),
      markToolEntry("t-question", 2, markInput),
      assistantEntry("t-question", 3, assistantAnswer),
    ]);
    const writesBeforeCommit = h.paseo.calls.setMetadata.length;
    await h.turnAfter("a1", "t-question");
    const commitWrites = h.paseo.calls.setMetadata.slice(writesBeforeCommit);
    assert.equal(commitWrites.length, 1, "mark_qa_topic 完稿必须一次原子 patch 提交");
    assert.deepEqual(Object.keys(commitWrites[0]!.patch).sort(), [QA_STAGED_METADATA_KEY, QA_TOPICS_METADATA_KEY].sort(), "仅原子写 QA 主题并清理 staged 标记，不触碰 choices");
    let meta = h.paseo.metadataOf("a1");
    let qa = parseQaDocStrict(meta[QA_TOPICS_METADATA_KEY], "a1");
    assert.ok(qa, "成功完成且配对的 mark_qa_topic 必须原子入栏");
    assert.equal(qa!.topics["qa-1"]!.title, "Node 24 发布卡顿排查", "自定义短标题归一空白后作为主题标题");
    assert.equal(qa!.topics["qa-1"]!.unreadAssistant, true);
    assert.equal(qa!.review.unreadCount, 1);
    assert.deepEqual(qa!.topics["qa-1"]!.turnIds, ["t-question"]);
    const archivedStaged = parseQaStagedDocStrict(meta[QA_STAGED_METADATA_KEY], "a1")!;
    assert.equal(archivedStaged.marks.length, 0, "提交后清理已配对暂存标记");
    assert.equal(archivedStaged.drafts.length, 0);
    let got = await h.callControl({ agentId: "a1", action: "get_topic", topicId: "qa-1" });
    assert.equal(got.ok, true, JSON.stringify(got));
    assert.equal(got.rounds.length, 1);
    const blocks = got.rounds[0].blocks;
    assert.equal(blocks.find((b: any) => b.role === "user" && b.kind === "text")?.text, userQuestion, "用户原文逐字符完整入档");
    assert.equal(blocks.find((b: any) => b.role === "assistant" && b.kind === "text")?.text, assistantAnswer, "AI 回答原文逐字符完整入档（非工具正文）");
    assert.equal(JSON.stringify(got).includes(MARK_TOOL), false, "工具调用本身不混入呈现原文");

    // 第二轮：显式 topicId 归并既有 qa-1，不新建主题、不改已有标题，原文完整追加。
    now += 5000;
    const secondQuestion = "那固定运行时之后，长期维护成本怎么估？";
    const secondAnswer = "第二轮完整回答：按季度升级窗口和维护人日估算。";
    const mergeInput = { topicId: "qa-1" };
    h.startTurn("a1", "t-follow");
    const mergedMark = await h.callTool(MARK_TOOL, "a1", mergeInput);
    assert.equal(mergedMark.ok, true, JSON.stringify(mergedMark));
    h.endTurn("a1");
    appendTimeline(h, "a1", [
      userEntry("t-follow", 20, secondQuestion),
      markToolEntry("t-follow", 21, mergeInput, "call-mark-follow"),
      assistantEntry("t-follow", 22, secondAnswer),
    ]);
    await h.turnAfter("a1", "t-follow");
    meta = h.paseo.metadataOf("a1");
    qa = parseQaDocStrict(meta[QA_TOPICS_METADATA_KEY], "a1")!;
    assert.deepEqual(Object.keys(qa.topics), ["qa-1"], "topicId 精确归并，不新建 qa-2");
    assert.equal(qa.nextSeq, 1);
    assert.equal(qa.topics["qa-1"]!.title, "Node 24 发布卡顿排查", "归并不覆盖既有标题");
    assert.equal(qa.topics["qa-1"]!.turnCount, 2);
    assert.deepEqual(qa.topics["qa-1"]!.turnIds, ["t-question", "t-follow"]);
    got = await h.callControl({ agentId: "a1", action: "get_topic", topicId: "qa-1" });
    assert.equal(got.rounds.length, 2);
    assert.equal(got.rounds[1].blocks.find((b: any) => b.role === "assistant" && b.kind === "text")?.text, secondAnswer);
    assert.equal(parseQaStagedDocStrict(meta[QA_STAGED_METADATA_KEY], "a1")!.marks.length, 0);
  } finally {
    await h.dispose();
  }
});

test("R162-04 专注页 session-workbench:qa: 追问（R174 严格准入）：纯执行回合不自动入栏不点亮未读，显式 mark_qa_topic(topicId=qa-1) 才准入并确定性续写原话题", async () => {
  for (const variant of ["messageId", "clientMessageId"] as const) {
    const h = await createQaHarness({ now: () => 2_720_000_000_000 });
    try {
      h.startTurn("a1", "t-seed");
      const input = validCardInput({ title: "选择起点" });
      const staged = await h.requestChoices("a1", input);
      assert.equal(staged.ok, true, JSON.stringify(staged));
      h.endTurn("a1");
      h.paseo.setTimeline("a1", [
        userEntry("t-seed", 1, "先选一个起点"),
        toolEntry("t-seed", 2, input, { callId: "call-seed" }),
        assistantEntry("t-seed", 3, "第一轮回答原文"),
      ]);
      await h.turnAfter("a1", "t-seed");
      const seeded = parseQaDocStrict(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY], "a1")!;
      assert.ok(seeded.topics["qa-1"], `${variant}: 种子卡片回合入栏`);
      const alertRevisionAfterSeed = seeded.review.alertRevision;

      // 阶段一（R174）：纯执行追问无卡、无显式 mark_qa_topic，即使带合法 follow messageId/clientMessageId 也不得自动入栏。
      const receipt = await h.callControl({ agentId: "a1", action: "follow_up", topicId: "qa-1", text: "请继续解释这个方案的风险。" });
      assert.equal(receipt.ok, true, JSON.stringify(receipt));
      assert.match(receipt.messageId, /^session-workbench:qa:follow:qa-1:/);
      const followText = "请继续解释这个方案的风险。";
      const extra = variant === "messageId"
        ? { messageId: receipt.messageId }
        : { messageId: "host-message-opaque", clientMessageId: receipt.messageId };
      const metaAfterFollow = structuredClone(h.paseo.metadataOf("a1"));
      h.startTurn("a1", "t-focus-followup");
      h.endTurn("a1");
      appendTimeline(h, "a1", [
        userEntry("t-focus-followup", 20, followText, extra),
        assistantEntry("t-focus-followup", 21, "纯执行回复：已按要求检查，本轮无需新增问答条目。"),
      ]);
      await h.turnAfter("a1", "t-focus-followup");
      const metaPure = h.paseo.metadataOf("a1");
      assert.deepEqual(metaPure, metaAfterFollow, `${variant}: 纯执行追问必须 ignored，零 QA metadata 写入`);
      const qaPure = parseQaDocStrict(metaPure[QA_TOPICS_METADATA_KEY], "a1");
      assert.ok(qaPure, `${variant}: 原主题仍存在`);
      assert.deepEqual(Object.keys(qaPure!.topics), ["qa-1"], `${variant}: 纯执行追问不新建主题`);
      const pureTopic = qaPure!.topics["qa-1"]!;
      assert.equal(pureTopic.turnCount, 1, `${variant}: 纯执行追问不追加已收录回合`);
      assert.deepEqual(pureTopic.turnIds, ["t-seed"]);
      assert.equal(pureTopic.lastAssistantTurnId, "t-seed");
      assert.equal(pureTopic.unreadAssistant, false, `${variant}: 纯执行回复不标记未读`);
      assert.equal(qaPure!.review.unreadCount, 0, `${variant}: 未读计数不增加`);
      assert.equal(qaPure!.review.pendingCount, 0);
      assert.equal(qaPure!.review.alertRevision, alertRevisionAfterSeed, `${variant}: alertRevision 不变`);
      assert.equal(qaPure!.topics["qa-1"]!.revision, seeded.topics["qa-1"]!.revision + 1, `${variant}: 仅 follow_up 自身清旧待确认时推进一次 revision`);
      const gotPure = await h.callControl({ agentId: "a1", action: "get_topic", topicId: "qa-1" });
      assert.deepEqual(gotPure.rounds.map((r: any) => r.turnId), ["t-seed"], `${variant}: 纯执行追问不进入可读归档轮次`);
      assert.equal(JSON.stringify(gotPure).includes("纯执行回复"), false, `${variant}: 纯执行回复原文不泄漏进归档话题`);
      assert.equal(metaPure[QA_STAGED_METADATA_KEY] === undefined || (parseQaStagedDocStrict(metaPure[QA_STAGED_METADATA_KEY], "a1")!.marks ?? []).length === 0, true, `${variant}: 纯执行回合零暂存标记`);

      // 阶段二（R174）：后续专注页追问回合由 AI 显式 mark_qa_topic(topicId=qa-1) 准入，仍按确定性 messageId 路由追加原话题。
      const markedReceipt = await h.callControl({ agentId: "a1", action: "follow_up", topicId: "qa-1", text: followText, clientRequestId: `r162-04-${variant}-marked-follow` });
      assert.equal(markedReceipt.ok, true, JSON.stringify(markedReceipt));
      assert.match(markedReceipt.messageId, /^session-workbench:qa:follow:qa-1:/);
      const markedExtra = variant === "messageId"
        ? { messageId: markedReceipt.messageId }
        : { messageId: "host-message-opaque-2", clientMessageId: markedReceipt.messageId };
      h.startTurn("a1", "t-focus-followup-marked");
      const marked = await h.requestMark("a1", { topicId: "qa-1" });
      assert.equal(marked.ok, true, `${variant}: ${JSON.stringify(marked)}`);
      h.endTurn("a1");
      appendTimeline(h, "a1", [
        userEntry("t-focus-followup-marked", 30, followText, markedExtra),
        markToolEntry("t-focus-followup-marked", 31, { topicId: "qa-1" }, "call-mark-focus-followup"),
        assistantEntry("t-focus-followup-marked", 32, "第二轮完整回答：显式标记后的专注页追问续写原话题。"),
      ]);
      await h.turnAfter("a1", "t-focus-followup-marked");
      const meta = h.paseo.metadataOf("a1");
      const qa = parseQaDocStrict(meta[QA_TOPICS_METADATA_KEY], "a1");
      assert.ok(qa, `${variant}: 显式标记的专注页追问必须入栏`);
      assert.deepEqual(Object.keys(qa!.topics), ["qa-1"], `${variant}: 不新建主题`);
      assert.equal(qa!.topics["qa-1"]!.turnCount, 2);
      assert.deepEqual(qa!.topics["qa-1"]!.turnIds, ["t-seed", "t-focus-followup-marked"]);
      assert.equal(qa!.topics["qa-1"]!.unreadAssistant, true);
      assert.equal(qa!.review.alertRevision, alertRevisionAfterSeed + 1, `${variant}: 仅准入的新 AI 回复推进 alertRevision`);
      assert.equal(meta[QA_STAGED_METADATA_KEY] === undefined || (parseQaStagedDocStrict(meta[QA_STAGED_METADATA_KEY], "a1")!.marks ?? []).length === 0, true, "配对完成的 mark 暂存已清零");
      const got = await h.callControl({ agentId: "a1", action: "get_topic", topicId: "qa-1" });
      assert.deepEqual(got.rounds.map((r: any) => r.turnId), ["t-seed", "t-focus-followup-marked"], `${variant}: 仅准入回合进入归档`);
    } finally {
      await h.dispose();
    }
  }
});

test("R162-05 成功发出 request_user_choices：无需 mark_qa_topic，程序确定性自动入栏为待确认", async () => {
  const h = await createQaHarness({ now: () => 2_730_000_000_000 });
  try {
    const input = validCardInput({ title: "确认执行方案" });
    h.startTurn("a1", "t-card-only");
    const staged = await h.requestChoices("a1", input);
    assert.equal(staged.ok, true, JSON.stringify(staged));
    assert.equal(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY], undefined, "暂存期不提前亮");
    h.endTurn("a1");
    h.paseo.setTimeline("a1", [
      userEntry("t-card-only", 1, "请帮我确认执行哪个方案"),
      toolEntry("t-card-only", 2, input, { callId: "call-card-only" }),
      assistantEntry("t-card-only", 3, "请确认后继续执行。"),
    ]);
    await h.turnAfter("a1", "t-card-only");
    const meta = h.paseo.metadataOf("a1");
    const qa = parseQaDocStrict(meta[QA_TOPICS_METADATA_KEY], "a1");
    assert.ok(qa, "成功发卡无需 mark 自动入栏");
    const topic = qa!.topics["qa-1"]!;
    assert.equal(topic.title, "请帮我确认执行哪个方案");
    assert.deepEqual(topic.awaiting?.cardIds, ["c-1"]);
    assert.equal(topic.cardBindings[0]!.callId, "call-card-only");
    assert.equal(topic.unreadAssistant, true);
    assert.equal(qa!.review.pendingCount, 1);
    assert.equal(qa!.review.unreadCount, 0);
    assert.equal((parseQaStagedDocStrict(meta[QA_STAGED_METADATA_KEY], "a1")!.marks ?? []).length, 0, "未调用 mark 也无标记残留");
  } finally {
    await h.dispose();
  }
});

test("R162-06 mark_qa_topic 子会话硬拦截：实时核验父会话/worker 信号，isError 零写盘零副作用", async () => {
  for (const variant of ["parent-label", "parent-agent-id", "worker-role"] as const) {
    const h = await createQaHarness();
    try {
      const child = h.paseo.ensure("child-r162");
      if (variant === "parent-label") child.labels = { "paseo.parent-agent-id": "a1" };
      if (variant === "parent-agent-id") child.parentAgentId = "a1";
      if (variant === "worker-role") child.labels = { "dsh-orchestrator.role": "worker" };
      const writesBefore = h.paseo.calls.setMetadata.length;
      const result = await h.callTool(MARK_TOOL, "child-r162", { title: "子会话不应入栏" });
      assert.equal(result.isError, true, `${variant}: 子会话调用必须 isError`);
      assert.equal(result.ok, false);
      assert.match(String(result.error), /子会话/, `${variant}: 明确提示子会话禁用`);
      assert.equal(h.paseo.calls.setMetadata.length, writesBefore, `${variant}: 零 metadata 写盘`);
      assert.equal(h.paseo.metadataOf("child-r162")[QA_TOPICS_METADATA_KEY], undefined);
      assert.equal(h.paseo.metadataOf("child-r162")[QA_STAGED_METADATA_KEY], undefined, `${variant}: 子会话零暂存标记`);
    } finally {
      await h.dispose();
    }
  }
});

test("R162-07 mark_qa_topic 回合失败/中止/无正文：自动清理不亮假条目，不留假未读", async () => {
  const variants: Array<{ name: string; outcome: any; withBody: boolean }> = [
    { name: "failed", outcome: { kind: "failed", error: { message: "provider crashed" } }, withBody: true },
    { name: "canceled", outcome: { kind: "canceled", reason: "user" }, withBody: true },
    { name: "completed-no-body", outcome: { kind: "completed" }, withBody: false },
  ];
  for (const variant of variants) {
    const h = await createQaHarness({ retryDelaysMs: [10, 20], now: () => 2_740_000_000_000 });
    try {
      const markInput = { title: "不应亮起的幽灵主题" };
      h.startTurn("a1", `t-${variant.name}`);
      const marked = await h.callTool(MARK_TOOL, "a1", markInput);
      assert.equal(marked.ok, true, `${variant.name}: ${JSON.stringify(marked)}`);
      assert.equal(parseQaStagedDocStrict(h.paseo.metadataOf("a1")[QA_STAGED_METADATA_KEY], "a1")!.marks.length, 1);
      h.endTurn("a1");
      const entries: any[] = [
        userEntry(`t-${variant.name}`, 1, "请解释这个失败场景"),
        markToolEntry(`t-${variant.name}`, 2, markInput),
      ];
      if (variant.withBody) entries.push(assistantEntry(`t-${variant.name}`, 3, "只输出了一部分就被中断的回答原文"));
      h.paseo.setTimeline("a1", entries);
      await h.turnAfter("a1", `t-${variant.name}`, variant.outcome);
      if (variant.name === "completed-no-body") {
        // R162-r3：completed 无正文的非终次尝试只等待有界退避（不再 0ms 清理）；退避耗尽 finalAttempt 终次回收后标记才归零。
        // R162-r4：正向等待完整终态——staged marks 归零且 archive.markIgnored/未 committed 真正写穿（异步写穿不得靠固定 sleep 抢跑）。
        const archive = new QaArchive(h.archiveRoot);
        const turnId = `t-${variant.name}`;
        const released = await waitUntil(async () => {
          const stagedNow = parseQaStagedDocStrict(h.paseo.metadataOf("a1")[QA_STAGED_METADATA_KEY], "a1");
          if ((stagedNow?.marks.length ?? 0) !== 0) return false;
          const accountedNow = await archive.isTurnAccounted("a1", turnId);
          if (accountedNow.ignored !== true || accountedNow.committed !== false) return false;
          const journalNow = await archive.loadJournal("a1");
          return !(journalNow?.pendingTurns.includes(turnId) ?? false);
        });
        assert.equal(released, true, "completed-no-body: 有界退避耗尽后终次回收必须将暂存标记清零并完成 archive ignored/journal 完整落定");
      }
      await sleep(NEGATIVE_OBSERVATION_MS); // 负向观察窗：failed/canceled/completed-no-body 均不得补亮假条目
      const meta = h.paseo.metadataOf("a1");
      assert.equal(meta[QA_TOPICS_METADATA_KEY], undefined, `${variant.name}: 不得创建/点亮 QA 主题`);
      assert.equal(projectQaReview(meta[QA_TOPICS_METADATA_KEY], "a1", Date.now()), null);
      const stagedAfter = parseQaStagedDocStrict(meta[QA_STAGED_METADATA_KEY], "a1");
      assert.equal(stagedAfter?.marks.length ?? 0, 0, `${variant.name}: 失败/中止/无正文的暂存标记必须清理`);
      assertPillHidden(meta, "a1", Date.now());
      // 给潜在退避定时器足够时间，确认不会在后台“补亮”假条目。
      await sleep(NEGATIVE_OBSERVATION_MS);
      assert.equal(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY], undefined, `${variant.name}: 退避后仍零假条目`);
    } finally {
      await h.dispose();
    }
  }
});

test("R162-08 掉钩子恢复：turn.after 未执行/进程重建后，凭 staged 标记与 timeline completed tool_call 精确补提交一次", async () => {
  const archiveRoot = mkdtempSync(join(tmpdir(), "sw-r162-recover-"));
  const now = 2_750_000_000_000;
  let first: Awaited<ReturnType<typeof createQaHarness>> | undefined;
  let second: Awaited<ReturnType<typeof createQaHarness>> | undefined;
  try {
    first = await createQaHarness({ archiveRoot, now: () => now });
    first.startTurn("a1", "t-dropped");
    const markInput = { title: "掉钩子恢复主题" };
    const marked = await first.callTool(MARK_TOOL, "a1", markInput);
    assert.equal(marked.ok, true, JSON.stringify(marked));
    first.endTurn("a1");
    const originalQuestion = "为什么掉钩子以后这条问答还能恢复出来？";
    const originalAnswer = "因为 turn.after 掉钩子时 staged 标记与 timeline completed 调用都还在，恢复扫描可据其精确补提交。";
    first.paseo.setTimeline("a1", [
      userEntry("t-dropped", 1, originalQuestion),
      markToolEntry("t-dropped", 2, markInput, "call-recover"),
      assistantEntry("t-dropped", 3, originalAnswer),
    ]);
    // 模拟进程死亡/掉钩子：不调用 turn.after，直接 dispose 旧实例。
    const metaSnapshot = structuredClone(first.paseo.metadataOf("a1"));
    const timeline = structuredClone(first.paseo.timelineEntries.get("a1"));
    assert.equal(metaSnapshot[QA_TOPICS_METADATA_KEY], undefined, "掉钩子时尚未入栏");
    assert.equal(parseQaStagedDocStrict(metaSnapshot[QA_STAGED_METADATA_KEY], "a1")!.marks.length, 1, "staged 标记待恢复");
    await first.dispose();
    first = undefined;

    second = await createQaHarness({ archiveRoot, now: () => now });
    second.paseo.ensure("a1").metadata = metaSnapshot;
    second.paseo.setTimeline("a1", timeline!);
    const writesBefore = second.paseo.calls.setMetadata.length;
    await second.qa.recoverAll();
    const meta = second.paseo.metadataOf("a1");
    const qa = parseQaDocStrict(meta[QA_TOPICS_METADATA_KEY], "a1");
    assert.ok(qa, "恢复扫描必须根据 staged 标记 + timeline completed 调用补提交");
    assert.equal(qa!.topics["qa-1"]!.title, "掉钩子恢复主题");
    assert.equal(qa!.review.unreadCount, 1);
    assert.equal(qa!.review.alertRevision, 1, "只补提交一次");
    assert.deepEqual(qa!.topics["qa-1"]!.turnIds, ["t-dropped"]);
    assert.equal(parseQaStagedDocStrict(meta[QA_STAGED_METADATA_KEY], "a1")!.marks.length, 0, "恢复后清理暂存标记");
    assert.equal(second.paseo.calls.setMetadata.length, writesBefore + 1, "恢复一次原子 patch");
    await second.qa.recoverAll();
    assert.equal(second.paseo.calls.setMetadata.length, writesBefore + 1, "再次恢复幂等零额外写入");
    const got = await second.callControl({ agentId: "a1", action: "get_topic", topicId: "qa-1" });
    assert.equal(got.ok, true, JSON.stringify(got));
    assert.equal(got.rounds.length, 1);
    assert.equal(got.rounds[0].blocks.find((b: any) => b.role === "user" && b.kind === "text")?.text, originalQuestion);
    assert.equal(got.rounds[0].blocks.find((b: any) => b.role === "assistant" && b.kind === "text")?.text, originalAnswer);
  } finally {
    await first?.dispose().catch(() => {});
    await second?.dispose().catch(() => {});
    rmSync(archiveRoot, { recursive: true, force: true });
  }
});

test("R162-08B timeline-only 恢复兜底：staged 标记缺失但 journal 待恢复且 timeline 有 completed mark_qa_topic → 从工具调用精确重建并原子提交", async () => {
  const archiveRoot = mkdtempSync(join(tmpdir(), "sw-r162-timeline-only-"));
  const now = 2_760_000_000_000;
  const h = await createQaHarness({ archiveRoot, now: () => now });
  try {
    h.startTurn("a1", "t-journal");
    await h.turnBefore("a1", "t-journal");
    h.endTurn("a1");
    const markInput = { title: "仅凭时间线恢复" };
    h.paseo.setTimeline("a1", [
      userEntry("t-journal", 1, "仅时间线留有 completed 工具调用时能否恢复？"),
      markToolEntry("t-journal", 2, markInput, "call-timeline-only"),
      assistantEntry("t-journal", 3, "可以：completed tool_call 的 input 就是权威语义标记。"),
    ]);
    assert.equal(h.paseo.metadataOf("a1")[QA_STAGED_METADATA_KEY], undefined, "前提：staged 标记缺失");
    await h.qa.recoverAll();
    const meta = h.paseo.metadataOf("a1");
    const qa = parseQaDocStrict(meta[QA_TOPICS_METADATA_KEY], "a1");
    assert.ok(qa, "journal 待恢复 + timeline completed 调用必须能恢复");
    assert.equal(qa!.topics["qa-1"]!.title, "仅凭时间线恢复");
    assert.equal(qa!.review.unreadCount, 1);
    assert.deepEqual(qa!.topics["qa-1"]!.turnIds, ["t-journal"]);
  } finally {
    await h.dispose();
    rmSync(archiveRoot, { recursive: true, force: true });
  }
});

test("R162-r2-M1 failed/canceled 终态遇 timeline.refetch 首次抛错：立即清理 staged marks/未配对 drafts、标 ignored 并清 journal，恢复可读后 recoverAll 不得补亮假条目", async () => {
  for (const outcomeKind of ["failed", "canceled"] as const) {
    const archiveRoot = mkdtempSync(join(tmpdir(), `sw-r162-r2-m1-${outcomeKind}-`));
    const now = 2_770_000_000_000;
    const h = await createQaHarness({ archiveRoot, now: () => now, retryDelaysMs: [3_600_000] });
    try {
      const turnId = `t-m1-${outcomeKind}`;
      const markInput = { title: "终态不可补亮" };
      const cardInput = validCardInput({ title: "终态前暂存卡" });
      h.startTurn("a1", turnId);
      await h.turnBefore("a1", turnId);
      const journalBefore = await new QaArchive(archiveRoot).loadJournal("a1");
      assert.equal(journalBefore?.pendingTurns.includes(turnId), true, "前提：turn.before 已写入 pending journal");
      const stagedCard = await h.requestChoices("a1", cardInput);
      assert.equal(stagedCard.ok, true, JSON.stringify(stagedCard));
      const stagedMark = await h.requestMark("a1", markInput);
      assert.equal(stagedMark.ok, true, JSON.stringify(stagedMark));
      let stagedBefore = parseQaStagedDocStrict(h.paseo.metadataOf("a1")[QA_STAGED_METADATA_KEY], "a1");
      assert.equal(stagedBefore!.drafts.length, 1);
      assert.equal(stagedBefore!.marks.length, 1);
      h.endTurn("a1");
      // 终态已落定，但 timeline 首次 refetch 抛错；随后恢复可读，内含“completed”工具行与部分正文。
      h.paseo.setTimeline("a1", [
        userEntry(turnId, 1, "失败前用户原始问题"),
        toolEntry(turnId, 2, cardInput, { callId: `call-m1-card-${outcomeKind}` }),
        markToolEntry(turnId, 3, markInput, `call-m1-mark-${outcomeKind}`),
        assistantEntry(turnId, 4, "失败/取消前已经输出的部分正文（绝不应当作完成回合补提交）"),
      ]);
      h.paseo.setTimelineFailure(new Error("timeline temporarily unavailable"));
      await h.turnAfter("a1", turnId, { kind: outcomeKind });
      const archive = new QaArchive(archiveRoot);
      const terminalReached = await waitUntil(async () => {
        const stagedNow = parseQaStagedDocStrict(h.paseo.metadataOf("a1")[QA_STAGED_METADATA_KEY], "a1");
        if ((stagedNow?.marks.length ?? 0) !== 0 || (stagedNow?.drafts.length ?? 0) !== 0) return false;
        const accountedNow = await archive.isTurnAccounted("a1", turnId);
        if (accountedNow.ignored !== true || accountedNow.committed !== false) return false;
        const journalNow = await archive.loadJournal("a1");
        return !(journalNow?.pendingTurns.includes(turnId) ?? false);
      });
      assert.equal(terminalReached, true, `${outcomeKind}: 终态清理必须在有界时间内完成 staged + archive ignored + journal 完整落定`);

      let meta = h.paseo.metadataOf("a1");
      assert.equal(meta[QA_TOPICS_METADATA_KEY], undefined, `${outcomeKind}: timeline 暂不可读也必须立即终态收口，零 QA 主题`);
      const stagedAfter = parseQaStagedDocStrict(meta[QA_STAGED_METADATA_KEY], "a1");
      assert.equal(stagedAfter?.marks.length ?? 0, 0, `${outcomeKind}: 必须立即清理本回合 staged marks`);
      assert.equal(stagedAfter?.drafts.length ?? 0, 0, `${outcomeKind}: 必须立即清理无成功配对的 staged drafts`);
      let accounted = await archive.isTurnAccounted("a1", turnId);
      assert.equal(accounted.ignored, true, `${outcomeKind}: 必须立即 archive.markIgnored`);
      assert.equal(accounted.committed, false, `${outcomeKind}: 绝不能标 committed`);
      const journalAfter = await archive.loadJournal("a1");
      assert.equal(journalAfter?.pendingTurns.includes(turnId) ?? false, false, `${outcomeKind}: 必须清理 pending turn journal`);

      // 稍后 timeline 恢复可读并触发恢复扫描：旧实现会把 failed/canceled 阶段暂存的 completed mark 行误当完成回合补亮。
      h.paseo.setTimelineFailure(null);
      await h.qa.recoverAll();
      await sleep(NEGATIVE_OBSERVATION_MS); // 负向观察窗：恢复可读并 recoverAll 后仍不得补亮假条目
      meta = h.paseo.metadataOf("a1");
      assert.equal(meta[QA_TOPICS_METADATA_KEY], undefined, `${outcomeKind}: recoverAll 后仍零 QA`);
      assert.equal(projectQaReview(meta[QA_TOPICS_METADATA_KEY], "a1", now), null, `${outcomeKind}: 零未读/零待选`);
      assertPillHidden(meta, "a1", now);
      assert.equal(parseQaStagedDocStrict(meta[QA_STAGED_METADATA_KEY], "a1")?.marks.length ?? 0, 0, `${outcomeKind}: 恢复后 staged marks 仍为 0`);
      accounted = await archive.isTurnAccounted("a1", turnId);
      assert.equal(accounted.ignored, true, `${outcomeKind}: 恢复后仍为 ignored`);
      assert.equal(accounted.committed, false);
    } finally {
      await h.dispose();
      rmSync(archiveRoot, { recursive: true, force: true });
    }
  }
});

test("R162-r3-M2 连续 10 个 completed 无正文且 mark tool failed 回合（真实 turn.before/turn.after 同步连跑）：首读只等待退避不 0ms 清理，跨回合主动收割清零不 CAPACITY，第 11 个正常回合正常入栏且零泄漏", async () => {
  const now = 2_780_000_000_000;
  const h = await createQaHarness({ now: () => now, retryDelaysMs: [3_600_000] });
  try {
    for (let i = 1; i <= 10; i += 1) {
      const turnId = `t-m2-dead-${i}`;
      const markInput = { title: `失败工具标记 ${i}` };
      h.startTurn("a1", turnId);
      await h.turnBefore("a1", turnId);
      const staged = await h.requestMark("a1", markInput);
      assert.equal(staged.ok, true, `第 ${i} 轮暂存应成功（不得 CAPACITY）: ${JSON.stringify(staged)}`);
      h.endTurn("a1");
      appendTimeline(h, "a1", [
        userEntry(turnId, i * 10, `第 ${i} 轮：工具失败且没有助手正文的问题`),
        markToolEntry(turnId, i * 10 + 1, markInput, `call-m2-failed-${i}`, { status: "failed", error: { message: "mark tool failed" } }),
      ]);
      await h.turnAfter("a1", turnId, { kind: "completed" });
      const metaAfter = h.paseo.metadataOf("a1");
      const marksAfter = parseQaStagedDocStrict(metaAfter[QA_STAGED_METADATA_KEY], "a1")?.marks ?? [];
      assert.equal(marksAfter.length, 1, `第 ${i} 轮 completed 首读仅失败 mark 且无正文：非终次只能等待退避，不得 0ms 清理 staged marks`);
      assert.equal(marksAfter[0]!.turnId, turnId);
      const accountedNow = await new QaArchive(h.archiveRoot).isTurnAccounted("a1", turnId);
      assert.equal(accountedNow.ignored, false, `第 ${i} 轮在退避窗口内不得提前写永久 markIgnored`);
      assert.equal(accountedNow.committed, false);
      if (i > 1) {
        const prevAccounted = await new QaArchive(h.archiveRoot).isTurnAccounted("a1", `t-m2-dead-${i - 1}`);
        assert.equal(prevAccounted.ignored, true, `第 ${i - 1} 轮旧回合必须已被跨回合收割 markIgnored`);
        assert.equal(prevAccounted.committed, false);
      }
    }
    assert.equal(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY], undefined, "10 个无正文失败回合全程零 QA 假条目");

    const validInput = { title: "第 11 个正常问答" };
    h.startTurn("a1", "t-m2-valid-11");
    await h.turnBefore("a1", "t-m2-valid-11");
    const eleventh = await h.requestMark("a1", validInput);
    assert.equal(eleventh.ok, true, `前 10 个无正文失败回合被收割后，第 11 个正常 mark_qa_topic 不得 CAPACITY: ${JSON.stringify(eleventh)}`);
    let meta = h.paseo.metadataOf("a1");
    let staged = parseQaStagedDocStrict(meta[QA_STAGED_METADATA_KEY], "a1");
    assert.equal(staged!.marks.length, 1, "第 11 个正常标记恰好占 1 枚暂存，旧回合零残留");
    assert.equal(staged!.marks[0]!.title, "第 11 个正常问答");
    assert.equal(staged!.drafts.length, 0);
    h.endTurn("a1");
    appendTimeline(h, "a1", [
      userEntry("t-m2-valid-11", 200, "第 11 个真正需要阅读解答的问题是什么？"),
      markToolEntry("t-m2-valid-11", 201, validInput, "call-m2-valid-11"),
      assistantEntry("t-m2-valid-11", 202, "第 11 个正常回合的完整回答原文，应正常入栏。"),
    ]);
    await h.turnAfter("a1", "t-m2-valid-11", { kind: "completed" });
    meta = h.paseo.metadataOf("a1");
    const qa = parseQaDocStrict(meta[QA_TOPICS_METADATA_KEY], "a1");
    assert.ok(qa, "第 11 个正常回合必须正常入栏");
    assert.deepEqual(Object.keys(qa!.topics), ["qa-1"]);
    assert.equal(qa!.topics["qa-1"]!.title, "第 11 个正常问答");
    assert.equal(qa!.review.unreadCount, 1);
    assert.deepEqual(qa!.topics["qa-1"]!.turnIds, ["t-m2-valid-11"]);
    staged = parseQaStagedDocStrict(meta[QA_STAGED_METADATA_KEY], "a1");
    assert.equal(staged!.marks.length, 0, "正常回合提交后 staged marks 归零无泄漏");
    assert.equal(staged!.drafts.length, 0);
    const archive = new QaArchive(h.archiveRoot);
    for (let i = 1; i <= 10; i += 1) {
      const accounted = await archive.isTurnAccounted("a1", `t-m2-dead-${i}`);
      assert.equal(accounted.ignored, true, `第 ${i} 个无正文失败回合最终必须 markIgnored`);
      assert.equal(accounted.committed, false, `第 ${i} 个无正文失败回合绝不得 committed`);
    }
    const validAccounted = await archive.isTurnAccounted("a1", "t-m2-valid-11");
    assert.equal(validAccounted.committed, true);
    assert.equal(validAccounted.ignored, false);
    await sleep(NEGATIVE_OBSERVATION_MS); // 负向观察窗：已收割旧回合的后台定时器不得再补亮假条目
    const settled = parseQaDocStrict(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY], "a1")!;
    assert.deepEqual(Object.keys(settled.topics), ["qa-1"], "已收割旧回合的后台定时器不得再补亮假条目");
    assert.equal(settled.review.unreadCount, 1);
  } finally {
    await h.dispose();
  }
});

test("R162-r3-REG-1A completed 首读仅 user（无正文无完成 mark）：15ms 后正文与 completed mark 补齐，非终次不得 0ms 删 staged mark/写 markIgnored，退避重试后正常入栏", async () => {
  const h = await createQaHarness({ retryDelaysMs: [10, 20, 40, 80], now: () => 2_810_000_000_000 });
  try {
    const turnId = "t-reg-1a";
    const markInput = { title: "首读仅用户消息的延迟问答" };
    const userText = "为什么首读时间线里只有我的问题？";
    const answerText = "15ms 后补齐的完整回答原文：timeline 投影存在延迟，非终次必须保持 staged 等待退避重试。";
    h.startTurn("a1", turnId);
    const marked = await h.requestMark("a1", markInput);
    assert.equal(marked.ok, true, JSON.stringify(marked));
    h.endTurn("a1");
    h.paseo.setTimeline("a1", [userEntry(turnId, 1, userText)]);
    await h.turnAfter("a1", turnId, { kind: "completed" });
    let meta = h.paseo.metadataOf("a1");
    assert.equal(meta[QA_TOPICS_METADATA_KEY], undefined, "首读不完整不得抢跑提交");
    let staged = parseQaStagedDocStrict(meta[QA_STAGED_METADATA_KEY], "a1");
    assert.equal(staged?.marks.length, 1, "首读仅 user 时绝不 0ms 删除 staged marks");
    assert.equal(staged?.marks[0]!.turnId, turnId);
    let accounted = await new QaArchive(h.archiveRoot).isTurnAccounted("a1", turnId);
    assert.equal(accounted.ignored, false, "首读仅 user 时绝不写永久 archive.markIgnored");
    assert.equal(accounted.committed, false);

    // 场景延迟：15ms 后才补齐正文与 completed mark（模拟 timeline 投影延迟，不是结果轮询）。
    await sleep(15);
    appendTimeline(h, "a1", [
      markToolEntry(turnId, 2, markInput, "call-reg-1a"),
      assistantEntry(turnId, 3, answerText),
    ]);
    const archive = new QaArchive(h.archiveRoot);
    const committed = await waitUntil(async () => {
      const snapshot = h.paseo.metadataOf("a1");
      const doc = parseQaDocStrict(snapshot[QA_TOPICS_METADATA_KEY], "a1");
      const topic = doc?.topics["qa-1"];
      if (!doc || !topic || !topic.turnIds.includes(turnId)) return false;
      const stagedNow = parseQaStagedDocStrict(snapshot[QA_STAGED_METADATA_KEY], "a1");
      if ((stagedNow?.marks.length ?? 0) !== 0 || (stagedNow?.drafts.length ?? 0) !== 0) return false;
      const accountedNow = await archive.isTurnAccounted("a1", turnId);
      return accountedNow.committed === true && accountedNow.ignored === false;
    });
    assert.equal(committed, true, "退避重试必须在有界时间内完成 QA 可见 + staged 清零 + archive committed 写穿");
    meta = h.paseo.metadataOf("a1");
    const qa = parseQaDocStrict(meta[QA_TOPICS_METADATA_KEY], "a1");
    assert.ok(qa, "15ms 后正文与 completed mark 补齐，退避重试必须正常入栏");
    assert.equal(qa!.topics["qa-1"]!.title, "首读仅用户消息的延迟问答");
    assert.equal(qa!.review.unreadCount, 1);
    assert.equal(qa!.review.alertRevision, 1);
    assert.deepEqual(qa!.topics["qa-1"]!.turnIds, [turnId]);
    staged = parseQaStagedDocStrict(meta[QA_STAGED_METADATA_KEY], "a1");
    assert.equal(staged?.marks.length ?? 0, 0, "提交后清理已配对标记");
    accounted = await archive.isTurnAccounted("a1", turnId);
    assert.equal(accounted.committed, true);
    assert.equal(accounted.ignored, false);
    const got = await h.callControl({ agentId: "a1", action: "get_topic", topicId: "qa-1" });
    assert.equal(got.ok, true, JSON.stringify(got));
    assert.equal(got.rounds[0].blocks.find((b: any) => b.role === "assistant" && b.kind === "text")?.text, answerText, "延迟补齐的回答原文完整入档");
  } finally {
    await h.dispose();
  }
});

test("R162-r3-REG-1B completed 首读 user_message + running mark：15ms 后 running 转 completed 且正文补齐，非终次不得 0ms 删 staged mark/写 markIgnored，退避重试后正常入栏", async () => {
  const h = await createQaHarness({ retryDelaysMs: [10, 20, 40, 80], now: () => 2_815_000_000_000 });
  try {
    const turnId = "t-reg-1b";
    const markInput = { title: "运行中标记的延迟问答" };
    const userText = "工具还在运行时，为何只看到 running 标记？";
    const answerText = "15ms 后标记转为 completed 并补齐正文：running 不是终态失败，必须保持 staged 等待重试。";
    h.startTurn("a1", turnId);
    const marked = await h.requestMark("a1", markInput);
    assert.equal(marked.ok, true, JSON.stringify(marked));
    h.endTurn("a1");
    h.paseo.setTimeline("a1", [
      userEntry(turnId, 1, userText),
      markToolEntry(turnId, 2, markInput, "call-reg-1b-running", { status: "running", error: null }),
    ]);
    await h.turnAfter("a1", turnId, { kind: "completed" });
    let meta = h.paseo.metadataOf("a1");
    assert.equal(meta[QA_TOPICS_METADATA_KEY], undefined, "首读仅 running 不得抢跑提交");
    let staged = parseQaStagedDocStrict(meta[QA_STAGED_METADATA_KEY], "a1");
    assert.equal(staged?.marks.length, 1, "首读 user + running mark 时绝不 0ms 删除 staged marks");
    let accounted = await new QaArchive(h.archiveRoot).isTurnAccounted("a1", turnId);
    assert.equal(accounted.ignored, false, "running 不是终态失败，绝不写永久 archive.markIgnored");
    assert.equal(accounted.committed, false);

    // 场景延迟：15ms 后 running 才转 completed 并补齐正文（模拟 timeline 投影延迟，不是结果轮询）。
    await sleep(15);
    appendTimeline(h, "a1", [
      markToolEntry(turnId, 3, markInput, "call-reg-1b-completed", { status: "completed", error: null }),
      assistantEntry(turnId, 4, answerText),
    ]);
    const archive = new QaArchive(h.archiveRoot);
    const committed = await waitUntil(async () => {
      const snapshot = h.paseo.metadataOf("a1");
      const doc = parseQaDocStrict(snapshot[QA_TOPICS_METADATA_KEY], "a1");
      const topic = doc?.topics["qa-1"];
      if (!doc || !topic || !topic.turnIds.includes(turnId)) return false;
      const stagedNow = parseQaStagedDocStrict(snapshot[QA_STAGED_METADATA_KEY], "a1");
      if ((stagedNow?.marks.length ?? 0) !== 0 || (stagedNow?.drafts.length ?? 0) !== 0) return false;
      const accountedNow = await archive.isTurnAccounted("a1", turnId);
      return accountedNow.committed === true && accountedNow.ignored === false;
    });
    assert.equal(committed, true, "退避重试必须在有界时间内完成 running→completed 入栏 + staged 清零 + archive committed 写穿");
    meta = h.paseo.metadataOf("a1");
    const qa = parseQaDocStrict(meta[QA_TOPICS_METADATA_KEY], "a1");
    assert.ok(qa, "running 转 completed 且正文补齐后，退避重试必须正常入栏");
    assert.equal(qa!.topics["qa-1"]!.title, "运行中标记的延迟问答");
    assert.equal(qa!.review.unreadCount, 1);
    assert.deepEqual(qa!.topics["qa-1"]!.turnIds, [turnId]);
    staged = parseQaStagedDocStrict(meta[QA_STAGED_METADATA_KEY], "a1");
    assert.equal(staged?.marks.length ?? 0, 0, "提交后清理已配对标记");
    accounted = await archive.isTurnAccounted("a1", turnId);
    assert.equal(accounted.committed, true);
    assert.equal(accounted.ignored, false);
  } finally {
    await h.dispose();
  }
});

test("R162-r3-REG-2 同回合先误调 mark_qa_topic 失败后改发合法确认卡：首读仅 user + failed mark 时不得连坐删除卡片草稿/写 markIgnored，15ms 后卡与正文补齐确认卡正常晋升为待确认", async () => {
  const h = await createQaHarness({ retryDelaysMs: [10, 20, 40, 80], now: () => 2_820_000_000_000 });
  try {
    const turnId = "t-reg-2";
    const badMarkInput = { title: "误触发的失败标记" };
    const cardInput = validCardInput({ title: "确认执行方案" });
    h.startTurn("a1", turnId);
    const badMark = await h.requestMark("a1", badMarkInput);
    assert.equal(badMark.ok, true, JSON.stringify(badMark));
    const cardStaged = await h.requestChoices("a1", cardInput);
    assert.equal(cardStaged.ok, true, JSON.stringify(cardStaged));
    const stagedBefore = parseQaStagedDocStrict(h.paseo.metadataOf("a1")[QA_STAGED_METADATA_KEY], "a1");
    assert.equal(stagedBefore!.marks.length, 1);
    assert.equal(stagedBefore!.drafts.length, 1);
    h.endTurn("a1");
    h.paseo.setTimeline("a1", [
      userEntry(turnId, 1, "请确认执行方案后继续"),
      markToolEntry(turnId, 2, badMarkInput, "call-reg-2-bad", { status: "failed", error: { message: "mark tool failed" } }),
    ]);
    await h.turnAfter("a1", turnId, { kind: "completed" });
    let meta = h.paseo.metadataOf("a1");
    assert.equal(meta[QA_TOPICS_METADATA_KEY], undefined, "首读不完整不得抢跑提交");
    let staged = parseQaStagedDocStrict(meta[QA_STAGED_METADATA_KEY], "a1");
    assert.equal(staged?.drafts.length, 1, "同回合失败 mark 不得连坐销毁合法确认卡草稿");
    assert.equal(staged?.drafts[0]!.cardId, cardStaged.cardId);
    assert.equal(staged?.marks.length, 1, "非终次不得 0ms 删除 staged marks");
    let accounted = await new QaArchive(h.archiveRoot).isTurnAccounted("a1", turnId);
    assert.equal(accounted.ignored, false, "不得提前写永久 archive.markIgnored");
    assert.equal(accounted.committed, false);
    assert.equal((meta["session-workbench-choices"] as any)?.cards?.[cardStaged.cardId], undefined, "首读尚未晋升卡片");

    // 场景延迟：15ms 后确认卡 completed 调用与正文才补齐（模拟 timeline 投影延迟，不是结果轮询）。
    await sleep(15);
    appendTimeline(h, "a1", [
      toolEntry(turnId, 3, cardInput, { callId: "call-reg-2-card" }),
      assistantEntry(turnId, 4, "请确认后我继续执行。"),
    ]);
    const archive = new QaArchive(h.archiveRoot);
    const committed = await waitUntil(async () => {
      const snapshot = h.paseo.metadataOf("a1");
      const doc = parseQaDocStrict(snapshot[QA_TOPICS_METADATA_KEY], "a1");
      const topic = doc?.topics["qa-1"];
      if (!doc || !topic || !(topic.awaiting?.cardIds ?? []).includes(cardStaged.cardId)) return false;
      const choicesNow: any = snapshot["session-workbench-choices"];
      if (choicesNow?.cards?.[cardStaged.cardId]?.cardId !== cardStaged.cardId) return false;
      const stagedNow = parseQaStagedDocStrict(snapshot[QA_STAGED_METADATA_KEY], "a1");
      if ((stagedNow?.marks.length ?? 0) !== 0 || (stagedNow?.drafts.length ?? 0) !== 0) return false;
      const accountedNow = await archive.isTurnAccounted("a1", turnId);
      return accountedNow.committed === true && accountedNow.ignored === false;
    });
    assert.equal(committed, true, "退避重试必须在有界时间内完成确认卡晋升 + staged 清零 + archive committed 写穿");
    meta = h.paseo.metadataOf("a1");
    const qa = parseQaDocStrict(meta[QA_TOPICS_METADATA_KEY], "a1");
    assert.ok(qa, "确认卡与正文补齐后必须正常入栏为待确认");
    const topic = qa!.topics["qa-1"]!;
    assert.deepEqual(topic.awaiting?.cardIds, [cardStaged.cardId], "确认卡挂载 pending awaiting");
    assert.equal(qa!.review.pendingCount, 1);
    assert.equal(qa!.review.unreadCount, 0);
    const choices: any = meta["session-workbench-choices"];
    assert.equal(choices.cards[cardStaged.cardId]?.cardId, cardStaged.cardId, "确认卡正式晋升到 choices");
    assert.deepEqual(topic.cardBindings.map((b: any) => b.callId), ["call-reg-2-card"]);
    staged = parseQaStagedDocStrict(meta[QA_STAGED_METADATA_KEY], "a1");
    assert.equal(staged?.drafts.length ?? 0, 0, "已晋升草稿清理");
    assert.equal(staged?.marks.length ?? 0, 0, "同回合失败 mark 随提交清理");
    accounted = await archive.isTurnAccounted("a1", turnId);
    assert.equal(accounted.committed, true);
    assert.equal(accounted.ignored, false);
    const got = await h.callControl({ agentId: "a1", action: "get_topic", topicId: "qa-1" });
    assert.equal(got.ok, true, JSON.stringify(got));
    assert.equal(got.rounds.length, 1);
    assert.equal(got.rounds[0].blocks.find((b: any) => b.role === "assistant" && b.kind === "text")?.text, "请确认后我继续执行。");
  } finally {
    await h.dispose();
  }
});

test("R162-r3-REG-3 同回合第 1 次 mark_qa_topic 失败、第 2 次成功并输出正文：首读仅 user + failed mark #1 时不得吞掉整回合，15ms 后 completed mark #2 + 正文补齐按第 2 次标记正常入栏", async () => {
  const h = await createQaHarness({ retryDelaysMs: [10, 20, 40, 80], now: () => 2_825_000_000_000 });
  try {
    const turnId = "t-reg-3";
    const badMarkInput = { title: "第一次失败标记" };
    const goodMarkInput = { title: "第二次成功标记" };
    const answerText = "第二次标记成功后的完整回答原文：第一次工具调用失败不应吞掉整个回合。";
    h.startTurn("a1", turnId);
    const badMark = await h.requestMark("a1", badMarkInput);
    assert.equal(badMark.ok, true, JSON.stringify(badMark));
    const goodMark = await h.requestMark("a1", goodMarkInput);
    assert.equal(goodMark.ok, true, JSON.stringify(goodMark));
    const stagedBefore = parseQaStagedDocStrict(h.paseo.metadataOf("a1")[QA_STAGED_METADATA_KEY], "a1");
    assert.equal(stagedBefore!.marks.length, 2, "前提：同回合两次 mark_qa_topic 均已暂存");
    h.endTurn("a1");
    h.paseo.setTimeline("a1", [
      userEntry(turnId, 1, "请解释为什么第一次标记失败后第二次还能成功？"),
      markToolEntry(turnId, 2, badMarkInput, "call-reg-3-bad", { status: "failed", error: { message: "first mark failed" } }),
    ]);
    await h.turnAfter("a1", turnId, { kind: "completed" });
    let meta = h.paseo.metadataOf("a1");
    assert.equal(meta[QA_TOPICS_METADATA_KEY], undefined, "首读不完整不得抢跑提交");
    let staged = parseQaStagedDocStrict(meta[QA_STAGED_METADATA_KEY], "a1");
    assert.equal(staged?.marks.length, 2, "首读仅投影出 failed mark #1 时，非终次不得 0ms 删除任何 staged mark");
    let accounted = await new QaArchive(h.archiveRoot).isTurnAccounted("a1", turnId);
    assert.equal(accounted.ignored, false, "不得因第 1 次失败提前写永久 archive.markIgnored");
    assert.equal(accounted.committed, false);

    // 场景延迟：15ms 后 completed mark #2 与正文才补齐（模拟 timeline 投影延迟，不是结果轮询）。
    await sleep(15);
    appendTimeline(h, "a1", [
      markToolEntry(turnId, 3, goodMarkInput, "call-reg-3-good", { status: "completed", error: null }),
      assistantEntry(turnId, 4, answerText),
    ]);
    const archive = new QaArchive(h.archiveRoot);
    const committed = await waitUntil(async () => {
      const snapshot = h.paseo.metadataOf("a1");
      const doc = parseQaDocStrict(snapshot[QA_TOPICS_METADATA_KEY], "a1");
      const topic = doc?.topics["qa-1"];
      if (!doc || !topic || !topic.turnIds.includes(turnId)) return false;
      const stagedNow = parseQaStagedDocStrict(snapshot[QA_STAGED_METADATA_KEY], "a1");
      if ((stagedNow?.marks.length ?? 0) !== 0 || (stagedNow?.drafts.length ?? 0) !== 0) return false;
      const accountedNow = await archive.isTurnAccounted("a1", turnId);
      return accountedNow.committed === true && accountedNow.ignored === false;
    });
    assert.equal(committed, true, "退避重试必须在有界时间内完成第二次标记入栏 + staged 清零 + archive committed 写穿");
    meta = h.paseo.metadataOf("a1");
    const qa = parseQaDocStrict(meta[QA_TOPICS_METADATA_KEY], "a1");
    assert.ok(qa, "completed mark #2 与正文补齐后必须正常入栏");
    assert.equal(qa!.topics["qa-1"]!.title, "第二次成功标记", "按第 2 次成功标记的标题建题");
    assert.equal(qa!.review.unreadCount, 1);
    assert.equal(qa!.review.alertRevision, 1);
    assert.deepEqual(qa!.topics["qa-1"]!.turnIds, [turnId]);
    staged = parseQaStagedDocStrict(meta[QA_STAGED_METADATA_KEY], "a1");
    assert.equal(staged?.marks.length ?? 0, 0, "成功提交后本回合全部标记清理");
    accounted = await archive.isTurnAccounted("a1", turnId);
    assert.equal(accounted.committed, true);
    assert.equal(accounted.ignored, false);
    const got = await h.callControl({ agentId: "a1", action: "get_topic", topicId: "qa-1" });
    assert.equal(got.ok, true, JSON.stringify(got));
    assert.equal(got.rounds[0].blocks.find((b: any) => b.role === "assistant" && b.kind === "text")?.text, answerText, "正文原文完整入档");
  } finally {
    await h.dispose();
  }
});

test("R162-r3-REAP-CAP mark_qa_topic 8 枚上限校验前主动收割旧回合：不依赖 turn.before 同步连跑 10 个无正文失败回合不 CAPACITY，第 11 个正常入栏且暂存归零", async () => {
  const now = 2_830_000_000_000;
  const h = await createQaHarness({ now: () => now, retryDelaysMs: [3_600_000] });
  try {
    for (let i = 1; i <= 10; i += 1) {
      const turnId = `t-sync-dead-${i}`;
      const markInput = { title: `同步连跑失败标记 ${i}` };
      h.startTurn("a1", turnId);
      const staged = await h.requestMark("a1", markInput);
      assert.equal(staged.ok, true, `第 ${i} 轮 mark_qa_topic 必须在上限校验前收割旧回合后成功: ${JSON.stringify(staged)}`);
      h.endTurn("a1");
      appendTimeline(h, "a1", [
        userEntry(turnId, i * 10, `同步连跑第 ${i} 轮：工具失败且没有正文`),
        markToolEntry(turnId, i * 10 + 1, markInput, `call-sync-failed-${i}`, { status: "failed", error: { message: "mark tool failed" } }),
      ]);
      await h.turnAfter("a1", turnId, { kind: "completed" });
      const marksAfter = parseQaStagedDocStrict(h.paseo.metadataOf("a1")[QA_STAGED_METADATA_KEY], "a1")?.marks ?? [];
      assert.equal(marksAfter.length, 1, `第 ${i} 轮首读仅失败 mark 且无正文：保持等待退避，旧回合不滞留`);
      assert.equal(marksAfter[0]!.turnId, turnId);
      const archive = new QaArchive(h.archiveRoot);
      if (i > 1) {
        const prev = await archive.isTurnAccounted("a1", `t-sync-dead-${i - 1}`);
        assert.equal(prev.ignored, true, `第 ${i - 1} 轮旧回合已被 mark_qa_topic 收割 markIgnored`);
        assert.equal(prev.committed, false);
      }
    }
    const archive = new QaArchive(h.archiveRoot);
    assert.equal((await archive.isTurnAccounted("a1", "t-sync-dead-10")).ignored, false, "第 10 轮仍在退避窗口内");
    assert.equal(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY], undefined, "10 个无正文失败回合零 QA 假条目");

    const validInput = { title: "同步连跑第 11 个正常问答" };
    h.startTurn("a1", "t-sync-valid-11");
    const eleventh = await h.requestMark("a1", validInput);
    assert.equal(eleventh.ok, true, `第 11 个正常 mark_qa_topic 不得 CAPACITY: ${JSON.stringify(eleventh)}`);
    assert.equal((await archive.isTurnAccounted("a1", "t-sync-dead-10")).ignored, true, "第 11 轮暂存前已收割第 10 轮旧回合");
    let staged = parseQaStagedDocStrict(h.paseo.metadataOf("a1")[QA_STAGED_METADATA_KEY], "a1");
    assert.equal(staged!.marks.length, 1, "第 11 轮正常标记恰好占 1 枚");
    assert.equal(staged!.marks[0]!.title, "同步连跑第 11 个正常问答");
    h.endTurn("a1");
    appendTimeline(h, "a1", [
      userEntry("t-sync-valid-11", 300, "同步连跑第 11 轮真正需要阅读解答的问题是什么？"),
      markToolEntry("t-sync-valid-11", 301, validInput, "call-sync-valid-11"),
      assistantEntry("t-sync-valid-11", 302, "同步连跑第 11 轮完整回答原文，应正常入栏。"),
    ]);
    await h.turnAfter("a1", "t-sync-valid-11", { kind: "completed" });
    const meta = h.paseo.metadataOf("a1");
    const qa = parseQaDocStrict(meta[QA_TOPICS_METADATA_KEY], "a1");
    assert.ok(qa, "第 11 个正常回合必须正常入栏");
    assert.deepEqual(Object.keys(qa!.topics), ["qa-1"]);
    assert.equal(qa!.topics["qa-1"]!.title, "同步连跑第 11 个正常问答");
    assert.equal(qa!.review.unreadCount, 1);
    staged = parseQaStagedDocStrict(meta[QA_STAGED_METADATA_KEY], "a1");
    assert.equal(staged!.marks.length, 0, "提交后 staged marks 归零无泄漏");
    assert.equal(staged!.drafts.length, 0);
    for (let i = 1; i <= 10; i += 1) {
      const accounted = await archive.isTurnAccounted("a1", `t-sync-dead-${i}`);
      assert.equal(accounted.ignored, true);
      assert.equal(accounted.committed, false);
    }
    assert.equal((await archive.isTurnAccounted("a1", "t-sync-valid-11")).committed, true);
  } finally {
    await h.dispose();
  }
});

test("R162-r3-REAP-ONBEFORE onTurnBefore 主动收割旧回合：旧回合正文与 completed mark 稍后补齐时正常补提交不丢单", async () => {
  const archiveRoot = mkdtempSync(join(tmpdir(), "sw-r162-r3-reap-"));
  const now = 2_835_000_000_000;
  const h = await createQaHarness({ archiveRoot, now: () => now, retryDelaysMs: [3_600_000] });
  try {
    const turnId = "t-old-late-body";
    const markInput = { title: "旧回合稍后补齐的问答" };
    const answerText = "旧回合稍后补齐的完整回答原文。";
    h.startTurn("a1", turnId);
    await h.turnBefore("a1", turnId);
    const marked = await h.requestMark("a1", markInput);
    assert.equal(marked.ok, true, JSON.stringify(marked));
    h.endTurn("a1");
    h.paseo.setTimeline("a1", [userEntry(turnId, 1, "旧回合的问题先落盘，正文与完成标记稍后到")]);
    await h.turnAfter("a1", turnId, { kind: "completed" });
    let meta = h.paseo.metadataOf("a1");
    assert.equal(meta[QA_TOPICS_METADATA_KEY], undefined);
    assert.equal(parseQaStagedDocStrict(meta[QA_STAGED_METADATA_KEY], "a1")!.marks.length, 1);
    let accounted = await new QaArchive(archiveRoot).isTurnAccounted("a1", turnId);
    assert.equal(accounted.ignored, false);
    assert.equal(accounted.committed, false);

    // 场景延迟：15ms 后旧回合正文与 completed mark 才补齐（模拟延迟落盘，不是结果轮询；随后 turnBefore 前台等待收割完整落定）。
    await sleep(15);
    appendTimeline(h, "a1", [
      markToolEntry(turnId, 2, markInput, "call-old-late-body"),
      assistantEntry(turnId, 3, answerText),
    ]);
    h.startTurn("a1", "t-next");
    await h.turnBefore("a1", "t-next");
    meta = h.paseo.metadataOf("a1");
    const qa = parseQaDocStrict(meta[QA_TOPICS_METADATA_KEY], "a1");
    assert.ok(qa, "旧回合正文已落盘：新回合 turn.before 主动收割必须正常补提交不丢单");
    assert.equal(qa!.topics["qa-1"]!.title, "旧回合稍后补齐的问答");
    assert.equal(qa!.review.unreadCount, 1);
    assert.deepEqual(qa!.topics["qa-1"]!.turnIds, [turnId]);
    assert.equal(parseQaStagedDocStrict(meta[QA_STAGED_METADATA_KEY], "a1")!.marks.length, 0);
    accounted = await new QaArchive(archiveRoot).isTurnAccounted("a1", turnId);
    assert.equal(accounted.committed, true);
    assert.equal(accounted.ignored, false);
    const journal = await new QaArchive(archiveRoot).loadJournal("a1");
    assert.equal(journal?.pendingTurns.includes(turnId) ?? false, false, "旧 pending turn 已清");
    const got = await h.callControl({ agentId: "a1", action: "get_topic", topicId: "qa-1" });
    assert.equal(got.ok, true, JSON.stringify(got));
    assert.equal(got.rounds[0].blocks.find((b: any) => b.role === "assistant" && b.kind === "text")?.text, answerText);
  } finally {
    await h.dispose();
    rmSync(archiveRoot, { recursive: true, force: true });
  }
});

test("R162-r3-FINAL 退避耗尽触发 finalAttempt 终次回收：completed 无正文且仅失败 mark 与未配对卡片草稿 → 清理本回合孤儿 marks/drafts、写 ignored、清 pending journal，零 QA 零重试回亮", async () => {
  const archiveRoot = mkdtempSync(join(tmpdir(), "sw-r162-r3-final-"));
  const now = 2_840_000_000_000;
  const h = await createQaHarness({ archiveRoot, now: () => now, retryDelaysMs: [8, 12], maxRetryWindowMs: 60_000 });
  try {
    const turnId = "t-final-exhaust";
    const badMarkInput = { title: "退避耗尽终次回收" };
    const cardInput = validCardInput({ title: "永不成卡的孤儿草稿" });
    h.startTurn("a1", turnId);
    await h.turnBefore("a1", turnId);
    const marked = await h.requestMark("a1", badMarkInput);
    assert.equal(marked.ok, true, JSON.stringify(marked));
    const cardStaged = await h.requestChoices("a1", cardInput);
    assert.equal(cardStaged.ok, true, JSON.stringify(cardStaged));
    h.endTurn("a1");
    h.paseo.setTimeline("a1", [
      userEntry(turnId, 1, "退避耗尽也不能留下孤儿暂存"),
      markToolEntry(turnId, 2, badMarkInput, "call-final-bad", { status: "failed", error: { message: "mark tool failed" } }),
    ]);
    await h.turnAfter("a1", turnId, { kind: "completed" });
    let meta = h.paseo.metadataOf("a1");
    let staged = parseQaStagedDocStrict(meta[QA_STAGED_METADATA_KEY], "a1");
    assert.equal(staged?.marks.length, 1, "首读非终次保持 staged mark 等待退避");
    assert.equal(staged?.drafts.length, 1, "首读非终次保持 staged 卡片草稿等待退避");
    assert.equal(meta[QA_TOPICS_METADATA_KEY], undefined);
    let accounted = await new QaArchive(archiveRoot).isTurnAccounted("a1", turnId);
    assert.equal(accounted.ignored, false, "退避窗口内不得提前 markIgnored");
    assert.equal(accounted.committed, false);

    // R162-r4：等待退避耗尽终次回收的完整终态——staged marks/drafts 清零 + archive ignored 写穿 + pending journal 清理，
    // 不得在 archive.markIgnored 落盘前用固定 sleep 抢跑断言。
    const archive = new QaArchive(archiveRoot);
    const finalSettled = await waitUntil(async () => {
      const snapshot = h.paseo.metadataOf("a1");
      if (snapshot[QA_TOPICS_METADATA_KEY] !== undefined) return false;
      const stagedNow = parseQaStagedDocStrict(snapshot[QA_STAGED_METADATA_KEY], "a1");
      if ((stagedNow?.marks.length ?? 0) !== 0 || (stagedNow?.drafts.length ?? 0) !== 0) return false;
      const accountedNow = await archive.isTurnAccounted("a1", turnId);
      if (accountedNow.ignored !== true || accountedNow.committed !== false) return false;
      const journalNow = await archive.loadJournal("a1");
      return !(journalNow?.pendingTurns.includes(turnId) ?? false);
    });
    assert.equal(finalSettled, true, "退避耗尽终次回收必须在有界时间内完成 staged/archive ignored/journal 完整终态落定");
    meta = h.paseo.metadataOf("a1");
    assert.equal(meta[QA_TOPICS_METADATA_KEY], undefined, "终次回收后仍零 QA 主题、零假条目");
    staged = parseQaStagedDocStrict(meta[QA_STAGED_METADATA_KEY], "a1");
    assert.equal(staged?.marks.length ?? 0, 0, "终次回收必须清理该 turnId 孤儿 staged marks");
    assert.equal(staged?.drafts.length ?? 0, 0, "终次回收必须清理该 turnId 孤儿 staged drafts");
    accounted = await archive.isTurnAccounted("a1", turnId);
    assert.equal(accounted.ignored, true, "退避耗尽必须以 archive.markIgnored 落定");
    assert.equal(accounted.committed, false);
    const journal = await archive.loadJournal("a1");
    assert.equal(journal?.pendingTurns.includes(turnId) ?? false, false, "终次回收必须清 pending journal");
    assertPillHidden(meta, "a1", now);
    await sleep(NEGATIVE_OBSERVATION_MS); // 负向观察窗：终次回收后不得再无限重试/回亮假条目
    assert.equal(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY], undefined, "终次回收后不得再无限重试/回亮假条目");
    assert.equal(parseQaStagedDocStrict(h.paseo.metadataOf("a1")[QA_STAGED_METADATA_KEY], "a1")?.marks.length ?? 0, 0);
  } finally {
    await h.dispose();
    rmSync(archiveRoot, { recursive: true, force: true });
  }
});

test("R162-r3-RECOVER recoverAgent/recoverJournalTurns 对齐 finalAttempt：未超时的无正文完成标记保持有界等待，超时后回收孤儿 staged marks/drafts、markIgnored 并清 pending journal，零 QA 假条目", async () => {
  // A) recoverAgent 的暂存 TTL 到期路径
  {
    const archiveRoot = mkdtempSync(join(tmpdir(), "sw-r162-r3-recover-ttl-"));
    let now = 2_860_000_000_000;
    const h = await createQaHarness({ archiveRoot, now: () => now, retryDelaysMs: [3_600_000], stagingTtlMs: 50, recoverySweepMs: 0 });
    try {
      const turnId = "t-recover-ttl";
      const markInput = { title: "恢复期超时孤儿标记" };
      const cardInput = validCardInput({ title: "恢复期超时孤儿草稿" });
      h.startTurn("a1", turnId);
      await h.turnBefore("a1", turnId);
      assert.equal((await h.requestMark("a1", markInput)).ok, true);
      assert.equal((await h.requestChoices("a1", cardInput)).ok, true);
      h.endTurn("a1");
      // 掉钩子：不调用 turnAfter；时间线有 completed mark 调用但助手正文始终未落盘，卡片调用未完成。
      h.paseo.setTimeline("a1", [
        userEntry(turnId, 1, "掉钩子后恢复扫描的真实问题"),
        markToolEntry(turnId, 2, markInput, "call-recover-ttl"),
      ]);
      await h.qa.recoverAll();
      let meta = h.paseo.metadataOf("a1");
      assert.equal(meta[QA_TOPICS_METADATA_KEY], undefined, "恢复扫描绝不抢跑建主题");
      let staged = parseQaStagedDocStrict(meta[QA_STAGED_METADATA_KEY], "a1");
      assert.equal(staged?.marks.length, 1, "未到 TTL 的 completed 无正文标记必须保持有界等待，不再恢复首读即清理");
      assert.equal(staged?.drafts.length, 1, "未到 TTL 的孤儿草稿保持等待");
      const archive = new QaArchive(archiveRoot);
      let accounted = await archive.isTurnAccounted("a1", turnId);
      assert.equal(accounted.ignored, false, "未超时不得提前写永久 markIgnored");
      assert.equal(accounted.committed, false);
      const journalBefore = await archive.loadJournal("a1");
      assert.equal(journalBefore?.pendingTurns.includes(turnId), true, "pending journal 仍在等待恢复");

      now += 60;
      await h.qa.recoverAll();
      meta = h.paseo.metadataOf("a1");
      assert.equal(meta[QA_TOPICS_METADATA_KEY], undefined, "超时仍无正文：终次回收后零 QA 假条目");
      staged = parseQaStagedDocStrict(meta[QA_STAGED_METADATA_KEY], "a1");
      assert.equal(staged?.marks.length ?? 0, 0, "TTL 到期经 finalAttempt 回收孤儿 staged marks");
      assert.equal(staged?.drafts.length ?? 0, 0, "TTL 到期经 finalAttempt 回收孤儿 turnId staged drafts");
      accounted = await archive.isTurnAccounted("a1", turnId);
      assert.equal(accounted.ignored, true, "终次回收必须写 archive.markIgnored");
      assert.equal(accounted.committed, false);
      const journalAfter = await archive.loadJournal("a1");
      assert.equal(journalAfter?.pendingTurns.includes(turnId) ?? false, false, "终次回收必须清 pending journal");
      assertPillHidden(meta, "a1", now);
    } finally {
      await h.dispose();
      rmSync(archiveRoot, { recursive: true, force: true });
    }
  }

  // B) recoverJournalTurns 的 maxRetryWindowMs 超时路径（暂存 TTL 尚远未到，只能由 journal 超时触发终次回收）
  {
    const archiveRoot = mkdtempSync(join(tmpdir(), "sw-r162-r3-recover-journal-"));
    let now = 2_870_000_000_000;
    const h = await createQaHarness({ archiveRoot, now: () => now, retryDelaysMs: [3_600_000], stagingTtlMs: 600_000, maxRetryWindowMs: 50, recoverySweepMs: 0 });
    try {
      const turnId = "t-recover-journal";
      const markInput = { title: "journal 超时终次回收" };
      h.startTurn("a1", turnId);
      await h.turnBefore("a1", turnId);
      assert.equal((await h.requestMark("a1", markInput)).ok, true);
      h.endTurn("a1");
      h.paseo.setTimeline("a1", [
        userEntry(turnId, 1, "只有 completed 标记但正文迟迟未落盘的问题"),
        markToolEntry(turnId, 2, markInput, "call-recover-journal"),
      ]);
      await h.qa.recoverAll();
      let meta = h.paseo.metadataOf("a1");
      assert.equal(meta[QA_TOPICS_METADATA_KEY], undefined);
      let staged = parseQaStagedDocStrict(meta[QA_STAGED_METADATA_KEY], "a1");
      assert.equal(staged?.marks.length, 1, "journal 未超时：保持 staged 等待正文落盘");
      const archive = new QaArchive(archiveRoot);
      let accounted = await archive.isTurnAccounted("a1", turnId);
      assert.equal(accounted.ignored, false, "journal 未超时不得提前 markIgnored");
      assert.equal(accounted.committed, false);
      assert.equal((await archive.loadJournal("a1"))?.pendingTurns.includes(turnId), true);

      now += 60; // > maxRetryWindowMs(50)，但远小于 stagingTtlMs(600000)
      await h.qa.recoverAll();
      meta = h.paseo.metadataOf("a1");
      assert.equal(meta[QA_TOPICS_METADATA_KEY], undefined, "journal 超时仍无正文：零 QA 假条目");
      staged = parseQaStagedDocStrict(meta[QA_STAGED_METADATA_KEY], "a1");
      assert.equal(staged?.marks.length ?? 0, 0, "recoverJournalTurns 超时必须经 finalAttempt 回收孤儿 staged marks");
      accounted = await archive.isTurnAccounted("a1", turnId);
      assert.equal(accounted.ignored, true, "recoverJournalTurns 超时终次回收必须写 archive.markIgnored");
      assert.equal(accounted.committed, false);
      const journalAfter = await archive.loadJournal("a1");
      assert.equal(journalAfter?.pendingTurns.includes(turnId) ?? false, false, "recoverJournalTurns 超时必须清 pending journal");
      assertPillHidden(meta, "a1", now);
    } finally {
      await h.dispose();
      rmSync(archiveRoot, { recursive: true, force: true });
    }
  }
});

test("R162-r3-E1-NULL-NON-COMPLETED turn.after(null, failed/canceled/cancelled/aborted) 绝不调用 recoverNullDrafts：仅清 null 暂存条目，零假条目、零 committed 归档、既有主题 unreadCount/alertRevision 与字节原样", async () => {
  const variants: Array<{ name: string; outcome: any }> = [
    { name: "failed", outcome: { kind: "failed", error: { message: "provider crashed" } } },
    { name: "canceled", outcome: { kind: "canceled", reason: "user" } },
    { name: "cancelled", outcome: { kind: "cancelled" } },
    { name: "aborted", outcome: { kind: "aborted" } },
  ];
  for (const variant of variants) {
    const archiveRoot = mkdtempSync(join(tmpdir(), `sw-r162-r3-e1-${variant.name}-`));
    const now = 2_850_000_000_000;
    const h = await createQaHarness({ archiveRoot, now: () => now, retryDelaysMs: [3_600_000] });
    try {
      // 既有真实主题正控：unreadCount=1 / alertRevision=1
      h.startTurn("a1", "t-base");
      const baseMark = await h.requestMark("a1", { title: "已有真实主题" });
      assert.equal(baseMark.ok, true, JSON.stringify(baseMark));
      h.endTurn("a1");
      h.paseo.setTimeline("a1", [
        userEntry("t-base", 1, "已有的真实提问"),
        markToolEntry("t-base", 2, { title: "已有真实主题" }, "call-base-mark"),
        assistantEntry("t-base", 3, "已有的真实回答原文。"),
      ]);
      await h.turnAfter("a1", "t-base", { kind: "completed" });
      const beforeMeta = h.paseo.metadataOf("a1");
      const beforeQa = parseQaDocStrict(beforeMeta[QA_TOPICS_METADATA_KEY], "a1");
      assert.ok(beforeQa, "前提：已有真实主题");
      assert.equal(beforeQa!.review.unreadCount, 1);
      assert.equal(beforeQa!.review.alertRevision, 1);
      assert.deepEqual(beforeQa!.topics["qa-1"]!.turnIds, ["t-base"]);
      assert.equal(JSON.stringify(beforeMeta).includes("幽灵"), false, "前提：暂存期零幽灵正文/标记泄漏进已有 metadata");

      // activeTurn=null 且无 turn.before 记忆 → null mark 与 null draft 暂存
      h.paseo.ensure("a1").activeTurn = null;
      const ghostMarkInput = { title: "幽灵假条目" };
      const ghostCardInput = validCardInput({ title: "幽灵确认卡" });
      const ghostMark = await h.requestMark("a1", ghostMarkInput);
      assert.equal(ghostMark.ok, true, JSON.stringify(ghostMark));
      const ghostCard = await h.requestChoices("a1", ghostCardInput);
      assert.equal(ghostCard.ok, true, JSON.stringify(ghostCard));
      const stagedGhost = parseQaStagedDocStrict(h.paseo.metadataOf("a1")[QA_STAGED_METADATA_KEY], "a1");
      assert.equal(stagedGhost!.marks.length, 1);
      assert.equal(stagedGhost!.marks[0]!.turnId, null, "前提：null mark");
      assert.equal(stagedGhost!.drafts.length, 1);
      assert.equal(stagedGhost!.drafts[0]!.turnId, null, "前提：null draft");
      const beforeQaDump = JSON.stringify(beforeMeta[QA_TOPICS_METADATA_KEY]);
      const beforeChoicesDump = JSON.stringify(beforeMeta["session-workbench-choices"]);
      const writesBefore = h.paseo.calls.setMetadata.length;

      // 时间线里存在一个带 completed mark/card 调用与正文的“幽灵回合”，旧实现 recoverNullDrafts 会据此 3/3 假提交。
      h.paseo.setTimeline("a1", [
        userEntry("t-ghost", 1, "幽灵回合的用户消息"),
        markToolEntry("t-ghost", 2, ghostMarkInput, "call-ghost-mark", { status: "completed", error: null }),
        toolEntry("t-ghost", 3, ghostCardInput, { callId: "call-ghost-card", status: "completed", error: null }),
        assistantEntry("t-ghost", 4, "幽灵回合的助手正文，绝不得被失败/null 终态补提交。"),
      ]);
      const outcome = variant.outcome;
      await h.turnAfter("a1", null, outcome);
      await sleep(NEGATIVE_OBSERVATION_MS); // 负向观察窗：null 非完成终态绝不迟到补提交幽灵条目/归档
      const meta = h.paseo.metadataOf("a1");
      assert.equal(JSON.stringify(meta[QA_TOPICS_METADATA_KEY]), beforeQaDump, `${variant.name}: 既有 QA 主题字节必须原样（零 committed 归档/零新主题）`);
      const qa = parseQaDocStrict(meta[QA_TOPICS_METADATA_KEY], "a1")!;
      assert.deepEqual(Object.keys(qa.topics), ["qa-1"], `${variant.name}: 绝不创建幽灵 qa-2`);
      assert.equal(qa.review.unreadCount, 1, `${variant.name}: unreadCount 不得递增`);
      assert.equal(qa.review.alertRevision, 1, `${variant.name}: alertRevision 不得递增`);
      assert.equal(qa.review.pendingCount, 0, `${variant.name}: 不得出现幽灵待确认`);
      assert.deepEqual(qa.topics["qa-1"]!.turnIds, ["t-base"]);
      assert.equal(qa.topics["qa-1"]!.unreadAssistant, true, `${variant.name}: 既有主题未读状态不变`);
      assert.equal(JSON.stringify(meta["session-workbench-choices"]), beforeChoicesDump, `${variant.name}: choices 不得晋升幽灵卡`);
      const stagedAfter = parseQaStagedDocStrict(meta[QA_STAGED_METADATA_KEY], "a1");
      assert.equal(stagedAfter?.marks.length ?? 0, 0, `${variant.name}: null marks 必须清理`);
      assert.equal(stagedAfter?.drafts.length ?? 0, 0, `${variant.name}: null drafts 必须清理`);
      assert.equal(parseQaStagedDocStrict(meta[QA_STAGED_METADATA_KEY], "a1")!.nextStageSeq >= 2, true, "暂存占号水位不回退");
      assert.deepEqual(qa.review.items.map((item: any) => item.topicId), ["qa-1"], `${variant.name}: 可行动列表只含既有真实主题`);
      const archive = new QaArchive(archiveRoot);
      const ghostAccounted = await archive.isTurnAccounted("a1", "t-ghost");
      assert.equal(ghostAccounted.committed, false, `${variant.name}: 幽灵回合绝不得写 committed 归档`);
      assert.equal(ghostAccounted.ignored, false, `${variant.name}: null 终态不对幽灵 turn 写 ignored`);
      assert.equal(await archive.loadTopic("a1", "qa-2"), null, `${variant.name}: 不产生幽灵主题归档`);
      const baseAccounted = await archive.isTurnAccounted("a1", "t-base");
      assert.equal(baseAccounted.committed, true, `${variant.name}: 既有真实归档不受影响`);
      // 仅 staged 被清理，绝不写 QA/choices
      const writes = h.paseo.calls.setMetadata.slice(writesBefore);
      assert.equal(writes.length, 1, `${variant.name}: null 终态清理只允许一笔 staged 清理事务`);
      assert.deepEqual(Object.keys(writes[0]!.patch), [QA_STAGED_METADATA_KEY], `${variant.name}: 清理事务绝不触碰 QA/choices`);
    } finally {
      await h.dispose();
      rmSync(archiveRoot, { recursive: true, force: true });
    }
  }
});

test("R162-r2-S1 turn.after(turnId=null) 且仅暂存 null marks：必须与 null drafts 对齐进入恢复流程，不得早退", async () => {
  const now = 2_790_000_000_000;
  const h = await createQaHarness({ now: () => now, retryDelaysMs: [3_600_000] });
  try {
    h.paseo.ensure("a1").activeTurn = null;
    const markInput = { title: "空回合号也能恢复" };
    const marked = await h.requestMark("a1", markInput);
    assert.equal(marked.ok, true, JSON.stringify(marked));
    let staged = parseQaStagedDocStrict(h.paseo.metadataOf("a1")[QA_STAGED_METADATA_KEY], "a1");
    assert.equal(staged!.marks.length, 1);
    assert.equal(staged!.marks[0]!.turnId, null, "前提：仅存在 turnId=null 的 mark，且没有 null draft");
    h.endTurn("a1");
    h.paseo.setTimeline("a1", [
      userEntry("t-null-mark", 1, "只有 null mark 暂存时如何恢复？"),
      markToolEntry("t-null-mark", 2, markInput, "call-null-mark"),
      assistantEntry("t-null-mark", 3, "turn.after 必须检查 null marks 并进入 recoverNullDrafts 补提交。"),
    ]);
    await h.turnAfter("a1", null, { kind: "completed" });
    const meta = h.paseo.metadataOf("a1");
    const qa = parseQaDocStrict(meta[QA_TOPICS_METADATA_KEY], "a1");
    assert.ok(qa, "仅 null marks 时 turn.after(null) 应触发恢复并提交真实问答");
    assert.equal(qa!.topics["qa-1"]!.title, "空回合号也能恢复");
    assert.equal(qa!.review.unreadCount, 1);
    staged = parseQaStagedDocStrict(meta[QA_STAGED_METADATA_KEY], "a1");
    assert.equal(staged!.marks.length, 0);
  } finally {
    await h.dispose();
  }
});

test("R162-r2-S2 条件2 只接受 qa-focus 合法签发的 follow 格式：畸形/空后缀/非法字符 session-workbench:qa: 前缀不得入栏", async () => {
  const malformedIds = [
    "session-workbench:qa:",
    "session-workbench:qa:follow:",
    "session-workbench:qa:follow:qa-1:",
    "session-workbench:qa:follow:qa-0:abc",
    "session-workbench:qa:evil:qa-1:abc",
    "session-workbench:qa:follow:qa-1:bad suffix!",
    "session-workbench:qa:follow:qa-1:" + "x".repeat(97),
  ];
  for (const badId of malformedIds) {
    const h = await createQaHarness({ now: () => 2_800_000_000_000 });
    try {
      const tid = "t-malformed-qa-prefix";
      h.startTurn("a1", tid);
      h.endTurn("a1");
      h.paseo.setTimeline("a1", [
        userEntry(tid, 1, "这条消息只伪造了 qa 前缀，不是专注页合法签发的追问。", { messageId: badId, clientMessageId: badId }),
        assistantEntry(tid, 2, "普通回复原文，不应被当作合法专注页追问入栏。"),
      ]);
      const writesBefore = h.paseo.calls.setMetadata.length;
      await h.turnAfter("a1", tid, { kind: "completed" });
      const meta = h.paseo.metadataOf("a1");
      assert.equal(meta[QA_TOPICS_METADATA_KEY], undefined, `畸形前缀 ${JSON.stringify(badId)} 不得入栏`);
      assert.equal(h.paseo.calls.setMetadata.length, writesBefore, `畸形前缀 ${JSON.stringify(badId)} 必须零 metadata 写入`);
      assertPillHidden(meta, "a1", 2_800_000_000_000);
    } finally {
      await h.dispose();
    }
  }
});

// R174 binding trace: superseded legacy title kept for REQUIREMENTS audit linkage:
//   R162-04 专注页 session-workbench:qa: 追问：无需 mark_qa_topic，程序确定性自动续写原话题
