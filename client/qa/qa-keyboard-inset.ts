/**
 * R163 问答专注页软键盘避让纯函数内核（零 React/RN/DOM 副作用，可被 Node 单测直接驱动）。
 *
 * 设计目标：外层容器按真实被键盘遮挡高度整体上移，同时不重复顶起已经由原生 adjustResize /
 * 宿主 KeyboardAvoiding / 移动端浏览器自动收缩的容器；键盘收起立即归零。
 *  - 原生 iOS/Android：Keyboard 事件给出键盘高度；用 onLayout 记录无键盘基准高度，扣除容器已收缩量
 *    （及调用方已处理的安全区 safeAreaBottom），只补残余差额。
 *  - 移动端 Web：visualViewport 收缩即真实遮挡 = max(0, innerHeight - (vv.height + vv.offsetTop))；
 *    >40px 才生效；若根容器高度已经等于 vv.height 说明布局已自行收缩，不再叠加 padding。
 *  - 实际事件订阅/状态由 client/qa/qa-focus.tsx 的 useKeyboardInset 完成；本模块保持确定性。
 */

export const QA_KEYBOARD_WEB_THRESHOLD_PX = 40;
export const QA_KEYBOARD_SHRINK_TOLERANCE_PX = 2;
export type QaKeyboardSource = "none" | "native" | "visualViewport";

export interface QaKeyboardResolution {
  /** 应设置到 qa-focus-screen 外层容器的 paddingBottom（px）。 */
  paddingBottom: number;
  /** 当前有效键盘高度（用于判断 0→>0 并触发聚焦输入框滚动）；收起时为 0。 */
  keyboardHeight: number;
  /** 键盘是否处于弹起/生效状态（原生原始高度 >0；Web 遮挡 >40px）。 */
  active: boolean;
  /** 容器/布局已自行收缩覆盖遮挡，因而不重复叠加 paddingBottom。 */
  alreadyAdjusted: boolean;
  source: QaKeyboardSource;
}

export interface QaWebKeyboardInput {
  windowInnerHeight: number;
  viewportHeight: number | null | undefined;
  viewportOffsetTop?: number;
  containerHeight?: number;
}

export interface QaNativeKeyboardInput {
  nativeKeyboardHeight: number;
  containerHeight?: number;
  baselineHeight?: number | null;
  safeAreaBottom?: number;
}

export interface QaKeyboardInsetInput {
  platform?: string | null;
  nativeKeyboardHeight?: number;
  containerHeight?: number;
  baselineHeight?: number | null;
  safeAreaBottom?: number;
  windowInnerHeight?: number;
  viewportHeight?: number | null;
  viewportOffsetTop?: number;
  viewportPresent?: boolean;
}

export interface QaWebViewportMetrics {
  present: boolean;
  innerHeight: number;
  height: number;
  offsetTop: number;
}

