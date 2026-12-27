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
/** R2 F-03：无键盘态 onLayout 突缩（窗口未缩小）的预收缩最小幅度（px），用于识别 Android adjustResize 先于 keyboardDidShow 到达。 */
export const QA_KEYBOARD_PRE_SHRINK_MIN_DELTA_PX = 80;
/** R2 F-03：等待随后 keyboardDidShow 到达的最长保留窗口（ms）；超时无键盘事件则按纯非键盘布局缩小收敛基准。 */
export const QA_KEYBOARD_PRE_SHRINK_WINDOW_MS = 600;
/** R2 F-03：容器收缩量与键盘通知高度的容差（px）与比例下限，满足任一即认定系统 adjustResize 已完成收缩。 */
export const QA_KEYBOARD_ADJUST_RESIZE_TOLERANCE_PX = 48;
export const QA_KEYBOARD_ADJUST_RESIZE_RATIO = 0.75;
/** R192 必修 2：iOS 全面屏底部安全区合理上限（典型 20~34px），用于从实测容器底边距辨别安全区而不误伤非全屏弹窗。 */
export const QA_IOS_SAFE_AREA_BOTTOM_MAX_PX = 64;
/**
 * v0.8.12：当 Dimensions.get("screen") / 坐标系屏幕高度不可用（<=0/非有限）时，真实有限正数键盘高度（常见 216~380px，
 * 含候选栏/外接键盘可更高）仍必须生效，只用该保守安全上限封顶，绝不再归零。
 */
export const QA_KEYBOARD_FALLBACK_MAX_HEIGHT_PX = 1200;
export type QaKeyboardSource = "none" | "native" | "visualViewport";

export interface QaIosSafeAreaBottomInput {
  readonly platform?: string | null;
  /** 显式传入的底部安全区（含 0）；只要为有限非负数即作为最高优先级权威值。 */
  readonly explicitSafeAreaBottom?: number;
  /** 宿主 layout.safeAreaInsets.bottom / layout.insets.bottom。 */
  readonly layoutInsetsBottom?: number | null;
  /** iOS 容器经 measureInWindow 实测的底边坐标 y + height。 */
  readonly containerBottomInWindow?: number | null;
  /** 当前窗口高度。 */
  readonly windowHeight?: number | null;
}

/** 安全提取宿主 layout 对象中的底部安全区（支持 safeAreaInsets.bottom 与 insets.bottom）。 */
export function extractLayoutSafeAreaBottom(layout: unknown): number | null {
  if (!layout || typeof layout !== "object") return null;
  const obj = layout as { safeAreaInsets?: { bottom?: unknown } | null; insets?: { bottom?: unknown } | null };
  const raw = obj.safeAreaInsets?.bottom ?? obj.insets?.bottom;
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) return null;
  return roundPx(raw);
}

/**
 * R192 必修 2：统一推导 iOS 键盘避让应扣除的底部安全区（键盘高度与安全区只计一次）。
 *  1) 显式 runtime.safeAreaBottom（含 0）最高优先，不覆盖显式调用方契约；
 *  2) 宿主 layout.safeAreaInsets.bottom / layout.insets.bottom 其次；
 *  3) iOS 原生上用容器 measureInWindow 实测的底边与窗口底边差值（[1, 64]px）精确扣除外层 SafeAreaView 留白，
 *     外层撤回安全区使底边贴屏底时自动归 0，非全面屏/Android/Web 零误扣。
 */
