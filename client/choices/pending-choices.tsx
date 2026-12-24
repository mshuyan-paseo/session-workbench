import { useEffect, useReducer, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import {
  useAgent,
  type PluginClientContext,
  type PluginComposerPillItemProps,
  type PluginComposerPillPopoverProps,
} from "@getpaseo/plugin/client";
import {
  CHOICES_METADATA_KEY, choicesDocSchema, deriveChoiceCardView, summarizePendingChoices,
  type ChoiceCardView, type ChoicesDoc, type PendingChoicesSummary,
} from "../../shared/choices.ts";
import { ChoiceCardSurface } from "./choice-card.tsx";
import { pruneChoiceDrafts } from "./draft-store.ts";

const TIMER_MAX_MS = 2_147_483_000;
/** R74：弹层/底抽屉内待确认列表的可见高度上限；同一预算传给展开卡片，保证底部操作栏始终吸底可见。 */
const DESKTOP_LIST_MAX_HEIGHT = 480;
const MOBILE_LIST_MAX_HEIGHT = 560;

export interface PendingChoiceState {
  doc: ChoicesDoc | null;
  summary: PendingChoicesSummary;
  pendingViews: ChoiceCardView[];
}

/**
 * R50 待确认唯一响应式读取：经官方 useAgent 读取 agent.metadata[CHOICES_METADATA_KEY]，
 * 由共享 summarizePendingChoices(raw, now) 实时计算待确认数/最早到期，并在最早到期时刻
 * 定时重渲染让胶囊/弹层自动退场；同时清理已提交/撤回/过期/归档卡的本地内存草稿。
 */
export function usePendingChoiceState(agentId: string, hostId: string): PendingChoiceState {
  const metadata = useAgent(agentId, agent => agent.metadata);
  const raw = metadata?.[CHOICES_METADATA_KEY];
  const [, forceRender] = useReducer((count: number) => count + 1, 0);
  const now = Date.now();
  const parsed = choicesDocSchema.safeParse(raw);
  const doc = parsed.success && parsed.data.agentId === agentId ? parsed.data : null;
  const summary = summarizePendingChoices(raw, now);
  const pendingViews = doc
    ? summary.cardIds.map(id => doc.cards[id]).filter((card): card is NonNullable<typeof card> => Boolean(card)).map(card => deriveChoiceCardView(card, now, false))
    : [];

  useEffect(() => {
    if (!doc) return;
    pruneChoiceDrafts(hostId, agentId, doc, Date.now());
  }, [doc, hostId, agentId, summary.count, summary.earliestExpiresAt]);

  useEffect(() => {
    if (summary.earliestExpiresAt === null) return;
    const remaining = summary.earliestExpiresAt - Date.now();
    if (remaining <= 0) { forceRender(); return; }
    const timer = setTimeout(forceRender, Math.min(remaining + 10, TIMER_MAX_MS));
    return () => clearTimeout(timer);
  }, [summary.earliestExpiresAt]);

  return { doc, summary, pendingViews };
}

/**
 * 顶栏「待确认 · N」胶囊（addComposerPillItem）：
 * pendingCount === 0 彻底隐藏（返回 null）；>0 渲染 statusWarning 橙色语义胶囊。
 * 宿主 ComposerPill 无颜色入参（label 固定 foregroundMuted），故以宿主主题令牌自绘同几何胶囊。
 */
export function PendingChoicesPill({ agentId, openPopover, theme, layout, host }: PluginComposerPillItemProps) {
  const hostId = host?.id ?? "web";
  const { summary } = usePendingChoiceState(agentId, hostId);
  if (summary.count === 0) return null;
  const compact = Boolean(layout?.compact);
  const c = theme.colors;
  const base = theme.fontSize?.base ?? 14;
  const label = `待确认 · ${summary.count}`;
  return (
    <Pressable
      testID="choices-pending-pill"
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={() => openPopover(props => <PendingChoicesPanel {...props} />)}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        minHeight: compact ? 40 : 32,
        paddingHorizontal: 12,
        paddingVertical: compact ? 8 : 5,
        borderRadius: 16,
        borderWidth: 1,
        borderColor: c.statusWarning,
        color: c.statusWarning,
        backgroundColor: pressed ? c.surface2 : c.surface1,
        maxWidth: "100%",
        flexShrink: 1,
        minWidth: 0,
      })}
    >
      <Icon name="MessageSquareText" size={14} color={c.statusWarning} />
      <Text numberOfLines={1} style={{ color: c.statusWarning, fontSize: base, lineHeight: base + 4, fontWeight: "600", flexShrink: 1 }}>
        {label}
      </Text>
    </Pressable>
  );
}

/**
 * 待确认弹层/抽屉：单卡直展；≥2 张默认展开第 1 张、其余为紧凑标题条可点击切换；
 * 答完当前卡立即移出、计数减 1 并自动展开下一张，全部答完自动关闭（close）；提交失败 RPC 报错保留当前卡与草稿。
 */
