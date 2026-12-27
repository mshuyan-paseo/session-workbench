import { useCallback, useEffect, useMemo, useRef, useState } from "react";
// v0.8.12：Paseo 宿主 compiler-build 把 react-native 作为 CommonJS external 包装；具名导入编译为直接属性读取
// （import_react_native.Keyboard/Dimensions/KeyboardAvoidingView），不经命名空间 interop getter 循环，Hermes 下更可靠。
import { Dimensions, Keyboard, Platform, Pressable, Text, View } from "react-native";
import { Icon, Markdown, useToast } from "@getpaseo/plugin/client/ui";
import type { PluginTheme } from "@getpaseo/plugin";
import type { Anchor, Annotation, Scope } from "../../shared/model.ts";
import { mobileDiagnosticRpc } from "../../shared/mobile-rpc.ts";
import type { QaRenderedRound, QaTopic } from "../../shared/qa-contract.ts";
import type { PluginRuntime } from "../annotations/runtime.ts";
import { attachSelectionMenu, type SelectionMenuHandle } from "../annotations/native-selection-menu.ts";
import {
  QA_KEYBOARD_PRE_SHRINK_WINDOW_MS, QA_KEYBOARD_SHRINK_TOLERANCE_PX, acknowledgeNativeKeyboardShown, applyNativeLayoutHeight,
  applyWindowHeightChange, createNativeLayoutGeometry, expireNativeKeyboardShrink, extractLayoutSafeAreaBottom, extractWindowHeight,
  inferIosSafeAreaBottom, nextNativeKeyboardHeight, qaKeyboardEventNames, readWebViewport, resolveKeyboardInset,
  type QaKeyboardResolution, type QaNativeLayoutGeometry, type QaWebViewportMetrics,
} from "./qa-keyboard-inset.ts";

type QaKeyboardSubscription = { remove?: () => void };
export interface QaKeyboardInsetRuntime {
  /** 仅测试注入；默认读取 ReactNative.Platform.OS。 */
  platform?: string | null;
  /** 仅测试注入；默认安全读取 (ReactNative as any)?.Keyboard。 */
  keyboard?: { addListener?: (eventName: string, handler: (event: any) => void) => QaKeyboardSubscription | undefined | void } | null;
  /** 仅测试注入；默认 globalThis.window（浏览器/移动 Web）。 */
  windowObject?: any;
  /** R2 F-02 仅测试注入；默认读取 Dimensions.get("window").height。 */
  windowHeight?: number | null;
  /** R169 仅测试注入；endCoordinates.screenY 的屏幕坐标系高度，默认读取 Dimensions.get("screen").height 并回退 window 高度。 */
  screenHeight?: number | null;
  /** R2 F-02 仅测试注入；默认订阅 Dimensions.addEventListener("change", ...)。 */
  onWindowResize?: ((listener: (height: number) => void) => (() => void) | QaKeyboardSubscription | undefined | void) | null;
  /** R2 F-03 仅测试注入；无键盘态可疑预收缩保留基准的最长窗口（默认 600ms）。 */
  preShrinkWindowMs?: number;
  /** 调用方已由底部安全区扣除的高度（无则自动按 layout/iOS 容器实测底边距推导，绝不重复计入）。 */
  safeAreaBottom?: number;
  /** R192 必修 2：宿主 layout（若含 safeAreaInsets.bottom / insets.bottom 则直接采用）。 */
  layout?: unknown;
  /** R192 必修 2：根容器 ref（iOS 原生经 measureInWindow 实测容器底边离屏底距离，安全区只计一次）。 */
  containerRef?: { current: any };
  /**
   * v0.8.12：真实 iOS 分支外层已由原生 KeyboardAvoidingView(behavior="padding") 负责键盘 padding 时置 true，
   * 本 hook 仍计算真实 keyboardHeight 用于滚动跟随，但 paddingBottom 让位为 0，绝不双倍顶起。
   */
  keyboardAvoidingViewActive?: boolean;
}
export interface QaKeyboardInsetResult extends QaKeyboardResolution {
  /** 与 paddingBottom 同值别名，便于调用处语义化。 */
  inset: number;
  windowHeight: number;
  containerHeight: number;
  baselineHeight: number | null;
  chromeHeight: number;
  pendingShrink: boolean;
  onLayout: (event: any) => void;
}
const EMPTY_WEB_VIEWPORT: QaWebViewportMetrics = { present: false, innerHeight: 0, height: 0, offsetTop: 0 };
function sameWebViewport(a: QaWebViewportMetrics, b: QaWebViewportMetrics): boolean {
  return a.present === b.present && a.innerHeight === b.innerHeight && a.height === b.height && a.offsetTop === b.offsetTop;
}
function readNativeDimensionsHeight(kind: "window" | "screen" = "window"): number {
  try {
    return extractWindowHeight(Dimensions?.get?.(kind));
  } catch {
    return 0;
  }
}
/**
 * R163 + R2 轻量软键盘避让 hook（qa-focus.tsx 专用，可在非 RN 单测中通过 runtime 注入驱动）：
 *  - R169：iOS/Android 均监听 keyboardWillShow/DidShow/WillChangeFrame/DidChangeFrame/WillHide/DidHide 全部六事件；
 *    endCoordinates 的 screenY 以 Dimensions.get("screen") 的完整屏幕高度换算遮挡（缺失时回退 window 高度），
 *    只有 screenY 没有 height 的事件也能得到有效键盘高度；
 *    安全读取 Keyboard 与 Dimensions，缺失时静默降级不崩溃；
 *    R2 F-02 实时订阅窗口尺寸变化按固定顶栏 chromeHeight 重算 baselineHeight；
 *    R2 F-03 处理 Android adjustResize 先 onLayout 后 keyboardDidShow 竞态（短窗口留存旧基准防双倍顶起，超时收敛）；
 *    R2 S-02 结合 windowHeight 与 endCoordinates.screenY 判定离屏收起态与覆盖裁剪。
 *  - Web 监听 visualViewport resize/scroll（及 window resize），按 innerHeight-(vv.height+vv.offsetTop) 计算遮挡；
 *    >40px 生效，根高度已等于 vv.height 时不重复叠加；键盘隐藏/遮挡消失立即归零。
 */
