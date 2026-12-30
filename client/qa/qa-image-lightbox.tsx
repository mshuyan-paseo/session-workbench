import { useCallback, useEffect, useRef, useState } from "react";
import * as ReactNative from "react-native";
import { Pressable, ScrollView, Text, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { pinQaImageUri, unpinQaImageUri } from "./qa-image.tsx";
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
 * Blob URL 生命周期严格跟随灯箱挂载：挂载即 pinQaImageUri(uri)，关闭或卸载立即且只 unpin 一次；
 * 切换 uri 时先释放旧引用再钉住新引用。父组件不要再自行 pin，否则会重复计数。
 *
 * 零第三方依赖：仅 React、React Native、宿主类型与仓库内 qa-image.tsx / web.ts。
 */

export const QA_IMAGE_MIN_ZOOM = 1;
export const QA_IMAGE_MAX_ZOOM = 4;
export const QA_IMAGE_DOUBLE_TAP_ZOOM = 2.5;
export const QA_IMAGE_ZOOM_STEP = 0.25;
export const QA_IMAGE_DOUBLE_TAP_WINDOW_MS = 300;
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
/** 每 100px（一个普通滚轮刻度）的缩放增量。 */
const WHEEL_ZOOM_PER_100_PX = 0.25;
const WHEEL_LINE_PX = 33;
const WHEEL_PAGE_PX = 400;
/** 指针必须移动超过该阈值才从 Pressable 接管为拖拽，避免放大后双击复位被微小抖动误判为平移。 */
const DRAG_CLAIM_THRESHOLD_PX = 4;
/** 拖拽结束后的短时间内忽略合成 touchEnd，避免平移被误判成双击。 */
const NATIVE_TAP_SUPPRESS_AFTER_DRAG_MS = 350;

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
}

interface PinToken {
  uri: string;
  active: boolean;
}

