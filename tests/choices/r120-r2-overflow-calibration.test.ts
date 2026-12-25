import test from "node:test";
import assert from "node:assert/strict";

/**
 * R120 r2（240-F2 独立真实 Edge 审查）F2 红基线：按 Grapheme Cluster 校准 emoji / ZWJ / 国旗 / 肤色 / 变体簇，
 * 彩色 emoji 按 ~1.38em（实测 ≈16.48px@12px）计宽，校准常见窄 ASCII/URL/小写串，避免旧纯码点估算双向错判。
 * 在 673bb72 旧实现上本文件全部失败。
 */
type OverflowModule = typeof import("../../client/choices/description-overflow.ts");
const load = (): Promise<OverflowModule> => import("../../client/choices/description-overflow.ts");

const FAMILY = "👨‍👩‍👧‍👦";
const FLAG_CN = "🇨🇳";
const SMILE = "😀";

test("R120 r2 单元 F2: ZWJ 家庭序列每个字素簇只计一次宽（约1.38em），×6～×10 不再高估为4个emoji；桌面/移动均不误报按钮", async () => {
  const { estimateChoiceDescriptionWidth, descriptionNeedsExpand } = await load();
  const one = estimateChoiceDescriptionWidth(FAMILY, 12);
  assert.ok(one >= 16 && one <= 17.5, `单个家庭 emoji 字素簇应约16.5px，实际 ${one}`);
  assert.ok(Math.abs(one - estimateChoiceDescriptionWidth(SMILE, 12)) <= 1.2, "ZWJ 家庭序列与单个彩色 emoji 同为一个字素簇宽度");
  for (const count of [6, 8, 10]) {
    const text = FAMILY.repeat(count);
    const estimated = estimateChoiceDescriptionWidth(text, 12);
    assert.ok(estimated < 185, `${count} 个家庭序列估算应明显小于旧值，实际 ${estimated}`);
    assert.ok(estimated > count * 15 && estimated < count * 18, `${count} 个家庭序列每簇约16.5px，实际 ${estimated}`);
    // 真实可用宽度：桌面308.44、390宽约282、360窄约282/更窄、320窄约242；兜底桌面296/移动240。
    for (const measuredWidth of [308.44, 282, 242]) {
      assert.equal(descriptionNeedsExpand(text, { fontSize: 12, compact: measuredWidth < 300, measuredWidth }), false, `${count}个 实测宽${measuredWidth} 应完全放得下不误报`);
    }
    assert.equal(descriptionNeedsExpand(text, { fontSize: 12, compact: false }), false, "桌面静态兜底不误报");
    assert.equal(descriptionNeedsExpand(text, { fontSize: 12, compact: true }), false, "移动静态兜底不误报");
  }
});

test("R120 r2 单元 F2: 区域指示符国旗 🇨🇳×10～12 按1簇计宽（不再双倍），真实窄宽242/282/308均不误报", async () => {
  const { estimateChoiceDescriptionWidth, descriptionNeedsExpand } = await load();
  const one = estimateChoiceDescriptionWidth(FLAG_CN, 12);
  assert.ok(one >= 16 && one <= 17.5, `国旗应为单一字素簇约16.5px，实际 ${one}`);
  for (const count of [10, 12]) {
    const text = FLAG_CN.repeat(count);
    const estimated = estimateChoiceDescriptionWidth(text, 12);
    assert.ok(estimated > count * 15.5 && estimated < count * 17.5, `${count} 面国旗估算约${count}×16.5，实际 ${estimated}`);
    for (const measuredWidth of [308.44, 282, 242]) {
      assert.equal(descriptionNeedsExpand(text, { fontSize: 12, compact: measuredWidth < 300, measuredWidth }), false, `${count}面国旗 实测宽${measuredWidth} 不误报`);
    }
    assert.equal(descriptionNeedsExpand(text, { fontSize: 12, compact: false }), false);
    assert.equal(descriptionNeedsExpand(text, { fontSize: 12, compact: true }), false);
  }
});

test("R120 r2 单元 F2: 彩色 emoji 实测校准约1.38em——😀×18在360窄屏282px真实截断需展开，×16在282px放得下不显示；320窄屏242px下×16/×18均需展开", async () => {
  const { estimateChoiceDescriptionWidth, descriptionNeedsExpand } = await load();
  const one = estimateChoiceDescriptionWidth(SMILE, 12);
  assert.ok(one >= 16.2 && one <= 17, `彩色 emoji 应约16.5px@12px（旧仅12.96），实际 ${one}`);
  const e16 = SMILE.repeat(16);
  const e18 = SMILE.repeat(18);
  assert.ok(estimateChoiceDescriptionWidth(e16, 12) > 263 && estimateChoiceDescriptionWidth(e16, 12) < 267);
  assert.ok(estimateChoiceDescriptionWidth(e18, 12) > 296 && estimateChoiceDescriptionWidth(e18, 12) < 300);
  // 360 窄屏：可用282px（不含按钮）——18个真实296.58px截断→必须展开；16个约264.96px放得下→不得显示。
  assert.equal(descriptionNeedsExpand(e18, { fontSize: 12, compact: true, measuredWidth: 282 }), true, "360px 下 😀×18 已截断必须出按钮");
  assert.equal(descriptionNeedsExpand(e16, { fontSize: 12, compact: true, measuredWidth: 282 }), false, "360px 下 😀×16 放得下不得误报");
  // 320 窄屏：可用242px——16/18 都真实截断必须出按钮。
  assert.equal(descriptionNeedsExpand(e16, { fontSize: 12, compact: true, measuredWidth: 242 }), true, "320px 下 😀×16 必须出按钮");
  assert.equal(descriptionNeedsExpand(e18, { fontSize: 12, compact: true, measuredWidth: 242 }), true, "320px 下 😀×18 必须出按钮");
  // 更宽桌面308.44下 18个约297px可容纳，不误报。
  assert.equal(descriptionNeedsExpand(e18, { fontSize: 12, compact: false, measuredWidth: 308.44 }), false, "桌面308.44可容纳 😀×18 不误报");
});

