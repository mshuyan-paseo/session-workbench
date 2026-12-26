import { useMemo } from "react";
import { Pressable, Text, View } from "react-native";
import { useAgent, type PluginChatFooterItemProps } from "@getpaseo/plugin/client";
import { QA_FOCUS_SCREEN_ID, QA_TOPICS_METADATA_KEY, parseQaDocStrict, type QaDoc } from "../../shared/qa-contract.ts";
import { deriveQaInboxView } from "./qa-model.ts";
import { clearQaReturnNotice, useQaReturnNotice } from "./qa-return-notice.ts";

/**
 * 主会话底部轻提示（官方 addChatFooterItem）：专注页操作成功自动返回后若仍有未处理条，
 * 显示「还有 N 条待查看 · 看下一条」；点击打开下一条当前有效事项（跳过已处理/失效，橙优先），
 * 不弹模态、不打断输入；无剩余或用户忽略即消失。
 */
export function QaReturnNoticeFooter({ agentId, host, theme, layout, openScreen }: PluginChatFooterItemProps) {
  const hostId = (host as { id?: string } | undefined)?.id ?? "web";
  const notice = useQaReturnNotice(hostId, agentId);
  const raw = useAgent(agentId, (agent: any) => agent?.metadata?.[QA_TOPICS_METADATA_KEY]) as unknown;
  const doc = useMemo<QaDoc | null>(() => (raw === undefined || raw === null ? null : parseQaDocStrict(raw, agentId)), [raw, agentId]);
  const now = Date.now();
  const view = useMemo(() => deriveQaInboxView(doc, now + 1), [doc, now]);
  if (!notice || !doc || doc.archivedAt !== null) return null;
  const actionable = view.active.filter(entry => entry.pending || entry.topic.unreadAssistant);
  if (actionable.length === 0) return null;
  const next = actionable[0]!.topic;
  const c = theme.colors;
  const base = theme.fontSize?.base ?? 14;
  const sm = theme.fontSize?.sm ?? 12;
  const compact = Boolean((layout as any)?.compact);
  return (
    <View
      testID="qa-return-notice"
      style={{
        flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 6,
        paddingVertical: compact ? 6 : 4, paddingHorizontal: 10, minHeight: compact ? 44 : 36,
      }}
    >
      <Pressable
        testID="qa-return-notice-next"
        accessibilityRole="button"
        accessibilityLabel={`还有 ${actionable.length} 条待查看 · 看下一条`}
        onPress={() => openScreen({ screenId: QA_FOCUS_SCREEN_ID, params: { agentId, topicId: next.topicId } })}
        style={({ pressed }) => ({
          minHeight: compact ? 40 : 32, paddingVertical: 6, paddingHorizontal: 10, borderRadius: 8,
          backgroundColor: pressed ? c.surface1 : "transparent", justifyContent: "center", alignItems: "center",
        })}
      >
        {/* 深色主题 accent 为深绿，作为小字在 surface0 上对比度不足；轻提示正文统一取高对比 foreground，仅靠紧凑单行呈现克制感。 */}
        <Text style={{ color: c.foreground, fontSize: sm, lineHeight: sm + 5, fontWeight: "500" }}>
          {`还有 ${actionable.length} 条待查看 · 看下一条`}
        </Text>
      </Pressable>
      <Pressable
        testID="qa-return-notice-dismiss"
        accessibilityRole="button"
        accessibilityLabel="忽略提示"
        onPress={() => clearQaReturnNotice(hostId, agentId)}
        style={{ minWidth: compact ? 40 : 28, minHeight: compact ? 40 : 28, justifyContent: "center", alignItems: "center", borderRadius: 8 }}
      >
        <Text style={{ color: c.foregroundMuted, fontSize: base, lineHeight: base + 4 }}>×</Text>
      </Pressable>
    </View>
  );
}
