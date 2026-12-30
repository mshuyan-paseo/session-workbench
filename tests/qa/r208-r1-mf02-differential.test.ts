import test from "node:test";
import assert from "node:assert/strict";
import { extractChatStripImageCandidates } from "../../shared/chat-image-strip.ts";

/**
 * R1-MF-02 differential corpus for the real mdast CommonMark/GFM/math parser.
 * Each row states its exact expected slot count and destinations. Opaque code/HTML-block/math
 * syntax yields zero; real Markdown image nodes outside those regions are retained.
 */
interface Row { name: string; text: string; dest: string[]; alt?: string[] }
const rows: Row[] = [
  { name: "纯文字无图", text: "普通正文，没有 Markdown 图片节点。", dest: [] },
  { name: "正常 inline 本地图", text: "前文 [正常](C:/稿/正常.png) 后文", dest: ["C:/稿/正常.png"], alt: ["正常"] },
  { name: "正常尖括号含编码空格与file URL", text: "[含空格](<file:///C:/稿/a%20b.png>)", dest: ["C:/稿/a b.png"], alt: ["含空格"] },
  { name: "Windows反斜杠转义目标", text: "[反斜杠](D:\\\\稿\\\\two.jpg)", dest: ["D:/稿/two.jpg"], alt: ["反斜杠"] },
  { name: "GFM表格单元格内真实Markdown图", text: "| 场景 | 图 |\n| --- | --- |\n| 桌面 | [表格图](C:/稿/cell.webp) |", dest: ["C:/稿/cell.webp"], alt: ["表格图"] },
  { name: "缩进代码4空格", text: "前文\n\n    [伪图](C:/稿/bad-indent.png)\n\n后文", dest: [] },
  { name: "反引号围栏代码", text: "```md\n[伪图](C:/稿/bad-fence.png)\n```", dest: [] },
  { name: "波浪线围栏代码", text: "~~~md\n[伪图](C:/稿/bad-tilde.png)\n~~~", dest: [] },
  { name: "列表项内嵌套围栏代码", text: "- 普通项\n  ````md\n  [伪图](C:/稿/bad-list-fence.png)\n  ````", dest: [] },
  { name: "引用内围栏代码", text: "> 说明\n> ```md\n> [伪图](C:/稿/bad-quote-fence.png)\n> ```", dest: [] },
  { name: "引用内缩进代码", text: "> 说明\n>\n>     [伪图](C:/稿/bad-quote-indent.png)\n>\n> 结束", dest: [] },
  { name: "跨行行内代码", text: "多反引号 ``跨行 [伪图](C:/稿/bad-inline.png)\n仍属于行内代码`` 结束", dest: [] },
  { name: "单反引号行内代码", text: "`[伪图](C:/稿/bad-tick.png)`", dest: [] },
  { name: "HTML pre 块不透明", text: "<pre>\n[伪图](C:/稿/bad-pre.png)\n</pre>", dest: [] },
  { name: "HTML div 块不透明", text: "<div class=\"card\">\n[伪图](C:/稿/bad-div.png)\n</div>", dest: [] },
  { name: "HTML table 块不透明", text: "<table>\n<tr><td>[伪图](C:/稿/bad-table.png)</td></tr>\n</table>", dest: [] },
  { name: "自定义HTML标签块不透明", text: "<x-r208-card>\n[伪图](C:/稿/bad-custom.png)\n</x-r208-card>", dest: [] },
  { name: "行内HTML img原始标签不是Markdown节点", text: "前文 <img src=\"C:/稿/raw-html.png\" alt=\"伪\"> 后文", dest: [] },
  { name: "行内HTML span包纯文字", text: "前文 <span>只是说明</span> 后文", dest: [] },
  { name: "行内HTML包裹Markdown图按HTML边界保守视为不透明", text: "前文 <span>[内联伪图](C:/稿/inline-html.png)</span> 后文", dest: [] },
  { name: "旧的原始code标签内伪图同样不取", text: "前文 <code>[伪图](C:/稿/inline-code-tag.png)</code> 后文", dest: [] },
  { name: "行内数学区美元符", text: "公式 $a + [数学伪图](C:/稿/bad-math-inline.png) + b$ 结束", dest: [] },
  { name: "单行双美元行内数学区", text: "前文 $$[数学伪图](C:/稿/bad-math-double.png)$$ 后文", dest: [] },
  { name: "块级双美元数学区", text: "前文\n\n$$\n[数学伪图](C:/稿/bad-math-block.png)\n$$\n\n后文", dest: [] },
  { name: "数学区外真实图仍保留", text: "$x$ 与 $$y$$ 后 [正常](C:/稿/after-math.png)", dest: ["C:/稿/after-math.png"], alt: ["正常"] },
  { name: "完整引用式定义在文后", text: "参考：[工作台][wb]\n\n[wb]: C:/稿/工作台.png \"标题\"", dest: ["C:/稿/工作台.png"], alt: ["工作台"] },
  { name: "折叠引用式定义在文前", text: "[主视觉]: C:/稿/main.png\n\n[主视觉][]", dest: ["C:/稿/main.png"], alt: ["主视觉"] },
  { name: "快捷引用式", text: "[唯一]\n\n[唯一]: <C:/稿/only.png>", dest: ["C:/稿/only.png"], alt: ["唯一"] },
  { name: "引用标签大小写与空白归一", text: "[图注][  HERO   IMG ]\n\n[hero img]: C:/稿/hero.png", dest: ["C:/稿/hero.png"], alt: ["图注"] },
  { name: "重复定义首定义胜出", text: "[图][ref]\n\n[ref]: C:/稿/first.png\n[REF]: C:/稿/second.png", dest: ["C:/稿/first.png"], alt: ["图"] },
  { name: "引用定义仅在围栏代码里则未解析不取", text: "```md\n[only]: C:/稿/inside-code.png\n```\n\n[仅代码][only]", dest: [] },
  { name: "引用使用在围栏代码里不取", text: "[ok]: C:/稿/outside.png\n\n```md\n[伪][ok]\n```", dest: [] },
  { name: "代码内伪图与块外真图并存", text: "```md\n[伪图](C:/稿/bad-mixed.png)\n```\n\n<div>[伪块](C:/稿/bad-mixed-div.png)</div>\n\n真图 [真图](C:/稿/real-mixed.png)", dest: ["C:/稿/real-mixed.png"], alt: ["真图"] },
  { name: "远程https不取", text: "[远程](https://example.invalid/a.png)", dest: [] },
  { name: "协议相对远程不取", text: "[远程](//example.invalid/a.png)", dest: [] },
  // R254 / REQ-122：安全的工作区相对路径纳入本地候选；越界相对路径（..）仍一律拒绝。
  { name: "合法工作区相对路径提取", text: "[相对](assets/local.png)", dest: ["assets/local.png"], alt: ["相对"] },
  { name: "越界相对路径仍拒绝", text: "[越界](../escape.png)\n\n[中间穿越](assets/../secret.png)", dest: [] },
  { name: "本地SVG不取", text: "[矢量](C:/稿/vector.svg)", dest: [] },
  // R256 / REQ-124: pure local raster links are now first-class strip candidates; inline images are excluded (see R256 tests).
  { name: "普通本地Markdown链接纳入附图条", text: "[普通链接](C:/稿/just-link.png)", dest: ["C:/稿/just-link.png"], alt: ["普通链接"] },
  { name: "转义感叹号不取", text: "\\[非图](C:/稿/escaped.png)", dest: [] },
  { name: "未解析引用不取", text: "[未定义][missing]", dest: [] },
  { name: "引用式本地链接仍遍历到", text: "[缩略图][thumb]\n\n[thumb]: C:/稿/thumb.png", dest: ["C:/稿/thumb.png"], alt: ["缩略图"] },
];

