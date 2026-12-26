import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import * as ReactNative from "react-native";
import { Platform, Pressable, ScrollView, Text, View } from "react-native";
import { Icon, Markdown, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useAgent, useRpc, type PluginScreenProps } from "@getpaseo/plugin/client";
import type { PluginTheme } from "@getpaseo/plugin";
import { formatSubmission, type Anchor, type Annotation, type Scope } from "../../shared/model.ts";
import { mobileDiagnosticRpc } from "../../shared/mobile-rpc.ts";
import {
  CHOICES_METADATA_KEY, choicesDocSchema, choicesRpc, deriveChoiceCardView,
  type ChoicesDoc, type StoredChoiceCard,
} from "../../shared/choices.ts";
import { qaAnswersRpc } from "../../shared/qa-answers.ts";
import {
  QA_FOCUS_SCREEN_ID, QA_TOPICS_METADATA_KEY, parseQaDocStrict, qaControlRpc,
  type QaDoc, type QaRenderedBlock, type QaRenderedRound,
} from "../../shared/qa-contract.ts";
import { formatDisplayError } from "../../shared/sanitize.ts";
import { qaNewMessageDividerSeq } from "../../shared/qa-stream.ts";
import { ChoiceCardSurface, type QaFocusCardController, type QaFocusCardState } from "../choices/choice-card.tsx";
import { QaImage, type LoadedQaImage } from "./qa-image.tsx";
import { QaImageLightbox } from "./qa-image-lightbox.tsx";
import { resolveUserBubbleLabelStyle, resolveUserBubbleStyle } from "./qa-user-bubble.ts";
import {
  deriveUnifiedQaInbox, legacyAnswerItemsOf, legacyAnswerTopicId, legacyChoicesDocOf,
  parseLegacyAnswerId, parseLegacyChoiceId,
} from "./qa-model.ts";
import {
  actionSucceeded as qaFocusActionSucceeded, createQaFocusFlow, manualLeave as qaFocusManualLeave,
  receiptKeepsCurrentActive, viewChanged as qaFocusViewChanged,
  type QaFocusFlowState, type QaFocusFlowStep,
} from "./qa-focus-flow.ts";
import {
  QA_KEYBOARD_PRE_SHRINK_WINDOW_MS, acknowledgeNativeKeyboardShown, applyNativeLayoutHeight,
  applyWindowHeightChange, createNativeLayoutGeometry, expireNativeKeyboardShrink, extractWindowHeight,
  nextNativeKeyboardHeight, qaKeyboardEventNames, readWebViewport, resolveKeyboardInset,
  type QaKeyboardResolution, type QaNativeLayoutGeometry, type QaWebViewportMetrics,
} from "./qa-keyboard-inset.ts";
import { clearQaReturnNotice, setQaReturnNotice } from "./qa-return-notice.ts";
import { subscribeQaKeydown } from "./web.ts";
import type { PluginRuntime } from "../annotations/runtime.ts";
import type { AnnotationSession } from "../annotations/sessions.ts";
import { EditorModal } from "../annotations/editor-modal.tsx";
import { attachSelectionMenu, type SelectionMenuHandle } from "../annotations/native-selection-menu.ts";
import { cleanupSentAnnotationSnapshots, type SkippedAnnotationCleanup } from "./annotation-cleanup.ts";

let RNImage: any;
try { RNImage = (ReactNative as any)?.Image; } catch { RNImage = undefined; }

interface PreviewImage {
  uri: string;
  alt: string;
  fileName?: string;
}

const INITIAL_CARD_UI: QaFocusCardState = {
  busy: false, canSubmit: false, hasExplicitSecondary: false, primaryLabel: "提交", secondaryLabel: "暂不处理", error: null,
};

