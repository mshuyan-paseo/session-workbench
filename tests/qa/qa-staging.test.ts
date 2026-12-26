import { test } from "node:test";
import assert from "node:assert/strict";
import { createQaHarness, validCardInput, rawEntry, userEntry, assistantEntry, toolEntry } from "./helpers.ts";
import {
  CHOICES_METADATA_KEY, summarizePendingChoices, listActiveChoiceCardIds, choiceInputKey, choiceCardInputSchema,
} from "../../shared/choices.ts";
import { QA_STAGED_METADATA_KEY, QA_TOPICS_METADATA_KEY, qaStagedDocSchema, newQaDoc, deriveReview, parseQaStagedDocStrict } from "../../shared/qa-contract.ts";
import { summarizeQaAnswers } from "../../shared/qa-answers.ts";

test("SW-C2 暂存不可见: request_user_choices 成功只写 qa-staged + choices.nextSeq 占号，不点亮旧胶囊/新 QA", async () => {
  const h = await createQaHarness();
  try {
    h.startTurn("a1", "turn-1");
    const res = await h.requestChoices("a1", validCardInput({ hint: "请选择", allowNote: true }));
    assert.equal(res.isError, false, JSON.stringify(res));
    assert.equal(res.ok, true);
    assert.equal(res.state, "staged");
    assert.equal(res.cardId, "c-1");
    assert.equal(res.stageId, "qs-1");
    const meta = h.paseo.metadataOf("a1");
    const choices: any = meta[CHOICES_METADATA_KEY];
    assert.equal(choices.version, 1);
    assert.equal(choices.nextSeq, 2, "仅推进 nextSeq 占号");
    assert.deepEqual(choices.cards, {}, "暂存绝不新增 choices.cards");
    assert.equal(summarizePendingChoices(choices, Date.now(), "a1").count, 0);
    assert.deepEqual(listActiveChoiceCardIds(meta, Date.now(), "a1"), []);
    assert.equal(meta[QA_TOPICS_METADATA_KEY], undefined, "回合未结束不得写 QA 权威文档");
    assert.equal(summarizeQaAnswers(meta["session-workbench-qa-answers"], "a1").unreadCount, 0);
    const staged = parseQaStagedDocStrict(meta[QA_STAGED_METADATA_KEY], "a1");
    assert.ok(staged);
    assert.equal(staged!.version, 1);
    assert.equal(staged!.drafts.length, 1);
    const d = staged!.drafts[0]!;
    assert.equal(d.cardId, "c-1");
    assert.equal(d.stageId, "qs-1");
    assert.equal(d.turnId, "turn-1");
    assert.equal(d.inputKey, choiceInputKey(choiceCardInputSchema.parse(validCardInput())));
    assert.equal("topicId" in d.input, false, "草稿 input 不含 hints");
    assert.equal("shortTitle" in d.input, false);
    // 暂存文档无 review/计数/代际
    assert.equal("review" in (staged as any), false);
    // 一次原子 patch 同时写 staged 与 choices
    assert.equal(h.paseo.calls.setMetadata.length, 1);
    assert.deepEqual(Object.keys(h.paseo.calls.setMetadata[0]!.patch).sort(), [QA_STAGED_METADATA_KEY, CHOICES_METADATA_KEY].sort());
    // 工具回执立即返回预留 cardId，文案告知暂存而非已展示
    assert.match(res.text, /本轮|正文|暂存|完成/);
  } finally { await h.dispose(); }
});

test("SW-C2 暂存: 同回合多次调用各自预留唯一 cardId/stageId，nextSeq 单调不回退", async () => {
  const h = await createQaHarness();
  try {
    h.startTurn("a1", "turn-multi");
    const a = await h.requestChoices("a1", validCardInput({ title: "卡一" }));
    const b = await h.requestChoices("a1", validCardInput({ title: "卡二" }));
    const c = await h.requestChoices("a1", validCardInput({ title: "卡三" }));
    assert.deepEqual([a.cardId, b.cardId, c.cardId], ["c-1", "c-2", "c-3"]);
    assert.deepEqual([a.stageId, b.stageId, c.stageId], ["qs-1", "qs-2", "qs-3"]);
    const staged = parseQaStagedDocStrict(h.paseo.metadataOf("a1")[QA_STAGED_METADATA_KEY], "a1")!;
    assert.equal(staged.drafts.length, 3);
    assert.equal((h.paseo.metadataOf("a1")[CHOICES_METADATA_KEY] as any).nextSeq, 4);
    assert.deepEqual((h.paseo.metadataOf("a1")[CHOICES_METADATA_KEY] as any).cards, {});
  } finally { await h.dispose(); }
});

