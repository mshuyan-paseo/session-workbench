import { useCallback, useEffect, useRef, useState } from "react";
import * as ReactNative from "react-native";
import { Pressable, ScrollView, Text, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { QA_IMAGE_MAX_SIZE_LABEL } from "../../shared/qa-contract.ts";
import { pinQaImageKey, pinQaImageUri, unpinQaImageKey, unpinQaImageUri } from "./qa-image.tsx";
import { subscribeQaKeydown } from "./web.ts";

/**
 * R174 模块 5：问答大图灯箱。
 *
 * - 手机原生 App（ios/android，含紧凑模式）：与桌面同样常驻 − / 百分比（点击重置）/ ＋ 缩放栏
 *   （每个按钮 ≥44px、底部安全留白、浅深色文字 ≥4.5:1），点一下 ＋ 必定从 100% 实际放大；
 *   根与图片舞台不再包整屏 Pressable，1x 不挂 capture responder、双指手势绝不抢原生 ScrollView 捏合；
 *   双击 1x ↔ 2.5x、放大后单指拖拽平移，平移边界随缩放比例钳制；右上角始终有 ≥44px 关闭按钮。
 * - Web / 桌面：滚轮缩放（1x–4x 钳制）、− / 百分比（点击重置）/ ＋ 工具栏、放大后鼠标拖拽平移、
 *   Esc 关闭。滚轮与 Esc 同时挂全局监听（DOM API 只经 web.ts / globalThis 访问，原生不引用）。
 *
 * Blob URL / 缓存条目生命周期严格跟随灯箱挂载：有精确 cacheKey 时优先按条目 key pin（R251 r2 F-02，
 * 避免原生同字节 data: URI 整组豁免撑破缓存硬上界），否则回退 pinQaImageUri(uri)；关闭或卸载立即且只 unpin 一次；
 * 切换 uri/cacheKey 时先释放旧引用再钉住新引用。父组件不要再自行 pin，否则会重复计数。
 *
 * 零第三方依赖：仅 React、React Native、宿主类型与仓库内 qa-image.tsx / web.ts。
 */

export const QA_IMAGE_MIN_ZOOM = 1;
export const QA_IMAGE_MAX_ZOOM = 4;
export const QA_IMAGE_DOUBLE_TAP_ZOOM = 2.5;
export const QA_IMAGE_ZOOM_STEP = 0.25;
export const QA_IMAGE_DOUBLE_TAP_WINDOW_MS = 300;
/** R255 r255 supplement: any JS zoom above normal by more than 0.001 is strictly zoomed. */
export const QA_IMAGE_ZOOMED_JS_EPSILON = 0.001;
/** Native pinch zoomScale must be strictly above 1.01 to count as zoomed; <=1.01 is normal size. */
export const QA_IMAGE_NATIVE_ZOOMED_THRESHOLD = 1.01;
/** 手机原生紧凑控制栏距底部的安全留白（覆盖 iPhone Home Indicator 34pt）。 */
export const QA_IMAGE_NATIVE_COMPACT_BOTTOM_INSET = 34;
/**
 * R249 顶部安全区：iPhone 灵动岛约 59pt、刘海 47pt、经典 20pt，原生 iOS 宿主未给出 layout 时必须
 * 以 62pt（59+3pt 余量）兜底，绝不可回落到 0 让 44×44 关闭按钮顶进状态栏/电量图标。
 */
export const QA_IMAGE_NATIVE_IOS_TOP_INSET_FALLBACK = 62;
/** 原生 Android 宿主既无 layout 也无 StatusBar.currentHeight 时的状态栏兜底高度。 */
export const QA_IMAGE_NATIVE_ANDROID_TOP_INSET_FALLBACK = 36;
/** 任何来源的顶部安全区结果都钳制在该上限内，避免异常宿主值把关闭按钮推出屏幕。 */
export const QA_IMAGE_MAX_TOP_SAFE_AREA_INSET = 120;
/** R251 横滑切图：最小水平位移（px）与相对纵向位移的方向阈值倍数。 */
export const LIGHTBOX_SWIPE_MIN_DX = 48;
export const LIGHTBOX_SWIPE_DIRECTION_RATIO = 1.4;
/** Web responder 在 1x 多图模式下开始接管横滑的最小水平位移，避免抢走普通点击/双击。 */
const LIGHTBOX_SWIPE_CLAIM_DX = 12;
/** 每 100px（一个普通滚轮刻度）的缩放增量。 */
const WHEEL_ZOOM_PER_100_PX = 0.25;
const WHEEL_LINE_PX = 33;
const WHEEL_PAGE_PX = 400;
/** 指针必须移动超过该阈值才从 Pressable 接管为拖拽，避免放大后双击复位被微小抖动误判为平移。 */
const DRAG_CLAIM_THRESHOLD_PX = 4;
/** 拖拽结束后的短时间内忽略合成 touchEnd，避免平移被误判成双击。 */
const NATIVE_TAP_SUPPRESS_AFTER_DRAG_MS = 350;
/** R255：原生 1x 跟手横滑首尾越界方向的阻尼系数。 */
const LIGHTBOX_SWIPE_EDGE_DAMPING = 0.3;
/** R255 r2：Web 三槽轨道整页滑出/滑入与未达阈值回弹动画时长（ms）。 */
export const LIGHTBOX_WEB_SLIDE_MS = 220;
export const LIGHTBOX_WEB_SPRING_BACK_MS = 200;
/** R255 r2：苹果相册式整页滑动曲线 cubic-bezier(0.22, 1, 0.36, 1)。 */
export const LIGHTBOX_WEB_SLIDE_BEZIER = [0.22, 1, 0.36, 1] as const;

function cubicBezierSample(u: number, p1: number, p2: number): number {
  const inv = 1 - u;
  return 3 * inv * inv * u * p1 + 3 * inv * u * u * p2 + u * u * u;
}

/** 给定 x 进度 t∈[0,1]，解 cubic-bezier(x1,y1,x2,y2) 得到 y 进度（二分参数 u，24 步足够 UI 动画）。 */
export function cubicBezierProgress(t: number, x1: number, y1: number, x2: number, y2: number): number {
  if (!Number.isFinite(t) || t <= 0) return 0;
  if (t >= 1) return 1;
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 24; i += 1) {
    const mid = (lo + hi) / 2;
    if (cubicBezierSample(mid, x1, x2) < t) lo = mid; else hi = mid;
  }
  return cubicBezierSample((lo + hi) / 2, y1, y2);
}

const LIGHTBOX_WEB_SLIDE_EASE = (t: number): number =>
  cubicBezierProgress(t, LIGHTBOX_WEB_SLIDE_BEZIER[0], LIGHTBOX_WEB_SLIDE_BEZIER[1], LIGHTBOX_WEB_SLIDE_BEZIER[2], LIGHTBOX_WEB_SLIDE_BEZIER[3]);
const LIGHTBOX_WEB_SPRING_BACK_EASE = (t: number): number => 1 - Math.pow(1 - t, 3);

function swipeOffsetFor(dx: number, nav: { multiMode: boolean; index: number; total: number }): number {
  if (!Number.isFinite(dx) || !nav.multiMode) return 0;
  if (dx < 0 && nav.index >= nav.total - 1) return dx * LIGHTBOX_SWIPE_EDGE_DAMPING;
  if (dx > 0 && nav.index <= 0) return dx * LIGHTBOX_SWIPE_EDGE_DAMPING;
  return dx;
}

/** 把任意数值钳制到 [1, 4]；NaN 回落到最小缩放，±Infinity 落到对应边界。 */
export function clampZoom(value: number): number {
  if (Number.isNaN(value)) return QA_IMAGE_MIN_ZOOM;
  if (value <= QA_IMAGE_MIN_ZOOM) return QA_IMAGE_MIN_ZOOM;
  if (value >= QA_IMAGE_MAX_ZOOM) return QA_IMAGE_MAX_ZOOM;
  return Math.round(value * 10000) / 10000;
}

/** 工具栏 −/＋：在当前缩放上加减 delta（默认一步 25%），并钳制到 1x–4x。 */
export function stepZoom(current: number, delta: number): number {
  const base = clampZoom(current);
  if (!Number.isFinite(delta)) return base;
  return clampZoom(base + delta);
}

/**
 * 滚轮：向上滚（deltaY < 0）放大、向下滚缩小；deltaMode 0/1/2 分别按像素/行/页归一化。
 * 结果始终在 [1, 4] 内；deltaY 为 0/非有限时保持原缩放。
 */
export function nextWheelZoom(current: number, deltaY: number, deltaMode = 0): number {
  const base = clampZoom(current);
  if (!Number.isFinite(deltaY) || deltaY === 0) return base;
  const unit = deltaMode === 1 ? WHEEL_LINE_PX : deltaMode === 2 ? WHEEL_PAGE_PX : 1;
  return clampZoom(base + (-deltaY * unit * WHEEL_ZOOM_PER_100_PX) / 100);
}

/** 双击：默认 1x → 2.5x；任意已放大状态 → 1x。 */
export function toggleDoubleTapZoom(current: number): number {
  return clampZoom(current) > QA_IMAGE_MIN_ZOOM ? QA_IMAGE_MIN_ZOOM : QA_IMAGE_DOUBLE_TAP_ZOOM;
}

/** 无障碍百分比展示：四舍五入到整数百分比，范围恒为 100%–400%。 */
export function formatZoomPercent(zoom: number): string {
  return `${Math.round(clampZoom(zoom) * 100)}%`;
}

export interface QaImageLightboxTopInsetInput {
  /** 仅 ios/android 视为原生；Web/桌面/未知平台恒为 0。 */
  platform?: string | null;
  /** 宿主显式给出的顶部安全区（如 Paseo layout 映射值）；有限非负数优先，0 合法。 */
  safeAreaTop?: number;
  /** 宿主 layout 对象：安全提取 layout.safeAreaInsets?.top ?? layout.insets?.top。 */
  layout?: unknown;
  /** Android 状态栏高度；仅 undefined 缺省时读取 ReactNative.StatusBar.currentHeight，显式 null/非法值绝不穿透宿主默认值。 */
  statusBarHeight?: number | null;
}

