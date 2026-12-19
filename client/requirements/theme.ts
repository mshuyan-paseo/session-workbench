import type { PluginFontSizes, PluginTheme } from "@getpaseo/plugin";

/**
 * 对齐 Paseo v0.21.4 原生「任务 / 子代理」轨道面板（composer/tracks.tsx 的 ComposerTrackRow）
 * 的几何与字号令牌。数值逐项核实自宿主源码：
 *   spacing[1]=4 / spacing[2]=8 / spacing[3]=12、borderRadius.md=6（styles/theme.ts）；
 *   行 minHeight 触屏 44（TOUCH_TARGET，control-sizing.ts）/ 鼠标 32（tracks.tsx trackRow）；
 *   paddingVertical 触屏 8 / 鼠标 4、gap 8、marginHorizontal 4、paddingHorizontal 8（tracks.tsx）；
 *   状态图标 16（task-list-row.tsx）、批量操作图标 14（subagents/track.tsx ROW_ICON_SIZE）。
 * 颜色一律只从官方 PluginTheme["colors"] 取值；插件拿不到 foregroundExtraMuted 与
 * statusDotRunning，按派单以 foregroundMuted + opacity 0.6 与 accent 近似。
 * 样式只使用跨端通用的 React Native 属性。
 */

/** 仅当 theme.fontSize?.[size] 为数字时返回该值，否则返回 fallback：SDK 将 fontSize 声明为可选字段，
 * 宿主未注入或注入非数字时防御性回退，绝不把 undefined/非法值带进样式。
 * fallback 取 v0.21.4 真实默认：native base 15 / sm 13（constants/presentation.ts initialUiBaseFontSize=15，
 * appearance/apply.ts scaleFontSize 按 15/14 等比换算），web/桌面 base 14 / sm 12（styles/theme.ts FONT_SIZE）。 */
export function fontSizeOf(theme: Pick<PluginTheme, "fontSize">, size: keyof PluginFontSizes, fallback: number): number {
  const value = theme.fontSize?.[size];
  return typeof value === "number" ? value : fallback;
}

/** 轨道行几何：与原生 ComposerTrackRow 的 trackRow 同名同值。compact（手机/窄窗）取触屏尺寸。 */
export interface TrackMetrics {
  rowMarginH: number;
  rowPaddingH: number;
  rowPaddingV: number;
  rowMinHeight: number;
  gap: number;
  radius: number;
  statusIcon: number;
  actionIcon: number;
}

export function trackMetrics(compact: boolean): TrackMetrics {
  return {
    rowMarginH: 4,
    rowPaddingH: 8,
    rowPaddingV: compact ? 8 : 4,
    rowMinHeight: compact ? 44 : 32,
    gap: 8,
    radius: 6,
    statusIcon: 16,
    actionIcon: 14,
  };
}

/** 标题行高：原生任务行单行截断不需要行高，本插件标题完整换行，取 fontSize * 1.4 四舍五入
 * （有意的差异，见派单 4.1/4.2）。行高同时用作状态图标首行对齐盒的高度。 */
export function textLineHeight(fontSize: number): number {
  return Math.round(fontSize * 1.4);
}

/** foregroundExtraMuted 的近似不透明度：插件主题未暴露该令牌，用 foregroundMuted + 0.6 近似。 */
export const EXTRA_MUTED_OPACITY = 0.6;