export function useKeyboardInset(runtime?: QaKeyboardInsetRuntime): QaKeyboardInsetResult {
  const hasRuntimeKey = (key: keyof QaKeyboardInsetRuntime) => runtime !== undefined && runtime !== null && Object.prototype.hasOwnProperty.call(runtime, key);
  const platformRaw = hasRuntimeKey("platform") ? runtime!.platform : (Platform?.OS as string | undefined);
  const platform = typeof platformRaw === "string" ? platformRaw.toLowerCase() : null;
  const keyboard = hasRuntimeKey("keyboard") ? runtime!.keyboard : (Keyboard as unknown as QaKeyboardInsetRuntime["keyboard"]);
  const globalObject = globalThis as any;
  const win = hasRuntimeKey("windowObject") ? runtime!.windowObject : (typeof globalObject.window !== "undefined" ? globalObject.window : null);
  const hasExplicitSafeAreaBottom = hasRuntimeKey("safeAreaBottom") && typeof runtime!.safeAreaBottom === "number";
  const explicitSafeAreaBottom = hasExplicitSafeAreaBottom ? runtime!.safeAreaBottom : undefined;
  const layoutInsetsBottom = extractLayoutSafeAreaBottom(runtime?.layout);
  const containerRef = runtime?.containerRef;
  const isNative = platform === "ios" || platform === "android";
  const hasCustomWindowHeight = hasRuntimeKey("windowHeight");
  const hasCustomScreenHeight = hasRuntimeKey("screenHeight");
  const hasCustomWindowResize = hasRuntimeKey("onWindowResize");
  const customWindowResize = hasCustomWindowResize ? runtime!.onWindowResize : undefined;
  const initialWindowHeight = isNative
    ? (hasCustomWindowHeight ? extractWindowHeight(runtime!.windowHeight) : readNativeDimensionsHeight())
    : 0;
  const preShrinkWindowMs = typeof runtime?.preShrinkWindowMs === "number" && Number.isFinite(runtime.preShrinkWindowMs) && runtime.preShrinkWindowMs > 0
    ? runtime.preShrinkWindowMs
    : QA_KEYBOARD_PRE_SHRINK_WINDOW_MS;

  const [nativeHeight, setNativeHeight] = useState(0);
  const nativeHeightRef = useRef(0);
  const [viewport, setViewport] = useState<QaWebViewportMetrics>(() => readWebViewport(win));
  const [geometry, setGeometry] = useState<QaNativeLayoutGeometry>(() => createNativeLayoutGeometry(initialWindowHeight));
  const geometryRef = useRef(geometry);
  geometryRef.current = geometry;
  const [measuredBottomInWindow, setMeasuredBottomInWindow] = useState<number | null>(null);
  const measureIosContainerBottom = useCallback(() => {
    if (platform !== "ios" || hasExplicitSafeAreaBottom) return;
    const node = containerRef?.current;
    if (!node || typeof node.measureInWindow !== "function") return;
    try {
      node.measureInWindow((_x: number, y: number, _w: number, h: number) => {
        if (typeof y === "number" && Number.isFinite(y) && y >= 0 && typeof h === "number" && Number.isFinite(h) && h > 0) {
          const nextBottom = y + h;
          setMeasuredBottomInWindow(prev => (prev === nextBottom ? prev : nextBottom));
        }
      });
    } catch { /* 老宿主/非原生替身无 measureInWindow 时保持静默降级 */ }
  }, [platform, hasExplicitSafeAreaBottom, containerRef]);

  const updateGeometry = useCallback((updater: (prev: QaNativeLayoutGeometry) => QaNativeLayoutGeometry) => {
    setGeometry(prev => {
      const next = updater(prev);
      geometryRef.current = next;
      return next;
    });
  }, []);

  useEffect(() => {
    if (!isNative) return undefined;
    if (initialWindowHeight > 0 && geometryRef.current.windowHeight !== initialWindowHeight) {
      updateGeometry(prev => applyWindowHeightChange(prev, initialWindowHeight));
    }
    const handleResize = (nextHeight: unknown) => {
      const parsed = extractWindowHeight(nextHeight);
      if (parsed <= 0) return;
      updateGeometry(prev => applyWindowHeightChange(prev, parsed));
    };
    if (hasCustomWindowResize) {
      if (typeof customWindowResize !== "function") return undefined;
      try {
        const sub = customWindowResize(handleResize);
        return () => {
          try {
            if (typeof sub === "function") sub();
            else if (sub && typeof sub === "object") sub.remove?.();
          } catch { /* ignore */ }
        };
      } catch {
        return undefined;
      }
    }
    try {
      if (!Dimensions || typeof Dimensions.addEventListener !== "function") return undefined;
      const sub: any = Dimensions.addEventListener("change", (event: any) => handleResize(event));
      return () => {
        try {
          if (typeof sub === "function") sub();
          else if (sub && typeof sub === "object") sub.remove?.();
        } catch { /* ignore */ }
      };
    } catch {
      return undefined;
    }
  }, [isNative, initialWindowHeight, hasCustomWindowResize, customWindowResize, updateGeometry]);

  useEffect(() => {
    if (!isNative) {
      if (nativeHeightRef.current !== 0) {
        nativeHeightRef.current = 0;
        setNativeHeight(0);
      }
      return undefined;
    }
    const keyboardObject = keyboard;
    const addListener = keyboardObject && typeof keyboardObject.addListener === "function" ? keyboardObject.addListener.bind(keyboardObject) : null;
    if (!addListener) return undefined;
    const subs: QaKeyboardSubscription[] = [];
    for (const eventName of qaKeyboardEventNames(platform)) {
      try {
        const sub = addListener(eventName, (event: any) => {
          const previous = nativeHeightRef.current;
          const currentWindowHeight = geometryRef.current.windowHeight > 0 ? geometryRef.current.windowHeight : undefined;
          const screenHeight = hasCustomScreenHeight
            ? extractWindowHeight(runtime!.screenHeight)
            : hasCustomWindowHeight
              ? extractWindowHeight(runtime!.windowHeight)
              : readNativeDimensionsHeight("screen");
          const coordinateHeight = screenHeight > 0 ? screenHeight : currentWindowHeight;
          const next = nextNativeKeyboardHeight(platform, eventName, event, previous, coordinateHeight);
          if (next > 0) {
            updateGeometry(prev => acknowledgeNativeKeyboardShown(prev));
          }
          measureIosContainerBottom();
          if (next === previous) return;
          nativeHeightRef.current = next;
          setNativeHeight(next);
        });
        if (sub && typeof sub === "object") subs.push(sub);
      } catch { /* 单事件不可用不拖垮其它监听 */ }
    }
    return () => {
      for (const sub of subs) {
        try { sub.remove?.(); } catch { /* ignore */ }
      }
    };
  }, [isNative, platform, keyboard, updateGeometry, hasCustomScreenHeight, hasCustomWindowHeight, runtime?.screenHeight, runtime?.windowHeight]);

  useEffect(() => {
    if (!isNative || geometry.pendingShrinkAt === null) return undefined;
    const timer = setTimeout(() => {
      updateGeometry(prev => expireNativeKeyboardShrink(prev, preShrinkWindowMs, preShrinkWindowMs));
    }, preShrinkWindowMs);
    return () => { clearTimeout(timer); };
  }, [isNative, geometry.pendingShrinkAt, preShrinkWindowMs, updateGeometry]);

  useEffect(() => {
    if (platform !== "web") {
      setViewport(prev => (prev.present ? EMPTY_WEB_VIEWPORT : prev));
      return undefined;
    }
    const visualViewport = win?.visualViewport;
    if (!win || !visualViewport || typeof visualViewport.addEventListener !== "function") {
      setViewport(prev => (prev.present ? EMPTY_WEB_VIEWPORT : prev));
      return undefined;
    }
    const update = () => {
      const next = readWebViewport(win);
      setViewport(prev => (sameWebViewport(prev, next) ? prev : next));
    };
    const onResize = () => update();
    const onScroll = () => update();
    try {
      visualViewport.addEventListener("resize", onResize);
      visualViewport.addEventListener("scroll", onScroll);
      if (typeof win.addEventListener === "function") win.addEventListener("resize", onResize);
    } catch { /* 读取失败保持 fail-closed 零遮挡 */ }
    update();
    return () => {
      try {
        visualViewport.removeEventListener?.("resize", onResize);
        visualViewport.removeEventListener?.("scroll", onScroll);
        if (typeof win.removeEventListener === "function") win.removeEventListener("resize", onResize);
      } catch { /* ignore */ }
    };
  }, [platform, win]);

  const onLayout = useCallback((event: any) => {
    const height = Number(event?.nativeEvent?.layout?.height);
    if (!Number.isFinite(height) || height <= 0) return;
    updateGeometry(prev => {
      if (isNative) {
        return applyNativeLayoutHeight(prev, height, Date.now(), nativeHeightRef.current > 0);
      }
      if (prev.containerHeight === height) return prev;
      return { ...prev, containerHeight: height };
    });
    measureIosContainerBottom();
  }, [isNative, updateGeometry, measureIosContainerBottom]);

  const effectiveSafeAreaBottom = inferIosSafeAreaBottom({
    platform,
    explicitSafeAreaBottom,
    layoutInsetsBottom,
    containerBottomInWindow: measuredBottomInWindow,
    windowHeight: geometry.windowHeight,
  });

  // v0.8.12 Bug 2：iOS 上若容器底边实测仍处于键盘顶部之下（被键盘覆盖），即使 onLayout 回读到表观收缩
  // （如根 padding 反作用于自身高度回读），也绝不误判 systemResized/alreadyAdjusted 把 paddingBottom 清零。
  const ignoreContainerShrink = platform === "ios"
    && measuredBottomInWindow !== null
    && nativeHeight > 0
    && geometry.windowHeight > 0
    && geometry.baselineHeight !== null
    && measuredBottomInWindow > geometry.windowHeight - nativeHeight + QA_KEYBOARD_SHRINK_TOLERANCE_PX;
  const keyboardAvoidingViewActive = runtime?.keyboardAvoidingViewActive === true;

  const resolution = useMemo(() => {
    const resolved = resolveKeyboardInset({
      platform,
      nativeKeyboardHeight: nativeHeight,
      containerHeight: geometry.containerHeight,
      baselineHeight: geometry.baselineHeight,
      safeAreaBottom: effectiveSafeAreaBottom,
      windowInnerHeight: viewport.innerHeight,
      viewportHeight: viewport.present ? viewport.height : null,
      viewportOffsetTop: viewport.offsetTop,
      viewportPresent: viewport.present,
      ...(ignoreContainerShrink ? { ignoreContainerShrink: true } : {}),
    });
    // 真实 iOS 外层 KeyboardAvoidingView 已承担 padding：本 hook 只提供 keyboardHeight/active 给滚动跟随，
    // 不再对根节点叠加第二份 paddingBottom（互斥防双倍顶起）。
    if (platform === "ios" && keyboardAvoidingViewActive && resolved.active) {
      return { ...resolved, paddingBottom: 0, alreadyAdjusted: true };
    }
    return resolved;
  }, [platform, nativeHeight, geometry.containerHeight, geometry.baselineHeight, effectiveSafeAreaBottom, viewport, ignoreContainerShrink, keyboardAvoidingViewActive]);
  return {
    ...resolution,
    inset: resolution.paddingBottom,
    windowHeight: geometry.windowHeight,
    containerHeight: geometry.containerHeight,
    baselineHeight: geometry.baselineHeight,
    chromeHeight: geometry.chromeHeight,
    pendingShrink: geometry.pendingShrinkAt !== null,
    onLayout,
  };
}

