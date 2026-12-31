import test from "node:test";
import assert from "node:assert/strict";
import {
  extractChatGalleryAssistantCandidates,
  extractChatStripImageCandidates,
  sanitizeLinkVisibleText,
  sanitizeVisiblePathTokens,
} from "../../shared/chat-image-strip.ts";
import { renderArchivedRound } from "../../server/qa/render.ts";

/**
 * R257 r6 / company-pc R5 独立只读终审四项必修（旧生产 7fb6d265 先红后绿，零启发式确定性结构规则）：
 *  - R5-B1：全文本跨行数学区间保护（`$$…$$`/`$…$`/`\(…\)`/`\[…\]`）+ 合法 UNC 前导宽度严格 2 或 4
 *    （奇数 3 反斜杠 TeX 换行绝不匹配 UNC，原样保留）；数学区间内逐字节原样，区间外真 UNC 正常清洗。
 *  - R5-B3：Windows 盘符允许 `/` 与 `\` 混合分隔符 + 结构化斜杠判定（紧跟段已知扩展名或后方还有分隔符
 *    才视为真实路径分隔符），`a/b`、`and/or` 等孤立双词斜杠无需词表自动拒绝；POSIX/home 仍只认 `/`。
 *  - R5-B2+B4：常见文件扩展名白名单 KNOWN_FILE_EXTENSIONS（排除 .v1/.v2/.beta 等版本目录后缀）+
 *    废除裸写 Rule C（无尖括号无分隔符绝不跨空格拼伪文件名）+ TitleCase 无限词纯目录消费（32 词防 DoS，
 *    小写末段零吞词），纯目录统一「图片」零尾泄漏。
 *  覆盖直接调用、普通链接、QA strip、inline alt、chat gallery、raw HTML label 六面。
 */

function roundWith(text: string): any {
  return { turnId: "t-r257-r6", producedAt: 100, roundSeq: 1, hasRealUser: false, user: [], assistant: [{ text }] };
}

