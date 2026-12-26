import type { PluginTheme } from "@getpaseo/plugin";

/**
 * R166 问答专注页用户气泡纯样式（零 React / 零宿主依赖，Node 单测与真实 RN 渲染共用同一份定义）。
 *
 * 目标：让用户一眼分清“哪句是我说的、哪句是 AI 说的”——
 *  - 用户文本块与卡片操作回执（user_action）统一使用右对齐、收窄、有 1px 清晰边框的聊天气泡；
 *  - 明暗双主题各有一套专属灰蓝底/边框/「我」标签色（不依赖宿主 surface1，旧浅色下与 surface0 几乎无色差）；
 *  - AI 回复保持全宽、无框、透明底的干净 Markdown 排版。
 */

export type QaUserBubbleTone = "light" | "dark";

export interface QaUserBubblePalette {
  tone: QaUserBubbleTone;
  backgroundColor: string;
  borderColor: string;
  labelColor: string;
}

/** 浅色：柔和浅蓝底 + 清晰蓝边框 + 与边框同色系的低饱和蓝灰「我」标签（对气泡底 ≥4.5:1）。 */
const LIGHT_PALETTE: QaUserBubblePalette = Object.freeze({
  tone: "light",
  backgroundColor: "#EFF6FF",
  borderColor: "#BFDBFE",
  labelColor: "#456B9E",
});

/** 暗色：沉稳深灰蓝底 + 清晰蓝灰边框 + 同色系高对比浅蓝灰「我」标签（对气泡底 ≥4.5:1）。 */
const DARK_PALETTE: QaUserBubblePalette = Object.freeze({
  tone: "dark",
  backgroundColor: "#1E293B",
  borderColor: "#3B5A82",
  labelColor: "#93B6E8",
});

export interface QaUserBubbleStyle {
  alignSelf: "flex-end";
  maxWidth: "88%" | "82%";
  backgroundColor: string;
  borderWidth: 1;
  borderColor: string;
  borderRadius: 14;
  borderBottomRightRadius: 4;
  paddingHorizontal: 12;
  paddingVertical: 10;
  gap: 4;
}

export interface QaUserBubbleLabelStyle {
  alignSelf: "flex-start";
  fontSize: 11;
  lineHeight: 15;
  fontWeight: "600";
  color: string;
}

type RgbTriplet = [number, number, number];

function parseColorTriplet(value: unknown): RgbTriplet | null {
  if (typeof value !== "string") return null;
  const s = value.trim();
  let m = /^#([0-9a-f]{6})$/i.exec(s);
  if (m) return [parseInt(m[1]!.slice(0, 2), 16), parseInt(m[1]!.slice(2, 4), 16), parseInt(m[1]!.slice(4, 6), 16)];
  m = /^#([0-9a-f]{3})$/i.exec(s);
  if (m) return [parseInt(m[1]![0]! + m[1]![0]!, 16), parseInt(m[1]![1]! + m[1]![1]!, 16), parseInt(m[1]![2]! + m[1]![2]!, 16)];
  m = /^rgba?\(([^)]+)\)$/i.exec(s);
  if (m) {
    const parts = m[1]!.split(/[,/\s]+/).filter(Boolean).map(Number);
    if (parts.length >= 3 && parts.slice(0, 3).every(Number.isFinite)) return [parts[0]!, parts[1]!, parts[2]!];
  }
  return null;
}

function relativeLuminance(rgb: RgbTriplet): number {
  const channel = (raw: number) => {
    const s = Math.max(0, Math.min(255, raw)) / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * channel(rgb[0]) + 0.7152 * channel(rgb[1]) + 0.0722 * channel(rgb[2]);
}

/**
 * 宿主 PluginTheme 没有显式 dark 标志，以页面底色 surface0 的相对亮度判定（真实宿主浅色 #ffffff / 深色 #181B1A，
 * 测试主题 #000 / #0b0b0c 等同样正确）。无法解析时保守回落浅色。
 */
export function isDarkQaTheme(theme: Pick<PluginTheme, "colors"> | null | undefined): boolean {
  const colors = theme?.colors as unknown as Record<string, unknown> | undefined;
  const base = parseColorTriplet(colors?.surface0) ?? parseColorTriplet(colors?.surface1) ?? parseColorTriplet(colors?.foreground);
  if (!base) return false;
  return relativeLuminance(base) < 0.45;
}

export function resolveQaUserBubblePalette(theme: PluginTheme): QaUserBubblePalette {
  return isDarkQaTheme(theme) ? { ...DARK_PALETTE } : { ...LIGHT_PALETTE };
}

/**
 * 用户文本块与 user_action 回执共用的唯一气泡样式：
 * 右对齐、紧凑 88% / 桌面 82% 收窄、圆角 14（右下小圆角 4 更像聊天气泡）、内边距 12×10、明确 1px 边框。
 */
export function resolveUserBubbleStyle(theme: PluginTheme, compact: boolean): QaUserBubbleStyle {
  const palette = resolveQaUserBubblePalette(theme);
  return {
    alignSelf: "flex-end",
    maxWidth: compact ? "88%" : "82%",
    backgroundColor: palette.backgroundColor,
    borderWidth: 1,
    borderColor: palette.borderColor,
    borderRadius: 14,
    borderBottomRightRadius: 4,
    paddingHorizontal: 12,
    paddingVertical: 10,
    gap: 4,
  };
}

/** 气泡顶部低调「我」角色标签：11px / fontWeight 600 / 与边框同色系的低饱和高对比文字。 */
export function resolveUserBubbleLabelStyle(theme: PluginTheme): QaUserBubbleLabelStyle {
  const palette = resolveQaUserBubblePalette(theme);
  return {
    alignSelf: "flex-start",
    fontSize: 11,
    lineHeight: 15,
    fontWeight: "600",
    color: palette.labelColor,
  };
}
