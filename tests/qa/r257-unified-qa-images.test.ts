import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import * as ChatImageStrip from "../../shared/chat-image-strip.ts";
import * as QaContract from "../../shared/qa-contract.ts";
import * as ChatImageContract from "../../shared/chat-image-contract.ts";
import { renderArchivedRound, renderArchivedTopic, MAX_IMAGES_PER_ROUND } from "../../server/qa/render.ts";
import { MAX_IMAGE_BYTES, readSafeRasterImage } from "../../server/qa/images.ts";
import { createChatSessionGalleryHandlers } from "../../server/chat/session-gallery.ts";
import { createChatMessageImageHandler } from "../../server/chat/image-strip.ts";
import { createQaHarness, userEntry, assistantEntry, markToolEntry } from "./helpers.ts";

/**
 * R257 (target v0.9.9) red-first regression:
 *  Module A: QA render.ts consumes the same mdast recognizer as chat (no handwritten image/link regex drift);
 *    pure local raster links are cleaned to readable path-free text in place (numbered lists never split)
 *    and collected as round-bottom `display:"strip"` image blocks; nested legal local images stay inside
 *    their containers as safe placeholders and join the same strip; link-wrapped images never leak the
 *    outer destination; per-round 16-image budget + referential transparency + R145 safety placeholders hold.
 *  Module C: 8 MiB single-image read limit across readSafeRasterImage / QA imageRead / chat session read,
 *    strict 8 MiB + 1 byte TOO_LARGE, Zod output schemas accept 5 MiB / 7.9 MiB / exact 8 MiB.
 */

const QA = QaContract as any;
const ChatContract = ChatImageContract as any;
const ChatStrip = ChatImageStrip as any;

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0]);
const EIGHT_MIB = 8 * 1024 * 1024;
const FIVE_MIB = 5 * 1024 * 1024;
const SEVEN_POINT_NINE_MIB = Math.floor(7.9 * 1024 * 1024);
const EXPECTED_MAX_BASE64 = Math.ceil(EIGHT_MIB / 3) * 4;

function pngOfSize(size: number, tag: string): Buffer {
  const buf = Buffer.alloc(size);
  PNG.copy(buf, 0);
  const marker = Buffer.from(tag, "utf8");
  marker.copy(buf, PNG.length);
  return buf;
}

function fileUrl(path: string): string {
  return "file:///" + path.replace(/\\/g, "/");
}

function roundWith(assistantText: string, extra: { user?: any[] } = {}): any {
  return {
    turnId: "t-r257", producedAt: 100, roundSeq: 1, hasRealUser: true,
    user: extra.user ?? [],
    assistant: [{ text: assistantText }],
  };
}

test("R257-00 单一 mdast 权威源：server/qa/render.ts 不再含手写 scanMarkdownImages/linkRe，改为复用 shared/chat-image-strip.ts 的 AST 识别结果", () => {
  const src = readFileSync(resolve(process.cwd(), "server/qa/render.ts"), "utf8");
  assert.equal(src.includes("scanMarkdownImages"), false, "手写 scanMarkdownImages 必须退役");
  assert.equal(src.includes("linkRe"), false, "手写 linkRe 正则必须退役");
  assert.equal(src.includes("expandReferenceImages"), false, "手写引用图展开正则必须退役");
  assert.match(src, /from "\.\.\/\.\.\/shared\/chat-image-strip\.ts"/, "render.ts 必须直接复用 shared/chat-image-strip.ts");
  assert.equal(typeof ChatStrip.collectQaMarkdownImageAnalysis, "function", "shared/chat-image-strip.ts 必须导出 QA 同源 AST 识别结果");
  assert.equal(typeof ChatStrip.collectChatImageOccurrences, "function", "shared/chat-image-strip.ts 必须导出统一 occurrence 识别结果供 QA/chat 共用");
  const analysis = ChatStrip.collectQaMarkdownImageAnalysis("![内联](shots/a.png) 与 [纯链](shots/b.png) 和 `![代码](shots/c.png)`");
  assert.equal(analysis.occurrences.length, 2, "只识别真实 mdast image/link 节点");
  assert.deepEqual(analysis.occurrences.map((o: any) => [o.kind, o.eligible, o.destination, o.promotable]), [
    ["inline_image", true, "shots/a.png", true],
    ["link", true, "shots/b.png", false],
  ]);
});

