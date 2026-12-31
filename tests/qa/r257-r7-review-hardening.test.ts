import test from "node:test";
import assert from "node:assert/strict";
import {
  extractChatGalleryAssistantCandidates,
  extractChatStripImageCandidates,
  sanitizeVisiblePathTokens,
} from "../../shared/chat-image-strip.ts";
import { renderArchivedRound } from "../../server/qa/render.ts";

/**
 * R257 r7 / company-pc R6 独立只读终审三项必修（旧生产 8c8bdad3 先红后绿）：
 *  - R6-B1：普通 Markdown 裸奇数 3（及 ≥5 奇数）反斜杠源码前导宽度保留——mdast 反转义后 preserve 按源码
 *    原始奇数宽度 k 恢复（k=3→3、k=5→5），sanitizer 严格仅 2/4 认 UNC 从而完整原样保留；k=2 恢复 2 清洗、
 *    k=4 序列化真 UNC 正常清洗。
 *  - R6-B2：collectVisibleMathRanges 跳过反引号代码 span + 单 $ Pandoc/GitHub opening/closing 规则
 *    （货币金额前缀拒绝 opening、closing 前非空白后非数字、不跨空行）+ 单 $ 路径泄漏安全不变量
 *    （内部含明确非反斜杠本地绝对路径绝不发射免洗区间，继续从 opening 之后扫描）。
 *  - R6-B3：TitleCase 纯目录续词与文件 basename 彻底分离——forceDirectoryPlaceholder 强制「图片」+
 *    safeVisiblePathReplacement 裸写含空白 basename 一律「图片」（仅尖括号 allowSpacedFilename 例外）。
 *  覆盖直接调用、普通链接、QA strip、inline alt、chat gallery、raw HTML 六面。
 */

