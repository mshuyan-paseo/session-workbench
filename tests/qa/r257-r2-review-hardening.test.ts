import test from "node:test";
import assert from "node:assert/strict";
import {
  extractChatStripImageCandidates,
  extractChatGalleryAssistantCandidates,
} from "../../shared/chat-image-strip.ts";
import { renderArchivedRound } from "../../server/qa/render.ts";

/**
 * R257 r2 independent review hardening (company-pc c6234aa4 red-first):
 *  - R1-M1 autolinks never become image-link candidates; path-like link labels never leak into alt/body;
 *          QA residual local file:/// autolinks degrade to path-free placeholders and never block outer downgrade.
 *  - R1-M2 residual local links/autolinks in raw HTML blocks use a balanced lexer (nested labels, paren filenames,
 *          three CommonMark titles, backslash escapes, angle destinations) and never leak original paths.
 *  - R1-M3 ordinary prose lines are never swallowed as definitions; only real mdast definitions + strict
 *          CommonMark definitions inside raw HTML blocks are removed.
 *  - R1-M4 raw-HTML sanitization shares mdast protected ranges (code fences in blockquote/list, indented code,
 *          multiline inline code, $/$$ math, slash math) so code/math source is preserved byte-for-byte.
 *  - R1-M5 every eligible local image inside one link wrapper joins the strip (wrapper text replaced once).
 *  - R1-S1 residual reference-style images in raw HTML blocks degrade to `[图片：alt]`.
 *  - R1-S2 slash-math pairing is protected even in paragraphs containing harmless inline HTML.
 */

function roundWith(text: string, user: any[] = []): any {
  return {
    turnId: "t-r257-r2", producedAt: 100, roundSeq: 1, hasRealUser: user.length > 0,
    user, assistant: [{ text }],
  };
}

function render(text: string): { blocks: any[]; text: string; sources: any[]; rendered: any } {
  const result = renderArchivedRound("a-r257-r2", "qa-r257-r2", roundWith(text), undefined);
  return {
    blocks: result.rendered.blocks as any[],
    text: result.rendered.blocks.filter((b: any) => b.kind === "text").map((b: any) => b.text).join("\n"),
    sources: result.sources as any[],
    rendered: result.rendered,
  };
}

function targets(text: string): string[] {
  return render(text).sources.map(s => `${s.source.kind === "path" ? s.source.dest : s.source.path}`);
}