test("R257-01 问答纯链接编号列表：正文连贯不断裂、链接清洗为可读文字零路径泄漏，末尾按文档序产出连续 display:strip 块并与同回合内联图去重", () => {
  const text = [
    "截图如下：",
    "",
    "1. 登录页 [登录页终稿](<file:///C:/work/shots/login.png>)",
    "2. 首页 [首页设计](file:///C:/work/shots/home.png)",
    "3. 列表 [列表草稿](file:///C:/work/shots/list.png)",
    "4. 详情 [详情页终稿](file:///C:/work/shots/detail.png)",
    "",
    "以上为全部截图。",
  ].join("\n");
  const result = renderArchivedRound("a-r257", "qa-r257", roundWith(text), undefined);
  const blocks = result.rendered.blocks as any[];
  const textBlocks = blocks.filter(b => b.kind === "text");
  assert.equal(textBlocks.length, 1, `编号列表必须保留为同一个连续文本块，实际 ${textBlocks.length}`);
  const body = textBlocks[0]!.text as string;
  assert.equal(body, [
    "截图如下：",
    "",
    "1. 登录页 登录页终稿",
    "2. 首页 首页设计",
    "3. 列表 列表草稿",
    "4. 详情 详情页终稿",
    "",
    "以上为全部截图。",
  ].join("\n"));
  for (const forbidden of ["file:///", "C:/work", "login.png", "home.png", "list.png", "detail.png", "](", "![", "[图片："]) {
    assert.equal(body.includes(forbidden), false, `正文不得泄漏原始路径/图片语法：${forbidden}`);
  }
  const images = blocks.filter(b => b.kind === "image");
  assert.equal(images.length, 4, "四个纯本地栅格链接必须聚成四个 strip image 块");
  assert.deepEqual(images.map(b => b.display), ["strip", "strip", "strip", "strip"]);
  assert.deepEqual(images.map(b => b.alt), ["登录页终稿", "首页设计", "列表草稿", "详情页终稿"]);
  assert.deepEqual(images.map(b => b.role), ["assistant", "assistant", "assistant", "assistant"]);
  assert.equal(result.sources.length, 4);
  assert.deepEqual(result.sources.map((s: any) => s.source.kind), ["path", "path", "path", "path"]);
  assert.deepEqual(result.sources.map((s: any) => s.source.dest), [
    "C:/work/shots/login.png", "C:/work/shots/home.png", "C:/work/shots/list.png", "C:/work/shots/detail.png",
  ]);
  assert.deepEqual(result.sources.map((s: any) => s.source.relative), [false, false, false, false]);
  assert.deepEqual(result.sources.map((s: any) => s.blockIndex), blocks.map((b, i) => b.kind === "image" ? i : -1).filter(i => i >= 0));
  assert.equal(blocks[blocks.length - 1]!.kind, "image", "strip 块必须位于回合末尾");
  for (const img of images) {
    assert.match(img.imgRef, /^i[0-9a-f]{20}$/, "imgRef 必须是不透明短令牌");
    assert.equal(Object.hasOwn(img, "path"), false);
    assert.equal(Object.hasOwn(img, "dest"), false);
  }
  assert.equal(JSON.stringify(result.rendered).includes("C:/work"), false, "客户端回合块永不携带本机路径");
  assert.equal(JSON.stringify(result.rendered).includes("file:///"), false);

  // 同回合内联图与同路径纯链接去重；重复纯链接只保留首现。
  const mixed = [
    "![同图内联](shots/a.png)",
    "",
    "1. 第一项 [同图链接](shots/a.png)",
    "2. 第二项 [另一张](shots/b.png)",
    "3. 第三项 [重复另一张](./shots/b.png)",
  ].join("\n");
  const deduped = renderArchivedRound("a-r257", "qa-r257", roundWith(mixed), undefined);
  const dBlocks = deduped.rendered.blocks as any[];
  const dImages = dBlocks.filter(b => b.kind === "image");
  assert.equal(dImages.length, 2, "内联同路径链接不进 strip；重复链接只保留一个 strip 块");
  assert.equal(dImages[0]!.display, "inline");
  assert.equal(dImages[0]!.alt, "同图内联");
  assert.equal(dImages[1]!.display, "strip");
  assert.equal(dImages[1]!.alt, "另一张");
  assert.deepEqual(deduped.sources.map((s: any) => s.source.dest), ["shots/a.png", "shots/b.png"]);
  assert.deepEqual(deduped.sources.map((s: any) => s.source.relative), [true, true]);
  const dText = dBlocks.filter(b => b.kind === "text").map((b: any) => b.text).join("\n");
  assert.ok(dText.includes("1. 第一项 同图链接"));
  assert.ok(dText.includes("2. 第二项 另一张"));
  assert.ok(dText.includes("3. 第三项 重复另一张"));
  assert.equal(dText.includes("shots/"), false);
});

