import { test } from "node:test";
import assert from "node:assert/strict";
import { createQaHarness, userEntry, assistantEntry, markToolEntry, sleep } from "./helpers.ts";
import { QA_TOPICS_METADATA_KEY, parseQaDocStrict } from "../../shared/qa-contract.ts";
import { QaArchive } from "../../server/qa/archive.ts";
import { renderArchivedTopic } from "../../server/qa/render.ts";

const T0 = 2_600_000_000_000;

async function simpleTurn(
  h: Awaited<ReturnType<typeof createQaHarness>>, turnId: string, userText: string, assistantText: string,
  extra: Record<string, unknown> = {}, markInput: Record<string, unknown> = {},
) {
  // R235：历史 mark_qa_topic 入栏/归档用例代表长任务运行中（回答可能被后续输出刷走）的会话，补充真实运行态快照。
  h.paseo.ensure("a1").waitingOn = 1;
  h.startTurn("a1", turnId);
  // R162×R167×R174：主聊真实问答与后续专注页追问都必须由 AI 显式 mark_qa_topic 才入栏；
  // 空提示标记不再盲合并，后续同主题追问回合传 topicId=qa-1，同时用户消息保留确定性 follow messageId 路由。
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

test("R145-r4 D1 探针1：真实 Date.now + 5ms 异步 refresh 延迟连跑 11 轮，第2轮/第11轮均完整有序保留 t-1..t-N，首问永不丢失（R167：后续轮经专注页追问确定性路由续 qa-1）", async () => {
  const h = await createQaHarness();
  try {
    // 模拟真实宿主的 5ms 异步 agent.refresh（在事务内 refreshAgent 时发生）。
    const api: any = h.paseo.api;
    const originalRef = api.agents.ref.bind(api.agents);
    api.agents.ref = (agentId: string) => {
      const ref = originalRef(agentId);
      const originalRefresh = ref.refresh.bind(ref);
      ref.refresh = async () => { await sleep(5); return originalRefresh(); };
      return ref;
    };
    for (let i = 1; i <= 11; i += 1) {
      if (i === 1) {
        await simpleTurn(h, "t-1", "最早的问题必须永远保留", "真实时钟连续回答 1");
      } else {
        // R167×R174：主聊无显式锚点不再盲合并；同主题连续追问经 AI 显式 mark_qa_topic(topicId=qa-1) 准入，
        // 同时保留专注页追问的确定性 messageId 路由续 qa-1。
        const text = `真实时钟连续追问 ${i}`;
        const follow = await h.callControl({ agentId: "a1", action: "follow_up", topicId: "qa-1", text, clientRequestId: `r4-d1-probe1-${i}` });
        assert.equal(follow.ok, true, JSON.stringify(follow));
        assert.match(follow.messageId, /^session-workbench:qa:follow:qa-1:/);
        await simpleTurn(h, `t-${i}`, text, `真实时钟连续回答 ${i}`, { messageId: follow.messageId, clientMessageId: follow.messageId }, { topicId: "qa-1" });
      }
      if (i === 2 || i === 11) {
        const got = await h.callControl({ agentId: "a1", action: "get_topic", topicId: "qa-1" });
        assert.equal(got.ok, true);
        const expectedIds = Array.from({ length: i }, (_, k) => `t-${k + 1}`);
        assert.deepEqual(got.rounds.map((r: any) => r.turnId), expectedIds, `第 ${i} 轮 get_topic 必须完整有序包含 t-1..t-${i}`);
        const firstText = got.rounds[0]?.blocks?.find((b: any) => b.role === "user" && b.kind === "text")?.text;
        assert.equal(firstText, "最早的问题必须永远保留", "containsFirstQuestion === true");
        assert.equal(got.rounds.length, i);
        assert.equal(got.contextComplete, true);
      }
    }
    const qa = parseQaDocStrict(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY], "a1")!;
    const topic = qa.topics["qa-1"]!;
    assert.deepEqual(topic.turnIds, ["t-4", "t-5", "t-6", "t-7", "t-8", "t-9", "t-10", "t-11"], "metadata 仍仅保留热尾8指针");
    const archived = await new QaArchive(h.archiveRoot).loadTopic("a1", "qa-1");
    assert.equal(archived?.rounds.length, 11, "归档全量11轮");
    for (const round of archived!.rounds) {
      assert.equal(round.committed, true, `round ${round.turnId} 必须显式 committed:true`);
      assert.equal(round.topicCreatedAt, topic.createdAt, `round ${round.turnId} 必须绑定当前主题代数 topicCreatedAt`);
      assert.ok(round.producedAt >= topic.createdAt, "producedAt 为事务内权威提交时间，不早于主题 createdAt");
    }
    const got11 = await h.callControl({ agentId: "a1", action: "get_topic", topicId: "qa-1" });
    assert.deepEqual(got11.rounds.map((r: any) => r.turnId), Array.from({ length: 11 }, (_, k) => `t-${k + 1}`));
  } finally { await h.dispose(); }
});

