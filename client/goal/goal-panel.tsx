import { useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { Icon, ScrollView, TextInput } from "@getpaseo/plugin/client/ui";
import { useRpc, type PluginComposerPillPopoverProps, type PluginScreenProps } from "@getpaseo/plugin/client";
import type { PluginTheme } from "@getpaseo/plugin";
import { goalControlRpc, type GoalDoc } from "../../shared/goal/contracts";
import { GOAL_RUNTIME_LABEL, GOAL_STOP_REASON_LABEL } from "../../shared/goal/runtime";
import { sanitizeError } from "../../shared/sanitize";
import { fontSizeOf, trackMetrics } from "../requirements/theme";
import { useGoalRuntime, useGoalView } from "./goal-view";
import type { GoalLiveStore } from "./live-runtime";

/**
 * 会话目标面板（胶囊点开）与 Command Center 目标设置屏共用的编辑器。
 * 对齐需求清单面板的轨道几何（trackMetrics 桌面/手机响应式）；
 * 所有可按压元素互为兄弟节点，绝不嵌套 Pressable；
 * 写操作经 operating 互斥锁防重入，失败在面板内展示脱敏错误，绝不吞错。
 */

const STATUS_LABEL: Record<GoalDoc["status"], string> = {
  active: "进行中",
  completed: "已完成",
  cancelled: "已取消",
  deleted: "已删除",
};

/** 目标编辑器：原地多行输入 + 默认开启的「保存后立即通知会话按新目标执行」开关。 */
export function GoalEditor({ agentId, theme, layout, goal, onSaved }: {
  agentId: string;
  theme: PluginTheme;
  layout: { compact: boolean };
  goal: GoalDoc | null;
  onSaved?: (doc: GoalDoc | null, notify: boolean) => void;
}) {
  const call = useRpc(goalControlRpc);
  const [draft, setDraft] = useState(goal?.text ?? "");
  const [notify, setNotify] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const operating = useRef(false);
  const c = theme.colors;
  const compact = layout.compact;
  const m = trackMetrics(compact);
  const base = fontSizeOf(theme, "base", compact ? 15 : 14);
  const sm = fontSizeOf(theme, "sm", compact ? 13 : 12);

  async function save() {
    const text = draft.trim();
    if (!text || operating.current) return;
    operating.current = true; setBusy(true); setError(null);
    try {
      const result = goal
        ? await call({ agentId, action: "update", text, notify })
        : await call({ agentId, action: "set", text, notify });
      onSaved?.(result.goal, notify);
    } catch (e) {
      setError(sanitizeError(e));
    } finally {
      operating.current = false; setBusy(false);
    }
  }

  return (
    <View style={{ gap: m.gap }}>
      <TextInput
        accessibilityLabel="会话目标全文"
        multiline
        value={draft}
        onChangeText={setDraft}
        editable={!busy}
        placeholder="输入本次会话要持续执行的目标…"
        placeholderTextColor={c.foregroundMuted}
        style={{
          minHeight: compact ? 120 : 96,
          maxHeight: 240,
          color: c.foreground,
          fontSize: base,
          borderWidth: 1,
          borderColor: c.border,
          borderRadius: m.radius,
          padding: 10,
          textAlignVertical: "top",
        }}
      />
      {/* 通知开关行：自绘 switch（官方 Toggle 属输入框控件，不适用弹层）。 */}
      <Pressable
        accessibilityRole="switch"
        accessibilityLabel="保存后立即通知会话按新目标执行"
        accessibilityState={{ checked: notify }}
        disabled={busy}
        onPress={() => setNotify(value => !value)}
        style={{ flexDirection: "row", alignItems: "center", gap: m.gap, paddingVertical: m.rowPaddingV, paddingHorizontal: m.rowPaddingH, minHeight: m.rowMinHeight, borderRadius: m.radius }}
      >
        <Icon name={notify ? "CheckSquare" : "Square"} size={m.statusIcon} color={notify ? c.accent : c.foregroundMuted} />
        <Text style={{ flex: 1, fontSize: sm, color: c.foreground }}>保存后立即通知会话按新目标执行</Text>
      </Pressable>
      {!!error && <Text accessibilityRole="alert" style={{ fontSize: sm, color: c.statusWarning }}>{error}</Text>}
      <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: m.gap }}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="保存会话目标"
          disabled={busy || !draft.trim()}
          onPress={() => void save()}
          style={({ pressed }) => ({
            paddingVertical: compact ? 8 : 6,
            paddingHorizontal: 14,
            borderRadius: m.radius,
            backgroundColor: pressed ? c.surface2 : c.accent,
            opacity: busy || !draft.trim() ? 0.5 : 1,
          })}
        >
          <Text style={{ fontSize: base, color: c.accentForeground }}>{busy ? "保存中…" : "保存目标"}</Text>
        </Pressable>
      </View>
    </View>
  );
}

