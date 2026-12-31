import test from "node:test";
import assert from "node:assert/strict";
import {
  collectQaMarkdownImageAnalysis,
  extractChatGalleryAssistantCandidates,
  extractChatStripImageCandidates,
  sanitizeLinkVisibleText,
  sanitizeVisiblePathTokens,
} from "../../shared/chat-image-strip.ts";
import { renderArchivedRound } from "../../server/qa/render.ts";

/**
 * R257 r3 main-control root-cause redesign (old production be0798e6 red-first):
 *  - R2-B1/B2: sanitizeVisiblePathTokens is a protocol-first deterministic local-path lexer;
 *    non-local URIs and plain text (incl. `x < y > z`) are never mangled; angled local wrappers,
 *    Windows drive, raw/unescaped UNC, home and POSIX absolute paths adjacent to CJK/colon/full-width
 *    punctuation never leak into chat alt or QA body (ordinary Markdown and raw HTML blocks).
 *  - R2-B4/B5: collectSlashMathRanges tracks a real code-only inline HTML tag stack over all
 *    descendants; svg/script/style/img/iframe never count as code (math stays exact), while
 *    `<code>**\(**</code>` wrapped in strong/emphasis never opens a fake formula.
 *  - R2-B3: strict CommonMark §4.7 definition lines are removed on every non-protected full line
 *    (not only raw HTML), while invalid definition-like prose is preserved verbatim.
 *  - R2-B6/SUG-02: residual image/link/autolink protection is decided by the match START index so
 *    inline-code backticks inside alt/label cannot disable downgrade.
 *  - R2-B7: raw-HTML local link wrapping an image never emits inner raw image syntax or any path.
 */

function roundWith(text: string, user: any[] = []): any {
  return {
    turnId: "t-r257-r3", producedAt: 100, roundSeq: 1, hasRealUser: user.length > 0,
    user, assistant: [{ text }],
  };
}

function render(text: string): { blocks: any[]; text: string; sources: any[]; rendered: any } {
  const result = renderArchivedRound("a-r257-r3", "qa-r257-r3", roundWith(text), undefined);
  return {
    blocks: result.rendered.blocks as any[],
    text: result.rendered.blocks.filter((b: any) => b.kind === "text").map((b: any) => b.text).join("\n"),
    sources: result.sources as any[],
    rendered: result.rendered,
  };
}

function targetOf(source: any): string {
  return source.source.kind === "path" ? source.source.dest : source.source.path;
}

