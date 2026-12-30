import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createQaHarness, validCardInput, userEntry, assistantEntry, toolEntry, markToolEntry, sleep } from "./helpers.ts";
import {
  CHOICES_METADATA_KEY,
} from "../../shared/choices.ts";
import {
  QA_TOPICS_METADATA_KEY, QA_STAGED_METADATA_KEY, parseQaDocStrict, parseQaStagedDocStrict,
  projectQaReview, qaDocBytes, deriveReview, QA_LIMITS,
} from "../../shared/qa-contract.ts";
import { stripInjectedNoise } from "../../server/qa/extract.ts";
import { QaArchive } from "../../server/qa/archive.ts";
import { renderArchivedTopic } from "../../server/qa/render.ts";

async function simpleTurn(
  h: Awaited<ReturnType<typeof createQaHarness>>, turnId: string, userText: string, assistantText: string,
  extra: Record<string, unknown> = {}, markInput: Record<string, unknown> = {},
) {
  // R235：历史 mark_qa_topic 入栏/恢复/归档用例代表长任务运行中（回答可能被后续输出刷走）的会话，补充真实运行态快照。
  h.paseo.ensure("a1").waitingOn = 1;
  h.startTurn("a1", turnId);
  // R162×R167×R174：普通主聊与专注页追问都必须由 AI 显式 mark_qa_topic 才入栏（空提示不再按时间窗盲合并；
  // 追问回合不再自动准入，需传 topicId=qa-1 等显式提示，且用户消息仍保留确定性 follow messageId 路由）。
  const marked = await h.requestMark("a1", markInput);
  assert.equal(marked.ok, true, JSON.stringify(marked));
  h.endTurn("a1");
  const prev = h.paseo.timelineEntries.get("a1") ?? [];
  const base = prev.reduce((m, e) => Math.max(m, e.seqEnd ?? e.seqStart), 0) + 1;
  h.paseo.setTimeline("a1", [
    ...prev, userEntry(turnId, base, userText, extra), markToolEntry(turnId, base + 1, markInput, { callId: `call-mark-${turnId}` }),
    assistantEntry(turnId, base + 2, assistantText),
  ]);
  await h.turnAfter("a1", turnId);
}

