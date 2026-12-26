import { useEffect, useLayoutEffect, useReducer, useRef, useState, type MutableRefObject } from "react";
import { Platform, Pressable, Text, View, type ScrollView as NativeScrollView } from "react-native";
import { Icon, ScrollView, TextInput } from "@getpaseo/plugin/client/ui";
import { useRpc, type PluginTimelineItemProps } from "@getpaseo/plugin/client";
import type { PluginTheme } from "@getpaseo/plugin";
import { actionSubmitsSelections, choicesRpc, SELECT_ALL_THRESHOLD, type ChoiceCardInput, type ChoiceCardView, type ChoiceItem, type ChoiceSubmission } from "../../shared/choices.ts";
import { formatDisplayError } from "../../shared/sanitize.ts";
import { deriveRenderView, useChoicesDoc } from "./choices-view.ts";
import { choiceDraftKey, clearChoiceDraft, defaultChoiceDraft, pruneChoiceDrafts, setChoiceDraft, useChoiceDraft, type ChoiceDraft } from "./draft-store.ts";
import { descriptionNeedsExpand, normalizeChoiceDescriptionNewlines } from "./description-overflow.ts";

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
const DESCRIPTION_WEB_EPSILON_PX = 0.5;
/** 说明行与右侧独立按钮同处外层 `flexDirection:"row", gap:4`；按钮显隐后据此还原恒定无按钮完整行宽。 */
const DESCRIPTION_TOGGLE_GAP_PX = 4;

/**
 * R120 r2（240-F2）：真实排版/渲染度量结果。
 * - web-intrinsic：在按钮尚未展示时用完整行可用宽度 + 同字体 canvas/DOM 探针测得的单行固有宽度（intrinsicWidth）
 *   判定一次并冻结；之后按钮占位使说明变窄的 onLayout 永不回流参与判定，消除反馈回路/振荡。
 * - native-lines：React Native onTextLayout 报出多行布局信号时升级为需要展开。
 */
interface DescriptionLayoutMeasurement {
  needsExpand: boolean;
  source: "web-intrinsic" | "native-lines";
  intrinsicWidth?: number;
  availableWidth?: number;
}

function canMeasureDescriptionInDom(): boolean {
  const g = globalThis as any;
  return Platform.OS === "web" && typeof g.document !== "undefined" && typeof g.getComputedStyle === "function";
}

/**
 * 纯只读真实字体度量：优先用 canvas measureText（同 computed font），不可用时用脱离文档流的同字体 nowrap 探针。
 * 不修改可见 DOM/布局，不依赖测试替身；失败返回 null（调用方等待后续布局或使用校准后的字素兜底）。
 */
function measureTextIntrinsicWidth(el: any, text: string): number | null {
  try {
    const g = globalThis as any;
    const doc = el?.ownerDocument ?? g.document ?? null;
    const view = doc?.defaultView ?? g.window ?? null;
    if (!doc || !view || typeof view.getComputedStyle !== "function") return null;
    const cs = view.getComputedStyle(el);
    if (!cs) return null;
    const stylePrefix = cs.fontStyle && cs.fontStyle !== "normal" ? `${cs.fontStyle} ` : "";
    const weightPrefix = cs.fontWeight && cs.fontWeight !== "normal" && cs.fontWeight !== "400" ? `${cs.fontWeight} ` : "";
    const font = `${stylePrefix}${weightPrefix}${cs.fontSize || "12px"} ${cs.fontFamily || "system-ui"}`;
    const ctx = typeof doc.createElement === "function" ? doc.createElement("canvas").getContext?.("2d") : null;
    if (ctx) {
      ctx.font = font;
      const measured = ctx.measureText(text).width;
      if (Number.isFinite(measured) && measured > 0) return measured;
    }
    if (typeof doc.createElement !== "function" || !doc.body) return null;
    const probe = doc.createElement("span");
    probe.style.cssText = "position:absolute;left:-99999px;top:-99999px;visibility:hidden;white-space:pre;pointer-events:none;";
    probe.style.font = font;
    probe.textContent = text;
    doc.body.appendChild(probe);
    const width = probe.getBoundingClientRect?.().width ?? Number.NaN;
    probe.remove?.();
    return Number.isFinite(width) && width > 0 ? width : null;
  } catch {
    return null;
  }
}

