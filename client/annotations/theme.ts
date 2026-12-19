import type { PluginFontSizes, PluginTheme } from '@getpaseo/plugin';

/**
 * A theme font size with a numeric fallback. Hosts before the `fontSize` theme
 * field (and the mobile mock) omit it, so the plugin keeps readable defaults
 * instead of rendering `undefined` sizes.
 */
export function fontSizeOf(
  theme: Pick<PluginTheme, 'fontSize'>,
  size: keyof PluginFontSizes,
  fallback: number,
): number {
  const value = theme.fontSize?.[size];
  return typeof value === 'number' ? value : fallback;
}