test("R257-r3-B1/B2a 协议优先词法清洗：非本地 URI 与普通文本零误伤（https/ftp/ssh/mailto/tel/urn/a/b/TCP/IP/日期/x < y > z）", () => {
  const preserved = [
    "https://example.com/foo/bar",
    "http://example.com/a.png",
    "HTTP://example.com/a/b?x=1",
    "ftp://host/dir/file.png",
    "FTPS://host/dir/file.png",
    "ssh://host/home/file",
    "sftp://host/home/file",
    "mailto:a@b.com",
    "tel:+86-10-12345678",
    "urn:isbn:0451450523",
    "a/b",
    "TCP/IP",
    "2026/12/30",
    "x < y > z",
  ];
  for (const input of preserved) {
    assert.equal(sanitizeVisiblePathTokens(input), input, `sanitizeVisiblePathTokens 不得改写 ${JSON.stringify(input)}`);
  }
  assert.equal(sanitizeLinkVisibleText("x < y > z"), "x < y > z", "普通文本的成对尖括号不得被全局剥离");
  assert.equal(sanitizeLinkVisibleText("前 https://example.com/foo/bar 后"), "前 https://example.com/foo/bar 后");
  assert.equal(sanitizeVisiblePathTokens("<file:///C:/secret/a%20b.png>"), "a b.png", "尖括号包裹真实 file:/// 才剥离并取安全 basename");
  assert.equal(sanitizeVisiblePathTokens("file:///"), "图片", "无 basename 的裸 file:/// 兜底 图片");
  assert.equal(sanitizeVisiblePathTokens("<file:///>"), "图片", "无 basename 的 <file:///> 兜底 图片");

  // Plain Markdown link text: `x < y > z` stays exact in both chat alt and QA body; only the real local image is collected.
  const angleText = render("[x < y > z](C:/x/y.png)");
  assert.equal(angleText.text, "x < y > z", "QA 正文保留 x < y > z 原样");
  assert.deepEqual(angleText.sources.map(targetOf), ["C:/x/y.png"]);
  assert.deepEqual(angleText.blocks.filter(b => b.kind === "image").map(b => b.alt), ["x < y > z"]);
  const angleChat = extractChatStripImageCandidates("[x < y > z](C:/x/y.png)");
  assert.deepEqual(angleChat.items.map(i => [i.destination, i.alt]), [["C:/x/y.png", "x < y > z"]]);

  // https inside visible link/wrapper text must never be sliced by the Windows-drive rule.
  const remoteLabel = "see https://example.com/foo/bar";
  const remoteLink = render(`[${remoteLabel}](C:/x/b.png)`);
  assert.equal(remoteLink.text, remoteLabel);
  assert.deepEqual(extractChatStripImageCandidates(`[${remoteLabel}](C:/x/b.png)`).items.map(i => i.alt), [remoteLabel]);

  const imageAlt = "see https://example.com/foo/bar";
  const imageMd = `![${imageAlt}](shots/local.png)`;
  const gallery = extractChatGalleryAssistantCandidates(imageMd);
  assert.deepEqual(gallery.items.map(i => [i.destination, i.alt]), [["shots/local.png", imageAlt]], "图片 alt 中 https:// 不得被截成 httpbar");
  const imageOut = render(imageMd);
  assert.deepEqual(imageOut.blocks.filter(b => b.kind === "image").map(b => b.alt), [imageAlt]);
  for (const label of ["HTTP://example.com/a/b?x=1", "ftp://host/dir/file.png", "ssh://host/home/file", "mailto:a@b.com", "TCP/IP", "2026/12/30", "a/b"]) {
    const out = render(`[${label}](C:/x/b.png)`);
    assert.equal(out.text, label, `链接文字 ${label} 必须原样保留`);
    assert.deepEqual(out.sources.map(targetOf), ["C:/x/b.png"]);
    assert.equal(JSON.stringify(out.rendered).includes("C:/x/"), false, "外链/普通文字场景仍不得泄漏本地链接目标");
  }
});

