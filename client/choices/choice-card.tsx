import { useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import { useRpc, type PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { choicesRpc, SELECT_ALL_THRESHOLD, type ChoiceCardInput } from "../../shared/choices.ts";
import { formatDisplayError } from "../../shared/sanitize.ts";
import { deriveRenderView, useChoicesDoc } from "./choices-view.ts";

/** transformer 产出的插件条目数据（提交态由 useAgent 响应式读取，不烘焙于此）。 */
export interface ChoiceTimelineData {
  inputKey: string;
  input: ChoiceCardInput;
  callId: string;
}

/**
 * 多选卡片时间线渲染组件（通道 A）。内联时间线条目，非弹层/底抽屉，不受 440/80% 裁切约束。
 * 所有文案纯文本渲染（不走 Markdown，防注入）；UI 令牌取自宿主主题，不自造颜色。
 * 状态：awaiting 可交互；submitted 只读回显；expired/archived 只读提示；send_failed 可重试。
 */
export function ChoiceCard({ agentId, item, theme }: PluginTimelineItemProps<ChoiceTimelineData>) {
  const doc = useChoicesDoc(agentId);
  const call = useRpc(choicesRpc);
  const data = item.data;
  const { view, resolved } = deriveRenderView(doc, data.inputKey, data.input, Date.now());
  const [selected, setSelected] = useState<Set<string>>(() => new Set(data.input.items.filter(i => i.defaultChecked).map(i => i.id)));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const operating = useRef(false);
  const c = theme.colors;
  const base = theme.fontSize?.base ?? 14;
  const sm = theme.fontSize?.sm ?? 12;
  const interactive = view.state === "awaiting" && resolved;
  const labelOf = (id: string) => view.items.find(i => i.id === id)?.label ?? id;
  const actionLabelOf = (id: string) => view.actions.find(a => a.id === id)?.label ?? id;

  async function doSubmit(actionId: string, submitsSelections: boolean, ids?: string[]) {
    if (operating.current || !resolved) return;
    operating.current = true; setBusy(true); setError(null);
    try {
      await call({ agentId, action: "submit", cardId: view.cardId, actionId, selectedIds: submitsSelections ? (ids ?? [...selected]) : [] });
    } catch (e) { setError(formatDisplayError(e)); }
    finally { operating.current = false; setBusy(false); }
  }

  function toggle(id: string) {
    setSelected(prev => { const next = new Set(prev); if (next.has(id)) next.delete(id); else next.add(id); return next; });
  }

  const row = (id: string, label: string, description?: string) => {
    const checked = selected.has(id);
    return (
      <Pressable key={id} accessibilityRole="checkbox" accessibilityLabel={label} accessibilityState={{ checked }}
        disabled={!interactive} onPress={() => toggle(id)}
        style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingVertical: 8, paddingHorizontal: 8, minHeight: 44, borderRadius: 8, backgroundColor: checked ? c.surface2 : "transparent", opacity: interactive ? 1 : 0.7 }}>
        <Icon name={checked ? "CheckSquare" : "Square"} size={18} color={checked ? c.accent : c.foregroundMuted} />
        <View style={{ flexShrink: 1 }}>
          <Text style={{ color: c.foreground, fontSize: base }}>{label}</Text>
          {description ? <Text style={{ color: c.foregroundMuted, fontSize: sm }}>{description}</Text> : null}
        </View>
      </Pressable>
    );
  };

  // 分组渲染：有 groups 时按组归类，组标题 flexShrink:0；无分组平铺。
  const body = view.groups.length > 0
    ? view.groups.map(g => (
        <View key={g.id} style={{ gap: 2 }}>
          <Text style={{ color: c.foregroundMuted, fontSize: sm, fontWeight: "600", paddingHorizontal: 8, paddingTop: 6 }}>{g.label}</Text>
          {view.items.filter(i => i.groupId === g.id).map(i => row(i.id, i.label, i.description))}
        </View>
      ))
    : view.items.map(i => row(i.id, i.label, i.description));
  const ungrouped = view.groups.length > 0 ? view.items.filter(i => !i.groupId || !view.groups.some(g => g.id === i.groupId)) : [];

  const statusBadge = (text: string, color: string) => (
    <Text style={{ color, fontSize: sm, fontWeight: "600" }}>{text}</Text>
  );

  return (
    <View testID={`choice-card-${data.callId}`} style={{ gap: 8, padding: 12, borderRadius: 12, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface1 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexShrink: 0 }}>
        <Icon name="ListChecks" size={18} color={c.accent} />
        <Text style={{ color: c.foreground, fontSize: base, fontWeight: "600", flexShrink: 1 }}>{view.title}</Text>
        {view.state === "submitted" ? statusBadge("已提交", c.statusSuccess) : null}
        {view.state === "expired" ? statusBadge("已过期", c.statusWarning) : null}
        {view.state === "archived" ? statusBadge("会话已归档", c.foregroundMuted) : null}
        {view.state === "send_failed" ? statusBadge("发送失败", c.statusDanger) : null}
      </View>
      {view.hint ? <Text style={{ color: c.foregroundMuted, fontSize: sm, flexShrink: 0 }}>{view.hint}</Text> : null}

      {view.state === "submitted" && view.submission ? (
        <View style={{ gap: 4, flexShrink: 0 }}>
          <Text style={{ color: c.foreground, fontSize: sm }}>所点动作：{actionLabelOf(view.submission.action)}</Text>
          <Text style={{ color: c.foreground, fontSize: sm }}>所选条目：{view.submission.selectedIds.length ? view.submission.selectedIds.map(labelOf).join("、") : "（无）"}</Text>
          <Text style={{ color: c.foregroundMuted, fontSize: sm }}>提交时间：{new Date(view.submission.submittedAt).toLocaleString()}</Text>
        </View>
      ) : view.state === "expired" || view.state === "archived" ? (
        <Text style={{ color: c.foregroundMuted, fontSize: sm, flexShrink: 0 }}>
          {view.state === "expired" ? "卡片已过期，请在对话中重新选择。" : "会话已归档，卡片不可再提交。"}
        </Text>
      ) : (
        <>
          {interactive && view.items.length > SELECT_ALL_THRESHOLD ? (
            <View style={{ flexDirection: "row", gap: 8, flexShrink: 0 }}>
              <Pressable accessibilityRole="button" accessibilityLabel="全选" onPress={() => setSelected(new Set(view.items.map(i => i.id)))}
                style={{ paddingVertical: 4, paddingHorizontal: 10, borderRadius: 6, backgroundColor: c.surface2 }}>
                <Text style={{ color: c.foreground, fontSize: sm }}>全选</Text>
              </Pressable>
              <Pressable accessibilityRole="button" accessibilityLabel="全不选" onPress={() => setSelected(new Set())}
                style={{ paddingVertical: 4, paddingHorizontal: 10, borderRadius: 6, backgroundColor: c.surface2 }}>
                <Text style={{ color: c.foreground, fontSize: sm }}>全不选</Text>
              </Pressable>
            </View>
          ) : null}
          <ScrollView testID={`choice-scroll-${data.callId}`} style={{ maxHeight: 280, flexShrink: 1, minHeight: 0 }} contentContainerStyle={{ gap: 2, paddingBottom: 4 }}>
            {body}
            {ungrouped.map(i => row(i.id, i.label, i.description))}
          </ScrollView>
          {view.state === "send_failed" ? (
            <Text style={{ color: c.statusDanger, fontSize: sm, flexShrink: 0 }}>选择已记录，但通知发送失败，请重试。</Text>
          ) : null}
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, flexShrink: 0 }}>
            {view.state === "send_failed" ? (
              <Pressable accessibilityRole="button" accessibilityLabel="重试发送" disabled={busy}
                onPress={() => view.submission && doSubmit(view.submission.action, true, view.submission.selectedIds)}
                style={{ paddingVertical: 8, paddingHorizontal: 14, borderRadius: 8, backgroundColor: c.accent, opacity: busy ? 0.5 : 1, minHeight: 40, justifyContent: "center" }}>
                <Text style={{ color: c.accentForeground, fontSize: base }}>重试发送</Text>
              </Pressable>
            ) : view.actions.map(a => {
              const submits = a.submitsSelections === true;
              const disabled = !interactive || busy || (submits && selected.size === 0);
              const bg = a.kind === "primary" ? c.accent : a.kind === "danger" ? c.statusDanger : c.surface2;
              const fg = a.kind === "primary" ? c.accentForeground : a.kind === "danger" ? c.accentForeground : c.foreground;
              return (
                <Pressable key={a.id} accessibilityRole="button" accessibilityLabel={a.label} disabled={disabled}
                  onPress={() => doSubmit(a.id, submits)}
                  style={{ paddingVertical: 8, paddingHorizontal: 14, borderRadius: 8, backgroundColor: bg, opacity: disabled ? 0.5 : 1, minHeight: 40, justifyContent: "center" }}>
                  <Text style={{ color: fg, fontSize: base }}>{a.label}</Text>
                </Pressable>
              );
            })}
          </View>
          {interactive && view.actions.some(a => a.submitsSelections === true) && selected.size === 0 ? (
            <Text style={{ color: c.foregroundMuted, fontSize: sm, flexShrink: 0 }}>请至少勾选一项后再提交。</Text>
          ) : null}
        </>
      )}
      {error ? <Text style={{ color: c.statusDanger, fontSize: sm, flexShrink: 0 }}>{error}</Text> : null}
    </View>
  );
}
