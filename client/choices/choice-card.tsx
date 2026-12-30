import { useEffect, useReducer, useRef, useState, type MutableRefObject } from "react";
import { Platform, Pressable, Text, View, type ScrollView as NativeScrollView } from "react-native";
import { Icon, ScrollView, TextInput } from "@getpaseo/plugin/client/ui";
import { useRpc, type PluginTimelineItemProps } from "@getpaseo/plugin/client";
import type { PluginTheme } from "@getpaseo/plugin";
import { ChoiceNoteSheet } from "./choice-note-sheet.tsx";
import { actionSubmitsSelections, choicesRpc, findExplicitSecondaryAction, isLocalDeferPlaceholder, SELECT_ALL_THRESHOLD, type ChoiceCardInput, type ChoiceCardView, type ChoiceItem, type ChoiceSubmission } from "../../shared/choices.ts";
import { formatDisplayError } from "../../shared/sanitize.ts";
import { useMultilineInputAutosize } from "../qa/use-multiline-input-autosize.ts";
import { deriveRenderView, useChoicesSnapshot } from "./choices-view.ts";
import { choiceDraftKey, clearChoiceDraft, defaultChoiceDraft, pruneChoiceDrafts, setChoiceDraft, useChoiceDraft, type ChoiceDraft } from "./draft-store.ts";
import { isTimelineChoiceQaActionable } from "./qa-staged-sync.ts";
import { deriveTimelineChoiceSummary, type TimelineChoicePendingSummary } from "./timeline-summary.ts";

/** transformer 产出的插件条目数据（提交态由 useAgent 响应式读取，不烘焙于此）。 */
export interface ChoiceTimelineData {
  inputKey: string;
  input: ChoiceCardInput;
  callId: string;
}

const SUMMARY_COLLAPSE_LIMIT = 3;
const MIN_BUTTON_WIDTH = 84;
const DESKTOP_LIST_MAX_HEIGHT = 420;
const MOBILE_LIST_MAX_HEIGHT = 360;
const DESKTOP_OVERFLOW_GRACE = 48; // 1.5 × 32px
const MOBILE_OVERFLOW_GRACE = 60;  // 1.5 × 40px
const SCROLL_BOTTOM_EPSILON = 2;
const TIMER_MAX_MS = 2_147_483_000;
/** R157：说明文字仅做 CR/CRLF → LF 展示归一化，原文不改写；自然多行展示，不再单行截断或测宽。 */
function normalizeChoiceDescriptionNewlines(text: string): string {
  return String(text ?? "").replace(/\r\n?/g, "\n");
}

/**
 * R157：对齐 Paseo 默认问答卡片的自然多行说明与长标识符断行/零横溢保护。
 * Web 用 RN-Web 兼容的 CSS 逻辑属性 overflowWrap:anywhere + wordBreak:break-word；非 Web 仅保留安全 flex 约束。
 */
const LONG_TOKEN_TEXT_STYLE: any = Platform.OS === "web"
  ? { overflowWrap: "anywhere", wordBreak: "break-word", minWidth: 0, flexShrink: 1 }
  : { minWidth: 0, flexShrink: 1 };

const RESOLVED_REASON_LABEL: Record<string, string> = {
  answered_in_chat: "已在聊天中回答",
  withdrawn: "已撤回",
  superseded: "已被新卡片取代",
};

function formatTimeHM(ms: number): string {
  const d = new Date(ms);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

type RgbTriplet = [number, number, number];

function parseColorTriplet(value: string): RgbTriplet | null {
  const s = value.trim();
  let m = /^#([0-9a-f]{6})$/i.exec(s);
  if (m) return [parseInt(m[1].slice(0, 2), 16), parseInt(m[1].slice(2, 4), 16), parseInt(m[1].slice(4, 6), 16)];
  m = /^#([0-9a-f]{3})$/i.exec(s);
  if (m) return [parseInt(m[1][0] + m[1][0], 16), parseInt(m[1][1] + m[1][1], 16), parseInt(m[1][2] + m[1][2], 16)];
  m = /^rgba?\(([^)]+)\)$/i.exec(s);
  if (m) {
    const parts = m[1].split(/[,/\s]+/).filter(Boolean).map(Number);
    if (parts.length >= 3 && parts.slice(0, 3).every(Number.isFinite)) return [parts[0], parts[1], parts[2]];
  }
  return null;
}