test("R145-r2 D1 原子提交真相先于归档：setMetadata 失败不落 archive，陈旧归档残片不污染新主题且写穿清理", async () => {
  let now = 2_400_000_000_000;
  const h = await createQaHarness({ now: () => now, retryDelaysMs: [3_600_000] });
  try {
    // R235：写失败回合本身处在可能被后续输出刷走的长任务会话中（先提交失败再被下回合收割补提交）。
    h.paseo.ensure("a1").waitingOn = 1;
    const archive = new QaArchive(h.archiveRoot);
    h.startTurn("a1", "t-old");
    const oldMark = await h.requestMark("a1", {});
    assert.equal(oldMark.ok, true, JSON.stringify(oldMark));
    h.endTurn("a1");
    h.paseo.setTimeline("a1", [
      userEntry("t-old", 1, "失败回合的旧问题"), markToolEntry("t-old", 2, {}, { callId: "call-mark-t-old" }),
      assistantEntry("t-old", 3, "失败回合的旧回答"),
    ]);
    h.paseo.failNextWrite("metadata write rejected for D1");
    await h.turnAfter("a1", "t-old");
    assert.equal(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY], undefined, "失败回合 metadata 未提交");
    const afterFail = await archive.loadTopic("a1", "qa-1");
    assert.equal(afterFail?.rounds.some(r => r.turnId === "t-old") ?? false, false, "setMetadata 失败时不得先把该回合写进 QaArchive");

    // R145-r3 D1：模拟旧版本/历史残留在同号 qa-1 归档中的失败回合；新主题首次成功提交必须按 createdAt/turnCount===1 重置。
    await archive.appendRound("a1", "qa-1", { turnId: "t-ghost", producedAt: now - 5000, user: [{ text: "越界旧回合" }], assistant: [{ text: "不得展示" }], hasRealUser: true }, now - 5000);
    now += 1000;
    await simpleTurn(h, "t-new", "新回合的问题", "新回合的回答");
    const qa = parseQaDocStrict(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY], "a1");
    assert.ok(qa);
    // R162-r3：写失败回合的 staged mark 在新回合暂存前被跨回合主动收割；旧回合正文已落盘 → 正常补提交不丢单。
    // R167：随后的新主聊问答使用空提示 mark_qa_topic {}，不得再按时间窗/唯一主题盲合并进旧 qa-1，必须独立开条 qa-2。
    assert.deepEqual(Object.keys(qa.topics), ["qa-1", "qa-2"], "写失败旧回合补提交为 qa-1，新主聊问答独立为 qa-2");
    assert.deepEqual(qa.topics["qa-1"]!.turnIds, ["t-old"], "写失败旧回合被正常补提交且不丢单");
    assert.equal(qa.topics["qa-1"]!.turnCount, 1);
    assert.equal(qa.topics["qa-1"]!.title, "失败回合的旧问题", "标题沿用首次成功提交（补提交的旧回合）");
    assert.deepEqual(qa.topics["qa-2"]!.turnIds, ["t-new"], "R167：新回合独立 qa-2 不污染旧条");
    assert.equal(qa.topics["qa-2"]!.turnCount, 1);
    assert.equal(qa.topics["qa-2"]!.title, "新回合的问题", "新条目按首条真实用户文本提炼清晰标题");
    const gotOld = await h.callControl({ agentId: "a1", action: "get_topic", topicId: "qa-1" });
    assert.equal(gotOld.ok, true);
    assert.deepEqual(gotOld.rounds.map((r: any) => r.turnId), ["t-old"], "补提交旧回合完整可读");
    assert.equal(JSON.stringify(gotOld).includes("t-ghost"), false, "越界旧归档残片绝不展示");
    assert.equal(JSON.stringify(gotOld).includes("越界旧回合"), false, "旧残片正文绝不泄漏");
    const gotNew = await h.callControl({ agentId: "a1", action: "get_topic", topicId: "qa-2" });
    assert.equal(gotNew.ok, true);
    assert.deepEqual(gotNew.rounds.map((r: any) => r.turnId), ["t-new"], "新条目只含自己的新回合原文");
    assert.equal(JSON.stringify(gotNew).includes("失败回合的旧问题"), false, "新条目不得混入旧回合原文");
    const storedOld = await archive.loadTopic("a1", "qa-1");
    assert.deepEqual(storedOld?.rounds.map(r => r.turnId), ["t-old"], "首次成功提交（旧回合补提交）已重置无 committed 标记的历史残留");
    assert.equal(storedOld?.rounds.every(r => r.committed === true && r.topicCreatedAt === qa.topics["qa-1"]!.createdAt), true, "补提交写穿显式 committed/topicCreatedAt");
    const storedNew = await archive.loadTopic("a1", "qa-2");
    assert.deepEqual(storedNew?.rounds.map(r => r.turnId), ["t-new"], "新主题归档独立且写穿显式代际");
    assert.equal(storedNew?.rounds.every(r => r.committed === true && r.topicCreatedAt === qa.topics["qa-2"]!.createdAt), true);
  } finally { await h.dispose(); }
});

test("R145-r2 D2 archiveAfter 面对已到期 awaiting：统一归一化清橙重算 review，归档落盘且清空 staged", async () => {
  let now = 2_410_000_000_000;
  const h = await createQaHarness({ now: () => now });
  try {
    h.startTurn("a1", "t-1");
    await h.turnBefore("a1", "t-1");
    const input = validCardInput({ title: "会到期的待选", ttlHours: 1 });
    const staged = await h.requestChoices("a1", input);
    assert.equal(staged.isError, false);
    h.endTurn("a1");
    h.paseo.setTimeline("a1", [userEntry("t-1", 1, "请选择一个方案"), toolEntry("t-1", 2, input, { callId: "call-1" }), assistantEntry("t-1", 3, "请选择")]);
    await h.turnAfter("a1", "t-1");
    const before = parseQaDocStrict(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY], "a1")!;
    const expiresAt = before.topics["qa-1"]!.awaiting!.expiresAt;
    // 新回合暂存一份未提交草稿，到期后归档必须一起清空
    h.startTurn("a1", "t-2");
    await h.turnBefore("a1", "t-2");
    const draft = await h.requestChoices("a1", validCardInput({ title: "归档前暂存草稿" }));
    assert.equal(draft.isError, false);
    now = expiresAt + 5_000;
    await h.archiveAfter("a1");
    const meta = h.paseo.metadataOf("a1");
    const archived = parseQaDocStrict(meta[QA_TOPICS_METADATA_KEY], "a1");
    assert.ok(archived, "archiveAfter 后文档必须仍严格合法");
    assert.notEqual(archived!.archivedAt, null, "archivedAt 必须落盘");
    assert.equal(archived!.topics["qa-1"]!.awaiting, null, "已到期 awaiting 已清理");
    assert.equal(archived!.review.pendingCount, 0);
    assert.equal(archived!.review.unreadCount, 1, "到期保留 unread 回落蓝");
    const stagedAfter = parseQaStagedDocStrict(meta[QA_STAGED_METADATA_KEY], "a1");
    assert.equal(stagedAfter?.drafts.length ?? 0, 0, "归档清空 staged 草稿");
  } finally { await h.dispose(); }
});