export function PendingChoicesPanel({ agentId, theme, layout, close, host }: PluginComposerPillPopoverProps) {
  const hostId = host?.id ?? "web";
  const { summary, pendingViews } = usePendingChoiceState(agentId, hostId);
  const compact = Boolean(layout?.compact);
  const c = theme.colors;
  const base = theme.fontSize?.base ?? 14;
  const sm = theme.fontSize?.sm ?? 12;
  const [expandedId, setExpandedId] = useState<string | null>(() => summary.cardIds[0] ?? null);
  const pendingKey = summary.cardIds.join("|");
  const listMaxHeight = compact ? MOBILE_LIST_MAX_HEIGHT : DESKTOP_LIST_MAX_HEIGHT;

  useEffect(() => {
    if (summary.count > 0) {
      setExpandedId(prev => (prev !== null && summary.cardIds.includes(prev) ? prev : summary.cardIds[0] ?? null));
    } else if (pendingKey === "") {
      close();
    }
  }, [pendingKey, summary.count, close]);

  function handleSubmitted(cardId: string) {
    const remaining = summary.cardIds.filter(id => id !== cardId);
    if (remaining.length === 0) {
      close();
      return;
    }
    setExpandedId(remaining[0] ?? null);
  }

  const showAllExpanded = summary.count <= 1;
  return (
    <View
      testID="choices-pending-panel"
      style={{
        width: compact ? "100%" : 440,
        maxWidth: "100%",
        maxHeight: compact ? 640 : 560,
        flexShrink: 1,
        minHeight: 0,
        padding: 12,
        gap: 8,
        backgroundColor: c.surface0,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8, flexShrink: 0 }}>
        <Text testID="choices-pending-title" style={{ color: c.statusWarning, fontSize: base, lineHeight: base + 6, fontWeight: "600" }}>
          {`待确认 · ${summary.count}`}
        </Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="关闭待确认面板"
          onPress={close}
          style={({ pressed }) => ({
            minHeight: compact ? 40 : 28,
            paddingHorizontal: 10,
            justifyContent: "center",
            alignItems: "center",
            borderRadius: 6,
            borderWidth: 1,
            borderColor: c.border,
            backgroundColor: pressed ? c.surface2 : "transparent",
          })}
        >
          <Text style={{ color: c.foregroundMuted, fontSize: sm, lineHeight: sm + 4 }}>关闭</Text>
        </Pressable>
      </View>
      {pendingViews.length > 0 ? (
        <ScrollView
          testID="choices-pending-scroll"
          style={{ flexShrink: 1, minHeight: 0, maxHeight: listMaxHeight }}
          contentContainerStyle={{ gap: 8, paddingBottom: 4 }}
          keyboardShouldPersistTaps="handled"
        >
          {pendingViews.map(view => {
            if (showAllExpanded || view.cardId === expandedId) {
              return (
                <ChoiceCardSurface
                  key={view.cardId}
                  agentId={agentId}
                  hostId={hostId}
                  view={view}
                  interactive
                  testID={`choice-pending-card-${view.cardId}`}
                  theme={theme}
                  layout={layout}
                  maxHeight={listMaxHeight}
                  onSubmitted={handleSubmitted}
                />
              );
            }
            return (
              <Pressable
                key={view.cardId}
                testID={`choice-pending-collapsed-${view.cardId}`}
                accessibilityRole="button"
                accessibilityLabel={`展开待确认卡片：${view.title}`}
                onPress={() => setExpandedId(view.cardId)}
                style={({ pressed }) => ({
                  minHeight: compact ? 44 : 36,
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 8,
                  paddingHorizontal: 10,
                  paddingVertical: compact ? 8 : 6,
                  borderRadius: 8,
                  borderWidth: 1,
                  borderColor: c.border,
                  backgroundColor: pressed ? c.surface2 : c.surface1,
                })}
              >
                <Icon name="ChevronRight" size={14} color={c.foregroundMuted} />
                <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: c.foreground, fontSize: base, lineHeight: base + 4, fontWeight: "500" }}>
                  {view.title}
                </Text>
                <Text style={{ color: c.statusWarning, fontSize: sm, lineHeight: sm + 4, flexShrink: 0 }}>待确认</Text>
              </Pressable>
            );
          })}
        </ScrollView>
      ) : (
        <Text style={{ color: c.foregroundMuted, fontSize: sm, lineHeight: sm + 4 }}>当前没有待确认事项</Text>
      )}
    </View>
  );
}

/** 注册顶栏待确认胶囊（返回解除函数，由统一入口 cleanup 释放）。 */
export function registerChoicePill(client: PluginClientContext): () => void {
  return client.addComposerPillItem({ id: "choices-pending", title: "待确认", Component: PendingChoicesPill });
}
