import { test } from "node:test";
import assert from "node:assert/strict";
import { createQaHarness, validCardInput, userEntry, assistantEntry, toolEntry, markToolEntry, rawEntry, payloadOf, sleep } from "./helpers.ts";
import { CHOICES_METADATA_KEY, choiceInputKey, choiceCardInputSchema, deriveChoiceCardView } from "../../shared/choices.ts";
import { QA_STAGED_METADATA_KEY, QA_TOPICS_METADATA_KEY, QA_STATE_METADATA_KEY, parseQaDocStrict, parseQaStagedDocStrict, parseQaStoredProjection, projectQaReview } from "../../shared/qa-contract.ts";
import { createBoundedTimeline } from "../shared/r221-faithful-host.ts";

async function stageOne(h: Awaited<ReturnType<typeof createQaHarness>>, agentId: string, turnId: string, over: Record<string, unknown> = {}) {
  h.startTurn(agentId, turnId);
  const res = await h.requestChoices(agentId, validCardInput(over));
  assert.equal(res.ok, true, JSON.stringify(res));
  return res;
}

test("SW-C3 完稿原子提交: turn.after 读取真实时间线，一次 patch 同时写 choices + QA + staged", async () => {
  let now = 1_900_000_000_000;
  const h = await createQaHarness({ now: () => now });
  try {
    const res = await stageOne(h, "a1", "t-1", { title: "请选择发布窗口" });
    h.endTurn("a1");
    h.paseo.setTimeline("a1", [
      userEntry("t-1", 1, "今晚发布哪个窗口？"),
      toolEntry("t-1", 2, validCardInput({ title: "请选择发布窗口" }), { callId: "call-1" }),
      assistantEntry("t-1", 3, "我准备了两个窗口供你选择。"),
    ]);
    const writesBefore = h.paseo.calls.setMetadata.length;
    await h.turnAfter("a1", "t-1", { kind: "completed" });
    const writes = h.paseo.calls.setMetadata.slice(writesBefore);
    assert.equal(writes.length, 1, "三键必须在同一次 setMetadata 原子提交");
    const patch = writes[0]!.patch;
    assert.deepEqual(Object.keys(patch).sort(), [CHOICES_METADATA_KEY, QA_TOPICS_METADATA_KEY, QA_STATE_METADATA_KEY, QA_STAGED_METADATA_KEY].sort());
    const meta = h.paseo.metadataOf("a1");
    const choices: any = meta[CHOICES_METADATA_KEY];
    const card = choices.cards[res.cardId];
    assert.ok(card, "预定 cardId 正式晋升");
    assert.equal(card.cardId, "c-1");
    assert.equal(card.createdAt, now, "createdAt=提交时刻");
    assert.equal(card.expiresAt, now + 72 * 3600_000, "TTL 从用户可见提交时刻起算");
    assert.equal(card.submission, null);
    assert.equal(card.resolved, null);
    assert.equal(card.inputKey, choiceInputKey(choiceCardInputSchema.parse(validCardInput({ title: "请选择发布窗口" }))));
    assert.equal(deriveChoiceCardView(card, now, false).state, "awaiting");
    const staged = parseQaStagedDocStrict(meta[QA_STAGED_METADATA_KEY], "a1");
    assert.ok(staged);
    assert.equal(staged!.drafts.length, 0, "已提交草稿删除");
    assert.ok(parseQaDocStrict(meta[QA_TOPICS_METADATA_KEY], "a1"), "public doc itself stays strict clean");
    const qa = parseQaStoredProjection(meta[QA_TOPICS_METADATA_KEY], meta[QA_STATE_METADATA_KEY], "a1", meta["session-workbench-qa-outbox"])?.qa;
    assert.ok(qa);
    assert.equal(qa!.version, 1);
    assert.equal(qa!.agentId, "a1");
    assert.equal(qa!.nextSeq, 1);
    assert.equal(qa!.revision, 1);
    assert.equal(qa!.archivedAt, null);
    const topic = qa!.topics["qa-1"]!;
    assert.ok(topic);
    assert.equal(topic.title, "今晚发布哪个窗口？");
    assert.equal(topic.seq, 1);
    assert.equal(topic.unreadAssistant, true);
    assert.equal(topic.lastAssistantTurnId, "t-1");
    assert.deepEqual(topic.turnIds, ["t-1"]);
    assert.equal(topic.turnCount, 1);
    assert.equal(topic.revision, 1);
    assert.equal(topic.settledAt, null);
    assert.deepEqual(topic.awaiting, { cardIds: ["c-1"], expiresAt: now + 72 * 3600_000 });
    assert.equal(topic.createdAt, now);
    assert.equal(topic.updatedAt, now);
    assert.deepEqual(topic.cardBindings, [{ cardId: "c-1", callId: "call-1", turnId: "t-1", attachedAt: now, roundSeq: 1 }]);
    assert.deepEqual(qa!.review.items, [{ topicId: "qa-1", unreadAssistant: true, awaitingExpiresAt: now + 72 * 3600_000 }]);
    assert.equal(qa!.review.pendingCount, 1);
    assert.equal(qa!.review.unreadCount, 0, "同主题 pending+unread 只计橙");
    assert.equal(qa!.review.actionableCount, 1);
    assert.equal(qa!.review.alertRevision, 1, "新 AI 原文 + 新卡使 alertRevision +1");
    assert.equal(qa!.review.earliestExpiresAt, now + 72 * 3600_000);
    // 归档可回源读取原文
    const got = await h.callControl({ agentId: "a1", action: "get_topic", topicId: "qa-1" });
    assert.equal(got.ok, true, JSON.stringify(got));
    assert.equal(got.topicMeta.title, "今晚发布哪个窗口？");
    assert.equal(got.contextComplete, true);
  } finally { await h.dispose(); }
});