function roundWith(text: string): any {
  return { turnId: "t-r257-r7", producedAt: 100, roundSeq: 1, hasRealUser: false, user: [], assistant: [{ text }] };
}
function render(text: string): { blocks: any[]; text: string; sources: any[]; rendered: any } {
  const result = renderArchivedRound("a-r257-r7", "qa-r257-r7", roundWith(text), undefined);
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
/** 六面一致断言（label 无 backtick/换行，cleanAlt 单空格不变）。 */
function assertAllFaces(label: string, expected: string, dest = "C:/x/b.png"): void {
  assert.equal(sanitizeVisiblePathTokens(label), expected, `直接调用不符: ${JSON.stringify(label)}`);
  const linkMd = `[${label}](${dest})`;
  assert.equal(render(linkMd).text, expected, `普通链接正文不符: ${JSON.stringify(label)}`);
  assert.deepEqual(render(linkMd).sources.map(targetOf), [dest]);
  assertEqualsChatStrip(linkMd, dest, expected);
  const imgMd = `![${label}](shots/local.png)`;
  assert.deepEqual(extractChatGalleryAssistantCandidates(imgMd).items.map(i => [i.destination, i.alt]), [["shots/local.png", expected]], `gallery alt 不符: ${JSON.stringify(label)}`);
  assert.deepEqual(render(imgMd).blocks.filter(b => b.kind === "image").map(b => b.alt), [expected], `inline alt 不符: ${JSON.stringify(label)}`);
  const rawOut = render(`<div>\n[${label}](${dest})\n</div>`);
  assert.equal(rawOut.text, `<div>\n${expected}\n</div>`, `raw HTML 不符: ${JSON.stringify(label)}`);
}

/* ---------------- R6-B1 · 奇数反斜杠源码前导宽度保留 ---------------- */

test("R257-r7-B1 普通 Markdown 裸奇数 3/5 反斜杠源码宽度六面原样保留 + 2/4 真 UNC 正控清洗", () => {
  // 直接调用：奇数 3/5 前导原样（直接词法本就保留）。
  assert.equal(sanitizeVisiblePathTokens(String.raw`\\\alpha\beta\gamma`), String.raw`\\\alpha\beta\gamma`);
  assert.equal(sanitizeVisiblePathTokens(String.raw`\\\\\alpha\beta\gamma`), String.raw`\\\\\alpha\beta\gamma`);
  // 六面：mdast 反转义后 preserve 按源码奇数宽度恢复。
  assertAllFaces(String.raw`公式 \\\alpha\beta\gamma 尾`, String.raw`公式 \\\alpha\beta\gamma 尾`, "shots/local.png");
  assertAllFaces(String.raw`\\\alpha\beta\gamma`, String.raw`\\\alpha\beta\gamma`, "shots/local.png");
  assertAllFaces(String.raw`\\\server\share\target`, String.raw`\\\server\share\target`, "shots/local.png");
  assertAllFaces(String.raw`公式 \\\\\alpha\beta\gamma 尾`, String.raw`公式 \\\\\alpha\beta\gamma 尾`, "shots/local.png");
  // 正控：源码 2 反斜杠真 UNC 清洗、4 反斜杠序列化真 UNC 清洗。
  assertAllFaces(String.raw`\\server\share\target`, "图片");
  assertAllFaces(String.raw`\\server\share\secret.png`, "secret.png");
  assertAllFaces(String.raw`\\\\server\\share\\secret.png`, "secret.png");
});

/* ---------------- R6-B2 · 单 $ 收紧 + 代码 span 跳过 + 路径直通安全不变量 ---------------- */

test("R257-r7-B2 直接词法：货币 $5/$10 与代码 span 内 $ 不开数学，真实本地路径零泄漏，$x+y$ 公式完整保留", () => {
  const direct: Array<[string, string]> = [
    ["价格 $5 见 /home/alice/secret.png 原价 $10", "价格 $5 见 secret.png 原价 $10"],
    ["`$5` 见 /home/alice/secret.png 原价 $10", "`$5` 见 secret.png 原价 $10"],
    ["价格 $5 见 /home/alice/secret.png 公式 $x+y$ 尾", "价格 $5 见 secret.png 公式 $x+y$ 尾"],
    ["买 $foo 见 /home/alice/secret.png 再买 $bar", "买 $foo 见 secret.png 再买 $bar"],
    ["$foo /home/alice/secret.png bar$", "$foo secret.png bar$"],
  ];
  for (const [input, expected] of direct) {
    assert.equal(sanitizeVisiblePathTokens(input), expected, `单 $ 收紧/路径不变量不符: ${JSON.stringify(input)}`);
  }
});

test("R257-r7-B2 单 $ 路径泄漏攻防六面零泄漏 + 真数学公式正控六面全保", () => {
  // 攻防：货币夹路径，六面零 /home/alice 泄漏且 $x+y$ 保留。
  assertAllFaces("价格 $5 见 /home/alice/secret.png 公式 $x+y$ 尾", "价格 $5 见 secret.png 公式 $x+y$ 尾");
  assertAllFaces("买 $foo 见 /home/alice/secret.png 再买 $bar", "买 $foo 见 secret.png 再买 $bar");
  // 正控数学六面全保。
  for (const label of [
    String.raw`$\alpha\beta$`,
    String.raw`$\alpha\beta\gamma$`,
    String.raw`$\\alpha\beta\gamma$`,
    String.raw`$\\\alpha\beta\gamma$`,
    String.raw`$\alpha\beta.png$`,
    String.raw`$\begin{aligned}a&=b\\\alpha\beta\gamma\end{aligned}$`,
    "$2x+1$",
    "$x+y$",
  ]) {
    assertAllFaces(label, label);
  }
  // 跨行 $$ / \[ / \( 直接词法逐字保留。
  for (const v of ["$$\n\\alpha\\beta.png\n$$", "\\[\n\\alpha\\beta.png\n\\]", "\\(\n\\alpha\\beta.png\n\\)"]) {
    assert.equal(sanitizeVisiblePathTokens(v), v, `跨行数学逐字保留: ${JSON.stringify(v)}`);
  }
  // UNC + 数学混合正控。
  assertAllFaces(String.raw`\\server\share\target $\\alpha\beta\gamma$ 尾`, String.raw`图片 $\\alpha\beta\gamma$ 尾`);
});

/* ---------------- R6-B3 · TitleCase 目录续词与文件 basename 分离 ---------------- */

test("R257-r7-B3 直接词法：含空白裸目录联合体绝不提升为文件名，强制「图片」；尖括号与真分隔符文件名正控全保", () => {
  const direct: Array<[string, string]> = [
    ["/home/alice/Documents My Notes.md here", "图片 here"],
    ["/home/alice/Docs Contains Config.yaml here", "图片 here"],
    [String.raw`C:\Users\Alice\Docs Release Notes.md here`, "图片 here"],
    ["/home/alice/My Project.json and more", "图片 and more"],
    ["/home/alice/My Project.json here", "图片 here"],
    ["/home/alice/My Project.json", "图片"],
    [String.raw`C:\Users\Alice\My File.png here`, "图片 here"],
    ["/home/alice/Docs One Two Three Four Five Six Seven Eight Nine Ten.md here", "图片 here"],
    // 正控
    ["<file:///C:/a b.png>", "a b.png"],
    ["</home/alice/a one.png>", "a one.png"],
    [String.raw`C:\Program Files\secret.png`, "secret.png"],
    ["C:/Program Files/secret.png", "secret.png"],
    ["/home/alice/my secret/a.png", "a.png"],
    [String.raw`C:\Users\Alice\README.md here`, "README.md here"],
    [String.raw`C:\Program Files using secret.png here`, "图片 using secret.png here"],
    ["/home/alice/docs contains config.yaml here", "图片 contains config.yaml here"],
  ];
  for (const [input, expected] of direct) {
    assert.equal(sanitizeVisiblePathTokens(input), expected, `目录/basename 分离不符: ${JSON.stringify(input)}`);
  }
});

test("R257-r7-B3 含空白裸目录联合体六面强制「图片」 + 尖括号/真分隔符文件名正控六面全保", () => {
  const cases: Array<[string, string]> = [
    ["/home/alice/Documents My Notes.md here", "图片 here"],
    ["/home/alice/Docs Contains Config.yaml here", "图片 here"],
    [String.raw`C:\Users\Alice\Docs Release Notes.md here`, "图片 here"],
    ["/home/alice/My Project.json and more", "图片 and more"],
    [String.raw`C:\Users\Alice\My File.png here`, "图片 here"],
    ["/home/alice/Docs One Two Three Four Five Six Seven Eight Nine Ten.md here", "图片 here"],
    [String.raw`C:\Users\Alice\README.md here`, "README.md here"],
    [String.raw`C:\Program Files using secret.png here`, "图片 using secret.png here"],
    ["/home/alice/docs contains config.yaml here", "图片 contains config.yaml here"],
  ];
  for (const [label, expected] of cases) assertAllFaces(label, expected);
  // 尖括号含空格文件名六面正控（dest 用本地栅格）。
  assertAllFaces("<file:///C:/a b.png>", "a b.png");
  assertAllFaces("</home/alice/a one.png>", "a one.png");
  assertAllFaces(String.raw`C:\Program Files\secret.png`, "secret.png");
  assertAllFaces("/home/alice/my secret/a.png", "a.png");
});