/** 胶囊弹层：目标全文/执行状态/Provider/模型/续跑次数 + 编辑/删除/恢复。 */
export function GoalPanel({ agentId, theme, layout, close, store }: PluginComposerPillPopoverProps & { store?: GoalLiveStore | null }) {
  const call = useRpc(goalControlRpc);
  const goal = useGoalView(agentId);
  const runtime = useGoalRuntime(agentId, store);
  const [mode, setMode] = useState<"view" | "edit" | "confirm-delete">("view");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const operating = useRef(false);
  const c = theme.colors;
  const compact = layout.compact;
  const m = trackMetrics(compact);
  const base = fontSizeOf(theme, "base", compact ? 15 : 14);
  const sm = fontSizeOf(theme, "sm", compact ? 13 : 12);

  async function remove() {
    if (operating.current) return;
    operating.current = true; setBusy(true); setError(null);
    try {
      await call({ agentId, action: "delete" });
      close();
    } catch (e) {
      setError(sanitizeError(e));
      setMode("view");
    } finally {
      operating.current = false; setBusy(false);
    }
  }

  /** 手动恢复目标模式（派单 58 §3.3）：互斥锁防重入，失败展示脱敏错误。 */
  async function resume() {
    if (operating.current) return;
    operating.current = true; setBusy(true); setError(null);
    try {
      await call({ agentId, action: "resume" });
    } catch (e) {
      setError(sanitizeError(e));
    } finally {
      operating.current = false; setBusy(false);
    }
  }

  const actionButton = (label: string, accessibilityLabel: string, onPress: () => void, danger = false, disabled = false) => (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 4,
        minHeight: compact ? 36 : 28,
        paddingHorizontal: 10,
        paddingVertical: compact ? 8 : 4,
        borderRadius: m.radius,
        borderWidth: 1,
        borderColor: danger ? c.statusDanger : c.border,
        backgroundColor: pressed ? c.surface2 : "transparent",
        opacity: disabled ? 0.6 : 1,
      })}
    >
      <Text style={{ fontSize: sm, color: danger ? c.statusDanger : c.foregroundMuted }}>{label}</Text>
    </Pressable>
  );

  return (
    <View
      testID="session-goal-panel"
      style={{ width: compact ? "100%" : 380, maxWidth: "100%", flexShrink: 1, minHeight: 0, paddingTop: compact ? 0 : 4, paddingBottom: 4, paddingHorizontal: 12, gap: m.gap }}
    >
      {!goal ? (
        error ? (
          // R2-G5-04：刚删除成功但退出指令发送失败时，广播已将 goal 置空——
          // 优先展示脱敏错误与关闭按钮，绝不渲染误导性的「正在读取会话目标…」占位。
          <>
            <Text accessibilityRole="alert" style={{ fontSize: sm, color: c.statusWarning, paddingVertical: 12 }}>{error}</Text>
            <View style={{ flexDirection: "row", justifyContent: "flex-start" }}>
              {actionButton("关闭", "关闭目标面板", () => close())}
            </View>
          </>
        ) : (
          <Text style={{ fontSize: sm, color: c.foregroundMuted, paddingVertical: 12 }}>正在读取会话目标…</Text>
        )
      ) : mode === "edit" ? (
        <>
          <Text style={{ fontSize: base, color: c.foreground }}>编辑会话目标</Text>
          <GoalEditor agentId={agentId} theme={theme} layout={layout} goal={goal} onSaved={() => setMode("view")} />
          <View style={{ flexDirection: "row", justifyContent: "flex-start" }}>
            {actionButton("返回", "返回目标详情", () => setMode("view"), false, busy)}
          </View>
        </>
      ) : (
        <>
          <ScrollView style={{ flexGrow: 0, flexShrink: 1 }}>
            <Text style={{ fontSize: base, color: c.foreground }}>{goal.text}</Text>
            {/* 修订历史（派单 63 返工 1 §B）：最近 20 条，来源 + 变更说明 + 当时全文。 */}
            {!!goal.history?.length && (
              <View style={{ gap: 4, marginTop: 8 }}>
                <Text style={{ fontSize: sm, color: c.foregroundMuted }}>{`修订历史（最近 ${goal.history.length} 条）`}</Text>
                {goal.history.map((entry, index) => (
                  <Text key={`${entry.at}:${index}`} style={{ fontSize: sm, color: c.foregroundMuted }}>
                    {`${entry.source === "ai" ? "AI" : "用户"} · ${entry.changeNote || "无变更说明"}\n${entry.text}`}
                  </Text>
                ))}
              </View>
            )}
          </ScrollView>
          <Text style={{ fontSize: sm, color: c.foregroundMuted }}>
            {`状态：${STATUS_LABEL[goal.status]} · Provider：${goal.lastActiveProvider ?? "未知"} · 模型：${goal.lastActiveModel ?? "默认"}`}
          </Text>
          {/* 目标来源（派单 63 返工 1 §A）：AI 自启时如实显示来源与判断理由；旧文档按 user 处理不显示。 */}
          {(goal.origin ?? "user") === "ai" && (
            <Text style={{ fontSize: sm, color: c.foregroundMuted }}>
              {goal.rationale ? `AI 根据你的消息启动 · 理由：${goal.rationale}` : "AI 根据你的消息启动"}
            </Text>
          )}
          <Text style={{ fontSize: sm, color: c.foregroundMuted }}>{`已续跑 ${goal.continuationCount}/${goal.maxContinuations}`}</Text>
          {runtime && (
            <Text style={{ fontSize: sm, color: runtime.state === "stalled" ? c.statusDanger : runtime.state === "running" ? c.statusSuccess : runtime.state === "waiting" ? c.accent : c.statusWarning }}>
              {`执行：${GOAL_RUNTIME_LABEL[runtime.state]}${runtime.state === "stalled" && runtime.reason ? ` · ${GOAL_STOP_REASON_LABEL[runtime.reason]}` : ""}`}
            </Text>
          )}
          {runtime?.state === "stalled" && mode === "view" && (
            <View style={{ flexDirection: "row", justifyContent: "flex-start" }}>
              {actionButton(busy ? "恢复中…" : "恢复目标模式", "恢复目标模式", () => void resume(), false, busy)}
            </View>
          )}
          {!!error && <Text accessibilityRole="alert" style={{ fontSize: sm, color: c.statusWarning }}>{error}</Text>}
          {mode === "confirm-delete" ? (
            <>
              <Text accessibilityRole="alert" style={{ fontSize: sm, color: c.statusDanger }}>
                删除后将彻底退出目标模式；若会话正在运行，会同步通知 AI 终止目标循环。确认删除？
              </Text>
              <View style={{ flexDirection: "row", gap: m.gap }}>
                {actionButton("确认删除", "确认删除会话目标", () => void remove(), true, busy)}
                {actionButton("取消", "取消删除", () => setMode("view"), false, busy)}
              </View>
            </>
          ) : (
            <View style={{ flexDirection: "row", gap: m.gap }}>
              {actionButton("编辑目标", "编辑会话目标", () => setMode("edit"), false, busy)}
              {actionButton("删除目标", "删除会话目标", () => setMode("confirm-delete"), true, busy)}
            </View>
          )}
        </>
      )}
    </View>
  );
}