export function inferIosSafeAreaBottom(input: QaIosSafeAreaBottomInput): number {
  if (typeof input.explicitSafeAreaBottom === "number" && Number.isFinite(input.explicitSafeAreaBottom) && input.explicitSafeAreaBottom >= 0) {
    return roundPx(input.explicitSafeAreaBottom);
  }
  const platform = typeof input.platform === "string" ? input.platform.toLowerCase() : "";
  if (platform !== "ios") return 0;
  if (typeof input.layoutInsetsBottom === "number" && Number.isFinite(input.layoutInsetsBottom) && input.layoutInsetsBottom > 0) {
    return roundPx(Math.min(input.layoutInsetsBottom, QA_IOS_SAFE_AREA_BOTTOM_MAX_PX));
  }
  const winH = typeof input.windowHeight === "number" && Number.isFinite(input.windowHeight) && input.windowHeight > 0 ? input.windowHeight : 0;
  const bottom = typeof input.containerBottomInWindow === "number" && Number.isFinite(input.containerBottomInWindow) && input.containerBottomInWindow > 0 ? input.containerBottomInWindow : 0;
  if (winH > 0 && bottom > 0) {
    const gap = roundPx(winH - bottom);
    if (gap >= 1 && gap <= QA_IOS_SAFE_AREA_BOTTOM_MAX_PX) return gap;
  }
  return 0;
}

export interface QaNativeLayoutGeometry {
  readonly windowHeight: number;
  readonly containerHeight: number;
  readonly baselineHeight: number | null;
  readonly chromeHeight: number;
  readonly pendingShrinkBaselineHeight: number | null;
  readonly pendingShrinkLayoutHeight: number | null;
  readonly pendingShrinkAt: number | null;
}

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
  /**
   * v0.8.12：iOS 上容器底边经 measureInWindow 实测仍被键盘覆盖时，容器高度的表观收缩只是自身 padding 引起的
   * onLayout 回读，不得当作系统 adjustResize/KeyboardAvoiding 已完成收缩而把 paddingBottom 清 0。
   */
  ignoreContainerShrink?: boolean;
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
  ignoreContainerShrink?: boolean;
}

export interface QaWebViewportMetrics {
  present: boolean;
  innerHeight: number;
  height: number;
  offsetTop: number;
}