test("R145-r4 D1 探针2：createdAt=T0 已有主题注入无 committed 标记且 producedAt=T0+1500 的 r1 幽灵，再提交 t2/t3 仅返回 t-1..t-3", async () => {
  let now = T0;
  const h = await createQaHarness({ now: () => now });
  try {
    await simpleTurn(h, "t-1", "第一轮合法问题", "第一轮合法回答");
    const qa1 = parseQaDocStrict(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY], "a1")!;
    const createdAt = qa1.topics["qa-1"]!.createdAt;
    assert.equal(createdAt, T0, "已有主题 createdAt=T0");
    const archive = new QaArchive(h.archiveRoot);
    // 模拟 r1 失败遗留：无 committed:true/topicCreatedAt，producedAt 甚至晚于 createdAt
    await archive.appendRound("a1", "qa-1", {
      turnId: "t-ghost-failed", producedAt: T0 + 1500,
      user: [{ text: "幽灵失败问题不得泄漏" }], assistant: [{ text: "幽灵失败回答不得泄漏" }], hasRealUser: true,
    }, T0 + 1500);
    now = T0 + 1000;
    // R167×R174：同主题后续轮为专注页追问，由 AI 显式 mark_qa_topic(topicId=qa-1) 准入并经确定性 messageId 路由到 qa-1，
    // 验证归档代际与幽灵隔离。
    const follow2 = await h.callControl({ agentId: "a1", action: "follow_up", topicId: "qa-1", text: "第二轮合法问题", clientRequestId: "r4-d1-probe2-t2" });
    assert.equal(follow2.ok, true, JSON.stringify(follow2));
    await simpleTurn(h, "t-2", "第二轮合法问题", "第二轮合法回答", { messageId: follow2.messageId, clientMessageId: follow2.messageId }, { topicId: "qa-1" });
    now = T0 + 2000;
    const follow3 = await h.callControl({ agentId: "a1", action: "follow_up", topicId: "qa-1", text: "第三轮合法问题", clientRequestId: "r4-d1-probe2-t3" });
    assert.equal(follow3.ok, true, JSON.stringify(follow3));
    await simpleTurn(h, "t-3", "第三轮合法问题", "第三轮合法回答", { messageId: follow3.messageId, clientMessageId: follow3.messageId }, { topicId: "qa-1" });
    const got = await h.callControl({ agentId: "a1", action: "get_topic", topicId: "qa-1" });
    assert.equal(got.ok, true);
    assert.deepEqual(got.rounds.map((r: any) => r.turnId), ["t-1", "t-2", "t-3"], "严格白名单只返回当前代际显式提交轮次，晚时间戳幽灵也不得泄漏");
    assert.equal(JSON.stringify(got).includes("t-ghost-failed"), false);
    assert.equal(JSON.stringify(got).includes("幽灵失败"), false);
    const stored = await archive.loadTopic("a1", "qa-1");
    assert.deepEqual(stored?.rounds.map(r => r.turnId), ["t-1", "t-2", "t-3"], "后续写穿时净化旧无标记幽灵");
    for (const r of stored!.rounds) {
      assert.equal(r.committed === true && r.topicCreatedAt === createdAt, true);
      assert.equal(r.topicCreatedAt, createdAt);
    }
    // 同 topicId 被新主题重建（createdAt 变化）时旧代际自动隔离
    await archive.saveTopic("a1", {
      version: 1, agentId: "a1", topicId: "qa-1", updatedAt: createdAt,
      allTurnIds: ["t-old-gen"],
      rounds: [{ turnId: "t-old-gen", producedAt: createdAt + 9999, committed: true, topicCreatedAt: createdAt - 1, user: [{ text: "旧代际问题" }], assistant: [{ text: "旧代际回答" }], hasRealUser: true }],
    });
    const gotNewGen = await h.callControl({ agentId: "a1", action: "get_topic", topicId: "qa-1" });
    assert.equal(JSON.stringify(gotNewGen).includes("t-old-gen"), false, "topicCreatedAt 不等于当前代数的旧代际轮次被隔离");
    // 缺失的热尾 t-1..t-3 从权威时间线回源补齐并写回当前代际显式标记
    assert.deepEqual(gotNewGen.rounds.map((r: any) => r.turnId), ["t-1", "t-2", "t-3"]);
    const repaired = await archive.loadTopic("a1", "qa-1");
    assert.deepEqual(repaired?.rounds.map(r => r.turnId), ["t-1", "t-2", "t-3"]);
  } finally { await h.dispose(); }
});

function renderAssistant(text: string) {
  const now = Date.now();
  const topic: any = {
    version: 1, agentId: "a1", topicId: "qa-1", allTurnIds: ["t-lex"], updatedAt: now,
    rounds: [{ turnId: "t-lex", producedAt: now, user: [{ text: "词法安全" }], assistant: [{ text }], hasRealUser: true }],
  };
  return renderArchivedTopic(topic, undefined).rounds[0]!.blocks.filter((b: any) => b.kind === "text").map((b: any) => b.text).join("\n");
}

