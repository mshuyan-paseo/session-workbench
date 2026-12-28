import { useCallback, useEffect, useMemo, useRef, useState } from "react";
// Paseo 宿主 compiler-build 把 react-native 作为 CommonJS external 包装；具名导入编译为直接属性读取。
// R193（REQ-96）：原生 iOS/Android 键盘避让改由宿主 SDK Modal 底部抽屉负责，useKeyboardInset 不再订阅
// 公开 RN Keyboard/Dimensions、不再维护原生几何/安全区/measureInWindow；仅保留移动 Web visualViewport 路径。
import { Platform, Pressable, Text, View } from "react-native";
import { Icon, Markdown, useToast } from "@getpaseo/plugin/client/ui";
import type { PluginTheme } from "@getpaseo/plugin";
import type { Anchor, Annotation, Scope } from "../../shared/model.ts";
import { mobileDiagnosticRpc } from "../../shared/mobile-rpc.ts";
import type { QaRenderedRound, QaTopic } from "../../shared/qa-contract.ts";
import type { PluginRuntime } from "../annotations/runtime.ts";
import { attachSelectionMenu, type SelectionMenuHandle } from "../annotations/native-selection-menu.ts";
import {
  readWebViewport, resolveKeyboardInset,
  type QaKeyboardResolution, type QaWebViewportMetrics,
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
/**
 * R163 轻量软键盘避让 hook（移动 Web 专用；R193/REQ-96 清理原生分支）。
 *
 * 原生 iOS/Android：键盘避让改由宿主 SDK Modal 底部抽屉（Gorhom keyboardBehavior=extend +
 * BottomSheetTextInput 聚焦登记）负责，插件根不再需要 paddingBottom；本 hook 在原生恒返回零避让，
 * 不再订阅公开 RN Keyboard/Dimensions、不再维护原生几何/安全区/measureInWindow/pre-shrink。
 * 移动 Web：保留 v0.8.13 visualViewport 路径逐字不变——监听 resize/scroll（及 window resize），
 * 按 innerHeight-(vv.height+vv.offsetTop) 计算遮挡；>40px 生效，根高度已等于 vv.height 时不重复叠加；
 * 键盘隐藏/遮挡消失立即归零。可在非 RN 单测中通过 runtime.windowObject/platform 注入驱动。
 */
export function useKeyboardInset(runtime?: QaKeyboardInsetRuntime): QaKeyboardInsetResult {
  const hasRuntimeKey = (key: keyof QaKeyboardInsetRuntime) => runtime !== undefined && runtime !== null && Object.prototype.hasOwnProperty.call(runtime, key);
  const platformRaw = hasRuntimeKey("platform") ? runtime!.platform : (Platform?.OS as string | undefined);
  const platform = typeof platformRaw === "string" ? platformRaw.toLowerCase() : null;
  const globalObject = globalThis as any;
  const win = hasRuntimeKey("windowObject") ? runtime!.windowObject : (typeof globalObject.window !== "undefined" ? globalObject.window : null);
  const isNative = platform === "ios" || platform === "android";

  const [viewport, setViewport] = useState<QaWebViewportMetrics>(() => readWebViewport(win));
  const [containerHeight, setContainerHeight] = useState(0);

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
    if (isNative) return; // 原生键盘由宿主抽屉负责，根不再让位
    const height = Number(event?.nativeEvent?.layout?.height);
    if (!Number.isFinite(height) || height <= 0) return;
    setContainerHeight(prev => (prev === height ? prev : height));
  }, [isNative]);

  const resolution = useMemo(() => {
    return resolveKeyboardInset({
      platform,
      nativeKeyboardHeight: 0,
      containerHeight,
      windowInnerHeight: viewport.innerHeight,
      viewportHeight: viewport.present ? viewport.height : null,
      viewportOffsetTop: viewport.offsetTop,
      viewportPresent: viewport.present,
    });
  }, [platform, containerHeight, viewport]);
  return {
    ...resolution,
    inset: resolution.paddingBottom,
    windowHeight: viewport.innerHeight,
    containerHeight,
    baselineHeight: null,
    chromeHeight: 0,
    pendingShrink: false,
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