test("R145-r2 D3/S1 严格普通对象零副作用 + 64KiB 读入口：topics 畸形/访问器/类实例/Symbol/嵌套未知键/超限全部 fail-closed", () => {
  const NOW = 2_420_000_000_000;
  const base = {
    version: 1, agentId: "a1", revision: 2, nextSeq: 1, archivedAt: null, updatedAt: NOW,
    review: { alertRevision: 1, pendingCount: 1, unreadCount: 0, actionableCount: 1, earliestExpiresAt: NOW + 60_000, items: [{ topicId: "qa-1", unreadAssistant: true, awaitingExpiresAt: NOW + 60_000 }] },
    topics: {
      "qa-1": {
        topicId: "qa-1", seq: 1, title: "合法主题", createdAt: NOW - 10, updatedAt: NOW - 1, settledAt: null, revision: 1,
        unreadAssistant: true, awaiting: { cardIds: ["c-1"], expiresAt: NOW + 60_000 }, turnCount: 1, turnIds: ["t-1"], lastAssistantTurnId: "t-1", cardBindings: [],
      },
    },
  };
  assert.ok(projectQaReview(base, "a1", NOW), "基线合法文档可投影");
  for (const badTopics of [null, "abc", [], 0, true]) {
    const raw = { ...base, topics: badTopics };
    assert.equal(projectQaReview(raw, "a1", NOW), null, `topics=${JSON.stringify(badTopics)} 必须 fail-closed`);
    assert.equal(parseQaDocStrict(raw, "a1"), null);
  }
  // 访问器 getter：绝不触发副作用；直接拒绝
  let getterHits = 0;
  const accessor = { ...base, get review() { getterHits += 1; return base.review; } };
  assert.equal(projectQaReview(accessor, "a1", NOW), null, "review 访问器 getter 拒绝");
  assert.equal(parseQaDocStrict(accessor, "a1"), null);
  assert.equal(getterHits, 0, "读取校验不得触发 getter 副作用");
  // 自定义原型 / 类实例 / Symbol / 嵌套未知键
  class FakeDoc { version = 1; agentId = "a1"; revision = 2; nextSeq = 1; archivedAt = null; updatedAt = NOW; review = base.review; topics = base.topics; }
  assert.equal(projectQaReview(new FakeDoc(), "a1", NOW), null, "类实例/custom prototype 拒绝");
  const sym: any = structuredClone(base); sym[Symbol("hidden")] = 1;
  assert.equal(projectQaReview(sym, "a1", NOW), null, "Symbol 自有键拒绝");
  const nestedUnknown: any = structuredClone(base); nestedUnknown.topics["qa-1"].evil = "x";
  assert.equal(projectQaReview(nestedUnknown, "a1", NOW), null, "topics 内未知键拒绝");
  assert.equal(parseQaDocStrict(nestedUnknown, "a1"), null);
  // 64KiB UTF-8 字节守卫：构造单个字段合法但整档超 64KiB 的完整合法 doc
  const bigTopics: Record<string, any> = {};
  for (let ti = 1; ti <= 3; ti += 1) {
    const topicId = `qa-${ti}`;
    bigTopics[topicId] = {
      topicId, seq: ti, title: `大主题${ti}`, createdAt: NOW - 10, updatedAt: NOW - 1, settledAt: null, revision: 1,
      unreadAssistant: true, awaiting: null, turnCount: 1, turnIds: [`t-${ti}`], lastAssistantTurnId: `t-${ti}`,
      cardBindings: Array.from({ length: 64 }, (_, i) => ({ cardId: `c-${i + 1}`, callId: `${ti}-${i}-` + "x".repeat(248), turnId: "t".repeat(128), attachedAt: NOW - 1 })),
    };
  }
  const big: any = { version: 1, agentId: "a1", revision: 2, nextSeq: 3, archivedAt: null, updatedAt: NOW, topics: bigTopics, review: { alertRevision: 1, pendingCount: 0, unreadCount: 0, actionableCount: 0, earliestExpiresAt: null, items: [] } };
  big.review = deriveReview(big, NOW, 1);
  assert.ok(qaDocBytes(big) > QA_LIMITS.maxMetadataBytes, "测试样本必须超过 64KiB");
  assert.equal(parseQaDocStrict(big, "a1"), null, "超 64KiB 读取必须 invalid");
  assert.equal(projectQaReview(big, "a1", NOW), null, "超 64KiB projectQaReview 必须 null");
});