test("R257-r3-B2b 本地路径词法零泄漏：中文/冒号/全角括号紧邻 POSIX、~/、盘符与 UNC（2/4 反斜杠源码），普通 Markdown 与 raw HTML 块同形", () => {
  // Direct lexer checks (visible text, mdast-unescaped and raw forms).
  assert.equal(sanitizeVisiblePathTokens("见/home/alice/secret.png"), "见secret.png");
  assert.equal(sanitizeVisiblePathTokens("路径:/home/alice/secret.png"), "路径:secret.png");
  assert.equal(sanitizeVisiblePathTokens("（/home/alice/secret.png）"), "（secret.png）");
  assert.equal(sanitizeVisiblePathTokens("~/secret/a.png"), "a.png");
  assert.equal(sanitizeVisiblePathTokens("（~/secret/a.png）"), "（a.png）");
  assert.equal(sanitizeVisiblePathTokens("见C:\\a\\b.png"), "见b.png");
  assert.equal(sanitizeVisiblePathTokens("路径:C:/a/b.png"), "路径:b.png");
  assert.equal(sanitizeVisiblePathTokens("（C:\\a\\b.png）"), "（b.png）");
  assert.equal(sanitizeVisiblePathTokens(String.raw`\\server\share\secret.png`), "secret.png", "原始双反斜杠 UNC");
  assert.equal(sanitizeVisiblePathTokens(String.raw`\server\share\secret.png`), "secret.png", "mdast 反转义后的单反斜杠 UNC");
  assert.equal(sanitizeVisiblePathTokens(String.raw`[x \\server\share\secret.png y]`), "[x secret.png y]");
  assert.equal(sanitizeVisiblePathTokens("<C:/secret/angle.png>"), "angle.png", "尖括号包裹真实本地盘符路径应去括号取 basename");

  const labelCases: Array<[string, string]> = [
    ["见/home/alice/secret.png", "见secret.png"],
    ["路径:/home/alice/secret.png", "路径:secret.png"],
    ["（/home/alice/secret.png）", "（secret.png）"],
    ["~/secret/a.png", "a.png"],
    [String.raw`\\server\share\secret.png`, "secret.png"],
    [String.raw`\\\\server\share\secret.png`, "secret.png"],
  ];
  for (const [label, expected] of labelCases) {
    const md = `[${label}](C:/x/b.png)`;
    const out = render(md);
    assert.equal(out.text, expected, `普通 Markdown 链接文字应清洗为 ${expected}，实际 ${out.text}`);
    assert.deepEqual(out.sources.map(targetOf), ["C:/x/b.png"]);
    const chat = extractChatStripImageCandidates(md);
    assert.deepEqual(chat.items.map(i => [i.destination, i.alt]), [["C:/x/b.png", expected]]);
    for (const bad of ["/home", "alice", "/secret", "~/", "\\\\server", "\\server", "share\\"]) {
      assert.equal(out.text.includes(bad), false, `普通 Markdown 正文不得泄漏 ${bad}: ${out.text}`);
      assert.equal(JSON.stringify(chat).includes(bad), false, `聊天 alt 不得泄漏 ${bad}: ${JSON.stringify(chat)}`);
    }
  }

  // Raw HTML block: same visible labels are sanitized by the downgrade shield without promotion.
  const rawLines = [
    "[见/home/alice/secret.png](C:/x/b.png)",
    "[路径:/home/alice/secret.png](C:/x/b.png)",
    "[（/home/alice/secret.png）](C:/x/b.png)",
    "[~/secret/a.png](C:/x/b.png)",
    String.raw`[\\server\share\secret.png](C:/x/b.png)`,
    String.raw`[\\\\server\share\secret.png](C:/x/b.png)`,
    "[x < y > z](C:/x/y.png)",
  ];
  const html = `<div>\n${rawLines.join("\n")}\n</div>`;
  assert.deepEqual(extractChatStripImageCandidates(html).items, [], "raw HTML 块不进入聊天 strip");
  assert.deepEqual(extractChatGalleryAssistantCandidates(html).items, [], "raw HTML 块不进入聊天 gallery");
  const out = render(html);
  assert.equal(out.blocks.filter(b => b.kind === "image").length, 0, "raw HTML 块内残留本地链接只降级不晋升");
  assert.equal(out.sources.length, 0);
  assert.equal(out.text, [
    "<div>",
    "见secret.png",
    "路径:secret.png",
    "（secret.png）",
    "a.png",
    "secret.png",
    "secret.png",
    "x < y > z",
    "</div>",
  ].join("\n"), `raw HTML 块清洗结果不符: ${out.text}`);
  for (const bad of ["/home", "alice", "/secret", "~/", "server", "share", "](", "C:/x", "file://"]) {
    assert.equal(out.text.includes(bad), false, `raw HTML 清洗后不得残留 ${bad}: ${out.text}`);
  }
});