test("R257-r2-M1 autolink 绝不入图片候选且路径不泄漏进正文/alt；QA/chat 目标一致，外层嵌套括号 title 完整降级不被内层 autolink 阻断", () => {
  // 1) Standalone local file:/// autolink: chat strip/gallery empty; QA no image block, path-free placeholder.
  const auto = "看这里 <file:///C:/secret/auto.png> 完";
  assert.deepEqual(extractChatStripImageCandidates(auto).items, [], "autolink 不得进入聊天 strip");
  assert.deepEqual(extractChatGalleryAssistantCandidates(auto).items, [], "autolink 不得进入聊天 gallery");
  const autoOut = render(auto);
  assert.equal(autoOut.blocks.filter(b => b.kind === "image").length, 0, "autolink 不得成为 QA image 块");
  assert.equal(autoOut.sources.length, 0);
  assert.equal(autoOut.text, "看这里 [图片：auto.png] 完", "本地 file:/// autolink 应降级为无路径占位");
  for (const forbidden of ["file:///", "C:/secret", "secret/auto.png"]) assert.equal(autoOut.text.includes(forbidden), false, `autolink 正文不得泄漏 ${forbidden}`);

  // 2) Outer malformed image with nested-paren title: inner autolink must not occupy coveredRanges.
  const paren = "前缀 ![x](<file:///C:/secret/paren2.png> (a (nested) title)) 后缀";
  assert.deepEqual(extractChatStripImageCandidates(paren).items, [], "畸形外层图片内的 autolink 也不得进 strip");
  assert.deepEqual(extractChatGalleryAssistantCandidates(paren).items, [], "畸形外层图片内的 autolink 也不得进 gallery");
  const parenOut = render(paren);
  assert.equal(parenOut.blocks.filter(b => b.kind === "image").length, 0);
  assert.equal(parenOut.text, "前缀 [图片：x] 后缀", "外层旧盾必须完整降级整段图片语法，不被内层 autolink 阻断");
  for (const forbidden of ["![", "file:///", "C:/secret", "paren2.png"]) assert.equal(parenOut.text.includes(forbidden), false, `外层降级文本不得残留 ${forbidden}`);

  // 3) Autolink used as link label: both QA and chat keep exactly the outer target once, alt/path-free label.
  const linkLabel = "[<file:///C:/secret/a.png>](C:/x/b.png)";
  const chatStrip = extractChatStripImageCandidates(linkLabel);
  const chatGallery = extractChatGalleryAssistantCandidates(linkLabel);
  assert.equal(chatStrip.items.length, 1, "外层纯链接只计一次（内层 autolink 排除）");
  assert.equal(chatGallery.items.length, 1, "gallery 也只计外层一次");
  assert.equal(chatStrip.items[0]!.destination, "C:/x/b.png");
  assert.equal(chatStrip.items[0]!.alt, "a.png", "含 file:/// 的链接文字必须清洗为安全文件名");
  assert.equal(chatGallery.items[0]!.destination, "C:/x/b.png");
  assert.equal(chatGallery.items[0]!.alt, "a.png");
  for (const bad of ["file:///", "C:/secret", "secret/a.png"]) {
    assert.equal(JSON.stringify(chatStrip).includes(bad), false, `chat strip 输出不得含 ${bad}`);
    assert.equal(JSON.stringify(chatGallery).includes(bad), false, `chat gallery 输出不得含 ${bad}`);
  }
  const labelOut = render(linkLabel);
  const labelImages = labelOut.blocks.filter(b => b.kind === "image");
  assert.equal(labelImages.length, 1);
  assert.equal(labelImages[0].display, "strip");
  assert.equal(labelImages[0].alt, "a.png");
  assert.equal(labelOut.text, "a.png", "QA 正文以安全链接文字替换，不泄漏原始路径");
  assert.deepEqual(targets(linkLabel), chatGallery.items.map(i => i.destination), "QA 与 chat 目标集合/去重完全一致");
  for (const bad of ["file:///", "C:/secret", "secret/a.png"]) assert.equal(JSON.stringify(labelOut.rendered).includes(bad), false, `QA 回合块不得含 ${bad}`);

  // Plain absolute-path link label is also sanitized to safe basename.
  const winLabel = "[C:/secret/manual.png](C:/x/real.png)";
  const winStrip = extractChatStripImageCandidates(winLabel);
  assert.deepEqual(winStrip.items.map(i => [i.destination, i.alt]), [["C:/x/real.png", "manual.png"]]);
  const winOut = render(winLabel);
  assert.equal(winOut.text, "manual.png");
  assert.equal(winOut.blocks.filter(b => b.kind === "image").length, 1);
  assert.equal(JSON.stringify(winOut.rendered).includes("C:/secret"), false);
});

test("R257-r2-M2 raw HTML 块内残留本地链接/autolink：平衡括号词法覆盖括号文件名、嵌套 label、三种 title、反斜杠空格、相对路径括号与本地 autolink，零路径泄漏", () => {
  const md = [
    "<div>",
    "[shot](shots/a(1).png)",
    "[shot [v2]](shots/b.png)",
    "[wide](shots/c.png (paren title (nested)))",
    "[esc](shots/d\\ e.png)",
    "[quoted](shots/f(2).png \"double (title)\")",
    "[single](<shots/g (3).png> 'single title')",
    "<file:///C:/secret/auto-block.png>",
    "</div>",
  ].join("\n");
  // Chat deliberately treats raw HTML blocks as opaque; QA must still sanitize every residual local path.
  assert.deepEqual(extractChatStripImageCandidates(md).items, []);
  assert.deepEqual(extractChatGalleryAssistantCandidates(md).items, []);
  const out = render(md);
  assert.equal(out.blocks.filter(b => b.kind === "image").length, 0, "raw HTML 块残留链接只降级纯文本，绝不晋升 image 块");
  assert.equal(out.sources.length, 0);
  assert.ok(out.text.includes("shot [v2]"), `嵌套 label 可读保留: ${out.text}`);
  for (const label of ["shot", "wide", "esc", "quoted", "single"]) {
    assert.ok(out.text.includes(label), `普通 label 可读保留: ${label} / ${out.text}`);
  }
  assert.ok(out.text.includes("[图片：auto-block.png]"), `原始 HTML 块内本地 autolink 应降级占位: ${out.text}`);
  for (const forbidden of [
    "file:///", "C:/", "shots/", "a(1).png", "d\\ e.png", "f(2).png", "g (3).png",
    "b.png", "c.png", "](", "paren title", "double (title)", "single title",
  ]) {
    assert.equal(out.text.includes(forbidden), false, `输出不得残留原始路径/链接语法 ${JSON.stringify(forbidden)}: ${out.text}`);
  }
});