test("R145-r2 D4 用户行内/围栏代码与真实提问中的标签、模板标题必须逐字保留", () => {
  const inline = "请解释行内代码 `<paseo-message kind=\"user-message\" message-id=\"u1\" length=\"4\" />` 是什么意思？";
  assert.equal(stripInjectedNoise(inline).text, inline, "行内反引号里的任何标签不得剥离");
  const fenced = "示例：\n```html\n<agent-notification>demo</agent-notification>\n```\n以上是代码。";
  assert.equal(stripInjectedNoise(fenced).text, fenced, "围栏代码块内任何标签不得剥离");
  const quotedTags = "为什么 <agent-notification>任务完成</agent-notification> 没有显示？";
  assert.equal(stripInjectedNoise(quotedTags).text, quotedTags, "用户提问问句里引用的标签片段不得剥离");
  for (const question of ["【会话目标】为什么不更新？", "【提问未发卡 · 自检】是什么规则？", "【需求看守】为什么没有提醒我？", "【会话目标续跑】是什么意思？"]) {
    const r = stripInjectedNoise(question);
    assert.equal(r.text, question, `真实用户提问不得被模板前缀误删: ${question}`);
    assert.equal(r.hasRealContent, true);
  }
  // 真正整段边界插件模板仍被过滤
  assert.equal(stripInjectedNoise("【提问未发卡 · 自检】请检查是否漏发卡，需要发卡时请调用 request_user_choices。").hasRealContent, false);
  assert.equal(stripInjectedNoise("【会话目标】你有一个进行中的目标，请按目标模式规则持续执行。").hasRealContent, false);
});

test("R145-r2 D5 服务端 follow_up：同 clientRequestId 并发/重试共享确定性 messageId，只发送一次", async () => {
  let now = 2_430_000_000_000;
  const h = await createQaHarness({ now: () => now });
  try {
    await simpleTurn(h, "t-1", "先解释这条回答", "这是第一条完整回答，用于并发追问幂等测试。");
    const requestId = "follow-req-stable-01";
    const [r1, r2] = await Promise.all([
      h.callControl({ agentId: "a1", action: "follow_up", topicId: "qa-1", text: "请继续追问同一件事", clientRequestId: requestId }),
      h.callControl({ agentId: "a1", action: "follow_up", topicId: "qa-1", text: "请继续追问同一件事", clientRequestId: requestId }),
    ]);
    assert.equal(r1.ok, true, JSON.stringify(r1));
    assert.equal(r2.ok, true, JSON.stringify(r2));
    assert.equal(r1.messageId, r2.messageId, "确定性 messageId 一致");
    assert.match(r1.messageId, /^session-workbench:qa:follow:qa-1:follow-req-stable-01$/);
    assert.equal(h.paseo.calls.send.length, 1, "并发重复只允许一次真实 send");
    const retry = await h.callControl({ agentId: "a1", action: "follow_up", topicId: "qa-1", text: "请继续追问同一件事", clientRequestId: requestId });
    assert.equal(retry.ok, true);
    assert.equal(retry.messageId, r1.messageId);
    assert.equal(h.paseo.calls.send.length, 1, "已发送后同 clientRequestId 重试零新发送");
  } finally { await h.dispose(); }
});

