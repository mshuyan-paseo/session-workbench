import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createQaHarness, userEntry, assistantEntry, markToolEntry } from "./helpers.ts";
import {
  QA_TOPICS_METADATA_KEY, parseQaDocStrict, projectQaReview, qaDocSchema,
} from "../../shared/qa-contract.ts";
import { QaArchive } from "../../server/qa/archive.ts";
import { renderArchivedTopic } from "../../server/qa/render.ts";

const NOW = 2_500_000_000_000;

async function simpleTurn(
  h: Awaited<ReturnType<typeof createQaHarness>>, turnId: string, userText: string, assistantText: string,
  extra: Record<string, unknown> = {}, markInput: Record<string, unknown> = {},
) {
  // R235：历史 mark_qa_topic 入栏/恢复/归档用例代表长任务运行中（回答可能被后续输出刷走）的会话，补充真实运行态快照。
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

test("R145-r3 D3/S1 五种原型 toJSON 非枚举 getter 污染：纯字节累加零 getter/零 JSON.stringify，81323B/65537B 拒绝且 65536B 精确接受", () => {
  const fixture = JSON.parse(readFileSync(resolve(process.cwd(), "tests/fixtures/qa-canonical-vectors.json"), "utf8"));
  const oversized = fixture.vectors.find((v: any) => v.id === "oversized-doc-over-64k").raw;
  const makeSized = (target: number): any => {
    const raw = structuredClone(oversized);
    let bytes = Buffer.byteLength(JSON.stringify(raw), "utf8");
    let g = 0;
    for (const topic of Object.values(raw.topics) as any[]) {
      for (const binding of topic.cardBindings as any[]) {
        if (bytes <= target) break;
        const uniqueBase = `b${g.toString(36)}_`;
        g += 1;
        if (binding.callId.length <= uniqueBase.length) continue;
        const reduce = Math.min(bytes - target, binding.callId.length - uniqueBase.length);
        binding.callId = uniqueBase + "x".repeat(binding.callId.length - reduce - uniqueBase.length);
        bytes -= reduce;
      }
    }
    if (bytes !== target) throw new Error(`无法精确构造 ${target}B 合法文档，实际 ${bytes}`);
    return raw;
  };
  const exact = makeSized(65536);
  const overOne = makeSized(65537);
  const huge = makeSized(81323);
  const AGENT = "agent-canonical";
  // 污染前确认测试样本本身为完整合法 QA 文档
  assert.ok(parseQaDocStrict(exact, AGENT), "65536B 样本应为完整合法文档");
  assert.equal(qaDocSchema.safeParse(overOne).success, true, "65537B 样本在无守卫时 schema 合法（仅超字节红线）");

  const targets: any[] = [Object.prototype, Array.prototype, String.prototype, Number.prototype, Boolean.prototype];
  const saved = targets.map(t => Object.getOwnPropertyDescriptor(t, "toJSON"));
  let getterHits = 0;
  let stringifyCalls = 0;
  const originalStringify = JSON.stringify;
  let observed: any;
  try {
    for (const target of targets) {
      Object.defineProperty(target, "toJSON", { configurable: true, enumerable: false, get() { getterHits += 1; return () => "ok"; } });
    }
    JSON.stringify = function (this: any, ...args: any[]) { stringifyCalls += 1; return (originalStringify as any).apply(this, args); } as any;
    observed = {
      hugeParse: parseQaDocStrict(huge, AGENT),
      hugeProject: projectQaReview(huge, AGENT, NOW),
      overOneParse: parseQaDocStrict(overOne, AGENT),
      overOneProject: projectQaReview(overOne, AGENT, NOW),
      exactParse: parseQaDocStrict(exact, AGENT),
      exactProject: projectQaReview(exact, AGENT, NOW),
      getterHits,
      stringifyCalls,
    };
  } finally {
    JSON.stringify = originalStringify;
    targets.forEach((target, i) => {
      const desc = saved[i];
      if (desc) Object.defineProperty(target, "toJSON", desc);
      else delete target.toJSON;
    });
  }
  assert.equal(observed.getterHits, 0, "五原型 toJSON getter 一次也不得触发");
  assert.equal(observed.stringifyCalls, 0, "读入口绝不得调用原生 JSON.stringify");
  assert.equal(observed.hugeParse, null, "81323B 超限文档必须 fail-closed");
  assert.equal(observed.hugeProject, null, "81323B 超限文档 projectQaReview 必须 null");
  assert.equal(observed.overOneParse, null, "65537B 超限文档必须 fail-closed");
  assert.equal(observed.overOneProject, null, "65537B 超限文档 projectQaReview 必须 null");
  assert.equal(observed.exactParse?.agentId, AGENT, "65536B 精确红线必须接受");
  assert.equal(observed.exactProject?.actionable, true, "65536B 精确红线 review 可投影");
  assert.equal(observed.exactProject?.actionableCount, 3);
});

test("R145-r3 D11 嵌套方括号/折行尖括号远程 Markdown 图与 svg/picture/script/style 等富 HTML 全部净化，代码块原文完好", () => {
  const codeInline = "`![x [y]](https://example.com/code.png) <svg onload=alert(1)><image href=https://example.com/c.png /></svg> <img src=https://example.com/c2.png>`";
  const fenced = "```html\n![f [nested]](https://example.com/fence.png)\n<svg onload=alert(2)><image href=https://example.com/f2.png /></svg>\n<img src=https://example.com/f3.png>\n```";
  const rich = [
    "嵌套远程图 ![x [y]](https://evil.example/track.png) 后续真实文字。",
    "多层折行 ![外层 [中层 [内层]]]( \n <https://evil.example/fold.png> \n ) 结束。",
    "<svg onload=\"alert(1)\"><image href=\"https://evil.example/s.png\" /></svg>",
    "<picture>\n<source srcset=\"https://evil.example/p.png\">\n<img src=\"x\"></picture>",
    "<IFRAME\n src=\"https://evil.example/frame.png\"></IFRAME>",
    "<video controls><source src=\"https://evil.example/v.mp4\"></video>",
    "<audio><source src=\"https://evil.example/a.mp3\"></audio>",
    "<object data=\"https://evil.example/o.svg\"></object><embed src=\"https://evil.example/e.swf\">",
    "<script>alert('https://evil.example/js')</script><style>@import url(https://evil.example/s.css);</style>",
    "<link rel=stylesheet href=https://evil.example/l.css><img src=https://evil.example/i.png onerror=alert(1)>",
  ].join("\n");
  const assistantParts = [{ text: [codeInline, fenced, rich].join("\n\n") }];
  const topic: any = {
    version: 1, agentId: "a1", topicId: "qa-1", allTurnIds: ["t-rich"], updatedAt: NOW,
    rounds: [{ turnId: "t-rich", producedAt: NOW, user: [{ text: "渲染安全测试" }], assistant: assistantParts, hasRealUser: true }],
  };
  const rendered = renderArchivedTopic(topic, undefined);
  const blocks = rendered.rounds[0]!.blocks;
  const text = blocks.filter((b: any) => b.kind === "text").map((b: any) => b.text).join("\n");
  assert.ok(text.includes(codeInline), "行内代码中的原始 Markdown/HTML 必须逐字保留");
  assert.ok(text.includes(fenced), "围栏代码块中的原始 Markdown/HTML 必须逐字保留");
  // 剥离代码区域后检查所有富内容均已净化
  const prose = text.replace(codeInline, "").replace(fenced, "");
  for (const forbidden of ["![", "<svg", "<image", "<picture", "<source", "<img", "<iframe", "<IFRAME", "<video", "<audio", "<object", "<embed", "<script", "<style", "<link", "evil.example", "onload", "onerror", "@import"]) {
    assert.equal(prose.toLowerCase().includes(forbidden.toLowerCase()), false, `非代码区域仍泄漏危险原文 ${forbidden}: ${prose.slice(-1200)}`);
  }
  for (const kept of ["嵌套远程图", "后续真实文字", "多层折行", "结束", "x y", "外层 中层 内层"]) assert.ok(prose.includes(kept), `真实文字/alt 保留 ${kept}`);
  assert.ok((prose.match(/\[图片：/g) ?? []).length >= 4, "远程图与富媒体均降级为纯文本图片占位");
});

test("R145-r3 D1 恢复全量归档：11 轮全部保留可读，首提交仅重置旧残留，setMetadata 失败绝不泄漏归档（R167：后续轮经专注页追问确定性路由续同题 qa-1）", async () => {
  let now = NOW;
  const h = await createQaHarness({ now: () => now, retryDelaysMs: [3_600_000] });
  try {
    // R235：写失败回合本身处在可能被后续输出刷走的长任务会话中（先提交失败再被下回合收割补提交）。
    h.paseo.ensure("a1").waitingOn = 1;
    const archive = new QaArchive(h.archiveRoot);
    // 1) 失败首回合绝不写 archive
    h.startTurn("a1", "t-fail");
    const failMark = await h.requestMark("a1", {});
    assert.equal(failMark.ok, true, JSON.stringify(failMark));
    h.endTurn("a1");
    h.paseo.setTimeline("a1", [
      userEntry("t-fail", 1, "失败回合问题"), markToolEntry("t-fail", 2, {}, { callId: "call-mark-t-fail" }),
      assistantEntry("t-fail", 3, "失败回合回答"),
    ]);
    h.paseo.failNextWrite("reject metadata r3 D1");
    await h.turnAfter("a1", "t-fail");
    assert.equal(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY], undefined);
    assert.equal(await archive.loadTopic("a1", "qa-1"), null, "写失败回合不得落归档");
    // 2) 模拟旧版本残留的同号 qa-1 脏轮次；新主题首次成功提交必须重置归档
    now += 1000;
    await archive.appendRound("a1", "qa-1", { turnId: "t-old-residue", producedAt: now - 5000, user: [{ text: "旧失败残留" }], assistant: [{ text: "不得再出现" }], hasRealUser: true }, now - 5000);
    // R167：主聊空提示标记不再盲合并；t-1 以 mark_qa_topic 显式 title 唯一匹配既有 qa-1「失败回合问题」归并同题，检验显式路由。
    await simpleTurn(h, "t-1", "第一轮真实问题", "第一轮真实回答", {}, { title: "失败回合问题" });
    let archived = await archive.loadTopic("a1", "qa-1");
    // R162-r3：t-fail 的 staged mark 在新回合暂存前被跨回合主动收割；正文已落盘 → 正常补提交不丢单，
    // 这次补提交即 qa-1 的首次成功提交，无 committed 标记的 t-old-residue 残片按白名单重置；t-1 随后凭显式 title 唯一匹配归并同一主题。
    assert.deepEqual(archived?.rounds.map(r => r.turnId), ["t-fail", "t-1"], "写失败回合补提交不丢单且旧无标记残留被重置");
    archived = await archive.loadTopic("a1", "qa-1");
    // 3) 连续追问 11 轮（外加被补提交的写失败旧回合）：metadata 热尾只留 8，但归档/get_topic 全量保留 12 轮
    for (let i = 2; i <= 11; i += 1) {
      now += 1000;
      // R167×R174：主聊无显式锚点一律独立开条；本用例验证同主题全量归档，后续轮为带确定性 messageId 的专注页追问，
      // 须由 AI 显式 mark_qa_topic(topicId=qa-1) 准入后续写 qa-1。
      const text = `连续追问 ${i}`;
      const follow = await h.callControl({ agentId: "a1", action: "follow_up", topicId: "qa-1", text, clientRequestId: `r3-d1-archive-${i}` });
      assert.equal(follow.ok, true, JSON.stringify(follow));
      assert.match(follow.messageId, /^session-workbench:qa:follow:qa-1:/);
      await simpleTurn(h, `t-${i}`, text, `连续回答 ${i}`, { messageId: follow.messageId, clientMessageId: follow.messageId }, { topicId: "qa-1" });
    }
    const qa = parseQaDocStrict(h.paseo.metadataOf("a1")[QA_TOPICS_METADATA_KEY], "a1")!;
    const t = qa.topics["qa-1"]!;
    assert.equal(t.turnCount, 12, "写失败旧回合补提交 1 轮 + 后续连续 11 轮");
    assert.deepEqual(t.turnIds, ["t-4", "t-5", "t-6", "t-7", "t-8", "t-9", "t-10", "t-11"], "metadata 仅热尾 8 指针（含补提交的 t-fail 后仍取最近 8 轮）");
    archived = await archive.loadTopic("a1", "qa-1");
    assert.equal(archived?.rounds.length, 12, "QaArchive 必须保留补提交旧回合与全部 11 个后续已成功提交轮次，不得按热尾裁剪");
    assert.deepEqual(archived?.rounds.map(r => r.turnId), ["t-fail", ...Array.from({ length: 11 }, (_, i) => `t-${i + 1}`)]);
    assert.equal(archived?.rounds.every(r => r.committed === true && r.topicCreatedAt === t.createdAt), true, "全部轮次显式 committed 且绑定当前主题代际");
    const got = await h.callControl({ agentId: "a1", action: "get_topic", topicId: "qa-1" });
    assert.equal(got.ok, true);
    assert.equal(got.rounds.length, 12, "get_topic 全量 12 轮可读（补提交旧回合 + 后续 11 轮）");
    assert.deepEqual(got.rounds.map((r: any) => r.turnId), ["t-fail", ...Array.from({ length: 11 }, (_, i) => `t-${i + 1}`)]);
    assert.equal(got.rounds[0].blocks.find((b: any) => b.role === "assistant" && b.kind === "text")?.text, "失败回合回答", "被补提交的写失败旧回合原文完整可读");
    assert.equal(got.rounds[1].blocks.find((b: any) => b.role === "user" && b.kind === "text")?.text, "第一轮真实问题", "后续第1轮原文完整可读");
    assert.equal(got.rounds[11].blocks.find((b: any) => b.role === "assistant" && b.kind === "text")?.text, "连续回答 11");
    assert.equal(JSON.stringify(got).includes("t-old-residue"), false);
    assert.equal(got.contextComplete, true);
  } finally { await h.dispose(); }
});

test("R145-r3 D5 服务端双保险：同 clientRequestId 正文不同返回 IDEMPOTENCY_CONFLICT，绝不返回旧成功回执；同文重试仍幂等", async () => {
  let now = NOW;
  const h = await createQaHarness({ now: () => now });
  try {
    await simpleTurn(h, "t-1", "请解释发布窗口", "这是完整原文回答，可用于追问幂等冲突测试。");
    const reqId = "r3-stable-request-A";
    const first = await h.callControl({ agentId: "a1", action: "follow_up", topicId: "qa-1", text: "追问正文 A：请继续说明。", clientRequestId: reqId });
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal(h.paseo.calls.send.length, 1);
    const conflict = await h.callControl({ agentId: "a1", action: "follow_up", topicId: "qa-1", text: "追问正文 B：这是编辑后的全新非空追问。", clientRequestId: reqId });
    assert.equal(conflict.ok, false, "不同正文复用旧请求号必须拒绝而非返回旧成功");
    assert.equal(conflict.code, "IDEMPOTENCY_CONFLICT");
    assert.notEqual(conflict.ok === true ? conflict.messageId : undefined, first.messageId);
    assert.equal(h.paseo.calls.send.length, 1, "冲突请求不得发送 B，更不得重复 A");
    const retryA = await h.callControl({ agentId: "a1", action: "follow_up", topicId: "qa-1", text: "追问正文 A：请继续说明。", clientRequestId: reqId });
    assert.equal(retryA.ok, true);
    assert.equal(retryA.messageId, first.messageId, "同文重试仍幂等返回旧 messageId");
    assert.equal(h.paseo.calls.send.length, 1);
  } finally { await h.dispose(); }
});