function roundPx(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function zero(source: QaKeyboardSource): QaKeyboardResolution {
  return { paddingBottom: 0, keyboardHeight: 0, active: false, alreadyAdjusted: false, source };
}

/** 键盘高度归一：仅接受有限非负数（容忍数字字符串），其余一律视作 0。 */
export function normalizeKeyboardHeight(value: unknown): number {
  if (typeof value !== "number" && typeof value !== "string") return 0;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return roundPx(n);
}

/** Web 真实被软键盘遮挡的底部高度：innerHeight - (visualViewport.height + offsetTop)，下限 0。 */
export function computeVisualViewportObscured(innerHeight: number, viewportHeight: number, viewportOffsetTop = 0): number {
  if (!Number.isFinite(innerHeight) || !Number.isFinite(viewportHeight) || !Number.isFinite(viewportOffsetTop)) return 0;
  return roundPx(Math.max(0, innerHeight - (viewportHeight + viewportOffsetTop)));
}

/** 移动端 Web：遮挡 >40px 生效；若 qa-focus-screen 根高度已经与 vv.height 一致，则不再重复叠加。 */
export function resolveWebKeyboardInset(input: QaWebKeyboardInput): QaKeyboardResolution {
  const innerHeight = Number.isFinite(input.windowInnerHeight) ? input.windowInnerHeight : 0;
  const viewportHeight = input.viewportHeight;
  if (typeof viewportHeight !== "number" || !Number.isFinite(viewportHeight)) return zero("none");
  const offsetTop = typeof input.viewportOffsetTop === "number" && Number.isFinite(input.viewportOffsetTop) ? input.viewportOffsetTop : 0;
  const raw = computeVisualViewportObscured(innerHeight, viewportHeight, offsetTop);
  if (!(raw > QA_KEYBOARD_WEB_THRESHOLD_PX)) return zero("visualViewport");
  const containerHeight = typeof input.containerHeight === "number" && Number.isFinite(input.containerHeight) && input.containerHeight > 0 ? input.containerHeight : 0;
  const alreadyAdjusted = containerHeight > 0 && Math.abs(containerHeight - viewportHeight) <= QA_KEYBOARD_SHRINK_TOLERANCE_PX;
  return {
    paddingBottom: alreadyAdjusted ? 0 : raw,
    keyboardHeight: raw,
    active: true,
    alreadyAdjusted,
    source: "visualViewport",
  };
}

/**
 * 原生 iOS/Android：键盘高度先扣除调用方已在底部处理的安全区；若布局已 shrunk（基线高度 - 当前高度），
 * 只补剩余差额；已完全覆盖则 paddingBottom=0，绝不双重叠加。键盘隐藏（raw=0）立即归零。
 */
export function resolveNativeKeyboardInset(input: QaNativeKeyboardInput): QaKeyboardResolution {
  const raw = normalizeKeyboardHeight(input.nativeKeyboardHeight);
  if (raw <= 0) return zero("native");
  const safeAreaBottom = normalizeKeyboardHeight(input.safeAreaBottom ?? 0);
  const effective = roundPx(Math.max(0, raw - safeAreaBottom));
  const baseline = typeof input.baselineHeight === "number" && Number.isFinite(input.baselineHeight) && input.baselineHeight > 0 ? input.baselineHeight : 0;
  const container = typeof input.containerHeight === "number" && Number.isFinite(input.containerHeight) && input.containerHeight > 0 ? input.containerHeight : 0;
  const shrunk = baseline > 0 && container > 0 ? Math.max(0, baseline - container) : 0;
  const residual = roundPx(Math.max(0, effective - shrunk));
  if (residual <= QA_KEYBOARD_SHRINK_TOLERANCE_PX) {
    return { paddingBottom: 0, keyboardHeight: raw, active: true, alreadyAdjusted: true, source: "native" };
  }
  return { paddingBottom: residual, keyboardHeight: raw, active: true, alreadyAdjusted: false, source: "native" };
}

/** 平台分发：iOS/Android 只走原生 Keyboard；Web 只走 visualViewport；无可用信息 fail-closed 为 0。 */
export function resolveKeyboardInset(input: QaKeyboardInsetInput = {}): QaKeyboardResolution {
  const platform = typeof input.platform === "string" ? input.platform.toLowerCase() : "";
  if (platform === "ios" || platform === "android") {
    return resolveNativeKeyboardInset({
      nativeKeyboardHeight: input.nativeKeyboardHeight ?? 0,
      containerHeight: input.containerHeight ?? 0,
      baselineHeight: input.baselineHeight ?? null,
      safeAreaBottom: input.safeAreaBottom ?? 0,
    });
  }
  const viewportAvailable = input.viewportPresent === true && typeof input.viewportHeight === "number" && Number.isFinite(input.viewportHeight);
  if (platform === "web") {
    if (input.viewportPresent === false || !viewportAvailable) return zero("none");
    return resolveWebKeyboardInset({
      windowInnerHeight: input.windowInnerHeight ?? 0,
      viewportHeight: input.viewportHeight ?? null,
      viewportOffsetTop: input.viewportOffsetTop ?? 0,
      containerHeight: input.containerHeight ?? 0,
    });
  }
  if (viewportAvailable) {
    return resolveWebKeyboardInset({
      windowInnerHeight: input.windowInnerHeight ?? 0,
      viewportHeight: input.viewportHeight ?? null,
      viewportOffsetTop: input.viewportOffsetTop ?? 0,
      containerHeight: input.containerHeight ?? 0,
    });
  }
  return zero("none");
}

/** 各平台原生 Keyboard 事件名（iOS 用 will* 抢先于动画上移；Android 用 did*）。 */
export function qaKeyboardEventNames(platform: string | null | undefined): readonly string[] {
  if (platform === "ios") return ["keyboardWillShow", "keyboardWillHide", "keyboardWillChangeFrame"];
  if (platform === "android") return ["keyboardDidShow", "keyboardDidHide"];
  return [];
}

/** 从 Keyboard 事件安全的提取 endCoordinates.height；隐藏事件显式归零，畸形事件保留上次有效高度。 */
export function nextNativeKeyboardHeight(platform: string | null | undefined, eventName: string, event: unknown, previousHeight = 0): number {
  void platform;
  if (eventName === "keyboardWillHide" || eventName === "keyboardDidHide") return 0;
  const coordinates = (event as { endCoordinates?: { height?: unknown } } | null | undefined)?.endCoordinates;
  const raw = coordinates?.height;
  if (raw === undefined || raw === null || (typeof raw !== "number" && typeof raw !== "string")) return normalizeKeyboardHeight(previousHeight);
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return normalizeKeyboardHeight(previousHeight);
  return normalizeKeyboardHeight(n);
}

/** 安全读取 window.visualViewport；缺失/畸形不抛异常并 fail-closed 为未弹键盘。 */
export function readWebViewport(win: unknown): QaWebViewportMetrics {
  const w = win as { innerHeight?: unknown; visualViewport?: { height?: unknown; offsetTop?: unknown } | null } | null | undefined;
  const vv = w?.visualViewport;
  if (!w || !vv || typeof vv.height !== "number" || !Number.isFinite(vv.height)) {
    return { present: false, innerHeight: 0, height: 0, offsetTop: 0 };
  }
  const inner = typeof w.innerHeight === "number" && Number.isFinite(w.innerHeight) ? w.innerHeight : 0;
  const offset = typeof vv.offsetTop === "number" && Number.isFinite(vv.offsetTop) ? vv.offsetTop : 0;
  return { present: true, innerHeight: inner, height: vv.height, offsetTop: offset };
}