test("SW-C2 暂存: 最多 8 份未决草稿，第 9 份明确 isError 且零写盘", async () => {
  const h = await createQaHarness();
  try {
    h.startTurn("a1", "turn-8");
    for (let i = 0; i < 8; i += 1) {
      const r = await h.requestChoices("a1", validCardInput({ title: `卡 ${i}` }));
      assert.equal(r.ok, true, `第 ${i + 1} 份应成功`);
    }
    const writes = h.paseo.calls.setMetadata.length;
    const ninth = await h.requestChoices("a1", validCardInput({ title: "第九份" }));
    assert.equal(ninth.isError, true);
    assert.equal(ninth.ok, false);
    assert.ok(ninth.error);
    assert.equal(h.paseo.calls.setMetadata.length, writes, "第 9 份零写盘，不写半截");
    assert.equal((h.paseo.metadataOf("a1")[CHOICES_METADATA_KEY] as any).nextSeq, 9, "失败不得多占号");
    assert.equal(parseQaStagedDocStrict(h.paseo.metadataOf("a1")[QA_STAGED_METADATA_KEY], "a1")!.drafts.length, 8);
  } finally { await h.dispose(); }
});

test("SW-C2 暂存: 失败调用零写盘零占号——schema 非法/未知字段/子会话/后台/归档/损坏 metadata", async () => {
  const h = await createQaHarness();
  try {
    // schema 非法
    const bad = await h.requestChoices("a1", { title: "缺 items" });
    assert.equal(bad.isError, true);
    assert.equal(h.paseo.calls.setMetadata.length, 0);
    assert.equal(h.paseo.metadataOf("a1")[CHOICES_METADATA_KEY], undefined);
    // 未知字段
    const unknown = await h.requestChoices("a1", validCardInput({ hack: true }));
    assert.equal(unknown.isError, true);
    assert.equal(h.paseo.calls.setMetadata.length, 0);
    // 子会话/后台/归档
    h.paseo.ensure("child").labels = { "paseo.parent-agent-id": "a1" };
    const child = await h.requestChoices("child", validCardInput());
    assert.equal(child.isError, true);
    assert.match(child.error, /子会话/);
    assert.equal(h.paseo.metadataOf("child")[CHOICES_METADATA_KEY], undefined);
    h.paseo.ensure("bg").background = true;
    const bg = await h.requestChoices("bg", validCardInput());
    assert.equal(bg.isError, true);
    assert.equal(h.paseo.metadataOf("bg")[QA_STAGED_METADATA_KEY], undefined);
    h.paseo.ensure("arch").archivedAt = new Date().toISOString();
    const arch = await h.requestChoices("arch", validCardInput());
    assert.equal(arch.isError, true);
    assert.equal(h.paseo.calls.setMetadata.length, 0);
  } finally { await h.dispose(); }

  // 损坏 choices/staged 明确 isError 且保留原字节
  for (const key of [CHOICES_METADATA_KEY, QA_STAGED_METADATA_KEY]) {
    const h2 = await createQaHarness();
    try {
      const corrupted = { version: 1, agentId: "a1", broken: true, sentinel: "keep-me" };
      h2.paseo.ensure("a1").metadata[key] = corrupted;
      const before = JSON.stringify(h2.paseo.metadataOf("a1"));
      h2.startTurn("a1", "t-bad");
      const r = await h2.requestChoices("a1", validCardInput());
      assert.equal(r.isError, true, `${key} 损坏必须拒绝`);
      assert.equal(JSON.stringify(h2.paseo.metadataOf("a1")), before, `${key} 损坏时零写入保留原数据`);
      assert.equal(h2.paseo.calls.setMetadata.length, 0);
    } finally { await h2.dispose(); }
  }
});