test("R257-r3-B5 高危回归：<code>**\\(**</code>（strong 中间层）与 emphasis 不得开启伪数学吞掉后续危险 HTML/真实本地图；0 伪数学区间，危险 HTML 净化，真实图 QA 与 chat 同源收集", () => {
  const input = "前文 <code>**\\(**</code> 结束 <img src=x onerror=alert(1)> <svg onload=alert(2)></svg> 后续真实 [真图](C:/repo/real-after.png) ![真图二](C:/repo/real2.png)";
  const analysis = collectQaMarkdownImageAnalysis(input);
  assert.equal(analysis.protectedRanges.some(r => input.slice(r.start, r.end).includes("\\(")), false, "strong 层内的 \\( 不得成为伪数学区间");
  const gallery = extractChatGalleryAssistantCandidates(input);
  const chatDestinations = gallery.items.map(i => i.destination);
  assert.deepEqual(chatDestinations, ["C:/repo/real-after.png", "C:/repo/real2.png"], "chat 必须正常收集后续真实本地图");
  assert.deepEqual(extractChatStripImageCandidates(input).items.map(i => i.destination), ["C:/repo/real-after.png"]);

  const out = render(input);
  const qaDestinations = out.sources.map(targetOf);
  assert.deepEqual([...qaDestinations].sort(), [...chatDestinations].sort(), "QA 与 chat 收集的真实本地图集合必须一致");
  assert.deepEqual(out.blocks.filter(b => b.kind === "image").map(b => b.alt), ["真图二", "真图"], "内联图真图二 + strip 真图");
  for (const bad of ["<img", "<svg", "onerror", "onload", "alert(1)", "alert(2)", "src=x"]) {
    assert.equal(out.text.includes(bad), false, `后续危险 HTML 必须降级净化，不得残留 ${bad}: ${out.text}`);
    if (bad !== "alert(1)" && bad !== "alert(2)") assert.equal(JSON.stringify(out.rendered).includes(bad), false, `回合块不得含危险原文 ${bad}`);
  }
  assert.equal(out.text.includes("真图"), true, "真实链接文字可读保留");
  assert.equal(out.text.includes("[图片：未提供说明]"), true, "危险 img/svg 降级为安全占位");
  assert.equal(JSON.stringify(out.rendered).includes("C:/repo"), false, "回合块不得泄漏本机路径");
  assert.equal(out.text.includes("C:/repo"), false, "正文不得泄漏本机路径");

  // emphasis-wrapped delimiter inside <code> + following <script>.
  const scriptInput = "<code>*\\(*</code> 结束 <script>alert(1)</script>";
  const scriptAnalysis = collectQaMarkdownImageAnalysis(scriptInput);
  assert.equal(scriptAnalysis.protectedRanges.some(r => scriptInput.slice(r.start, r.end).includes("\\(")), false, "</code> 前 emphasis 层内 \\( 不得开启伪数学");
  assert.deepEqual(extractChatGalleryAssistantCandidates(scriptInput).items, []);
  const scriptOut = render(scriptInput);
  for (const bad of ["<script", "</script", "alert(1)"]) {
    assert.equal(scriptOut.text.includes(bad), false, `后续 script 必须净化，不得残留 ${bad}: ${scriptOut.text}`);
  }
  assert.equal(scriptOut.text.includes("<code>*\\(*</code>"), true, "code 标签原文保留");
  assert.equal(scriptOut.text.includes("[图片：未提供说明]"), true);

  // raw HTML block <pre> containing fake opener + following dangerous <img>.
  const preInput = "<pre>**\\(**</pre> 结束 <img onerror=alert(1)>";
  const preAnalysis = collectQaMarkdownImageAnalysis(preInput);
  assert.equal(preAnalysis.protectedRanges.some(r => preInput.slice(r.start, r.end).includes("\\(")), false, "<pre> 块不得开启伪数学区间");
  assert.deepEqual(extractChatGalleryAssistantCandidates(preInput).items, []);
  const preOut = render(preInput);
  assert.equal(preOut.text.includes("<img"), false, "后续危险 img 必须净化");
  assert.equal(preOut.text.includes("onerror"), false);
  assert.equal(preOut.text.includes("[图片：未提供说明]"), true);
  assert.equal(preOut.text.includes("<pre>**\\(**</pre>"), true, "pre 内原文保留");
});

