import test from "node:test";
import assert from "node:assert/strict";

/**
 * R120 r3 W1：仅用于展示的换行归一化（不改原始 schema/payload）。
 * CRLF(\r\n) 与独立 CR(\r) 统一为 LF(\n)，已是 LF 的文本保持逐字不变；幂等。
 * 在 a9172eba 旧模块上 normalizeChoiceDescriptionNewlines 尚不存在 → 红。
 */
type OverflowModule = typeof import("../../client/choices/description-overflow.ts");
const load = (): Promise<OverflowModule> => import("../../client/choices/description-overflow.ts");

test("R120 r3 单元 W1: normalizeChoiceDescriptionNewlines 将 \\r\\n 与独立 \\r 统一为 \\n，保留 LF/空白/emoji/中文原文且幂等、不改入参", async () => {
  const mod = await load();
  const normalize = (mod as any).normalizeChoiceDescriptionNewlines;
  assert.equal(typeof normalize, "function", "必须导出纯函数 normalizeChoiceDescriptionNewlines 供 row/quick/detail 展示统一复用");
  const samples: Array<[string, string]> = [
    ["第一行\r第二行", "第一行\n第二行"],
    ["第一行\r\n第二行", "第一行\n第二行"],
    ["甲\r乙\r\n丙\n丁\r\r\n戊", "甲\n乙\n丙\n丁\n\n戊"],
    ["\r", "\n"],
    ["\r\n", "\n"],
    ["只有普通文字与 emoji 😀👨‍👩‍👧‍👦", "只有普通文字与 emoji 😀👨‍👩‍👧‍👦"],
    ["已有\nLF\n保持", "已有\nLF\n保持"],
    ["", ""],
  ];
  for (const [input, expected] of samples) {
    const before = input;
    const actual = normalize(input);
    assert.equal(actual, expected, `${JSON.stringify(input)} → ${JSON.stringify(expected)}`);
    assert.equal(normalize(actual), actual, "归一化必须幂等");
    assert.equal(input, before, "纯函数不得修改原始入参字符串/调用方 schema 数据");
  }
  // 仅替换 CR/CRLF，不删除其它字符，不 trim；长度关系仅由换行减少决定。
  const mixed = "  A\r\nB\rC\nD  ";
  assert.equal(normalize(mixed), "  A\nB\nC\nD  ");
  assert.equal(normalize(mixed).replace(/\n/g, ""), mixed.replace(/\r\n?|\n/g, ""));
  const { descriptionNeedsExpand } = mod;
  // 含独立 CR 仍属显式换行，即使实测宽度极宽也强制需要展开（大小写/换行判断不受影响）。
  for (const control of ["短\r次行", "短\r\n次行", "短\n次行"]) {
    assert.equal(descriptionNeedsExpand(control, { fontSize: 12, compact: false, measuredWidth: 2000 }), true, `${JSON.stringify(control)} 必须强制展开`);
  }
});