test("R257-02 问答嵌套容器 ![合法图]：列表/引用/表格/强调/标题/链接包图容器完整不拆，外层 y 不误收，合法内层图统一归入 strip 且零路径泄漏", () => {
  const text = [
    "- 列表项 ![列表图](shots/list.png) 收尾",
    "- 第二项 [普通链接](shots/link-in-list.png)",
    "",
    "> 引用内容 ![引用图](shots/quote.png) 结尾",
    "",
    "| 场景 | 图示 |",
    "| --- | --- |",
    "| 表格项 | ![表图](shots/table.png) |",
    "",
    "**加粗包图 ![加粗图](shots/strong.png) 尾**",
    "",
    "## 标题含图 ![标题图](shots/heading.png) 收尾",
    "",
    "[![内联链接缩略图](shots/inner.png)](shots/outer.png)",
    "",
    "[![引用链接缩略图](shots/inner-ref.png)][view]",
    "",
    "[view]: shots/outer-ref.png",
  ].join("\n");
  const result = renderArchivedRound("a-r257", "qa-r257", roundWith(text), undefined);
  const blocks = result.rendered.blocks as any[];
  const textBlocks = blocks.filter(b => b.kind === "text");
  assert.equal(textBlocks.length, 1, `嵌套容器被替换为行内安全占位后仍应保持单个完整 Markdown 文本块，实际 ${textBlocks.length}`);
  const body = textBlocks[0]!.text as string;
  for (const expected of [
    "- 列表项 [图片：列表图] 收尾",
    "- 第二项 普通链接",
    "> 引用内容 [图片：引用图] 结尾",
    "| 场景 | 图示 |",
    "| --- | --- |",
    "| 表格项 | [图片：表图] |",
    "**加粗包图 [图片：加粗图] 尾**",
    "## 标题含图 [图片：标题图] 收尾",
    "[图片：内联链接缩略图]",
    "[图片：引用链接缩略图]",
  ]) {
    assert.ok(body.includes(expected), `容器/占位必须完整保留：${expected}\n实际正文：\n${body}`);
  }
  for (const forbidden of ["![", "shots/", ".png", "outer", "[view]", "]("]) {
    assert.equal(body.includes(forbidden), false, `清洗后的正文不得泄漏路径/原始图片或外链语法：${forbidden}\n${body}`);
  }
  const images = blocks.filter(b => b.kind === "image");
  assert.equal(images.length, 8, "合法内层图/列表链接按文档顺序全部进入 strip，外层 y.png 与 y-ref 不误收");
  assert.equal(images.every(b => b.display === "strip"), true);
  assert.deepEqual(result.sources.map((s: any) => s.source.dest), [
    "shots/list.png", "shots/link-in-list.png", "shots/quote.png", "shots/table.png",
    "shots/strong.png", "shots/heading.png", "shots/inner.png", "shots/inner-ref.png",
  ]);
  assert.equal(JSON.stringify(result.rendered).includes("outer"), false);
  assert.equal(JSON.stringify(result.rendered).includes(".png"), false, "回合块只保留 alt/imgRef，不泄漏任何文件名或路径");

  // 清洗后文本仍可被 mdast 解析出原容器类型（列表/引用/表格/强调/标题结构未被拆坏）。
  for (const marker of ["- 列表项", "> 引用内容", "| --- | --- |", "**加粗包图", "## 标题含图"]) assert.ok(body.includes(marker));
});