test("R257-r2-M3 普通正文定义样行逐字保留：普通 Markdown 只删 mdast 真 definition，raw HTML 块严格 CommonMark §4.7 仅删合法定义", () => {
  // Normal Markdown paragraphs: lines that only look like definitions are ordinary prose for mdast.
  const normalMd = [
    "[x]: not a valid definition because trailing words",
    "",
    "[note]: this is just a bracketed note",
    "",
    "[real]: C:/secret/real.png",
  ].join("\n");
  const normalOut = render(normalMd);
  assert.ok(normalOut.text.includes("[x]: not a valid definition because trailing words"), `普通正文不得被吞删: ${normalOut.text}`);
  assert.ok(normalOut.text.includes("[note]: this is just a bracketed note"), `普通正文不得被吞删: ${normalOut.text}`);
  assert.equal(normalOut.text.includes("[real]:"), false, "mdast 合法 definition 必须移除");
  assert.equal(normalOut.text.includes("C:/secret"), false, "合法 definition 的目的地不得泄漏");

  // Raw HTML block: strict CommonMark §4.7 validation inside HTML block only.
  const htmlMd = [
    "<div>",
    "[x]: not a valid definition because trailing words",
    "[note]: this is just a bracketed note",
    "[good]: C:/secret/good.png \"title\"",
    "[good2]: <C:/secret/a b.png> 'single title'",
    "[good3]: C:/secret/c.png (paren (nested) title)",
    "</div>",
  ].join("\n");
  const htmlOut = render(htmlMd);
  assert.ok(htmlOut.text.includes("[x]: not a valid definition because trailing words"), `raw HTML 块内普通说明行必须保留: ${htmlOut.text}`);
  assert.ok(htmlOut.text.includes("[note]: this is just a bracketed note"), `raw HTML 块内普通说明行必须保留: ${htmlOut.text}`);
  for (const forbidden of ["[good]", "[good2]", "[good3]", "C:/secret", "good.png", "a b.png", "c.png", "single title", "nested"]) {
    assert.equal(htmlOut.text.includes(forbidden), false, `raw HTML 块合法定义必须移除且零路径，禁项 ${forbidden}: ${htmlOut.text}`);
  }
});

test("R257-r2-M4 raw HTML 净化共享 mdast protectedRanges：块引用围栏、列表缩进围栏、纯缩进代码、多行行内反引号、$ 与 $$ 数学公式内 <img>/<svg> 原文逐字保留", () => {
  const cases: Array<[string, string]> = [
    ["块引用围栏", "> ```html\n> <img src=x onerror=alert(1)>\n> ```"],
    ["列表四空格缩进围栏", "- 项目\n  ```html\n  <img src=x onerror=alert(1)>\n  ```"],
    ["纯缩进代码块", "    <img src=x onerror=alert(1)>"],
    ["多行行内反引号", "前 `跨行\n<img src=x onerror=alert(1)>\n换行` 后"],
    ["行内美元数学", "公式 $<img src=x onerror=alert(1)>$ 结束"],
    ["块级双美元数学", "$$\n<svg onload=alert(1)></svg>\n$$"],
    ["斜杠括号数学", "公式 \\( <img src=x onerror=alert(1)> \\) 结束"],
  ];
  for (const [name, input] of cases) {
    const out = render(input);
    assert.equal(out.text, input, `${name}: 代码/公式内原始 HTML 必须逐字保留，不得改写`);
    assert.equal(out.blocks.filter(b => b.kind === "image").length, 0);
  }
});