function render(text: string): { blocks: any[]; text: string; sources: any[]; rendered: any } {
  const result = renderArchivedRound("a-r257-r6", "qa-r257-r6", roundWith(text), undefined);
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

function assertEqualsChatStrip(md: string, destination: string, alt: string): void {
  assert.deepEqual(extractChatStripImageCandidates(md).items.map(i => [i.destination, i.alt]), [[destination, alt]], `chat strip alt 不符: ${md}`);
}

/* ------------------------------------------------------------------ */
/* R5-B1 · 全文本跨行数学区间保护 + 合法 UNC 宽度（仅 2 或 4）           */
/* ------------------------------------------------------------------ */

test("R257-r6-B1 直接词法：跨行/单行数学区间逐字节原样 + 奇数 3 反斜杠 TeX 换行保留 + 2/4 反斜杠真 UNC 安全清洗", () => {
  const preserved = [
    String.raw`$\alpha\beta\gamma$`,
    String.raw`$\\alpha\beta\gamma$`,
    String.raw`$\begin{aligned}a&=b\\\alpha\beta\gamma\end{aligned}$`,
    "\\[\n\\alpha\\beta.png\n\\]",
    "\\(\n\\alpha\\beta.png\n\\)",
    "$$\n\\alpha\\beta.png\n$$",
    String.raw`\\\alpha\beta\gamma`,
    String.raw`前 $\alpha\beta\gamma$ 后`,
    String.raw`前 \[\alpha\beta.png\] 后`,
  ];
  for (const input of preserved) {
    assert.equal(sanitizeVisiblePathTokens(input), input, `数学/TeX 原文必须逐字节保留: ${JSON.stringify(input)}`);
  }
  // 合法双反斜杠 UNC（宽度 2）与四反斜杠序列化 UNC（宽度 4，含单/双内分隔符）仍正常清洗。
  assert.equal(sanitizeVisiblePathTokens(String.raw`\\server\share\target`), "图片", "2 前导无扩展名 UNC → 图片");
  assert.equal(sanitizeVisiblePathTokens(String.raw`\\server\share\secret.png`), "secret.png");
  assert.equal(sanitizeVisiblePathTokens(String.raw`\\\\server\\share\\secret.png`), "secret.png", "4 前导双内分隔符序列化 UNC");
  assert.equal(sanitizeVisiblePathTokens(String.raw`\\\\server\share\secret.png`), "secret.png", "4 前导单内分隔符兼容");
  // 奇数 3 前导反斜杠绝不匹配 UNC（TeX 换行 \\ + 命令 \alpha），原样保留。
  assert.equal(sanitizeVisiblePathTokens(String.raw`\\\alpha\beta\gamma`), String.raw`\\\alpha\beta\gamma`, "3 前导反斜杠 TeX 换行链零误伤");
  // 数学区间外的单前导带明确扩展名 mdast 反转义兼容仍保留。
  assert.equal(sanitizeVisiblePathTokens(String.raw`\server\share\secret.png`), "secret.png");
  assert.equal(sanitizeVisiblePathTokens(String.raw`\alpha\beta.png`), "beta.png");
});

test("R257-r6-B1 美元数学六面保真：链接正文/QA strip/inline alt/chat gallery/raw HTML 全保留 $…$ 定界符与反斜杠链", () => {
  const dollarLabels = [
    String.raw`$\alpha\beta\gamma$`,
    String.raw`$\\alpha\beta\gamma$`,
    String.raw`$\begin{aligned}a&=b\\\alpha\beta\gamma\end{aligned}$`,
  ];
  for (const label of dollarLabels) {
    const linkMd = `[${label}](C:/x/b.png)`;
    const linkOut = render(linkMd);
    assert.equal(linkOut.text, label, `普通链接正文必须保留数学原文: ${linkOut.text}`);
    assert.deepEqual(linkOut.sources.map(targetOf), ["C:/x/b.png"]);
    assertEqualsChatStrip(linkMd, "C:/x/b.png", label);

    const imageMd = `![${label}](shots/local.png)`;
    assert.deepEqual(extractChatGalleryAssistantCandidates(imageMd).items.map(i => [i.destination, i.alt]), [["shots/local.png", label]], "chat gallery alt 保留数学");
    const imageOut = render(imageMd);
    assert.deepEqual(imageOut.blocks.filter(b => b.kind === "image").map(b => b.alt), [label], "QA inline alt 保留数学");
    assert.deepEqual(imageOut.sources.map(targetOf), ["shots/local.png"]);

    const rawOut = render(`<div>\n[${label}](C:/x/b.png)\n</div>`);
    assert.equal(rawOut.blocks.filter(b => b.kind === "image").length, 0);
    assert.equal(rawOut.sources.length, 0);
    assert.equal(rawOut.text, `<div>\n${label}\n</div>`, `raw HTML label 保留数学: ${rawOut.text}`);
  }
});

test("R257-r6-B1 斜杠数学跨行六面保真：链接正文逐字，strip/inline alt/gallery/raw HTML 经 alt 空白归一后定界符与公式内容零污染", () => {
  const slashCases = [
    { raw: "\\[\n\\alpha\\beta.png\n\\]", alt: "\\[ \\alpha\\beta.png \\]" },
    { raw: "\\(\n\\alpha\\beta.png\n\\)", alt: "\\( \\alpha\\beta.png \\)" },
  ];
  for (const { raw, alt } of slashCases) {
    assert.equal(sanitizeVisiblePathTokens(raw), raw, "直接调用逐字节");
    const linkMd = `[${raw}](C:/x/b.png)`;
    const linkOut = render(linkMd);
    assert.equal(linkOut.text, alt, `普通链接正文经 alt 空白归一后保留斜杠数学定界符与公式内容: ${JSON.stringify(linkOut.text)}`);
    assert.equal(linkOut.text.includes("\\alpha\\beta.png"), true, "公式内容 \\alpha\\beta.png 必须完整保留，不得被截成 beta.png");
    assert.deepEqual(linkOut.sources.map(targetOf), ["C:/x/b.png"]);
    assertEqualsChatStrip(linkMd, "C:/x/b.png", alt);

    const imageMd = `![${raw}](shots/local.png)`;
    assert.deepEqual(extractChatGalleryAssistantCandidates(imageMd).items.map(i => [i.destination, i.alt]), [["shots/local.png", alt]], "chat gallery alt 斜杠数学保真");
    const imageOut = render(imageMd);
    assert.deepEqual(imageOut.blocks.filter(b => b.kind === "image").map(b => b.alt), [alt], "QA inline alt 斜杠数学保真");
    assert.deepEqual(imageOut.sources.map(targetOf), ["shots/local.png"]);

    const rawOut = render(`<div>\n[${raw}](C:/x/b.png)\n</div>`);
    assert.equal(rawOut.text, `<div>\n${alt}\n</div>`, `raw HTML label 斜杠数学保真: ${rawOut.text}`);
    assert.equal(rawOut.text.includes("\\alpha\\beta.png"), true, "raw HTML 公式内容 \\alpha\\beta.png 必须完整保留");
  }
  // 跨行 $$ 整段消息：直接词法与 QA 正文逐字保留（块数学保护区间）。
  const display = "$$\n\\alpha\\beta.png\n$$";
  assert.equal(sanitizeVisiblePathTokens(display), display);
  assert.equal(render(display).text, display, "整段跨行 $$ 数学 QA 正文逐字保留");
  // 单行 $$ 链接标签六面保真。
  const single = "$$\\alpha\\beta.png$$";
  const linkMd = `[${single}](C:/x/b.png)`;
  assert.equal(render(linkMd).text, single);
  assertEqualsChatStrip(linkMd, "C:/x/b.png", single);
  assert.deepEqual(extractChatGalleryAssistantCandidates(`![${single}](shots/local.png)`).items.map(i => i.alt), [single]);
});

/* ------------------------------------------------------------------ */
/* R5-B3 · Windows 盘符混合分隔符 + 结构化斜杠判定                       */
/* ------------------------------------------------------------------ */

test("R257-r6-B3 盘符混合分隔符 + 结构化斜杠防误吞：直接词法精准清洗，孤立双词斜杠零吞词", () => {
  const direct: Array<[string, string]> = [
    ["C:/Program Files\\secret.png", "secret.png"],
    [String.raw`C:\Program Files/secret.png`, "secret.png"],
    ["C:/Program Files/Secret Folder\\secret.png", "secret.png"],
    [String.raw`C:\Program Files using a/b here`, "图片 using a/b here"],
    ["/home/alice/a.png and/or here", "a.png and/or here"],
    ["/home/alice/docs and/or here", "图片 and/or here"],
    ["/home/alice/my secret/a.png here", "a.png here"],
    ["/home/alice/docs true/false here", "图片 true/false here"],
    ["前文 TCP/IP 与 a/b 以及 either/or 保持", "前文 TCP/IP 与 a/b 以及 either/or 保持"],
  ];
  for (const [input, expected] of direct) {
    assert.equal(sanitizeVisiblePathTokens(input), expected, `混合分隔符/结构化斜杠清洗不符: ${JSON.stringify(input)}`);
  }
});

test("R257-r6-B3 混合分隔符六面一致：链接正文/QA strip/inline alt/chat gallery/raw HTML 同形清洗", () => {
  const cases: Array<[string, string]> = [
    ["C:/Program Files\\secret.png", "secret.png"],
    [String.raw`C:\Program Files/secret.png`, "secret.png"],
    ["C:/Program Files/Secret Folder\\secret.png", "secret.png"],
    [String.raw`C:\Program Files using a/b here`, "图片 using a/b here"],
    ["/home/alice/a.png and/or here", "a.png and/or here"],
    ["/home/alice/docs and/or here", "图片 and/or here"],
    ["/home/alice/my secret/a.png here", "a.png here"],
  ];
  for (const [label, expected] of cases) {
    const md = `[${label}](C:/x/b.png)`;
    const out = render(md);
    assert.equal(out.text, expected, `普通链接正文清洗不符 ${JSON.stringify(label)}: ${JSON.stringify(out.text)}`);
    assert.deepEqual(out.sources.map(targetOf), ["C:/x/b.png"]);
    assertEqualsChatStrip(md, "C:/x/b.png", expected);
    assert.deepEqual(extractChatGalleryAssistantCandidates(`![${label}](shots/local.png)`).items.map(i => i.alt), [expected], `gallery alt 不符: ${label}`);
    const inlineOut = render(`![${label}](shots/local.png)`);
    assert.deepEqual(inlineOut.blocks.filter(b => b.kind === "image").map(b => b.alt), [expected], `inline alt 不符: ${label}`);
  }
  const rawLines = cases.map(([label]) => `[${label}](C:/x/b.png)`);
  const rawOut = render(`<div>\n${rawLines.join("\n")}\n</div>`);
  assert.equal(rawOut.blocks.filter(b => b.kind === "image").length, 0);
  assert.equal(rawOut.sources.length, 0);
  assert.equal(rawOut.text, `<div>\n${cases.map(([, expected]) => expected).join("\n")}\n</div>`, `raw HTML 混合分隔符清洗不符: ${rawOut.text}`);
  for (const bad of ["Program Files", "Secret Folder", "/home/alice", "my secret"]) {
    assert.equal(rawOut.text.includes(bad), false, `raw HTML 不得残留目录名 ${bad}: ${rawOut.text}`);
  }
});

/* ------------------------------------------------------------------ */
/* R5-B2+B4 · 扩展名白名单 + 废除裸写 Rule C + TitleCase 纯目录消费       */
/* ------------------------------------------------------------------ */

test("R257-r6-B2/B4 直接词法：TitleCase 无限词纯目录消费 + 小写末段零吞词 + 版本目录后缀不算扩展名 + 废除裸写 Rule C", () => {
  const direct: Array<[string, string]> = [
    [String.raw`C:\Users\Alice\My Very Long Folder Name here`, "图片 here"],
    ["/home/alice/My Very Long Folder Name here", "图片 here"],
    [String.raw`C:\Users\Alice\One Two Three Four Five 说明`, "图片 说明"],
    [String.raw`C:\Users\Alice\My Backups.v2 here`, "图片 here"],
    ["/home/alice/docs.v2 here", "图片 here"],
    [String.raw`C:\Program Files here`, "图片 here"],
    [String.raw`C:\Program Files (x86) here`, "图片 here"],
    [String.raw`C:\Program Files is where tools live here`, "图片 is where tools live here"],
    ["/home/alice/Private Folder here", "图片 here"],
    ["/home/alice/docs containing example usage here", "图片 containing example usage here"],
    ["/home/alice/docs read the manual here", "图片 read the manual here"],
    ["/home/alice/docs files stored locally here", "图片 files stored locally here"],
    ["/home/alice/docs contains config.yaml here", "图片 contains config.yaml here"],
    [String.raw`C:\Program Files using secret.png here`, "图片 using secret.png here"],
    [String.raw`C:\Program Files using a/b here`, "图片 using a/b here"],
    ["</home/alice/a one.png>", "a one.png"],
    ["<file:///C:/a b.png>", "a b.png"],
    [String.raw`<C:\Users\Alice\My Very Long Folder Name>`, "图片"],
  ];
  for (const [input, expected] of direct) {
    assert.equal(sanitizeVisiblePathTokens(input), expected, `白名单/TitleCase 目录清洗不符: ${JSON.stringify(input)}`);
  }
  // 常见扩展名白名单保留安全 basename；版本目录后缀（.v1/.v2/.v10/.beta/.old/.d）不算扩展名。
  assert.equal(sanitizeVisiblePathTokens("/home/alice/photo.jpeg"), "photo.jpeg");
  assert.equal(sanitizeVisiblePathTokens("/home/alice/archive.tar.gz"), "archive.tar.gz");
  assert.equal(sanitizeVisiblePathTokens("/home/alice/notes.md"), "notes.md");
  assert.equal(sanitizeVisiblePathTokens("/home/alice/release.v10"), "图片");
  assert.equal(sanitizeVisiblePathTokens("/home/alice/build.beta"), "图片");
  assert.equal(sanitizeVisiblePathTokens("/home/alice/backup.old"), "图片");
});

test("R257-r6-B2/B4 纯目录/版本后缀/废除裸写 Rule C 六面一致：链接正文/QA strip/inline alt/chat gallery/raw HTML 零目录尾泄漏", () => {
  const cases: Array<[string, string]> = [
    [String.raw`C:\Users\Alice\My Very Long Folder Name here`, "图片 here"],
    ["/home/alice/My Very Long Folder Name here", "图片 here"],
    [String.raw`C:\Users\Alice\One Two Three Four Five 说明`, "图片 说明"],
    [String.raw`C:\Users\Alice\My Backups.v2 here`, "图片 here"],
    ["/home/alice/docs.v2 here", "图片 here"],
    ["/home/alice/Private Folder here", "图片 here"],
    ["/home/alice/docs containing example usage here", "图片 containing example usage here"],
    ["/home/alice/docs contains config.yaml here", "图片 contains config.yaml here"],
    [String.raw`C:\Program Files using secret.png here`, "图片 using secret.png here"],
    ["see </home/alice/a one.png> and " + String.raw`C:\Program Files\secret.png` + " here", "see a one.png and secret.png here"],
  ];
  for (const [label, expected] of cases) {
    const md = `[${label}](C:/x/b.png)`;
    const out = render(md);
    assert.equal(out.text, expected, `普通链接正文清洗不符 ${JSON.stringify(label)}: ${JSON.stringify(out.text)}`);
    assert.deepEqual(out.sources.map(targetOf), ["C:/x/b.png"]);
    assertEqualsChatStrip(md, "C:/x/b.png", expected);
    assert.deepEqual(extractChatGalleryAssistantCandidates(`![${label}](shots/local.png)`).items.map(i => i.alt), [expected], `gallery alt 不符: ${label}`);
    const inlineOut = render(`![${label}](shots/local.png)`);
    assert.deepEqual(inlineOut.blocks.filter(b => b.kind === "image").map(b => b.alt), [expected], `inline alt 不符: ${label}`);
  }
  const rawLines = cases.map(([label]) => `[${label}](C:/x/b.png)`);
  const rawOut = render(`<div>\n${rawLines.join("\n")}\n</div>`);
  assert.equal(rawOut.blocks.filter(b => b.kind === "image").length, 0);
  assert.equal(rawOut.sources.length, 0);
  assert.equal(rawOut.text, `<div>\n${cases.map(([, expected]) => expected).join("\n")}\n</div>`, `raw HTML 纯目录清洗不符: ${rawOut.text}`);
  for (const bad of ["My Very Long Folder Name", "One Two Three Four Five", "Backups.v2", "docs.v2", "Private Folder", "Program Files", "/home/alice", "config.yaml here"]) {
    if (rawOut.text.includes(bad) && cases.some(([, expected]) => expected.includes(bad))) continue;
    assert.equal(rawOut.text.includes(bad), false, `raw HTML 不得残留目录尾 ${bad}: ${rawOut.text}`);
  }
});