test("R145-r2 D7/S2 QaArchive 按 agentId 串行互斥：并发 appendRound 零丢轮次；imageRead 对归档缺失新回合回源可读", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sw-r2-archive-"));
  try {
    const archive = new QaArchive(dir);
    const rounds = Array.from({ length: 24 }, (_, i) => ({ turnId: `t-${i + 1}`, producedAt: i, user: [{ text: `u${i}` }], assistant: [{ text: `a${i}` }], hasRealUser: true }));
    await Promise.all(rounds.map((r, i) => archive.appendRound("a1", "qa-1", r, i)));
    const topic = await archive.loadTopic("a1", "qa-1");
    assert.equal(topic?.rounds.length, 24, `并发 24 次追加不得丢轮次，实际 ${topic?.rounds.length}`);
    assert.deepEqual((topic?.rounds ?? []).map(r => r.turnId).sort((a, b) => Number(a.slice(2)) - Number(b.slice(2))), rounds.map(r => r.turnId));
  } finally { rmSync(dir, { recursive: true, force: true }); }

  const base = mkdtempSync(join(tmpdir(), "sw-r2-img-"));
  let now = 2_440_000_000_000;
  const h = await createQaHarness({ now: () => now });
  try {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0]);
    const cwd = join(base, "cwd"); rmSync(cwd, { recursive: true, force: true });
    const { mkdirSync } = await import("node:fs"); mkdirSync(cwd, { recursive: true });
    h.paseo.ensure("a1").cwd = cwd;
    writeFileSync(join(cwd, "new.png"), png);
    await simpleTurn(h, "t-old", "旧回合无图", "旧回答");
    now += 1000;
    const absUrl = "file:///" + join(cwd, "new.png").replace(/\\/g, "/");
    // R167×R174：主聊无显式锚点不再盲合并；本用例验证同主题归档缺失新回合的回源读图：
    // 专注页追问回合由 AI 显式 mark_qa_topic(topicId=qa-1) 准入，并经确定性 messageId 续 qa-1。
    const follow = await h.callControl({ agentId: "a1", action: "follow_up", topicId: "qa-1", text: "新回合要图", clientRequestId: "r2-d7-image-followup" });
    assert.equal(follow.ok, true, JSON.stringify(follow));
    await simpleTurn(h, "t-new", "新回合要图", `新回合原文\n\n![新图](${absUrl})`, { messageId: follow.messageId, clientMessageId: follow.messageId }, { topicId: "qa-1" });
    const qa = parseQaDocStrict(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY], "a1")!;
    assert.deepEqual(qa.topics["qa-1"]!.turnIds, ["t-old", "t-new"]);
    // 模拟归档写穿只留下旧回合（新回合写穿失败/丢失）
    const archive = new QaArchive(h.archiveRoot);
    const saved = (await archive.loadTopic("a1", "qa-1"))!;
    await archive.saveTopic("a1", { ...saved, rounds: saved.rounds.filter(r => r.turnId === "t-old"), allTurnIds: ["t-old"] });
    const got = await h.callControl({ agentId: "a1", action: "get_topic", topicId: "qa-1" });
    assert.equal(got.ok, true);
    const newRound = got.rounds.find((r: any) => r.turnId === "t-new");
    assert.ok(newRound, "get_topic 回源应展示新回合原文");
    const imageBlockIndex = newRound.blocks.findIndex((b: any) => b.kind === "image");
    assert.ok(imageBlockIndex >= 0, "新回合应渲染图片块");
    const img = await h.callImage({ agentId: "a1", topicId: "qa-1", turnId: "t-new", block: imageBlockIndex, occurrence: 0, variant: "thumb" });
    assert.equal(img.ok, true, `get_topic 展示的新回合图片必须可被 imageRead 读取: ${JSON.stringify(img)}`);
    assert.equal(img.mime, "image/png");
    assert.equal(img.base64.includes("new.png"), false, "不回传路径");
  } finally { await h.dispose(); rmSync(base, { recursive: true, force: true }); }
});

test("R145-r2 D8 index.server turn.after 先完成 QA 原子提交（含清 staged/发布 choices）再执行 requirements.turnAfter", () => {
  const src = readFileSync(resolve(process.cwd(), "index.server.ts"), "utf8");
  const qaIdx = src.indexOf("await qaV3!.onTurnAfter(event as any)");
  const reqIdx = src.indexOf("await requirements.turnAfter(event, context)");
  assert.ok(qaIdx > 0 && reqIdx > 0);
  assert.ok(qaIdx < reqIdx, `turn.after 顺序违约：qaV3.onTurnAfter@${qaIdx} 必须先于 requirements.turnAfter@${reqIdx}`);
});