test("R257-r2-M5 链接包多张内层图：同一 wrapper 正文仅替换一次，全部合法本地内层图按文档序入 strip，远程首图不阻挡后续本地图，外层 outer 永不误收", () => {
  const two = "[![in1](shots/in1.png) ![in2](shots/in2.png)](shots/outer.png)";
  const twoOut = render(two);
  const twoImages = twoOut.blocks.filter(b => b.kind === "image");
  assert.equal(twoImages.length, 2, "2 张本地内层图必须全部进入 strip");
  assert.deepEqual(twoImages.map(b => [b.display, b.alt]), [["strip", "in1"], ["strip", "in2"]]);
  assert.deepEqual(twoOut.sources.map(s => s.source.dest), ["shots/in1.png", "shots/in2.png"]);
  assert.equal(twoOut.text.includes("[图片：in1]") && twoOut.text.includes("[图片：in2]"), true, "wrapper 正文一次性替换为包含全部内层占位的文字");
  assert.equal(twoOut.text.includes("outer"), false);
  assert.equal(JSON.stringify(twoOut.rendered).includes("outer"), false);

  const three = "[![in1](shots/in1.png) ![in2](shots/in2.png) ![in3](shots/in3.png)](shots/outer.png)";
  const threeOut = render(three);
  assert.deepEqual(threeOut.blocks.filter(b => b.kind === "image").map(b => b.alt), ["in1", "in2", "in3"], "3 张本地内层图全部按文档序入 strip");
  assert.deepEqual(threeOut.sources.map(s => s.source.dest), ["shots/in1.png", "shots/in2.png", "shots/in3.png"]);
  assert.equal(JSON.stringify(threeOut.rendered).includes("outer"), false);

  const mixed = "[![remote](https://x.invalid/r.png) ![local](shots/local.png)](shots/outer.png)";
  const mixedOut = render(mixed);
  const mixedImages = mixedOut.blocks.filter(b => b.kind === "image");
  assert.deepEqual(mixedImages.map(b => [b.display, b.alt]), [["strip", "local"]], "首张远程 + 次张合法本地：只收本地内层图");
  assert.deepEqual(mixedOut.sources.map(s => s.source.dest), ["shots/local.png"]);
  assert.ok(mixedOut.text.includes("[图片：remote]") && mixedOut.text.includes("[图片：local]"));
  assert.equal(JSON.stringify(mixedOut.rendered).includes("outer"), false);
  assert.equal(JSON.stringify(mixedOut.sources).includes("x.invalid"), false);

  // Same path repeated inside one wrapper dedupes to first occurrence, others still preserved in order.
  const dup = "[![in1](shots/in1.png) ![in1again](shots/in1.png) ![in3](shots/in3.png)](shots/outer.png)";
  const dupOut = render(dup);
  assert.deepEqual(dupOut.blocks.filter(b => b.kind === "image").map(b => b.alt), ["in1", "in3"]);
  assert.deepEqual(dupOut.sources.map(s => s.source.dest), ["shots/in1.png", "shots/in3.png"]);
});

test("R257-r2-S1 raw HTML 块内残留引用式图片 ![alt text][r] / 折叠引用 降级为安全纯文本占位，不残留字面图片语法", () => {
  const md = [
    "<div>",
    "![alt text][r]",
    "![collapsed][]",
    "![missing][no-such]",
    "</div>",
    "",
    "[r]: C:/secret/ref.png",
  ].join("\n");
  const out = render(md);
  assert.equal(out.blocks.filter(b => b.kind === "image").length, 0, "raw HTML 块残留引用式图片不得晋升 image 块");
  assert.equal(out.sources.length, 0);
  assert.ok(out.text.includes("[图片：alt text]"), `引用式图片应降级占位: ${out.text}`);
  assert.ok(out.text.includes("[图片：collapsed]"), `折叠引用图片应降级占位: ${out.text}`);
  assert.ok(out.text.includes("[图片：missing]"), `未解析引用图片应降级占位: ${out.text}`);
  for (const forbidden of ["![", "][r]", "[r]:", "[collapsed][]", "[no-such]", "C:/secret", "ref.png"]) {
    assert.equal(out.text.includes(forbidden), false, `引用式图片降级后不得残留 ${forbidden}: ${out.text}`);
  }
});

test("R257-r2-S2 含无害 inline HTML 的段落仍完成斜杠数学配对保护：公式内链接/HTML 原文不被误改，聊天零候选、QA 无 image 块", () => {
  const input = "前 \\( [斜杠链](file:///C:/secret/slash.png) <b>not html img</b> \\) 后";
  assert.deepEqual(extractChatStripImageCandidates(input).items, [], "斜杠数学公式内链接不进聊天 strip");
  assert.deepEqual(extractChatGalleryAssistantCandidates(input).items, [], "斜杠数学公式内链接不进聊天 gallery");
  const out = render(input);
  assert.equal(out.blocks.filter(b => b.kind === "image").length, 0);
  assert.equal(out.sources.length, 0);
  assert.equal(out.text, input, "斜杠数学公式（含无害 inline HTML）内原文必须逐字保留不被误改");
});