export function QaImageLightbox({ uri, alt, fileName, theme, compact, onClose, platform, layout, safeAreaTop }: QaImageLightboxProps) {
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

  const [zoom, setZoomState] = useState<number>(QA_IMAGE_MIN_ZOOM);
  const zoomRef = useRef<number>(QA_IMAGE_MIN_ZOOM);
  const [pan, setPanState] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const panRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  const viewportRef = useRef<QaImageViewport>({ width: 0, height: 0 });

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
      return;
    }
    // 缩小/切换缩放比时同步收紧已有平移，平移范围始终跟随当前缩放比例。
    const clamped = clampPanForZoom(panRef.current, next, viewportRef.current);
    if (clamped.x !== panRef.current.x || clamped.y !== panRef.current.y) setPan(clamped);
  }, [setPan]);

  // ---- pinQaImageUri 生命周期：挂载钉住、关闭/卸载/切换 uri 立即释放，幂等不重复 unpin。 ----
  const pinTokenRef = useRef<PinToken | null>(null);
  useEffect(() => {
    const token: PinToken = { uri, active: true };
    pinTokenRef.current = token;
    pinQaImageUri(uri);
    return () => {
      if (token.active) {
        token.active = false;
        unpinQaImageUri(token.uri);
      }
      if (pinTokenRef.current === token) pinTokenRef.current = null;
    };
  }, [uri]);

  const releasePin = useCallback(() => {
    const token = pinTokenRef.current;
    if (token?.active) {
      token.active = false;
      unpinQaImageUri(token.uri);
    }
  }, []);

  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const handleClose = useCallback(() => {
    releasePin();
    onCloseRef.current?.();
  }, [releasePin]);

  // 新图片从 1x/居中开始，清空上张图的缩放、平移、拖拽与双击计时。
  const lastTapAtRef = useRef<number | null>(null);
  const dragRef = useRef<{ x: number; y: number; baseX: number; baseY: number } | null>(null);
  const draggedSinceLastPressRef = useRef(false);
  const lastDragMovedAtRef = useRef<number | null>(null);
  const lastDragPointRef = useRef<{ x: number; y: number } | null>(null);
  const multiTouchGestureRef = useRef(false);
  useEffect(() => {
    zoomRef.current = QA_IMAGE_MIN_ZOOM;
    setZoomState(QA_IMAGE_MIN_ZOOM);
    panRef.current = { x: 0, y: 0 };
    setPanState({ x: 0, y: 0 });
    dragRef.current = null;
    pointerStartRef.current = null;
    lastTapAtRef.current = null;
    draggedSinceLastPressRef.current = false;
    lastDragMovedAtRef.current = null;
    lastDragPointRef.current = null;
    multiTouchGestureRef.current = false;
  }, [uri]);

  // ---- Web 键盘：Esc 关闭（全局 keydown + 根 onKeyDown，同一 DOM 事件只处理一次）。 ----
  const seenKeysRef = useRef<WeakSet<object>>(new WeakSet<object>());
  const handleKeyDown = useCallback((event: any) => {
    if (!isEscapeKey(event)) return;
    const dom = asDomEvent(event);
    if (dom) {
      if (seenKeysRef.current.has(dom)) return;
      seenKeysRef.current.add(dom);
    }
    try { event?.preventDefault?.(); } catch { /* ignore */ }
    handleClose();
  }, [handleClose]);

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
      applyZoom(toggleDoubleTapZoom(zoomRef.current), true);
      return;
    }
    lastTapAtRef.current = now;
  }, [applyZoom, handleClose, pointInsideRenderedImage]);

  const handleBackdropPress = useCallback((event: any) => {
    const raw = event?.nativeEvent && typeof event.nativeEvent === "object" ? event.nativeEvent : event;
    const target: any = raw?.target ?? event?.target ?? null;
    if (target && typeof target.closest === "function") {
      if (target.closest('[data-testid="qa-image-lightbox-surface"]')) return;
      if (target.closest('[data-testid="qa-image-lightbox-controls"]')) return;
      if (target.closest('[data-testid="qa-image-lightbox-close"]')) return;
    }
    handleClose();
  }, [handleClose]);

  // ---- 拖拽平移：仅 zoom > 1 时接管 responder；1x 时完全不改变 transform。 ----
  const pointerStartRef = useRef<{ x: number; y: number } | null>(null);
  const rememberPointerStart = useCallback((event: any) => {
    if (touchCountOf(event) >= 2) {
      pointerStartRef.current = null;
      return false;
    }
    const p = pointOf(event);
    pointerStartRef.current = { x: p.x, y: p.y };
    return false;
  }, []);
  const shouldClaimDrag = useCallback((event: any) => {
    if (touchCountOf(event) >= 2) {
      pointerStartRef.current = null;
      return false;
    }
    if (zoomRef.current <= QA_IMAGE_MIN_ZOOM) return false;
    if (!event) return true;
    const p = pointOf(event);
    const start = pointerStartRef.current;
    if (!start) {
      // 宿主未派发 start capture 时，以本次 move 为原点，后续移动到阈值再接管。
      pointerStartRef.current = { x: p.x, y: p.y };
      return false;
    }
    return Math.hypot(p.x - start.x, p.y - start.y) >= DRAG_CLAIM_THRESHOLD_PX;
  }, []);
  const handleResponderGrant = useCallback((event: any) => {
    if (touchCountOf(event) >= 2 || zoomRef.current <= QA_IMAGE_MIN_ZOOM) {
      dragRef.current = null;
      return;
    }
    pointerStartRef.current = null;
    const p = pointOf(event);
    dragRef.current = { x: p.x, y: p.y, baseX: panRef.current.x, baseY: panRef.current.y };
  }, []);

  const handleResponderMove = useCallback((event: any) => {
    if (touchCountOf(event) >= 2) {
      dragRef.current = null;
      return;
    }
    const drag = dragRef.current;
    if (!drag || zoomRef.current <= QA_IMAGE_MIN_ZOOM) return;
    draggedSinceLastPressRef.current = true;
    lastDragMovedAtRef.current = Date.now();
    const p = pointOf(event);
    lastDragPointRef.current = { x: p.x, y: p.y };
    const raw = { x: drag.baseX + (p.x - drag.x), y: drag.baseY + (p.y - drag.y) };
    setPan(clampPanForZoom(raw, zoomRef.current, viewportRef.current));
  }, [setPan]);

  const handleResponderEnd = useCallback(() => {
    dragRef.current = null;
    pointerStartRef.current = null;
    // Suppress only the synthetic click that belongs to this drag gesture (same task); later taps work normally.
    if (draggedSinceLastPressRef.current) {
      lastDragMovedAtRef.current = Date.now();
      Promise.resolve().then(() => { draggedSinceLastPressRef.current = false; });
    }
  }, []);

  const handleStageLayout = useCallback((event: any) => {
    const layout = event?.nativeEvent?.layout;
    const width = Number(layout?.width);
    const height = Number(layout?.height);
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return;
    viewportRef.current = { width, height };
    if (zoomRef.current > QA_IMAGE_MIN_ZOOM) {
      const clamped = clampPanForZoom(panRef.current, zoomRef.current, viewportRef.current);
      if (clamped.x !== panRef.current.x || clamped.y !== panRef.current.y) setPan(clamped);
    }
  }, [setPan]);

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
  }, [handleSurfacePress]);

  const zoomOut = useCallback(() => {
    applyZoom(stepZoom(zoomRef.current, -QA_IMAGE_ZOOM_STEP));
  }, [applyZoom]);
  const zoomIn = useCallback(() => {
    applyZoom(stepZoom(zoomRef.current, QA_IMAGE_ZOOM_STEP));
  }, [applyZoom]);
  const resetZoom = useCallback(() => {
    lastTapAtRef.current = null;
    dragRef.current = null;
    applyZoom(QA_IMAGE_MIN_ZOOM, true);
  }, [applyZoom]);

  const label = alt?.trim() || fileName?.trim() || "大图预览";
  const caption = fileName?.trim() || alt?.trim() || "";
  const percent = formatZoomPercent(zoom);
  const atMin = zoom <= QA_IMAGE_MIN_ZOOM;
  const atMax = zoom >= QA_IMAGE_MAX_ZOOM;
  const controlHeight = compact ? 44 : 40;
  const controlsBottom = compact ? (nativeMode ? QA_IMAGE_NATIVE_COMPACT_BOTTOM_INSET : 16) : 24;
  const captionBottom = controlsBottom + controlHeight + (compact ? 16 : 14);
  // R249：原生上下对称留白，同时让右上角 44×44 关闭按钮（closeTop+44+8）完整落在内容区之外，
  // 且不低于底栏占位（controlsBottom+controlHeight+8），小安全区下舞台也绝不与底栏重叠；
  // Web/桌面继续沿用既有顶部/底部内边距，不改动任何缩放/平移/捏合几何。
  const scrollPaddingTop = nativeMode ? Math.max(compact ? 12 : 24, closeTop + 44 + 8, controlsBottom + controlHeight + 8) : (compact ? 12 : 24);
  const scrollPaddingBottom = nativeMode ? scrollPaddingTop : (compact ? 12 : 76);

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
  // R191：原生 1x 完全不挂 capture responder；放大后也只接管单指拖拽，touches>=2 一律拒绝交给原生捏合。
  const stageCaptureProps: Record<string, any> = nativeMode
    ? (zoom > QA_IMAGE_MIN_ZOOM
      ? { onStartShouldSetResponderCapture: rememberPointerStart, onMoveShouldSetResponderCapture: shouldClaimDrag }
      : {})
    : { onStartShouldSetResponderCapture: rememberPointerStart, onMoveShouldSetResponderCapture: shouldClaimDrag };
  const imageContent = RNImage
    ? <RNImage source={{ uri }} style={{ width: "100%", height: "100%" }} resizeMode="contain" accessibilityLabel={label} />
    : <Text style={{ color: c.foregroundMuted, fontSize: base, lineHeight: base + 4 }}>{label}</Text>;
  const overlayContent = (
    <>
      {/* 兼容别名：既有 R145 浏览器/结构用例仍以 qa-image-preview 定位覆盖层。 */}
      <View testID="qa-image-preview" style={{ flex: 1, width: "100%", height: "100%", backgroundColor: c.surface0 }}>
        <ScrollView
          testID="qa-image-lightbox-scroll"
          style={{ flex: 1, width: "100%", height: "100%" }}
          contentContainerStyle={{ flexGrow: 1, justifyContent: "center", alignItems: "center", padding: compact ? 12 : 24, paddingTop: scrollPaddingTop, paddingBottom: scrollPaddingBottom }}
          minimumZoomScale={QA_IMAGE_MIN_ZOOM}
          maximumZoomScale={QA_IMAGE_MAX_ZOOM}
          bouncesZoom
          pinchGestureEnabled
          centerContent={nativeMode}
          showsHorizontalScrollIndicator={false}
          showsVerticalScrollIndicator={false}
          scrollEnabled={nativeMode}
        >
          <View
            testID="qa-image-lightbox-stage"
            style={{ flex: 1, alignSelf: "stretch", justifyContent: "center", alignItems: "center" }}
            onLayout={handleStageLayout}
            onStartShouldSetResponder={rememberPointerStart}
            onMoveShouldSetResponder={shouldClaimDrag}
            {...stageCaptureProps}
            onResponderGrant={handleResponderGrant}
            onResponderMove={handleResponderMove}
            onResponderRelease={handleResponderEnd}
            onResponderTerminate={handleResponderEnd}
            onResponderTerminationRequest={() => true}
          >
            {nativeMode ? (
              <View
                testID="qa-image-lightbox-surface"
                accessibilityRole="image"
                accessibilityLabel={label}
                onTouchStart={handleNativeSurfaceTouchStart}
                onTouchEnd={handleNativeSurfaceTouchEnd}
                style={surfaceStyle}
              >
                {imageContent}
              </View>
            ) : (
              <Pressable
                testID="qa-image-lightbox-surface"
                accessibilityRole="image"
                accessibilityLabel={label}
                onPress={handleSurfacePress}
                style={surfaceStyle}
              >
                {imageContent}
              </Pressable>
            )}
          </View>
        </ScrollView>

        {caption ? (
          <View pointerEvents="none" style={{ position: "absolute", bottom: captionBottom, left: compact ? 12 : 24, right: compact ? 12 : 24, zIndex: 101 }}>
            <Text testID="qa-image-lightbox-caption" numberOfLines={1} style={{ textAlign: "center", color: c.foregroundMuted, fontSize: sm, lineHeight: sm + 4 }}>
              {caption}
            </Text>
          </View>
        ) : null}

        <View
          testID="qa-image-lightbox-controls"
          style={{ position: "absolute", bottom: controlsBottom, left: 0, right: 0, zIndex: 102, flexDirection: "row", justifyContent: "center", alignItems: "center", gap: 8, pointerEvents: "box-none" } as any}
        >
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
