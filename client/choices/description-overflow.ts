/**
 * R120：待确认卡片选项说明小字（item.description）是否需要「展开 ▸ / 收起 ▾」的纯判定。
 *
 * R120 r2（240-F2 独立审查）校准：
 * - Web 端组件优先用真实 DOM 字体度量（canvas measureText / 同字体只读探针）与未展示按钮时的完整行可用宽度判截断；
 * - 本纯函数用于无 DOM 的静态测高/React Native 非 Web 兜底及确定性分类，按 Grapheme Cluster（Intl.Segmenter）
 *   计宽：ZWJ 家庭序列、区域指示符国旗、肤色/变体选择符/keycap 等组合 emoji 均按 1 个字素簇计宽，
 *   彩色 emoji 约 1.38em（实测 ≈16.48px@12px）。旧实现按码点累加把家庭序列高估 4 倍、国旗高估 2 倍、
 *   普通彩色 emoji 又低估约 21%，会造成双向错判。
 * - 同时校准常见窄 ASCII/URL/路径字符宽，避免对桌面放得下的 48 字小写/短 URL/短路径误报。
 * - 含 \r / \n 始终强制需要展开；空/非字符串不展开。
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
 * - 桌面 296px、移动 240px：仅用于无 DOM 静态测高/原生兜底的保守确定性阈值；
 *   短说明远低于阈值不出现按钮；30 个中文字符约 360px 稳定超过两档阈值。
 * - 真实浏览器/RN-Web 不使用该兜底做首屏最终决定，改由完整行真实宽度+真实字体 intrinsicWidth 判定。
 */
export const DESCRIPTION_FALLBACK_WIDTH = Object.freeze({ desktop: 296, compact: 240 });
/** 彩色 emoji / ZWJ / 国旗字素簇校准宽度系数：Edge system-ui 12px 实测 ≈16.48px，取 1.38em≈16.56px。 */
export const EMOJI_WIDTH_RATIO = 1.38;
const FALLBACK_FONT_SIZE = 12;
const WIDTH_EPSILON_PX = 0.5;

/**
 * R120 r3 W1：仅用于展示的换行归一化（绝不修改调用方原始 schema/payload 字符串）。
 * CRLF（\r\n）与独立 CR（\r）统一为 LF（\n）；已有 LF、空白、emoji/中文保持逐字不变，函数幂等。
 */
export function normalizeChoiceDescriptionNewlines(text: string): string {
  return typeof text === "string" ? text.replace(/\r\n?/g, "\n") : "";
}

function isRegionalIndicator(codePoint: number): boolean {
  return codePoint >= 0x1f1e6 && codePoint <= 0x1f1ff;
}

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

/** 无 Intl.Segmenter 时的安全回退：按码点合并组合符/变体/肤色/ZWJ/区域指示符对。 */
function fallbackGraphemeClusters(text: string): string[] {
  const clusters: string[] = [];
  let current = "";
  let joinNext = false;
  let regionalCount = 0;
  for (const char of text) {
    const cp = char.codePointAt(0) ?? 0;
    const regional = isRegionalIndicator(cp);
    if (current === "") {
      current = char;
      regionalCount = regional ? 1 : 0;
      joinNext = false;
      continue;
    }
    if (joinNext || char === "\u200d") {
      current += char;
      joinNext = char === "\u200d";
      regionalCount = 0;
      continue;
    }
    if (isCombiningOrZeroWidth(cp, char) || cp === 0x20e3) {
      current += char;
      continue;
    }
    if (regional && regionalCount === 1) {
      current += char;
      regionalCount = 0;
      continue;
    }
    clusters.push(current);
    current = char;
    regionalCount = regional ? 1 : 0;
  }
  if (current !== "") clusters.push(current);
  return clusters;
}

/**
 * 按 Unicode Grapheme Cluster 分段（Intl.Segmenter，带安全回退）。导出供单测/适配层复用。
 */
export function segmentChoiceDescriptionGraphemes(text: string): string[] {
  if (typeof text !== "string" || text.length === 0) return [];
  const SegmenterCtor = (Intl as unknown as { Segmenter?: new (locale?: string | string[], options?: { granularity: "grapheme" }) => { segment(input: string): Iterable<{ segment: string }> } }).Segmenter;
  if (typeof SegmenterCtor === "function") {
    try {
      const segmenter = new SegmenterCtor(undefined, { granularity: "grapheme" });
      return Array.from(segmenter.segment(text), entry => String(entry.segment));
    } catch { /* 回退纯码点组合逻辑 */ }
  }
  return fallbackGraphemeClusters(text);
}