function relativeLuminance(rgb: RgbTriplet): number {
  const channel = (c: number) => {
    const s = Math.max(0, Math.min(255, c)) / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * channel(rgb[0]) + 0.7152 * channel(rgb[1]) + 0.0722 * channel(rgb[2]);
}

function contrastRatio(a: RgbTriplet, b: RgbTriplet): number {
  const l1 = relativeLuminance(a);
  const l2 = relativeLuminance(b);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function toHexColor(rgb: RgbTriplet): string {
  return `#${rgb.map(v => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0")).join("")}`;
}

/**
 * R74 柔和强调色「推荐」小标签：在 surface1 上叠加 12% accent 得到轻量强调底色，
 * 前景色取 accent → statusSuccess → foreground 中第一个对底色对比度 ≥4.5 的主题令牌（浅/深色均可读）。
 */
function recommendedBadgePalette(colors: PluginTheme["colors"]): { bg: string; fg: string } {
  const base = parseColorTriplet(colors.surface1) ?? [250, 250, 250];
  const accent = parseColorTriplet(colors.accent);
  const bg: RgbTriplet = accent
    ? [accent[0] * 0.12 + base[0] * 0.88, accent[1] * 0.12 + base[1] * 0.88, accent[2] * 0.12 + base[2] * 0.88]
    : (parseColorTriplet(colors.surface2) ?? [244, 244, 245]);
  const candidates = [colors.accent, colors.statusSuccess, colors.foreground];
  let fg: RgbTriplet = parseColorTriplet(colors.foreground) ?? [26, 26, 30];
  for (const candidate of candidates) {
    const parsed = parseColorTriplet(candidate);
    if (parsed && contrastRatio(parsed, bg) >= 4.5) { fg = parsed; break; }
  }
  return { bg: toHexColor(bg), fg: toHexColor(fg) };
}

export interface ChoiceCardSurfaceProps {
  agentId: string;
  hostId: string;
  view: ChoiceCardView;
  interactive: boolean;
  testID: string;
  theme: PluginTheme;
  layout: { compact?: boolean };
  /** R74：宿主弹层/底抽屉传入的卡片高度上限，使中间内容收缩滚动、底部操作栏吸底可见。 */
  maxHeight?: number;
  /** 提交成功（RPC 已落盘 submission，含 sendFailed）后通知弹层移出该卡/切下一张/全部关闭。 */
  onSubmitted?: (cardId: string) => void;
  /** R145 专注页：提交改走 session-workbench.qa.control submit_choice（阶段一原子清 QA 状态）。 */
  submitChoice?: (input: { cardId: string; actionId: string; selectedIds: string[]; note?: string }) => Promise<void>;
  /** R145 专注页：隐藏卡片内部动作栏，由专注页底部两按钮统一承载。 */
  hideActionBar?: boolean;
  /** R145 专注页：透明无边框无外层大卡片，仅保留精简交互内核。 */
  plainChrome?: boolean;
  /** R145 专注页：暴露主/次提交控制器给底部固定工具栏。 */
  focusControllerRef?: MutableRefObject<QaFocusCardController | null>;
  onFocusStateChange?: (state: QaFocusCardState) => void;
  /** R163：卡片内备注/纯文字回答输入框获焦通知（问答专注页据此延迟一帧滚动到输入框可见）。 */
  onInputFocus?: () => void;
  /** R163：卡片内输入框失焦通知（可选，配合 onInputFocus 维护当前聚焦态）。 */
  onInputBlur?: () => void;
  /**
   * R174 r2: focus page draft form callback. The card only reports local draft state (selection / note / text /
   * toggled business secondary action); it never sends from inside when used on the unified focus stream.
   */
  onDraftChange?: (state: QaFocusCardDraftState) => void;
  /**
   * S-REV-R191-R2-03：由专注页根据 selectCardsForBatchSubmit 计算并传入，告知此卡是否会在点击底栏「发送」时随本次提交一并发送。
   * 缺省（例如独立卡片单测或底栏无追问载荷时）保持历史行为：draftFilled 为真即显示「将一并发送」。
   */
  willSubmitWithComposer?: boolean;
}

export interface QaFocusCardDraftState {
  cardId: string;
  mode: "multi" | "single" | "text";
  filled: boolean;
  /** R191 F-02：用户是否显式交互过该卡（区分未触碰的 defaultChecked 默认草稿）。 */
  touched: boolean;
  selectedIds: string[];
  text: string;
  note: string;
  selectedSecondaryActionId: string | null;
  error: string | null;
  busy: boolean;
}

export interface QaFocusCardState {
  busy: boolean;
  canSubmit: boolean;
  hasExplicitSecondary: boolean;
  primaryLabel: string;
  secondaryLabel: string;
  error: string | null;
}

export interface QaFocusCardController {
  submitPrimary(): Promise<void>;
  submitSecondary(): Promise<void>;
  getState(): QaFocusCardState;
}

/**
 * R50 单一卡片三模式合一渲染面（时间线历史卡与顶栏待确认弹层共用同一实现）：
 * - multi：既有紧凑多选清单（分组/默认勾选/全选/长列表滚动/提交摘要全部保留）；
 * - single：互斥单选圆点，最多保留 1 项；
 * - text：纯文字问答，items 为 0–8 个快捷推荐（点击填文案），actions 默认「提交回答」；
 * - 三模式支持 allowNote/notePlaceholder（text 默认强制输入框；noteRequired 默认 true）；
 * - 未提交草稿存客户端运行时内存 Map（按 hostId:agentId:cardId），提交成功/撤回/过期/归档才清理。
 */
export function ChoiceCardSurface({ agentId, hostId, view, interactive, testID, theme, layout, maxHeight, onSubmitted, submitChoice, hideActionBar, plainChrome, focusControllerRef, onFocusStateChange, onInputFocus, onInputBlur, onDraftChange, willSubmitWithComposer }: ChoiceCardSurfaceProps) {
  // R193 方案A（REQ-96 原型，默认关闭）：备注/回答输入成为抽屉入口，编辑同一份 draft-store 草稿；
  // 结构化提交（cardId/actionId/selectedIds/note）仍由卡片动作或专注页唯一底栏发送，语义零变化。
  // R193 方案A：仅原生 iOS/Android 备注/回答走抽屉；桌面/移动 Web 保持内联输入。
  const noteSheetEnabled = Platform.OS === "ios" || Platform.OS === "android";
  const [noteSheetOpen, setNoteSheetOpen] = useState(false);
  // v0.8.15 返工#1 MF-02：备注抽屉外部清空信号（提交成功/签名失配清草稿时递增）；用户删到空绝不递增。
  const [noteResetSeq, setNoteResetSeq] = useState(0);
  const call = useRpc(choicesRpc);
  const mode = view.mode ?? "multi";
  const draftKey = choiceDraftKey(hostId, agentId, view.cardId || `preview-${testID}`);
  const rawStoredDraft = useChoiceDraft(draftKey);
  const signature = `${mode}\u0001${view.title}\u0001${view.items.map(i => i.id).join(",")}\u0001${view.actions.map(a => a.id).join(",")}`;
  const baseDraft = defaultChoiceDraft(mode, view.items, signature);
  const storedDraft = rawStoredDraft && rawStoredDraft.signature === signature ? rawStoredDraft : undefined;
  const draft: ChoiceDraft = storedDraft ?? baseDraft;
  const [busyActionId, setBusyActionId] = useState<string | null>(null);
  const [lockedWidths, setLockedWidths] = useState<Record<string, number>>({});
  const [wrappedIds, setWrappedIds] = useState<Record<string, boolean>>({});
  const [contentHeight, setContentHeight] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(0);
  const [scrollY, setScrollY] = useState(0);
  const [error, setError] = useState<string | null>(null);
  // 仅用于已提交摘要超过 3 项时的「展开全部/收起」摘要折叠；选项详情/说明展开已在 R157 彻底移除。
  const [expanded, setExpanded] = useState(false);
  const cardScopeRef = useRef(view.cardId);
  const [hoveredRowId, setHoveredRowId] = useState<string | null>(null);
  const [focusedRowId, setFocusedRowId] = useState<string | null>(null);
  const [hoveredBtnId, setHoveredBtnId] = useState<string | null>(null);
  const [focusedBtnId, setFocusedBtnId] = useState<string | null>(null);
  const operating = useRef(false);
  const scrollRef = useRef<NativeScrollView | null>(null);

  const compact = Boolean(layout?.compact);
  const c = theme.colors;
  const badgePalette = recommendedBadgePalette(c);
  const base = theme.fontSize?.base ?? 14;
  const sm = theme.fontSize?.sm ?? 12;
  const lineH = base + 6;
  const smLineH = sm + 4;
  const btnLineH = base + 4;
  const busy = busyActionId !== null;
  const selected = new Set(draft.selectedIds);
  const focusMode = Boolean(hideActionBar || plainChrome);
  // R174 r2: a failed batch leaves cards send_failed with the user's input intact; in focus mode the card stays
  // an editable draft form so the unique bottom 发送 button retries the batch (never an internal per-card retry RPC).
  const interactiveNow = interactive && (view.state === "awaiting" || (focusMode && view.state === "send_failed"));
  const allSelected = view.items.length > 0 && view.items.every(i => selected.has(i.id));
  const labelOf = (id: string) => view.items.find(i => i.id === id)?.label ?? id;
  const actionLabelOf = (id: string) => view.actions.find(a => a.id === id)?.label ?? id;
  const textValue = draft.text;
  const textTrimmed = textValue.trim();
  const noteValue = draft.note;
  const noteTrimmed = noteValue.trim();
  // R242：仅当卡片允许补充说明（allowNote !== false）且补充说明 trim 后非空，single/multi 零勾选也可提交。
  const noteAllowsZeroSubmit = view.allowNote !== false && noteTrimmed.length > 0;
  // R174 r3 audit #2: real DOM scrollHeight autosize (shared with the bottom composer), native logical fallback.
  const textAutosize = useMultilineInputAutosize({
    value: textValue, platform: Platform?.OS, compact, lineHeight: lineH, minHeight: compact ? 88 : 72, paddingVertical: compact ? 10 : 8,
  });
  const noteAutosize = useMultilineInputAutosize({
    value: noteValue, platform: Platform?.OS, compact, lineHeight: lineH, minHeight: compact ? 60 : 52, paddingVertical: compact ? 8 : 6,
  });
  // R192：text 模式「回答内容」位于卡片内部限高 ScrollView 中（上方可能有快捷推荐）。聚焦/多行增高时
  // 先把内部滚动拉到底让输入框与光标完整露出；外层问答专注页再按卡片真实几何把它滚到键盘与底栏上方。
  // 仅在输入框真实聚焦期间自动滚底，初始挂载/未聚焦时不打扰用户浏览快捷推荐。
  const textInputFocusedRef = useRef(false);
  const handleTextInputFocus = () => {
    textInputFocusedRef.current = true;
    onInputFocus?.();
    try { scrollRef.current?.scrollToEnd?.({ animated: true }); } catch { /* 旧宿主/结构替身无命令式滚动时保持可输入 */ }
  };
  const handleTextInputBlur = () => {
    textInputFocusedRef.current = false;
    onInputBlur?.();
  };
  const handleTextInputContentSizeChange = (first: any, second?: number) => {
    textAutosize.onContentSizeChange(first, second);
    if (textInputFocusedRef.current) {
      try { scrollRef.current?.scrollToEnd?.({ animated: false }); } catch { /* ignore */ }
    }
  };
  // R156：本地 defer secondary 占位不参与专注页显式提交/标签协商；真实业务 secondary（如 skip_today）照常保留。
  const focusActions = view.actions.filter(a => !isLocalDeferPlaceholder(a));
  const focusPrimary = focusActions.find(a => a.kind === "primary") ?? focusActions.find(a => actionSubmitsSelections(a)) ?? focusActions[0];
  const focusSecondary = findExplicitSecondaryAction(view.actions);
  const focusSecondaryActions = view.actions.filter(a => a.kind === "secondary" && !isLocalDeferPlaceholder(a));
  const selectedSecondaryActionId = focusSecondaryActions.some(a => a.id === draft.selectedSecondaryActionId) ? draft.selectedSecondaryActionId : null;
  const draftFilled = draft.selectedIds.length > 0
    || (mode === "text" ? textTrimmed.length > 0 : noteTrimmed.length > 0)
    || selectedSecondaryActionId !== null;
  const focusPrimarySubmits = focusPrimary ? actionSubmitsSelections(focusPrimary) : false;
  const focusZeroDisabled = !focusPrimary ? true : !focusPrimarySubmits ? false
    : mode === "text" ? ((view.noteRequired ?? true) && textTrimmed.length === 0)
      : noteAllowsZeroSubmit ? false
        : mode === "single" ? selected.size !== 1 : selected.size === 0;
  const focusCanSubmit = interactiveNow && !busy && !focusZeroDisabled;

  const patchDraft = (updater: (current: ChoiceDraft) => ChoiceDraft) => setChoiceDraft(draftKey, { ...updater(draft), touched: true });

  const recommendedBadge = (itemId: string) => (
    <View
      testID={`choice-recommended-${itemId}`}
      style={{ flexShrink: 0, paddingHorizontal: 6, paddingVertical: 1, borderRadius: 8, backgroundColor: badgePalette.bg }}
    >
      <Text style={{ color: badgePalette.fg, fontSize: sm, lineHeight: smLineH, fontWeight: "600" }}>推荐</Text>
    </View>
  );

  useEffect(() => {
    if (rawStoredDraft && rawStoredDraft.signature !== signature) { clearChoiceDraft(draftKey); setNoteResetSeq(n => n + 1); }
  }, [rawStoredDraft, signature, draftKey]);

  // R157：切到另一张卡时仅重置已提交摘要的展开态；旧背景/说明/详情折叠已彻底移除。
  useEffect(() => {
    if (cardScopeRef.current === view.cardId) return;
    cardScopeRef.current = view.cardId;
    setExpanded(false);
  }, [view.cardId]);

  // 基于真实测量内容高度与滚动位置判定是否滚动及下沿提示（不按条数估算）。
  const baseMaxHeight = compact ? MOBILE_LIST_MAX_HEIGHT : DESKTOP_LIST_MAX_HEIGHT;
  const overflowGrace = compact ? MOBILE_OVERFLOW_GRACE : DESKTOP_OVERFLOW_GRACE;
  const overflowAmount = contentHeight > 0 ? contentHeight - baseMaxHeight : 0;
  const absorbOverflow = overflowAmount > 0 && overflowAmount < overflowGrace;
  const needsScroll = overflowAmount >= overflowGrace;
  const effectiveMaxHeight = absorbOverflow ? baseMaxHeight + overflowGrace : baseMaxHeight;
  const effectiveViewport = viewportHeight > 0 ? viewportHeight : effectiveMaxHeight;
  const hasMoreBelow =
    needsScroll &&
    contentHeight > effectiveViewport + SCROLL_BOTTOM_EPSILON &&
    scrollY + effectiveViewport < contentHeight - SCROLL_BOTTOM_EPSILON;

  async function doSubmit(actionId: string, submitsSelections: boolean, ids?: string[], busyKey = actionId) {
    if (operating.current) return;
    operating.current = true;
    setBusyActionId(busyKey);
    setError(null);
    try {
      const payload: Record<string, unknown> = {
        agentId,
        action: "submit",
        cardId: view.cardId,
        actionId,
        selectedIds: mode === "text" ? [] : (submitsSelections ? (ids ?? draft.selectedIds) : []),
      };
      if (mode === "text") {
        if (textTrimmed.length > 0) payload.note = textTrimmed;
      } else if (noteValue.trim().length > 0) {
        payload.note = noteValue.trim();
      }
      if (submitChoice) {
        await submitChoice({
          cardId: view.cardId,
          actionId,
          selectedIds: mode === "text" ? [] : (Array.isArray(payload.selectedIds) ? payload.selectedIds as string[] : []),
          ...(typeof payload.note === "string" ? { note: payload.note } : {}),
        });
      } else {
        await call(payload as Parameters<typeof call>[0]);
      }
      // RPC 返回即服务端已落盘 submission（含 sendFailed）：清理草稿并通知弹层移出/切下一张/关闭。
      clearChoiceDraft(draftKey);
      setNoteResetSeq(n => n + 1);
      onSubmitted?.(view.cardId);
    } catch (e) {
      setError(formatDisplayError(e));
    } finally {
      operating.current = false;
      setBusyActionId(null);
    }
  }

  function toggle(id: string) {
    if (mode === "single") {
      // R174 r2: 互斥单选可再次点击当前已选项取消勾选（让 defaultChecked:true 的卡也能轻点取消，本次不提交）。
      patchDraft(current => {
        const alreadySelected = current.selectedIds.length === 1 && current.selectedIds[0] === id;
        return { ...current, selectedIds: alreadySelected ? [] : [id] };
      });
      return;
    }
    patchDraft(current => {
      const next = new Set(current.selectedIds);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return { ...current, selectedIds: [...next] };
    });
  }

  function setAll(all: boolean) {
    patchDraft(current => ({ ...current, selectedIds: all ? view.items.map(i => i.id) : [] }));
  }

  function toggleSecondary(actionId: string) {
    // R174 r2: business secondary is a local draft toggle only — never an immediate RPC/message.
    patchDraft(current => ({
      ...current,
      selectedSecondaryActionId: current.selectedSecondaryActionId === actionId ? null : actionId,
    }));
  }

  function rememberWidth(key: string, width: number) {
    if (!(width > 0)) return;
    setLockedWidths(prev => (prev[key] && prev[key] >= width ? prev : { ...prev, [key]: Math.ceil(width) }));
  }

  function markTitleHeight(id: string, height: number) {
    if (!(height > 0)) return;
    const isWrapped = height > lineH * 1.4;
    setWrappedIds(prev => (Boolean(prev[id]) === isWrapped ? prev : { ...prev, [id]: isWrapped }));
  }

  function scrollDownOnePage() {
    const step = Math.max(1, effectiveViewport);
    const maxY = Math.max(0, contentHeight - effectiveViewport);
    const nextY = Math.min(maxY, scrollY + step);
    scrollRef.current?.scrollTo({ y: nextY, animated: true });
  }

  const row = (item: ChoiceItem) => {
    const { id, label, description } = item;
    const hasDescription = typeof description === "string" && description.length > 0;
    const checked = selected.has(id);
    const isMultiLine = Boolean(description) || Boolean(wrappedIds[id]);
    const isHovered = !compact && interactiveNow && !busy && hoveredRowId === id;
    const isFocused = interactiveNow && !busy && focusedRowId === id;
    // 多行条目（带说明或换行标题）上下内边距统一为手机 8 / 桌面 6（含 1px 边框即 padV 7/5），
    // 单行条目保持手机 40 / 桌面 32（padV 9/5），保证相邻条目视觉间隔差 ≤4px。
    const padV = isMultiLine ? (compact ? 7 : 5) : (compact ? 9 : 5);
    const minH = isMultiLine ? (compact ? 40 : undefined) : (compact ? 40 : 32);
    const boxMarginTop = Math.max(0, Math.floor((lineH - 16) / 2));
    const isSingle = mode === "single";

    return (
      <View key={id} style={{ flexShrink: 0 }}>
        <Pressable
            accessibilityRole={isSingle ? "radio" : "checkbox"}
            accessibilityLabel={label}
            accessibilityState={isSingle ? { selected: checked, checked } : { checked }}
            disabled={!interactiveNow || busy}
            onPress={() => toggle(id)}
            onHoverIn={() => setHoveredRowId(id)}
            onHoverOut={() => setHoveredRowId(cur => (cur === id ? null : cur))}
            onFocus={() => setFocusedRowId(id)}
            onBlur={() => setFocusedRowId(cur => (cur === id ? null : cur))}
            style={({ pressed }) => ({
              flex: 1,
              minWidth: 0,
              flexDirection: "row",
              alignItems: "flex-start",
              gap: 8,
              paddingHorizontal: 8,
              paddingVertical: padV,
              ...(minH !== undefined ? { minHeight: minH } : {}),
              borderRadius: 6,
              borderWidth: 1,
              borderColor: isFocused ? c.accent : "transparent",
              backgroundColor: isHovered || isFocused || (interactiveNow && !busy && pressed) ? c.surface2 : "transparent",
              opacity: interactiveNow && !busy ? 1 : 0.65,
            })}
          >
            {isSingle ? (
              <View
                testID={`choice-box-${id}`}
                style={{
                  width: 16,
                  height: 16,
                  marginTop: boxMarginTop,
                  borderRadius: 8,
                  alignItems: "center",
                  justifyContent: "center",
                  flexShrink: 0,
                  backgroundColor: "transparent",
                  borderWidth: checked ? 1.5 : 1.5,
                  borderColor: checked ? c.accent : c.foregroundMuted,
                }}
              >
                {checked ? <View testID={`choice-radio-dot-${id}`} style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: c.accent }} /> : null}
              </View>
            ) : (
              <View
                testID={`choice-box-${id}`}
                style={{
                  width: 16,
                  height: 16,
                  marginTop: boxMarginTop,
                  borderRadius: 4,
                  alignItems: "center",
                  justifyContent: "center",
                  flexShrink: 0,
                  backgroundColor: checked ? c.accent : "transparent",
                  borderWidth: checked ? 1 : 1.5,
                  borderColor: checked ? c.accent : c.foregroundMuted,
                }}
              >
                {checked ? <Icon name="Check" size={12} color={c.accentForeground} /> : null}
              </View>
            )}
            <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
              <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
                <Text
                  onLayout={e => markTitleHeight(id, e.nativeEvent.layout.height)}
                  style={{ color: c.foreground, fontSize: base, lineHeight: lineH, flexShrink: 1 }}
                >
                  {label}
                </Text>
                {item.recommended === true ? recommendedBadge(id) : null}
              </View>
              {hasDescription ? (
                <Text
                  testID={`choice-description-${id}`}
                  style={{ color: c.foregroundMuted, fontSize: sm, lineHeight: smLineH, ...LONG_TOKEN_TEXT_STYLE }}
                >
                  {normalizeChoiceDescriptionNewlines(description ?? "")}
                </Text>
              ) : null}
            </View>
        </Pressable>
      </View>
    );
  };

  const renderSelectedSummary = (sub: Pick<ChoiceSubmission, "action" | "selectedIds" | "submittedAt" | "note">, includeTime: boolean) => {
    const actionName = actionLabelOf(sub.action);
    const timeText = formatTimeHM(sub.submittedAt);
    const ids = sub.selectedIds;
    const summaryLine = ids.length > 0
      ? (includeTime ? `${actionName} · ${ids.length} 项 · ${timeText}` : `${actionName} · ${ids.length} 项`)
      : (includeTime ? `${actionName} · ${timeText}` : actionName);
    const visibleIds = expanded || ids.length <= SUMMARY_COLLAPSE_LIMIT ? ids : ids.slice(0, SUMMARY_COLLAPSE_LIMIT);
    const expandLabel = expanded ? "收起" : "展开全部";

    return (
      <View style={{ gap: 4, flexShrink: 0 }}>
        <Text style={{ color: c.foregroundMuted, fontSize: sm, lineHeight: smLineH }}>{summaryLine}</Text>
        {sub.note ? (
          <Text testID="choice-note-summary" style={{ color: c.foreground, fontSize: sm, lineHeight: smLineH }}>
            {mode === "text" ? sub.note : `补充说明：${sub.note}`}
          </Text>
        ) : null}
        {visibleIds.length > 0 ? (
          <View style={{ gap: 2 }}>
            {visibleIds.map(id => {
              const item = view.items.find(i => i.id === id);
              return (
                <View key={id} style={{ flexShrink: 0 }}>
                  <Text numberOfLines={expanded ? undefined : 1} style={{ flex: 1, minWidth: 0, color: c.foreground, fontSize: sm, lineHeight: smLineH }}>
                    {item?.label ?? labelOf(id)}
                  </Text>
                </View>
              );
            })}
          </View>
        ) : null}
        {ids.length > SUMMARY_COLLAPSE_LIMIT ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={expandLabel}
            onPress={() => setExpanded(e => !e)}
            onFocus={() => setFocusedBtnId("__expand__")}
            onBlur={() => setFocusedBtnId(cur => (cur === "__expand__" ? null : cur))}
            style={{
              alignSelf: "flex-start",
              minHeight: compact ? 40 : 24,
              marginLeft: -3,
              marginVertical: compact ? -8 : 0,
              paddingHorizontal: 2,
              justifyContent: "center",
              borderRadius: 4,
              borderWidth: 1,
              borderColor: focusedBtnId === "__expand__" ? c.accent : "transparent",
              backgroundColor: "transparent",
            }}
          >
            <Text style={{ color: c.foreground, fontSize: sm, lineHeight: smLineH, fontWeight: "500" }}>{expandLabel}</Text>
          </Pressable>
        ) : null}
      </View>
    );
  };

  const retryBusy = busyActionId === "__retry__";
  const isSingle = mode === "single";
  const isText = mode === "text";
  const resolvedLabel = view.resolved ? (RESOLVED_REASON_LABEL[view.resolved.reason] ?? "已撤回") : "已撤回";

  // R157 快捷推荐条目（仅 text 模式）：对齐 Paseo 默认简洁层次——label + 推荐小标签 + 自然多行简短说明；
  // 点主体把 label 填入文字框；不再渲染选项详情/说明展开入口，旧 detail 字段仍可解析但不渲染。
  const quickItems = isText && view.items.length > 0 ? (
    <View style={{ gap: 6, flexShrink: 0 }}>
      <Text style={{ color: c.foregroundMuted, fontSize: sm, lineHeight: smLineH }}>快捷推荐（点一下填入文字框）</Text>
      <View style={{ gap: 6 }}>
        {view.items.map(item => {
          const active = textValue === item.label;
          const disabled = !interactiveNow || busy;
          const hasDescription = typeof item.description === "string" && item.description.length > 0;
          return (
            <View key={item.id} style={{ flexShrink: 0 }}>
              <Pressable
                  testID={`choice-quick-${item.id}`}
                  accessibilityRole="button"
                  accessibilityLabel={item.label}
                  disabled={disabled}
                  onPress={() => patchDraft(current => ({ ...current, text: item.label }))}
                  style={({ pressed }) => ({
                    flex: 1,
                    minWidth: 0,
                    minHeight: compact ? 40 : 36,
                    paddingVertical: compact ? 8 : 6,
                    paddingHorizontal: 10,
                    borderRadius: 8,
                    borderWidth: 1,
                    borderColor: active ? c.accent : c.border,
                    backgroundColor: active ? c.surface2 : (pressed ? c.surface2 : "transparent"),
                    justifyContent: "center",
                    alignItems: "stretch",
                    opacity: disabled ? 0.55 : 1,
                  })}
                >
                  <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
                    <Text style={{ color: c.foreground, fontSize: base, lineHeight: btnLineH, fontWeight: "500", flexShrink: 1 }}>{item.label}</Text>
                    {item.recommended === true ? recommendedBadge(item.id) : null}
                  </View>
                  {hasDescription ? (
                    <Text
                      testID={`choice-description-${item.id}`}
                      style={{ color: c.foregroundMuted, fontSize: sm, lineHeight: smLineH, ...LONG_TOKEN_TEXT_STYLE }}
                    >
                      {normalizeChoiceDescriptionNewlines(item.description ?? "")}
                    </Text>
                  ) : null}
                </Pressable>
            </View>
          );
        })}
      </View>
    </View>
  ) : null;

  // 分组渲染：组名 12 灰色，组前间距 8、组后 2；首组不加前间距。
  const body = view.groups.length > 0
    ? view.groups.map((g, idx) => (
        <View key={g.id} style={{ paddingTop: idx === 0 ? 0 : 8 }}>
          <Text style={{ color: c.foregroundMuted, fontSize: sm, lineHeight: smLineH, fontWeight: "500", paddingHorizontal: 8, paddingBottom: 2 }}>
            {g.label}
          </Text>
          {view.items.filter(i => i.groupId === g.id).map(i => row(i))}
        </View>
      ))
    : view.items.map(i => row(i));
  const ungrouped = view.groups.length > 0 ? view.items.filter(i => !i.groupId || !view.groups.some(g => g.id === i.groupId)) : [];

  const toggleAllLabel = allSelected ? "清空" : "全选";

  const awaitingHeader = view.state === "awaiting" ? (
    isText ? (
      <Text style={{ color: c.foregroundMuted, fontSize: sm, lineHeight: smLineH }}>文字问答</Text>
    ) : (
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexShrink: 0 }}>
        <Text style={{ color: c.foregroundMuted, fontSize: sm, lineHeight: smLineH }}>
          {`已选 ${selected.size}/${view.items.length}`}
        </Text>
        {!isSingle && interactiveNow && view.items.length > SELECT_ALL_THRESHOLD ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={toggleAllLabel}
            disabled={busy}
            onPress={() => setAll(!allSelected)}
            onFocus={() => setFocusedBtnId("__toggle_all__")}
            onBlur={() => setFocusedBtnId(cur => (cur === "__toggle_all__" ? null : cur))}
            style={{
              minHeight: compact ? 40 : 24,
              marginVertical: compact ? -8 : 0,
              paddingHorizontal: 4,
              justifyContent: "center",
              alignItems: "center",
              borderRadius: 4,
              borderWidth: 1,
              borderColor: focusedBtnId === "__toggle_all__" ? c.accent : "transparent",
              backgroundColor: "transparent",
              opacity: busy ? 0.45 : 1,
            }}
          >
            <Text style={{ color: c.foreground, fontSize: sm, lineHeight: smLineH, fontWeight: "500" }}>
              {toggleAllLabel}
            </Text>
          </Pressable>
        ) : null}
      </View>
    )
  ) : focusMode && view.state === "send_failed" ? (
    <Text style={{ color: c.statusDanger, fontSize: sm, lineHeight: smLineH, fontWeight: "600", flexShrink: 0 }}>发送失败，可重新发送</Text>
  ) : null;

  // 多选/单选与纯文字问答共用的「下方还有内容」滚动提示位（位于中间滚动区底部、操作栏之外）。
  const moreSlot = needsScroll ? (
    <View
      testID={`choice-more-slot-${testID}`}
      style={{
        height: compact ? 41 : 25,
        borderTopWidth: 1,
        borderTopColor: hasMoreBelow ? c.border : "transparent",
        justifyContent: "center",
        alignItems: "center",
        flexShrink: 0,
      }}
    >
      {hasMoreBelow ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="下方还有内容"
          onPress={scrollDownOnePage}
          onHoverIn={() => setHoveredBtnId("__more_below__")}
          onHoverOut={() => setHoveredBtnId(cur => (cur === "__more_below__" ? null : cur))}
          onFocus={() => setFocusedBtnId("__more_below__")}
          onBlur={() => setFocusedBtnId(cur => (cur === "__more_below__" ? null : cur))}
          style={({ pressed }) => ({
            width: "100%",
            height: "100%",
            minHeight: compact ? 40 : 24,
            justifyContent: "center",
            alignItems: "center",
            borderRadius: 4,
            borderWidth: 1,
            borderColor: focusedBtnId === "__more_below__" ? c.accent : "transparent",
            backgroundColor: (!compact && hoveredBtnId === "__more_below__") || pressed ? c.surface2 : "transparent",
          })}
        >
          <Text style={{ color: c.foregroundMuted, fontSize: sm, lineHeight: smLineH }}>下方还有内容</Text>
        </Pressable>
      ) : null}
    </View>
  ) : null;

  // R145 专注页：把主/次提交能力暴露给底部固定两按钮；卡片内部仍复用同一草稿/校验/两阶段提交内核。
  const focusState: QaFocusCardState = {
    busy,
    canSubmit: focusCanSubmit,
    hasExplicitSecondary: Boolean(focusSecondary),
    primaryLabel: "提交",
    secondaryLabel: focusSecondary?.label ?? "暂不处理",
    error,
  };
  if (focusControllerRef) {
    focusControllerRef.current = {
      async submitPrimary() {
        if (!focusCanSubmit || !focusPrimary) return;
        await doSubmit(focusPrimary.id, actionSubmitsSelections(focusPrimary), undefined, "__qa_focus_primary__");
      },
      async submitSecondary() {
        if (!interactiveNow || busy || !focusSecondary) return;
        await doSubmit(focusSecondary.id, actionSubmitsSelections(focusSecondary), undefined, "__qa_focus_secondary__");
      },
      getState() { return focusState; },
    };
  }
  useEffect(() => {
    onFocusStateChange?.(focusState);
  }, [busy, focusCanSubmit, focusSecondary?.id, error, interactiveNow, view.cardId]);
  useEffect(() => {
    onDraftChange?.({
      cardId: view.cardId,
      mode,
      filled: draftFilled,
      touched: Boolean(draft.touched),
      selectedIds: [...draft.selectedIds],
      text: textValue,
      note: mode === "text" ? "" : noteValue,
      selectedSecondaryActionId,
      error,
      busy,
    });
  }, [onDraftChange, view.cardId, mode, draftFilled, Boolean(draft.touched), draft.selectedIds.join("\u0001"), textValue, noteValue, selectedSecondaryActionId, error, busy]);

  return (
    <View
      testID={testID}
      style={{
        gap: 8,
        padding: plainChrome ? 0 : 12,
        borderRadius: plainChrome ? 0 : 12,
        borderWidth: plainChrome ? 0 : 1,
        borderColor: c.border,
        backgroundColor: plainChrome ? "transparent" : c.surface1,
        ...(maxHeight !== undefined ? { maxHeight, minHeight: 0 } : {}),
      }}
    >
      {/* 头部区块：标题 + 右侧状态/计数与全选，紧跟 hint（间距 2）。 */}
      <View style={{ gap: 2, flexShrink: 0 }}>
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
          <Text numberOfLines={2} style={{ color: c.foreground, fontSize: base, lineHeight: lineH, fontWeight: "600", flex: 1, minWidth: 0 }}>
            {view.title}
          </Text>
          {awaitingHeader ?? (
            view.state === "sending" ? (
              <Text style={{ color: c.accent, fontSize: sm, lineHeight: smLineH, fontWeight: "600", flexShrink: 0 }}>发送中…</Text>
            ) : view.state === "submitted" ? (
              <Text style={{ color: c.statusSuccess, fontSize: sm, lineHeight: smLineH, fontWeight: "600", flexShrink: 0 }}>已提交</Text>
            ) : view.state === "expired" ? (
              <Text style={{ color: c.statusWarning, fontSize: sm, lineHeight: smLineH, fontWeight: "600", flexShrink: 0 }}>已过期</Text>
            ) : view.state === "archived" ? (
              <Text style={{ color: c.foregroundMuted, fontSize: sm, lineHeight: smLineH, fontWeight: "600", flexShrink: 0 }}>会话已归档</Text>
            ) : view.state === "resolved" ? (
              <Text style={{ color: c.foregroundMuted, fontSize: sm, lineHeight: smLineH, fontWeight: "600", flexShrink: 0 }}>{resolvedLabel}</Text>
            ) : null
          )}
        </View>
        {view.state === "awaiting" && view.hint ? (
          <Text style={{ color: c.foregroundMuted, fontSize: sm, lineHeight: smLineH }}>{view.hint}</Text>
        ) : null}
      </View>

      {view.state === "sending" && view.submission ? (
        <>
          {renderSelectedSummary(view.submission, false)}
          <Text style={{ color: c.accent, fontSize: sm, lineHeight: smLineH, flexShrink: 0 }}>发送中…</Text>
        </>
      ) : view.state === "submitted" && view.submission ? (
        renderSelectedSummary(view.submission, true)
      ) : view.state === "expired" || view.state === "archived" || view.state === "resolved" ? (
        <View style={{ gap: 2, flexShrink: 0 }}>
          <Text style={{ color: c.foregroundMuted, fontSize: sm, lineHeight: smLineH }}>
            {view.state === "expired"
              ? "卡片已过期，请在对话中重新选择。"
              : view.state === "archived"
                ? "会话已归档，卡片不可再提交。"
                : `卡片${resolvedLabel}，不再需要确认。`}
          </Text>
          {view.state === "resolved" && view.resolved?.note ? (
            <Text style={{ color: c.foreground, fontSize: sm, lineHeight: smLineH }}>{`说明：${view.resolved.note}`}</Text>
          ) : null}
        </View>
      ) : view.state === "send_failed" && !focusMode ? (
        <>
          {view.submission ? renderSelectedSummary(view.submission, false) : null}
          <Text style={{ color: c.statusDanger, fontSize: sm, lineHeight: smLineH, flexShrink: 0 }}>发送失败</Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, flexShrink: 0 }}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={retryBusy ? "发送中…" : "重试"}
              disabled={busy}
              onLayout={e => rememberWidth("__retry__", e.nativeEvent.layout.width)}
              onPress={() => view.submission && doSubmit(view.submission.action, view.submission.selectedIds.length > 0, view.submission.selectedIds, "__retry__")}
              onFocus={() => setFocusedBtnId("__retry__")}
              onBlur={() => setFocusedBtnId(cur => (cur === "__retry__" ? null : cur))}
              style={({ pressed }) => ({
                minHeight: compact ? 40 : 30,
                minWidth: Math.max(MIN_BUTTON_WIDTH, lockedWidths.__retry__ ?? 0),
                paddingVertical: compact ? 10 : 5,
                paddingHorizontal: 12,
                borderRadius: 6,
                borderWidth: 1,
                borderColor: c.accent,
                backgroundColor: c.accent,
                justifyContent: "center",
                alignItems: "center",
                opacity: busy ? 0.55 : 1,
              })}
            >
              <Text style={{ color: c.accentForeground, fontSize: base, lineHeight: btnLineH, fontWeight: "500" }}>
                {retryBusy ? "发送中…" : "重试"}
              </Text>
            </Pressable>
          </View>
        </>
      ) : isText ? (
        <>
          <View style={{ flexShrink: 1, minHeight: 0 }}>
            <ScrollView
              ref={scrollRef}
              testID={`choice-scroll-${testID}`}
              scrollEventThrottle={16}
              onContentSizeChange={(_w, h) => {
                const next = Math.ceil(h);
                setContentHeight(prev => (prev === next ? prev : next));
              }}
              onLayout={e => {
                const next = Math.ceil(e.nativeEvent.layout.height);
                setViewportHeight(prev => (prev === next ? prev : next));
              }}
              onScroll={e => {
                const { contentOffset, contentSize, layoutMeasurement } = e.nativeEvent;
                setScrollY(contentOffset.y);
                const ch = Math.ceil(contentSize.height);
                const vh = Math.ceil(layoutMeasurement.height);
                if (ch > 0) setContentHeight(prev => (prev === ch ? prev : ch));
                if (vh > 0) setViewportHeight(prev => (prev === vh ? prev : vh));
              }}
              style={{ maxHeight: effectiveMaxHeight, marginHorizontal: -8, flexGrow: 0, flexShrink: 1, minHeight: 0 }}
              contentContainerStyle={{ paddingHorizontal: 8, gap: 8 }}
            >
              {quickItems}
              {noteSheetEnabled ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="回答内容"
                  disabled={!interactiveNow || busy}
                  // R210/REQ-96: native modal drawer owns keyboard avoidance; never scroll or
                  // reserve padding on the background QA page when opening it.
                  onPress={() => { setNoteSheetOpen(true); }}
                  style={{
                    minHeight: compact ? 88 : 72,
                    borderWidth: 1, borderColor: c.border, borderRadius: focusMode ? 10 : 8,
                    paddingHorizontal: 10, paddingVertical: compact ? 10 : 8,
                    backgroundColor: focusMode ? c.surface1 : c.surface0,
                    opacity: interactiveNow && !busy ? 1 : 0.65,
                  }}
                >
                  <Text numberOfLines={3} style={{ color: textValue.trim().length > 0 ? c.foreground : c.foregroundMuted, fontSize: base, lineHeight: lineH }}>
                    {textValue.trim().length > 0 ? textValue : (view.notePlaceholder ?? "输入你的回答…")}
                  </Text>
                </Pressable>
              ) : (
                <TextInput
                  accessibilityLabel="回答内容"
                  multiline
                  ref={textAutosize.setRef}
                  scrollEnabled={textAutosize.scrollEnabled}
                  onContentSizeChange={handleTextInputContentSizeChange}
                  onFocus={handleTextInputFocus}
                  onBlur={handleTextInputBlur}
                  value={textValue}
                  onChangeText={value => patchDraft(current => ({ ...current, text: String(value ?? "") }))}
                  editable={interactiveNow && !busy}
                  placeholder={view.notePlaceholder ?? "输入你的回答…"}
                  placeholderTextColor={c.foregroundMuted}
                  maxLength={4000}
                  style={{
                    minHeight: compact ? 88 : 72,
                    ...textAutosize.style,
                    color: c.foreground,
                    fontSize: base,
                    lineHeight: lineH,
                    borderWidth: 1,
                    borderColor: c.border,
                    borderRadius: focusMode ? 10 : 8,
                    paddingHorizontal: 10,
                    paddingVertical: compact ? 10 : 8,
                    textAlignVertical: "top",
                    backgroundColor: focusMode ? c.surface1 : c.surface0,
                    opacity: interactiveNow && !busy ? 1 : 0.65,
                  }}
                />
              )}
            </ScrollView>
            {moreSlot}
          </View>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, flexShrink: 0 }}>
            {view.actions.map(a => {
              if (hideActionBar) return null;
              const submits = actionSubmitsSelections(a);
              const zeroDisabled = submits && (view.noteRequired ?? true) && textTrimmed.length === 0;
              const disabled = !interactiveNow || busy || zeroDisabled;
              const isBusyThis = busyActionId === a.id;
              const isPrimary = a.kind === "primary";
              const isDanger = a.kind === "danger";
              const isHovered = !compact && !disabled && hoveredBtnId === a.id;
              const isFocused = !disabled && focusedBtnId === a.id;
              const fg = isPrimary ? c.accentForeground : isDanger ? c.statusDanger : c.foreground;
              return (
                <Pressable
                  key={a.id}
                  accessibilityRole="button"
                  accessibilityLabel={isBusyThis ? "发送中…" : a.label}
                  accessibilityHint={zeroDisabled ? "请输入回答或选择推荐答案后再提交" : undefined}
                  disabled={disabled}
                  onLayout={e => rememberWidth(a.id, e.nativeEvent.layout.width)}
                  onPress={() => doSubmit(a.id, submits)}
                  onHoverIn={() => setHoveredBtnId(a.id)}
                  onHoverOut={() => setHoveredBtnId(cur => (cur === a.id ? null : cur))}
                  onFocus={() => setFocusedBtnId(a.id)}
                  onBlur={() => setFocusedBtnId(cur => (cur === a.id ? null : cur))}
                  style={({ pressed }) => ({
                    minHeight: compact ? 40 : 30,
                    minWidth: Math.max(MIN_BUTTON_WIDTH, lockedWidths[a.id] ?? 0),
                    paddingVertical: compact ? 10 : 5,
                    paddingHorizontal: 12,
                    borderRadius: 6,
                    borderWidth: 1,
                    borderColor: isFocused ? c.accent : isPrimary ? c.accent : c.border,
                    backgroundColor: isPrimary ? c.accent : (isHovered || pressed ? c.surface2 : "transparent"),
                    justifyContent: "center",
                    alignItems: "center",
                    opacity: disabled ? 0.45 : 1,
                  })}
                >
                  <Text style={{ color: fg, fontSize: base, lineHeight: btnLineH, fontWeight: isPrimary ? "500" : "400" }}>
                    {isBusyThis ? "发送中…" : a.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </>
      ) : (
        <>
          <View style={{ flexShrink: 1, minHeight: 0 }}>
            <ScrollView
              ref={scrollRef}
              testID={`choice-scroll-${testID}`}
              scrollEventThrottle={16}
              onContentSizeChange={(_w, h) => {
                const next = Math.ceil(h);
                setContentHeight(prev => (prev === next ? prev : next));
              }}
              onLayout={e => {
                const next = Math.ceil(e.nativeEvent.layout.height);
                setViewportHeight(prev => (prev === next ? prev : next));
              }}
              onScroll={e => {
                const { contentOffset, contentSize, layoutMeasurement } = e.nativeEvent;
                setScrollY(contentOffset.y);
                const ch = Math.ceil(contentSize.height);
                const vh = Math.ceil(layoutMeasurement.height);
                if (ch > 0) setContentHeight(prev => (prev === ch ? prev : ch));
                if (vh > 0) setViewportHeight(prev => (prev === vh ? prev : vh));
              }}
              style={{ maxHeight: effectiveMaxHeight, marginHorizontal: -8, flexGrow: 0, flexShrink: 1, minHeight: 0 }}
              contentContainerStyle={{ gap: 0 }}
            >
              {body}
              {ungrouped.length > 0 ? (
                <View style={{ paddingTop: 8 }}>{ungrouped.map(i => row(i))}</View>
              ) : null}
            </ScrollView>
            {moreSlot}
          </View>
          {view.allowNote ? (
            <View style={{ gap: 4, flexShrink: 0 }}>
              <Text style={{ color: c.foregroundMuted, fontSize: sm, lineHeight: smLineH }}>{isSingle ? "补充说明（可选）" : "补充说明（可选）"}</Text>
              {noteSheetEnabled ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="补充说明"
                  disabled={!interactiveNow || busy}
                  onPress={() => { setNoteSheetOpen(true); }}
                  style={{
                    minHeight: compact ? 60 : 52,
                    borderWidth: 1, borderColor: c.border, borderRadius: focusMode ? 10 : 8,
                    paddingHorizontal: 10, paddingVertical: compact ? 8 : 6,
                    backgroundColor: focusMode ? c.surface1 : c.surface0,
                    opacity: interactiveNow && !busy ? 1 : 0.65,
                  }}
                >
                  <Text numberOfLines={3} style={{ color: noteValue.trim().length > 0 ? c.foreground : c.foregroundMuted, fontSize: base, lineHeight: lineH }}>
                    {noteValue.trim().length > 0 ? noteValue : (view.notePlaceholder ?? "补充说明（可选）")}
                  </Text>
                </Pressable>
              ) : (
                <TextInput
                  accessibilityLabel="补充说明"
                  multiline
                  ref={noteAutosize.setRef}
                  scrollEnabled={noteAutosize.scrollEnabled}
                  onContentSizeChange={noteAutosize.onContentSizeChange}
                  onFocus={onInputFocus}
                  onBlur={onInputBlur}
                  value={noteValue}
                  onChangeText={value => patchDraft(current => ({ ...current, note: String(value ?? "") }))}
                  editable={interactiveNow && !busy}
                  placeholder={view.notePlaceholder ?? "补充说明（可选）"}
                  placeholderTextColor={c.foregroundMuted}
                  maxLength={4000}
                  style={{
                    minHeight: compact ? 60 : 52,
                    ...noteAutosize.style,
                    color: c.foreground,
                    fontSize: base,
                    lineHeight: lineH,
                    borderWidth: 1,
                    borderColor: c.border,
                    borderRadius: focusMode ? 10 : 8,
                    paddingHorizontal: 10,
                    paddingVertical: compact ? 8 : 6,
                    textAlignVertical: "top",
                    backgroundColor: focusMode ? c.surface1 : c.surface0,
                    opacity: interactiveNow && !busy ? 1 : 0.65,
                  }}
                />
              )}
            </View>
          ) : null}
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, flexShrink: 0 }}>
            {view.actions.map(a => {
              if (hideActionBar) return null;
              const submits = actionSubmitsSelections(a);
              // R242：allowNote !== false 且补充说明非空时放行零勾选；双空仍禁用且提示准确反映可填写补充说明。
              const zeroDisabled = submits && !noteAllowsZeroSubmit && (isSingle ? selected.size !== 1 : selected.size === 0);
              const zeroDisabledHint = view.allowNote !== false
                ? (isSingle ? "请选择一个选项或填写补充说明后再提交" : "请至少勾选一项或填写补充说明后再提交")
                : (isSingle ? "请选择一个选项后再提交" : "请至少勾选一项后再提交");
              const disabled = !interactiveNow || busy || zeroDisabled;
              const isBusyThis = busyActionId === a.id;
              const isPrimary = a.kind === "primary";
              const isDanger = a.kind === "danger";
              const isHovered = !compact && !disabled && hoveredBtnId === a.id;
              const isFocused = !disabled && focusedBtnId === a.id;
              const fg = isPrimary ? c.accentForeground : isDanger ? c.statusDanger : c.foreground;

              return (
                <Pressable
                  key={a.id}
                  accessibilityRole="button"
                  accessibilityLabel={isBusyThis ? "发送中…" : a.label}
                  accessibilityHint={zeroDisabled ? zeroDisabledHint : undefined}
                  disabled={disabled}
                  onLayout={e => rememberWidth(a.id, e.nativeEvent.layout.width)}
                  onPress={() => doSubmit(a.id, submits)}
                  onHoverIn={() => setHoveredBtnId(a.id)}
                  onHoverOut={() => setHoveredBtnId(cur => (cur === a.id ? null : cur))}
                  onFocus={() => setFocusedBtnId(a.id)}
                  onBlur={() => setFocusedBtnId(cur => (cur === a.id ? null : cur))}
                  style={({ pressed }) => ({
                    minHeight: compact ? 40 : 30,
                    minWidth: Math.max(MIN_BUTTON_WIDTH, lockedWidths[a.id] ?? 0),
                    paddingVertical: compact ? 10 : 5,
                    paddingHorizontal: 12,
                    borderRadius: 6,
                    borderWidth: 1,
                    borderColor: isFocused ? c.accent : isPrimary ? c.accent : c.border,
                    backgroundColor: isPrimary ? c.accent : (isHovered || pressed ? c.surface2 : "transparent"),
                    justifyContent: "center",
                    alignItems: "center",
                    opacity: disabled ? 0.45 : 1,
                  })}
                >
                  <Text style={{ color: fg, fontSize: base, lineHeight: btnLineH, fontWeight: isPrimary ? "500" : "400" }}>
                    {isBusyThis ? "发送中…" : a.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </>
      )}
      {focusMode && interactiveNow && focusSecondaryActions.length > 0 ? (
        <View testID={`qa-focus-card-secondary-row-${view.cardId}`} style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8, flexShrink: 0 }}>
          {focusSecondaryActions.map(action => {
            const active = selectedSecondaryActionId === action.id;
            return (
              <Pressable
                key={action.id}
                testID={`qa-focus-secondary-${view.cardId}-${action.id}`}
                accessibilityRole="button"
                accessibilityLabel={action.label}
                accessibilityState={{ selected: active }}
                disabled={busy}
                onPress={() => toggleSecondary(action.id)}
                style={({ pressed }: any) => ({
                  minHeight: compact ? 40 : 32,
                  paddingHorizontal: 10,
                  paddingVertical: compact ? 8 : 5,
                  borderRadius: focusMode ? 10 : 8,
                  borderWidth: 1,
                  borderColor: active ? c.accent : c.border,
                  backgroundColor: active ? c.surface2 : (pressed || focusMode ? c.surface1 : "transparent"),
                  justifyContent: "center",
                  alignItems: "center",
                  opacity: busy ? 0.55 : 1,
                })}
              >
                <Text style={{ color: active ? c.accent : (focusMode ? c.foreground : c.foregroundMuted), fontSize: sm, lineHeight: smLineH, fontWeight: active ? "600" : (focusMode ? "500" : "400") }}>
                  {action.label}
                </Text>
              </Pressable>
            );
          })}
        </View>
      ) : null}
      {focusMode && interactiveNow ? (
        <View
          testID={`qa-focus-card-status-slot-${view.cardId}`}
          style={{ minHeight: smLineH, justifyContent: "center", flexShrink: 0 }}
        >
          {draftFilled && (willSubmitWithComposer === undefined || willSubmitWithComposer) ? (
            <Text testID={`qa-focus-card-filled-${view.cardId}`} style={{ color: c.foregroundMuted, fontSize: sm, lineHeight: smLineH }}>
              将一并发送
            </Text>
          ) : draftFilled ? (
            <Text testID={`qa-focus-card-deferred-${view.cardId}`} style={{ color: c.foregroundMuted, fontSize: sm, lineHeight: smLineH }}>
              仅发追问，此卡将关闭
            </Text>
          ) : null}
        </View>
      ) : null}
      {error && !focusMode ? <Text style={{ color: c.statusDanger, fontSize: sm, lineHeight: smLineH, flexShrink: 0 }}>{error}</Text> : null}
      {noteSheetEnabled ? (
        <ChoiceNoteSheet
          open={noteSheetOpen}
          onOpenChange={(open) => {
            // R210: native ChoiceNoteSheet is an independent modality managed by host
            // Modal/Gorhom BottomSheetTextInput. Opening/closing it must not report focus/blur
            // to the background QA page (that caused needless scroll and keyboard reserve jumps).
            setNoteSheetOpen(open);
          }}
          theme={theme}
          label={isText ? "回答内容" : "补充说明"}
          value={isText ? textValue : noteValue}
          resetSeq={noteResetSeq}
          onChange={value => patchDraft(current => ({ ...current, ...(isText ? { text: value } : { note: value }) }))}
          editable={interactiveNow && !busy}
          placeholder={view.notePlaceholder ?? (isText ? "输入你的回答…" : "补充说明（可选）")}
          testID={isText ? "choice-text-sheet-input" : "choice-note-sheet-input"}
        />
      ) : null}
    </View>
  );
}

export interface ChoiceTimelineCardProps extends PluginTimelineItemProps<ChoiceTimelineData> {
  /**
   * R183：由 registerChoiceTimeline 工厂闭包注入的唯一宿主动作——打开当前 agentId 的问答专注页。
   * 极端老宿主没有 openScreen 时可缺省；点击药丸安全无操作、绝不崩溃。
   */
  openQaFocus?: (agentId: string) => void;
}

/**
 * R204：主聊天终态确认卡片——默认保持紧凑单行回执，点击整行头部展开/收起完整只读回看。
 * 纯组件本地 useState，不写 metadata、不发 RPC、不迁移历史会话；数据全部来自已实时派生的 view。
 * 既有 choice-card-${callId} 根节点与 choice-timeline-receipt-${callId} 单行文本 testID 完全保留，
 * 新增稳定 choice-timeline-receipt-toggle-${callId} / choice-timeline-receipt-detail-${callId}。
 */
function ChoiceTimelineReceipt({
  callId, view, summaryText, theme, compact,
}: {
  callId: string;
  view: ChoiceCardView;
  summaryText: string;
  theme: PluginTheme;
  compact: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const c = theme.colors;
  const base = theme.fontSize?.base ?? 14;
  const sm = theme.fontSize?.sm ?? 12;
  const smLineH = sm + 4;
  const badge = recommendedBadgePalette(c);
  const selectedIds = new Set(view.submission?.selectedIds ?? []);
  const groupIds = new Set(view.groups.map(group => group.id));
  const grouped = view.groups.map(group => ({
    group,
    items: view.items.filter(item => item.groupId === group.id),
  }));
  const ungrouped = view.items.filter(item => item.groupId === undefined || !groupIds.has(item.groupId));
  const note = typeof view.submission?.note === "string" && view.submission.note.length > 0 ? view.submission.note : "";

  const actionLabel = view.submission
    ? (view.actions.find(action => action.id === view.submission!.action)?.label?.trim() || view.submission.action || "已处理")
    : "";
  let footerText = "最终状态：已失效";
  if (view.submission) {
    footerText = `最终状态：已提交 · 动作：${actionLabel} · 提交时间：${formatTimeHM(view.submission.submittedAt)}`;
  } else if (view.state === "resolved") {
    const reason = RESOLVED_REASON_LABEL[view.resolved?.reason ?? ""] ?? "已撤回";
    const at = typeof view.resolved?.at === "number" ? ` · 时间：${formatTimeHM(view.resolved.at)}` : "";
    footerText = `最终状态：${reason}${at}`;
  } else if (view.state === "expired") {
    footerText = `最终状态：已过期 · 过期时间：${formatTimeHM(view.expiresAt)}`;
  } else if (view.state === "archived") {
    footerText = "最终状态：会话已归档";
  }

  const renderItem = (item: ChoiceItem) => {
    const selected = selectedIds.has(item.id);
    return (
      <View key={item.id} testID={`choice-receipt-item-${item.id}`} style={{ flexDirection: "row", alignItems: "flex-start", gap: 8, minWidth: 0 }}>
        <View
          {...(selected ? { testID: `choice-receipt-selected-${item.id}`, accessibilityLabel: "已选中" } : {})}
          style={{
            width: 16, height: 16, marginTop: 2, borderRadius: 8, flexShrink: 0,
            alignItems: "center", justifyContent: "center",
            backgroundColor: selected ? c.accent : "transparent",
            borderWidth: selected ? 0 : 1, borderColor: c.border,
          }}
        >
          {selected ? <Icon name="Check" size={10} color={c.accentForeground} /> : null}
        </View>
        <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6, minWidth: 0 }}>
            <Text
              testID={`choice-receipt-label-${item.id}`}
              style={{ color: c.foreground, fontSize: base, lineHeight: base + 4, fontWeight: selected ? "600" : "500", ...LONG_TOKEN_TEXT_STYLE }}
            >
              {item.label}
            </Text>
            {item.recommended === true ? (
              <View
                testID={`choice-receipt-recommended-${item.id}`}
                style={{ flexShrink: 0, paddingHorizontal: 6, paddingVertical: 1, borderRadius: 8, backgroundColor: badge.bg }}
              >
                <Text style={{ color: badge.fg, fontSize: sm, lineHeight: smLineH, fontWeight: "600" }}>推荐</Text>
              </View>
            ) : null}
          </View>
          {typeof item.description === "string" && item.description.trim().length > 0 ? (
            <Text
              testID={`choice-receipt-description-${item.id}`}
              style={{ color: c.foregroundMuted, fontSize: sm, lineHeight: sm + 5, ...LONG_TOKEN_TEXT_STYLE }}
            >
              {normalizeChoiceDescriptionNewlines(item.description)}
            </Text>
          ) : null}
        </View>
      </View>
    );
  };

  return (
    <View
      testID={`choice-card-${callId}`}
      style={{
        minWidth: 0,
        minHeight: compact ? 40 : 36,
        flexDirection: "column",
        borderRadius: 14,
        borderWidth: 1,
        borderColor: c.border,
        backgroundColor: c.surface1,
      }}
    >
      <Pressable
        testID={`choice-timeline-receipt-toggle-${callId}`}
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        accessibilityLabel={expanded ? "收起已答卡片详情" : "展开已答卡片详情"}
        onPress={() => setExpanded(value => !value)}
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          width: "100%",
          minWidth: 0,
          minHeight: compact ? 40 : 36,
          paddingVertical: 8,
          paddingHorizontal: 13,
          borderRadius: 14,
        }}
      >
        <Text
          testID={`choice-timeline-receipt-${callId}`}
          numberOfLines={1}
          style={{ flex: 1, minWidth: 0, color: c.foregroundMuted, fontSize: sm, lineHeight: smLineH }}
        >
          {summaryText}
        </Text>
        <Icon name={expanded ? "ChevronUp" : "ChevronDown"} size={16} color={c.foregroundMuted} />
      </Pressable>
      {expanded ? (
        <View
          testID={`choice-timeline-receipt-detail-${callId}`}
          style={{ paddingHorizontal: 13, paddingBottom: 12, paddingTop: 2, gap: 10, minWidth: 0 }}
        >
          <View style={{ gap: 3, minWidth: 0 }}>
            <Text
              testID={`choice-receipt-title-${callId}`}
              style={{ color: c.foreground, fontSize: base, lineHeight: base + 5, fontWeight: "600", ...LONG_TOKEN_TEXT_STYLE }}
            >
              {view.title}
            </Text>
            {typeof view.hint === "string" && view.hint.trim().length > 0 ? (
              <Text
                testID={`choice-receipt-hint-${callId}`}
                style={{ color: c.foregroundMuted, fontSize: sm, lineHeight: sm + 5, ...LONG_TOKEN_TEXT_STYLE }}
              >
                {normalizeChoiceDescriptionNewlines(view.hint)}
              </Text>
            ) : null}
          </View>
          {view.items.length > 0 ? (
            <View style={{ gap: 10, minWidth: 0 }}>
              {grouped.map(({ group, items }) => (
                items.length > 0 ? (
                  <View key={group.id} style={{ gap: 7, minWidth: 0 }}>
                    <Text
                      testID={`choice-receipt-group-${group.id}`}
                      style={{ color: c.foregroundMuted, fontSize: sm, lineHeight: smLineH, fontWeight: "600", ...LONG_TOKEN_TEXT_STYLE }}
                    >
                      {group.label}
                    </Text>
                    {items.map(renderItem)}
                  </View>
                ) : null
              ))}
              {ungrouped.length > 0 ? (
                <View style={{ gap: 7, minWidth: 0 }}>
                  {ungrouped.map(renderItem)}
                </View>
              ) : null}
            </View>
          ) : null}
          {note.length > 0 ? (
            <View style={{ gap: 3, minWidth: 0 }}>
              <Text
                testID={`choice-receipt-label-${callId}`}
                style={{ color: c.foregroundMuted, fontSize: sm, lineHeight: smLineH, fontWeight: "600" }}
              >
                {view.mode === "text" ? "你的回答" : "补充说明"}
              </Text>
              <Text
                testID={`choice-receipt-note-${callId}`}
                selectable
                style={{ color: c.foreground, fontSize: base, lineHeight: base + 5, ...LONG_TOKEN_TEXT_STYLE }}
              >
                {note}
              </Text>
            </View>
          ) : null}
          <Text
            testID={`choice-receipt-footer-${callId}`}
            style={{ color: c.foregroundMuted, fontSize: sm, lineHeight: sm + 5, ...LONG_TOKEN_TEXT_STYLE }}
          >
            {footerText}
          </Text>
        </View>
      ) : null}
    </View>
  );
}