test("R257-03 问答与聊天同一复杂 Markdown 识别一致性：代码围栏/行内代码/数学/HTML 边界零漂移，内联+纯链接+嵌套图路径集合与聊天图库候选完全一致", () => {
  const md = [
    "# 总览 [总览链接](shots/overview.png)",
    "",
    "内联图 ![内联一](shots/inline-1.png) 与相对图 ![相对二](shots/rel-2.png)",
    "",
    "[纯链接三](shots/link-3.png) 和 [重复一](shots/inline-1.png) 和 [重复三](./shots/link-3.png)",
    "",
    "- 列表图 ![列表图](shots/nested-4.png) 与 [列表链接](shots/list-link-5.png)",
    "",
    "```md",
    "![代码围栏伪图](shots/code-fence.png)",
    "[代码围栏伪链](shots/code-fence-link.png)",
    "```",
    "",
    "行内代码 `![行内伪图](shots/code-inline.png) [行内伪链](shots/code-inline-link.png)` 保留。",
    "",
    "数学 $a + ![美元伪图](shots/dollar.png) + b$ 与 \\( [斜杠伪链](shots/slash.png) \\) 保留。",
    "",
    "$$",
    "![块公式伪图](shots/block-math.png)",
    "$$",
    "",
    "行内 HTML <span>![HTML伪图](shots/html-inline.png) [HTML伪链](shots/html-inline-link.png)</span> 后续",
    "",
    "<img src=\"https://evil.example/raw.png\" onerror=\"alert(1)\"> <svg onload=alert(1)></svg>",
    "",
    "<div>[本地链接](file:///C:/work/raw.png)</div>",
  ].join("\n");
  const chatGallery = ChatStrip.extractChatGalleryAssistantCandidates(md);
  const chatDestinations = chatGallery.items.map((i: any) => i.destination);
  assert.deepEqual(chatDestinations, [
    "shots/overview.png", "shots/inline-1.png", "shots/rel-2.png", "shots/link-3.png", "shots/nested-4.png", "shots/list-link-5.png",
  ], "聊天图库候选不受代码/数学/HTML 伪图影响");
  const chatStrip = ChatStrip.extractChatStripImageCandidates(md);
  assert.deepEqual(chatStrip.items.map((i: any) => i.destination), [
    "shots/overview.png", "shots/link-3.png", "shots/list-link-5.png",
  ], "聊天纯链接条排除内联/嵌套 ![..] 与重复路径");

  const result = renderArchivedRound("a-r257", "qa-r257", roundWith(md), undefined);
  const blocks = result.rendered.blocks as any[];
  const images = blocks.filter(b => b.kind === "image");
  const qaDestinations = result.sources.map((s: any) => s.source.dest);
  assert.deepEqual([...qaDestinations].sort(), [...chatDestinations].sort(), "问答 image 块（inline+strip）与聊天图库候选目的地集合/去重完全一致");
  assert.equal(qaDestinations.length, chatDestinations.length);
  const inlineImages = images.filter(b => b.display === "inline");
  const stripImages = images.filter(b => b.display === "strip");
  assert.equal(inlineImages.length, 2, "顶层段落直接子图保持 inline 原地展示");
  assert.equal(stripImages.length, 4, "标题/列表内嵌图与纯链接统一归入回合底部 strip");
  for (const forbidden of ["shots/code-fence.png", "shots/code-fence-link.png", "shots/code-inline.png", "shots/code-inline-link.png", "shots/dollar.png", "shots/slash.png", "shots/block-math.png", "shots/html-inline.png", "shots/html-inline-link.png"]) {
    assert.equal(qaDestinations.includes(forbidden), false, `伪图/伪链不得成为 image 块：${forbidden}`);
  }
  const text = blocks.filter(b => b.kind === "text").map((b: any) => b.text).join("\n");
  // 代码围栏与行内反引号原文逐字保真。
  assert.ok(text.includes("```md\n![代码围栏伪图](shots/code-fence.png)\n[代码围栏伪链](shots/code-fence-link.png)\n```"), "代码围栏原文逐字保真");
  assert.ok(text.includes("`![行内伪图](shots/code-inline.png) [行内伪链](shots/code-inline-link.png)`"), "行内代码原文逐字保真");
  // 数学公式与行内 HTML 边界与聊天一致：不成为 image 块/不残留 Markdown 图片语法于普通正文。
  assert.ok(text.includes("$a + "), "数学公式按原样保留不拆图");
  assert.equal(text.includes("<img"), false, "危险 <img> 必须降级占位");
  assert.equal(text.includes("<svg"), false, "危险 <svg> 必须降级占位");
  assert.equal(text.includes("onerror"), false);
  assert.equal(text.includes("onload"), false);
  assert.ok(text.includes("[图片：HTML伪图]"), "htmlOpaque 内的伪图被清洗为纯文本占位且绝不成为图片块");
  assert.ok(text.includes("HTML伪链"), "htmlOpaque 内的本地链接清洗为纯文字不下发链接");
  assert.ok(text.includes("本地链接"), "原始 HTML 块内残留的本地栅格链接同样清洗为可读文字");
  assert.equal(text.includes("C:/work/raw.png") || text.includes("file:///C:/work"), false, "任何残留本地链接路径都不得下发");
  // 普通正文中不再残留任何本地图片链接语法或路径。
  const prose = text
    .replace(/```md\n[\s\S]*?\n```/, "")
    .replace(/`[^`]*`/g, "")
    .replace(/\$\$[\s\S]*?\$\$/g, "")
    .replace(/\$[^$\n]*\$/g, "")
    .replace(/\\\([\s\S]*?\\\)/g, "");
  for (const forbidden of ["![", "](", "shots/", "file:///"]) {
    assert.equal(prose.includes(forbidden), false, `普通正文不得残留图片语法/路径 ${forbidden}: ${prose}`);
  }
  assert.ok(text.includes("[图片：列表图]"), "列表内嵌合法图在容器内保留可读安全占位");
  assert.ok(text.includes("[图片：总览链接]") === false, "纯本地链接清洗为链接文字，不显示为图片占位");
  assert.ok(text.includes("总览链接") && text.includes("纯链接三") && text.includes("列表链接"));
});

test("R257-04 单轮 16 图统一预算（附件+inline+strip）+ R145 安全占位 + 引用透明：超预算仅降级不泄路径，重复渲染逐字段一致", () => {
  assert.equal(MAX_IMAGES_PER_ROUND, 16);
  const links = Array.from({ length: 8 }, (_, i) => `${i + 1}. 链接项 [链接${i + 1}](C:/r257/links/l${i + 1}.png)`).join("\n");
  const nested = "- 嵌套甲 ![嵌套1](C:/r257/nested/n1.png) 收尾\n- 嵌套乙 ![嵌套2](C:/r257/nested/n2.png) 收尾";
  const inline = Array.from({ length: 10 }, (_, i) => `![内联${i + 1}](C:/r257/inline/i${i + 1}.png)`).join("\n\n");
  const hostile = "附加：![远程追踪](https://evil.example/track.png) 以及 <img src=\"https://evil.example/x.png\" onerror=\"alert(1)\"> 结束。";
  const text = [links, nested, inline, hostile].join("\n\n");
  const round = roundWith(text, {
    user: [{ text: "用户提问", images: [{ path: "C:/r257/attach/a1.png", fileName: "附件.png", mimeType: "image/png", size: 12 }] }],
  });
  const first = renderArchivedRound("a-r257", "qa-r257", round, undefined);
  const blocks = first.rendered.blocks as any[];
  const images = blocks.filter(b => b.kind === "image");
  assert.equal(images.length, 16, "单轮最多 16 个 image 块（附件 1 + 内联 10 + 预算内 strip 5）");
  assert.equal(first.sources.length, 16, "sources 与 image 块严格 1:1");
  assert.deepEqual(first.sources.map((s: any) => s.blockIndex), blocks.map((b, i) => b.kind === "image" ? i : -1).filter(i => i >= 0));
  const attach = images.find(b => b.role === "user");
  assert.ok(attach, "用户上传附件保持 image 块");
  assert.equal(attach.display, undefined, "用户上传附件保持原有缺省行为（无 display 字段）");
  const inlineBlocks = images.filter(b => b.display === "inline");
  const stripBlocks = images.filter(b => b.display === "strip");
  assert.equal(inlineBlocks.length, 10);
  assert.deepEqual(inlineBlocks.map(b => b.alt), Array.from({ length: 10 }, (_, i) => `内联${i + 1}`));
  assert.equal(stripBlocks.length, 5, "剩余预算 5 按文档顺序给 strip 候选（先 8 条纯链接的前 5）");
  assert.deepEqual(stripBlocks.map(b => b.alt), ["链接1", "链接2", "链接3", "链接4", "链接5"]);
  assert.deepEqual(stripBlocks.map(b => b.display), ["strip", "strip", "strip", "strip", "strip"]);
  const textOut = blocks.filter(b => b.kind === "text").map((b: any) => b.text).join("\n");
  for (const kept of ["1. 链接项 链接1", "8. 链接项 链接8", "[图片：嵌套1]", "[图片：嵌套2]", "[图片：远程追踪]", "附加：", "结束。"]) {
    assert.ok(textOut.includes(kept), `预算耗尽后仍保留可读纯文本/安全占位：${kept}`);
  }
  for (const forbidden of ["C:/r257", "file:///", "![", "<img", "onerror=", "evil.example/track.png", "evil.example/x.png", "[链接6](C:/r257"]) {
    assert.equal(textOut.includes(forbidden), false, `文本块不得泄漏路径或危险原文：${forbidden}`);
    assert.equal(JSON.stringify(first.rendered).includes(forbidden), false, `回合块不得泄漏：${forbidden}`);
  }
  assert.equal(JSON.stringify(first.sources).includes("evil.example"), false);
  // 超出预算的 strip 候选（链接6~8、嵌套1/2）仍只留安全文字/占位，不产生第17个 image 块也不产生额外 source。
  assert.equal(first.sources.some((s: any) => String(s.source.dest).includes("l6.png")), false);
  assert.equal(first.sources.some((s: any) => String(s.source.dest).includes("n1.png")), false);

  // R244 引用透明：同轮重复渲染、单独渲染、整话题渲染、额外预算参数被忽略，逐字段一致。
  const again = renderArchivedRound("a-r257", "qa-r257", round, undefined);
  const extraArg = (renderArchivedRound as any)("a-r257", "qa-r257", round, undefined, { remaining: 0 });
  assert.deepEqual(again, first);
  assert.deepEqual(extraArg, first, "对外可变 imageBudget 参数不得复活");
  const topic: any = { version: 1, agentId: "a-r257", topicId: "qa-r257", allTurnIds: ["t-r257"], updatedAt: 500, rounds: [round] };
  const topicRendered = renderArchivedTopic(topic, undefined);
  assert.deepEqual(topicRendered.rounds[0], first.rendered);
  assert.deepEqual(topicRendered.imageSources, first.sources);
});

function makeFakeChatPaseo(agentId: string, cwd: string, entries: any[], calls: any[] = []) {
  const timeline = {
    async *pages() {
      calls.push("pages");
      yield { payload: { entries, hasOlder: false } };
    },
  };
  return {
    agents: {
      ref: (id: string) => ({
        refresh: async () => {
          if (id !== agentId) throw new Error("wrong agent");
          return { agent: { id: agentId, cwd } };
        },
        timeline,
      }),
    },
  };
}

test("R257-05 8 MiB 上限契约与派生常量：QA_IMAGE_MAX_BYTES=8MiB、唯一派生 QA_IMAGE_MAX_BASE64_LENGTH、Zod 输出 Schema 接受 8MiB 且拒绝 byteLength/length 越界", () => {
  assert.equal(QA.QA_IMAGE_MAX_BYTES, EIGHT_MIB);
  assert.equal(MAX_IMAGE_BYTES, EIGHT_MIB);
  assert.equal(QA.QA_IMAGE_MAX_BASE64_LENGTH, EXPECTED_MAX_BASE64);
  assert.equal(EXPECTED_MAX_BASE64, 11_184_812);
  assert.ok(EXPECTED_MAX_BASE64 > 7_000_000 && EXPECTED_MAX_BASE64 < 32 * 1024 * 1024);
  assert.equal(QA.qaImageReadOutputSchema.safeParse({ ok: true, mime: "image/png", byteLength: EIGHT_MIB, base64: "A".repeat(EXPECTED_MAX_BASE64) }).success, true);
  assert.equal(QA.qaImageReadOutputSchema.safeParse({ ok: true, mime: "image/png", byteLength: EIGHT_MIB + 1, base64: "AAAA" }).success, false);
  assert.equal(QA.qaImageReadOutputSchema.safeParse({ ok: true, mime: "image/png", byteLength: EIGHT_MIB, base64: "A".repeat(EXPECTED_MAX_BASE64 + 1) }).success, false);
  assert.equal(QA.qaImageReadOutputSchema.safeParse({ ok: false, code: "TOO_LARGE" }).success, true);
  for (const schemaName of ["chatMessageImageReadOutputSchema", "chatSessionImageReadOutputSchema"]) {
    const schema = ChatContract[schemaName];
    assert.ok(schema, `shared/chat-image-contract.ts 必须导出 ${schemaName}`);
    assert.equal(schema.safeParse({ ok: true, mime: "image/png", byteLength: EIGHT_MIB, base64: "A".repeat(EXPECTED_MAX_BASE64) }).success, true, `${schemaName} 必须接受 8MiB 输出`);
    assert.equal(schema.safeParse({ ok: true, mime: "image/png", byteLength: EIGHT_MIB + 1, base64: "AAAA" }).success, false, `${schemaName} 拒绝 8MiB+1`);
  }
  // Rendered block 向下兼容：旧数据缺省 display 仍合法；inline/strip 合法；其他值拒绝。
  const legacy = { kind: "image", role: "assistant", imgRef: "i0123456789abcdef0123", alt: "旧图" };
  assert.equal(QA.qaRenderedBlockSchema.safeParse(legacy).success, true, "旧归档缺省 display 必须继续合法");
  assert.equal(QA.qaRenderedBlockSchema.safeParse({ ...legacy, display: "inline" }).success, true);
  assert.equal(QA.qaRenderedBlockSchema.safeParse({ ...legacy, display: "strip" }).success, true);
  assert.equal(QA.qaRenderedBlockSchema.safeParse({ ...legacy, display: "grid" }).success, false);
  assert.equal(QA.qaRenderedBlockSchema.safeParse({ ...legacy, display: "strip", path: "C:/x/a.png" }).success, false, "strict 不接受额外 path 字段");
  // 既有附件发送限额不受影响。
  assert.ok(QA.QA_IMAGE_MAX_BYTES > 4 * 1024 * 1024, "只读预览上限放宽至 8MiB，不再受旧 4MiB 限制");
});

test("R257-06 8 MiB 全链路实测：5MiB/7.9MiB/精确8MiB 经 readSafeRasterImage、QA imageRead RPC、chat session/message read RPC 返回原字节并通过 Zod；8MiB+1 严格 TOO_LARGE", async () => {
  const root = mkdtempSync(join(tmpdir(), "sw-r257-limit-"));
  const cwd = join(root, "project");
  const home = join(root, "home");
  mkdirSync(join(cwd, "big"), { recursive: true });
  mkdirSync(home, { recursive: true });
  const files = {
    five: { name: "five.png", bytes: pngOfSize(FIVE_MIB, "R257:five") },
    sevenNine: { name: "seven-nine.png", bytes: pngOfSize(SEVEN_POINT_NINE_MIB, "R257:7.9") },
    exact: { name: "exact-eight.png", bytes: pngOfSize(EIGHT_MIB, "R257:exact8") },
    over: { name: "over-eight.png", bytes: pngOfSize(EIGHT_MIB + 1, "R257:over8") },
  };
  for (const file of Object.values(files)) writeFileSync(join(cwd, "big", file.name), file.bytes);
  try {
    // 1) readSafeRasterImage primitive + Zod.
    for (const [label, expectedSize] of [["five", FIVE_MIB], ["sevenNine", SEVEN_POINT_NINE_MIB], ["exact", EIGHT_MIB]] as const) {
      const file = files[label];
      const r: any = await readSafeRasterImage({ path: join(cwd, "big", file.name), roots: [cwd] });
      assert.equal(r.ok, true, `readSafeRasterImage ${label} 必须成功: ${JSON.stringify(r).slice(0, 200)}`);
      assert.equal(r.mime, "image/png");
      assert.equal(r.byteLength, expectedSize);
      assert.equal(r.base64.length, Math.ceil(expectedSize / 3) * 4);
      assert.equal(QA.qaImageReadOutputSchema.safeParse(r).success, true, `readSafeRasterImage ${label} 输出必须通过 Zod`);
      assert.equal(Buffer.from(r.base64, "base64").equals(file.bytes), true, `readSafeRasterImage ${label} 必须返回原字节`);
      if (label === "exact") assert.equal(r.base64.length, QA.QA_IMAGE_MAX_BASE64_LENGTH);
    }
    const overPrimitive: any = await readSafeRasterImage({ path: join(cwd, "big", files.over.name), roots: [cwd] });
    assert.deepEqual(overPrimitive, { ok: false, code: "TOO_LARGE" }, "readSafeRasterImage 8MiB+1 必须严格 TOO_LARGE 且不回传字节");
    assert.equal(QA.qaImageReadOutputSchema.safeParse(overPrimitive).success, true);

    // 2) Real QA harness: get_topic renders four local images; imageRead returns bytes / TOO_LARGE + Zod.
    const h = await createQaHarness({ trustedImageHome: home });
    try {
      let now = 2_900_000_000_000;
      h.paseo.ensure("a1").cwd = cwd;
      h.paseo.ensure("a1").waitingOn = 1;
      const turnId = "t-r257-big";
      const markInput = { title: "R257 8MiB 本地图片" };
      h.startTurn("a1", turnId);
      const marked = await h.requestMark("a1", markInput);
      assert.equal(marked.ok, true, JSON.stringify(marked));
      h.endTurn("a1");
      const text = Object.values(files).map((file, i) => `![大图${i + 1}](big/${file.name})`).join("\n\n");
      h.paseo.setTimeline("a1", [
        userEntry(turnId, 1, "看看几张本地大图"),
        markToolEntry(turnId, 2, markInput, { callId: "call-mark-r257" }),
        assistantEntry(turnId, 3, text),
      ]);
      now += 1000;
      await h.turnAfter("a1", turnId);
      const got: any = await h.callControl({ agentId: "a1", action: "get_topic", topicId: "qa-1" });
      assert.equal(got.ok, true, JSON.stringify(got).slice(0, 300));
      const round = got.rounds.find((r: any) => r.turnId === turnId);
      assert.ok(round, "归档轮次必须可见");
      const imageIndexes = round.blocks.map((b: any, i: number) => b.kind === "image" ? i : -1).filter((i: number) => i >= 0);
      assert.equal(imageIndexes.length, 4, "四张本地大图全部成为 image 块（尺寸在读取阶段校验）");
      const expectedOrder = [files.five, files.sevenNine, files.exact, files.over];
      for (let i = 0; i < 3; i += 1) {
        const out: any = await h.callImage({ agentId: "a1", topicId: "qa-1", turnId, block: imageIndexes[i]!, occurrence: 0, variant: "full" });
        assert.equal(out.ok, true, `QA imageRead 第 ${i + 1} 张必须成功: ${JSON.stringify(out).slice(0, 200)}`);
        assert.equal(out.mime, "image/png");
        assert.equal(out.byteLength, expectedOrder[i]!.bytes.length);
        assert.equal(QA.qaImageReadOutputSchema.safeParse(out).success, true, "QA imageRead 输出必须通过 Zod");
        assert.equal(Buffer.from(out.base64, "base64").equals(expectedOrder[i]!.bytes), true, `QA imageRead 第 ${i + 1} 张必须返回原字节`);
      }
      const qaOver: any = await h.callImage({ agentId: "a1", topicId: "qa-1", turnId, block: imageIndexes[3]!, occurrence: 0, variant: "thumb" });
      assert.deepEqual(qaOver, { ok: false, code: "TOO_LARGE" }, "QA imageRead 8MiB+1 严格 TOO_LARGE");
      assert.equal(QA.qaImageReadOutputSchema.safeParse(qaOver).success, true);
    } finally {
      await h.dispose();
    }

    // 3) Chat session gallery + legacy chat message image RPC: same bytes / TOO_LARGE / Zod.
    const expectedOrder = [files.five, files.sevenNine, files.exact, files.over];
    const chatMarkdown = Object.values(files).map((file, i) => `[聊天大图${i + 1}](big/${file.name})`).join("\n\n");
    const entries: any[] = [
      { seqStart: 1, seqEnd: 1, item: { type: "assistant_message", messageId: "m-r257-big", text: chatMarkdown } },
    ];
    const sessionApi = makeFakeChatPaseo("a1", cwd, entries);
    const sessionHandlers: any = createChatSessionGalleryHandlers({ getPaseo: () => sessionApi as any, trustedImageHome: home });
    const listed: any = await sessionHandlers.list({ agentId: "a1" });
    assert.equal(listed.ok, true, JSON.stringify(listed).slice(0, 300));
    assert.equal(listed.items.length, 4, "聊天整场相册应收录四张大图");
    for (let i = 0; i < 3; i += 1) {
      const out: any = await sessionHandlers.read({ agentId: "a1", kind: "assistant", locator: "m-r257-big", index: i });
      assert.equal(out.ok, true, `chatSessionImageReadRpc 第 ${i + 1} 张必须成功: ${JSON.stringify(out).slice(0, 200)}`);
      assert.equal(out.mime, "image/png");
      assert.equal(out.byteLength, expectedOrder[i]!.bytes.length);
      assert.equal(ChatContract.chatSessionImageReadOutputSchema.safeParse(out).success, true, "chatSessionImageReadRpc 输出必须通过 Zod");
      assert.equal(Buffer.from(out.base64, "base64").equals(expectedOrder[i]!.bytes), true, `chatSessionImageReadRpc 第 ${i + 1} 张必须返回原字节`);
    }
    const sessionOver: any = await sessionHandlers.read({ agentId: "a1", kind: "assistant", locator: "m-r257-big", index: 3 });
    assert.deepEqual(sessionOver, { ok: false, code: "TOO_LARGE" }, "chatSessionImageReadRpc 8MiB+1 严格 TOO_LARGE");
    assert.equal(ChatContract.chatSessionImageReadOutputSchema.safeParse(sessionOver).success, true);

    const messageApi = makeFakeChatPaseo("a1", cwd, entries);
    const messageRead: any = createChatMessageImageHandler({ getPaseo: () => messageApi as any, trustedImageHome: home });
    for (let i = 0; i < 3; i += 1) {
      const out: any = await messageRead({ agentId: "a1", messageId: "m-r257-big", index: i });
      assert.equal(out.ok, true, `chatMessageImageReadRpc 第 ${i + 1} 张必须成功: ${JSON.stringify(out).slice(0, 200)}`);
      assert.equal(out.byteLength, expectedOrder[i]!.bytes.length);
      assert.equal(ChatContract.chatMessageImageReadOutputSchema.safeParse(out).success, true, "chatMessageImageReadRpc 输出必须通过 Zod");
      assert.equal(Buffer.from(out.base64, "base64").equals(expectedOrder[i]!.bytes), true, `chatMessageImageReadRpc 第 ${i + 1} 张必须返回原字节`);
    }
    const messageOver: any = await messageRead({ agentId: "a1", messageId: "m-r257-big", index: 3 });
    assert.deepEqual(messageOver, { ok: false, code: "TOO_LARGE" }, "chatMessageImageReadRpc 8MiB+1 严格 TOO_LARGE");
    assert.equal(ChatContract.chatMessageImageReadOutputSchema.safeParse(messageOver).success, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