test("SW-C2 暂存: 可选 topicId 必须指向同 agent 未归档已有主题，否则 isError 零写；shortTitle 归一入草稿", async () => {
  const h = await createQaHarness();
  try {
    h.startTurn("a1", "t-hint");
    const missing = await h.requestChoices("a1", validCardInput({ topicId: "qa-9" }));
    assert.equal(missing.isError, true);
    assert.equal(missing.ok, false);
    assert.equal(h.paseo.calls.setMetadata.length, 0);
    // 预置合法 qa-1 主题文档
    const doc = newQaDoc("a1");
    doc.nextSeq = 1;
    doc.revision = 1;
    doc.updatedAt = Date.now();
    doc.topics["qa-1"] = {
      topicId: "qa-1", seq: 1, title: "已有主题", createdAt: doc.updatedAt, updatedAt: doc.updatedAt,
      settledAt: null, revision: 1, unreadAssistant: true, awaiting: null, turnCount: 1, turnIds: ["t0"],
      lastAssistantTurnId: "t0", cardBindings: [],
    };
    doc.review = deriveReview(doc, doc.updatedAt, 0);
    h.paseo.ensure("a1").metadata[QA_TOPICS_METADATA_KEY] = doc;
    const ok = await h.requestChoices("a1", validCardInput({ topicId: "qa-1" }));
    assert.equal(ok.ok, true, JSON.stringify(ok));
    assert.equal(ok.topicIdHint, "qa-1");
    const staged = parseQaStagedDocStrict(h.paseo.metadataOf("a1")[QA_STAGED_METADATA_KEY], "a1")!;
    assert.equal(staged.drafts[0]!.topicIdHint, "qa-1");
    assert.equal("topicIdHint" in staged.drafts[0]!.input, false);
    const newOne = await h.requestChoices("a1", validCardInput({ title: "另一件", shortTitle: "  新   主题\n标题  " }));
    assert.equal(newOne.ok, true, JSON.stringify(newOne));
    const staged2 = parseQaStagedDocStrict(h.paseo.metadataOf("a1")[QA_STAGED_METADATA_KEY], "a1")!;
    assert.equal(staged2.drafts[1]!.shortTitle, "新 主题 标题");
    // 跨 agent 隔离：a2 不能引用 a1 的 qa-1
    h.startTurn("a2", "t-a2");
    const cross = await h.requestChoices("a2", validCardInput({ topicId: "qa-1" }));
    assert.equal(cross.isError, true);
    assert.equal(h.paseo.metadataOf("a2")[QA_STAGED_METADATA_KEY], undefined);
  } finally { await h.dispose(); }
});

test("SW-C1 零原文: 暂存期整份 agent.metadata 不含用户/AI 正文与图片字节哨兵", async () => {
  const h = await createQaHarness();
  try {
    h.startTurn("a1", "t-sentinel");
    const sentinelUser = "SENTINEL-USER-原文字符串-9f8a7b";
    const sentinelAi = "SENTINEL-ASSIST-原文字符串-c3d2e1";
    const sentinelCard = validCardInput({ title: "请选择方案" });
    h.paseo.setTimeline("a1", [
      userEntry("t-sentinel", 1, `发布清单怎么核对\n${sentinelUser}`),
      toolEntry("t-sentinel", 2, sentinelCard, { callId: "call-sentinel" }),
      assistantEntry("t-sentinel", 3, sentinelAi + " data:image/png;base64,AAAASENTINELBYTES"),
    ]);
    await h.requestChoices("a1", sentinelCard);
    await h.turnAfter("a1", "t-sentinel");
    const dump = JSON.stringify(h.paseo.metadataOf("a1"));
    assert.equal(dump.includes(sentinelUser), false, "metadata 零用户原文");
    assert.equal(dump.includes(sentinelAi), false, "metadata 零 AI 原文");
    assert.equal(dump.includes("SENTINELBYTES"), false, "metadata 零图片字节");
    assert.equal(dump.length < 64 * 1024, true);
    // 归档有原文但 metadata 没有
    const got = await h.callControl({ agentId: "a1", action: "get_topic", topicId: "qa-1" });
    assert.equal(got.ok, true, JSON.stringify(got));
    assert.ok(JSON.stringify(got).includes(sentinelAi));
  } finally { await h.dispose(); }
});
