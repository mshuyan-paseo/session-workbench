import test from "node:test";
import assert from "node:assert/strict";
import { extractChatStripImageCandidates } from "../../shared/chat-image-strip.ts";

/**
 * R1B: Paseo 0.22.4 adaptMarkdownMath runs before fromMarkdown and hides `\(…\)`, `\[…\]`,
 * `$…$`, `$$…$$`. Canonical micromark math only handles dollar forms, so R208 conservatively
 * masks LaTeX slash-delimited math using AST text-node source ranges only. Code, raw math and
 * HTML nodes never contribute delimiters; unmatched openers fail closed (hide the remainder).
 * This is deliberately NOT a copy of private adaptMarkdownMath: only two pairs are recognized.
 */
const fake = "![公式伪图](C:/repo/inside-math.png)";
const real = "![真图](C:/repo/real-after.png)";
const cases: Array<{ name: string; text: string; expected: string[] }> = [
  { name: "行内反斜杠圆括号公式", text: `前文 \\( ${fake} \\) 后文`, expected: [] },
  { name: "行内反斜杠方括号公式", text: `前文 \\[ ${fake} \\] 后文`, expected: [] },
  { name: "块级单行反斜杠方括号公式", text: `\\[${fake}\\]`, expected: [] },
  { name: "块级跨行反斜杠方括号公式含内部空行", text: `前文\n\n\\[\n${fake}\n\n更多公式行\n\\]\n\n后文`, expected: [] },
  { name: "跨行反斜杠圆括号公式", text: `前文 \\( 第一行\n第二行 ${fake}\n\\) 后文`, expected: [] },
  { name: "嵌套圆括号内含方括号公式", text: `\\( 外层 \\[ ${fake} \\] 仍在外层 \\)`, expected: [] },
  { name: "公式区间外部的图仍保留", text: `前文 \\( x \\) 中间 ${real} 后文 \\[ y \\]`, expected: ["C:/repo/real-after.png"] },
  { name: "公式前的真实图不被误伤", text: `${real} 后接 \\( ${fake} \\)`, expected: ["C:/repo/real-after.png"] },
  { name: "行内代码里的开分隔符不起作用", text: "写法 `\\(` 说明，随后 " + real, expected: ["C:/repo/real-after.png"] },
  { name: "行内代码里的闭分隔符不关闭公式", text: `正文 \\( ${fake} 闭分隔符 ` + "`\\)`" + ` 仅写在代码里，后面的 ${real} 也应保守隐藏`, expected: [] },
  { name: "围栏代码里的反斜杠分隔符不起作用", text: "```latex\n\\(\n\\[\n```\n\n" + real, expected: ["C:/repo/real-after.png"] },
  { name: "缩进代码里的反斜杠分隔符不起作用", text: "说明：\n\n    \\(\n\n" + real, expected: ["C:/repo/real-after.png"] },
  { name: "未闭合圆括号开分隔符宁可少显示", text: `前文 \\( 只有开头没有结尾 ${fake} 后续 ${real}`, expected: [] },
  { name: "未闭合方括号开分隔符宁可少显示", text: `前文 \\[ 只有开头没有结尾 ${fake} 后续 ${real}`, expected: [] },
  { name: "只有闭分隔符没有开分隔符不屏蔽后续真图", text: `前文 \\) 与 \\] 都只是普通字符 ${real}`, expected: ["C:/repo/real-after.png"] },
  { name: "美元数学节点里的反斜杠不成为外层开分隔符", text: `公式 $x \\( y$ 结束 ${real}`, expected: ["C:/repo/real-after.png"] },
  { name: "裸HTML code标签里的开分隔符不生效", text: "前文 <code>\\(</code> 结束\n\n" + real, expected: ["C:/repo/real-after.png"] },
  { name: "引用块内公式同样屏蔽", text: `> 引用公式 \\( ${fake} \\)\n>\n> ${real}`, expected: ["C:/repo/real-after.png"] },
  { name: "强调包裹内公式同样屏蔽", text: `**重要 \\( ${fake} \\) 说明**`, expected: [] },
  { name: "引用式图片位置落在公式范围也屏蔽", text: `\\( ![ref][ref] \\)\n\n[ref]: C:/repo/ref-math.png`, expected: [] },
];

for (const row of cases) {
  test(`R1B 反斜杠公式屏蔽｜${row.name}｜期望${row.expected.length}槽`, () => {
    const result = extractChatStripImageCandidates(row.text);
    assert.deepEqual(result.items.map(x => x.destination), row.expected, JSON.stringify(result.items));
    assert.equal(result.total, row.expected.length);
  });
}