/** Command Center「设置会话目标」打开的屏幕：无目标时创建，有目标时编辑。 */
export function GoalEditScreen({ theme, layout, params }: PluginScreenProps) {
  const agentId = params.agentId ?? "";
  const goal = useGoalView(agentId);
  const [saved, setSaved] = useState<null | "notified" | "quiet">(null);
  const c = theme.colors;
  const base = fontSizeOf(theme, "base", layout.compact ? 15 : 14);
  const sm = fontSizeOf(theme, "sm", layout.compact ? 13 : 12);
  return (
    <View style={{ flex: 1, padding: layout.compact ? 16 : 24, gap: 12, backgroundColor: c.surface0 }}>
      <Text style={{ fontSize: base, color: c.foreground }}>{goal ? "编辑会话目标" : "设置会话目标"}</Text>
      {!agentId ? (
        <Text style={{ fontSize: sm, color: c.foregroundMuted }}>缺少会话参数，请从会话上下文打开。</Text>
      ) : (
        <>
          <GoalEditor key={`${agentId}:${goal?.revision ?? 0}`} agentId={agentId} theme={theme} layout={layout} goal={goal} onSaved={(_doc, notify) => setSaved(notify ? "notified" : "quiet")} />
          {saved && (
            <Text style={{ fontSize: sm, color: c.statusSuccess }}>
              {saved === "notified" ? "目标已保存，已通知会话按新目标执行。" : "目标已保存（未发送会话通知）。"}
            </Text>
          )}
        </>
      )}
    </View>
  );
}
