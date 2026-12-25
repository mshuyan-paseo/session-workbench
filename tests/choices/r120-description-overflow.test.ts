import test from "node:test";
import assert from "node:assert/strict";

/**
 * R120（待确认卡片选项说明可展开）红基线单元测试：
 * 长 description（无 item.detail）在真实单行截断或静态无 DOM 测高时必须判定需要展开；
 * 短说明（如“仅 6 个字”）绝不误报；换行符必然可展开；实测宽度优先于确定性兜底阈值。
 * 动态加载新纯函数模块：79988ce 旧代码上模块尚不存在 → 所有用例红灯。
 */
type OverflowModule = typeof import("../../client/choices/description-overflow.ts");
const load = (): Promise<OverflowModule> => import("../../client/choices/description-overflow.ts");

test("R120 单元: 短说明「仅 6 个字」在桌面/移动/显式宽裕实测宽度下均不展开", async () => {
  const { descriptionNeedsExpand } = await load();
  for (const compact of [false, true]) {
    assert.equal(descriptionNeedsExpand("仅 6 个字", { compact, fontSize: 12 }), false, `compact=${compact}`);
    assert.equal(descriptionNeedsExpand("仅 6 个字", { compact, fontSize: 12, measuredWidth: 600 }), false);
  }
  assert.equal(descriptionNeedsExpand("", {}), false);
  assert.equal(descriptionNeedsExpand(undefined, {}), false);
  assert.equal(descriptionNeedsExpand(null, {}), false);
});

test("R120 单元: 30+ 中文字符长说明在无 DOM 测高兜底（桌面/移动）与真实宽度下稳定需要展开", async () => {
  const { descriptionNeedsExpand, estimateChoiceDescriptionWidth } = await load();
  const long30 = "一二三四五六七八九十".repeat(3); // 30 个全角中文字符，12px 字号视觉宽约 360px
  assert.equal(Array.from(long30).length, 30);
  assert.ok(estimateChoiceDescriptionWidth(long30, 12) >= 360, "30 个中文字符视觉宽应至少 360px");
  for (const compact of [false, true]) {
    assert.equal(descriptionNeedsExpand(long30, { compact, fontSize: 12 }), true, `静态兜底 compact=${compact}`);
    assert.equal(descriptionNeedsExpand(long30, { compact, fontSize: 12, measuredWidth: compact ? 242 : 296 }), true, `真实常见宽度 compact=${compact}`);
  }
  assert.equal(descriptionNeedsExpand(`${long30}，附带英文 ASCII 与 emoji ✅`, { fontSize: 12, measuredWidth: 320 }), true);
});

test("R120 单元: 含换行符的短说明必然需要展开，不受宽裕宽度或静态测高影响", async () => {
  const { descriptionNeedsExpand } = await load();
  for (const text of ["第一行\n第二行", "短\r\n第二行", "短\r第三行", "短\n"]) {
    assert.equal(descriptionNeedsExpand(text, { compact: true, fontSize: 12, measuredWidth: 2000 }), true, JSON.stringify(text));
    assert.equal(descriptionNeedsExpand(text, { compact: false, fontSize: 12 }), true, JSON.stringify(text));
  }
});

test("R120 单元: 实测排版宽度优先于兜底阈值；同一说明窄宽度展开、宽裕宽度不展开", async () => {
  const { descriptionNeedsExpand, estimateChoiceDescriptionWidth } = await load();
  const text = "这是一段二十四个中文字符的边界说明文字用于宽度判定的"; // 26 个中文字符
  const visual = estimateChoiceDescriptionWidth(text, 12);
  assert.ok(visual >= 26 * 12);
  assert.equal(descriptionNeedsExpand(text, { fontSize: 12, measuredWidth: visual + 20 }), false, "实测宽裕能容下整行时不得显示多余按钮");
  assert.equal(descriptionNeedsExpand(text, { fontSize: 12, measuredWidth: visual - 20 }), true, "实测不足一行时必须提供展开入口");
  assert.equal(descriptionNeedsExpand(text, { fontSize: 12, measuredWidth: 0 }), true, "非法实测宽度回退到确定性阈值");
  assert.equal(descriptionNeedsExpand(text, { fontSize: 12 }), true, "桌面静态兜底阈值 296px 小于 26 中文字符 312px");
});

test("R120 单元: 确定性视觉宽度估算——中文/全角/emoji 按宽字符，ASCII/空白/组合字符按窄宽度，单调且稳定", async () => {
  const { estimateChoiceDescriptionWidth, DESCRIPTION_FALLBACK_WIDTH } = await load();
  assert.equal(DESCRIPTION_FALLBACK_WIDTH.desktop, 296);
  assert.equal(DESCRIPTION_FALLBACK_WIDTH.compact, 240);
  const cjk = estimateChoiceDescriptionWidth("中文字符", 12);
  const ascii = estimateChoiceDescriptionWidth("abcdef", 12);
  assert.equal(cjk, 48);
  assert.ok(ascii > 0 && ascii < cjk, `ASCII 应窄于等数量中文: ascii=${ascii} cjk=${cjk}`);
  assert.ok(estimateChoiceDescriptionWidth("A W i l .", 12) > 0);
  assert.equal(estimateChoiceDescriptionWidth("e\u0301", 12), estimateChoiceDescriptionWidth("e", 12), "组合重音符号不额外占宽");
  assert.ok(estimateChoiceDescriptionWidth("ＡＢＣ，。！", 12) >= 6 * 12, "全角标点/全角字母按宽字符");
  assert.ok(estimateChoiceDescriptionWidth("😀🚀", 12) > estimateChoiceDescriptionWidth("ab", 12));
  assert.ok(estimateChoiceDescriptionWidth("同一段文字", 16) > estimateChoiceDescriptionWidth("同一段文字", 12), "字号增大视觉宽度线性增大");
  assert.equal(estimateChoiceDescriptionWidth("同一段文字", 12), estimateChoiceDescriptionWidth("同一段文字", 12), "确定性可复现");
});

test("R120 单元: 宽裕实测宽度可让兜底边界说明不再展开；窄兜底与无 DOM 环境分类确定不抖动", async () => {
  const { descriptionNeedsExpand, DESCRIPTION_FALLBACK_WIDTH } = await load();
  const twenty = "说明文字".repeat(5); // 20 中文字符 = 240px
  assert.equal(descriptionNeedsExpand(twenty, { fontSize: 12, compact: true }), false, "240px 恰不超过移动兜底 240px");
  assert.equal(descriptionNeedsExpand(twenty, { fontSize: 12, compact: false }), false);
  const twentyOne = twenty + "字"; // 252px > 240px
  assert.equal(descriptionNeedsExpand(twentyOne, { fontSize: 12, compact: true }), true);
  assert.equal(descriptionNeedsExpand(twentyOne, { fontSize: 12, compact: false }), false, "桌面兜底 296px 可容纳 252px");
  const twentyFive = "说明文字".repeat(6) + "字"; // 25 中文字符 = 300px > 296px
  assert.equal(descriptionNeedsExpand(twentyFive, { fontSize: 12, compact: false }), true);
  assert.equal(descriptionNeedsExpand(twentyFive, { fontSize: 12, compact: false, measuredWidth: 320 }), false, "真实宽裕宽度覆盖静态兜底");
  assert.equal(DESCRIPTION_FALLBACK_WIDTH.desktop - 240, 56);
});