test("SW-C3 原子失败回滚: 写失败三键保持旧态，退避重试一次成功；重复 hook 幂等零副作用", async () => {
  let now = 1_910_000_000_000;
  const h = await createQaHarness({ now: () => now, retryDelaysMs: [10, 20, 40] });
  try {
    const res = await stageOne(h, "a1", "t-atomic");
    h.endTurn("a1");
    h.paseo.setTimeline("a1", [
      userEntry("t-atomic", 1, "请帮我选一个"),
      toolEntry("t-atomic", 2, validCardInput(), { callId: "call-atomic" }),
      assistantEntry("t-atomic", 3, "请选择。"),
    ]);
    const beforeDump = JSON.stringify(h.paseo.metadataOf("a1"));
    h.paseo.failNextWrite("模拟写入失败");
    await h.turnAfter("a1", "t-atomic");
    assert.equal(JSON.stringify(h.paseo.metadataOf("a1")), beforeDump, "失败后三键均旧态，无半成品");
    assert.equal(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY], undefined);
    assert.equal((h.paseo.metadataOf("a1")[CHOICES_METADATA_KEY] as any).cards["c-1"], undefined);
    assert.equal(parseQaStagedDocStrict(h.paseo.metadataOf("a1")[QA_STAGED_METADATA_KEY], "a1")!.drafts.length, 1);
    // 重试窗口后自动成功一次
    await sleep(60);
    const meta = h.paseo.metadataOf("a1");
    const qa = parseQaDocStrict(meta[QA_TOPICS_METADATA_KEY], "a1");
    assert.ok(qa, "重试应提交成功");
    assert.equal(qa!.review.alertRevision, 1, "重试只提交一次");
    assert.equal((meta[CHOICES_METADATA_KEY] as any).cards["c-1"].cardId, "c-1");
    assert.equal(parseQaStagedDocStrict(meta[QA_STAGED_METADATA_KEY], "a1")!.drafts.length, 0);
    const writesAfterCommit = h.paseo.calls.setMetadata.length;
    const revisionAfter = qa!.revision;
    // 重复 turn.after 幂等
    await h.turnAfter("a1", "t-atomic");
    await sleep(30);
    assert.equal(h.paseo.calls.setMetadata.length, writesAfterCommit, "重复 hook 零额外写入");
    const again = parseQaDocStrict(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY], "a1")!;
    assert.equal(again.review.alertRevision, 1, "重复 hook 不再递增 alertRevision");
    assert.equal(again.revision, revisionAfter);
    assert.equal(Object.keys((h.paseo.metadataOf("a1")[CHOICES_METADATA_KEY] as any).cards).length, 1);
    void res;
  } finally { await h.dispose(); }
});

