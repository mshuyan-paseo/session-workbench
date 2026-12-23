import { useEffect, useReducer, useRef, useState } from "react";
import { Pressable, Text, View, type ScrollView as NativeScrollView } from "react-native";
import { Icon, ScrollView, TextInput } from "@getpaseo/plugin/client/ui";
import { useRpc, type PluginTimelineItemProps } from "@getpaseo/plugin/client";
import type { PluginTheme } from "@getpaseo/plugin";
import { choicesRpc, SELECT_ALL_THRESHOLD, type ChoiceCardInput, type ChoiceCardView, type ChoiceSubmission } from "../../shared/choices.ts";
import { formatDisplayError } from "../../shared/sanitize.ts";
import { deriveRenderView, useChoicesDoc } from "./choices-view.ts";
import { choiceDraftKey, clearChoiceDraft, defaultChoiceDraft, pruneChoiceDrafts, setChoiceDraft, useChoiceDraft, type ChoiceDraft } from "./draft-store.ts";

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

export interface ChoiceCardSurfaceProps {
  agentId: string;
  hostId: string;
  view: ChoiceCardView;
  interactive: boolean;
  testID: string;
  theme: PluginTheme;
  layout: { compact?: boolean };
  /** 提交成功（RPC 已落盘 submission，含 sendFailed）后通知弹层移出该卡/切下一张/全部关闭。 */
  onSubmitted?: (cardId: string) => void;
}

/**
 * R50 单一卡片三模式合一渲染面（时间线历史卡与顶栏待确认弹层共用同一实现）：
 * - multi：既有紧凑多选清单（分组/默认勾选/全选/长列表滚动/提交摘要全部保留）；
 * - single：互斥单选圆点，最多保留 1 项；
 * - text：纯文字问答，items 为 0–8 个快捷推荐（点击填文案），actions 默认「提交回答」；
 * - 三模式支持 allowNote/notePlaceholder（text 默认强制输入框；noteRequired 默认 true）；
 * - 未提交草稿存客户端运行时内存 Map（按 hostId:agentId:cardId），提交成功/撤回/过期/归档才清理。
 */
