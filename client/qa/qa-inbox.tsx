import { useEffect, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { ComposerPill, Icon, ScrollView, type PluginIconProps } from "@getpaseo/plugin/client/ui";
import {
  useAgent, type PluginComposerPillItemProps, type PluginComposerPillPopoverProps,
} from "@getpaseo/plugin/client";
import type { PluginTheme } from "@getpaseo/plugin";
import { QA_FOCUS_SCREEN_ID, QA_TOPICS_METADATA_KEY, parseQaDocStrict, type QaDoc } from "../../shared/qa-contract.ts";
import { deriveUnifiedQaInbox } from "./qa-model.ts";

function useQaDoc(agentId: string): { doc: QaDoc | null; rawPresent: boolean; metadata: Record<string, unknown> | undefined } {
  const metadata = useAgent(agentId, (agent: any) => agent?.metadata) as Record<string, unknown> | undefined;
  const raw = metadata?.[QA_TOPICS_METADATA_KEY];
  const rawPresent = raw !== undefined && raw !== null;
  const doc = useMemo(() => (raw === undefined || raw === null ? null : parseQaDocStrict(raw, agentId)), [raw, agentId]);
  return { doc, rawPresent, metadata };
}

function useQaNow(doc: QaDoc | null): number {
  const [now, setNow] = useState(() => Date.now());
  const earliest = doc?.review.earliestExpiresAt ?? null;
  const updatedAt = doc?.updatedAt ?? 0;
  useEffect(() => {
    setNow(Date.now());
    if (earliest === null) return undefined;
    const delay = earliest - Date.now();
    if (delay <= 0) return undefined;
    const timer = setTimeout(() => setNow(Date.now()), Math.min(delay + 10, 2_147_483_000));
    return () => clearTimeout(timer);
  }, [earliest, updatedAt]);
  return now;
}

function fontOf(theme: PluginTheme) {
  return {
    base: theme.fontSize?.base ?? 14,
    sm: theme.fontSize?.sm ?? 12,
    lineH: (theme.fontSize?.base ?? 14) + 6,
  };
}

/**
 * 顶栏问答胶囊（保留宿主注册槽位 choices-pending；仅复用官方 ComposerPill，零自绘外壳）。
 * 橙待选（任一 awaiting 有效）→ statusWarning「问答 · N」；仅蓝未读 → accent「问答 · N」；
 * R158：只要 activeCount === 0（无任何橙待选、无任何蓝未读）立即隐藏，即使仍有历史「已处理」也不常驻；
 * 无数据/归档/损坏 fail-closed 隐藏。历史「已处理（最近 10 条）」仍保留在面板右上角折叠回看。
 */
export function QaInboxPill({ agentId, openPopover, theme }: PluginComposerPillItemProps) {
  const { doc, metadata } = useQaDoc(agentId);
  const now = useQaNow(doc);
  const view = useMemo(() => deriveUnifiedQaInbox(metadata, agentId, doc, now), [metadata, agentId, doc, now]);
  const hasPending = view.active.some(entry => entry.pending);
  const activeCount = view.active.length;
  const color = hasPending ? theme.colors.statusWarning : theme.colors.accent;
  const icon = useMemo(() => {
    function QaInboxIcon({ size }: PluginIconProps) {
      return <Icon name="MessageSquareText" size={size} color={color} />;
    }
    return QaInboxIcon;
  }, [color]);
  if ((!doc && !metadata) || (doc && doc.archivedAt !== null)) return null;
  // R158：待确认与未读全部清零即自动消失；不再因仅剩已处理历史而常驻灰色「问答」胶囊。
  if (activeCount === 0) return null;
  const label = `问答 · ${activeCount}`;
  return (
    <ComposerPill
      icon={icon}
      title={label}
      label={label}
      onPress={() => openPopover(props => <QaInboxPanel {...props} agentId={agentId} />)}
    />
  );
}

/**
 * 单一极简列表（无 Q/A 分区、无内部 ID/角标、无外层卡片）：每条一行 = 轻状态点 + 简短标题。
 * 点击条目经官方 openScreen({ screenId:"session-workbench-qa-focus", params:{ agentId, topicId } }) 打开全屏专注页。
 * 右上角「已处理（最近 10 条）」默认收起，可展开回看。
 */
export function QaInboxPanel({ agentId, theme, layout, close, openScreen }: PluginComposerPillPopoverProps) {
  const { doc, metadata } = useQaDoc(agentId);
  const now = useQaNow(doc);
  const view = useMemo(() => deriveUnifiedQaInbox(metadata, agentId, doc, now), [metadata, agentId, doc, now]);
  const [processedOpen, setProcessedOpen] = useState(false);
  const c = theme.colors;
  const { base, sm, lineH } = fontOf(theme);
  const compact = Boolean((layout as any)?.compact);
  const open = (topicId: string) => {
    try { close?.(); } catch { /* ignore */ }
    openScreen({ screenId: QA_FOCUS_SCREEN_ID, params: { agentId, topicId } });
  };
  if (!doc && !metadata) {
    return (
      <View testID="qa-inbox-root" style={{ width: "100%", padding: compact ? 16 : 12 }}>
        <Text style={{ color: c.foregroundMuted, fontSize: base, lineHeight: lineH }}>问答暂不可用</Text>
      </View>
    );
  }
  return (
    <View testID="qa-inbox-root" style={{ width: "100%", maxWidth: 460, alignSelf: "center", backgroundColor: c.surface0, paddingHorizontal: compact ? 12 : 8, paddingTop: 8, paddingBottom: 8 }}>
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingHorizontal: 6, paddingBottom: 4, gap: 8 }}>
        <Text style={{ color: c.foregroundMuted, fontSize: sm, lineHeight: sm + 4 }}>问答</Text>
        <Pressable
          testID="qa-inbox-processed-toggle"
          accessibilityRole="button"
          accessibilityLabel={`已处理（最近 10 条）${processedOpen ? "，已展开" : "，已收起"}`}
          accessibilityState={{ expanded: processedOpen }}
          onPress={() => setProcessedOpen(open => !open)}
          style={{ minHeight: 32, paddingVertical: 4, paddingHorizontal: 4, justifyContent: "center" }}
        >
          <Text style={{ color: c.foregroundMuted, fontSize: sm, lineHeight: sm + 4 }}>已处理（最近 10 条）</Text>
        </Pressable>
      </View>
      <ScrollView style={{ maxHeight: compact ? 420 : 380 }} contentContainerStyle={{ gap: 2 }}>
        {view.active.length === 0 ? (
          <Text style={{ color: c.foregroundMuted, fontSize: sm, lineHeight: sm + 4, paddingHorizontal: 8, paddingVertical: 10 }}>暂无待处理</Text>
        ) : view.active.map(item => (
          <Pressable
            key={item.id}
            testID={`qa-inbox-row-${item.id}`}
            accessibilityRole="button"
            accessibilityLabel={item.title}
            onPress={() => open(item.id)}
            style={({ pressed }) => ({
              minHeight: compact ? 44 : 38, flexDirection: "row", alignItems: "center", gap: 10,
              paddingHorizontal: 8, paddingVertical: compact ? 10 : 8, borderRadius: 8,
              backgroundColor: pressed ? c.surface1 : "transparent",
            })}
          >
            <View testID={`qa-inbox-row-${item.id}-dot`} style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: item.pending ? c.statusWarning : c.accent, flexShrink: 0 }} />
            <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: c.foreground, fontSize: base, lineHeight: lineH }}>{item.title}</Text>
          </Pressable>
        ))}
        {processedOpen && view.processed.length > 0 ? (
          <View style={{ marginTop: 4, paddingTop: 4, borderTopWidth: 1, borderTopColor: c.border }}>
            {view.processed.map(topic => (
              <Pressable
                key={topic.topicId}
                testID={`qa-inbox-row-${topic.topicId}`}
                accessibilityRole="button"
                accessibilityLabel={topic.title}
                onPress={() => open(topic.topicId)}
                style={({ pressed }) => ({
                  minHeight: compact ? 44 : 38, flexDirection: "row", alignItems: "center",
                  paddingHorizontal: 8, paddingLeft: 25, paddingVertical: compact ? 10 : 8, borderRadius: 8,
                  backgroundColor: pressed ? c.surface1 : "transparent",
                })}
              >
                <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: c.foregroundMuted, fontSize: sm, lineHeight: sm + 6 }}>{topic.title}</Text>
              </Pressable>
            ))}
          </View>
        ) : null}
      </ScrollView>
    </View>
  );
}