test("R120 r2 单元 F2: 肤色/变体选择符/keycap 等组合 emoji 同样按1个字素簇计宽，不按码点重复累加", async () => {
  const { estimateChoiceDescriptionWidth } = await load();
  const smile = estimateChoiceDescriptionWidth(SMILE, 12);
  for (const cluster of ["👍🏽", "👩‍💻", "🏳️‍🌈", "☺️", "1️⃣", "❤️"]) {
    const width = estimateChoiceDescriptionWidth(cluster, 12);
    assert.ok(width > 15 && width < 18.5, `${cluster} 应作为一个彩色字素簇约16.5px，实际 ${width}`);
    assert.ok(width < smile + 3.5, `${cluster} 不得按多个 emoji 码点重复累加为 ${width}`);
  }
  assert.equal(estimateChoiceDescriptionWidth(`${SMILE}${SMILE}`, 12), smile * 2, "两个独立彩色 emoji 为两个字素簇");
});

test("R120 r2 单元 F2: ASCII/URL/Windows 路径/小写串窄宽校准——48字小写与常见短URL/路径在桌面兜底与真实308.44px下不再误报，仍远宽于极短文本", async () => {
  const { estimateChoiceDescriptionWidth, descriptionNeedsExpand } = await load();
  const lower48 = "abcdefghijklmnopqrstuvwxyzabcdefghijklmnopqrstuv"; // 48 lowercase
  assert.equal(lower48.length, 48);
  const lowerWidth = estimateChoiceDescriptionWidth(lower48, 12);
  assert.ok(lowerWidth <= 296, `48小写估算应≤旧桌面兜底296（旧0.55em=316.8误报），实际 ${lowerWidth}`);
  assert.equal(descriptionNeedsExpand(lower48, { fontSize: 12, compact: false }), false, "48小写桌面兜底不再误报");
  assert.equal(descriptionNeedsExpand(lower48, { fontSize: 12, compact: false, measuredWidth: 308.44 }), false);

  const shortUrls = [
    "https://example.com/docs/r120",
    "https://github.com/mshuyan-paseo/session-workbench",
  ];
  for (const url of shortUrls) {
    const w = estimateChoiceDescriptionWidth(url, 12);
    assert.ok(w > url.length * 5 && w < url.length * 7.2, `URL 窄字符估算应合理 ${url} -> ${w}`);
    assert.equal(descriptionNeedsExpand(url, { fontSize: 12, compact: false }), false, `短URL桌面不应误报: ${url}`);
    assert.equal(descriptionNeedsExpand(url, { fontSize: 12, compact: false, measuredWidth: 308.44 }), false);
  }
  const winPaths = [
    "C:\\Users\\Dev\\Documents\\r120\\notes.txt",
    "C:\\Program Files\\Session Workbench\\app\\choices",
  ];
  for (const path of winPaths) {
    const w = estimateChoiceDescriptionWidth(path, 12);
    assert.ok(w > path.length * 4 && w < path.length * 7.2, `Windows 路径估算应合理 ${path} -> ${w}`);
    assert.equal(descriptionNeedsExpand(path, { fontSize: 12, compact: false }), false, `短Windows路径桌面不应误报: ${path}`);
    assert.equal(descriptionNeedsExpand(path, { fontSize: 12, compact: false, measuredWidth: 308.44 }), false);
  }
  // 仍然保留正向能力：极短文本不展开；无空格很长的大写/URL 在静态兜底或真实窄宽会需要展开。
  assert.equal(descriptionNeedsExpand("abc", { fontSize: 12, compact: true }), false);
  assert.equal(descriptionNeedsExpand("A".repeat(64), { fontSize: 12, compact: false }), true);
  assert.equal(descriptionNeedsExpand("https://example.com/" + "very-long-path-segment/".repeat(8), { fontSize: 12, compact: true }), true);
  // 显式换行恒展开，不受字素估算校准影响。
  assert.equal(descriptionNeedsExpand(`${FAMILY.repeat(2)}\n次行`, { fontSize: 12, compact: false, measuredWidth: 2000 }), true);
});