export function fontOf(theme: PluginTheme) {
  const c = theme.colors;
  const base = theme.fontSize?.base ?? 14;
  const sm = theme.fontSize?.sm ?? 12;
  const lg = theme.fontSize?.lg ?? 16;
  return { c, base, sm, lg, lineH: base + 7, smLineH: sm + 5 };
}

/** R170: editor owner/host token claimed by the full-screen QA focus page. */
export const QA_ANNOTATION_OWNER = "qa-focus";
const QA_ANNOTATION_INVALID_SELECTION_HINT = "无法定位所选文字，请改用消息下方的“批注”按钮。";

/**
 * R184 round-level opening-snapshot isolation. The backend already filters get_topic; the client applies the
 * same persisted monotonic boundary defensively so cached/unfiltered rounds at or below consumedUpToRoundSeq
 * can never re-enter a freshly opened panel. Legacy rounds without roundSeq fall back to 1-based position.
 */
export function filterQaRoundsAfterConsumption(
  topic: Pick<QaTopic, "consumedUpToRoundSeq">,
  rounds: readonly QaRenderedRound[],
): QaRenderedRound[] {
  const consumed = typeof topic.consumedUpToRoundSeq === "number" && Number.isFinite(topic.consumedUpToRoundSeq)
    ? Math.max(0, Math.floor(topic.consumedUpToRoundSeq)) : 0;
  if (consumed <= 0) return [...rounds];
  return rounds.filter((round, index) => {
    if (typeof round.roundSeq === "number" && Number.isFinite(round.roundSeq)) return round.roundSeq > consumed;
    // Backward-compatible unfiltered legacy payload: positional ordinal is the only available boundary.
    return index + 1 > consumed;
  });
}