for (const row of rows) {
  test(`R1-MF02 差分｜${row.name}｜期望${row.dest.length}槽`, () => {
    const result = extractChatStripImageCandidates(row.text);
    assert.equal(result.items.length, row.dest.length, `槽数不符；实际 ${JSON.stringify(result.items)}`);
    assert.deepEqual(result.items.map(x => x.index), row.dest.map((_, i) => i));
    assert.deepEqual(result.items.map(x => x.destination), row.dest);
    if (row.alt) assert.deepEqual(result.items.map(x => x.alt), row.alt);
    assert.equal(result.total, row.dest.length);
  });
}

test("R1-MF02 去重与8/64上界仍由同一AST遍历保证，原文永不被改写", () => {
  // Use a literal same path with different encoding/percent/separators (valid local raster; reader decides existence later).
  const duplicate = "[首现](C:/稿//same.png)\n\n[第二](C:/稿/another.png)\n\n[重复](C:/稿/same.png)";
  const snapshot = duplicate;
  const r = extractChatStripImageCandidates(duplicate);
  assert.equal(duplicate, snapshot);
  assert.deepEqual(r.items.map(x => x.destination), ["C:/稿//same.png", "C:/稿/another.png"], "S-01 slash folding dedupes same key first wins");
  assert.equal(r.total, 2);
  const many = Array.from({ length: 70 }, (_, i) => `[图${i + 1}](C:/稿/many-${i + 1}.png)`).join("\n\n");
  const m = extractChatStripImageCandidates(many);
  assert.equal(m.items.length, 8); assert.equal(m.total, 64); assert.equal(m.countCapped, true);
});