test("R257-r3-B4 数学保真：svg/script/img 等非代码 inline HTML 绝不关闭斜杠数学配对，公式内原文逐字保留，聊天零候选", () => {
  const cases = [
    "前 \\( x <svg onload=alert(2)> + y \\) 后",
    "\\( x <svg onload=alert(2)></svg> + y \\)",
    "\\[ x <svg onload=alert(2)></svg> + y \\]",
    "\\( x <script>alert(2)</script> + y \\)",
    "\\( x <img src=x onerror=alert(1)> <svg onload=alert(2)></svg> + y \\)",
  ];
  for (const input of cases) {
    const analysis = collectQaMarkdownImageAnalysis(input);
    const slashRange = analysis.protectedRanges.find(r => input.slice(r.start, r.end).startsWith("\\(") || input.slice(r.start, r.end).startsWith("\\["));
    assert.ok(slashRange, `公式必须被识别为受保护斜杠数学区间: ${input}`);
    assert.deepEqual(extractChatStripImageCandidates(input).items, [], `公式内不得收集图片/链接: ${input}`);
    assert.deepEqual(extractChatGalleryAssistantCandidates(input).items, [], `公式内不得收集图库候选: ${input}`);
    const out = render(input);
    const exactTextPreserved = out.text === input;
    assert.equal(exactTextPreserved, true, `EXACT_TEXT_PRESERVED 必须为 true: ${JSON.stringify(out.text)}`);
    assert.equal(out.blocks.filter(b => b.kind === "image").length, 0);
    assert.equal(out.sources.length, 0);
  }
});

test("R257-r3-R1-S2 正控：含无害 inline HTML 的斜杠公式原文保留；裸 <code>\\(</code> 与 <code>**\\(**</code> 均不开启公式，后续真实图照常收集", () => {
  const formula = "前 \\( [斜杠链](file:///C:/secret/slash.png) <b>not html img</b> \\) 后";
  assert.deepEqual(extractChatStripImageCandidates(formula).items, []);
  assert.deepEqual(extractChatGalleryAssistantCandidates(formula).items, []);
  const formulaOut = render(formula);
  assert.equal(formulaOut.blocks.filter(b => b.kind === "image").length, 0);
  assert.equal(formulaOut.sources.length, 0);
  assert.equal(formulaOut.text, formula, "R1-S2：公式原文（含无害 <b>）逐字保留");

  for (const code of ["<code>\\(</code>", "<code>**\\(**</code>"]) {
    const md = `${code} 结尾\n\n[真图](C:/repo/real-after.png)`;
    assert.deepEqual(extractChatStripImageCandidates(md).items.map(i => i.destination), ["C:/repo/real-after.png"], `${code} 不得吞掉后续真实图（chat）`);
    const out = render(md);
    assert.deepEqual(out.sources.map(targetOf), ["C:/repo/real-after.png"], `${code} 不得吞掉后续真实图（QA）`);
    assert.equal(out.text, `${code} 结尾\n\n真图`, "裸 code 标签与后续链接文字均可读保留");
  }
});