function finiteNonNegativeInset(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function clampTopSafeAreaInset(value: number): number {
  if (value <= 0) return 0;
  if (value >= QA_IMAGE_MAX_TOP_SAFE_AREA_INSET) return QA_IMAGE_MAX_TOP_SAFE_AREA_INSET;
  return value;
}

function readNativeStatusBarHeight(): unknown {
  try {
    return (ReactNative as any)?.StatusBar?.currentHeight;
  } catch {
    return undefined;
  }
}

/**
 * 从宿主 layout 安全提取顶部安全区：`layout.safeAreaInsets?.top ?? layout.insets?.top`。
 * 仅接受有限 number 且 >= 0，结果钳制 [0, QA_IMAGE_MAX_TOP_SAFE_AREA_INSET]；其余（缺失、0 以下、
 * NaN/Infinity、字符串、异常 getter/Proxy）一律返回 null，绝不抛错污染渲染。
 */
export function extractLayoutSafeAreaTop(layout: unknown): number | null {
  try {
    if (!layout || typeof layout !== "object") return null;
    const source = layout as { safeAreaInsets?: { top?: unknown }; insets?: { top?: unknown } };
    const raw = source.safeAreaInsets?.top ?? source.insets?.top;
    const value = finiteNonNegativeInset(raw);
    return value === null ? null : clampTopSafeAreaInset(value);
  } catch {
    return null;
  }
}

/**
 * 灯箱顶部安全区解析（纯函数）：
 * - Web/桌面/未知平台恒 0，保持原样零回归；
 * - 原生 iOS：显式有限 safeAreaTop>=0 > layout 正安全区 > 62pt 兜底（layout 缺失/0/异常绝不回落 0）；
 * - 原生 Android：显式有限 safeAreaTop>=0 > layout 正安全区 > 正数有限 statusBarHeight（仅 undefined
 *   缺省读取 ReactNative.StatusBar.currentHeight；显式 null/非正数/非法值不穿透宿主默认值）> 36pt 兜底。
 *   所有结果钳制 [0,120]。
 */
export function resolveLightboxTopInset({ platform, safeAreaTop, layout, statusBarHeight }: QaImageLightboxTopInsetInput): number {
  const platformName = typeof platform === "string" ? platform.toLowerCase() : "";
  if (platformName !== "ios" && platformName !== "android") return 0;
  const explicit = finiteNonNegativeInset(safeAreaTop);
  if (explicit !== null) return clampTopSafeAreaInset(explicit);
  const fromLayout = extractLayoutSafeAreaTop(layout);
  if (fromLayout !== null && fromLayout > 0) return fromLayout;
  if (platformName === "ios") return QA_IMAGE_NATIVE_IOS_TOP_INSET_FALLBACK;
  // R249 r2 F1：只有真正缺省（undefined）才回读宿主 StatusBar.currentHeight；显式 null 属调用方给出的非法值，
  // 绝不穿透到宿主默认高度，否则会在 Android 上把 44pt/更高状态栏误当安全区使用。
  const rawStatusBarHeight = statusBarHeight === undefined ? readNativeStatusBarHeight() : statusBarHeight;
  if (typeof rawStatusBarHeight === "number" && Number.isFinite(rawStatusBarHeight) && rawStatusBarHeight > 0) {
    return clampTopSafeAreaInset(rawStatusBarHeight);
  }
  return QA_IMAGE_NATIVE_ANDROID_TOP_INSET_FALLBACK;
}

export interface QaImageLightboxCloseTopInput extends QaImageLightboxTopInsetInput {
  compact?: boolean;
}

/** 右上角关闭按钮 top = 顶部安全区 +（紧凑 12 / 常规 18）。 */
export function resolveLightboxCloseTop(input: QaImageLightboxCloseTopInput): number {
  return resolveLightboxTopInset(input) + (input.compact ? 12 : 18);
}

export interface LightboxSwipeInput {
  dx: number;
  dy: number;
  zoom: number;
  multiTouch?: boolean;
  currentIndex: number;
  totalCount: number;
}

/**
 * R251 纯函数手势判定器：仅 1x（zoom <= 1）且非多指时允许横滑切图。
 * 方向符合手机相册（列表旧→新）：右滑 dx>0 上一张(-1)，左滑 dx<0 下一张(+1)。
 * 阈值 |dx| >= 48 且 |dx| >= |dy| * 1.4（用精确的 5/7 整数倍比较避免 1.4 浮点边界误差）；
 * 放大、多指、纵向为主、位移不足、非法数值或首尾边界一律返回 0。
 */
export function resolveLightboxSwipeDelta(input: LightboxSwipeInput): -1 | 0 | 1 {
  if (!input || input.multiTouch === true) return 0;
  const { dx, dy, zoom, currentIndex, totalCount } = input;
  if (!Number.isFinite(zoom) || zoom > QA_IMAGE_MIN_ZOOM) return 0;
  if (!Number.isFinite(dx) || !Number.isFinite(dy)) return 0;
  if (!Number.isInteger(totalCount) || totalCount < 2) return 0;
  if (!Number.isInteger(currentIndex) || currentIndex < 0 || currentIndex >= totalCount) return 0;
  const absDx = Math.abs(dx);
  const absDy = Math.abs(dy);
  if (absDx < LIGHTBOX_SWIPE_MIN_DX) return 0;
  if (absDx * 5 < absDy * 7) return 0;
  if (dx > 0) return currentIndex > 0 ? -1 : 0;
  if (dx < 0) return currentIndex < totalCount - 1 ? 1 : 0;
  return 0;
}

const LIGHTBOX_ERROR_LABELS: Record<string, string> = {
  TOO_LARGE: `图片过大，无法预览（单张上限 ${QA_IMAGE_MAX_SIZE_LABEL}）`,
  UNSUPPORTED: "不支持的图片格式",
  NOT_ALLOWED: "图片不可访问",
  NOT_FOUND: "图片不存在或已被删除",
};

/** R251 失败态统一中文文案（四类封闭错误码及未知兜底），绝不回显路径或堆栈。 */
export function lightboxErrorMessage(code: string | null | undefined): string {
  return LIGHTBOX_ERROR_LABELS[code ?? ""] ?? "图片加载失败，请稍后重试";
}

export interface QaImagePan {
  x: number;
  y: number;
}

export interface QaImageViewport {
  width: number;
  height: number;
}

/**
 * 放大后的平移边界：缩放比例 z 下全屏舞台相对视口的四边溢出各为 size*(z-1)/2，
 * 平移钳制到该范围既能看到四边边缘细节，又不会把图片整张拖出屏幕留白。
 * 视口尚未测量（0/未知，如结构测试替身）时保持原平移，不做臆测钳制。
 */
export function clampPanForZoom(pan: QaImagePan, zoom: number, viewport?: QaImageViewport | null): QaImagePan {
  const z = clampZoom(zoom);
  if (z <= QA_IMAGE_MIN_ZOOM) return { x: 0, y: 0 };
  const x = Number.isFinite(pan?.x) ? pan.x : 0;
  const y = Number.isFinite(pan?.y) ? pan.y : 0;
  const width = Number(viewport?.width);
  const height = Number(viewport?.height);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return { x, y };
  const maxX = (width * (z - 1)) / 2;
  const maxY = (height * (z - 1)) / 2;
  return {
    x: Math.max(-maxX, Math.min(maxX, x)),
    y: Math.max(-maxY, Math.min(maxY, y)),
  };
}

// 与 qa-image.tsx 相同：宿主/结构替身未提供 Image 时降级为可读占位，绝不因缺导出崩溃。
let RNImage: any;
try { RNImage = (ReactNative as any)?.Image; } catch { RNImage = undefined; }
let rnUseWindowDimensions: any;
try { rnUseWindowDimensions = (ReactNative as any)?.useWindowDimensions; } catch { rnUseWindowDimensions = undefined; }
const useWindowDims: () => { width?: number; height?: number } =
  typeof rnUseWindowDimensions === "function" ? rnUseWindowDimensions : () => ({ width: 390, height: 844 });

function asDomEvent(event: any): object | null {
  if (!event || typeof event !== "object") return null;
  const candidate = event.nativeEvent && typeof event.nativeEvent === "object" ? event.nativeEvent : event;
  try {
    if (typeof Event !== "undefined" && candidate instanceof Event) return candidate;
  } catch { /* 非 DOM 环境 */ }
  return null;
}

function firstFinite(values: unknown[]): number {
  for (const value of values) {
    const n = typeof value === "number" ? value : Number(value);
    if (Number.isFinite(n)) return n;
  }
  return 0;
}

function pointOf(event: any): { x: number; y: number } {
  const native = event?.nativeEvent && typeof event.nativeEvent === "object" ? event.nativeEvent : (event ?? {});
  const touch = native?.touches?.[0] ?? native?.changedTouches?.[0] ?? event?.touches?.[0] ?? event?.changedTouches?.[0];
  const source = touch && typeof touch === "object" ? touch : native;
  return {
    x: firstFinite([source?.pageX, source?.clientX, source?.screenX, native?.pageX, native?.clientX, event?.pageX, event?.clientX]),
    y: firstFinite([source?.pageY, source?.clientY, source?.screenY, native?.pageY, native?.clientY, event?.pageY, event?.clientY]),
  };
}

function touchCountOf(event: any): number {
  const native = event?.nativeEvent && typeof event.nativeEvent === "object" ? event.nativeEvent : (event ?? {});
  const lists = [native?.touches, native?.changedTouches, event?.touches, event?.changedTouches];
  let max = 0;
  for (const list of lists) {
    if (Array.isArray(list)) max = Math.max(max, list.length);
    else if (list && typeof list.length === "number") max = Math.max(max, list.length);
  }
  return max;
}

function isEscapeKey(event: any): boolean {
  const key = event?.key ?? event?.nativeEvent?.key;
  return key === "Escape" || key === "Esc" || event?.keyCode === 27 || event?.nativeEvent?.keyCode === 27;
}

export interface QaImageLightboxProps {
  uri: string;
  alt?: string;
  fileName?: string;
  theme: PluginTheme;
  compact?: boolean;
  onClose: () => void;
  /** R249 宿主 layout（可含 safeAreaInsets/insets）；透传给纯函数避让顶部状态栏。 */
  layout?: unknown;
  /** R249 宿主显式映射的顶部安全区（pt）；有限非负数优先于 layout。 */
  safeAreaTop?: number;
  /** 仅测试注入；默认读取 ReactNative.Platform.OS（web 为 Web/桌面，ios/android 为原生）。 */
  platform?: string | null;
  /** R251 多图相册：总张数；仅当 totalCount > 1 且提供 onNavigate 时启用多图导航 UI。 */
  totalCount?: number;
  /** R251 当前索引（0 起始，旧→新顺序）。 */
  currentIndex?: number;
  /** R251 切换请求：-1 上一张（更早历史图），+1 下一张（更新图）。 */
  onNavigate?: (delta: -1 | 1) => void;
  /** R251 历史图读取中：显示干净加载占位，空 uri 不 pin。 */
  loading?: boolean;
  /** R251 读取失败中文提示；始终保留关闭与继续左右切换能力。 */
  errorMessage?: string | null;
  /** R251 轻来源提示（如「AI 附图」/「我的图片」）。 */
  sourceHint?: string;
  /** R251 r2 F-02：当前展示图在有限缓存中的精确条目 key；提供时优先按 key 硬钉住，不再整组豁免同 data: URI。 */
  cacheKey?: string;
  /** R255 r2：相邻图 URI（来自同一有限缓存 ±1 预载的只读快照；undefined/null 表示相邻槽仍在轻量加载）。 */
  prevUri?: string | null;
  nextUri?: string | null;
  prevAlt?: string;
  nextAlt?: string;
  /** R256 / REQ-124: optional bottom filmstrip entries (gallery-index order). */
  filmstripItems?: readonly QaImageFilmstripItem[];
  onSelectIndex?: (index: number) => void;
}

export interface QaImageFilmstripItem {
  key: string;
  /** Full gallery index used for selection, current highlight and testID. */
  index: number;
  alt: string;
  fileName?: string;
  /** Cached thumbnail/full URI if already available; null/undefined shows a lightweight numbered card. */
  uri?: string | null;
}

interface PinToken {
  uri: string;
  cacheKey: string | null;
  pinned: boolean;
  active: boolean;
}

function releasePinToken(token: PinToken): void {
  if (!token.pinned) return;
  token.pinned = false;
  if (token.cacheKey) unpinQaImageKey(token.cacheKey);
  else if (token.uri) unpinQaImageUri(token.uri);
}

export function QaImageLightbox({
  uri, alt, fileName, theme, compact, onClose, platform, layout, safeAreaTop,
  totalCount, currentIndex, onNavigate, loading, errorMessage, sourceHint, cacheKey,
  prevUri, nextUri, prevAlt, nextAlt, filmstripItems, onSelectIndex,
}: QaImageLightboxProps) {
  const c = theme.colors;
  const sm = theme.fontSize?.sm ?? 12;
  const base = theme.fontSize?.base ?? 14;
  const rawPlatform = platform !== undefined && platform !== null
    ? platform
    : ((ReactNative as any)?.Platform?.OS as string | undefined);
  const platformName = typeof rawPlatform === "string" ? rawPlatform.toLowerCase() : "web";
  const nativeMode = platformName === "ios" || platformName === "android";
  // R249：右上角关闭按钮与内容区顶部留白共用同一安全区解析，Web/桌面仍为 0。
  const closeTop = resolveLightboxCloseTop({ platform: platformName, safeAreaTop, layout, compact });
  // R251 多图模式判定：仅 totalCount>1 且提供 onNavigate 时启用；否则保持完全单图 UI。
  const hasMultiNavigation = typeof onNavigate === "function"
    && typeof totalCount === "number" && Number.isInteger(totalCount) && totalCount > 1;
  const safeTotalCount = hasMultiNavigation ? totalCount! : 0;
  const hasValidIndex = typeof currentIndex === "number" && Number.isInteger(currentIndex);
  const multiMode = hasMultiNavigation && hasValidIndex;
  const safeCurrentIndex = multiMode ? Math.max(0, Math.min(safeTotalCount - 1, currentIndex!)) : 0;
  const canGoPrev = multiMode && safeCurrentIndex > 0;
  const canGoNext = multiMode && safeCurrentIndex < safeTotalCount - 1;
  // R255 r2：原生分页器槽位仅按存在性排页（既有上一张又有下一张为 3 页，边界 2 页）；Web 始终渲染三槽轨道。
  const pagerHasPrev = canGoPrev;
  const pagerHasNext = canGoNext;
  const pagerPageCount = (pagerHasPrev ? 1 : 0) + 1 + (pagerHasNext ? 1 : 0);
  const currentPageIndex = pagerHasPrev ? 1 : 0;
  const windowDims = useWindowDims();
  const windowWidthRaw = Number((windowDims as any)?.width);
  const fallbackWindowWidth = Number.isFinite(windowWidthRaw) && windowWidthRaw > 0 ? windowWidthRaw : 390;
  const [measuredPageWidth, setMeasuredPageWidth] = useState<number>(0);
  const webHorizontalPadding = compact ? 12 : (multiMode ? 80 : 24);
  const fallbackPageWidth = nativeMode ? fallbackWindowWidth : Math.max(1, fallbackWindowWidth - 2 * webHorizontalPadding);
  const pageWidth = measuredPageWidth > 0 ? measuredPageWidth : fallbackPageWidth;
  const onNavigateRef = useRef(onNavigate);
  onNavigateRef.current = onNavigate;
  const navStateRef = useRef({ multiMode, index: safeCurrentIndex, total: safeTotalCount });
  navStateRef.current = { multiMode, index: safeCurrentIndex, total: safeTotalCount };
  const lastTapAtRef = useRef<number | null>(null);
  const navigateBy = useCallback((delta: -1 | 1) => {
    const nav = navStateRef.current;
    if (!nav.multiMode) return;
    if (delta === -1 && nav.index <= 0) return;
    if (delta === 1 && nav.index >= nav.total - 1) return;
    lastTapAtRef.current = null;
    // MF-05: advance the ref synchronously so a second rapid click/gesture in the same tick sees the committed page.
    navStateRef.current = { ...nav, index: nav.index + delta };
    onNavigateRef.current?.(delta);
  }, []);

  const [zoom, setZoomState] = useState<number>(QA_IMAGE_MIN_ZOOM);
  const zoomRef = useRef<number>(QA_IMAGE_MIN_ZOOM);
  const [pan, setPanState] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const panRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  const viewportRef = useRef<QaImageViewport>({ width: 0, height: 0 });
  // R255：原生捏合缩放由 UIScrollView 原生驱动，onScroll 的 zoomScale 同步到 ref + state；
  // 1x 多图横滑与放大态判定同时参考 JS zoom 与原生 zoomScale，切图/重置时归 1。
  const nativeZoomScaleRef = useRef<number>(1);
  const [nativeZoomScale, setNativeZoomScale] = useState<number>(1);
  // R255 supplement: explicit reset token remounts the native inner zoom ScrollView so iOS UIScrollView zoomScale truly returns to 1.0.
  const [innerZoomResetKey, setInnerZoomResetKey] = useState<number>(0);
  const filmstripRef = useRef<any>(null);
  const [filmstripViewportWidth, setFilmstripViewportWidth] = useState<number>(0);
  const [swipeOffsetX, setSwipeOffsetX] = useState<number>(0);
  const swipeOffsetRef = useRef<number>(0);
  const responderHandledSwipeRef = useRef(false);
  const webAnimationRafRef = useRef<any>(null);
  const webAnimationTokenRef = useRef(0);
  const pendingWebNavRef = useRef<-1 | 1 | null>(null);
  // R256 r4 / R3-M1: one-shot target-index credential authorizing ONLY a resetKey handoff caused by flushPendingWebNav.
  const preserveNextWebResetTargetIndexRef = useRef<number | null>(null);
  const pagerRef = useRef<any>(null);
  const suppressPagerCommitRef = useRef(false);
  // MF-07: gesture-level latch; set only when a zero-velocity drag-end committed, consumed by its trailing momentumEnd.
  const committedDragEndRef = useRef(false);
  const pagerButtonPendingRef = useRef<{ delta: -1 | 1; token: number; timer: any } | null>(null);
  const pagerTokenRef = useRef(0);
  const pagerLastCenterKeyRef = useRef<string | null>(null);

  const isZoomedNow = useCallback((): boolean =>
    zoomRef.current > QA_IMAGE_MIN_ZOOM + QA_IMAGE_ZOOMED_JS_EPSILON
    || nativeZoomScaleRef.current > QA_IMAGE_NATIVE_ZOOMED_THRESHOLD, []);
  const resetNativeZoomTracking = useCallback(() => {
    nativeZoomScaleRef.current = 1;
    setNativeZoomScale(1);
  }, []);
  const handleNativeScroll = useCallback((event: any) => {
    const raw = event?.nativeEvent?.zoomScale;
    if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return;
    nativeZoomScaleRef.current = raw;
    // Only a threshold crossing needs a React update (outer pager scrollEnabled / inner bounces).
    setNativeZoomScale(prev => {
      const wasZoomed = prev > QA_IMAGE_NATIVE_ZOOMED_THRESHOLD;
      const nowZoomed = raw > QA_IMAGE_NATIVE_ZOOMED_THRESHOLD;
      return wasZoomed === nowZoomed ? prev : raw;
    });
  }, []);
  const setTrackOffset = useCallback((value: number) => {
    const next = Number.isFinite(value) ? value : 0;
    swipeOffsetRef.current = next;
    setSwipeOffsetX(next);
  }, []);
  const cancelWebAnimation = useCallback(() => {
    webAnimationTokenRef.current += 1;
    if (webAnimationRafRef.current !== null) {
      try {
        const g: any = globalThis as any;
        const cancel = typeof g.cancelAnimationFrame === "function" ? g.cancelAnimationFrame : g.window?.cancelAnimationFrame;
        if (typeof cancel === "function") cancel.call(g.window ?? g, webAnimationRafRef.current);
      } catch { /* ignore */ }
      webAnimationRafRef.current = null;
    }
  }, []);
  /**
   * MF-05: a Web slide's navigation intent is independent from its 220ms visual rAF.
   * Any new navigation or new drag first commits an in-flight delta synchronously, then cancels the old animation.
   */
  const flushPendingWebNav = useCallback((): boolean => {
    const delta = pendingWebNavRef.current;
    if (delta === null) return false;
    pendingWebNavRef.current = null;
    lastTapAtRef.current = null;
    const indexBeforeFlush = navStateRef.current.index;
    navigateBy(delta);
    // navigateBy optimistically advances navStateRef.current.index synchronously. Only a real synchronous handoff advance
    // issues the one-shot credential for the very next resetKey effect; natural animation completion never writes it.
    if (navStateRef.current.index !== indexBeforeFlush) preserveNextWebResetTargetIndexRef.current = navStateRef.current.index;
    setTrackOffset(0);
    cancelWebAnimation();
    return true;
  }, [navigateBy, setTrackOffset, cancelWebAnimation]);
  const startWebTrackAnimation = useCallback((target: number, duration: number, easing: (t: number) => number, onDone?: () => void) => {
    cancelWebAnimation();
    const token = webAnimationTokenRef.current;
    const from = swipeOffsetRef.current;
    const g: any = globalThis as any;
    const rafFn = typeof g.requestAnimationFrame === "function"
      ? g.requestAnimationFrame.bind(g)
      : (typeof g.window?.requestAnimationFrame === "function" ? g.window.requestAnimationFrame.bind(g.window) : null);
    if (from === target || !(duration > 0) || typeof rafFn !== "function") {
      setTrackOffset(target);
      onDone?.();
      return;
    }
    const startedAt = Date.now();
    const step = () => {
      if (token !== webAnimationTokenRef.current) return;
      const progress = Math.min(1, Math.max(0, (Date.now() - startedAt) / duration));
      const value = from + (target - from) * easing(progress);
      setTrackOffset(value);
      if (progress < 1) {
        webAnimationRafRef.current = rafFn(step);
      } else {
        webAnimationRafRef.current = null;
        setTrackOffset(target);
        onDone?.();
      }
    };
    webAnimationRafRef.current = rafFn(step);
  }, [cancelWebAnimation, setTrackOffset]);

  const setPan = useCallback((next: { x: number; y: number }) => {
    panRef.current = next;
    setPanState(next);
  }, []);

  const applyZoom = useCallback((value: number, resetPan = false) => {
    const next = clampZoom(value);
    zoomRef.current = next;
    setZoomState(next);
    // 回到 1x 时平移必须归零；双击/重置按钮也显式归零。
    if (next <= QA_IMAGE_MIN_ZOOM || resetPan) {
      setPan({ x: 0, y: 0 });
    }
    if (next <= QA_IMAGE_MIN_ZOOM + QA_IMAGE_ZOOMED_JS_EPSILON) {
      // R255 supplement layer 3: restoring normal size clears BOTH JS and native zoom tracking
      // and bumps the inner native zoom ScrollView key so its real UIScrollView zoomScale resets to 1.0.
      nativeZoomScaleRef.current = 1;
      setNativeZoomScale(1);
      setInnerZoomResetKey(prev => prev + 1);
      return;
    }
    // 缩小/切换缩放比时同步收紧已有平移，平移范围始终跟随当前缩放比例。
    const clamped = clampPanForZoom(panRef.current, next, viewportRef.current);
    if (clamped.x !== panRef.current.x || clamped.y !== panRef.current.y) setPan(clamped);
  }, [setPan]);

  // ---- pin 生命周期：挂载钉住、关闭/卸载/切换 uri 或 cacheKey 立即释放，幂等不重复 unpin。 ----
  const pinTokenRef = useRef<PinToken | null>(null);
  useEffect(() => {
    const exactKey = typeof cacheKey === "string" && cacheKey.length > 0 ? cacheKey : null;
    const token: PinToken = { uri, cacheKey: exactKey, pinned: false, active: true };
    pinTokenRef.current = token;
    // R251：加载占位/失败态 uri 为空字符串时绝不 pin 空串；有精确 key 时优先按条目 key 硬钉住。
    if (uri) {
      if (exactKey) pinQaImageKey(exactKey);
      else pinQaImageUri(uri);
      token.pinned = true;
    }
    return () => {
      if (token.active) {
        token.active = false;
        releasePinToken(token);
      }
      if (pinTokenRef.current === token) pinTokenRef.current = null;
    };
  }, [uri, cacheKey]);

  const releasePin = useCallback(() => {
    const token = pinTokenRef.current;
    if (token?.active) {
      token.active = false;
      releasePinToken(token);
    }
  }, []);

  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const handleClose = useCallback(() => {
    releasePin();
    onCloseRef.current?.();
  }, [releasePin]);

  // 新图片从 1x/居中开始，清空上张图的缩放、平移、拖拽与双击计时。
  const dragRef = useRef<{ x: number; y: number; baseX: number; baseY: number } | null>(null);
  const draggedSinceLastPressRef = useRef(false);
  const lastDragMovedAtRef = useRef<number | null>(null);
  const lastDragPointRef = useRef<{ x: number; y: number } | null>(null);
  const multiTouchGestureRef = useRef(false);
  const nativeSwipeRef = useRef<{ startX: number; startY: number; lastX: number; lastY: number } | null>(null);
  const nativeSwipeInvalidRef = useRef(false);
  const swipeRef = useRef<{ startX: number; startY: number; lastX: number; lastY: number } | null>(null);
  const resetKey = `${uri}\u0000${multiMode ? safeCurrentIndex : -1}`;
  useEffect(() => {
    zoomRef.current = QA_IMAGE_MIN_ZOOM;
    setZoomState(QA_IMAGE_MIN_ZOOM);
    panRef.current = { x: 0, y: 0 };
    setPanState({ x: 0, y: 0 });
    nativeZoomScaleRef.current = 1;
    setNativeZoomScale(1);
    // R256 r4 / R3-M1: consume the one-shot handoff credential written ONLY by flushPendingWebNav and verify its
    // target index against this render's real parent currentIndex. Authorized => keep the brand-new pending slide
    // and/or active relayed swipe that belong to that flush. Unauthorized (external parent force during active drag
    // or pending animation, filmstrip jump, or a same-tick force overriding the expected target) => immediately cancel
    // the old rAF, clear pending nav, recenter the track and clear all gesture refs.
    const expectedHandoffIndex = preserveNextWebResetTargetIndexRef.current;
    preserveNextWebResetTargetIndexRef.current = null;
    const isAuthorizedHandoff = expectedHandoffIndex !== null && currentIndex === expectedHandoffIndex;
    const activeWebDrag = !nativeMode && swipeRef.current !== null;
    const keepWebTrack = isAuthorizedHandoff && !nativeMode && (pendingWebNavRef.current !== null || activeWebDrag);
    if (!keepWebTrack) {
      cancelWebAnimation();
      pendingWebNavRef.current = null;
      setTrackOffset(0);
    }
    // R256 r3 / R2-M1: do NOT clear committedDragEndRef here. The parent resetKey changes immediately after a
    // zero-velocity dragEnd commits, while the same gesture's trailing momentumEnd is still queued; clearing the
    // latch here caused a real-parent double hop. It is cleared only by a fresh pager dragBegin, by consuming that
    // trailing momentumEnd, or by unmount/close cleanup below.
    if (pagerButtonPendingRef.current) {
      try { clearTimeout(pagerButtonPendingRef.current.timer); } catch { /* ignore */ }
      pagerButtonPendingRef.current = null;
    }
    if (!(isAuthorizedHandoff && activeWebDrag)) {
      responderHandledSwipeRef.current = false;
      dragRef.current = null;
      swipeRef.current = null;
      nativeSwipeRef.current = null;
      nativeSwipeInvalidRef.current = false;
      pointerStartRef.current = null;
      draggedSinceLastPressRef.current = false;
      lastDragMovedAtRef.current = null;
      lastDragPointRef.current = null;
      multiTouchGestureRef.current = false;
    }
    lastTapAtRef.current = null;
  }, [resetKey, resetNativeZoomTracking, cancelWebAnimation, setTrackOffset, nativeMode]);
  // R256 r3: closing/unmounting the lightbox unconditionally releases committed gesture latch / pending handoff.
  useEffect(() => () => {
    committedDragEndRef.current = false;
    pendingWebNavRef.current = null;
    preserveNextWebResetTargetIndexRef.current = null;
    swipeRef.current = null;
    dragRef.current = null;
    pointerStartRef.current = null;
    cancelWebAnimation();
  }, [cancelWebAnimation]);

  // ---- R255 r2：Web 三槽轨道平滑翻页 / 原生外部分页器滚动提交与按钮动画 ----
  const finishPagerNavigation = useCallback((delta: -1 | 1) => {
    const pending = pagerButtonPendingRef.current;
    if (pending) {
      try { clearTimeout(pending.timer); } catch { /* ignore */ }
      pagerButtonPendingRef.current = null;
    }
    lastTapAtRef.current = null;
    suppressPagerCommitRef.current = true;
    Promise.resolve().then(() => { suppressPagerCommitRef.current = false; });
    navigateBy(delta);
  }, [navigateBy]);
  const requestNavigate = useCallback((delta: -1 | 1) => {
    // MF-05: keyboard / floating buttons / compact row share this entry. Commit any pending Web slide BEFORE bounds
    // and before canceling its visual rAF, so rapid double-clicks advance exactly two pages instead of dropping one.
    if (!nativeMode) flushPendingWebNav();
    const nav = navStateRef.current;
    if (!nav.multiMode) return;
    if (delta === -1 && nav.index <= 0) return;
    if (delta === 1 && nav.index >= nav.total - 1) return;
    if (!nativeMode) {
      // Web/桌面：220ms cubic-bezier 滑过整页后落定 onNavigate；无 rAF 的测试替身同步落定。
      if (pageWidth > 0) {
        const target = delta === 1 ? -pageWidth : pageWidth;
        pendingWebNavRef.current = delta;
        startWebTrackAnimation(target, LIGHTBOX_WEB_SLIDE_MS, LIGHTBOX_WEB_SLIDE_EASE, () => {
          if (pendingWebNavRef.current === delta) pendingWebNavRef.current = null;
          lastTapAtRef.current = null;
          navigateBy(delta);
        });
      } else {
        navigateBy(delta);
      }
      return;
    }
    // 原生：有真实 pager.scrollTo 时先以原生动画滑到相邻页，停稳（或 360ms 兜底）后再提交；
    // 测试/旧宿主无 scrollTo 替身直接同步 onNavigate。
    const pager = pagerRef.current;
    if (pagerButtonPendingRef.current) return; // 原生动画在途：忽略重复点按，停稳/兜底只提交一次
    if (pager && typeof pager.scrollTo === "function" && pageWidth > 0) {
      const targetPage = currentPageIndex + delta;
      if (targetPage < 0 || targetPage >= pagerPageCount) return;
      const token = ++pagerTokenRef.current;
      const pending: { delta: -1 | 1; token: number; timer: any } = { delta, token, timer: null };
      pagerButtonPendingRef.current = pending;
      try {
        pager.scrollTo({ x: targetPage * pageWidth, y: 0, animated: true });
      } catch {
        finishPagerNavigation(delta);
        return;
      }
      pending.timer = setTimeout(() => {
        if (pagerButtonPendingRef.current?.token === token) finishPagerNavigation(delta);
      }, 360);
      return;
    }
    navigateBy(delta);
  }, [nativeMode, pageWidth, currentPageIndex, pagerPageCount, startWebTrackAnimation, finishPagerNavigation, navigateBy, flushPendingWebNav]);
  const resetPagerToCenterSilently = useCallback(() => {
    const pager = pagerRef.current;
    if (!pager || typeof pager.scrollTo !== "function" || pageWidth <= 0) return;
    suppressPagerCommitRef.current = true;
    try { pager.scrollTo({ x: currentPageIndex * pageWidth, y: 0, animated: false }); } catch { /* ignore */ }
    Promise.resolve().then(() => { suppressPagerCommitRef.current = false; });
  }, [pageWidth, currentPageIndex]);
  const handlePagerSettle = useCallback((event: any): boolean => {
    if (!(nativeMode && multiMode) || suppressPagerCommitRef.current) return false;
    const x = Number(event?.nativeEvent?.contentOffset?.x);
    if (isZoomedNow()) {
      // R255 supplement layer 2: zoomed state absolutely forbids swipe navigation; silently snap back if the pager moved at all.
      if (Number.isFinite(x) && pageWidth > 0 && Math.abs(x - currentPageIndex * pageWidth) > 0.5) resetPagerToCenterSilently();
      return false;
    }
    if (!Number.isFinite(x) || pageWidth <= 0) return false;
    const page = Math.max(0, Math.min(pagerPageCount - 1, Math.round(x / pageWidth)));
    const relative = page - currentPageIndex;
    if (relative === 0) return false;
    const pending = pagerButtonPendingRef.current;
    if (pending) {
      finishPagerNavigation(pending.delta);
      return true;
    }
    if (relative < 0 && !pagerHasPrev) return false;
    if (relative > 0 && !pagerHasNext) return false;
    finishPagerNavigation(relative < 0 ? -1 : 1);
    return true;
  }, [nativeMode, multiMode, isZoomedNow, pageWidth, pagerPageCount, currentPageIndex, pagerHasPrev, pagerHasNext, finishPagerNavigation, resetPagerToCenterSilently]);
  const handlePagerBeginDrag = useCallback(() => {
    // MF-07: every fresh drag starts with a clean per-gesture latch.
    committedDragEndRef.current = false;
  }, []);
  const handlePagerMomentumEnd = useCallback((event: any) => {
    if (committedDragEndRef.current) {
      // Trailing momentumEnd of a gesture already committed by zero-velocity onScrollEndDrag: consume once, never double-hop.
      committedDragEndRef.current = false;
      return;
    }
    handlePagerSettle(event);
  }, [handlePagerSettle]);
  const handlePagerScrollEndDrag = useCallback((event: any) => {
    if (isZoomedNow()) { handlePagerSettle(event); return; }
    const vx = Number(event?.nativeEvent?.velocity?.x);
    if (Number.isFinite(vx) && Math.abs(vx) > 0.01) return; // 有惯性：等 onMomentumScrollEnd 停稳
    if (handlePagerSettle(event)) committedDragEndRef.current = true;
  }, [handlePagerSettle, isZoomedNow]);
  const handlePagerLayout = useCallback((event: any) => {
    const width = Number(event?.nativeEvent?.layout?.width);
    if (!Number.isFinite(width) || width <= 0) return;
    setMeasuredPageWidth(prev => (Math.abs(prev - width) < 0.5 ? prev : width));
  }, []);
  // 索引/页宽变化后：瞬间无闪复位到新中心页；suppressPagerCommitRef 防止复位事件被误判为切图。
  useEffect(() => {
    if (!(nativeMode && multiMode)) {
      pagerLastCenterKeyRef.current = null;
      return undefined;
    }
    const key = `${safeCurrentIndex}:${pageWidth}`;
    const previous = pagerLastCenterKeyRef.current;
    pagerLastCenterKeyRef.current = key;
    if (previous === null || previous === key) return undefined;
    const pager = pagerRef.current;
    if (pager && typeof pager.scrollTo === "function" && pageWidth > 0) {
      suppressPagerCommitRef.current = true;
      try { pager.scrollTo({ x: currentPageIndex * pageWidth, y: 0, animated: false }); } catch { /* ignore */ }
      Promise.resolve().then(() => { suppressPagerCommitRef.current = false; });
    }
    return undefined;
  }, [nativeMode, multiMode, safeCurrentIndex, pageWidth, currentPageIndex]);

  // ---- Web 键盘：Esc 关闭（全局 keydown + 根 onKeyDown，同一 DOM 事件只处理一次）。 ----
  const seenKeysRef = useRef<WeakSet<object>>(new WeakSet<object>());
  const handleKeyDown = useCallback((event: any) => {
    const key = event?.key ?? event?.nativeEvent?.key;
    const keyCode = event?.keyCode ?? event?.nativeEvent?.keyCode;
    const escape = isEscapeKey(event);
    const arrowLeft = key === "ArrowLeft" || key === "Left" || keyCode === 37;
    const arrowRight = key === "ArrowRight" || key === "Right" || keyCode === 39;
    if (!escape && !(navStateRef.current.multiMode && (arrowLeft || arrowRight))) return;
    const dom = asDomEvent(event);
    if (dom) {
      if (seenKeysRef.current.has(dom)) return;
      seenKeysRef.current.add(dom);
    }
    try { event?.preventDefault?.(); } catch { /* ignore */ }
    if (escape) {
      handleClose();
      return;
    }
    if (arrowLeft) requestNavigate(-1);
    else if (arrowRight) requestNavigate(1);
  }, [handleClose, requestNavigate]);

  useEffect(() => {
    if (nativeMode) return undefined;
    return subscribeQaKeydown((event: any) => handleKeyDown(event));
  }, [nativeMode, handleKeyDown]);

  // ---- Web 滚轮：根 onWheel + 全局 wheel（passive:false），同一 DOM 事件只缩放一次。 ----
  const seenWheelsRef = useRef<WeakSet<object>>(new WeakSet<object>());
  const handleWheel = useCallback((event: any) => {
    const native = event?.nativeEvent && typeof event.nativeEvent === "object" ? event.nativeEvent : (event ?? {});
    const dom = asDomEvent(event);
    if (dom) {
      if (seenWheelsRef.current.has(dom)) {
        try { event?.preventDefault?.(); } catch { /* ignore */ }
        return;
      }
      seenWheelsRef.current.add(dom);
    }
    const deltaY = Number(native?.deltaY ?? event?.deltaY);
    const deltaMode = Number(native?.deltaMode ?? event?.deltaMode ?? 0);
    if (Number.isFinite(deltaY) && deltaY !== 0) {
      const next = nextWheelZoom(zoomRef.current, deltaY, deltaMode);
      if (next !== zoomRef.current) applyZoom(next);
    }
    try { event?.preventDefault?.(); } catch { /* ignore */ }
  }, [applyZoom]);

  useEffect(() => {
    if (nativeMode) return undefined;
    const g = globalThis as any;
    const win = g.window;
    if (!win || typeof win.addEventListener !== "function" || typeof win.removeEventListener !== "function") return undefined;
    win.addEventListener("wheel", handleWheel, { passive: false });
    return () => {
      try { win.removeEventListener("wheel", handleWheel); } catch { /* ignore */ }
    };
  }, [nativeMode, handleWheel]);

  // R174 r3 audit #1: the full-stage Pressable also receives clicks in the letterboxed backdrop (object-fit:
  // contain). Distinguish a click on the real rendered bitmap from the surrounding mask using the DOM image's
  // natural aspect + transformed bounding rect. Backdrop click closes; bitmap clicks keep double-tap zoom.
  const pointInsideRenderedImage = useCallback((event: any): boolean | null => {
    // R191 永久不变量：原生 iOS/Android 路径的放大、双击与关闭完全不依赖 Web DOM（document/querySelector/
    // getBoundingClientRect）。即使宿主运行环境额外注入了 document，原生也绝不查询或测量 DOM。
    if (nativeMode) return null;
    const raw = event?.nativeEvent && typeof event.nativeEvent === "object" ? event.nativeEvent : event;
    const sources = [raw?.originalEvent, raw, event, event?.nativeEvent?.originalEvent].filter(Boolean);
    let pt: { x: number; y: number } | null = null;
    for (const source of sources) {
      const cx = source?.clientX, cy = source?.clientY;
      if (typeof cx === "number" && Number.isFinite(cx) && typeof cy === "number" && Number.isFinite(cy)) { pt = { x: cx, y: cy }; break; }
      const px = source?.pageX, py = source?.pageY;
      if (typeof px === "number" && Number.isFinite(px) && typeof py === "number" && Number.isFinite(py)) { pt = { x: px, y: py }; break; }
    }
    if (!pt) return null;
    const target: any = raw?.target ?? event?.target ?? null;
    const doc: any = target?.ownerDocument ?? (globalThis as any).document;
    if (!doc || typeof doc.querySelector !== "function") return null;
    const surfaceEl: any = (target && typeof target.closest === "function" ? target.closest('[data-testid="qa-image-lightbox-surface"]') : null)
      ?? doc.querySelector('[data-testid="qa-image-lightbox-surface"]');
    if (!surfaceEl || typeof surfaceEl.getBoundingClientRect !== "function") return null;
    const img: any = surfaceEl.querySelector?.("img") ?? null;
    const box = img && typeof img.getBoundingClientRect === "function" ? img.getBoundingClientRect() : surfaceEl.getBoundingClientRect();
    if (!box || !(box.width > 0) || !(box.height > 0)) return null;
    const nw = Number(img?.naturalWidth ?? 0);
    const nh = Number(img?.naturalHeight ?? 0);
    let draw = { left: box.left, top: box.top, right: box.right, bottom: box.bottom };
    if (nw > 0 && nh > 0) {
      const imageAspect = nw / nh;
      const boxAspect = box.width / box.height;
      let drawW: number, drawH: number;
      if (imageAspect > boxAspect) { drawW = box.width; drawH = box.width / imageAspect; }
      else { drawH = box.height; drawW = box.height * imageAspect; }
      const left = box.left + (box.width - drawW) / 2;
      const top = box.top + (box.height - drawH) / 2;
      draw = { left, top, right: left + drawW, bottom: top + drawH };
    }
    const tolerance = 1;
    return pt.x >= draw.left - tolerance && pt.x <= draw.right + tolerance && pt.y >= draw.top - tolerance && pt.y <= draw.bottom + tolerance;
  }, [nativeMode]);

  // ---- 双击：两次点击间隔 ≤300ms 切换 1x ↔ 2.5x；单击只记录时间；点击图片外遮罩关闭。 ----
  const handleSurfacePress = useCallback((event?: any) => {
    // R255：responder 已接管的横滑手势，其合成 click/tap 一律吞掉，避免误触发双击放大或遮罩关闭。
    if (responderHandledSwipeRef.current) {
      draggedSinceLastPressRef.current = false;
      lastTapAtRef.current = null;
      return;
    }
    if (draggedSinceLastPressRef.current) {
      draggedSinceLastPressRef.current = false;
      lastTapAtRef.current = null;
      return;
    }
    if (pointInsideRenderedImage(event) === false) {
      lastTapAtRef.current = null;
      handleClose();
      return;
    }
    const now = Date.now();
    const last = lastTapAtRef.current;
    if (last !== null && now - last >= 0 && now - last <= QA_IMAGE_DOUBLE_TAP_WINDOW_MS) {
      lastTapAtRef.current = null;
      // R255 supplement layer 3: double-tap on a natively pinched image (JS zoom still 1x) restores normal size;
      // toggling down from JS double-tap zoom to 1x resets both JS and native zoom and remounts the native zoom scroll.
      const nativeZoomed = nativeZoomScaleRef.current > QA_IMAGE_NATIVE_ZOOMED_THRESHOLD;
      const next = nativeZoomed && zoomRef.current <= QA_IMAGE_MIN_ZOOM + QA_IMAGE_ZOOMED_JS_EPSILON
        ? QA_IMAGE_MIN_ZOOM
        : toggleDoubleTapZoom(zoomRef.current);
      if (next <= QA_IMAGE_MIN_ZOOM + QA_IMAGE_ZOOMED_JS_EPSILON) resetNativeZoomTracking();
      applyZoom(next, true);
      return;
    }
    lastTapAtRef.current = now;
  }, [applyZoom, handleClose, pointInsideRenderedImage, resetNativeZoomTracking]);

  const handleBackdropPress = useCallback((event: any) => {
    const raw = event?.nativeEvent && typeof event.nativeEvent === "object" ? event.nativeEvent : event;
    const target: any = raw?.target ?? event?.target ?? null;
    if (target && typeof target.closest === "function") {
      if (target.closest('[data-testid="qa-image-lightbox-surface"]')) return;
      if (target.closest('[data-testid="qa-image-lightbox-controls"]')) return;
      if (target.closest('[data-testid="qa-image-lightbox-close"]')) return;
      if (target.closest('[data-testid="qa-image-lightbox-prev"]')) return;
      if (target.closest('[data-testid="qa-image-lightbox-next"]')) return;
      if (target.closest('[data-testid="qa-image-lightbox-filmstrip"]')) return;
    }
    handleClose();
  }, [handleClose]);

  // ---- 拖拽平移 + R255 Web/原生 1x 多图 responder 横滑：仅 JS zoom > 1 时平移；1x 多图统一接管水平横滑。 ----
  const pointerStartRef = useRef<{ x: number; y: number } | null>(null);
  const rememberPointerStart = useCallback((event: any) => {
    if (touchCountOf(event) >= 2) {
      pointerStartRef.current = null;
      swipeRef.current = null;
      cancelWebAnimation();
      setTrackOffset(0);
      return false;
    }
    // 新手势起手：清除上一手势的 responder 接管标记；本回调只记录起点，永不抢单击/双击/捏合。
    responderHandledSwipeRef.current = false;
    const p = pointOf(event);
    pointerStartRef.current = { x: p.x, y: p.y };
    return false;
  }, [cancelWebAnimation, setTrackOffset]);
  const shouldClaimDrag = useCallback((event: any) => {
    if (touchCountOf(event) >= 2) {
      pointerStartRef.current = null;
      swipeRef.current = null;
      cancelWebAnimation();
      setTrackOffset(0);
      return false;
    }
    const jsZoomed = zoomRef.current > QA_IMAGE_MIN_ZOOM + QA_IMAGE_ZOOMED_JS_EPSILON;
    // MF-06 fail-closed: on native the outer paging ScrollView owns every 1x horizontal gesture (and native pinch
    // zoom is panned by the inner UIScrollView). Only JS-zoomed panning may be claimed by the stage responder.
    if (nativeMode && !jsZoomed) return false;
    if (!jsZoomed) {
      // R255：Web 与原生 iOS/Android 1x 多图共用同一水平接管判定（|dx|>=12 且水平占优），
      // 让 React Native 通知父 UIScrollView 放弃 pan，避免 onTouchCancel 清空状态；
      // R255 supplement layer 2: native pinch zoomScale>1.01 or JS zoom makes isZoomedNow() true,
      // so this entry NEVER claims a horizontal swipe-to-navigate gesture while zoomed.
      if (!isZoomedNow() && navStateRef.current.multiMode) {
        if (!event) return false;
        const p = pointOf(event);
        const start = pointerStartRef.current;
        if (!start) {
          pointerStartRef.current = { x: p.x, y: p.y };
          return false;
        }
        const dx = p.x - start.x;
        const dy = p.y - start.y;
        if (Math.abs(dx) >= LIGHTBOX_SWIPE_CLAIM_DX && Math.abs(dx) * 5 >= Math.abs(dy) * 7) return true;
      }
      return false;
    }
    if (!event) return true;
    const p = pointOf(event);
    const start = pointerStartRef.current;
    if (!start) {
      // 宿主未派发 start capture 时，以本次 move 为原点，后续移动到阈值再接管。
      pointerStartRef.current = { x: p.x, y: p.y };
      return false;
    }
    return Math.hypot(p.x - start.x, p.y - start.y) >= DRAG_CLAIM_THRESHOLD_PX;
  }, [isZoomedNow, cancelWebAnimation, setTrackOffset, nativeMode]);
  const handleResponderGrant = useCallback((event: any) => {
    // MF-05: a new drag during a still-animating Web slide first commits that page synchronously (never drops it).
    flushPendingWebNav();
    if (touchCountOf(event) >= 2) {
      dragRef.current = null;
      swipeRef.current = null;
      cancelWebAnimation();
      setTrackOffset(0);
      return;
    }
    const jsZoomed = zoomRef.current > QA_IMAGE_MIN_ZOOM + QA_IMAGE_ZOOMED_JS_EPSILON;
    if (!jsZoomed) {
      dragRef.current = null;
      if (!isZoomedNow() && navStateRef.current.multiMode) {
        const start = pointerStartRef.current;
        if (!start) { swipeRef.current = null; return; }
        const p = pointOf(event);
        swipeRef.current = { startX: start.x, startY: start.y, lastX: p.x, lastY: p.y };
        pointerStartRef.current = null;
        responderHandledSwipeRef.current = true;
        cancelWebAnimation();
        setTrackOffset(swipeOffsetFor(p.x - start.x, navStateRef.current));
        return;
      }
      swipeRef.current = null;
      return;
    }
    responderHandledSwipeRef.current = false;
    swipeRef.current = null;
    pointerStartRef.current = null;
    cancelWebAnimation();
    setTrackOffset(0);
    const p = pointOf(event);
    dragRef.current = { x: p.x, y: p.y, baseX: panRef.current.x, baseY: panRef.current.y };
  }, [isZoomedNow, cancelWebAnimation, setTrackOffset, flushPendingWebNav]);

  const handleResponderMove = useCallback((event: any) => {
    if (touchCountOf(event) >= 2) {
      // R255 双指硬护栏：任意阶段第二指出现立即放弃横滑并复位跟手偏移，交回原生捏合。
      dragRef.current = null;
      swipeRef.current = null;
      cancelWebAnimation();
      setTrackOffset(0);
      nativeSwipeRef.current = null;
      nativeSwipeInvalidRef.current = true;
      responderHandledSwipeRef.current = true;
      return;
    }
    const jsZoomed = zoomRef.current > QA_IMAGE_MIN_ZOOM + QA_IMAGE_ZOOMED_JS_EPSILON;
    if (!jsZoomed) {
      const swipe = swipeRef.current;
      if (swipe) {
        // If zoom state changes mid-gesture (e.g. native pinch), abort swipe tracking immediately.
        if (isZoomedNow()) {
          swipeRef.current = null;
          cancelWebAnimation();
          setTrackOffset(0);
          return;
        }
        const p = pointOf(event);
        swipe.lastX = p.x;
        swipe.lastY = p.y;
        draggedSinceLastPressRef.current = true;
        lastDragMovedAtRef.current = Date.now();
        setTrackOffset(swipeOffsetFor(p.x - swipe.startX, navStateRef.current));
      }
      return;
    }
    swipeRef.current = null;
    const drag = dragRef.current;
    if (!drag) return;
    draggedSinceLastPressRef.current = true;
    lastDragMovedAtRef.current = Date.now();
    const p = pointOf(event);
    lastDragPointRef.current = { x: p.x, y: p.y };
    const raw = { x: drag.baseX + (p.x - drag.x), y: drag.baseY + (p.y - drag.y) };
    setPan(clampPanForZoom(raw, zoomRef.current, viewportRef.current));
  }, [setPan, cancelWebAnimation, setTrackOffset, isZoomedNow]);

  const handleResponderEnd = useCallback(() => {
    const swipe = swipeRef.current;
    swipeRef.current = null;
    dragRef.current = null;
    pointerStartRef.current = null;
    // R255 supplement layer 2: entry re-check at commit time. While zoomed (JS button/double-tap OR
    // native pinch), NEVER call navigateBy and silently drop any in-flight track offset.
    if (isZoomedNow()) {
      cancelWebAnimation();
      if (swipeOffsetRef.current !== 0) setTrackOffset(0);
      draggedSinceLastPressRef.current = false;
      lastDragPointRef.current = null;
      lastDragMovedAtRef.current = Date.now();
      Promise.resolve().then(() => { draggedSinceLastPressRef.current = false; });
      return;
    }
    if (swipe) {
      const nav = navStateRef.current;
      // 原生捏合后的 zoomScale 记入 nativeZoomScaleRef；JS zoomRef 仍为 1 时也要把原生放大态交给判定器。
      const swipeZoom = zoomRef.current > QA_IMAGE_MIN_ZOOM
        ? zoomRef.current
        : (nativeZoomScaleRef.current > 1.02 ? nativeZoomScaleRef.current : QA_IMAGE_MIN_ZOOM);
      const delta = resolveLightboxSwipeDelta({
        dx: swipe.lastX - swipe.startX, dy: swipe.lastY - swipe.startY,
        zoom: swipeZoom, multiTouch: false,
        currentIndex: nav.index, totalCount: nav.multiMode ? nav.total : 1,
      });
      draggedSinceLastPressRef.current = false;
      lastDragPointRef.current = null;
      lastDragMovedAtRef.current = Date.now();
      Promise.resolve().then(() => { draggedSinceLastPressRef.current = false; });
      if (!nativeMode && nav.multiMode) {
        // Web/桌面三槽轨道：已达阈值 → 220ms cubic-bezier 滑过整页再提交；未达阈值 → 200ms 平滑弹回。
        if (delta !== 0) {
          const target = delta === 1 ? -pageWidth : pageWidth;
          pendingWebNavRef.current = delta;
          startWebTrackAnimation(target, LIGHTBOX_WEB_SLIDE_MS, LIGHTBOX_WEB_SLIDE_EASE, () => {
            if (pendingWebNavRef.current === delta) pendingWebNavRef.current = null;
            lastTapAtRef.current = null;
            navigateBy(delta);
          });
        } else {
          startWebTrackAnimation(0, LIGHTBOX_WEB_SPRING_BACK_MS, LIGHTBOX_WEB_SPRING_BACK_EASE);
        }
        return;
      }
      setTrackOffset(0);
      if (delta !== 0) {
        lastTapAtRef.current = null;
        navigateBy(delta);
      }
      return;
    }
    if (swipeOffsetRef.current !== 0) {
      cancelWebAnimation();
      setTrackOffset(0);
    }
    // Suppress only the synthetic click that belongs to this drag gesture (same task); later taps work normally.
    if (draggedSinceLastPressRef.current) {
      lastDragMovedAtRef.current = Date.now();
      Promise.resolve().then(() => { draggedSinceLastPressRef.current = false; });
    }
  }, [navigateBy, nativeMode, pageWidth, startWebTrackAnimation, cancelWebAnimation, setTrackOffset, isZoomedNow]);

  const handleResponderCancel = useCallback(() => {
    dragRef.current = null;
    swipeRef.current = null;
    pointerStartRef.current = null;
    draggedSinceLastPressRef.current = false;
    cancelWebAnimation();
    setTrackOffset(0);
    // 被取消的横滑绝不交给旧 onTouch* 兜底重复触发；下一手势起手时清除此标记。
    responderHandledSwipeRef.current = true;
    nativeSwipeRef.current = null;
    nativeSwipeInvalidRef.current = true;
  }, [cancelWebAnimation, setTrackOffset]);
  const handleResponderTerminationRequest = useCallback(() => !swipeRef.current, []);

  const handleStageLayout = useCallback((event: any) => {
    const layout = event?.nativeEvent?.layout;
    const width = Number(layout?.width);
    const height = Number(layout?.height);
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return;
    viewportRef.current = { width, height };
    if (!nativeMode && navStateRef.current.multiMode) {
      setMeasuredPageWidth(prev => (Math.abs(prev - width) < 0.5 ? prev : width));
    }
    if (zoomRef.current > QA_IMAGE_MIN_ZOOM) {
      const clamped = clampPanForZoom(panRef.current, zoomRef.current, viewportRef.current);
      if (clamped.x !== panRef.current.x || clamped.y !== panRef.current.y) setPan(clamped);
    }
  }, [setPan, nativeMode]);

  // R255 旧 onTouch* 兼容兜底：仅当本次手势未被 responder 接管、未被多指作废且确实发生有效横滑时生效；
  // responder 接管的手势由 responderHandledSwipeRef 防重，绝不重复触发两次 navigateBy。
  const handleStageTouchStart = useCallback((event: any) => {
    responderHandledSwipeRef.current = false;
    if (isZoomedNow()) {
      nativeSwipeRef.current = null;
      nativeSwipeInvalidRef.current = true;
      return;
    }
    if (touchCountOf(event) >= 2) {
      nativeSwipeRef.current = null;
      nativeSwipeInvalidRef.current = true;
      return;
    }
    const p = pointOf(event);
    nativeSwipeInvalidRef.current = false;
    nativeSwipeRef.current = { startX: p.x, startY: p.y, lastX: p.x, lastY: p.y };
  }, [isZoomedNow]);
  const handleStageTouchMove = useCallback((event: any) => {
    if (isZoomedNow()) {
      nativeSwipeRef.current = null;
      nativeSwipeInvalidRef.current = true;
      return;
    }
    if (touchCountOf(event) >= 2) {
      nativeSwipeRef.current = null;
      nativeSwipeInvalidRef.current = true;
      return;
    }
    const swipe = nativeSwipeRef.current;
    if (!swipe || nativeSwipeInvalidRef.current) return;
    const p = pointOf(event);
    swipe.lastX = p.x;
    swipe.lastY = p.y;
  }, [isZoomedNow]);
  const handleStageTouchEnd = useCallback((event: any) => {
    const native = event?.nativeEvent && typeof event.nativeEvent === "object" ? event.nativeEvent : event;
    const activeTouches = native?.touches ?? event?.touches;
    const activeCount = Array.isArray(activeTouches) || typeof activeTouches?.length === "number" ? activeTouches.length : 0;
    const swipe = nativeSwipeRef.current;
    const invalid = nativeSwipeInvalidRef.current;
    const handledByResponder = responderHandledSwipeRef.current;
    if (activeCount > 0) return;
    nativeSwipeRef.current = null;
    nativeSwipeInvalidRef.current = false;
    if (handledByResponder) {
      responderHandledSwipeRef.current = false;
      return;
    }
    if (!swipe || invalid || touchCountOf(event) >= 2 || isZoomedNow()) return;
    const p = pointOf(event);
    const nav = navStateRef.current;
    const swipeZoom = zoomRef.current > QA_IMAGE_MIN_ZOOM
      ? zoomRef.current
      : (nativeZoomScaleRef.current > QA_IMAGE_NATIVE_ZOOMED_THRESHOLD ? nativeZoomScaleRef.current : QA_IMAGE_MIN_ZOOM);
    const delta = resolveLightboxSwipeDelta({
      dx: p.x - swipe.startX, dy: p.y - swipe.startY,
      zoom: swipeZoom, multiTouch: false,
      currentIndex: nav.index, totalCount: nav.multiMode ? nav.total : 1,
    });
    if (delta !== 0) {
      lastTapAtRef.current = null;
      draggedSinceLastPressRef.current = false;
      navigateBy(delta);
    }
  }, [isZoomedNow, navigateBy]);
  const handleStageTouchCancel = useCallback(() => {
    nativeSwipeRef.current = null;
    nativeSwipeInvalidRef.current = true;
  }, []);

  // 原生图片舞台直接用 View + onTouchStart/onTouchEnd 处理双击，不再用整屏 Pressable 与 ScrollView 抢 responder。
  const handleNativeSurfaceTouchStart = useCallback((event: any) => {
    if (touchCountOf(event) >= 2) multiTouchGestureRef.current = true;
  }, []);
  const handleNativeSurfaceTouchEnd = useCallback((event: any) => {
    const native = event?.nativeEvent && typeof event.nativeEvent === "object" ? event.nativeEvent : event;
    const activeTouches = native?.touches ?? event?.touches;
    const activeCount = Array.isArray(activeTouches) || typeof activeTouches?.length === "number" ? activeTouches.length : 0;
    if (multiTouchGestureRef.current || touchCountOf(event) >= 2) {
      draggedSinceLastPressRef.current = false;
      lastTapAtRef.current = null;
      if (activeCount === 0) multiTouchGestureRef.current = false;
      return;
    }
    // R255：responder 已接管并处理的横滑，本次合成 touchEnd 不再进入点击/双击判定。
    if (responderHandledSwipeRef.current) {
      draggedSinceLastPressRef.current = false;
      lastTapAtRef.current = null;
      return;
    }
    // 滑动切图手势：目标 surface 先于冒泡的 stage 收到 touchEnd，此处同步抑制本次点击/双击；
    // 实际切图由 stage onTouchEnd 统一调用纯函数判定与 onNavigate。
    if (nativeSwipeRef.current && !nativeSwipeInvalidRef.current && !isZoomedNow()) {
      const pending = pointOf(event);
      const nav = navStateRef.current;
      const pendingZoom = zoomRef.current > QA_IMAGE_MIN_ZOOM
        ? zoomRef.current
        : (nativeZoomScaleRef.current > QA_IMAGE_NATIVE_ZOOMED_THRESHOLD ? nativeZoomScaleRef.current : QA_IMAGE_MIN_ZOOM);
      const pendingDelta = resolveLightboxSwipeDelta({
        dx: pending.x - nativeSwipeRef.current.startX, dy: pending.y - nativeSwipeRef.current.startY,
        zoom: pendingZoom, multiTouch: false,
        currentIndex: nav.index, totalCount: nav.multiMode ? nav.total : 1,
      });
      if (pendingDelta !== 0) {
        lastTapAtRef.current = null;
        return;
      }
    }
    const now = Date.now();
    const dragAt = lastDragMovedAtRef.current;
    const dragPoint = lastDragPointRef.current;
    const p = pointOf(event);
    const isSyntheticDragEnd = dragAt !== null && dragPoint !== null
      && now - dragAt >= 0 && now - dragAt < NATIVE_TAP_SUPPRESS_AFTER_DRAG_MS
      && Math.hypot(p.x - dragPoint.x, p.y - dragPoint.y) <= 12;
    if (draggedSinceLastPressRef.current || isSyntheticDragEnd) {
      draggedSinceLastPressRef.current = false;
      lastTapAtRef.current = null;
      if (isSyntheticDragEnd) lastDragPointRef.current = null;
      return;
    }
    handleSurfacePress(event);
  }, [handleSurfacePress, isZoomedNow]);

  const zoomOut = useCallback(() => {
    applyZoom(stepZoom(zoomRef.current, -QA_IMAGE_ZOOM_STEP));
  }, [applyZoom]);
  const zoomIn = useCallback(() => {
    applyZoom(stepZoom(zoomRef.current, QA_IMAGE_ZOOM_STEP));
  }, [applyZoom]);
  const resetZoom = useCallback(() => {
    lastTapAtRef.current = null;
    dragRef.current = null;
    swipeRef.current = null;
    cancelWebAnimation();
    setTrackOffset(0);
    resetNativeZoomTracking();
    applyZoom(QA_IMAGE_MIN_ZOOM, true);
  }, [applyZoom, resetNativeZoomTracking, cancelWebAnimation, setTrackOffset]);
  const handleFilmstripSelect = useCallback((target: number) => {
    if (!multiMode || typeof onSelectIndex !== "function") return;
    if (typeof target !== "number" || !Number.isInteger(target) || target < 0 || target >= safeTotalCount) return;
    flushPendingWebNav();
    lastTapAtRef.current = null;
    dragRef.current = null;
    swipeRef.current = null;
    nativeSwipeRef.current = null;
    nativeSwipeInvalidRef.current = false;
    pointerStartRef.current = null;
    cancelWebAnimation();
    setTrackOffset(0);
    resetNativeZoomTracking();
    applyZoom(QA_IMAGE_MIN_ZOOM, true);
    onSelectIndex(target);
  }, [multiMode, onSelectIndex, safeTotalCount, cancelWebAnimation, setTrackOffset, resetNativeZoomTracking, applyZoom, flushPendingWebNav]);

  const label = alt?.trim() || fileName?.trim() || "大图预览";
  const caption = fileName?.trim() || alt?.trim() || "";
  const loadingNow = loading === true;
  const errorText = typeof errorMessage === "string" && errorMessage.trim().length > 0 ? errorMessage.trim() : null;
  const hasUri = typeof uri === "string" && uri.length > 0;
  const showImage = !loadingNow && errorText === null && hasUri;
  const percent = formatZoomPercent(zoom);
  const atMin = zoom <= QA_IMAGE_MIN_ZOOM;
  const atMax = zoom >= QA_IMAGE_MAX_ZOOM;
  const controlHeight = compact ? 44 : 40;
  // R256 / REQ-124: bottom filmstrip sits directly above the controls; every bottom-anchored
  // caption / controls / safe-area padding includes its height so nothing overlaps on 320/390/desktop.
  const filmstripVisible = multiMode && Array.isArray(filmstripItems) && filmstripItems.length > 1 && typeof onSelectIndex === "function";
  const filmstripItemWidth = 56;
  const filmstripItemGap = 8;
  const filmstripHeight = 48;
  // R255：紧凑多图在底栏内新增 prev/next 一行（两行之间 8px gap），底栏占位高度随行数增加，
  // 标题与舞台上下对称留白同步避让，确保按钮不遮挡图片/标题且不横向溢出。
  const compactSwipeControls = multiMode && compact;
  const controlsBlockHeight = compactSwipeControls ? controlHeight + 8 + controlHeight : controlHeight;
  const controlsBottom = compact ? (nativeMode ? QA_IMAGE_NATIVE_COMPACT_BOTTOM_INSET : 16) : 24;
  const filmstripBottom = controlsBottom + controlsBlockHeight + 8;
  const filmstripExtra = filmstripVisible ? filmstripHeight + 8 : 0;
  const captionBottom = controlsBottom + controlsBlockHeight + filmstripExtra + (compact ? 16 : 14);
  // R256 r2 / MF-04: a rendered caption is itself a bottom-anchored overlay. Include its complete line height
  // plus spacing (>=28px) in the stage occupancy/padding so portrait bitmaps can never be drawn underneath it.
  const hasCaption = caption.length > 0;
  const captionLineHeight = sm + 4;
  const captionReservedHeight = hasCaption ? Math.max(28, captionLineHeight + 6) : 0;
  const bottomChromeOccupancy = controlsBottom + controlsBlockHeight + 8 + filmstripExtra;
  const bottomBarOccupancy = Math.max(bottomChromeOccupancy, hasCaption ? captionBottom + captionReservedHeight : 0);
  // R249/R255：原生上下对称留白，同时让右上角 44×44 关闭按钮（closeTop+44+8）完整落在内容区之外，
  // 且不低于底栏占位（controlsBottom+controlsBlockHeight+8），小安全区下舞台也绝不与底栏重叠；
  // Web/桌面桌面沿用既有内边距；Web 紧凑多图底部留出两行底栏占位，单图仍维持 12/12 零回归。
  const scrollPaddingTop = nativeMode ? Math.max(compact ? 12 : 24, closeTop + 44 + 8, bottomBarOccupancy) : (compact ? 12 : 24);
  const baseWebBottomPadding = compactSwipeControls ? Math.max(compact ? 12 : 76, bottomBarOccupancy) : (compact ? 12 : 76);
  const scrollPaddingBottom = nativeMode ? scrollPaddingTop : Math.max(baseWebBottomPadding, (filmstripVisible || hasCaption) ? bottomBarOccupancy : 0);

  const rootWebProps: Record<string, any> = nativeMode
    ? {}
    : { onWheel: handleWheel, onKeyDown: handleKeyDown, tabIndex: 0 };

  const surfaceStyle: any = {
    width: "100%", height: "100%", justifyContent: "center", alignItems: "center",
    transform: [{ translateX: pan.x }, { translateY: pan.y }, { scale: zoom }],
  };
  const controlStyle: any = {
    minWidth: compact ? 44 : 40, minHeight: compact ? 44 : 40, paddingHorizontal: 12, borderRadius: 10,
    borderWidth: 1, borderColor: c.border, backgroundColor: c.surface1, justifyContent: "center", alignItems: "center",
  };
  const rootStyle: any = { position: "absolute", top: 0, left: 0, right: 0, bottom: 0, zIndex: 100, backgroundColor: c.surface0 };
  // R191/R255 r2/r3：原生单图/多图 1x 均不挂 capture responder（多图水平手势交外层原生分页器）；
  // 只要 JS zoom > 1.001 或原生 zoomScale > 1.01（严格放大态）就挂 capture 接管单指拖拽平移，双指立即拒绝交还原生捏合。
  const renderZoomedNow = zoom > QA_IMAGE_MIN_ZOOM + QA_IMAGE_ZOOMED_JS_EPSILON
    || nativeZoomScale > QA_IMAGE_NATIVE_ZOOMED_THRESHOLD;
  const jsZoomedForStage = zoom > QA_IMAGE_MIN_ZOOM + QA_IMAGE_ZOOMED_JS_EPSILON;
  const stageCaptureProps: Record<string, any> = nativeMode
    ? (jsZoomedForStage
      ? { onStartShouldSetResponderCapture: rememberPointerStart, onMoveShouldSetResponderCapture: shouldClaimDrag }
      : {})
    : { onStartShouldSetResponderCapture: rememberPointerStart, onMoveShouldSetResponderCapture: shouldClaimDrag };
  // MF-06: native non-JS-zoomed stages expose NO bubbling responder at all (outer pager owns 1x swipes;
  // inner UIScrollView owns native pinch pan). Only JS-zoomed panning mounts the stage responder on native.
  const stageBubblingProps: Record<string, any> = nativeMode && !jsZoomedForStage
    ? {}
    : {
      onStartShouldSetResponder: rememberPointerStart,
      onMoveShouldSetResponder: shouldClaimDrag,
      onResponderGrant: handleResponderGrant,
      onResponderMove: handleResponderMove,
      onResponderRelease: handleResponderEnd,
      onResponderTerminate: handleResponderCancel,
      onResponderTerminationRequest: handleResponderTerminationRequest,
    };
  const imageContent = RNImage
    ? <RNImage source={{ uri }} style={{ width: "100%", height: "100%" }} resizeMode="contain" accessibilityLabel={label} />
    : <Text style={{ color: c.foregroundMuted, fontSize: base, lineHeight: base + 4 }}>{label}</Text>;
  const placeholderBoxStyle: any = { flex: 1, width: "100%", height: "100%", justifyContent: "center", alignItems: "center", paddingHorizontal: compact ? 24 : 48 };
  let surfaceContent: any;
  if (loadingNow) {
    surfaceContent = (
      <View testID="qa-image-lightbox-loading" style={placeholderBoxStyle}>
        <Text style={{ color: c.foregroundMuted, fontSize: base, lineHeight: base + 4 }}>图片加载中…</Text>
      </View>
    );
  } else if (errorText !== null) {
    surfaceContent = (
      <View testID="qa-image-lightbox-error" accessibilityRole="alert" style={placeholderBoxStyle}>
        <Text style={{ color: c.foregroundMuted, fontSize: base, lineHeight: base + 4, textAlign: "center" }}>{errorText}</Text>
      </View>
    );
  } else if (showImage) {
    surfaceContent = imageContent;
  } else {
    surfaceContent = (
      <View testID="qa-image-lightbox-empty" style={placeholderBoxStyle}>
        <Text style={{ color: c.foregroundMuted, fontSize: base, lineHeight: base + 4 }}>{label}</Text>
      </View>
    );
  }
  // 原生多图水平滑动归外层原生分页器；旧 onTouch* 兜底仅保留在原生单图（不再可能与分页器双触发）。
  const stageTouchProps: Record<string, any> = nativeMode && !multiMode
    ? {
      onTouchStart: handleStageTouchStart,
      onTouchMove: handleStageTouchMove,
      onTouchEnd: handleStageTouchEnd,
      onTouchCancel: handleStageTouchCancel,
    }
    : {};
  const contentContainerStyle: any = {
    flexGrow: 1, justifyContent: "center", alignItems: "center",
    padding: compact ? 12 : 24,
    paddingTop: scrollPaddingTop, paddingBottom: scrollPaddingBottom,
    ...(multiMode && !compact ? { paddingLeft: 80, paddingRight: 80 } : {}),
  };
  const multiNativePager = nativeMode && multiMode;
  const multiWebTrack = !nativeMode && multiMode;
  const resolvedPrevAlt = typeof prevAlt === "string" && prevAlt.trim().length > 0 ? prevAlt.trim() : "上一张";
  const resolvedNextAlt = typeof nextAlt === "string" && nextAlt.trim().length > 0 ? nextAlt.trim() : "下一张";
  const resolvedPrevUri = pagerHasPrev && typeof prevUri === "string" && prevUri.length > 0 ? prevUri : null;
  const resolvedNextUri = pagerHasNext && typeof nextUri === "string" && nextUri.length > 0 ? nextUri : null;
  const neighborImage = (neighborUri: string, neighborAlt: string) => RNImage
    ? <RNImage source={{ uri: neighborUri }} style={{ width: "100%", height: "100%" }} resizeMode="contain" accessibilityLabel={neighborAlt} />
    : <Text style={{ color: c.foregroundMuted, fontSize: base, lineHeight: base + 4, textAlign: "center" }}>{neighborAlt}</Text>;
  const neighborSlotBody = (which: "prev" | "next", exists: boolean, neighborUri: string | null, neighborAlt: string) => {
    if (!exists) return <View testID={`qa-image-lightbox-slot-${which}-empty`} style={{ width: "100%", height: "100%" }} />;
    if (neighborUri) return neighborImage(neighborUri, neighborAlt);
    return (
      <View testID={`qa-image-lightbox-slot-loading-${which}`} style={placeholderBoxStyle}>
        <Text style={{ color: c.foregroundMuted, fontSize: base, lineHeight: base + 4 }}>加载中…</Text>
      </View>
    );
  };
  const renderNeighborSlot = (which: "prev" | "next", exists: boolean, neighborUri: string | null, neighborAlt: string) => (
    <View
      testID={`qa-image-lightbox-slot-${which}`}
      style={{ width: pageWidth, height: "100%", flexShrink: 0, alignSelf: "stretch", justifyContent: "center", alignItems: "center", overflow: "hidden" }}
    >
      {neighborSlotBody(which, exists, neighborUri, neighborAlt)}
    </View>
  );
  const renderCurrentSurface = () => nativeMode ? (
    <View
      testID="qa-image-lightbox-surface"
      accessibilityRole="image"
      accessibilityLabel={label}
      onTouchStart={handleNativeSurfaceTouchStart}
      onTouchEnd={handleNativeSurfaceTouchEnd}
      style={surfaceStyle}
    >
      {surfaceContent}
    </View>
  ) : (
    <Pressable
      testID="qa-image-lightbox-surface"
      accessibilityRole="image"
      accessibilityLabel={label}
      onPress={handleSurfacePress}
      style={surfaceStyle}
    >
      {surfaceContent}
    </Pressable>
  );
  const webTrack = multiWebTrack ? (
    <View
      testID="qa-image-lightbox-track"
      style={{ flexDirection: "row", width: pageWidth * 3, height: "100%", flexShrink: 0, alignSelf: "stretch", transform: [{ translateX: -pageWidth + swipeOffsetX }] }}
    >
      {renderNeighborSlot("prev", pagerHasPrev, resolvedPrevUri, resolvedPrevAlt)}
      <View testID="qa-image-lightbox-slot-current" style={{ width: pageWidth, height: "100%", flexShrink: 0, alignSelf: "stretch", justifyContent: "center", alignItems: "center", overflow: "hidden" }}>
        {renderCurrentSurface()}
      </View>
      {renderNeighborSlot("next", pagerHasNext, resolvedNextUri, resolvedNextAlt)}
    </View>
  ) : null;
  const stageView = (
    <View
      testID="qa-image-lightbox-stage"
      style={{
        flex: 1, alignSelf: "stretch", justifyContent: "center", alignItems: "center",
        ...(multiWebTrack ? { width: "100%", overflow: "hidden" } : {}),
      }}
      onLayout={handleStageLayout}
      {...stageCaptureProps}
      {...stageBubblingProps}
      {...stageTouchProps}
    >
      {multiWebTrack ? (
        <View style={{ width: "100%", flex: 1, minHeight: 0, flexDirection: "row", overflow: "hidden", alignItems: "stretch", justifyContent: "flex-start" }}>
          {webTrack}
        </View>
      ) : renderCurrentSurface()}
    </View>
  );
  const nativeInnerZoomScroll = (
    <ScrollView
      key={`${resetKey}\u0000${innerZoomResetKey}`}
      testID="qa-image-lightbox-scroll"
      style={{ flex: 1, width: "100%", height: "100%" }}
      contentContainerStyle={contentContainerStyle}
      minimumZoomScale={QA_IMAGE_MIN_ZOOM}
      maximumZoomScale={QA_IMAGE_MAX_ZOOM}
      bouncesZoom
      pinchGestureEnabled
      centerContent={nativeMode}
      showsHorizontalScrollIndicator={false}
      showsVerticalScrollIndicator={false}
      scrollEnabled={nativeMode}
      bounces={renderZoomedNow}
      alwaysBounceHorizontal={false}
      alwaysBounceVertical={false}
      onScroll={handleNativeScroll}
      onScrollBeginDrag={handleNativeScroll}
      onScrollEndDrag={handleNativeScroll}
      onMomentumScrollEnd={handleNativeScroll}
      scrollEventThrottle={16}
    >
      {stageView}
    </ScrollView>
  );
  const nativePager = multiNativePager ? (
    <ScrollView
      ref={pagerRef}
      testID="qa-image-lightbox-pager"
      horizontal
      pagingEnabled
      directionalLockEnabled
      bounces
      showsHorizontalScrollIndicator={false}
      showsVerticalScrollIndicator={false}
      scrollEnabled={!renderZoomedNow}
      onLayout={handlePagerLayout}
      onScrollBeginDrag={handlePagerBeginDrag}
      onMomentumScrollEnd={handlePagerMomentumEnd}
      onScrollEndDrag={handlePagerScrollEndDrag}
      contentOffset={{ x: currentPageIndex * pageWidth, y: 0 }}
      style={{ flex: 1, width: "100%", height: "100%" }}
    >
      {pagerHasPrev ? renderNeighborSlot("prev", true, resolvedPrevUri, resolvedPrevAlt) : null}
      <View testID="qa-image-lightbox-slot-current" style={{ width: pageWidth, height: "100%" }}>
        {nativeInnerZoomScroll}
      </View>
      {pagerHasNext ? renderNeighborSlot("next", true, resolvedNextUri, resolvedNextAlt) : null}
    </ScrollView>
  ) : null;
  const webViewportScroll = !nativeMode ? (
    <ScrollView
      testID="qa-image-lightbox-scroll"
      style={{ flex: 1, width: "100%", height: "100%" }}
      contentContainerStyle={contentContainerStyle}
      minimumZoomScale={QA_IMAGE_MIN_ZOOM}
      maximumZoomScale={QA_IMAGE_MAX_ZOOM}
      bouncesZoom
      pinchGestureEnabled
      centerContent={nativeMode}
      showsHorizontalScrollIndicator={false}
      showsVerticalScrollIndicator={false}
      scrollEnabled={nativeMode}
    >
      {stageView}
    </ScrollView>
  ) : null;
  // R256 / REQ-124: bottom clickable filmstrip (full-screen viewer only, multi-image mode).
  const safeFilmstripItems = filmstripVisible ? filmstripItems! : [];
  const filmstripCurrentPosition = safeFilmstripItems.findIndex(item => item && item.index === safeCurrentIndex);
  useEffect(() => {
    if (!filmstripVisible || filmstripCurrentPosition < 0) return;
    const scroller = filmstripRef.current;
    if (!scroller || typeof scroller.scrollTo !== "function") return; // test doubles without scrollTo silently skip
    const viewport = filmstripViewportWidth > 0 ? filmstripViewportWidth : fallbackWindowWidth;
    const stride = filmstripItemWidth + filmstripItemGap;
    const centered = filmstripCurrentPosition * stride - Math.max(0, (viewport - filmstripItemWidth) / 2);
    try { scroller.scrollTo({ x: Math.max(0, centered), y: 0, animated: false }); } catch { /* ignore */ }
  }, [filmstripVisible, filmstripCurrentPosition, filmstripViewportWidth, fallbackWindowWidth]);
  const filmstripElement = filmstripVisible ? (
    <ScrollView
      ref={filmstripRef}
      testID="qa-image-lightbox-filmstrip"
      accessibilityLabel="图片缩略图条"
      horizontal
      showsHorizontalScrollIndicator={false}
      onLayout={(event: any) => {
        const width = Number(event?.nativeEvent?.layout?.width);
        if (Number.isFinite(width) && width > 0) setFilmstripViewportWidth(prev => (Math.abs(prev - width) < 0.5 ? prev : width));
      }}
      style={{ position: "absolute", bottom: filmstripBottom, left: 0, right: 0, zIndex: 102, maxWidth: "100%" }}
      contentContainerStyle={{ flexDirection: "row", alignItems: "center", gap: filmstripItemGap, paddingHorizontal: 12 }}
    >
      {safeFilmstripItems.map(item => {
        if (!item || typeof item.index !== "number" || !Number.isInteger(item.index) || item.index < 0) return null;
        const isCurrent = item.index === safeCurrentIndex;
        const itemLabel = (typeof item.alt === "string" && item.alt.trim().length > 0)
          ? item.alt.trim()
          : (typeof item.fileName === "string" && item.fileName.trim().length > 0 ? item.fileName.trim() : "图片");
        return (
          <Pressable
            key={`${item.key}\u0000${item.index}`}
            testID={`qa-image-lightbox-filmstrip-item-${item.index}`}
            accessibilityRole="button"
            accessibilityLabel={`查看第 ${item.index + 1} 张：${itemLabel}`}
            accessibilityState={{ selected: isCurrent }}
            onPress={() => handleFilmstripSelect(item.index)}
            style={{
              width: filmstripItemWidth, height: filmstripHeight, minWidth: 52, minHeight: 44,
              borderRadius: 10, borderWidth: 2, borderColor: isCurrent ? c.accent : c.border,
              backgroundColor: c.surface1, overflow: "hidden", alignItems: "center", justifyContent: "center",
            }}
          >
            {item.uri ? (
              RNImage ? (
                <RNImage source={{ uri: item.uri }} style={{ width: 52, height: 40, borderRadius: 6 }} resizeMode="cover" accessibilityLabel={itemLabel} />
              ) : (
                <View style={{ width: 52, height: 40, borderRadius: 6, alignItems: "center", justifyContent: "center", backgroundColor: c.surface2 ?? c.surface1 }}>
                  <Text numberOfLines={1} style={{ color: c.foregroundMuted, fontSize: sm, lineHeight: sm + 4 }}>{itemLabel}</Text>
                </View>
              )
            ) : (
              <View
                testID={`qa-image-lightbox-filmstrip-fallback-${item.index}`}
                style={{ width: 52, height: 40, borderRadius: 6, alignItems: "center", justifyContent: "center", backgroundColor: c.surface2 ?? c.surface1 }}
              >
                <Text style={{ color: isCurrent ? c.accent : c.foregroundMuted, fontSize: base, lineHeight: base + 4, fontWeight: "600", fontVariant: ["tabular-nums"] }}>
                  {String(item.index + 1)}
                </Text>
              </View>
            )}
          </Pressable>
        );
      })}
    </ScrollView>
  ) : null;
  const overlayContent = (
    <>
      {/* 兼容别名：既有 R145 浏览器/结构用例仍以 qa-image-preview 定位覆盖层。 */}
      <View testID="qa-image-preview" style={{ flex: 1, width: "100%", height: "100%", backgroundColor: c.surface0 }}>
        {multiNativePager ? nativePager : nativeMode ? nativeInnerZoomScroll : webViewportScroll}

        {multiMode ? (
          <View
            testID="qa-image-lightbox-counter"
            pointerEvents="none"
            style={{ position: "absolute", top: closeTop, left: compact ? 12 : 24, right: compact ? 68 : 80, height: 44, flexDirection: "row", alignItems: "center", zIndex: 104 }}
          >
            <View style={{ height: 32, maxWidth: "100%", paddingHorizontal: 12, borderRadius: 999, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface1, flexDirection: "row", alignItems: "center", gap: 6 }}>
              <Text testID="qa-image-lightbox-counter-text" style={{ color: c.foreground, fontSize: sm, lineHeight: sm + 4, fontWeight: "600", fontVariant: ["tabular-nums"] }}>
                {`${safeCurrentIndex + 1} / ${safeTotalCount}`}
              </Text>
              {sourceHint?.trim() ? (
                <Text testID="qa-image-lightbox-source-hint" numberOfLines={1} style={{ color: c.foregroundMuted, fontSize: sm, lineHeight: sm + 4 }}>
                  {sourceHint.trim()}
                </Text>
              ) : null}
            </View>
          </View>
        ) : null}

        {multiMode && !compact ? (
          <>
            <Pressable
              testID="qa-image-lightbox-prev"
              accessibilityRole="button"
              accessibilityLabel="上一张"
              disabled={!canGoPrev}
              onPress={() => requestNavigate(-1)}
              style={{ position: "absolute", left: 16, top: "50%", marginTop: -22, width: 44, height: 44, minWidth: 44, minHeight: 44, borderRadius: 22, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface1, justifyContent: "center", alignItems: "center", zIndex: 103, opacity: canGoPrev ? 1 : 0.45 }}
            >
              <Text style={{ color: canGoPrev ? c.foreground : c.foregroundMuted, fontSize: 22, lineHeight: 26, fontWeight: "600" }}>{"<"}</Text>
            </Pressable>
            <Pressable
              testID="qa-image-lightbox-next"
              accessibilityRole="button"
              accessibilityLabel="下一张"
              disabled={!canGoNext}
              onPress={() => requestNavigate(1)}
              style={{ position: "absolute", right: 16, top: "50%", marginTop: -22, width: 44, height: 44, minWidth: 44, minHeight: 44, borderRadius: 22, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface1, justifyContent: "center", alignItems: "center", zIndex: 103, opacity: canGoNext ? 1 : 0.45 }}
            >
              <Text style={{ color: canGoNext ? c.foreground : c.foregroundMuted, fontSize: 22, lineHeight: 26, fontWeight: "600" }}>{">"}</Text>
            </Pressable>
          </>
        ) : null}

        {filmstripElement}

        {caption ? (
          <View pointerEvents="none" style={{ position: "absolute", bottom: captionBottom, left: compact ? 12 : 24, right: compact ? 12 : 24, zIndex: 101 }}>
            <Text testID="qa-image-lightbox-caption" numberOfLines={1} style={{ textAlign: "center", color: c.foregroundMuted, fontSize: sm, lineHeight: sm + 4 }}>
              {caption}
            </Text>
          </View>
        ) : null}

        <View
          testID="qa-image-lightbox-controls"
          style={{ position: "absolute", bottom: controlsBottom, left: 0, right: 0, zIndex: 102, flexDirection: "column", justifyContent: "center", alignItems: "center", gap: compactSwipeControls ? 8 : 0, pointerEvents: "box-none" } as any}
        >
          {compactSwipeControls ? (
            // R255：手机紧凑多图无侧边悬浮按钮，底栏上方新增一行 44×44 上一张/下一张兜底点按入口；
            // 与下方缩放栏分行居中，320px/390px 窄屏零横向溢出。
            <View
              testID="qa-image-lightbox-swipe-controls"
              style={{ flexDirection: "row", justifyContent: "center", alignItems: "center", gap: 16, pointerEvents: "box-none" } as any}
            >
              <Pressable
                testID="qa-image-lightbox-prev"
                accessibilityRole="button"
                accessibilityLabel="上一张"
                disabled={!canGoPrev}
                onPress={() => requestNavigate(-1)}
                style={{ ...controlStyle, width: 44, height: 44, minWidth: 44, minHeight: 44, paddingHorizontal: 0, borderRadius: 22, opacity: canGoPrev ? 1 : 0.45 }}
              >
                <Text style={{ color: canGoPrev ? c.foreground : c.foregroundMuted, fontSize: 24, lineHeight: 28, fontWeight: "600" }}>{"‹"}</Text>
              </Pressable>
              <Pressable
                testID="qa-image-lightbox-next"
                accessibilityRole="button"
                accessibilityLabel="下一张"
                disabled={!canGoNext}
                onPress={() => requestNavigate(1)}
                style={{ ...controlStyle, width: 44, height: 44, minWidth: 44, minHeight: 44, paddingHorizontal: 0, borderRadius: 22, opacity: canGoNext ? 1 : 0.45 }}
              >
                <Text style={{ color: canGoNext ? c.foreground : c.foregroundMuted, fontSize: 24, lineHeight: 28, fontWeight: "600" }}>{"›"}</Text>
              </Pressable>
            </View>
          ) : null}
          <View testID="qa-image-lightbox-zoom-controls" style={{ flexDirection: "row", justifyContent: "center", alignItems: "center", gap: 8, pointerEvents: "box-none" } as any}>
            <Pressable
              testID="qa-image-lightbox-zoom-out"
              accessibilityRole="button"
              accessibilityLabel="缩小"
              disabled={atMin}
              onPress={zoomOut}
              style={{ ...controlStyle, opacity: 1 }}
            >
              <Text style={{ color: atMin ? c.foregroundMuted : c.foreground, fontSize: 20, lineHeight: 24 }}>−</Text>
            </Pressable>
            <Pressable
              testID="qa-image-lightbox-zoom-reset"
              accessibilityRole="button"
              accessibilityLabel="重置缩放"
              onPress={resetZoom}
              style={{ ...controlStyle, minWidth: compact ? 60 : 64 }}
            >
              <Text testID="qa-image-lightbox-zoom-percent" style={{ color: c.foreground, fontSize: base, lineHeight: base + 4 }}>{percent}</Text>
            </Pressable>
            <Pressable
              testID="qa-image-lightbox-zoom-in"
              accessibilityRole="button"
              accessibilityLabel="放大"
              disabled={atMax}
              onPress={zoomIn}
              style={{ ...controlStyle, opacity: 1 }}
            >
              <Text style={{ color: atMax ? c.foregroundMuted : c.foreground, fontSize: 20, lineHeight: 24 }}>＋</Text>
            </Pressable>
            {nativeMode && compact ? (
              <Pressable
                testID="qa-image-lightbox-bottom-close"
                accessibilityRole="button"
                accessibilityLabel="关闭"
                onPress={handleClose}
                style={{ ...controlStyle, marginLeft: 4 }}
              >
                <Text style={{ color: c.foreground, fontSize: 22, lineHeight: 26 }}>×</Text>
              </Pressable>
            ) : null}
          </View>
        </View>
      </View>

      <View testID="qa-image-lightbox-close" style={{ position: "absolute", top: closeTop, right: compact ? 12 : 24, zIndex: 104, width: 44, height: 44 }}>
        <Pressable
          testID="qa-image-preview-close"
          accessibilityRole="button"
          accessibilityLabel="关闭大图预览"
          onPress={handleClose}
          hitSlop={8}
          style={{ width: 44, height: 44, borderRadius: 22, backgroundColor: c.surface1, borderWidth: 1, borderColor: c.border, justifyContent: "center", alignItems: "center" }}
        >
          <Text style={{ color: c.foreground, fontSize: 22, lineHeight: 26 }}>×</Text>
        </Pressable>
      </View>
    </>
  );

  // 原生路径根节点是纯 View：绝不包整屏 Pressable 截胡 ScrollView 捏合/拖拽；关闭用右上角 × 按钮。
  if (nativeMode) {
    return (
      <View testID="qa-image-lightbox" accessibilityLabel="大图预览" style={rootStyle}>
        {overlayContent}
      </View>
    );
  }
  return (
    <Pressable
      testID="qa-image-lightbox"
      accessibilityLabel="大图预览"
      onPress={handleBackdropPress}
      style={rootStyle}
      {...rootWebProps}
    >
      {overlayContent}
    </Pressable>
  );
}