/** Stable synthetic message ids for QA archive rounds (annotations live in the same per-agent scope). */
export function qaFocusAnnotationMessageId(turnId: string, blockIndex: number): string {
  return `qa-focus:${turnId}:${blockIndex}`;
}

export const NO_ANNOTATION_SUBSCRIBE = () => () => {};
export const NO_ANNOTATION_SNAPSHOT = () => 0;

/**
 * R170: one lightweight annotation affordance bound to an already retained QA annotation session.
 *  - Visible 批注 button opens the editor with a full-message anchor (same pattern as native.tsx).
 *  - Existing drafts anchored to this message render as clickable chips (edit/delete via EditorModal).
 *  - Web: the message body carries data-message-id and the QA root carries data-ca-scope/data-ca-owner,
 *    so annotations/web.ts selection + highlights work unchanged inside the full-screen page.
 *  - Native: reuses attachSelectionMenu so selectable Markdown text can open a selection-anchored draft.
 */
export function QaAnnotatedText({
  runtime, scope, notes, messageId, text, theme, onOpenEditor,
}: {
  runtime: PluginRuntime;
  scope: Scope;
  notes: Annotation[];
  messageId: string;
  text: string;
  theme: PluginTheme;
  onOpenEditor: (anchor: Anchor, note?: Annotation) => void;
}) {
  const { c, sm } = fontOf(theme);
  const viewRef = useRef<any>(null);
  const menuRef = useRef<SelectionMenuHandle | undefined>(undefined);
  const toast = useToast();
  const toastRef = useRef(toast);
  toastRef.current = toast;
  const selectRef = useRef<(selection: { start: number; end: number; quote: string }) => void>(() => {});
  selectRef.current = selection => onOpenEditor({
    messageId, rowId: "", start: selection.start, end: selection.end, quote: selection.quote, prefix: "", suffix: "",
  });
  useEffect(() => {
    if (Platform.OS === "web") return;
    try {
      const onSelect = (selection: { start: number; end: number; quote: string }) => selectRef.current(selection);
      if (!menuRef.current) {
        menuRef.current = attachSelectionMenu(viewRef.current, onSelect, {
          onInvalidSelection: () => toastRef.current?.show?.(QA_ANNOTATION_INVALID_SELECTION_HINT, { variant: "warning" }),
          onDegraded: report => { try { void Promise.resolve(runtime.client.rpc(mobileDiagnosticRpc, report)).catch(() => {}); } catch { /* best-effort */ } },
        });
      } else {
        menuRef.current.resync(onSelect);
      }
    } catch { /* selection-menu degradation must never break reading/annotation buttons */ }
  });
  useEffect(() => () => { try { menuRef.current?.cleanup(); } catch { /* already unmounted */ } menuRef.current = undefined; }, []);
  const quote = text.trim();
  const start = Math.max(0, text.indexOf(quote));
  const annotate = () => onOpenEditor({
    messageId, rowId: "", start, end: Math.max(start + quote.length, start + 1), quote, prefix: "", suffix: "",
  });
  const webMessageAttrs = Platform.OS === "web" ? { dataSet: { messageId } } : {};
  useEffect(() => {
    if (Platform.OS !== "web") return;
    const el = viewRef.current as any;
    try {
      if (el?.dataset) el.dataset.messageId = messageId;
      else if (typeof el?.setAttribute === "function") el.setAttribute("data-message-id", messageId);
    } catch { /* test doubles without DOM keep declarative markers only */ }
  }, [messageId]);
  return (
    <>
      <View ref={viewRef} {...(webMessageAttrs as any)} style={{ width: "100%", minWidth: 0, maxWidth: "100%" }}>
        <Markdown>{text}</Markdown>
      </View>
      <View testID={`qa-focus-message-annotations-${messageId}`} style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
        {notes.map(note => (
          <Pressable
            key={note.id}
            testID={`qa-focus-message-chip-${messageId}-${note.id}`}
            accessibilityRole="button"
            accessibilityLabel={`打开批注：${note.question}`}
            onPress={() => onOpenEditor(note.anchor, note)}
            style={{ padding: 5, borderRadius: 7, backgroundColor: c.surface1 }}
          >
            <Icon name="MessageSquareText" size={16} color={c.accent} />
          </Pressable>
        ))}
        <Pressable
          testID={`qa-focus-annotate-${messageId}`}
          accessibilityRole="button"
          accessibilityLabel="批注这条消息"
          onPress={annotate}
          style={({ pressed }: any) => ({
            flexDirection: "row", alignItems: "center", gap: 4, paddingVertical: 3, paddingHorizontal: 8, borderRadius: 7,
            backgroundColor: pressed ? c.surface2 : c.surface1,
          })}
        >
          <Icon name="MessageSquarePlus" size={14} color={c.foregroundMuted} />
          <Text style={{ color: c.foregroundMuted, fontSize: sm }}>批注</Text>
        </Pressable>
      </View>
    </>
  );
}