test("R145-r4 D11 词法三绕过：CRLF/CR 围栏准确关闭后续净化、偶数反斜杠 \\\\![ 与 \\\\\\\\![ 正常净化、alt 内 code span ] 不提前闭合", () => {
  // 1) CRLF 围栏：关闭行带 \r 必须识别，围栏外 <img> 与远程图仍净化
  const codeCrlf = "```html\r\n<img src=https://example.com/code-crlf.png>\r\n```";
  const crlfDoc = `${codeCrlf}\r\n<img src=x onerror=alert(1)>\r\n![远程 CRLF](https://evil.example/after-crlf.png)\r\n尾随真实文字`;
  const crlfOut = renderAssistant(crlfDoc);
  assert.ok(crlfOut.includes(codeCrlf), "CRLF 围栏代码块（含内部 <img> 语法）原文逐字保留");
  const crlfProse = crlfOut.replace(codeCrlf, "");
  for (const forbidden of ["<img", "onerror", "after-crlf.png", "![远程"]) assert.equal(crlfProse.includes(forbidden), false, `CRLF 围栏关闭后仍泄漏 ${forbidden}: ${crlfProse}`);
  assert.ok(crlfProse.includes("尾随真实文字"));
  assert.ok((crlfProse.match(/\[图片：/g) ?? []).length >= 2, "CRLF 围栏外 img 与远程图均安全占位");

  // 2) 单独 CR 行尾围栏同样准确关闭
  const codeCr = "```svg\r<svg onload=alert(1)></svg>\r```";
  const crDoc = `${codeCr}\r![远程 CR](https://evil.example/after-cr.png)\r<img src=x onerror=alert(2)>`;
  const crOut = renderAssistant(crDoc);
  assert.ok(crOut.includes(codeCr), "CR-only 围栏代码块原文逐字保留");
  const crProse = crOut.replace(codeCr, "");
  for (const forbidden of ["after-cr.png", "<img", "onerror", "<svg", "onload"]) assert.equal(crProse.includes(forbidden), false, `CR 围栏关闭后仍泄漏 ${forbidden}: ${crProse}`);

  // 3) 反斜杠奇偶：单 \! 保留字面；双 \\! 与四 \\\\! 是有效图片语法必须净化
  const singleEscaped = "\\![literal](https://evil.example/single-escaped.png)";
  const outEsc = renderAssistant(`前缀 ${singleEscaped} 后缀`);
  assert.ok(outEsc.includes(singleEscaped), "奇数个反斜杠(1)的 \\! 保留字面转义文本");
  const outDouble = renderAssistant("前缀 \\\\![双反斜杠图](https://evil.example/double-backslash.png) 后缀");
  assert.ok(outDouble.includes("[图片：双反斜杠图]"), "偶数(2)反斜杠 \\\\![ 必须按有效图片净化");
  assert.equal(outDouble.includes("double-backslash.png"), false);
  assert.equal(outDouble.includes("![双反斜杠图]"), false);
  const outQuad = renderAssistant("前缀 \\\\\\\\![四反斜杠图](https://evil.example/quad-backslash.png) 后缀");
  assert.ok(outQuad.includes("[图片：四反斜杠图]"), "偶数(4)反斜杠 \\\\\\\\![ 必须按有效图片净化");
  assert.equal(outQuad.includes("quad-backslash.png"), false);
  const outTriple = renderAssistant("前缀 \\\\\\![三反斜杠](https://evil.example/triple.png) 后缀");
  // 三个反斜杠：前两个转义为字面反斜杠，第三个转义 ! → 仍是字面文本，保留原文
  assert.ok(outTriple.includes("\\![三反斜杠](https://evil.example/triple.png)"));

  // 4) alt 内含行内 code span 的 ] 不参与方括号深度配对
  const codeAlt = renderAssistant("前缀 ![a `]` b [x [y]]](https://evil.example/code-alt.png) 后续真实文字");
  assert.ok(codeAlt.includes("[图片：a b x y]"), "alt 内 code span ] 不提前结束，嵌套括号/行内代码整体识别为远程图");
  assert.equal(codeAlt.includes("code-alt.png"), false);
  assert.equal(codeAlt.includes("![a"), false);
  assert.ok(codeAlt.includes("后续真实文字"));

  // 5) 环绕代码原文仍保护，且 CRLF 围栏后真实富 HTML 仍净化
  const inlineProtected = "`![x](https://example.com/inline.png) <svg onload=alert(1)></svg>`";
  const mixOut = renderAssistant(`${inlineProtected}\r\n<img src=x onerror=alert(3)>\r\n<svg onload=alert(4)><image href=https://evil.example/s4.png /></svg>`);
  assert.ok(mixOut.includes(inlineProtected), "行内代码原文保留");
  const mixProse = mixOut.replace(inlineProtected, "");
  for (const forbidden of ["<img", "onerror", "<svg", "<image", "s4.png", "onload"]) assert.equal(mixProse.includes(forbidden), false, `混合文档仍泄漏 ${forbidden}: ${mixProse}`);
});