test("R257-r3-B3 定义行精准移除：全文非保护整行严格 CommonMark §4.7 校验，嵌套括号 title 定义在普通段落与 raw HTML 块内均干净移除，说明性行逐字保留", () => {
  const proseMd = [
    "[g3]: C:/secret/c.png (paren (nested) title)",
    "",
    "[x]: not a valid definition because trailing words",
    "",
    "[note]: this is just a bracketed note",
  ].join("\n");
  const proseOut = render(proseMd);
  assert.equal(proseOut.text.includes("[x]: not a valid definition because trailing words"), true, `普通正文说明行必须逐字保留: ${proseOut.text}`);
  assert.equal(proseOut.text.includes("[note]: this is just a bracketed note"), true, `普通正文说明行必须逐字保留: ${proseOut.text}`);
  for (const bad of ["[g3]", "C:/secret", "c.png", "nested", "paren title"]) {
    assert.equal(proseOut.text.includes(bad), false, `普通段落嵌套括号 title 定义必须移除且零残留 ${bad}: ${proseOut.text}`);
  }
  assert.equal(JSON.stringify(proseOut.rendered).includes("C:/secret"), false);

  const htmlMd = [
    "<div>",
    "[x]: not a valid definition because trailing words",
    "[note]: this is just a bracketed note",
    "[g3]: C:/secret/c.png (paren (nested) title)",
    "[g4]: C:/secret/d.png \"quoted title\"",
    "</div>",
  ].join("\n");
  const htmlOut = render(htmlMd);
  assert.equal(htmlOut.text.includes("[x]: not a valid definition because trailing words"), true, `raw HTML 块内说明行必须逐字保留: ${htmlOut.text}`);
  assert.equal(htmlOut.text.includes("[note]: this is just a bracketed note"), true, `raw HTML 块内说明行必须逐字保留: ${htmlOut.text}`);
  for (const bad of ["[g3]", "[g4]", "C:/secret", "c.png", "d.png", "nested", "quoted title", "paren title"]) {
    assert.equal(htmlOut.text.includes(bad), false, `raw HTML 块内合法定义必须移除且零残留 ${bad}: ${htmlOut.text}`);
  }
  assert.equal(JSON.stringify(htmlOut.rendered).includes("C:/secret"), false);
});

test("R257-r3-B6/SUG-02 起始点保护区判定：alt/label 含反引号不再跳过残留图片/链接/引用式图片净化，零路径/URL/原始图片链接语法残留；代码内同名语法仍逐字保留", () => {
  const html = [
    "<div>",
    "![a `x` b](file:///C:/secret/a.png)",
    "![a `x` b](shots/a.png)",
    "![a `x` b](https://evil.example/a.png)",
    "![a `x` b](C:/secret/a.png (paren (nested)))",
    "[see `x` label](file:///C:/secret/alink.png)",
    "[see `code` label](shots/b.png)",
    "[code `]` label](shots/c.png)",
    "![a `x` b][r]",
    "</div>",
  ].join("\n");
  assert.deepEqual(extractChatStripImageCandidates(html).items, [], "raw HTML 块内残留图片不得进入聊天 strip");
  assert.deepEqual(extractChatGalleryAssistantCandidates(html).items, [], "raw HTML 块内残留图片不得进入聊天 gallery");
  const out = render(html);
  assert.equal(out.blocks.filter(b => b.kind === "image").length, 0, "raw HTML 块内残留图片/链接绝不晋升 image 块");
  assert.equal(out.sources.length, 0);
  const placeholderCount = out.text.split("[图片：a x b]").length - 1;
  assert.equal(placeholderCount, 5, `4 张行内残留图片 + 1 张引用式图片必须全部降级为占位: ${out.text}`);
  for (const expected of ["see x label", "see code label", "code ] label"]) {
    assert.equal(out.text.includes(expected), true, `残留本地链接应降级为可读 label（${expected}）: ${out.text}`);
  }
  for (const bad of [
    "![", "][r]", "[r]", "](", "`", "file:///", "C:/secret", "C:/", "shots/", "https://evil.example",
    "a.png", "alink.png", "b.png", "c.png", "paren (nested)",
  ]) {
    assert.equal(out.text.includes(bad), false, `输出不得残留路径/URL/原始语法 ${JSON.stringify(bad)}: ${out.text}`);
    assert.equal(JSON.stringify(out.rendered).includes(bad), false, `回合块不得残留 ${JSON.stringify(bad)}`);
  }
  assert.equal(JSON.stringify(out.sources).includes("evil.example"), false);

  // True code spans/fences keep the exact same syntax byte-for-byte (both normal Markdown and raw HTML block).
  const codeMd = "前 `![fake](C:/a.png)` 后\n\n```md\n![fake2](C:/b.png)\n```";
  assert.deepEqual(extractChatStripImageCandidates(codeMd).items, []);
  assert.deepEqual(extractChatGalleryAssistantCandidates(codeMd).items, []);
  const codeOut = render(codeMd);
  assert.equal(codeOut.text, codeMd, "行内代码/围栏代码内图片语法必须 100% 逐字保留");
  assert.equal(codeOut.blocks.filter(b => b.kind === "image").length, 0);
  const rawCodeHtml = "<div>\n`![fake](C:/a.png)`\n</div>";
  const rawCodeOut = render(rawCodeHtml);
  assert.equal(rawCodeOut.text, rawCodeHtml, "raw HTML 块内真正行内代码区间逐字保留");
  assert.equal(rawCodeOut.sources.length, 0);
});