test("SW-S1 延迟落盘: timeline 首读仅 user/空 → 保持 staged 零可见，回退重试读到 assistant 后一次提交", async () => {
  const commitNow = 1_920_000_000_000;
  const h = await createQaHarness({ retryDelaysMs: [15, 25, 50], now: () => commitNow });
  try {
    await stageOne(h, "a1", "t-delay");
    h.endTurn("a1");
    // 首读只有 user 行（正文/工具完成行尚未落盘）
    h.paseo.enqueueTimeline("a1", payloadOf([userEntry("t-delay", 1, "请给我选项")]));
    await h.turnAfter("a1", "t-delay");
    assert.equal(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY], undefined, "不完整回合不得抢跑提交");
    assert.equal((h.paseo.metadataOf("a1")[CHOICES_METADATA_KEY] as any).cards["c-1"], undefined);
    assert.equal(parseQaStagedDocStrict(h.paseo.metadataOf("a1")[QA_STAGED_METADATA_KEY], "a1")!.drafts.length, 1);
    // 完整时间线随后可读
    h.paseo.setTimeline("a1", [
      userEntry("t-delay", 1, "请给我选项"),
      toolEntry("t-delay", 2, validCardInput(), { callId: "call-delay" }),
      assistantEntry("t-delay", 3, "请从下面选择。"),
    ]);
    await sleep(80);
    const delayedMeta = h.paseo.metadataOf("a1");
    const qa = parseQaStoredProjection(delayedMeta[QA_TOPICS_METADATA_KEY], delayedMeta[QA_STATE_METADATA_KEY], "a1", delayedMeta["session-workbench-qa-outbox"])?.qa;
    assert.ok(qa, "退避重试后提交");
    assert.equal(qa!.review.alertRevision, 1);
    assert.equal(qa!.review.pendingCount, 1);
    assert.deepEqual(qa!.topics["qa-1"]!.cardBindings, [{ cardId: "c-1", callId: "call-delay", turnId: "t-delay", attachedAt: commitNow, roundSeq: 1 }]);
  } finally { await h.dispose(); }
});

test("SW-S1 新回合竞态: tail 返回更新的回合时用 before 游标向后找到旧回合，正文归属旧 turn 不串新回合", async () => {
  const h = await createQaHarness({ retryDelaysMs: [10, 20] });
  try {
    await stageOne(h, "a1", "t-old", { title: "旧回合的选择" });
    h.endTurn("a1");
    const entries: any[] = [
      userEntry("t-old", 1, "旧回合用户原文"),
      toolEntry("t-old", 2, validCardInput({ title: "旧回合的选择" }), { callId: "call-old" }),
      assistantEntry("t-old", 3, "旧回合 AI 原文"),
      userEntry("t-new", 4, "新回合用户原文"),
    ];
    // R221 R1 MF-05: first page is now limit:200. Make the newer turn >200 rows so the target
    // old turn genuinely straddles the first-page boundary and can only be read via before cursor.
    for (let i = 0; i < 200; i += 1) entries.push(rawEntry("t-new", 5 + i, { type: "reasoning", text: `新回合推理 ${i}` }));
    entries.push(assistantEntry("t-new", 205, "新回合 AI 原文不应归到旧主题"));
    h.paseo.setTimeline("a1", entries);
    // Faithful 0.22.4 refetch pager: hasOlder/startCursor are accurate when the tail slice is full.
    const originalRef = h.paseo.api.agents.ref.bind(h.paseo.api.agents);
    const bounded = createBoundedTimeline(() => h.paseo.timelineEntries.get("a1") ?? [], { pages: false });
    h.paseo.api.agents.ref = ((id: string) => {
      const real = originalRef(id);
      if (id !== "a1") return real;
      return { ...real, timeline: { ...real.timeline, refetch: bounded.refetch } };
    }) as typeof h.paseo.api.agents.ref;
    await h.turnAfter("a1", "t-old");
    const qa = parseQaDocStrict(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY], "a1");
    assert.ok(qa, "before 游标应找到旧回合并提交");
    const topic = qa!.topics["qa-1"]!;
    assert.deepEqual(topic.turnIds, ["t-old"]);
    assert.equal(topic.cardBindings[0]!.callId, "call-old");
    const got = await h.callControl({ agentId: "a1", action: "get_topic", topicId: "qa-1" });
    assert.equal(got.ok, true);
    const dump = JSON.stringify(got.rounds);
    assert.ok(dump.includes("旧回合 AI 原文"));
    assert.equal(dump.includes("新回合"), false, "绝不把新回合内容提交到旧主题");
    // 确认确实走过 before 分页
    assert.ok(bounded.stats.refetchCalls.some(c => c.direction === "before"), `before cursor must be used: ${JSON.stringify(bounded.stats.refetchCalls)}`);
  } finally { await h.dispose(); }
});