function newFollowRequestId(): string {
  try {
    const cryptoObj = (globalThis as any)?.crypto;
    if (cryptoObj && typeof cryptoObj.randomUUID === "function") return String(cryptoObj.randomUUID());
  } catch { /* fallback below */ }
  return `qa-follow-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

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
  /** 调用方已由底部安全区扣除的高度（无则 0）。 */
  safeAreaBottom?: number;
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
    return extractWindowHeight((ReactNative as any)?.Dimensions?.get?.(kind));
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
  const platformRaw = hasRuntimeKey("platform") ? runtime!.platform : ((ReactNative as any)?.Platform?.OS as string | undefined);
  const platform = typeof platformRaw === "string" ? platformRaw.toLowerCase() : null;
  const keyboard = hasRuntimeKey("keyboard") ? runtime!.keyboard : ((ReactNative as any)?.Keyboard as QaKeyboardInsetRuntime["keyboard"]);
  const globalObject = globalThis as any;
  const win = hasRuntimeKey("windowObject") ? runtime!.windowObject : (typeof globalObject.window !== "undefined" ? globalObject.window : null);
  const safeAreaBottom = runtime?.safeAreaBottom ?? 0;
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
      const dims = (ReactNative as any)?.Dimensions;
      if (!dims || typeof dims.addEventListener !== "function") return undefined;
      const sub = dims.addEventListener("change", (event: any) => handleResize(event));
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
  }, [isNative, updateGeometry]);

  const resolution = useMemo(() => resolveKeyboardInset({
    platform,
    nativeKeyboardHeight: nativeHeight,
    containerHeight: geometry.containerHeight,
    baselineHeight: geometry.baselineHeight,
    safeAreaBottom,
    windowInnerHeight: viewport.innerHeight,
    viewportHeight: viewport.present ? viewport.height : null,
    viewportOffsetTop: viewport.offsetTop,
    viewportPresent: viewport.present,
  }), [platform, nativeHeight, geometry.containerHeight, geometry.baselineHeight, safeAreaBottom, viewport]);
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

function fontOf(theme: PluginTheme) {
  const c = theme.colors;
  const base = theme.fontSize?.base ?? 14;
  const sm = theme.fontSize?.sm ?? 12;
  const lg = theme.fontSize?.lg ?? 16;
  return { c, base, sm, lg, lineH: base + 7, smLineH: sm + 5 };
}

/** R170: editor owner/host token claimed by the full-screen QA focus page. */
export const QA_ANNOTATION_OWNER = "qa-focus";
const QA_ANNOTATION_INVALID_SELECTION_HINT = "无法定位所选文字，请改用消息下方的“批注”按钮。";

/** Stable synthetic message ids for QA archive rounds (annotations live in the same per-agent scope). */
export function qaFocusAnnotationMessageId(turnId: string, blockIndex: number): string {
  return `qa-focus:${turnId}:${blockIndex}`;
}

const NO_ANNOTATION_SUBSCRIBE = () => () => {};
const NO_ANNOTATION_SNAPSHOT = () => 0;

/**
 * R170: one lightweight annotation affordance bound to an already retained QA annotation session.
 *  - Visible 批注 button opens the editor with a full-message anchor (same pattern as native.tsx).
 *  - Existing drafts anchored to this message render as clickable chips (edit/delete via EditorModal).
 *  - Web: the message body carries data-message-id and the QA root carries data-ca-scope/data-ca-owner,
 *    so annotations/web.ts selection + highlights work unchanged inside the full-screen page.
 *  - Native: reuses attachSelectionMenu so selectable Markdown text can open a selection-anchored draft.
 */
function QaAnnotatedText({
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

type QaFocusScreenProps = PluginScreenProps & { runtime?: PluginRuntime };

/**
 * R145 全屏问答专注页（官方 client.addScreen；screenId = session-workbench-qa-focus）：
 * 浅色/跟随宿主 theme.colors 的极简阅读面；R166 起用户文本与卡片回执统一为右对齐收窄、明暗专属底色 + 1px 边框 + 「我」标签的清晰聊天气泡，
 * AI 原文保持全宽无框干净 Markdown，形成一眼可辨的“我 / AI”对比；
 * 有待选卡片时自然衔接在原文最下方（透明无外层卡片）；无待选时底部单行 [✓ 已读][继续追问… ↑]。
 * R161 状态机（qa-focus-flow.ts）：当前活跃条目离队时按问答列表权威顺序原地顺切下一条活跃条目（滚动复位顶部），
 * 全零才 navigation.openAgent 返回主会话并隐藏胶囊；同话题仍有多卡、暂不处理/手动关闭、历史回看不误跳。
 * Esc 关闭大图/返回；⌘/Ctrl+Enter 提交。
 */
export function QaFocusScreen({ params, theme, layout, host, navigation, runtime }: QaFocusScreenProps) {
  const initialTopicId = ((params as any)?.topicId as string | undefined) ?? "";
  const resolvedAgentId = ((params as any)?.agentId as string | undefined) ?? "";
  const hostId = (host as { id?: string } | undefined)?.id ?? "web";
  const compact = Boolean((layout as any)?.compact);
  const keyboardInset = useKeyboardInset();
  const { c, base, sm, lg, lineH, smLineH } = fontOf(theme);
  const rpc = useRpc(qaControlRpc);
  const rpcRef = useRef(rpc);
  rpcRef.current = rpc;
  const legacyChoicesRpc = useRpc(choicesRpc);
  const legacyChoicesRpcRef = useRef(legacyChoicesRpc);
  legacyChoicesRpcRef.current = legacyChoicesRpc;
  const legacyAnswersRpc = useRpc(qaAnswersRpc);
  const legacyAnswersRpcRef = useRef(legacyAnswersRpc);
  legacyAnswersRpcRef.current = legacyAnswersRpc;

  const metadata = useAgent(resolvedAgentId, (agent: any) => agent?.metadata) as Record<string, unknown> | undefined;
  const annotationWorkspaceId = useAgent(resolvedAgentId, (agent: any) => agent?.workspaceId) as string | undefined;
  const annotationScope = useMemo<Scope | null>(() => (
    runtime && resolvedAgentId && annotationWorkspaceId
      ? { serverId: hostId, agentId: resolvedAgentId, workspaceId: annotationWorkspaceId }
      : null
  ), [runtime, resolvedAgentId, annotationWorkspaceId, hostId]);
  const annotationSession: AnnotationSession | null = runtime && annotationScope ? runtime.registry.get(annotationScope) : null;
  const annotationRevision = useSyncExternalStore(
    annotationSession ? annotationSession.subscribe : NO_ANNOTATION_SUBSCRIBE,
    annotationSession ? () => annotationSession.revision : NO_ANNOTATION_SNAPSHOT,
    annotationSession ? () => annotationSession.revision : NO_ANNOTATION_SNAPSHOT,
  );
  // r3 S-02: per-item stale/concurrent cleanup outcomes are retained for diagnostics; they never
  // turn an accepted follow-up into a failed send.
  const annotationCleanupSkipsRef = useRef<SkippedAnnotationCleanup[]>([]);
  const webPaneRef = useRef<any>(null);
  useEffect(() => {
    if (!annotationSession) return undefined;
    const release = annotationSession.retain();
    void annotationSession.load().catch(() => { /* surfaced through session.error */ });
    return release;
  }, [annotationSession]);
  const openAnnotationEditor = useCallback((anchor: Anchor, note?: Annotation) => {
    if (!runtime || !annotationScope) return;
    runtime.editor.openEditor(annotationScope, anchor, note, QA_ANNOTATION_OWNER);
  }, [runtime, annotationScope]);
  // Web ownership marks are also written directly on the DOM nodes (dataSet is the declarative fallback),
  // so existing selection/annotation scripts recognize QA messages without a second annotation runtime.
  useEffect(() => {
    if (Platform.OS !== "web" || !runtime || !annotationScope) return;
    const el = webPaneRef.current as any;
    try {
      const serialized = JSON.stringify(annotationScope);
      if (el?.dataset) { el.dataset.caScope = serialized; el.dataset.caOwner = runtime.instanceId; }
      else if (typeof el?.setAttribute === "function") { el.setAttribute("data-ca-scope", serialized); el.setAttribute("data-ca-owner", runtime.instanceId); }
    } catch { /* non-DOM test doubles keep declarative markers only */ }
  }, [runtime, annotationScope]);
  const rawQa = metadata?.[QA_TOPICS_METADATA_KEY];
  const qaDoc = useMemo<QaDoc | null>(() => (rawQa === undefined || rawQa === null ? null : parseQaDocStrict(rawQa, resolvedAgentId)), [rawQa, resolvedAgentId]);
  const choicesDoc = useMemo<ChoicesDoc | null>(() => {
    const raw = metadata?.[CHOICES_METADATA_KEY];
    if (raw === undefined || raw === null) return null;
    const parsed = choicesDocSchema.safeParse(raw);
    return parsed.success && parsed.data.agentId === resolvedAgentId ? parsed.data : null;
  }, [metadata, resolvedAgentId]);
  const [tickNow, setTickNow] = useState(() => Date.now());
  const unifiedView = useMemo(() => deriveUnifiedQaInbox(metadata, resolvedAgentId, qaDoc, tickNow), [metadata, resolvedAgentId, qaDoc, tickNow]);
  const activeIds = useMemo(() => unifiedView.active.map(item => item.id), [unifiedView]);
  const activeIdsRef = useRef(activeIds);
  activeIdsRef.current = activeIds;
  const topicRevisions = useMemo<ReadonlyMap<string, number>>(() => {
    const map = new Map<string, number>();
    if (qaDoc) {
      for (const [id, entry] of Object.entries(qaDoc.topics)) {
        if (entry && typeof entry.revision === "number" && Number.isFinite(entry.revision)) {
          map.set(id, entry.revision);
        }
      }
    }
    for (const answer of legacyAnswerItemsOf(metadata, resolvedAgentId)) {
      if (typeof answer.updatedAt === "number" && Number.isFinite(answer.updatedAt)) {
        map.set(legacyAnswerTopicId(answer.answerId), answer.updatedAt);
      }
    }
    return map;
  }, [qaDoc, metadata, resolvedAgentId]);
  const topicRevisionsRef = useRef(topicRevisions);
  topicRevisionsRef.current = topicRevisions;
  const docRevision = qaDoc?.revision;
  const docRevisionRef = useRef(docRevision);
  docRevisionRef.current = docRevision;
  const settledTopicIds = useMemo<ReadonlySet<string>>(() => {
    const set = new Set<string>();
    if (qaDoc) {
      for (const [id, entry] of Object.entries(qaDoc.topics)) {
        if (entry && entry.settledAt !== null) set.add(id);
      }
    }
    return set;
  }, [qaDoc]);
  // R174: pills open the single curated stream with params {agentId} only. With no legacy topicId
  // deep-link, start at the first actionable curated entry (fallback first historical entry) instead
  // of an empty id that would incorrectly render "topic unavailable".
  const [flowState, setFlowState] = useState<QaFocusFlowState>(() => createQaFocusFlow(initialTopicId || activeIds[0] || "", activeIds, topicRevisions, docRevision));
  const flowRef = useRef(flowState);
  flowRef.current = flowState;
  const currentTopicId = flowState.currentId;
  const topic = qaDoc && currentTopicId && Object.hasOwn(qaDoc.topics, currentTopicId) ? qaDoc.topics[currentTopicId]! : null;
  const legacyChoiceId = parseLegacyChoiceId(currentTopicId);
  const legacyAnswerId = parseLegacyAnswerId(currentTopicId);
  const isLegacyRoute = legacyChoiceId !== null || legacyAnswerId !== null;
  const legacyChoices = useMemo<ChoicesDoc | null>(() => legacyChoicesDocOf(metadata, resolvedAgentId), [metadata, resolvedAgentId]);
  const legacyCard = legacyChoiceId !== null && legacyChoices ? legacyChoices.cards[legacyChoiceId] ?? null : null;
  const legacyAnswer = useMemo(() => {
    if (legacyAnswerId === null) return null;
    return legacyAnswerItemsOf(metadata, resolvedAgentId).find(item => item.answerId === legacyAnswerId) ?? null;
  }, [legacyAnswerId, metadata, resolvedAgentId]);
  const legacyRounds = useMemo<QaRenderedRound[]>(() => {
    if (legacyCard) {
      return [{
        turnId: `legacy-${legacyCard.cardId}`,
        blocks: [
          { kind: "text", role: "user", text: legacyCard.title },
          { kind: "text", role: "assistant", text: legacyCard.hint?.trim().length ? legacyCard.hint : "请在下方确认卡片中完成选择。" },
        ],
      } as QaRenderedRound];
    }
    if (legacyAnswer) {
      const blocks: QaRenderedBlock[] = [{ kind: "text", role: "user", text: legacyAnswer.question }];
      let answerText = legacyAnswer.answer;
      if (typeof legacyAnswer.detail === "string" && legacyAnswer.detail.trim().length > 0) answerText += `\n\n---\n\n${legacyAnswer.detail}`;
      blocks.push({ kind: "text", role: "assistant", text: answerText });
      return [{ turnId: `legacy-answer-${legacyAnswer.answerId}`, blocks } as QaRenderedRound];
    }
    return [];
  }, [legacyCard, legacyAnswer]);
  const hasFocusContent = Boolean(topic) || (legacyChoiceId !== null && legacyCard !== null) || (legacyAnswerId !== null && legacyAnswer !== null);
  // R170 + r3 S-01: claim the single visible modal host ONLY when this screen really renders focus
  // content (and therefore its EditorModal). The missing/unavailable-topic early return below must
  // leave the default host active so an underlying main-entry/pre-opened annotation modal stays visible.
  useEffect(() => {
    if (!hasFocusContent || !runtime || !annotationSession || !annotationScope) return undefined;
    const releaseHost = runtime.editor.activateHost(QA_ANNOTATION_OWNER);
    return () => {
      releaseHost();
      if (runtime.editor.getEditing()?.owner === QA_ANNOTATION_OWNER) runtime.editor.closeEditor();
    };
  }, [hasFocusContent, runtime, annotationSession, annotationScope]);

  useEffect(() => {
    setTickNow(Date.now());
    const expiresAt = topic?.awaiting?.expiresAt ?? legacyCard?.expiresAt;
    if (expiresAt === undefined) return undefined;
    const delay = expiresAt - Date.now();
    if (delay <= 0) return undefined;
    const timer = setTimeout(() => setTickNow(Date.now()), Math.min(delay + 10, 2_147_483_000));
    return () => clearTimeout(timer);
  }, [topic?.awaiting?.expiresAt, legacyCard?.expiresAt, qaDoc?.updatedAt]);

  const pendingCards = useMemo<StoredChoiceCard[]>(() => {
    if (legacyChoiceId !== null) {
      if (!legacyCard || !(legacyCard.expiresAt > tickNow)) return [];
      const state = deriveChoiceCardView(legacyCard, tickNow, false).state;
      return state === "awaiting" || state === "send_failed" ? [legacyCard] : [];
    }
    if (!topic?.awaiting) return [];
    const cards = choicesDoc?.cards ?? {};
    const list: StoredChoiceCard[] = [];
    for (const cardId of topic.awaiting.cardIds) {
      const card = cards[cardId];
      if (!card) continue;
      if (!(card.expiresAt > tickNow)) continue;
      const state = deriveChoiceCardView(card, tickNow, false).state;
      if (state === "awaiting" || state === "send_failed") list.push(card);
    }
    return list;
  }, [legacyChoiceId, legacyCard, topic, choicesDoc, tickNow]);
  const hasPending = pendingCards.length > 0;

  // 原文按需拉取（服务端从私有归档/权威时间线读取），按游标追加最终展示全量 rounds。
  const [rounds, setRounds] = useState<QaRenderedRound[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loadState, setLoadState] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const [loadError, setLoadError] = useState<string | null>(null);
  const [contextComplete, setContextComplete] = useState(true);
  const loadingRef = useRef(false);
  const querySeqRef = useRef(0);
  const reloadKey = topic && !isLegacyRoute ? `${resolvedAgentId}:${currentTopicId}:${topic.revision}` : "";

  useEffect(() => {
    if (isLegacyRoute) {
      // R145-r2 D6：存量 choices / qa-answers 由旧 metadata 直接渲染，绝不调用 v3 get_topic 或伪造 v3 文档。
      setRounds([]); setNextCursor(null); setLoadState("ready"); setLoadError(null); setContextComplete(true);
      return undefined;
    }
    if (!currentTopicId || !topic) { setRounds([]); setNextCursor(null); setLoadState("idle"); return undefined; }
    let cancelled = false;
    const seq = ++querySeqRef.current;
    loadingRef.current = true;
    setRounds([]); setNextCursor(null); setLoadState("loading"); setLoadError(null);
    (async () => {
      try {
        const res: any = await rpcRef.current({ agentId: resolvedAgentId, action: "get_topic", topicId: currentTopicId });
        if (cancelled || seq !== querySeqRef.current) return;
        if (!res || res.ok !== true) {
          setLoadError(typeof res?.error === "string" ? res.error : "原文加载失败");
          setLoadState("error");
          return;
        }
        setRounds(Array.isArray(res.rounds) ? res.rounds : []);
        setNextCursor(typeof res.nextCursor === "string" ? res.nextCursor : null);
        setContextComplete(res.contextComplete !== false);
        setLoadState("ready");
      } catch (error) {
        if (cancelled || seq !== querySeqRef.current) return;
        setLoadError(formatDisplayError(error));
        setLoadState("error");
      } finally {
        if (!cancelled && seq === querySeqRef.current) loadingRef.current = false;
      }
    })();
    return () => { cancelled = true; if (seq === querySeqRef.current) loadingRef.current = false; };
  }, [reloadKey, resolvedAgentId, currentTopicId, isLegacyRoute]);

  const loadMore = useCallback(async () => {
    if (!nextCursor || loadingRef.current || !currentTopicId || isLegacyRoute) return;
    const seq = querySeqRef.current;
    loadingRef.current = true;
    setLoadState("loading");
    setLoadError(null);
    try {
      const res: any = await rpcRef.current({ agentId: resolvedAgentId, action: "get_topic", topicId: currentTopicId, cursor: nextCursor });
      if (seq !== querySeqRef.current) return;
      if (!res || res.ok !== true) {
        setLoadError(typeof res?.error === "string" ? res.error : "原文加载失败");
        setLoadState("error");
        return;
      }
      setRounds(prev => {
        const seen = new Set(prev.map(r => r.turnId));
        const appended = (Array.isArray(res.rounds) ? res.rounds as QaRenderedRound[] : []).filter(r => !seen.has(r.turnId));
        return [...prev, ...appended];
      });
      setNextCursor(typeof res.nextCursor === "string" ? res.nextCursor : null);
      setContextComplete(res.contextComplete !== false);
      setLoadState("ready");
    } catch (error) {
      if (seq === querySeqRef.current) { setLoadError(formatDisplayError(error)); setLoadState("error"); }
    } finally {
      if (seq === querySeqRef.current) loadingRef.current = false;
    }
  }, [nextCursor, resolvedAgentId, currentTopicId]);

  const [followText, setFollowText] = useState("");
  // R145-r3 D5 + R170：clientRequestId 绑定发送前正文与批注快照；相同载荷重试复用，正文/批注变化即换新 ID，成功/清空/切题重置。
  const followDraftRef = useRef<{ topicId: string; text: string; annotationSignature: string; id: string } | null>(null);
  const followInputRef = useRef<any>(null);
  const [busy, setBusy] = useState<"read" | "follow" | null>(null);
  const [error, setError] = useState<string | null>(null);
  // r3 S-03: accepted RPC receipts may be ahead of delayed metadata. Keyed monotonic revisions bridge
  // that gap so an immediate submit uses the latest topic.revision instead of a stale snapshot.
  const [localTopicRevisions, setLocalTopicRevisions] = useState<Record<string, number>>({});
  const [preview, setPreview] = useState<PreviewImage | null>(null);
  const focusControllerRef = useRef<QaFocusCardController | null>(null);
  const [cardUi, setCardUi] = useState<QaFocusCardState>(INITIAL_CARD_UI);
  const cardUiEquals = (a: QaFocusCardState, b: QaFocusCardState) =>
    a.busy === b.busy && a.canSubmit === b.canSubmit && a.hasExplicitSecondary === b.hasExplicitSecondary
    && a.primaryLabel === b.primaryLabel && a.secondaryLabel === b.secondaryLabel && a.error === b.error;
  const onFocusStateChange = useCallback((next: QaFocusCardState) => {
    setCardUi(prev => (cardUiEquals(prev, next) ? prev : next));
  }, []);

  const initialKey = initialTopicId || activeIds[0] || "";
  useEffect(() => {
    // 宿主以全新 params 复用同一 screen 时按新打开目标重建；内部原地顺切不改 params，不会触发这里。
    if (flowRef.current.terminated || flowRef.current.currentId === initialKey) return;
    const next = createQaFocusFlow(initialKey, activeIdsRef.current, topicRevisionsRef.current, docRevisionRef.current);
    flowRef.current = next;
    setFlowState(next);
  }, [initialKey]);

  const scrollRef = useRef<any>(null);
  const scrolledTopicRef = useRef<string | null>(null);
  // R172: one-shot automatic arrival position. User drag/wheel/touch permanently relinquishes it.
  const autoPositionReleasedRef = useRef(false);
  const autoPositionedRef = useRef(false);
  const dividerOffsetRef = useRef<number | null>(null);
  const relinquishAutoPosition = useCallback(() => {
    autoPositionReleasedRef.current = true;
    autoPositionedRef.current = true;
  }, []);
  const newDividerSeq = useMemo(() => qaNewMessageDividerSeq(qaDoc, tickNow), [qaDoc, tickNow]);
  const dividerBeforeRounds = newDividerSeq !== null && topic?.unreadAssistant === true;
  const dividerBeforePending = newDividerSeq !== null && !dividerBeforeRounds && hasPending;
  const maybeAutoPosition = useCallback((animated = false) => {
    if (autoPositionReleasedRef.current || autoPositionedRef.current) return;
    const scroll = scrollRef.current;
    if (!scroll) return;
    const firstPending = pendingCards[0];
    const pendingY = firstPending ? cardLayoutsRef.current[firstPending.cardId]?.y : undefined;
    const dividerY = dividerOffsetRef.current;
    try {
      if (dividerBeforeRounds && newDividerSeq !== null && dividerY !== null && typeof scroll.scrollTo === "function") {
        scroll.scrollTo({ x: 0, y: Math.max(0, dividerY - 12), animated });
        autoPositionedRef.current = true;
        return;
      }
      if (hasPending && pendingY !== undefined && Number.isFinite(pendingY) && typeof scroll.scrollTo === "function") {
        scroll.scrollTo({ x: 0, y: Math.max(0, pendingY - 12), animated });
        autoPositionedRef.current = true;
        return;
      }
      if (loadState === "ready" && nextCursor === null && typeof scroll.scrollToEnd === "function") {
        scroll.scrollToEnd({ animated });
        autoPositionedRef.current = true;
      }
    } catch { /* structural host without imperative scroll */ }
  }, [dividerBeforeRounds, newDividerSeq, hasPending, pendingCards, loadState, nextCursor]);
  const scrollToNextPending = useCallback((animated = true) => {
    const scroll = scrollRef.current;
    if (!scroll) return;
    const first = pendingCards[0];
    const y = first ? cardLayoutsRef.current[first.cardId]?.y : undefined;
    try {
      if (y !== undefined && Number.isFinite(y) && typeof scroll.scrollTo === "function") scroll.scrollTo({ x: 0, y: Math.max(0, y - 12), animated });
      else scroll.scrollToEnd?.({ animated });
    } catch { /* ignore */ }
  }, [pendingCards]);
  const pendingSignal = pendingCards.map(card => card.cardId).join("|");
  const previousPendingSignalRef = useRef(pendingSignal);
  useEffect(() => {
    const previous = previousPendingSignalRef.current;
    if (previous === pendingSignal) return;
    previousPendingSignalRef.current = pendingSignal;
    const before = previous ? previous.split("|").length : 0;
    if (pendingCards.length > 0 && pendingCards.length < before) scrollToNextPending(true);
  }, [pendingSignal, pendingCards.length, scrollToNextPending]);
  const focusedInputRef = useRef<"card" | "followup" | null>(null);
  const pendingCardIdsRef = useRef<string[]>([]);
  pendingCardIdsRef.current = pendingCards.map(card => card.cardId);
  const activeCardIdRef = useRef<string | null>(null);
  activeCardIdRef.current = pendingCards[0]?.cardId ?? null;
  const cardLayoutsRef = useRef<Record<string, { y: number; height: number }>>({});
  const scrollViewportHeightRef = useRef(0);
  const scrollContentHeightRef = useRef(0);
  const scrollContentGap = compact ? 18 : 24;
  const scrollContentBottomPadding = 28;
  const inputScrollHandleRef = useRef<{ kind: "raf" | "timeout"; id: any } | null>(null);
  const cancelPendingInputScroll = useCallback(() => {
    const pending = inputScrollHandleRef.current;
    if (!pending) return;
    const g = globalThis as any;
    try {
      if (pending.kind === "raf" && typeof g.cancelAnimationFrame === "function") g.cancelAnimationFrame(pending.id);
      else clearTimeout(pending.id);
    } catch { /* ignore */ }
    inputScrollHandleRef.current = null;
  }, []);
  // R163：延迟一帧让键盘/底栏布局生效后，把当前聚焦输入框所在的底部区域滚入 ScrollView 可视区。
  const scrollFocusedInputIntoView = useCallback((animated = true) => {
    cancelPendingInputScroll();
    const g = globalThis as any;
    const run = () => {
      inputScrollHandleRef.current = null;
      const scroll = scrollRef.current;
      if (!scroll) return;
      try {
        // 同话题多卡时第一张可交互卡并不在内容最底部：按该卡 onLayout 位置滚动到「卡片底部（备注/回答输入框所在）贴视口底部」，
        // 避免盲目 scrollToEnd 把正在输入的卡片顶出上方；单卡或底部追问输入框仍直接滚到内容底部。
        const focusedKind = focusedInputRef.current;
        const cardIds = pendingCardIdsRef.current;
        const activeCardId = activeCardIdRef.current;
        const activeIndex = activeCardId ? cardIds.indexOf(activeCardId) : -1;
        const viewportHeight = scrollViewportHeightRef.current;
        const contentHeight = scrollContentHeightRef.current;
        if (focusedKind === "card" && cardIds.length > 1 && activeIndex >= 0 && contentHeight > 0 && viewportHeight > 0 && typeof scroll.scrollTo === "function") {
          // 以内容总高减去当前卡之后各卡高度/间距与内容底部内边距，反推当前可交互卡底边（不依赖易滞后的 y）。
          let trailing = 0;
          let complete = true;
          for (let i = activeIndex + 1; i < cardIds.length; i += 1) {
            const height = cardLayoutsRef.current[cardIds[i]!]?.height ?? 0;
            if (!(height > 0)) { complete = false; break; }
            trailing += height + scrollContentGap;
          }
          if (complete) {
            const activeBottom = contentHeight - scrollContentBottomPadding - trailing;
            const targetY = Math.max(0, activeBottom - viewportHeight + 8);
            scroll.scrollTo({ x: 0, y: targetY, animated });
            return;
          }
        }
        scroll.scrollToEnd?.({ animated });
      } catch { /* 旧宿主/结构替身无命令式滚动时保持可输入 */ }
    };
    if (typeof g.requestAnimationFrame === "function") {
      const id = g.requestAnimationFrame(run);
      inputScrollHandleRef.current = { kind: "raf", id };
    } else {
      const id = setTimeout(run, 0);
      inputScrollHandleRef.current = { kind: "timeout", id };
    }
  }, [cancelPendingInputScroll, scrollContentGap]);
  useEffect(() => () => { cancelPendingInputScroll(); }, [cancelPendingInputScroll]);
  const handleCardInputFocus = useCallback(() => {
    focusedInputRef.current = "card";
    scrollFocusedInputIntoView(true);
  }, [scrollFocusedInputIntoView]);
  const handleCardInputBlur = useCallback(() => {
    if (focusedInputRef.current === "card") focusedInputRef.current = null;
  }, []);
  const handleFollowupInputFocus = useCallback(() => {
    focusedInputRef.current = "followup";
    scrollFocusedInputIntoView(true);
  }, [scrollFocusedInputIntoView]);
  const handleFollowupInputBlur = useCallback(() => {
    if (focusedInputRef.current === "followup") focusedInputRef.current = null;
  }, []);
  const previousKeyboardHeightRef = useRef(0);
  useEffect(() => {
    const previous = previousKeyboardHeightRef.current;
    previousKeyboardHeightRef.current = keyboardInset.keyboardHeight;
    if (previous <= 0 && keyboardInset.keyboardHeight > 0 && focusedInputRef.current !== null) {
      scrollFocusedInputIntoView(true);
    }
  }, [keyboardInset.keyboardHeight, scrollFocusedInputIntoView]);
  useEffect(() => {
    const id = flowState.currentId;
    if (scrolledTopicRef.current === null) { scrolledTopicRef.current = id; return; }
    if (scrolledTopicRef.current === id) return;
    scrolledTopicRef.current = id;
    try { scrollRef.current?.scrollTo?.({ x: 0, y: 0, animated: false }); } catch { /* 旧宿主无命令式滚动时由新内容自然置顶 */ }
  }, [flowState.currentId]);

  const followTopicKey = currentTopicId;
  useEffect(() => {
    focusedInputRef.current = null;
    cancelPendingInputScroll();
    followDraftRef.current = null;
    setFollowText("");
    setError(null);
    setPreview(null);
    setCardUi(INITIAL_CARD_UI);
    setLocalTopicRevisions({});
  }, [followTopicKey, cancelPendingInputScroll]);

  const leave = useCallback(() => {
    try { navigation?.openAgent({ agentId: resolvedAgentId, serverId: hostId }); } catch { /* 旧宿主无导航时忽略 */ }
  }, [navigation, resolvedAgentId, hostId]);
  const leaveRef = useRef(leave);
  leaveRef.current = leave;

  const applyFlowState = useCallback((next: QaFocusFlowState) => {
    if (flowRef.current === next) return;
    flowRef.current = next;
    setFlowState(next);
  }, []);

  // 动作成功：部分提交停留在当前话题；离队写入 revision 墓碑并顺切下一条；全零或历史回看清空墓碑返回（轻提示仅用于仍留主会话的历史回看）。
  const applyActionSuccess = useCallback((actionTopicId: string, stillActive: boolean, completedRevision?: number): QaFocusFlowStep => {
    const step = qaFocusActionSucceeded(flowRef.current, {
      topicId: actionTopicId,
      activeIds: activeIdsRef.current,
      stillActive,
      completedRevision,
      revisions: topicRevisionsRef.current,
    });
    applyFlowState(step.state);
    if (step.effect === "leave") {
      if (step.remainingActive > 0) setQaReturnNotice(hostId, resolvedAgentId, { remaining: step.remainingActive });
      else clearQaReturnNotice(hostId, resolvedAgentId);
      leaveRef.current();
    }
    return step;
  }, [applyFlowState, hostId, resolvedAgentId]);

  // 权威 metadata 刷新（含动作落盘推送先于回执 / 外部服务端刷新）：主防线按 docRevision 丢弃整帧旧快照，次防线按 revision 抬升/settledTopicIds 立墓碑并自动顺切或全零返回。
  useEffect(() => {
    const step = qaFocusViewChanged(flowRef.current, activeIds, topicRevisions, { docRevision, settledTopicIds });
    applyFlowState(step.state);
    if (step.effect === "leave") {
      clearQaReturnNotice(hostId, resolvedAgentId);
      leaveRef.current();
    }
  }, [activeIds, topicRevisions, docRevision, settledTopicIds, applyFlowState, hostId, resolvedAgentId]);

  // 暂不处理（仅本地）/ Esc：立即返回主会话，绝不顺切，不改变任何待处理状态（右上角宿主关闭只关路由，不进入动作回执）。
  const manualLeave = useCallback(() => {
    if (flowRef.current.terminated) return;
    const step = qaFocusManualLeave(flowRef.current);
    applyFlowState(step.state);
    leave();
  }, [applyFlowState, leave]);

  const resolveCompletedRevision = useCallback((receipt: any, fallbackRev: number, actionTopicId: string): number => {
    const receiptRev = typeof receipt?.topicRevision === "number" && Number.isFinite(receipt.topicRevision) && receipt.topicRevision >= 0
      ? receipt.topicRevision
      : 0;
    const snapshotRev = topicRevisionsRef.current.get(actionTopicId) ?? 0;
    return Math.max(receiptRev, Number.isFinite(fallbackRev) && fallbackRev >= 0 ? fallbackRev : 0, snapshotRev);
  }, []);

  const rememberTopicRevision = useCallback((actionTopicId: string, revision: unknown) => {
    if (typeof revision !== "number" || !Number.isFinite(revision) || revision < 0) return;
    setLocalTopicRevisions(previous => (previous[actionTopicId] ?? 0) >= revision ? previous : { ...previous, [actionTopicId]: revision });
  }, []);

  const topicRevision = topic ? Math.max(topic.revision, localTopicRevisions[topic.topicId] ?? 0) : 0;
  const markRead = useCallback(async () => {
    const actionTopicId = currentTopicId;
    if (legacyAnswerId !== null) {
      if (!legacyAnswer || busy) return;
      setBusy("read"); setError(null);
      try {
        const res: any = await legacyAnswersRpcRef.current({ agentId: resolvedAgentId, action: "mark_read", answerId: legacyAnswer.answerId });
        if (!res || res.ok !== true) {
          if (flowRef.current.currentId === actionTopicId) setError(formatDisplayError(res?.error ?? "标已读失败"));
          return;
        }
        applyActionSuccess(actionTopicId, false, resolveCompletedRevision(res, legacyAnswer.updatedAt, actionTopicId));
      } catch (e) {
        if (flowRef.current.currentId === actionTopicId) setError(formatDisplayError(e));
      } finally {
        setBusy(null);
      }
      return;
    }
    if (!topic || busy) return;
    setBusy("read"); setError(null);
    try {
      const res: any = await rpcRef.current({ agentId: resolvedAgentId, action: "mark_read", topicId: topic.topicId, expectedRevision: topicRevision });
      if (!res || res.ok !== true) {
        if (flowRef.current.currentId === actionTopicId) setError(formatDisplayError(res?.error ?? "标已读失败"));
        return;
      }
      rememberTopicRevision(actionTopicId, res.topicRevision);
      applyActionSuccess(actionTopicId, receiptKeepsCurrentActive(res, actionTopicId), resolveCompletedRevision(res, topicRevision, actionTopicId));
    } catch (e) {
      if (flowRef.current.currentId === actionTopicId) setError(formatDisplayError(e));
    } finally {
      setBusy(null);
    }
  }, [currentTopicId, legacyAnswerId, legacyAnswer, busy, resolvedAgentId, topic, topicRevision, applyActionSuccess, resolveCompletedRevision, rememberTopicRevision]);

  const followUp = useCallback(async () => {
    if (!topic || busy === "follow") return;
    const actionTopicId = topic.topicId;
    const raw = followText;
    const notesToSend = annotationSession && annotationScope ? annotationSession.store.drafts(annotationScope) : [];
    const annotationBatchId = annotationSession && annotationScope ? annotationSession.store.batchId(annotationScope) : undefined;
    const withAnnotations = notesToSend.length > 0 && typeof annotationBatchId === "string" && annotationBatchId.length > 0;
    if (raw.trim().length === 0 && !withAnnotations) return;
    const annotationSignature = withAnnotations
      ? `${annotationBatchId}:${notesToSend.map(note => `${note.id}@${note.revision}:${note.question}`).join("|")}`
      : "";
    // R170-r2 SWV085-R170-01: freeze exactly what this request sends before awaiting the RPC.
    // Cleanup later requires id + revision + question to still match; an in-flight edit is a new revision
    // that was NOT part of this payload and must survive server success untouched.
    const sentDraftSnapshots = withAnnotations
      ? notesToSend.map(note => ({ id: note.id, revision: note.revision, question: note.question }))
      : [];
    let payloadText = raw;
    if (withAnnotations) {
      try {
        // Single authoritative serialization contract shared with AttachmentSync / the host composer attachment.
        payloadText = formatSubmission(raw, notesToSend, annotationBatchId!);
      } catch (formatError) {
        setError(formatDisplayError(formatError));
        return;
      }
    }
    const draftKey = topic.topicId;
    if (!followDraftRef.current || followDraftRef.current.topicId !== draftKey || followDraftRef.current.text !== raw || followDraftRef.current.annotationSignature !== annotationSignature) {
      followDraftRef.current = { topicId: draftKey, text: raw, annotationSignature, id: newFollowRequestId() };
    }
    const clientRequestId = followDraftRef.current.id;
    setBusy("follow"); setError(null);
    try {
      const res: any = await rpcRef.current({
        agentId: resolvedAgentId, action: "follow_up", topicId: actionTopicId, text: payloadText, clientRequestId,
        // R169-r2 SWV085-R169-01: pending-card follow-ups explicitly opt out of answered_in_chat settlement.
        ...(hasPending ? { preservePending: true } : {}),
      });
      if (!res || res.ok !== true) {
        if (flowRef.current.currentId === actionTopicId) setError(formatDisplayError(res?.error ?? "追问失败"));
        return;
      }
      // R170 + r3 F-242-R2-01/S-02: the host accepted the formatted payload. NEVER scope-clear from the
      // possibly stale local mirror. Each frozen sent snapshot is conditionally removed by the host
      // (expectedRevision = sent.revision); a stale/rejected note is recorded and skipped while the
      // remaining unchanged sent drafts are still cleaned up.
      if (withAnnotations && annotationSession && annotationScope) {
        const cleanup = await cleanupSentAnnotationSnapshots(annotationSession, sentDraftSnapshots);
        annotationCleanupSkipsRef.current = cleanup.skipped;
      }
      // 推送先到并已顺切时，旧话题的迟到回执不得清掉新话题正在编辑的草稿。
      if (flowRef.current.currentId === actionTopicId) {
        followDraftRef.current = null;
        setFollowText("");
      }
      // 正常回执的 nextTopicId 不再指向当前（已清 awaiting/unread）→ 活跃条目离队顺切；若服务端确认当前仍活跃（极晚到达的幂等回放遇新回复）则停留；历史回看只正常返回。
      // r3 S-03: receipt topicRevision is authoritative for an immediate follow-up submit even if metadata lags.
      rememberTopicRevision(actionTopicId, res.topicRevision);
      applyActionSuccess(actionTopicId, receiptKeepsCurrentActive(res, actionTopicId), resolveCompletedRevision(res, topicRevision, actionTopicId));
    } catch (e) {
      if (flowRef.current.currentId === actionTopicId) setError(formatDisplayError(e));
    } finally {
      setBusy(null);
    }
  }, [topic, topicRevision, busy, followText, resolvedAgentId, applyActionSuccess, resolveCompletedRevision, rememberTopicRevision, annotationSession, annotationScope, annotationRevision, hasPending]);

  const submitChoice = useCallback(async (payload: { cardId: string; actionId: string; selectedIds: string[]; note?: string }) => {
    const actionTopicId = currentTopicId;
    if (legacyChoiceId !== null) {
      setError(null);
      const res: any = await legacyChoicesRpcRef.current({
        agentId: resolvedAgentId, action: "submit", cardId: payload.cardId, actionId: payload.actionId,
        selectedIds: payload.selectedIds, ...(payload.note !== undefined ? { note: payload.note } : {}),
      });
      if (!res || res.ok === false || res.card?.state === "send_failed" || res.card?.submission?.sendFailed === true) {
        throw new Error(typeof res?.error === "string" ? res.error : "提交失败");
      }
      applyActionSuccess(actionTopicId, false, resolveCompletedRevision(res, 0, actionTopicId));
      return;
    }
    if (!actionTopicId) throw new Error("问答事项不存在");
    setError(null);
    const res: any = await rpcRef.current({
      agentId: resolvedAgentId, action: "submit_choice", topicId: actionTopicId, cardId: payload.cardId, actionId: payload.actionId,
      selectedIds: payload.selectedIds, expectedRevision: topicRevision, ...(payload.note !== undefined ? { note: payload.note } : {}),
    });
    if (!res || res.ok !== true) throw new Error(typeof res?.error === "string" ? res.error : "提交失败");
    // 仅当回执 nextTopicId 仍指向当前话题（同话题还有待确认卡片）时停留；否则当前条目已离队，顺切或全零返回。
    rememberTopicRevision(actionTopicId, res.topicRevision);
    applyActionSuccess(actionTopicId, receiptKeepsCurrentActive(res, actionTopicId), resolveCompletedRevision(res, topicRevision, actionTopicId));
  }, [currentTopicId, legacyChoiceId, resolvedAgentId, topicRevision, applyActionSuccess, resolveCompletedRevision, rememberTopicRevision]);

  const deferOrSecondary = useCallback(() => {
    if (cardUi.busy) return;
    if (cardUi.hasExplicitSecondary) {
      return focusControllerRef.current?.submitSecondary();
    }
    manualLeave();
    return undefined;
  }, [cardUi.busy, cardUi.hasExplicitSecondary, manualLeave]);

  useEffect(() => subscribeQaKeydown((event: any) => {
    if (event?.key === "Escape") {
      if (preview) { setPreview(null); event.preventDefault?.(); }
      else { manualLeave(); }
      return;
    }
    if ((event?.metaKey || event?.ctrlKey) && event?.key === "Enter") {
      if (hasPending) {
        if (cardUi.canSubmit) { event.preventDefault?.(); void focusControllerRef.current?.submitPrimary(); }
      } else if (!busy) {
        event.preventDefault?.();
        void followUp();
      }
    }
  }), [preview, manualLeave, hasPending, cardUi.canSubmit, busy, followUp]);

  if (!topic && !(legacyChoiceId !== null && legacyCard) && !(legacyAnswerId !== null && legacyAnswer)) {
    return (
      <View testID="qa-focus-screen" style={{ flex: 1, minHeight: 0, width: "100%", backgroundColor: c.surface0, alignItems: "center", justifyContent: "center", padding: 24 }}>
        <Text style={{ color: c.foregroundMuted, fontSize: base, lineHeight: lineH, textAlign: "center" }}>该问答事项不存在或暂不可用</Text>
      </View>
    );
  }

  const paddingX = compact ? 16 : 32;
  const maxWidth = 860;
  const displayRounds = isLegacyRoute ? legacyRounds : rounds;
  const annotationDrafts: Annotation[] = annotationSession && annotationScope ? annotationSession.store.drafts(annotationScope) : [];
  const annotationError = annotationSession?.error ?? "";
  const readDisabled = legacyAnswerId !== null
    ? busy === "read" || !legacyAnswer
    : busy === "read" || !topic || (!topic.unreadAssistant && topic.awaiting === null);
  const sendDisabled = busy === "follow" || (followText.trim().length === 0 && annotationDrafts.length === 0);
  const secondaryLabel = cardUi.hasExplicitSecondary ? cardUi.secondaryLabel : "暂不处理";
  const primaryDisabled = !cardUi.canSubmit || cardUi.busy;

  const renderBlock = (round: QaRenderedRound, block: QaRenderedBlock, index: number) => {
    if (block.kind === "text") {
      const messageId = qaFocusAnnotationMessageId(round.turnId, index);
      const messageNotes = annotationDrafts.filter(note => note.anchor.messageId === messageId);
      const annotatedBody = runtime && annotationScope && annotationSession && block.text.trim().length > 0
        ? <QaAnnotatedText runtime={runtime} scope={annotationScope} notes={messageNotes} messageId={messageId} text={block.text} theme={theme} onOpenEditor={openAnnotationEditor} />
        : <Markdown>{block.text}</Markdown>;
      if (block.role === "user") {
        return (
          <View key={`${round.turnId}-${index}`} testID="qa-user-message" style={resolveUserBubbleStyle(theme, compact)}>
            <Text testID="qa-user-label" style={resolveUserBubbleLabelStyle(theme)}>我</Text>
            {annotatedBody}
          </View>
        );
      }
      return (
        <View key={`${round.turnId}-${index}`} style={{ width: "100%", minWidth: 0 }}>
          {annotatedBody}
        </View>
      );
    }
    if (block.kind === "user_action") {
      const lines: string[] = [];
      if (block.selectedLabels.length > 0) lines.push(`你选择了：${block.selectedLabels.join("、")}`);
      else if (block.textMode) lines.push(block.note ? `回答：${block.note}` : "已提交回答");
      else if (block.actionLabel) lines.push(`你点了：${block.actionLabel}`);
      if (block.note && !block.textMode) lines.push(`补充：${block.note}`);
      return (
        <View key={`${round.turnId}-${index}`} testID="qa-user-action" style={resolveUserBubbleStyle(theme, compact)}>
          <Text testID="qa-user-label" style={resolveUserBubbleLabelStyle(theme)}>我</Text>
          {lines.map((line, i) => (
            <Text key={i} selectable style={{ color: c.foreground, fontSize: base, lineHeight: lineH }}>{line}</Text>
          ))}
        </View>
      );
    }
    // image block
    const alignSelf = block.role === "user" ? "flex-end" : "flex-start";
    return (
      <View key={`${round.turnId}-${index}`} style={{ alignSelf, maxWidth: "100%" }}>
        <QaImage
          agentId={resolvedAgentId} topicId={currentTopicId} turnId={round.turnId} blockIndex={index}
          alt={block.alt} {...(block.fileName ? { fileName: block.fileName } : {})} theme={theme} compact={compact}
          onOpen={(image: LoadedQaImage) => setPreview({ uri: image.uri, alt: image.alt, ...(image.fileName ? { fileName: image.fileName } : {}) })}
        />
      </View>
    );
  };

  const renderRound = (round: QaRenderedRound, roundIndex: number) => (
    <View key={`${round.turnId}-${roundIndex}`} testID={`qa-round-${round.turnId}`} style={{ width: "100%", gap: compact ? 10 : 12 }}>
      {round.blocks.map((block, index) => renderBlock(round, block, index))}
    </View>
  );
  const webPaneAttrs = Platform.OS === "web" && runtime && annotationScope
    ? { dataSet: { caScope: JSON.stringify(annotationScope), caOwner: runtime.instanceId } }
    : {};

  return (
    <View
      ref={webPaneRef}
      testID="qa-focus-screen"
      {...(webPaneAttrs as any)}
      onLayout={keyboardInset.onLayout}
      style={{ flex: 1, minHeight: 0, width: "100%", backgroundColor: c.surface0, position: "relative", paddingBottom: keyboardInset.paddingBottom }}
    >
      {pendingCards.length >= 1 ? (
        <Pressable
          testID="qa-pending-locator"
          accessibilityRole="button"
          accessibilityLabel={`待处理 ${pendingCards.length} 项，定位到下一项`}
          onPress={() => scrollToNextPending(true)}
          style={({ pressed }) => ({
            flexShrink: 0, minHeight: 36, paddingHorizontal: paddingX, paddingVertical: 6, borderBottomWidth: 1, borderBottomColor: c.border,
            backgroundColor: pressed ? c.surface1 : c.surface0, flexDirection: "row", alignItems: "center", justifyContent: "center",
          })}
        >
          <Text style={{ color: c.foregroundMuted, fontSize: sm, lineHeight: smLineH }}>{`待处理 ${pendingCards.length} 项 · 下一项 ↓`}</Text>
        </Pressable>
      ) : null}
      <ScrollView
        ref={scrollRef}
        testID="qa-focus-scroll"
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="interactive"
        onScrollBeginDrag={relinquishAutoPosition}
        onTouchStart={relinquishAutoPosition}
        {...({ onWheel: relinquishAutoPosition } as any)}
        style={{ flex: 1, minHeight: 0 }}
        onLayout={(event: any) => {
          const height = Number(event?.nativeEvent?.layout?.height);
          if (Number.isFinite(height) && height > 0 && height !== scrollViewportHeightRef.current) {
            const hadMeasured = scrollViewportHeightRef.current > 0;
            scrollViewportHeightRef.current = height;
            // 键盘弹起/收起使 ScrollView 视口高度变化（原生 adjustResize 或外层 paddingBottom 生效）时，
            // 若输入框仍获焦，按最新视口高度再校正一次，避免首帧拿旧视口高度滚动导致多卡场景偏差。
            if (hadMeasured && keyboardInset.keyboardHeight > 0 && focusedInputRef.current !== null) scrollFocusedInputIntoView(true);
          }
        }}
        onContentSizeChange={(_width: number, height: number) => {
          const nextHeight = Number(height);
          if (Number.isFinite(nextHeight) && nextHeight > 0 && nextHeight !== scrollContentHeightRef.current) {
            scrollContentHeightRef.current = nextHeight;
            maybeAutoPosition(false);
            if (keyboardInset.keyboardHeight > 0 && focusedInputRef.current !== null) scrollFocusedInputIntoView(true);
          }
        }}
        contentContainerStyle={{ alignSelf: "center", width: "100%", maxWidth, paddingHorizontal: paddingX, paddingTop: compact ? 16 : 24, paddingBottom: scrollContentBottomPadding, gap: scrollContentGap }}
        scrollEventThrottle={200}
        onScroll={(event: any) => {
          const native = event?.nativeEvent;
          if (!native) return;
          const { contentOffset, contentSize, layoutMeasurement } = native;
          if (!contentOffset || !contentSize || !layoutMeasurement) return;
          if (autoPositionReleasedRef.current && topic?.unreadAssistant && !hasPending && !busy
            && contentOffset.y + layoutMeasurement.height >= contentSize.height - 80) {
            // R172: only an explicit user drag/wheel advancement past the unread content advances the read cursor.
            void markRead();
          }
          if (!nextCursor || loadingRef.current) return;
          if (contentOffset.y + layoutMeasurement.height >= contentSize.height - 180) void loadMore();
        }}
      >
        {dividerBeforeRounds ? (
          <View
            testID="qa-new-message-divider"
            onLayout={(event: any) => {
              const y = Number(event?.nativeEvent?.layout?.y);
              if (Number.isFinite(y)) { dividerOffsetRef.current = y; maybeAutoPosition(false); }
            }}
            style={{ flexDirection: "row", alignItems: "center", gap: 10, paddingVertical: 2 }}
          >
            <View style={{ flex: 1, height: 1, backgroundColor: c.border }} />
            <Text style={{ color: c.foregroundMuted, fontSize: sm, lineHeight: smLineH }}>— 以下为新消息 —</Text>
            <View style={{ flex: 1, height: 1, backgroundColor: c.border }} />
          </View>
        ) : null}
        {displayRounds.length > 0 ? displayRounds.map(renderRound) : null}
        {displayRounds.length === 0 && loadState === "loading" ? (
          <Text style={{ color: c.foregroundMuted, fontSize: base, lineHeight: lineH }}>正在加载原文…</Text>
        ) : null}
        {displayRounds.length === 0 && loadState === "ready" && !contextComplete ? (
          <Text style={{ color: c.foregroundMuted, fontSize: base, lineHeight: lineH }}>该事项原文暂不可用（宿主已清理且本地归档缺失）。</Text>
        ) : null}
        {displayRounds.length === 0 && loadState === "error" ? (
          <View style={{ gap: 10, alignItems: "flex-start" }}>
            <Text style={{ color: c.statusDanger, fontSize: base, lineHeight: lineH }}>{loadError ?? "原文加载失败"}</Text>
            <Pressable testID="qa-load-retry" accessibilityRole="button" accessibilityLabel="重试加载原文" onPress={() => { setLoadState("idle"); setLoadError(null); setRounds([]); setNextCursor(null); const seq = ++querySeqRef.current; loadingRef.current = true; setLoadState("loading"); (async () => { try { const res: any = await rpcRef.current({ agentId: resolvedAgentId, action: "get_topic", topicId: currentTopicId }); if (seq !== querySeqRef.current) return; if (!res || res.ok !== true) { setLoadError(res?.error ?? "原文加载失败"); setLoadState("error"); return; } setRounds(Array.isArray(res.rounds) ? res.rounds : []); setNextCursor(typeof res.nextCursor === "string" ? res.nextCursor : null); setContextComplete(res.contextComplete !== false); setLoadState("ready"); } catch (e) { if (seq === querySeqRef.current) { setLoadError(formatDisplayError(e)); setLoadState("error"); } } finally { if (seq === querySeqRef.current) loadingRef.current = false; } })(); }} style={{ minHeight: 40, paddingHorizontal: 14, borderRadius: 8, borderWidth: 1, borderColor: c.border, justifyContent: "center" }}>
              <Text style={{ color: c.foreground, fontSize: base, lineHeight: lineH }}>重试</Text>
            </Pressable>
          </View>
        ) : null}
        {displayRounds.length > 0 && loadState === "error" ? (
          <Text style={{ color: c.statusDanger, fontSize: sm, lineHeight: smLineH }}>{loadError ?? "原文加载失败"}</Text>
        ) : null}
        {displayRounds.length > 0 && !contextComplete && loadState !== "error" ? (
          <Text style={{ color: c.foregroundMuted, fontSize: sm, lineHeight: smLineH }}>部分原文暂不可用。</Text>
        ) : null}
        {nextCursor !== null ? (
          <Pressable
            testID="qa-load-more"
            accessibilityRole="button"
            accessibilityLabel="加载更多原文"
            disabled={loadState === "loading"}
            onPress={() => { void loadMore(); }}
            style={{ alignSelf: "center", minHeight: 40, paddingHorizontal: 14, borderRadius: 8, borderWidth: 1, borderColor: c.border, justifyContent: "center", alignItems: "center", opacity: loadState === "loading" ? 0.55 : 1 }}
          >
            <Text style={{ color: c.foreground, fontSize: sm, lineHeight: smLineH }}>{loadState === "loading" ? "加载中…" : "加载更多原文"}</Text>
          </Pressable>
        ) : null}
        {nextCursor === null && loadState === "ready" && dividerBeforePending ? (
          <View
            testID="qa-new-message-divider"
            onLayout={(event: any) => {
              const y = Number(event?.nativeEvent?.layout?.y);
              if (Number.isFinite(y)) { dividerOffsetRef.current = y; maybeAutoPosition(false); }
            }}
            style={{ flexDirection: "row", alignItems: "center", gap: 10, paddingVertical: 2 }}
          >
            <View style={{ flex: 1, height: 1, backgroundColor: c.border }} />
            <Text style={{ color: c.foregroundMuted, fontSize: sm, lineHeight: smLineH }}>— 以下为新消息 —</Text>
            <View style={{ flex: 1, height: 1, backgroundColor: c.border }} />
          </View>
        ) : null}
        {nextCursor === null && loadState === "ready" && hasPending ? pendingCards.map((card, index) => (
          <View
            key={card.cardId}
            testID={`qa-focus-choices-${card.cardId}`}
            onLayout={(event: any) => {
              const layout = event?.nativeEvent?.layout;
              const y = Number(layout?.y);
              const height = Number(layout?.height);
              if (Number.isFinite(y) && Number.isFinite(height) && height > 0) { cardLayoutsRef.current[card.cardId] = { y, height }; if (index === 0) maybeAutoPosition(false); }
            }}
            style={{ width: "100%", gap: 8 }}
          >
            <ChoiceCardSurface
              agentId={resolvedAgentId}
              hostId={hostId}
              view={deriveChoiceCardView(card, tickNow, false)}
              interactive={index === 0}
              testID={`qa-focus-card-${card.cardId}`}
              theme={theme}
              layout={layout}
              hideActionBar
              plainChrome
              submitChoice={index === 0 ? submitChoice : undefined}
              focusControllerRef={index === 0 ? focusControllerRef : undefined}
              onFocusStateChange={index === 0 ? onFocusStateChange : undefined}
              onInputFocus={index === 0 ? handleCardInputFocus : undefined}
              onInputBlur={index === 0 ? handleCardInputBlur : undefined}
            />
            {index === 0 ? (
              <View testID={`qa-focus-card-actions-${card.cardId}`} style={{ width: "100%", flexDirection: "row", alignItems: "center", gap: 10 }}>
                <Pressable
                  testID="qa-focus-defer"
                  accessibilityRole="button"
                  accessibilityLabel={secondaryLabel}
                  disabled={cardUi.busy}
                  onPress={deferOrSecondary}
                  style={({ pressed }) => ({
                    minHeight: compact ? 46 : 40, paddingHorizontal: 16, borderRadius: 10, borderWidth: 1, borderColor: c.border,
                    backgroundColor: pressed ? c.surface1 : "transparent", justifyContent: "center", alignItems: "center", opacity: cardUi.busy ? 0.55 : 1,
                  })}
                >
                  <Text style={{ color: c.foreground, fontSize: base, lineHeight: lineH }}>{secondaryLabel}</Text>
                </Pressable>
                <Pressable
                  testID="qa-focus-primary"
                  accessibilityRole="button"
                  accessibilityLabel="提交"
                  disabled={primaryDisabled}
                  onPress={() => focusControllerRef.current?.submitPrimary()}
                  style={({ pressed }) => ({
                    flex: 1, minHeight: compact ? 46 : 40, paddingHorizontal: 18, borderRadius: 10, borderWidth: 1, borderColor: c.accent,
                    backgroundColor: pressed ? c.surface2 : c.accent, justifyContent: "center", alignItems: "center", opacity: primaryDisabled ? 0.45 : 1,
                  })}
                >
                  <Text style={{ color: c.accentForeground, fontSize: base, lineHeight: lineH, fontWeight: "600" }}>提交</Text>
                </Pressable>
              </View>
            ) : null}
            {index === 0 && cardUi.error ? (
              <Text testID="qa-focus-card-error" accessibilityRole="alert" style={{ color: c.statusDanger, fontSize: sm, lineHeight: smLineH }}>{cardUi.error}</Text>
            ) : null}
          </View>
        )) : null}
      </ScrollView>

      <View testID="qa-focus-toolbar" style={{ borderTopWidth: 1, borderTopColor: c.border, backgroundColor: c.surface0, paddingHorizontal: paddingX, paddingTop: 10, paddingBottom: compact ? 12 : 10 }}>
        <View style={{ width: "100%", maxWidth, alignSelf: "center", gap: 6 }}>
          {annotationDrafts.length > 0 && annotationSession && annotationScope ? (
            <View testID="qa-focus-annotation-bar" style={{ width: "100%", flexDirection: "row", alignItems: "center", gap: 8 }}>
              <Pressable
                testID="qa-focus-annotation-summary"
                accessibilityRole="button"
                accessibilityLabel={`批注草稿 ${annotationDrafts.length} 条，点击查看第一条`}
                onPress={() => { const first = annotationDrafts[0]; if (first) openAnnotationEditor(first.anchor, first); }}
                style={{ flexDirection: "row", alignItems: "center", gap: 5, minHeight: 36, paddingHorizontal: 10, borderRadius: 9, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface1, flexShrink: 0 }}
              >
                <Icon name="MessageSquareText" size={15} color={c.accent} />
                <Text testID="qa-focus-annotation-count" style={{ color: c.foreground, fontSize: sm, lineHeight: smLineH, fontWeight: "600" }}>{`批注 · ${annotationDrafts.length}`}</Text>
              </Pressable>
              <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                style={{ flex: 1, minWidth: 0 }}
                contentContainerStyle={{ flexDirection: "row", alignItems: "center", gap: 6 }}
              >
                {annotationDrafts.map(note => (
                  <Pressable
                    key={note.id}
                    testID={`qa-focus-annotation-chip-${note.id}`}
                    accessibilityRole="button"
                    accessibilityLabel={`调整批注：${note.question}`}
                    onPress={() => openAnnotationEditor(note.anchor, note)}
                    hitSlop={{ top: 4, bottom: 4, left: 2, right: 2 }}
                    style={{ flexDirection: "row", alignItems: "center", gap: 5, minHeight: 36, paddingHorizontal: 10, borderRadius: 9, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface0, maxWidth: compact ? 190 : 260 }}
                  >
                    <Icon name="MessageSquarePlus" size={14} color={c.accent} />
                    <Text numberOfLines={1} style={{ color: c.foreground, fontSize: sm, lineHeight: smLineH, maxWidth: compact ? 150 : 220 }}>{note.question}</Text>
                  </Pressable>
                ))}
              </ScrollView>
            </View>
          ) : null}
          {annotationError ? (
            <Text testID="qa-focus-annotation-error" accessibilityRole="alert" style={{ color: c.statusDanger, fontSize: sm, lineHeight: smLineH }}>{annotationError}</Text>
          ) : null}
          <View testID="qa-focus-followup-row" style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            {!hasPending ? (
              <Pressable
                testID="qa-mark-read"
                accessibilityRole="button"
                accessibilityLabel="已读"
                disabled={readDisabled}
                onPress={markRead}
                style={({ pressed }) => ({
                  minHeight: compact ? 44 : 40, paddingHorizontal: 12, borderRadius: 10, borderWidth: 1, borderColor: c.border,
                  backgroundColor: pressed ? c.surface1 : "transparent", justifyContent: "center", alignItems: "center", opacity: readDisabled ? 0.5 : 1,
                })}
              >
                <Text style={{ color: c.foreground, fontSize: base, lineHeight: lineH }}>{"✓ 已读"}</Text>
              </Pressable>
            ) : null}
            {legacyAnswerId === null ? (
              <>
                <TextInput
                  ref={followInputRef}
                  testID="qa-followup-input"
                  accessibilityLabel="继续追问"
                  multiline
                  scrollEnabled
                  onContentSizeChange={() => { if (focusedInputRef.current === "followup") followInputRef.current?.scrollToEnd?.({ animated: false }); }}
                  onFocus={handleFollowupInputFocus}
                  onBlur={handleFollowupInputBlur}
                  value={followText}
                  onChangeText={(value: string) => {
                    const next = String(value ?? "");
                    setFollowText(next);
                    // R173: fixed bottom composer keeps independent bounded scroll pinned to the bottom on input/newline.
                    const scrollComposer = () => followInputRef.current?.scrollToEnd?.({ animated: false });
                    if (typeof (globalThis as any).requestAnimationFrame === "function") (globalThis as any).requestAnimationFrame(scrollComposer);
                    else setTimeout(scrollComposer, 0);
                    if (next.length === 0) {
                      followDraftRef.current = null;
                      return;
                    }
                    const bound = followDraftRef.current;
                    if (bound && bound.topicId === followTopicKey && bound.text !== next) {
                      followDraftRef.current = { topicId: followTopicKey, text: next, annotationSignature: "", id: newFollowRequestId() };
                    }
                  }}
                  editable={busy !== "follow"}
                  placeholder="继续追问…"
                  placeholderTextColor={c.foregroundMuted}
                  maxLength={8000}
                  style={{
                    flex: 1, minWidth: 0, minHeight: compact ? 44 : 40, maxHeight: 120,
                    color: c.foreground, fontSize: base, lineHeight: lineH, backgroundColor: c.surface0,
                    borderWidth: 1, borderColor: c.border, borderRadius: 10, paddingHorizontal: 12, paddingVertical: compact ? 9 : 7,
                  }}
                />
                <Pressable
                  testID="qa-followup-send"
                  accessibilityRole="button"
                  accessibilityLabel="发送追问"
                  disabled={sendDisabled}
                  onPress={followUp}
                  style={({ pressed }) => ({
                    minWidth: compact ? 44 : 40, minHeight: compact ? 44 : 40, borderRadius: 10, borderWidth: 1, borderColor: c.border,
                    backgroundColor: pressed ? c.surface2 : c.surface1, justifyContent: "center", alignItems: "center", opacity: sendDisabled ? 0.45 : 1,
                  })}
                >
                  <Text style={{ color: c.foreground, fontSize: lg, lineHeight: lg + 4 }}>↑</Text>
                </Pressable>
              </>
            ) : null}
          </View>
          {error ? (
            <Text testID="qa-focus-error" style={{ color: c.statusDanger, fontSize: sm, lineHeight: smLineH }}>{error}</Text>
          ) : null}
        </View>
      </View>

      {preview ? (
        <QaImageLightbox
          uri={preview.uri}
          alt={preview.alt}
          {...(preview.fileName ? { fileName: preview.fileName } : {})}
          theme={theme}
          compact={compact}
          onClose={() => setPreview(null)}
        />
      ) : null}
      {runtime && annotationSession && annotationScope ? (
        <EditorModal
          runtime={runtime}
          session={annotationSession}
          theme={theme}
          owner={QA_ANNOTATION_OWNER}
          hostToken={QA_ANNOTATION_OWNER}
        />
      ) : null}
    </View>
  );
}

export { QA_FOCUS_SCREEN_ID };
export { resolveUserBubbleStyle, resolveUserBubbleLabelStyle };