test("R257-r3-B7 raw HTML 块内链接包图 [![inner](...)](outer)：绝不吐出内层原始图片语法与路径，占位完整不吞括号不晋升", () => {
  const simple = "<div>\n[![inner](shots/inner.png)](shots/outer.png)\n</div>";
  assert.deepEqual(extractChatStripImageCandidates(simple).items, []);
  assert.deepEqual(extractChatGalleryAssistantCandidates(simple).items, []);
  const simpleOut = render(simple);
  assert.equal(simpleOut.blocks.filter(b => b.kind === "image").length, 0, "raw HTML 块内链接包图不得晋升 image 块");
  assert.equal(simpleOut.sources.length, 0);
  assert.equal(simpleOut.text, "<div>\n[图片：inner]\n</div>", `链接包图应整体降级为安全占位: ${simpleOut.text}`);

  const withPrefix = "<div>\n[prefix ![inner](shots/in(1).png) suffix](shots/outer.png)\n</div>";
  const withPrefixOut = render(withPrefix);
  assert.equal(withPrefixOut.text, "<div>\nprefix [图片：inner] suffix\n</div>", `括号文件名与前后缀完整保留: ${withPrefixOut.text}`);
  assert.equal(withPrefixOut.blocks.filter(b => b.kind === "image").length, 0);
  assert.equal(withPrefixOut.sources.length, 0);

  const absolute = "<div>\n[see ![inner](C:/secret/inner.png) here](C:/secret/outer.png)\n</div>";
  const absoluteOut = render(absolute);
  assert.equal(absoluteOut.text, "<div>\nsee [图片：inner] here\n</div>", `绝对路径内层版应干净无路径: ${absoluteOut.text}`);
  assert.equal(absoluteOut.blocks.filter(b => b.kind === "image").length, 0);
  assert.equal(absoluteOut.sources.length, 0);

  const fileUrl = "<div>\n[see ![inner](file:///C:/secret/inner.png) here](file:///C:/secret/outer.png)\n</div>";
  const fileUrlOut = render(fileUrl);
  assert.equal(fileUrlOut.text, "<div>\nsee [图片：inner] here\n</div>", `file:/// 内层版应干净无路径: ${fileUrlOut.text}`);
  assert.equal(fileUrlOut.blocks.filter(b => b.kind === "image").length, 0);
  assert.equal(fileUrlOut.sources.length, 0);

  const angleParen = "<div>\n[outer label ![pic](<file:///C:/secret/in(1).png>) tail](<file:///C:/secret/out(2).png>)\n</div>";
  const angleParenOut = render(angleParen);
  assert.equal(angleParenOut.text, "<div>\nouter label [图片：pic] tail\n</div>", `<file:///…（含括号）> 内层版不吞括号不残留 ![ : ${angleParenOut.text}`);
  assert.equal(angleParenOut.blocks.filter(b => b.kind === "image").length, 0);
  assert.equal(angleParenOut.sources.length, 0);

  for (const out of [simpleOut, withPrefixOut, absoluteOut, fileUrlOut, angleParenOut]) {
    for (const bad of ["![", "](", "shots/", "C:/secret", "file:///", ".png"]) {
      assert.equal(out.text.includes(bad), false, `raw HTML 链接包图输出不得残留 ${bad}: ${out.text}`);
    }
    assert.equal(JSON.stringify(out.rendered).includes("shots/"), false);
    assert.equal(JSON.stringify(out.rendered).includes("C:/secret"), false);
  }
});
