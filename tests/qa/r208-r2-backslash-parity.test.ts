import test from "node:test";
import assert from "node:assert/strict";
import { extractChatStripImageCandidates } from "../../shared/chat-image-strip.ts";

/**
 * R2-MF-01 red-first: the LaTeX slash-math boundary is the LAST backslash of a maximal run only
 * when run length is odd. Even runs are literal escaped backslashes (`\\(`, `\\[`, `\\)`, `\\]`)
 * and must never open/close math. Matrix: run lengths 1..4 x each of (, [, ), ].
 */
const slashes = (n: number) => "\\".repeat(n);
const fake = "![公式内伪图](C:/repo/r2-fake.png)";
const real = "![公式外真图](C:/repo/r2-real.png)";

for (const bracket of ["(", "["] as const) {
  for (let n = 1; n <= 4; n += 1) {
    test(`R2-MF-01 开分隔符矩阵｜${n}个反斜杠紧跟${bracket}｜${n % 2 === 1 ? "奇数开公式屏蔽伪图" : "偶数是字面量不吞后续真图"}`, () => {
      const text = `前文 ${slashes(n)}${bracket} ${fake} 后文 ${real}`;
      const result = extractChatStripImageCandidates(text);
      // Even run is literal text, so both following Markdown images are ordinary real images.
      assert.deepEqual(result.items.map(x => x.destination), n % 2 === 1 ? [] : ["C:/repo/r2-fake.png", "C:/repo/r2-real.png"]);
    });
  }
}

for (const [open, close] of [["(", ")"], ["[", "]"]] as const) {
  for (let n = 1; n <= 4; n += 1) {
    test(`R2-MF-01 闭分隔符矩阵｜公式内${n}个反斜杠紧跟${close}｜${n % 2 === 1 ? "奇数提前闭合使后续伪图可见" : "偶数不闭合，伪图仍被屏蔽"}`, () => {
      const text = `公式 ${slashes(1)}${open} 内部 ${slashes(n)}${close} ${fake} 再正常 ${slashes(1)}${close} 结束 ${real}`;
      const result = extractChatStripImageCandidates(text);
      assert.deepEqual(result.items.map(x => x.destination), n % 2 === 1 ? ["C:/repo/r2-fake.png", "C:/repo/r2-real.png"] : ["C:/repo/r2-real.png"]);
    });
  }
}

test("R2-MF-01 用户原始双反斜杠正反例：字面(\\\\ 不吞真图；公式内 \\\\) 不提前闭合、正常 \\) 后真图保留", () => {
  const literalEven = "字面 \\\\( 不是公式，后面 " + real;
  assert.deepEqual(extractChatStripImageCandidates(literalEven).items.map(x => x.destination), ["C:/repo/r2-real.png"]);
  const escapedInside = "公式 \\( 内部 \\\\) " + fake + " 再正常 \\) 结束 " + real;
  assert.deepEqual(extractChatStripImageCandidates(escapedInside).items.map(x => x.destination), ["C:/repo/r2-real.png"]);
  // Three backslashes: the first two are literal, the last odd backslash opens formula.
  const tripleOpen = "公式 \\\\\\( " + fake + " \\) 结束 " + real;
  assert.deepEqual(extractChatStripImageCandidates(tripleOpen).items.map(x => x.destination), ["C:/repo/r2-real.png"]);
});
