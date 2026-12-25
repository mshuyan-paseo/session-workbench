/**
 * R120：待确认卡片选项说明小字（item.description）是否需要「展开 ▸ / 收起 ▾」的纯判定。
 *
 * 设计目标（桌面 Web / 移动端 React Native / 静态结构测高三者同一口径、确定可复现）：
 * - 第一优先：说明文本自带换行符（\r / \n）必然不止一行，必须可展开；
 * - 第二优先：使用真实排版回调（Text.onLayout）上报的可用宽度，与确定性视觉宽度估算比较；
 * - 第三优先：静态测高/无 DOM 测量（react-test-renderer、原生首帧尚未 onLayout）没有可信宽度时，
 *   使用与真实紧凑/桌面布局相符的保守兜底阈值（见 DESCRIPTION_FALLBACK_WIDTH），使短说明（“仅 6 个字”）绝不出现多余按钮，
 *   而 30+ 中文字符的长说明稳定提供展开入口；一旦真实宽度上报，分类随真实宽度收敛。
 *
 * 纯函数、无 React Native / DOM 依赖，可由 Node 单测直接验证。
 */
export interface DescriptionOverflowOptions {
  /** 移动端 compact 布局（默认 false=桌面宽布局）。 */
  compact?: boolean;
  /** 说明文字字号；默认 12（与 choice-card 的 sm 一致，宿主可覆盖）。 */
  fontSize?: number;
  /** Text 实际排版可用宽度（像素）；非有限正数视为未测量，回退到确定性兜底阈值。 */
  measuredWidth?: number;
}

/**
 * 无可信实测宽度时的视觉宽度预算（px，12px 字号基准，随 fontSize 等比例缩放）：
 * - 桌面 296px、移动 240px：对应当前待确认弹层/底抽屉内去掉右侧独立展开按钮、复选框与内边距后的单行文字可用宽度；
 *   短说明远低于阈值不出现按钮；30 个中文字符约 360px 稳定超过两档阈值。
 */
export const DESCRIPTION_FALLBACK_WIDTH = Object.freeze({ desktop: 296, compact: 240 });
const FALLBACK_FONT_SIZE = 12;
const WIDTH_EPSILON_PX = 0.5;
/** 单行文本默认 lineHeight（sm+4）；仅注释参考，不参与判定。 */

function isCombiningOrZeroWidth(codePoint: number, char: string): boolean {
  return char === "\u200d"
    || (codePoint >= 0x0300 && codePoint <= 0x036f)
    || (codePoint >= 0x1ab0 && codePoint <= 0x1aff)
    || (codePoint >= 0x1dc0 && codePoint <= 0x1dff)
    || (codePoint >= 0x20d0 && codePoint <= 0x20ff)
    || (codePoint >= 0xfe00 && codePoint <= 0xfe0f)
    || (codePoint >= 0xfe20 && codePoint <= 0xfe2f)
    || (codePoint >= 0x200b && codePoint <= 0x200f)
    || (codePoint >= 0x202a && codePoint <= 0x202e)
    || (codePoint >= 0x2060 && codePoint <= 0x206f)
    || codePoint === 0xfeff
    || (codePoint >= 0x1f3fb && codePoint <= 0x1f3ff);
}

function widthRatioOfCodePoint(codePoint: number, char: string): number {
  if (isCombiningOrZeroWidth(codePoint, char)) return 0;
  if (char === "\t") return 1.5;
  if (char === " " || char === "\u00a0" || char === "\u3000") return char === "\u3000" ? 1 : 0.33;
  // ASCII 可打印字符按常见无衬线字体比例宽度；不依赖具体宿主字体文件。
  if (codePoint >= 0x21 && codePoint <= 0x7e) {
    if ("il.,:;'`|!".includes(char)) return 0.28;
    if ("mwMW@".includes(char)) return 0.86;
    if (codePoint >= 0x30 && codePoint <= 0x39) return 0.58; // 0-9
    if (codePoint >= 0x41 && codePoint <= 0x5a) return 0.67; // A-Z
    if (codePoint >= 0x61 && codePoint <= 0x7a) return 0.55; // a-z
    return 0.5;
  }
  // 中日韩表意文字、假名、谚文、全角标点/字母与兼容表意文字：等宽全角 1em。
  if ((codePoint >= 0x1100 && codePoint <= 0x115f)
    || (codePoint >= 0x2e80 && codePoint <= 0xa4cf)
    || (codePoint >= 0xac00 && codePoint <= 0xd7a3)
    || (codePoint >= 0xf900 && codePoint <= 0xfaff)
    || (codePoint >= 0xfe30 && codePoint <= 0xfe6f)
    || (codePoint >= 0xff00 && codePoint <= 0xff60)
    || (codePoint >= 0xffe0 && codePoint <= 0xffe6)
    || (codePoint >= 0x20000 && codePoint <= 0x3fffd)) return 1;
  // 常见 emoji / 符号按略宽于半角的全角占位，避免长表情串漏判。
  if ((codePoint >= 0x1f000 && codePoint <= 0x1faff) || (codePoint >= 0x2600 && codePoint <= 0x27bf)) return 1.08;
  if (codePoint >= 0x2100 && codePoint <= 0x23ff) return 1;
  // 其它拉丁扩展/西里尔等按较宽的半角比例。
  return 0.62;
}

/**
 * 确定性估算一段文字在给定字号下的单行视觉宽度（px）。
 * 纯函数、无平台 API、对相同输入始终返回同一数值；不是替代字体引擎，而是无 DOM/静态测高时的保守兜底。
 */
export function estimateChoiceDescriptionWidth(text: string, fontSize: number = FALLBACK_FONT_SIZE): number {
  if (typeof text !== "string" || text.length === 0) return 0;
  const size = Number.isFinite(fontSize) && fontSize > 0 ? fontSize : FALLBACK_FONT_SIZE;
  let total = 0;
  for (const char of text) {
    const cp = char.codePointAt(0) ?? 0;
    total += widthRatioOfCodePoint(cp, char) * size;
  }
  return total;
}

/**
 * 判断选项说明小字是否需要提供「展开 ▸ / 收起 ▾」入口。
 * - 任一 \r 或 \n：true（显式多行，即使很短）；
 * - 否则用真实 onLayout 宽度（若为有限正数）或桌面/移动确定性兜底预算，与视觉宽度估算比较；
 * - 空/非字符串：false。
 */
export function descriptionNeedsExpand(description: string | null | undefined, options: DescriptionOverflowOptions = {}): boolean {
  if (typeof description !== "string" || description.length === 0) return false;
  if (/[\r\n]/.test(description)) return true;
  const fontSize = typeof options.fontSize === "number" && Number.isFinite(options.fontSize) && options.fontSize > 0
    ? options.fontSize
    : FALLBACK_FONT_SIZE;
  const measured = options.measuredWidth;
  const hasMeasured = typeof measured === "number" && Number.isFinite(measured) && measured > 0;
  const fallbackBudget = (options.compact === true ? DESCRIPTION_FALLBACK_WIDTH.compact : DESCRIPTION_FALLBACK_WIDTH.desktop) * (fontSize / FALLBACK_FONT_SIZE);
  const budget = hasMeasured ? measured : fallbackBudget;
  return estimateChoiceDescriptionWidth(description, fontSize) > budget + WIDTH_EPSILON_PX;
}