export function ChoiceCardSurface({ agentId, hostId, view, interactive, testID, theme, layout, onSubmitted }: ChoiceCardSurfaceProps) {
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
  const [hoveredRowId, setHoveredRowId] = useState<string | null>(null);
  const [focusedRowId, setFocusedRowId] = useState<string | null>(null);
  const [hoveredBtnId, setHoveredBtnId] = useState<string | null>(null);
  const [focusedBtnId, setFocusedBtnId] = useState<string | null>(null);
  const operating = useRef(false);
  const scrollRef = useRef<NativeScrollView | null>(null);

  const compact = Boolean(layout?.compact);
  const c = theme.colors;
  const base = theme.fontSize?.base ?? 14;
  const sm = theme.fontSize?.sm ?? 12;
  const lineH = base + 6;
  const smLineH = sm + 4;
  const btnLineH = base + 4;
  const busy = busyActionId !== null;
  const selected = new Set(draft.selectedIds);
  const interactiveNow = interactive && view.state === "awaiting";
  const allSelected = view.items.length > 0 && view.items.every(i => selected.has(i.id));
  const labelOf = (id: string) => view.items.find(i => i.id === id)?.label ?? id;
  const actionLabelOf = (id: string) => view.actions.find(a => a.id === id)?.label ?? id;
  const textValue = draft.text;
  const textTrimmed = textValue.trim();
  const noteValue = draft.note;

  const patchDraft = (updater: (current: ChoiceDraft) => ChoiceDraft) => setChoiceDraft(draftKey, updater(draft));

  useEffect(() => {
    if (rawStoredDraft && rawStoredDraft.signature !== signature) clearChoiceDraft(draftKey);
  }, [rawStoredDraft, signature, draftKey]);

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
      await call(payload as Parameters<typeof call>[0]);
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

  function scrollDownOnePage() {
    const step = Math.max(1, effectiveViewport);
    const maxY = Math.max(0, contentHeight - effectiveViewport);
    const nextY = Math.min(maxY, scrollY + step);
    scrollRef.current?.scrollTo({ y: nextY, animated: true });
  }

  const row = (id: string, label: string, description?: string) => {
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
      <Pressable
        key={id}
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
          <Text
            onLayout={e => markTitleHeight(id, e.nativeEvent.layout.height)}
            style={{ color: c.foreground, fontSize: base, lineHeight: lineH }}
          >
            {label}
          </Text>
          {description ? <Text style={{ color: c.foregroundMuted, fontSize: sm, lineHeight: smLineH }}>{description}</Text> : null}
        </View>
      </Pressable>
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
            {visibleIds.map(id => (
              <Text key={id} numberOfLines={expanded ? undefined : 1} style={{ color: c.foreground, fontSize: sm, lineHeight: smLineH }}>
                {labelOf(id)}
              </Text>
            ))}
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

  // 快捷推荐答案（仅 text 模式）：点一下直接把文案填入文字框。
  const quickItems = isText && view.items.length > 0 ? (
    <View style={{ gap: 6, flexShrink: 0 }}>
      <Text style={{ color: c.foregroundMuted, fontSize: sm, lineHeight: smLineH }}>快捷推荐（点一下填入文字框）</Text>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
        {view.items.map(item => {
          const active = textValue === item.label;
          const disabled = !interactiveNow || busy;
          return (
            <Pressable
              key={item.id}
              testID={`choice-quick-${item.id}`}
              accessibilityRole="button"
              accessibilityLabel={item.label}
              disabled={disabled}
              onPress={() => patchDraft(current => ({ ...current, text: item.label }))}
              style={({ pressed }) => ({
                minHeight: compact ? 40 : 32,
                paddingVertical: compact ? 8 : 5,
                paddingHorizontal: 12,
                borderRadius: 16,
                borderWidth: 1,
                borderColor: active ? c.accent : c.border,
                backgroundColor: active ? c.surface2 : (pressed ? c.surface2 : "transparent"),
                justifyContent: "center",
                alignItems: "center",
                opacity: disabled ? 0.55 : 1,
              })}
            >
              <Text style={{ color: active ? c.foreground : c.foregroundMuted, fontSize: base, lineHeight: btnLineH }}>{item.label}</Text>
            </Pressable>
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
          {view.items.filter(i => i.groupId === g.id).map(i => row(i.id, i.label, i.description))}
        </View>
      ))
    : view.items.map(i => row(i.id, i.label, i.description));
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

  return (
    <View
      testID={testID}
      style={{ gap: 8, padding: 12, borderRadius: 12, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface1 }}
    >
      {/* 头部区块：标题 + 右侧状态/计数与全选，紧跟 hint（间距 2）。 */}
      <View style={{ gap: 2, flexShrink: 0 }}>
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
          <Text numberOfLines={2} style={{ color: c.foreground, fontSize: base, lineHeight: lineH, fontWeight: "600", flex: 1, minWidth: 0 }}>
            {view.title}
          </Text>
          {awaitingHeader ?? (
            view.state === "submitted" ? (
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

      {view.state === "submitted" && view.submission ? (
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
          <View style={{ gap: 8, flexShrink: 1, minHeight: 0 }}>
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
          </View>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, flexShrink: 0 }}>
            {view.actions.map(a => {
              const submits = a.submitsSelections === true;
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
                <View style={{ paddingTop: 8 }}>{ungrouped.map(i => row(i.id, i.label, i.description))}</View>
              ) : null}
            </ScrollView>
            {needsScroll ? (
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
            ) : null}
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
              const submits = a.submitsSelections === true;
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

  // 提交成功（含发送失败已记录）/撤回/过期/归档：清理该卡草稿；TTL 到点自动重渲染显示已过期。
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