test("SW-S1 不可知时间线: 抛错/畸形 entries/游标不推进 → 保持 staged 不提交，dispose 清退避定时器", async () => {
  const h = await createQaHarness({ retryDelaysMs: [5, 5, 5] });
  try {
    await stageOne(h, "a1", "t-unknown");
    h.endTurn("a1");
    h.paseo.setTimelineFailure(new Error("daemon unavailable"));
    await h.turnAfter("a1", "t-unknown");
    await sleep(25);
    assert.equal(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY], undefined);
    assert.equal(parseQaStagedDocStrict(h.paseo.metadataOf("a1")[QA_STAGED_METADATA_KEY], "a1")!.drafts.length, 1);
    // 畸形 entries 不是空历史
    h.paseo.setTimelineFailure(null);
    h.paseo.enqueueTimeline("a1", { type: "fetch_agent_timeline_response", payload: { entries: "not-array", error: null }, entries: "not-array" });
    await h.turnAfter("a1", "t-unknown");
    await sleep(20);
    assert.equal(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY], undefined);
    // 游标不推进
    h.paseo.enqueueTimeline("a1", { type: "x", payload: { entries: [], hasOlder: true, startCursor: { epoch: "e", seq: 5 }, error: null }, entries: [], hasOlder: true, startCursor: { epoch: "e", seq: 5 }, error: null });
    h.paseo.enqueueTimeline("a1", { type: "x", payload: { entries: [assistantEntry("other", 1, "x")], hasOlder: true, startCursor: { epoch: "e", seq: 5 }, error: null }, entries: [assistantEntry("other", 1, "x")], hasOlder: true, startCursor: { epoch: "e", seq: 5 }, error: null });
    await h.turnAfter("a1", "t-unknown");
    await sleep(15);
    assert.equal(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY], undefined);
    await h.dispose();
    // dispose 后不再有任何写入
    const count = h.paseo.calls.setMetadata.length;
    await sleep(30);
    assert.equal(h.paseo.calls.setMetadata.length, count, "dispose 必须清空退避定时器");
  } catch (e) { await h.dispose().catch(() => {}); throw e; }
});

test("SW-C3 异常回合: outcome failed/canceled 仅在时间线有 completed 成功卡证据时提交；否则丢弃草稿不写 QA", async () => {
  // failed 但有成功 completed 调用 → 不丢卡，保留已有真实片段
  const h = await createQaHarness();
  try {
    await stageOne(h, "a1", "t-fail-ok");
    h.endTurn("a1", "error");
    h.paseo.setTimeline("a1", [
      userEntry("t-fail-ok", 1, "先确认方案"),
      toolEntry("t-fail-ok", 2, validCardInput(), { callId: "call-ok", status: "completed", error: null }),
      assistantEntry("t-fail-ok", 3, "已发卡但后续中断前的原文"),
    ]);
    await h.turnAfter("a1", "t-fail-ok", { kind: "failed", error: { message: "provider crashed" } });
    const qa = parseQaDocStrict(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY], "a1");
    assert.ok(qa, "卡调用已完成必须保留");
    assert.equal(qa!.review.pendingCount, 1);
    assert.equal((h.paseo.metadataOf("a1")[CHOICES_METADATA_KEY] as any).cards["c-1"].cardId, "c-1");
    assert.equal(parseQaStagedDocStrict(h.paseo.metadataOf("a1")[QA_STAGED_METADATA_KEY], "a1")!.drafts.length, 0);
  } finally { await h.dispose(); }

  // canceled 且调用 canceled → 孤儿丢弃，不亮卡不写 QA
  const h2 = await createQaHarness();
  try {
    await stageOne(h2, "a1", "t-cancel");
    h2.endTurn("a1", "idle");
    h2.paseo.setTimeline("a1", [
      userEntry("t-cancel", 1, "取消的回合"),
      toolEntry("t-cancel", 2, validCardInput(), { callId: "call-cancel", status: "canceled", error: null }),
      assistantEntry("t-cancel", 3, "部分正文"),
    ]);
    const before = JSON.stringify(h2.paseo.metadataOf("a1"));
    await h2.turnAfter("a1", "t-cancel", { kind: "canceled", reason: "user" });
    assert.equal(h2.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY], undefined, "失败/取消调用不写 QA");
    assert.equal((h2.paseo.metadataOf("a1")[CHOICES_METADATA_KEY] as any).cards["c-1"], undefined, "取消调用不晋升卡");
    assert.equal(parseQaStagedDocStrict(h2.paseo.metadataOf("a1")[QA_STAGED_METADATA_KEY], "a1")!.drafts.length, 0, "孤儿草稿丢弃");
    assert.notEqual(JSON.stringify(h2.paseo.metadataOf("a1")), before);
  } finally { await h2.dispose(); }
});