function roundPx(value: number): number {
  if (!Number.isFinite(value)) return 0;
  const scaled = value * 1000;
  // W-01: huge finite values such as 1e306 / Number.MAX_VALUE overflow the scaled product.
  // They are already integral to far beyond sub-pixel precision, so keep the finite value as-is.
  if (!Number.isFinite(scaled)) return value;
  const rounded = Math.round(scaled) / 1000;
  return Number.isFinite(rounded) ? rounded : value;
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

/**
 * r3 F-242-R2-02 + v0.8.12: the single authoritative native height bound. Every native return path,
 * including malformed-frame previousHeight fallback and height-only frames, must pass through here.
 *  - finite positive screenHeight: [0, screenHeight]（保持原有旋转/横竖屏封顶）；
 *  - screenHeight 不可用（0/负数/非有限/缺失）：绝不把有限正数键盘高度归零，改用
 *    QA_KEYBOARD_FALLBACK_MAX_HEIGHT_PX（1200）作为安全上限；零/负数/非有限 height 仍归一为 0。
 * 所有输出均为有限值。
 */
export function clampKeyboardHeightToScreen(height: unknown, screenHeight: unknown): number {
  const normalized = normalizeKeyboardHeight(height);
  if (normalized <= 0) return 0;
  const upper = typeof screenHeight === "number" && Number.isFinite(screenHeight) && screenHeight > 0
    ? screenHeight
    : QA_KEYBOARD_FALLBACK_MAX_HEIGHT_PX;
  return roundPx(Math.min(normalized, upper));
}

/**
 * Web 真实被软键盘遮挡的底部高度：innerHeight - (clamp(height) + clamp(offsetTop))。
 * R169-r2 KB-S1：负 height / 负 offsetTop 与超过 innerHeight 的值统一钳制到 [0, innerHeight]，
 * 最终遮挡也严格落在 [0, innerHeight]，绝不因畸形负值产生超过整屏的 padding。
 */
export function computeVisualViewportObscured(innerHeight: number, viewportHeight: number, viewportOffsetTop = 0): number {
  if (!Number.isFinite(innerHeight) || !Number.isFinite(viewportHeight) || !Number.isFinite(viewportOffsetTop)) return 0;
  const safeInner = Math.max(0, innerHeight);
  const clampViewport = (value: number) => Math.min(safeInner, Math.max(0, value));
  const height = clampViewport(viewportHeight);
  const offsetTop = clampViewport(viewportOffsetTop);
  return roundPx(clampViewport(safeInner - (height + offsetTop)));
}

/** 移动端 Web：遮挡 >40px 生效；若 qa-focus-screen 根高度已经与 vv.height 一致，则不再重复叠加。 */
export function resolveWebKeyboardInset(input: QaWebKeyboardInput): QaKeyboardResolution {
  const innerHeight = Number.isFinite(input.windowInnerHeight) ? Math.max(0, input.windowInnerHeight) : 0;
  const viewportHeight = input.viewportHeight;
  if (typeof viewportHeight !== "number" || !Number.isFinite(viewportHeight)) return zero("none");
  // W-02: a non-finite offsetTop poisons the whole visualViewport frame — never treat it as 0
  // and keep calculating a large positive padding from height alone.
  if (input.viewportOffsetTop !== undefined && (typeof input.viewportOffsetTop !== "number" || !Number.isFinite(input.viewportOffsetTop))) return zero("none");
  const offsetTop = input.viewportOffsetTop ?? 0;
  const raw = computeVisualViewportObscured(innerHeight, viewportHeight, offsetTop);
  if (!(raw > QA_KEYBOARD_WEB_THRESHOLD_PX)) return zero("visualViewport");
  const containerHeight = typeof input.containerHeight === "number" && Number.isFinite(input.containerHeight) && input.containerHeight > 0 ? input.containerHeight : 0;
  const boundedViewportHeight = Math.min(innerHeight, Math.max(0, viewportHeight));
  const alreadyAdjusted = containerHeight > 0 && Math.abs(containerHeight - boundedViewportHeight) <= QA_KEYBOARD_SHRINK_TOLERANCE_PX;
  return {
    paddingBottom: alreadyAdjusted ? 0 : raw,
    keyboardHeight: raw,
    active: true,
    alreadyAdjusted,
    source: "visualViewport",
  };
}

/** 从 Dimensions.get("window") / Dimensions change 事件 / 数值中安全提取正窗口高度。 */
export function extractWindowHeight(input: unknown): number {
  if (typeof input === "number" || typeof input === "string") return normalizeKeyboardHeight(input);
  if (!input || typeof input !== "object") return 0;
  const obj = input as { window?: { height?: unknown } | null; height?: unknown };
  const nested = obj.window && typeof obj.window === "object" ? obj.window.height : undefined;
  return normalizeKeyboardHeight(nested !== undefined ? nested : obj.height);
}

/** R2 F-02/F-03：创建原生布局几何状态（未测布局前 chromeHeight 默认 0）。 */
export function createNativeLayoutGeometry(windowHeight?: unknown): QaNativeLayoutGeometry {
  return {
    windowHeight: extractWindowHeight(windowHeight),
    containerHeight: 0,
    baselineHeight: null,
    chromeHeight: 0,
    pendingShrinkBaselineHeight: null,
    pendingShrinkLayoutHeight: null,
    pendingShrinkAt: null,
  };
}

/**
 * R2 F-03：处理原生 onLayout 高度。
 *  - 键盘已可见时只更新 containerHeight，不污染 baselineHeight。
 *  - 无键盘态下若容器突缩 >= 80px（且窗口并未缩小），暂留收缩前 baselineHeight 等待短窗口内 keyboardDidShow 确认；
 *    其余正常布局变化立即更新 baselineHeight 与固定顶栏占用 chromeHeight。
 */
export function applyNativeLayoutHeight(
  geom: QaNativeLayoutGeometry,
  layoutHeight: number,
  nowMs = Date.now(),
  keyboardVisible = false,
): QaNativeLayoutGeometry {
  if (typeof layoutHeight !== "number" || !Number.isFinite(layoutHeight) || layoutHeight <= 0) return geom;
  const h = roundPx(layoutHeight);
  if (keyboardVisible) {
    if (geom.containerHeight === h) return geom;
    return { ...geom, containerHeight: h };
  }
  if (geom.baselineHeight !== null && geom.baselineHeight - h >= QA_KEYBOARD_PRE_SHRINK_MIN_DELTA_PX) {
    const pendingBaseline = geom.pendingShrinkBaselineHeight ?? geom.baselineHeight;
    const pendingAt = geom.pendingShrinkAt ?? (Number.isFinite(nowMs) ? nowMs : Date.now());
    if (
      geom.containerHeight === h
      && geom.pendingShrinkBaselineHeight === pendingBaseline
      && geom.pendingShrinkLayoutHeight === h
      && geom.pendingShrinkAt === pendingAt
    ) return geom;
    return {
      ...geom,
      containerHeight: h,
      pendingShrinkBaselineHeight: pendingBaseline,
      pendingShrinkLayoutHeight: h,
      pendingShrinkAt: pendingAt,
    };
  }
  const chromeHeight = geom.windowHeight > 0 ? roundPx(Math.max(0, geom.windowHeight - h)) : geom.chromeHeight;
  if (
    geom.containerHeight === h
    && geom.baselineHeight === h
    && geom.chromeHeight === chromeHeight
    && geom.pendingShrinkAt === null
    && geom.pendingShrinkBaselineHeight === null
    && geom.pendingShrinkLayoutHeight === null
  ) return geom;
  return {
    ...geom,
    containerHeight: h,
    baselineHeight: h,
    chromeHeight,
    pendingShrinkBaselineHeight: null,
    pendingShrinkLayoutHeight: null,
    pendingShrinkAt: null,
  };
}

/**
 * R2 F-02：窗口高度变化（横竖屏旋转 / 改窗尺寸）实时同步。
 * 以既测固定顶栏 chromeHeight = max(0, prevWindow - prevBaseline)（未测前为 0）立即重算新基准
 * baselineHeight = max(0, newWindow - chromeHeight)，并重置旧窗口容器高度避免跨尺寸错算收缩量。
 */
export function applyWindowHeightChange(geom: QaNativeLayoutGeometry, nextWindowHeight: unknown): QaNativeLayoutGeometry {
  const nextWin = extractWindowHeight(nextWindowHeight);
  if (nextWin <= 0) return geom;
  const chromeHeight = geom.baselineHeight !== null && geom.windowHeight > 0
    ? roundPx(Math.max(0, geom.windowHeight - geom.baselineHeight))
    : geom.chromeHeight;
  const nextBaseline = roundPx(Math.max(0, nextWin - chromeHeight));
  if (
    geom.windowHeight === nextWin
    && geom.baselineHeight === nextBaseline
    && geom.chromeHeight === chromeHeight
    && geom.pendingShrinkAt === null
    && geom.pendingShrinkBaselineHeight === null
    && geom.pendingShrinkLayoutHeight === null
  ) return geom;
  return {
    windowHeight: nextWin,
    containerHeight: 0,
    baselineHeight: nextBaseline,
    chromeHeight,
    pendingShrinkBaselineHeight: null,
    pendingShrinkLayoutHeight: null,
    pendingShrinkAt: null,
  };
}

/** R2 F-03：键盘弹起事件到达后确认保留收缩前基准并清除 pending 计时状态。 */
export function acknowledgeNativeKeyboardShown(geom: QaNativeLayoutGeometry): QaNativeLayoutGeometry {
  if (geom.pendingShrinkAt === null && geom.pendingShrinkBaselineHeight === null && geom.pendingShrinkLayoutHeight === null) {
    return geom;
  }
  return {
    ...geom,
    baselineHeight: geom.pendingShrinkBaselineHeight ?? geom.baselineHeight,
    containerHeight: geom.pendingShrinkLayoutHeight ?? geom.containerHeight,
    pendingShrinkBaselineHeight: null,
    pendingShrinkLayoutHeight: null,
    pendingShrinkAt: null,
  };
}

/** R2 F-03：超过短窗口仍无键盘事件到达时，将纯非键盘布局缩小平滑收敛为新基准并同步 chromeHeight。 */
export function expireNativeKeyboardShrink(
  geom: QaNativeLayoutGeometry,
  elapsedMs: number,
  windowMs = QA_KEYBOARD_PRE_SHRINK_WINDOW_MS,
): QaNativeLayoutGeometry {
  if (geom.pendingShrinkAt === null || geom.pendingShrinkLayoutHeight === null) return geom;
  if (!Number.isFinite(elapsedMs) || elapsedMs < windowMs) return geom;
  const nextBaseline = geom.pendingShrinkLayoutHeight;
  const nextChrome = geom.windowHeight > 0 ? roundPx(Math.max(0, geom.windowHeight - nextBaseline)) : geom.chromeHeight;
  return {
    ...geom,
    containerHeight: nextBaseline,
    baselineHeight: nextBaseline,
    chromeHeight: nextChrome,
    pendingShrinkBaselineHeight: null,
    pendingShrinkLayoutHeight: null,
    pendingShrinkAt: null,
  };
}

/**
 * 原生 iOS/Android：键盘高度先扣除调用方已在底部处理的安全区；若布局已 shrunk（基线高度 - 当前高度），
 * 命中系统 adjustResize 容差（|shrunk - raw| <= 48 且 shrunk >= raw*0.5）或比例（shrunk >= raw*0.75）
 * 或残余差额 <= 2px 时均认定已调整，paddingBottom=0，绝不双重叠加；否则只补剩余差额。键盘隐藏（raw=0）立即归零。
 */
export function resolveNativeKeyboardInset(input: QaNativeKeyboardInput): QaKeyboardResolution {
  const raw = normalizeKeyboardHeight(input.nativeKeyboardHeight);
  if (raw <= 0) return zero("native");
  const safeAreaBottom = normalizeKeyboardHeight(input.safeAreaBottom ?? 0);
  const effective = roundPx(Math.max(0, raw - safeAreaBottom));
  const baseline = typeof input.baselineHeight === "number" && Number.isFinite(input.baselineHeight) && input.baselineHeight > 0 ? input.baselineHeight : 0;
  const container = typeof input.containerHeight === "number" && Number.isFinite(input.containerHeight) && input.containerHeight > 0 ? input.containerHeight : 0;
  const shrunk = input.ignoreContainerShrink === true
    ? 0
    : (baseline > 0 && container > 0 ? Math.max(0, baseline - container) : 0);
  const residual = roundPx(Math.max(0, effective - shrunk));
  const systemResized = shrunk > 0 && (
    (shrunk >= raw * 0.5 && Math.abs(shrunk - raw) <= QA_KEYBOARD_ADJUST_RESIZE_TOLERANCE_PX)
    || shrunk >= raw * QA_KEYBOARD_ADJUST_RESIZE_RATIO
  );
  if (systemResized || residual <= QA_KEYBOARD_SHRINK_TOLERANCE_PX) {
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
      ...(input.ignoreContainerShrink === true ? { ignoreContainerShrink: true } : {}),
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

/**
 * R169：iOS/Android 都订阅全部 show/change-frame/hide 的 will+did 变体。
 *  - iOS 的 willShow/willChangeFrame 抢先于动画，didChangeFrame 覆盖分屏/妙控键盘等仅 did 的版本；
 *  - Android 各厂商/RN 版本有的只发 will*、有的只发 did*，统一监听后由相同坐标归一幂等去重。
 */
const QA_NATIVE_KEYBOARD_EVENTS: readonly string[] = Object.freeze([
  "keyboardWillShow",
  "keyboardDidShow",
  "keyboardWillChangeFrame",
  "keyboardDidChangeFrame",
  "keyboardWillHide",
  "keyboardDidHide",
]);

export function qaKeyboardEventNames(platform: string | null | undefined): readonly string[] {
  if (platform === "ios" || platform === "android") return QA_NATIVE_KEYBOARD_EVENTS;
  return [];
}

/**
 * R2 S-02 + R169：从 Keyboard 事件安全提取有效键盘覆盖高度：
 *  - 隐藏事件显式归零；畸形 height 保留上次有效值；
 *  - 第五参数是 endCoordinates 所在的屏幕坐标系高度（完整屏幕高度，不是可能扣除了状态栏/顶栏的 window 高度）：
 *    若 screenY >= screenHeight - 2（离屏收起态），强制返回 0 杜绝 willHide 后尾随离屏 willChangeFrame 误重激活；
 *    否则屏幕底部被遮挡高度为 screenHeight - screenY；同时有 height 时取 min(height, screenHeight - screenY) 防键盘附属栏虚高；
 *  - R169：部分 RN 版本只给 screenY 不含 height（或 height 为 null/undefined）时，仍由 screenHeight - screenY 得出有效遮挡，
 *    不再因缺字段回退上次高度而漏算；两字段都缺失时保留上次有效值。
 */
export function nextNativeKeyboardHeight(
  platform: string | null | undefined,
  eventName: string,
  event: unknown,
  previousHeight = 0,
  windowHeight?: number | null,
): number {
  void platform;
  const clampHeight = (value: unknown) => clampKeyboardHeightToScreen(value, windowHeight);
  const previousFallback = () => clampHeight(previousHeight);
  if (eventName === "keyboardWillHide" || eventName === "keyboardDidHide") return 0;
  const coordinates = (event as { endCoordinates?: { height?: unknown; screenY?: unknown } } | null | undefined)?.endCoordinates;
  const winH = typeof windowHeight === "number" && Number.isFinite(windowHeight) && windowHeight > 0 ? windowHeight : 0;
  const rawScreenY = coordinates?.screenY;
  const screenYAbsent = rawScreenY === undefined || rawScreenY === null || (typeof rawScreenY === "string" && rawScreenY.trim().length === 0);
  let screenY = Number.NaN;
  if (!screenYAbsent) {
    if (typeof rawScreenY !== "number" && typeof rawScreenY !== "string") return previousFallback();
    screenY = Number(rawScreenY);
    // R169-r2 SWV085-R169-02: negative/non-finite screenY is a malformed frame. Reject the whole frame,
    // retaining only the previous valid height (or 0 when none/non-finite) — never derive a >screen cover.
    if (!Number.isFinite(screenY) || screenY < 0) return previousFallback();
  }
  const raw = coordinates?.height;
  const hasRawHeight = raw !== undefined && raw !== null && (typeof raw === "number" || (typeof raw === "string" && raw.trim().length > 0));
  let heightValid = false;
  let height = 0;
  if (hasRawHeight) {
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 0) return previousFallback();
    heightValid = true;
    height = normalizeKeyboardHeight(n);
    if (height <= 0) return 0;
  }
  if (winH > 0 && Number.isFinite(screenY)) {
    if (screenY >= winH - QA_KEYBOARD_SHRINK_TOLERANCE_PX) return 0;
    const covered = roundPx(Math.min(winH, Math.max(0, winH - screenY)));
    if (!heightValid) return clampHeight(covered);
    return clampHeight(Math.min(height, covered));
  }
  if (heightValid) return clampHeight(height);
  return previousFallback();
}

/**
 * 安全读取 window.visualViewport；缺失/非数值畸形 fail-closed 为未弹键盘。
 * r3 W-02: non-finite offsetTop (NaN/±Infinity) fails the WHOLE frame closed.
 * Finite values (including negative/over-inner values) are clamped to [0, innerHeight].
 */
export function readWebViewport(win: unknown): QaWebViewportMetrics {
  const w = win as { innerHeight?: unknown; visualViewport?: { height?: unknown; offsetTop?: unknown } | null } | null | undefined;
  const vv = w?.visualViewport;
  if (!w || !vv || typeof vv.height !== "number" || !Number.isFinite(vv.height)) {
    return { present: false, innerHeight: 0, height: 0, offsetTop: 0 };
  }
  const inner = typeof w.innerHeight === "number" && Number.isFinite(w.innerHeight) ? Math.max(0, w.innerHeight) : 0;
  const clampViewport = (value: number) => Math.min(inner, Math.max(0, value));
  const height = clampViewport(vv.height);
  const rawOffset = vv.offsetTop;
  if (rawOffset !== undefined && (typeof rawOffset !== "number" || !Number.isFinite(rawOffset))) {
    return { present: false, innerHeight: 0, height: 0, offsetTop: 0 };
  }
  const offset = clampViewport(rawOffset ?? 0);
  return { present: true, innerHeight: inner, height, offsetTop: offset };
}
