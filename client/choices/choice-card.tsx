import { useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import { useRpc, type PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { choicesRpc, SELECT_ALL_THRESHOLD, type ChoiceCardInput, type ChoiceSubmission } from "../../shared/choices.ts";
import { formatDisplayError } from "../../shared/sanitize.ts";
import { deriveRenderView, useChoicesDoc } from "./choices-view.ts";

/** transformer 产出的插件条目数据（提交态由 useAgent 响应式读取，不烘焙于此）。 */
export interface ChoiceTimelineData {
  inputKey: string;
  input: ChoiceCardInput;
  callId: string;
}

const SUMMARY_COLLAPSE_LIMIT = 3;
const MIN_BUTTON_WIDTH = 84;

function formatTimeHM(ms: number): string {
  const d = new Date(ms);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

/**
 * 多选卡片时间线渲染组件（通道 A，派单 161 紧凑简洁设计）。
 * 桌面/手机严格按宿主传入的 `layout.compact` 区分，不靠窗口宽度自判：
 * - 头部合并为一行：左侧标题（最多两行、无装饰图标），右侧「已选 X/Y」+ 超阈值文字按钮「全选/清空」；
 * - 条目行：桌面 32 / 手机 40、行距 0、16px 实心主题勾/灰色描边勾选框与首行居中对齐；已选行不铺灰底；
 * - 列表最大高度桌面 304 / 手机 300（底部露出半行提示可滚），不足不留空白；
 * - 提交后收成摘要（动作 · N 项 · HH:mm + 最多 3 行可展开）；发送失败保留摘要 + 红色「发送失败」+「重试」；
 * - 所有文案纯文本渲染（不走 Markdown，防注入），全部颜色取自宿主主题。
 */
export function ChoiceCard({ agentId, item, theme, layout }: PluginTimelineItemProps<ChoiceTimelineData>) {
  const doc = useChoicesDoc(agentId);
  const call = useRpc(choicesRpc);
  const data = item.data;
  const { view, resolved } = deriveRenderView(doc, data.inputKey, data.input, Date.now());
  const [selected, setSelected] = useState<Set<string>>(() => new Set(data.input.items.filter(i => i.defaultChecked).map(i => i.id)));
  const [busyActionId, setBusyActionId] = useState<string | null>(null);
  const [lockedWidths, setLockedWidths] = useState<Record<string, number>>({});
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [hoveredRowId, setHoveredRowId] = useState<string | null>(null);
  const [focusedRowId, setFocusedRowId] = useState<string | null>(null);
  const [hoveredBtnId, setHoveredBtnId] = useState<string | null>(null);
  const [focusedBtnId, setFocusedBtnId] = useState<string | null>(null);
  const operating = useRef(false);

  const compact = Boolean(layout?.compact);
  const c = theme.colors;
  const base = theme.fontSize?.base ?? 14;
  const sm = theme.fontSize?.sm ?? 12;
  const lineH = base + 6;
  const smLineH = sm + 4;
  const btnLineH = base + 4;
  const busy = busyActionId !== null;
  const interactive = view.state === "awaiting" && resolved;
  const allSelected = view.items.length > 0 && view.items.every(i => selected.has(i.id));
  const labelOf = (id: string) => view.items.find(i => i.id === id)?.label ?? id;
  const actionLabelOf = (id: string) => view.actions.find(a => a.id === id)?.label ?? id;

  async function doSubmit(actionId: string, submitsSelections: boolean, ids?: string[], busyKey = actionId) {
    if (operating.current || !resolved) return;
    operating.current = true;
    setBusyActionId(busyKey);
    setError(null);
    try {
      await call({
        agentId,
        action: "submit",
        cardId: view.cardId,
        actionId,
        selectedIds: submitsSelections ? (ids ?? [...selected]) : [],
      });
    } catch (e) {
      setError(formatDisplayError(e));
    } finally {
      operating.current = false;
      setBusyActionId(null);
    }
  }

  function toggle(id: string) {
    setSelected(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function rememberWidth(key: string, width: number) {
    if (!(width > 0)) return;
    setLockedWidths(prev => (prev[key] && prev[key] >= width ? prev : { ...prev, [key]: Math.ceil(width) }));
  }

  const row = (id: string, label: string, description?: string) => {
    const checked = selected.has(id);
    const hasDesc = Boolean(description);
    const isHovered = !compact && interactive && !busy && hoveredRowId === id;
    const isFocused = interactive && !busy && focusedRowId === id;
    const padV = hasDesc ? 5 : (compact ? 9 : 5);
    const minH = hasDesc ? (compact ? 40 : undefined) : (compact ? 40 : 32);
    const boxMarginTop = Math.max(0, Math.floor((lineH - 16) / 2));

    return (
      <Pressable
        key={id}
        accessibilityRole="checkbox"
        accessibilityLabel={label}
        accessibilityState={{ checked }}
        disabled={!interactive || busy}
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
          backgroundColor: isHovered || isFocused || (interactive && !busy && pressed) ? c.surface2 : "transparent",
          opacity: interactive && !busy ? 1 : 0.65,
        })}
      >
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
        <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
          <Text style={{ color: c.foreground, fontSize: base, lineHeight: lineH }}>{label}</Text>
          {description ? <Text style={{ color: c.foregroundMuted, fontSize: sm, lineHeight: smLineH }}>{description}</Text> : null}
        </View>
      </Pressable>
    );
  };

  const renderSelectedSummary = (sub: Pick<ChoiceSubmission, "action" | "selectedIds" | "submittedAt">, includeTime: boolean) => {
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
  const retryBusy = busyActionId === "__retry__";

  return (
    <View
      testID={`choice-card-${data.callId}`}
      style={{ gap: 8, padding: 12, borderRadius: 12, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface1 }}
    >
      {/* 头部区块：标题 + 右侧状态/计数与全选，紧跟 hint（间距 2）。 */}
      <View style={{ gap: 2, flexShrink: 0 }}>
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
          <Text numberOfLines={2} style={{ color: c.foreground, fontSize: base, lineHeight: lineH, fontWeight: "600", flex: 1, minWidth: 0 }}>
            {view.title}
          </Text>
          {view.state === "awaiting" ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexShrink: 0 }}>
              <Text style={{ color: c.foregroundMuted, fontSize: sm, lineHeight: smLineH }}>
                {`已选 ${selected.size}/${view.items.length}`}
              </Text>
              {interactive && view.items.length > SELECT_ALL_THRESHOLD ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={toggleAllLabel}
                  disabled={busy}
                  onPress={() => setSelected(allSelected ? new Set() : new Set(view.items.map(i => i.id)))}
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
          ) : view.state === "submitted" ? (
            <Text style={{ color: c.statusSuccess, fontSize: sm, lineHeight: smLineH, fontWeight: "600", flexShrink: 0 }}>已提交</Text>
          ) : view.state === "expired" ? (
            <Text style={{ color: c.statusWarning, fontSize: sm, lineHeight: smLineH, fontWeight: "600", flexShrink: 0 }}>已过期</Text>
          ) : view.state === "archived" ? (
            <Text style={{ color: c.foregroundMuted, fontSize: sm, lineHeight: smLineH, fontWeight: "600", flexShrink: 0 }}>会话已归档</Text>
          ) : null}
        </View>
        {view.state === "awaiting" && view.hint ? (
          <Text style={{ color: c.foregroundMuted, fontSize: sm, lineHeight: smLineH }}>{view.hint}</Text>
        ) : null}
      </View>

      {view.state === "submitted" && view.submission ? (
        renderSelectedSummary(view.submission, true)
      ) : view.state === "expired" || view.state === "archived" ? (
        <Text style={{ color: c.foregroundMuted, fontSize: sm, lineHeight: smLineH, flexShrink: 0 }}>
          {view.state === "expired" ? "卡片已过期，请在对话中重新选择。" : "会话已归档，卡片不可再提交。"}
        </Text>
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
              style={{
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
              }}
            >
              <Text style={{ color: c.accentForeground, fontSize: base, lineHeight: btnLineH, fontWeight: "500" }}>
                {retryBusy ? "发送中…" : "重试"}
              </Text>
            </Pressable>
          </View>
        </>
      ) : (
        <>
          <ScrollView
            testID={`choice-scroll-${data.callId}`}
            style={{ maxHeight: compact ? 300 : 304, marginHorizontal: -8, flexGrow: 0, flexShrink: 1, minHeight: 0 }}
            contentContainerStyle={{ gap: 0 }}
          >
            {body}
            {ungrouped.length > 0 ? (
              <View style={{ paddingTop: 8 }}>{ungrouped.map(i => row(i.id, i.label, i.description))}</View>
            ) : null}
          </ScrollView>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, flexShrink: 0 }}>
            {view.actions.map(a => {
              const submits = a.submitsSelections === true;
              const zeroDisabled = submits && selected.size === 0;
              const disabled = !interactive || busy || zeroDisabled;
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
                  accessibilityHint={zeroDisabled ? "请至少勾选一项后再提交" : undefined}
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