test("SW-C3 孤儿草稿/失败调用: completed 回合里 failed/canceled/running 调用不配卡，但有真实 AI 原文仍以蓝未读入栏", async () => {
  const h = await createQaHarness();
  try {
    // R235：本用例验证主聊真实问答 mark_qa_topic 入栏路径，补充 Paseo 0.23.0 真实运行态快照（长任务等待中）。
    h.paseo.ensure("a1").waitingOn = 1;
    await stageOne(h, "a1", "t-orphan");
    // R162：普通主聊不再自动入栏；本回合确实以文字回答，显式 mark_qa_topic 才以蓝未读收录。
    const markInput = { title: "工具失败后的文字解答" };
    const marked = await h.requestMark("a1", markInput);
    assert.equal(marked.ok, true, JSON.stringify(marked));
    h.endTurn("a1");
    h.paseo.setTimeline("a1", [
      userEntry("t-orphan", 1, "请帮我做个选择"),
      toolEntry("t-orphan", 2, validCardInput(), { callId: "call-failed", status: "failed", error: { message: "bad" } }),
      toolEntry("t-orphan", 3, validCardInput(), { callId: "call-running", status: "running", error: null }),
      markToolEntry("t-orphan", 4, markInput, { callId: "call-mark-orphan" }),
      assistantEntry("t-orphan", 5, "工具失败了，我先文字回答。"),
    ]);
    await h.turnAfter("a1", "t-orphan");
    const meta = h.paseo.metadataOf("a1");
    const qa = parseQaDocStrict(meta[QA_TOPICS_METADATA_KEY], "a1");
    assert.ok(qa);
    const topic = qa!.topics["qa-1"]!;
    assert.equal(topic.awaiting, null);
    assert.equal(topic.unreadAssistant, true);
    assert.deepEqual(topic.cardBindings, []);
    assert.equal(qa!.review.pendingCount, 0);
    assert.equal(qa!.review.unreadCount, 1, "仅蓝未读");
    assert.equal((meta[CHOICES_METADATA_KEY] as any).cards["c-1"], undefined, "failed/running 不晋升卡");
    assert.equal(parseQaStagedDocStrict(meta[QA_STAGED_METADATA_KEY], "a1")!.drafts.length, 0, "孤儿草稿丢弃");
    assert.equal(projectQaReview(meta[QA_TOPICS_METADATA_KEY], "a1", Date.now())!.actionableCount, 1);
  } finally { await h.dispose(); }
});