/**
 * R183 主聊天区时间线 ChoiceCard（苹果风极简紧凑摘要 + 一键直达问答面板）。
 *
 * 主聊天区彻底不再承载完整表单：没有选项清单、内部限高 ScrollView、补充说明/回答 TextInput 与旧式
 * 主/次提交方框按钮。待处理（awaiting / send_failed）只显示精简标题、一行浅灰/浅红副信息与一个圆润
 * accent 背景药丸（药丸文字用 accentForeground，绝不以 accent 作小字号前景色），点击经 openQaFocus(agentId)
 * 一步直达本次问答专注页；sending 仅显示「发送中…」中性高对比副信息紧凑摘要；
 * submitted / resolved / expired / archived 收敛为单行浅灰回执条。完整表单交互与提交流程仍由问答专注页与
 * 待确认面板内的 ChoiceCardSurface 承载；R183 仅对 focusMode 的输入框/轻切换按钮做浅色主题协调，不改布局与行为。
 * 状态仍经 useAgent 响应式读取 metadata 权威文档并实时同步；桌面/手机由宿主 `layout.compact` 驱动。
 */
export function ChoiceCard({ agentId, item, theme, layout, host, openQaFocus }: ChoiceTimelineCardProps) {
  const { doc, metadata } = useChoicesSnapshot(agentId);
  const data = item.data;
  const hostId = (host as { id?: string } | undefined)?.id ?? "web";
  const [, forceRender] = useReducer((count: number) => count + 1, 0);
  const now = Date.now();
  const { view, resolved } = deriveRenderView(doc, data.inputKey, data.input, now);

  // 提交已记录（含发送中/发送失败，原选择已在服务端落盘可恢复）/撤回/过期/归档：清理该卡草稿；
  // TTL 到点自动重渲染显示已过期。pending 仅表示回传在途，绝不显示为已提交完成态。
  useEffect(() => {
    pruneChoiceDrafts(hostId, agentId, doc, Date.now());
  }, [doc, hostId, agentId, view.state]);
  useEffect(() => {
    if (!resolved || view.state !== "awaiting") return;
    const remaining = view.expiresAt - Date.now();
    if (remaining <= 0) { forceRender(); return; }
    const timer = setTimeout(() => {
      pruneChoiceDrafts(hostId, agentId, doc, Date.now());
      forceRender();
    }, Math.min(remaining + 10, TIMER_MAX_MS));
    return () => clearTimeout(timer);
  }, [resolved, view.state, view.expiresAt, hostId, agentId, doc]);

  const compact = Boolean(layout?.compact);
  const c = theme.colors;
  const base = theme.fontSize?.base ?? 14;
  const sm = theme.fontSize?.sm ?? 12;
  // R191 r2：只认正向证据——公开 session-workbench-qa 的活跃 awaiting.cardIds 确实包含本卡才可点击；
  // 尚未提交/撤回/被取代/回合中断未提交/归档重开统一保持不可点击极轻占位，与底部胶囊同一真相。
  const qaActionable = isTimelineChoiceQaActionable({
    metadata,
    agentId,
    inputKey: data.inputKey,
    callId: data.callId,
    state: view.state,
    cardId: view.cardId,
    resolved,
    now,
  });
  const summary = deriveTimelineChoiceSummary(view, { qaBlocked: !qaActionable });
  const rootTestID = `choice-card-${data.callId}`;

  if (summary.kind === "staged") {
    // 极克制不可点击等待占位：沿用轻卡外框，仅标题 + 一行中性提示，无 accent 药丸、无 Pressable。
    return (
      <View
        testID={rootTestID}
        style={{
          minWidth: 0,
          gap: 2,
          paddingVertical: 11,
          paddingHorizontal: 13,
          borderRadius: 14,
          borderWidth: 1,
          borderColor: c.border,
          backgroundColor: c.surface1,
        }}
      >
        <Text
          testID={`choice-timeline-title-${data.callId}`}
          numberOfLines={2}
          style={{ color: c.foreground, fontSize: base, lineHeight: base + 4, fontWeight: "600", flexShrink: 1, minWidth: 0 }}
        >
          {summary.title}
        </Text>
        <Text
          testID={`choice-timeline-staged-hint-${data.callId}`}
          numberOfLines={1}
          style={{ color: c.foregroundMuted, fontSize: sm, lineHeight: sm + 4, flexShrink: 1, minWidth: 0 }}
        >
          {summary.hint}
        </Text>
      </View>
    );
  }

  if (summary.kind === "receipt") {
    // R204：终态默认仍为紧凑单行回执；点击展开/收起只读完整详情（本地 state，零 metadata/RPC）。
    return <ChoiceTimelineReceipt callId={data.callId} view={view} summaryText={summary.text} theme={theme} compact={compact} />;
  }

  const pending: TimelineChoicePendingSummary = summary;
  const subtitleColor = pending.tone === "danger"
    ? c.statusDanger
    : c.foregroundMuted;

  // 待处理 / 在途：surface1 苹果风紧凑摘要卡（14px 圆角 + 1px 轻 border + 11×13 内边距），
  // 左侧最多两行标题 + 一行极轻副信息，右侧唯一圆润 accent 药丸，绝不出现 opacity:0.45 泥灰方框。
  return (
    <View
      testID={rootTestID}
      style={{
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 12,
        minWidth: 0,
        paddingVertical: 11,
        paddingHorizontal: 13,
        borderRadius: 14,
        borderWidth: 1,
        borderColor: c.border,
        backgroundColor: c.surface1,
      }}
    >
      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
        <Text
          testID={`choice-timeline-title-${data.callId}`}
          numberOfLines={2}
          style={{ color: c.foreground, fontSize: base, lineHeight: base + 4, fontWeight: "600", flexShrink: 1, minWidth: 0 }}
        >
          {pending.title}
        </Text>
        <Text
          testID={`choice-timeline-subtitle-${data.callId}`}
          numberOfLines={1}
          style={{ color: subtitleColor, fontSize: sm, lineHeight: sm + 4, fontWeight: pending.tone === "danger" ? "600" : "400", flexShrink: 1, minWidth: 0 }}
        >
          {pending.subtitle}
        </Text>
      </View>
      <Pressable
        testID={`choice-timeline-action-${data.callId}`}
        accessibilityRole="button"
        accessibilityLabel={pending.actionLabel}
        onPress={() => { openQaFocus?.(agentId); }}
        style={({ pressed }) => ({
          minHeight: compact ? 36 : 30,
          paddingHorizontal: compact ? 14 : 12,
          paddingVertical: compact ? 8 : 6,
          borderRadius: 999,
          backgroundColor: c.accent,
          alignItems: "center",
          justifyContent: "center",
          flexShrink: 0,
          opacity: 1,
        })}
      >
        <Text style={{ color: c.accentForeground, fontSize: sm, lineHeight: sm + 4, fontWeight: "600" }}>
          {pending.actionLabel}
        </Text>
      </Pressable>
    </View>
  );
}