function isEmojiCluster(cluster: string): boolean {
  for (const char of cluster) {
    const cp = char.codePointAt(0) ?? 0;
    if (isRegionalIndicator(cp) || cp === 0xfe0f || cp === 0x20e3) return true;
    if ((cp >= 0x1f000 && cp <= 0x1faff)
      || (cp >= 0x2600 && cp <= 0x27bf)
      || (cp >= 0x2b00 && cp <= 0x2bff)
      || cp === 0x231a || cp === 0x231b || cp === 0x23e9 || cp === 0x23ea || (cp >= 0x23f0 && cp <= 0x23fa)) return true;
  }
  return false;
}

function widthRatioOfCodePoint(codePoint: number, char: string): number {
  if (isCombiningOrZeroWidth(codePoint, char)) return 0;
  if (char === "\t") return 1.5;
  if (char === " " || char === "\u00a0" || char === "\u3000") return char === "\u3000" ? 1 : 0.3;
  // ASCII 可打印字符按常见无衬线字体比例宽度校准（实测 system-ui 12px：小写约0.50em、大写约0.62em）。
  if (codePoint >= 0x21 && codePoint <= 0x7e) {
    if ("il.,:;'`|!/\\".includes(char)) return 0.28;
    if ("mwMW@".includes(char)) return 0.82;
    if (codePoint >= 0x30 && codePoint <= 0x39) return 0.56; // 0-9
    if (codePoint >= 0x41 && codePoint <= 0x5a) return 0.62; // A-Z
    if (codePoint >= 0x61 && codePoint <= 0x7a) return 0.5; // a-z
    return 0.46;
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
  if (codePoint >= 0x2100 && codePoint <= 0x23ff) return 1;
  // 其它拉丁扩展/西里尔等按较宽的半角比例。
  return 0.62;
}

/**
 * 确定性估算一段文字在给定字号下的单行视觉宽度（px），按 Grapheme Cluster：
 * - 彩色 emoji / ZWJ / 国旗 / 肤色 / 变体选择符 / keycap 整簇按 EMOJI_WIDTH_RATIO × fontSize 计宽一次；
 * - 普通文本簇按码点比例累加（组合重音/零宽连接符不额外占宽）。
 */
export function estimateChoiceDescriptionWidth(text: string, fontSize: number = FALLBACK_FONT_SIZE): number {
  if (typeof text !== "string" || text.length === 0) return 0;
  const size = Number.isFinite(fontSize) && fontSize > 0 ? fontSize : FALLBACK_FONT_SIZE;
  let total = 0;
  for (const cluster of segmentChoiceDescriptionGraphemes(text)) {
    if (isEmojiCluster(cluster)) {
      total += EMOJI_WIDTH_RATIO * size;
      continue;
    }
    for (const char of cluster) {
      const cp = char.codePointAt(0) ?? 0;
      total += widthRatioOfCodePoint(cp, char) * size;
    }
  }
  return total;
}

/**
 * 判断选项说明小字是否需要提供「展开 ▸ / 收起 ▾」入口（非 Web/静态兜底）。
 * - 任一 \r 或 \n：true（显式多行，即使很短）；
 * - 否则用真实 onLayout 宽度（若为有限正数）或桌面/移动确定性兜底预算，与字素簇视觉宽度估算比较；
 * - 空/非字符串：false。
 * 真实浏览器/RN-Web 的最终判定由组件以未展示按钮时完整行宽度 + 真实字体 intrinsicWidth 给出，不依赖本估算放大反馈。
 */
export function descriptionNeedsExpand(description: string | null | undefined, options: DescriptionOverflowOptions = {}): boolean {
  if (typeof description !== "string" || description.length === 0) return false;
  // W1：换行判断与展示统一采用规范化后的 LF；CRLF/独立 CR 仍等同于显式多行并强制展开。
  if (normalizeChoiceDescriptionNewlines(description).includes("\n")) return true;
  const fontSize = typeof options.fontSize === "number" && Number.isFinite(options.fontSize) && options.fontSize > 0
    ? options.fontSize
    : FALLBACK_FONT_SIZE;
  const measured = options.measuredWidth;
  const hasMeasured = typeof measured === "number" && Number.isFinite(measured) && measured > 0;
  const fallbackBudget = (options.compact === true ? DESCRIPTION_FALLBACK_WIDTH.compact : DESCRIPTION_FALLBACK_WIDTH.desktop) * (fontSize / FALLBACK_FONT_SIZE);
  const budget = hasMeasured ? measured : fallbackBudget;
  return estimateChoiceDescriptionWidth(description, fontSize) > budget + WIDTH_EPSILON_PX;
}
