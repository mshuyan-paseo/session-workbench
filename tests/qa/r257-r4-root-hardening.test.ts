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
 * R257 r4 company-pc R3 review root hardening (old production 1f0ad68 red-first):
 *  - R3-B2/B1: HTML5 non-void rule (only true void tags skip push; `/>` on non-void still opens
 *    until a real closing tag / block end) + full streaming element stack in collectSlashMathRanges.
 *  - R3-B3: link reference definitions can never interrupt a paragraph; only block-start or
 *    consecutive leading definition lines may be removed; prose continuation lines stay verbatim.
 *  - R3-B4: protocol-first lexer supports `//` POSIX paths and spaced local paths (angled and bare)
 *    without swallowing following English words or a second parallel path.
 *  - R3-B5: single-leading-backslash UNC must never mangle `\alpha\beta` / `$\alpha\beta$`.
 */

function roundWith(text: string, user: any[] = []): any {
  return {
    turnId: "t-r257-r4", producedAt: 100, roundSeq: 1, hasRealUser: user.length > 0,
    user, assistant: [{ text }],
  };
}

function render(text: string): { blocks: any[]; text: string; sources: any[]; rendered: any } {
  const result = renderArchivedRound("a-r257-r4", "qa-r257-r4", roundWith(text), undefined);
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

const R4_TAIL = " 结束 <img src=x onerror=alert(1)> <svg onload=alert(2)></svg> 后续真实 [真图](C:/repo/real-after.png) ![真图二](C:/repo/real2.png)";

test("R257-r4-B2 HTML5 非 void 规则：<span/>、<span />、<x-widget/>、<code/> 即使带 /> 也压栈至段末，不晋升 inline/gallery；<span></span> 与 void <img> 后恢复可见", () => {
  for (const tag of ["<span/>", "<span />", "<x-widget/>", "<code/>"]) {
    const md = `${tag}![maybe](C:/b.png)`;
    const analysis = collectQaMarkdownImageAnalysis(md);
    const occ = analysis.occurrences.find(o => o.kind === "inline_image" && o.destination === "C:/b.png");
    assert.ok(occ, `${tag}: mdast 应仍产出 image 节点用于不透明降级`);
    assert.equal(occ!.htmlOpaque, true, `${tag}: 非 void 自闭合标签其后 image 必须 htmlOpaque=true`);
    assert.deepEqual(extractChatGalleryAssistantCandidates(md).items, [], `${tag}: 不得晋升 chat gallery`);
    assert.deepEqual(extractChatStripImageCandidates(md).items, [], `${tag}: 不得晋升 chat strip`);
    const out = render(md);
    assert.equal(out.blocks.filter(b => b.kind === "image").length, 0, `${tag}: QA 不得晋升 image 块`);
    assert.equal(out.sources.length, 0);
    assert.equal(out.text.includes("[图片：maybe]"), true, `${tag}: QA 应降级为安全占位: ${out.text}`);
    assert.equal(out.text.includes("C:/b.png"), false);
    assert.equal(JSON.stringify(out.rendered).includes("C:/b.png"), false);

    // Pure local link form also stays opaque for both chat strip and gallery.
    const linkMd = `${tag}[maybe](C:/b.png)`;
    assert.deepEqual(extractChatGalleryAssistantCandidates(linkMd).items, [], `${tag}: 纯链接不得进 gallery`);
    assert.deepEqual(extractChatStripImageCandidates(linkMd).items, [], `${tag}: 纯链接不得进 strip`);
  }

  for (const [md, label] of [
    ["<span></span>![real](C:/real.png)", "真实闭合 </span> 之后"],
    ["<img>![real](C:/real.png)", "void <img> 之后"],
    ["<span /><span></span></span>![real](C:/real.png)", "非 void 自闭合 span 遇到真实 </span> 配对之后"],
  ] as const) {
    const gallery = extractChatGalleryAssistantCandidates(md);
    assert.deepEqual(gallery.items.map(i => i.destination), ["C:/real.png"], `${label}真实图应正常进入 chat gallery`);
    const out = render(md);
    assert.deepEqual(out.sources.map(targetOf), ["C:/real.png"], `${label}真实图应正常进入 QA sources`);
    const images = out.blocks.filter(b => b.kind === "image");
    assert.equal(images.length, 1);
    assert.equal(images[0].display, "inline");
    assert.equal(images[0].alt, "real");
  }
  assert.equal(sanitizeLinkVisibleText("x < y > z"), "x < y > z", "普通文本尖括号仍零误伤");
});

test("R257-r4-B1 全量流式 HTML 栈：script/style/textarea/svg/iframe/template/object/title 与 <code/> 内的 \\( 不开伪数学，PROTECTED=[]，后续危险 HTML 降级、真图正常收集", () => {
  const wrappers = ["script", "style", "textarea", "svg", "iframe", "template", "object", "title"];
  const inputs: Array<{ label: string; text: string }> = [];
  for (const tag of wrappers) {
    inputs.push({ label: `<${tag}>`, text: `<${tag}>**\\(**</${tag}>${R4_TAIL}` });
    inputs.push({ label: `前文 <${tag}> inline`, text: `前文 <${tag}>**\\(**</${tag}>${R4_TAIL}` });
  }
  inputs.push({ label: "<code/>**\\(**</code>", text: `<code/>**\\(**</code>${R4_TAIL}` });

  for (const { label, text } of inputs) {
    const analysis = collectQaMarkdownImageAnalysis(text);
    assert.deepEqual(analysis.protectedRanges, [], `${label}: PROTECTED 必须为空（不得有伪数学区间）`);
    const gallery = extractChatGalleryAssistantCandidates(text);
    assert.deepEqual(gallery.items.map(i => i.destination), ["C:/repo/real-after.png", "C:/repo/real2.png"], `${label}: chat gallery 必须正常收集真图`);
    assert.deepEqual(extractChatStripImageCandidates(text).items.map(i => i.destination), ["C:/repo/real-after.png"], `${label}: chat strip 必须收集真实纯链接`);
    const out = render(text);
    assert.deepEqual([...out.sources.map(targetOf)].sort(), ["C:/repo/real-after.png", "C:/repo/real2.png"], `${label}: QA 必须正常收集真图`);
    assert.deepEqual([...out.blocks.filter(b => b.kind === "image").map(b => b.alt)].sort(), ["真图", "真图二"].sort(), `${label}: QA 真图块 alt`);
    for (const bad of ["<img", "<svg", "onerror", "onload", "alert(1)", "alert(2)", "src=x"]) {
      assert.equal(out.text.includes(bad), false, `${label}: 后续危险 HTML 必须净化，不得残留 ${bad}: ${out.text}`);
    }
    for (const bad of ["onerror", "onload", "alert(1)", "alert(2)"]) {
      assert.equal(JSON.stringify(out.rendered).includes(bad), false, `${label}: 回合块不得残留危险原文 ${bad}`);
    }
    assert.equal(out.text.includes("C:/repo"), false, `${label}: 正文不得泄漏本机路径`);
    assert.equal(JSON.stringify(out.rendered).includes("C:/repo"), false, `${label}: 回合块不得泄漏本机路径`);
    assert.equal(out.text.includes("真图"), true, `${label}: 真实链接文字可读保留`);
  }
});

test("R257-r4-B1 保留 R2-B4/R1-S2：公式在纯 Markdown 合法开启后，内部 svg/script/b 等非代码标签不阻塞闭合，原文逐字保留", () => {
  const cases = [
    "\\( x <svg onload=alert(2)> + y \\)",
    "\\( x <script>alert(2)</script> + y \\)",
    "\\( x <svg onload=alert(2)></svg> + y \\)",
    "前 \\( [斜杠链](file:///C:/secret/slash.png) <b>not html img</b> \\) 后",
    "前 \\( x <code>**\\(**</code> + y \\) 后",
  ];
  for (const input of cases) {
    const analysis = collectQaMarkdownImageAnalysis(input);
    assert.ok(analysis.protectedRanges.length > 0, `公式必须仍被识别为保护区间: ${input}`);
    assert.deepEqual(extractChatGalleryAssistantCandidates(input).items, [], `公式内不得收集候选: ${input}`);
    const out = render(input);
    assert.equal(out.text, input, `公式原文必须逐字保留: ${JSON.stringify(out.text)}`);
    assert.equal(out.blocks.filter(b => b.kind === "image").length, 0);
    assert.equal(out.sources.length, 0);
  }
});

test("R257-r4-B3 普通段落定义样续行严禁误删：5 种续行逐字保留；独立块/连续首行定义仍移除，raw HTML 块定义照常移除", () => {
  const preserve = [
    '前文说明\n[good]: C:/secret/good.png "title"\n后文',
    "说明文字\n[screenshot]: C:/secret/a.png\n继续",
    "说明文字\n[g3]: C:/secret/c.png (paren (nested) title)\n继续",
    '前文 [见][good] 说明\n[good]: C:/secret/good.png "title"\n后文',
    "截图说明\n[截图]: C:/secret/s.png\n完成",
    "- 说明\n  [g3]: C:/secret/c.png (paren (nested) title)",
    "> 前文\n> [g3]: C:/secret/c.png (paren (nested) title)",
  ];
  for (const input of preserve) {
    const out = render(input);
    assert.equal(out.text, input, `普通段落续行必须逐字保留，不得删除任何内容: ${JSON.stringify(out.text)}`);
    assert.equal(JSON.stringify(out.rendered).includes("C:/secret"), true, "续行属于正文，路径原样保留不删除");
  }

  // Independent paragraph at block start (blank-line separated) is still removed.
  const separated = "前文\n\n[g3]: C:/secret/c.png (paren (nested) title)\n\n后文";
  const sepOut = render(separated);
  for (const bad of ["[g3]", "C:/secret", "c.png", "nested", "paren title"]) {
    assert.equal(sepOut.text.includes(bad), false, `空行分隔独立定义必须移除且零残留 ${bad}: ${sepOut.text}`);
  }
  assert.equal(sepOut.text.includes("前文") && sepOut.text.includes("后文"), true);
  assert.equal(JSON.stringify(sepOut.rendered).includes("C:/secret"), false);

  // Consecutive definition lines at paragraph start: remove until first non-definition line.
  const consecutive = "[g3]: C:/secret/c.png (paren (nested) title)\n[g4]: C:/secret/d.png (x (y) z)\n后文";
  const conOut = render(consecutive);
  for (const bad of ["[g3]", "[g4]", "C:/secret", "c.png", "d.png", "nested"]) {
    assert.equal(conOut.text.includes(bad), false, `连续首行定义必须移除且零残留 ${bad}: ${conOut.text}`);
  }
  assert.equal(conOut.text.includes("后文"), true);
  assert.equal(JSON.stringify(conOut.rendered).includes("C:/secret"), false);

  // List-item first / blockquote first independent definitions are still removed with zero paths.
  for (const [input, label] of [
    ["- [g3]: C:/secret/c.png (paren (nested) title)", "列表项首"],
    ["> [g3]: C:/secret/c.png (paren (nested) title)", "引用块首"],
    ["1. [g3]: C:/secret/c.png (paren (nested) title)", "有序列表项首"],
  ] as const) {
    const out = render(input);
    for (const bad of ["[g3]", "C:/secret", "c.png", "nested"]) {
      assert.equal(out.text.includes(bad), false, `${label}独立定义必须移除且零残留 ${bad}: ${out.text}`);
    }
    assert.equal(JSON.stringify(out.rendered).includes("C:/secret"), false);
  }

  // Raw HTML block definitions unchanged (strict valid removed, prose preserved).
  const html = [
    "<div>",
    "[g3]: C:/secret/c.png (paren (nested) title)",
    "[x]: not a valid definition because trailing words",
    "</div>",
  ].join("\n");
  const htmlOut = render(html);
  assert.equal(htmlOut.text.includes("[x]: not a valid definition because trailing words"), true);
  for (const bad of ["[g3]", "C:/secret", "c.png", "nested"]) {
    assert.equal(htmlOut.text.includes(bad), false, `raw HTML 块定义仍应移除 ${bad}: ${htmlOut.text}`);
  }
});

test("R257-r4-B4 // 起始 POSIX 路径与含空格本地路径：成对尖括号与裸写均清洗为 basename，零目录尾巴，保留 here 与并列第二条路径", () => {
  const direct: Array<[string, string]> = [
    ["//home/alice/secret.png", "secret.png"],
    ["see //home/alice/secret.png here", "see secret.png here"],
    ["见//home/alice/secret.png", "见secret.png"],
    [String.raw`see C:\Program Files\secret.png here`, "see secret.png here"],
    [String.raw`see <C:\Program Files\secret.png> here`, "see secret.png here"],
    ["see C:/Program Files/secret.png here", "see secret.png here"],
    ["see <C:/Program Files/secret.png> here", "see secret.png here"],
    ["see /home/alice/my secret/a.png here", "see a.png here"],
    ["see </home/alice/my secret/a.png> here", "see a.png here"],
    ["see ~/my secret/a.png here", "see a.png here"],
    ["see <~/my secret/a.png> here", "see a.png here"],
    ["see <file:///C:/a b.png> here", "see a b.png here"],
    [String.raw`see \\server\share\my secret\a.png here`, "see a.png here"],
    ["see /home/alice/a.png and /var/log/b.png", "see a.png and b.png"],
    ["see //home/alice/a.png and /var/log/b.png", "see a.png and b.png"],
    [String.raw`see C:\Program Files\secret.png and D:\Other\b.png`, "see secret.png and b.png"],
    ["see <C:/Program Files/secret.png> and <D:/Other dir/b.png>", "see secret.png and b.png"],
    ["前文 TCP/IP 与 2026/12/30 以及 a/b 保持", "前文 TCP/IP 与 2026/12/30 以及 a/b 保持"],
    ["https://example.com/foo/bar 与 ftp://host/dir/file.png 保持", "https://example.com/foo/bar 与 ftp://host/dir/file.png 保持"],
    ["x < y > z 保持", "x < y > z 保持"],
  ];
  for (const [input, expected] of direct) {
    assert.equal(sanitizeVisiblePathTokens(input), expected, `可见文本清洗不符: ${JSON.stringify(input)}`);
  }
  assert.equal(sanitizeLinkVisibleText("see /home/alice/my secret/a.png here"), "see a.png here");

  // Normal Markdown link text (AST plainTextOf + sanitizeLinkVisibleText).
  const linkCases: Array<[string, string]> = [
    ["//home/alice/secret.png", "secret.png"],
    ["see //home/alice/secret.png here", "see secret.png here"],
    [String.raw`see C:\Program Files\secret.png here`, "see secret.png here"],
    ["see <C:/Program Files/secret.png> here", "see secret.png here"],
    ["see /home/alice/my secret/a.png here", "see a.png here"],
    ["see ~/my secret/a.png here", "see a.png here"],
    ["see /home/alice/a.png and /var/log/b.png", "see a.png and b.png"],
  ];
  for (const [label, expected] of linkCases) {
    const md = `[${label}](C:/x/b.png)`;
    const out = render(md);
    assert.equal(out.text, expected, `普通 Markdown 链接文字清洗不符: ${JSON.stringify(label)} -> ${JSON.stringify(out.text)}`);
    assert.deepEqual(out.sources.map(targetOf), ["C:/x/b.png"]);
    const chat = extractChatStripImageCandidates(md);
    assert.deepEqual(chat.items.map(i => [i.destination, i.alt]), [["C:/x/b.png", expected]], `chat alt 清洗不符: ${JSON.stringify(label)}`);
    assert.equal(out.text.includes("/home"), false);
    assert.equal(out.text.includes("Program Files"), false);
    assert.equal(out.text.includes("my secret"), false);
  }

  // Image alt with spaced path label in normal Markdown.
  const altMd = String.raw`![see C:\Program Files\secret.png here](shots/local.png)`;
  assert.deepEqual(extractChatGalleryAssistantCandidates(altMd).items.map(i => [i.destination, i.alt]), [["shots/local.png", "see secret.png here"]]);
  const altOut = render(altMd);
  assert.deepEqual(altOut.blocks.filter(b => b.kind === "image").map(b => b.alt), ["see secret.png here"]);

  // Raw HTML block: same visible forms downgraded by legacy local link scanner.
  const rawLines = [
    "[see //home/alice/secret.png here](C:/x/b.png)",
    String.raw`[see C:\Program Files\secret.png here](C:/x/b.png)`,
    String.raw`[see <C:\Program Files\secret.png> here](C:/x/b.png)`,
    "[see /home/alice/my secret/a.png here](C:/x/b.png)",
    "[see </home/alice/my secret/a.png> here](C:/x/b.png)",
    "[see ~/my secret/a.png here](C:/x/b.png)",
    "[see /home/alice/a.png and /var/log/b.png](C:/x/b.png)",
  ];
  const rawHtml = `<div>\n${rawLines.join("\n")}\n</div>`;
  const rawOut = render(rawHtml);
  assert.equal(rawOut.blocks.filter(b => b.kind === "image").length, 0);
  assert.equal(rawOut.sources.length, 0);
  assert.equal(rawOut.text, [
    "<div>",
    "see secret.png here",
    "see secret.png here",
    "see secret.png here",
    "see a.png here",
    "see a.png here",
    "see a.png here",
    "see a.png and b.png",
    "</div>",
  ].join("\n"), `raw HTML 块含空格路径清洗结果不符: ${rawOut.text}`);
  for (const bad of ["Program Files", "/home", "alice", "my secret", "/var/log", "~/", "C:/x", "](", "file://"]) {
    assert.equal(rawOut.text.includes(bad), false, `raw HTML 清洗后不得残留 ${bad}: ${rawOut.text}`);
  }
});

test("R257-r4-B5 UNC 与 LaTeX 区分：单反斜杠仅完整 UNC/非数学上下文扩展名才清洗，\\alpha\\beta 与 $\\alpha\\beta$ 零误伤", () => {
  const latex = String.raw`\alpha\beta`;
  const latexMath = String.raw`$\alpha\beta$`;
  assert.equal(sanitizeVisiblePathTokens(latex), latex, "两段无扩展名的 LaTeX 命令串不得被当作 UNC");
  assert.equal(sanitizeVisiblePathTokens(latexMath), latexMath, "$...$ 内 LaTeX 命令不得被当作 UNC");
  assert.equal(sanitizeLinkVisibleText(String.raw`$\alpha\beta$ 公式`), String.raw`$\alpha\beta$ 公式`);
  assert.equal(sanitizeVisiblePathTokens(String.raw`前 $x \alpha\beta$ 后`), String.raw`前 $x \alpha\beta$ 后`);

  // R4-B1 / R257 r5: R4 独立终审纠正了旧的多段猜测；真实 UNC 以源码双反斜杠起手，直接双反斜杠与
  // Markdown 源码 `[\\server\share\target](C:/x/b.png)` 均安全清洗（纯目录/无扩展名 → 图片，零 server/share 泄漏），
  // `\alpha\beta\gamma` 等单反斜杠 LaTeX 三链不再被误伤。单前导带明确扩展名的既有兼容仍保留。
  assert.equal(sanitizeVisiblePathTokens(String.raw`\server\share\secret.png`), "secret.png");
  assert.equal(sanitizeVisiblePathTokens(String.raw`\\server\share\target`), "图片", "直接双反斜杠无扩展名 UNC → 图片（零主机/共享/目录名泄漏）");
  assert.equal(sanitizeVisiblePathTokens(String.raw`\alpha\beta\gamma`), String.raw`\alpha\beta\gamma`, "单反斜杠 LaTeX 三链零误伤");
  const uncTargetMd = String.raw`[\\server\share\target](C:/x/b.png)`;
  const uncTargetOut = render(uncTargetMd);
  assert.equal(uncTargetOut.text, "图片", "Markdown 源码双反斜杠 UNC 链接正文安全清洗");
  for (const bad of ["server", "share", "target"]) assert.equal(uncTargetOut.text.includes(bad), false, `不得泄漏 ${bad}: ${uncTargetOut.text}`);
  assert.deepEqual(uncTargetOut.sources.map(targetOf), ["C:/x/b.png"]);
  assert.deepEqual(extractChatStripImageCandidates(uncTargetMd).items.map(i => [i.destination, i.alt]), [["C:/x/b.png", "图片"]]);
  assert.equal(sanitizeVisiblePathTokens(String.raw`\\server\share\secret.png`), "secret.png");
  assert.equal(sanitizeVisiblePathTokens(String.raw`\\\\server\share\secret.png`), "secret.png");
  assert.equal(sanitizeVisiblePathTokens(String.raw`\alpha\beta.png`), "beta.png", "明确带扩展名且非数学上下文的单前导串按 UNC 清洗");
  assert.equal(sanitizeVisiblePathTokens(String.raw`$\alpha\beta.png$`), String.raw`$\alpha\beta.png$`, "数学上下文内即便带扩展名也不清洗");

  // Raw HTML block label with $\alpha\beta$ formula.
  const rawHtml = "<div>\n[" + String.raw`$\alpha\beta$ 公式` + "](shots/a.png)\n</div>";
  const rawOut = render(rawHtml);
  assert.equal(rawOut.blocks.filter(b => b.kind === "image").length, 0);
  assert.equal(rawOut.sources.length, 0);
  assert.equal(rawOut.text, "<div>\n" + String.raw`$\alpha\beta$ 公式` + "\n</div>", `raw HTML 标签必须保留 LaTeX 原文: ${rawOut.text}`);

  // Normal Markdown image alt with $\alpha\beta$ formula must not be truncated to `beta 公式`.
  const altMd = "![" + String.raw`$\alpha\beta$ 公式` + "](shots/local.png)";
  const gallery = extractChatGalleryAssistantCandidates(altMd);
  assert.deepEqual(gallery.items.map(i => [i.destination, i.alt]), [["shots/local.png", String.raw`$\alpha\beta$ 公式`]]);
  const altOut = render(altMd);
  assert.deepEqual(altOut.blocks.filter(b => b.kind === "image").map(b => b.alt), [String.raw`$\alpha\beta$ 公式`]);
  assert.deepEqual(altOut.sources.map(targetOf), ["shots/local.png"]);

  // Normal Markdown pure link label with $\alpha\beta$.
  const linkMd = "[" + String.raw`$\alpha\beta$ 公式` + "](C:/x/b.png)";
  const linkOut = render(linkMd);
  assert.equal(linkOut.text, String.raw`$\alpha\beta$ 公式`);
  assert.deepEqual(extractChatStripImageCandidates(linkMd).items.map(i => i.alt), [String.raw`$\alpha\beta$ 公式`]);

  // 2-source and 4-source UNC Markdown links still clean to secret.png.
  for (const src of [String.raw`[\\server\share\secret.png](C:/x/b.png)`, String.raw`[\\\\server\share\secret.png](C:/x/b.png)`]) {
    const out = render(src);
    assert.equal(out.text, "secret.png", `UNC Markdown 源码 ${JSON.stringify(src)} 清洗不符: ${out.text}`);
    assert.deepEqual(out.sources.map(targetOf), ["C:/x/b.png"]);
  }
});