/**
 * R120 r2 F1：展开后的说明小字与详情正文显式长词断行/零横溢。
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
export function ChoiceCardSurface({ agentId, hostId, view, interactive, testID, theme, layout, maxHeight, onSubmitted, submitChoice, hideActionBar, plainChrome, focusControllerRef, onFocusStateChange }: ChoiceCardSurfaceProps) {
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
  const [expanded, setExpanded] = useState(false);
  // R74：两层自包含展开态——卡片背景默认折叠、每个选项/快捷推荐详情独立折叠。
  const [backgroundExpanded, setBackgroundExpanded] = useState(false);
  const [expandedItemDetails, setExpandedItemDetails] = useState<Record<string, boolean>>({});
  // R120：无 item.detail 但说明小字超单行/含换行时的独立展开态与真实排版宽度测量（按选项 id 隔离）。
  const [expandedItemDescriptions, setExpandedItemDescriptions] = useState<Record<string, boolean>>({});
  const [descriptionWidths, setDescriptionWidths] = useState<Record<string, number>>({});
  const [descriptionMeasurements, setDescriptionMeasurements] = useState<Record<string, DescriptionLayoutMeasurement>>({});
  const descriptionMeasurementsRef = useRef(descriptionMeasurements);
  descriptionMeasurementsRef.current = descriptionMeasurements;
  const descriptionRefs = useRef<Record<string, any>>({});
  const descriptionToggleRefs = useRef<Record<string, any>>({});
  const cardRootRef = useRef<any>(null);
  const remeasureDescriptionLayoutRef = useRef<() => void>(() => {});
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
  const domDescriptionMeasurement = canMeasureDescriptionInDom();
  const selected = new Set(draft.selectedIds);
  const interactiveNow = interactive && view.state === "awaiting";
  const allSelected = view.items.length > 0 && view.items.every(i => selected.has(i.id));
  const labelOf = (id: string) => view.items.find(i => i.id === id)?.label ?? id;
  const actionLabelOf = (id: string) => view.actions.find(a => a.id === id)?.label ?? id;
  const textValue = draft.text;
  const textTrimmed = textValue.trim();
  const noteValue = draft.note;
  const focusPrimary = view.actions.find(a => a.kind === "primary") ?? view.actions.find(a => actionSubmitsSelections(a)) ?? view.actions[0];
  const focusSecondary = view.actions.find(a => a.kind === "secondary");
  const focusPrimarySubmits = focusPrimary ? actionSubmitsSelections(focusPrimary) : false;
  const focusZeroDisabled = !focusPrimary ? true : !focusPrimarySubmits ? false
    : mode === "text" ? ((view.noteRequired ?? true) && textTrimmed.length === 0)
      : mode === "single" ? selected.size !== 1 : selected.size === 0;
  const focusCanSubmit = interactiveNow && !busy && !focusZeroDisabled;
  const hasBackgroundDetail = typeof view.detail === "string" && view.detail.trim().length > 0;
  const isItemDetailOpen = (id: string) => expandedItemDetails[id] === true;
  const toggleItemDetail = (id: string) => setExpandedItemDetails(prev => ({ ...prev, [id]: !prev[id] }));
  const isItemDescriptionOpen = (id: string) => expandedItemDescriptions[id] === true;
  const toggleItemDescription = (id: string) => setExpandedItemDescriptions(prev => ({ ...prev, [id]: !prev[id] }));

  const patchDraft = (updater: (current: ChoiceDraft) => ChoiceDraft) => setChoiceDraft(draftKey, updater(draft));

  const recommendedBadge = (itemId: string) => (
    <View
      testID={`choice-recommended-${itemId}`}
      style={{ flexShrink: 0, paddingHorizontal: 6, paddingVertical: 1, borderRadius: 8, backgroundColor: badgePalette.bg }}
    >
      <Text style={{ color: badgePalette.fg, fontSize: sm, lineHeight: smLineH, fontWeight: "600" }}>推荐</Text>
    </View>
  );

  // R74：独立详情触发器（绝不能嵌在选中/填入 Pressable 内；点击只切换详述，不触碰草稿）。
  const detailToggle = (id: string, scopeKey: string, testID: string) => {
    const open = isItemDetailOpen(id);
    const label = open ? "收起 ▾" : "详情 ▸";
    const focusKey = `__detail_${scopeKey}_${id}__`;
    const isHovered = !compact && (hoveredBtnId === focusKey);
    const isFocused = focusedBtnId === focusKey;
    return (
      <Pressable
        key={`${scopeKey}-${id}`}
        testID={testID}
        accessibilityRole="button"
        accessibilityLabel={label}
        accessibilityState={{ expanded: open }}
        onPress={() => toggleItemDetail(id)}
        onHoverIn={() => setHoveredBtnId(focusKey)}
        onHoverOut={() => setHoveredBtnId(cur => (cur === focusKey ? null : cur))}
        onFocus={() => setFocusedBtnId(focusKey)}
        onBlur={() => setFocusedBtnId(cur => (cur === focusKey ? null : cur))}
        style={({ pressed }) => ({
          flexShrink: 0,
          minHeight: compact ? 40 : 24,
          minWidth: compact ? 52 : 48,
          paddingHorizontal: compact ? 8 : 6,
          borderRadius: 6,
          borderWidth: 1,
          borderColor: isFocused ? c.accent : "transparent",
          backgroundColor: open || isHovered || pressed ? c.surface2 : "transparent",
          alignItems: "center",
          justifyContent: "center",
        })}
      >
        <Text style={{ color: c.foregroundMuted, fontSize: sm, lineHeight: smLineH, fontWeight: "500" }}>{label}</Text>
      </Pressable>
    );
  };

  /**
   * R120：仅当无 item.detail 且 description 需要展开（含换行或超单行）时的独立说明触发器。
   * 与 detailToggle 同构：绝不嵌在选项/填入 Pressable 内，只切换展开态，不触碰草稿或选中态。
   */
  const descriptionToggle = (id: string, scopeKey: string, testID: string) => {
    const open = isItemDescriptionOpen(id);
    const label = open ? "收起 ▾" : "展开 ▸";
    const focusKey = `__description_${scopeKey}_${id}__`;
    const isHovered = !compact && (hoveredBtnId === focusKey);
    const isFocused = focusedBtnId === focusKey;
    return (
      <Pressable
        key={`${scopeKey}-${id}`}
        ref={(node: any) => { if (node) descriptionToggleRefs.current[id] = node; else delete descriptionToggleRefs.current[id]; }}
        testID={testID}
        accessibilityRole="button"
        accessibilityLabel={label}
        accessibilityState={{ expanded: open }}
        onPress={() => toggleItemDescription(id)}
        onHoverIn={() => setHoveredBtnId(focusKey)}
        onHoverOut={() => setHoveredBtnId(cur => (cur === focusKey ? null : cur))}
        onFocus={() => setFocusedBtnId(focusKey)}
        onBlur={() => setFocusedBtnId(cur => (cur === focusKey ? null : cur))}
        style={({ pressed }) => ({
          flexShrink: 0,
          minHeight: compact ? 40 : 24,
          minWidth: compact ? 52 : 48,
          paddingHorizontal: compact ? 8 : 6,
          borderRadius: 6,
          borderWidth: 1,
          borderColor: isFocused ? c.accent : "transparent",
          backgroundColor: open || isHovered || pressed ? c.surface2 : "transparent",
          alignItems: "center",
          justifyContent: "center",
        })}
      >
        <Text style={{ color: c.foregroundMuted, fontSize: sm, lineHeight: smLineH, fontWeight: "500" }}>{label}</Text>
      </Pressable>
    );
  };

  const itemDetailBlock = (id: string, detail: string | undefined) => {
    if (typeof detail !== "string" || detail.trim().length === 0 || !isItemDetailOpen(id)) return null;
    return (
      <View
        testID={`choice-item-detail-${id}`}
        style={{
          flexShrink: 0,
          marginTop: 2,
          marginBottom: 4,
          marginLeft: compact ? 24 : 28,
          marginRight: 2,
          paddingHorizontal: 8,
          paddingVertical: 6,
          borderRadius: 6,
          backgroundColor: c.surface2,
        }}
      >
        <Text style={{ color: c.foreground, fontSize: sm, lineHeight: smLineH, ...LONG_TOKEN_TEXT_STYLE }}>{normalizeChoiceDescriptionNewlines(detail ?? "")}</Text>
      </View>
    );
  };

  const backgroundFocusKey = "__background_detail__";
  const backgroundToggle = hasBackgroundDetail ? (
    <Pressable
      testID="choice-background-toggle"
      accessibilityRole="button"
      accessibilityLabel={backgroundExpanded ? "▾ 收起背景" : "▸ 查看背景与依据"}
      accessibilityState={{ expanded: backgroundExpanded }}
      onPress={() => setBackgroundExpanded(value => !value)}
      onHoverIn={() => setHoveredBtnId(backgroundFocusKey)}
      onHoverOut={() => setHoveredBtnId(cur => (cur === backgroundFocusKey ? null : cur))}
      onFocus={() => setFocusedBtnId(backgroundFocusKey)}
      onBlur={() => setFocusedBtnId(cur => (cur === backgroundFocusKey ? null : cur))}
      style={({ pressed }) => ({
        alignSelf: "flex-start",
        minHeight: compact ? 40 : 24,
        marginLeft: -2,
        marginVertical: compact ? -8 : -2,
        paddingHorizontal: 2,
        borderRadius: 4,
        borderWidth: 1,
        borderColor: focusedBtnId === backgroundFocusKey ? c.accent : "transparent",
        backgroundColor: (hoveredBtnId === backgroundFocusKey && !compact) || pressed ? c.surface2 : "transparent",
        justifyContent: "center",
      })}
    >
      <Text style={{ color: c.foregroundMuted, fontSize: sm, lineHeight: smLineH }}>{backgroundExpanded ? "▾ 收起背景" : "▸ 查看背景与依据"}</Text>
    </Pressable>
  ) : null;

  const backgroundBlock = hasBackgroundDetail && backgroundExpanded ? (
    <View testID="choice-background-detail" style={{ flexShrink: 0 }}>
      <Text style={{ color: c.foreground, fontSize: sm, lineHeight: smLineH, ...LONG_TOKEN_TEXT_STYLE }}>{normalizeChoiceDescriptionNewlines(view.detail ?? "")}</Text>
    </View>
  ) : null;

  useEffect(() => {
    if (rawStoredDraft && rawStoredDraft.signature !== signature) clearChoiceDraft(draftKey);
  }, [rawStoredDraft, signature, draftKey]);

  // R120：切到另一张卡（同一实例更换 cardId）时重置全部展开态与测量缓存，避免同名选项跨卡串扰；
  // 面板关闭重开/多卡切换通常直接卸载重挂，本 effect 兜底复用实例的场景。同卡内容刷新不重置。
  useEffect(() => {
    if (cardScopeRef.current === view.cardId) return;
    cardScopeRef.current = view.cardId;
    setExpanded(false);
    setBackgroundExpanded(false);
    setExpandedItemDetails({});
    setExpandedItemDescriptions({});
    setDescriptionWidths({});
    descriptionMeasurementsRef.current = {};
    setDescriptionMeasurements({});
  }, [view.cardId]);

  /**
   * R120 r3 R2-1：Web 真实字体度量的动态重测（取消 r2 的一次性永久冻结）。
   * - 恒定完整行宽：该条目当前无按钮时 fullAvailableWidth = descRect.width；
   *   已有按钮时 fullAvailableWidth = descRect.width + toggleRect.width + 4（外层 row gap；按钮与间距切走的精确像素）。
   *   因此按钮出现/消失前后对照同一条“从未放按钮的完整行宽”，彻底免疫占位收缩反馈振荡。
   * - 每次卡片尺寸/compact/字号/description 内容变化均可重测；仅当某个 id 的 needsExpand 真正翻转时才 setState。
   * - 某 id 从需要展开变回放得下时，同步删除测量项并清理其展开态，避免残留。
   */
  function measureDescriptionLayoutOnWeb() {
    if (!domDescriptionMeasurement) return;
    const measuredItems: Array<[string, DescriptionLayoutMeasurement]> = [];
    const eligibleIds = new Set<string>();
    for (const item of view.items) {
      const id = item.id;
      const description = item.description;
      if (typeof description !== "string" || description.length === 0) continue;
      if (typeof item.detail === "string" && item.detail.trim().length > 0) continue;
      eligibleIds.add(id);
      const el = descriptionRefs.current[id];
      if (!el || typeof el.getBoundingClientRect !== "function") continue;
      const descRect = el.getBoundingClientRect();
      if (!(descRect.width > 0)) continue;
      const toggleEl = descriptionToggleRefs.current[id];
      let toggleWidth = 0;
      if (toggleEl && typeof toggleEl.getBoundingClientRect === "function") {
        const toggleRect = toggleEl.getBoundingClientRect();
        if (toggleRect.width > 0) toggleWidth = toggleRect.width;
      }
      const fullAvailableWidth = descRect.width + (toggleWidth > 0 ? toggleWidth + DESCRIPTION_TOGGLE_GAP_PX : 0);
      const normalized = normalizeChoiceDescriptionNewlines(description);
      if (normalized.includes("\n")) {
        measuredItems.push([id, { needsExpand: true, source: "web-intrinsic", availableWidth: fullAvailableWidth }]);
        continue;
      }
      const intrinsicWidth = measureTextIntrinsicWidth(el, description);
      const needsExpand = intrinsicWidth === null
        ? descriptionNeedsExpand(description, { compact, fontSize: sm, measuredWidth: fullAvailableWidth })
        : intrinsicWidth > fullAvailableWidth + DESCRIPTION_WEB_EPSILON_PX;
      measuredItems.push([id, {
        needsExpand,
        source: "web-intrinsic",
        ...(intrinsicWidth === null ? {} : { intrinsicWidth }),
        availableWidth: fullAvailableWidth,
      }]);
    }
    const prev = descriptionMeasurementsRef.current;
    const prevTrueIds = Object.keys(prev).filter(id => prev[id]?.needsExpand === true);
    const hadNonTrueEntries = Object.keys(prev).some(id => prev[id]?.needsExpand !== true);
    // 仅保存当前确实需要展开的项；暂时无法测量（如宽度0）的既有 true 项先保留，等待下一次触达。
    const next: Record<string, DescriptionLayoutMeasurement> = {};
    for (const id of prevTrueIds) {
      if (eligibleIds.has(id)) next[id] = prev[id]!;
    }
    for (const [id, measurement] of measuredItems) {
      if (measurement.needsExpand) {
        if (!(id in next)) next[id] = measurement;
      } else {
        delete next[id];
      }
    }
    const nextIds = Object.keys(next);
    const changed = hadNonTrueEntries
      || nextIds.length !== prevTrueIds.length
      || nextIds.some(id => !(id in prev) || prev[id]?.needsExpand !== true);
    if (!changed) return;
    const toClear = prevTrueIds.filter(id => !(id in next));
    descriptionMeasurementsRef.current = next;
    setDescriptionMeasurements(next);
    if (toClear.length > 0) {
      setExpandedItemDescriptions(current => {
        let expandedChanged = false;
        const updated = { ...current };
        for (const id of toClear) {
          if (id in updated) {
            delete updated[id];
            expandedChanged = true;
          }
        }
        return expandedChanged ? updated : current;
      });
    }
  }
  remeasureDescriptionLayoutRef.current = measureDescriptionLayoutOnWeb;

  // R120 r3：每次提交（含 compact/fontSize/description props 变化）在绘制前重测；结果未翻转时零 setState。
  useLayoutEffect(() => {
    if (!domDescriptionMeasurement) return;
    measureDescriptionLayoutOnWeb();
  });

  // R120 r3：给卡片根容器挂 ResizeObserver（同一挂载实例的 viewport/setViewportSize/容器宽度变化自动重测）；
  // 无 ResizeObserver 的环境回退 window.resize 监听；卸载时 disconnect / removeEventListener 正确清理。
  useEffect(() => {
    if (!domDescriptionMeasurement) return;
    const g = globalThis as any;
    const RootResizeObserver = g.ResizeObserver;
    const root = cardRootRef.current;
    const handleResize = () => remeasureDescriptionLayoutRef.current();
    if (typeof RootResizeObserver === "function" && root) {
      const observer = new RootResizeObserver(handleResize);
      observer.observe(root);
      return () => observer.disconnect();
    }
    const win = g.window;
    if (win && typeof win.addEventListener === "function" && typeof win.removeEventListener === "function") {
      win.addEventListener("resize", handleResize);
      return () => win.removeEventListener("resize", handleResize);
    }
    return undefined;
  }, [domDescriptionMeasurement]);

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
      // 互斥单选：点选任一项仅保留该项（最多 1 个选中）。
      patchDraft(current => ({ ...current, selectedIds: [id] }));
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

  function rememberWidth(key: string, width: number) {
    if (!(width > 0)) return;
    setLockedWidths(prev => (prev[key] && prev[key] >= width ? prev : { ...prev, [key]: Math.ceil(width) }));
  }

  function markTitleHeight(id: string, height: number) {
    if (!(height > 0)) return;
    const isWrapped = height > lineH * 1.4;
    setWrappedIds(prev => (Boolean(prev[id]) === isWrapped ? prev : { ...prev, [id]: isWrapped }));
  }

  /**
   * R120：记录说明 Text 的可用排版宽度（非 Web/静态结构的 onLayout 兜底路径）。
   * R120 r2：Web 端已有真实字体 intrinsicWidth + 无按钮完整行宽度度量，忽略按钮出现后压缩的 onLayout 宽度，避免反馈回路。
   */
  function markDescriptionWidth(id: string, width: number) {
    if (domDescriptionMeasurement) return;
    if (!(width > 0)) return;
    setDescriptionWidths(prev => (typeof prev[id] === "number" && Math.abs(prev[id]! - width) < 0.5 ? prev : { ...prev, [id]: width }));
  }

  /** R120 r2：React Native 非 Web 端 onTextLayout 多行信号升级为需要展开；单行信号可能因折叠截断只报1行，不据此误清除。 */
  function markDescriptionNativeLines(id: string, event: any) {
    if (domDescriptionMeasurement) return;
    const lines = event?.nativeEvent?.lines;
    if (!Array.isArray(lines) || lines.length <= 1) return;
    setDescriptionMeasurements(prev => (prev[id]?.needsExpand === true ? prev : { ...prev, [id]: { needsExpand: true, source: "native-lines" } }));
  }

  /** R120 r2：统一判定某个无 detail 的说明是否需要独立展开入口。 */
  function descriptionNeedsToggleFor(description: string, id: string): boolean {
    const measured = descriptionMeasurements[id];
    if (domDescriptionMeasurement) return measured?.needsExpand === true;
    if (measured?.needsExpand === true) return true;
    return descriptionNeedsExpand(description, { compact, fontSize: sm, measuredWidth: descriptionWidths[id] });
  }

  function scrollDownOnePage() {
    const step = Math.max(1, effectiveViewport);
    const maxY = Math.max(0, contentHeight - effectiveViewport);
    const nextY = Math.min(maxY, scrollY + step);
    scrollRef.current?.scrollTo({ y: nextY, animated: true });
  }

  const row = (item: ChoiceItem) => {
    const { id, label, description } = item;
    const hasItemDetail = typeof item.detail === "string" && item.detail.trim().length > 0;
    // R120：有 detail 沿用原详情开关（展开时一并解除说明单行）；无 detail 的说明仅在含换行或真实/兜底宽度确认超单行时
    // 才提供独立「展开 ▸/收起 ▾」入口，短说明不出现多余按钮。
    const hasDescription = typeof description === "string" && description.length > 0;
    const needsDescriptionToggle = hasDescription && !hasItemDetail
      && descriptionNeedsToggleFor(description, id);
    const descriptionExpanded = hasItemDetail ? isItemDetailOpen(id) : (needsDescriptionToggle && isItemDescriptionOpen(id));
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
        <View style={{ flexDirection: "row", alignItems: "stretch", gap: 4 }}>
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
                  ref={(node: any) => { if (node) descriptionRefs.current[id] = node; else delete descriptionRefs.current[id]; }}
                  testID={`choice-description-${id}`}
                  numberOfLines={descriptionExpanded ? undefined : 1}
                  onLayout={e => markDescriptionWidth(id, e.nativeEvent.layout.width)}
                  onTextLayout={domDescriptionMeasurement ? undefined : e => markDescriptionNativeLines(id, e)}
                  style={{ color: c.foregroundMuted, fontSize: sm, lineHeight: smLineH, ...(descriptionExpanded ? LONG_TOKEN_TEXT_STYLE : null) }}
                >
                  {normalizeChoiceDescriptionNewlines(description ?? "")}
                </Text>
              ) : null}
            </View>
          </Pressable>
          {hasItemDetail
            ? detailToggle(id, "row", `choice-detail-toggle-${id}`)
            : (needsDescriptionToggle ? descriptionToggle(id, "row", `choice-description-toggle-${id}`) : null)}
        </View>
        {hasItemDetail ? itemDetailBlock(id, item.detail) : null}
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
              const hasItemDetail = typeof item?.detail === "string" && item.detail.trim().length > 0;
              return (
                <View key={id} style={{ flexShrink: 0 }}>
                  <View style={{ flexDirection: "row", alignItems: "stretch", gap: 4 }}>
                    <Text numberOfLines={expanded ? undefined : 1} style={{ flex: 1, minWidth: 0, color: c.foreground, fontSize: sm, lineHeight: smLineH }}>
                      {item?.label ?? labelOf(id)}
                    </Text>
                    {hasItemDetail ? detailToggle(id, "summary", `choice-detail-toggle-${id}`) : null}
                  </View>
                  {hasItemDetail ? itemDetailBlock(id, item!.detail) : null}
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

  // R74 快捷推荐条目（仅 text 模式）：紧凑推荐条目卡片——左侧主体展示 label+推荐标签+单行 description，
  // 点主体把 label 填入文字框；右侧同级独立「详情 ▸」只展开完整推荐理由，绝不覆盖输入框。
  const quickItems = isText && view.items.length > 0 ? (
    <View style={{ gap: 6, flexShrink: 0 }}>
      <Text style={{ color: c.foregroundMuted, fontSize: sm, lineHeight: smLineH }}>快捷推荐（点一下填入文字框）</Text>
      <View style={{ gap: 6 }}>
        {view.items.map(item => {
          const active = textValue === item.label;
          const disabled = !interactiveNow || busy;
          const hasItemDetail = typeof item.detail === "string" && item.detail.trim().length > 0;
          const hasDescription = typeof item.description === "string" && item.description.length > 0;
          const needsDescriptionToggle = hasDescription && !hasItemDetail
            && descriptionNeedsToggleFor(item.description!, item.id);
          const descriptionExpanded = hasItemDetail ? isItemDetailOpen(item.id) : (needsDescriptionToggle && isItemDescriptionOpen(item.id));
          return (
            <View key={item.id} style={{ flexShrink: 0 }}>
              <View style={{ flexDirection: "row", alignItems: "stretch", gap: 4 }}>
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
                      ref={(node: any) => { if (node) descriptionRefs.current[item.id] = node; else delete descriptionRefs.current[item.id]; }}
                      testID={`choice-description-${item.id}`}
                      numberOfLines={descriptionExpanded ? undefined : 1}
                      onLayout={e => markDescriptionWidth(item.id, e.nativeEvent.layout.width)}
                      onTextLayout={domDescriptionMeasurement ? undefined : e => markDescriptionNativeLines(item.id, e)}
                      style={{ color: c.foregroundMuted, fontSize: sm, lineHeight: smLineH, ...(descriptionExpanded ? LONG_TOKEN_TEXT_STYLE : null) }}
                    >
                      {normalizeChoiceDescriptionNewlines(item.description ?? "")}
                    </Text>
                  ) : null}
                </Pressable>
                {hasItemDetail
                  ? detailToggle(item.id, "quick", `choice-detail-toggle-${item.id}`)
                  : (needsDescriptionToggle ? descriptionToggle(item.id, "quick", `choice-description-toggle-${item.id}`) : null)}
              </View>
              {hasItemDetail ? itemDetailBlock(item.id, item.detail) : null}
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
  ) : null;

  const reviewableItems = view.items.filter(item => typeof item.detail === "string" && item.detail.trim().length > 0);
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

  return (
    <View
      ref={cardRootRef}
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
        {backgroundToggle}
      </View>

      {view.state !== "awaiting" && backgroundBlock ? <View style={{ flexShrink: 0 }}>{backgroundBlock}</View> : null}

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
          {reviewableItems.length > 0 ? (
            <View testID="choice-history-option-review" style={{ gap: 2, flexShrink: 0, marginTop: 4 }}>
              <Text style={{ color: c.foregroundMuted, fontSize: sm, lineHeight: smLineH }}>选项详情回看</Text>
              {reviewableItems.map(item => (
                <View key={item.id} style={{ flexShrink: 0 }}>
                  <View style={{ flexDirection: "row", alignItems: "stretch", gap: 4 }}>
                    <Text style={{ flex: 1, minWidth: 0, color: c.foreground, fontSize: sm, lineHeight: smLineH, paddingVertical: compact ? 10 : 4 }}>
                      {item.label}
                    </Text>
                    {detailToggle(item.id, "review", `choice-detail-toggle-${item.id}`)}
                  </View>
                  {itemDetailBlock(item.id, item.detail)}
                </View>
              ))}
            </View>
          ) : null}
        </View>
      ) : view.state === "send_failed" ? (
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
              {backgroundBlock}
              {quickItems}
              <TextInput
                accessibilityLabel="回答内容"
                multiline
                value={textValue}
                onChangeText={value => patchDraft(current => ({ ...current, text: String(value ?? "") }))}
                editable={interactiveNow && !busy}
                placeholder={view.notePlaceholder ?? "输入你的回答…"}
                placeholderTextColor={c.foregroundMuted}
                maxLength={4000}
                style={{
                  minHeight: compact ? 88 : 72,
                  maxHeight: 180,
                  color: c.foreground,
                  fontSize: base,
                  lineHeight: lineH,
                  borderWidth: 1,
                  borderColor: c.border,
                  borderRadius: 8,
                  paddingHorizontal: 10,
                  paddingVertical: compact ? 10 : 8,
                  textAlignVertical: "top",
                  backgroundColor: c.surface0,
                  opacity: interactiveNow && !busy ? 1 : 0.65,
                }}
              />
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
              {backgroundBlock ? <View style={{ paddingHorizontal: 8, paddingBottom: 6 }}>{backgroundBlock}</View> : null}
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
              <TextInput
                accessibilityLabel="补充说明"
                multiline
                value={noteValue}
                onChangeText={value => patchDraft(current => ({ ...current, note: String(value ?? "") }))}
                editable={interactiveNow && !busy}
                placeholder={view.notePlaceholder ?? "补充说明（可选）"}
                placeholderTextColor={c.foregroundMuted}
                maxLength={4000}
                style={{
                  minHeight: compact ? 60 : 52,
                  maxHeight: 120,
                  color: c.foreground,
                  fontSize: base,
                  lineHeight: lineH,
                  borderWidth: 1,
                  borderColor: c.border,
                  borderRadius: 8,
                  paddingHorizontal: 10,
                  paddingVertical: compact ? 8 : 6,
                  textAlignVertical: "top",
                  backgroundColor: c.surface0,
                  opacity: interactiveNow && !busy ? 1 : 0.65,
                }}
              />
            </View>
          ) : null}
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, flexShrink: 0 }}>
            {view.actions.map(a => {
              if (hideActionBar) return null;
              const submits = actionSubmitsSelections(a);
              const zeroDisabled = submits && (isSingle ? selected.size !== 1 : selected.size === 0);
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
                  accessibilityHint={zeroDisabled ? (isSingle ? "请选择一个选项后再提交" : "请至少勾选一项后再提交") : undefined}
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
      {error ? <Text style={{ color: c.statusDanger, fontSize: sm, lineHeight: smLineH, flexShrink: 0 }}>{error}</Text> : null}
    </View>
  );
}

/**
 * 多选/单选/文字问答卡片时间线渲染组件（通道 A，R48 派单 161 紧凑设计 + R50 三模式合一扩展）。
 * 桌面/手机严格按宿主传入的 `layout.compact` 区分，不靠窗口宽度自判；提交态经 useAgent 响应式读取
 * metadata 权威文档，时间线保留历史原卡并实时同步已提交/撤回/过期/归档状态。
 */
export function ChoiceCard({ agentId, item, theme, layout, host }: PluginTimelineItemProps<ChoiceTimelineData>) {
  const doc = useChoicesDoc(agentId);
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

  return (
    <ChoiceCardSurface
      agentId={agentId}
      hostId={hostId}
      view={view}
      interactive={view.state === "awaiting" && resolved}
      testID={`choice-card-${data.callId}`}
      theme={theme}
      layout={layout}
    />
  );
}