test("SW-E1 入栏资格: 纯内部噪音/子会话通知回合（即使 AI 长回复）不建主题；成功选择题仍可单独入栏", async () => {
  const h = await createQaHarness();
  try {
    h.startTurn("a1", "t-noise");
    h.endTurn("a1");
    h.paseo.setTimeline("a1", [
      userEntry("t-noise", 1, "<agent-notification>subagent finished</agent-notification>"),
      userEntry("t-noise", 2, "【会话目标】自动续跑提醒", { messageId: "session-workbench:goal-continue:a1:1" }),
      assistantEntry("t-noise", 3, "这是一段很长的内部自动回复，不应该变成未读胶囊。"),
    ]);
    await h.turnAfter("a1", "t-noise");
    assert.equal(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY], undefined, "纯内部回合 0 主题");
    // 内部回合但 AI 成功发卡 → 有 staged 卡资格入栏
    h.startTurn("a1", "t-noise-card");
    await h.requestChoices("a1", validCardInput({ title: "内部续跑也要确认" }));
    h.endTurn("a1");
    h.paseo.setTimeline("a1", [
      userEntry("t-noise-card", 1, "【会话目标】自动续跑提醒", { messageId: "session-workbench:goal-continue:a1:2" }),
      toolEntry("t-noise-card", 2, validCardInput({ title: "内部续跑也要确认" }), { callId: "call-internal" }),
      assistantEntry("t-noise-card", 10, "需要你确认后继续。"),
    ]);
    await h.turnAfter("a1", "t-noise-card");
    const qa = parseQaDocStrict(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY], "a1");
    assert.ok(qa, "有成功卡必须入栏");
    assert.equal(qa!.topics["qa-1"]!.title, "内部续跑也要确认", "无真实用户文本时用首张已提交卡标题");
    assert.equal(qa!.review.pendingCount, 1);
    const got = await h.callControl({ agentId: "a1", action: "get_topic", topicId: "qa-1" });
    assert.equal(got.ok, true);
    assert.equal(JSON.stringify(got.rounds).includes("自动续跑提醒"), false, "内部注入文本不得作为用户原文展示");
  } finally { await h.dispose(); }
});

test("SW-M1 同回合答+选择题: 一件事一 topic 一 round，同回合多张成功卡按输入配对顺序挂载", async () => {
  const h = await createQaHarness();
  try {
    const inputA = validCardInput({ title: "卡 A" });
    const inputB = validCardInput({ title: "卡 B", items: [{ id: "x", label: "X" }], actions: [{ id: "go", label: "走", kind: "primary" }] });
    h.startTurn("a1", "t-two");
    const a = await h.requestChoices("a1", inputA);
    const b = await h.requestChoices("a1", inputB);
    assert.deepEqual([a.cardId, b.cardId], ["c-1", "c-2"]);
    h.endTurn("a1");
    h.paseo.setTimeline("a1", [
      userEntry("t-two", 1, "请先说明再让我选"),
      toolEntry("t-two", 2, inputA, { callId: "call-a" }),
      assistantEntry("t-two", 3, "第一部分原文"),
      toolEntry("t-two", 4, inputB, { callId: "call-b" }),
      assistantEntry("t-two", 5, "第二部分原文"),
    ]);
    await h.turnAfter("a1", "t-two");
    const qa = parseQaDocStrict(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY], "a1")!;
    assert.equal(Object.keys(qa.topics).length, 1, "同回合不拆成两条");
    const topic = qa.topics["qa-1"]!;
    assert.equal(topic.turnCount, 1);
    assert.deepEqual(topic.awaiting!.cardIds, ["c-1", "c-2"]);
    assert.deepEqual(topic.cardBindings.map(x => [x.cardId, x.callId]), [["c-1", "call-a"], ["c-2", "call-b"]]);
    const choices: any = h.paseo.metadataOf("a1")[CHOICES_METADATA_KEY];
    assert.ok(choices.cards["c-1"] && choices.cards["c-2"]);
    assert.equal(topic.awaiting!.expiresAt >= Math.max(choices.cards["c-1"].expiresAt, choices.cards["c-2"].expiresAt), true);
    const got = await h.callControl({ agentId: "a1", action: "get_topic", topicId: "qa-1" });
    assert.equal(got.rounds.length, 1);
    assert.equal(got.rounds[0].turnId, "t-two");
    const texts = got.rounds[0].blocks.filter((bl: any) => bl.kind === "text").map((bl: any) => bl.text).join("\n");
    assert.ok(texts.includes("第一部分原文"));
    assert.ok(texts.includes("第二部分原文"));
  } finally { await h.dispose(); }
});