test("R145-r2 D9 同回合 5–8 张成功卡全量进入 choices + QA awaiting，不截断且 reconcile 全绿", async () => {
  for (const count of [5, 8]) {
    let now = 2_450_000_000_000;
    const logs: string[] = [];
    const h = await createQaHarness({ now: () => now, log: l => logs.push(l) });
    try {
      h.startTurn("a1", "t-many");
      await h.turnBefore("a1", "t-many");
      const inputs: any[] = [];
      const results: any[] = [];
      for (let i = 1; i <= count; i += 1) {
        const input = validCardInput({ title: `同回合第 ${i} 张卡`, items: [{ id: `opt-${i}`, label: `选项 ${i}`, defaultChecked: true }] });
        inputs.push(input);
        const r = await h.requestChoices("a1", input);
        assert.equal(r.isError, false, JSON.stringify(r));
        results.push(r);
      }
      h.endTurn("a1");
      const entries: any[] = [userEntry("t-many", 1, `请给出 ${count} 个选择`)];
      for (let i = 0; i < count; i += 1) entries.push(toolEntry("t-many", 2 + i, inputs[i], { callId: `call-many-${i + 1}` }));
      entries.push(assistantEntry("t-many", 2 + count, "请分别完成以下选择。"));
      h.paseo.setTimeline("a1", entries);
      await h.turnAfter("a1", "t-many");
      const qa = parseQaDocStrict(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY], "a1");
      const choices: any = h.paseo.metadataOf("a1")[CHOICES_METADATA_KEY];
      assert.ok(qa, "QA 文档必须严格合法");
      assert.equal(Object.keys(choices.cards).length, count, "choices 全量卡");
      const ids = results.map(r => (r.structuredContent ?? r).cardId);
      assert.deepEqual(qa!.topics["qa-1"]!.awaiting?.cardIds ?? [], ids, `${count} 张卡全量进入 awaiting 不得截断到 4`);
      assert.deepEqual(qa!.topics["qa-1"]!.cardBindings.map((b: any) => b.cardId), ids);
      logs.length = 0;
      await h.qa.reconcileChoices("a1");
      const after = parseQaDocStrict(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY], "a1");
      assert.deepEqual(after!.topics["qa-1"]!.awaiting?.cardIds ?? [], ids, `reconcile ${count} 张卡后仍全量保留`);
      assert.deepEqual(logs, [], `reconcile ${count} 张卡不得报契约校验失败: ${logs.join(" | ")}`);
      const got = await h.callControl({ agentId: "a1", action: "get_topic", topicId: "qa-1" });
      assert.equal(got.ok, true);
      assert.equal(got.rounds.length, 1);
    } finally { await h.dispose(); }
  }
});

test("R145-r2 D11 渲染图片预算与净化解耦：16 图额度耗尽后远程 Markdown 图/原始 HTML img 仍替换为纯文本安全占位", () => {
  const now = 2_460_000_000_000;
  const assistantParts: Array<{ text: string }> = [];
  for (let i = 0; i < 16; i += 1) assistantParts.push({ text: `第 ${i + 1} 张本地图 ![本地图${i + 1}](file:///C:/tmp/local-${i + 1}.png)` });
  assistantParts.push({ text: "额度耗尽后的说明：![远程追踪像素](https://evil.example/track.png) 以及 <img src=\"https://evil.example/x.png\" onerror=\"alert(1)\"> 结束。" });
  assistantParts.push({ text: "超预算本地图 ![第十七张本地](file:///C:/tmp/local-17.png) 与参考 ![引用远程][r1]\n\n[r1]: https://evil.example/ref.png" });
  const topic: any = {
    version: 1, agentId: "a1", topicId: "qa-1", allTurnIds: ["t-img"], updatedAt: now,
    rounds: [{ turnId: "t-img", producedAt: now, user: [{ text: "很多图片" }], assistant: assistantParts, hasRealUser: true }],
  };
  const rendered = renderArchivedTopic(topic, undefined);
  const blocks = rendered.rounds[0]!.blocks;
  assert.equal(blocks.filter(b => b.kind === "image").length, 16, "每主题最多 16 个 image 块");
  assert.equal(rendered.imageSources.length, 16);
  const text = blocks.filter(b => b.kind === "text").map((b: any) => b.text).join("\n");
  for (const forbidden of ["![", "<img", "evil.example/track.png", "evil.example/x.png", "evil.example/ref.png", "onerror="]) {
    assert.equal(text.includes(forbidden), false, `预算耗尽后的文本块仍泄漏危险原文 ${forbidden}: ${text.slice(-500)}`);
  }
  assert.ok(text.includes("远程追踪像素") && text.includes("第十七张本地"), "安全占位保留可读 alt 文案");
});
