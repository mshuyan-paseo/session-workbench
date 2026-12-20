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
 *
 * 派单 79 根治编辑白屏 + 精简冗余「完成」按钮 + 退出按钮改名「清除」（对齐 Codex 四正交操作 set/pause/resume/clear）；
 * 派单 83 根治移动端下滑反弹无法滚到底部——对齐 Paseo v0.22.1 官方原始画布弹层双态契约
 * （popover.tsx:64-67、menu-surface.tsx MenuSheetCanvasBody、menu-sheet-layout.ts resolveSheetCanvasScrollContentHeight、
 * bottom-sheet-scope.tsx getScrollStyleSizing）：
 * 外层容器双态——有 goal（查看/确认清除/编辑三态均挂载纵向 ScrollView）时 flex: 1, minHeight: 0，
 * 由宿主明确高度（440px / 80% 屏高）约束，弹性滚动器 flexible=true 可滚到底；
 * !goal（加载态、R2-G5-04 错误态，无 ScrollView）时 flexShrink: 1, minHeight: 0，绝不使用 flex: 1
 * （静态自动测高无确定高度，Yoga 下 flexBasis: 0 会塌陷为 0px 白屏）。
 * 查看态：顶部固定操作区（状态/进度 + 编辑/暂停·继续/清除 + 错误位 + 分隔线，flexShrink: 0）
 * → 中间可滚动正文（ScrollView flex: 1, minHeight: 0，由宿主 440px / 80% 屏高统一约束）→ 底部元信息行（flexShrink: 0）；
 * 编辑态：固定标题 → ScrollView（flex: 1, minHeight: 0）包裹输入区（进入编辑不卸载 ScrollView，hasScrollView 不翻转）
 * → 底部固定「返回 / 保存目标」按钮行（flexShrink: 0，软键盘弹出时仍可滚动触达）。
 * 「完成」与「清除」（原「删除」）功能重复（都停止循环、隐藏胶囊、运行中通知 AI 停止），面板移除「完成」；
 * 批注 2：退出按钮统一改名「清除」对齐 Codex clear；服务端 action delete 与 status deleted 不变（向后兼容）。
 * 服务端 goalControlRpc complete 动作与 AI session_goal_complete 工具保留（协议向后兼容）。
 */

const STATUS_LABEL: Record<GoalDoc["status"], string> = {
  active: "进行中",
  completed: "已完成",
  cancelled: "已取消",
  deleted: "已删除",
};

/** 面板操作按钮：兄弟 Pressable + 官方 Icon，绝不嵌套；危险态红边红字。 */
function ActionButton({ label, accessibilityLabel, onPress, theme, layout, danger = false, disabled = false, icon }: {
  label: string;
  accessibilityLabel: string;
  onPress: () => void;
  theme: PluginTheme;
  layout: { compact: boolean };
  danger?: boolean;
  disabled?: boolean;
  icon?: string;
}) {
  const c = theme.colors;
  const compact = layout.compact;
  const m = trackMetrics(compact);
  const sm = fontSizeOf(theme, "sm", compact ? 13 : 12);
  return (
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
      {icon ? <Icon name={icon} size={m.actionIcon} color={danger ? c.statusDanger : c.foregroundMuted} /> : null}
      <Text style={{ fontSize: sm, color: danger ? c.statusDanger : c.foregroundMuted }}>{label}</Text>
    </Pressable>
  );
}

/** 编辑器共享状态与保存逻辑（派单 79 拆分）：面板编辑态与全屏设置屏复用同一 hook，零重复逻辑。
 * 互斥锁防重入；失败经 sanitizeError 脱敏展示，绝不吞错。 */
function useGoalEditorState(agentId: string, goal: GoalDoc | null, onSaved?: (doc: GoalDoc | null, notify: boolean) => void) {
  const call = useRpc(goalControlRpc);
  const [draft, setDraft] = useState(goal?.text ?? "");
  const [notify, setNotify] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const operating = useRef(false);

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

  return { draft, setDraft, notify, setNotify, busy, error, save };
}
type GoalEditorState = ReturnType<typeof useGoalEditorState>;

/** 编辑器可滚动内容：多行输入 + 默认开启的通知开关 + 脱敏错误提示。
 * bounded（面板编辑态）：输入框限高保证 440px 弹层内完整可见。 */
function GoalEditorFields({ state, theme, layout, bounded = false }: {
  state: GoalEditorState;
  theme: PluginTheme;
  layout: { compact: boolean };
  bounded?: boolean;
}) {
  const c = theme.colors;
  const compact = layout.compact;
  const m = trackMetrics(compact);
  const base = fontSizeOf(theme, "base", compact ? 15 : 14);
  const sm = fontSizeOf(theme, "sm", compact ? 13 : 12);
  const { draft, setDraft, notify, setNotify, busy, error } = state;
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
          minHeight: bounded ? 88 : compact ? 120 : 96,
          maxHeight: bounded ? (compact ? 180 : 150) : 240,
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
    </View>
  );
}

/** 编辑器底部按钮行：「返回 / 保存目标」同行并排；面板编辑态固定在 ScrollView 之外（flexShrink: 0）。 */
function GoalEditorActions({ state, theme, layout, onBack }: {
  state: GoalEditorState;
  theme: PluginTheme;
  layout: { compact: boolean };
  onBack?: () => void;
}) {
  const c = theme.colors;
  const compact = layout.compact;
  const m = trackMetrics(compact);
  const base = fontSizeOf(theme, "base", compact ? 15 : 14);
  const { draft, busy, save } = state;
  return (
    <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: m.gap }}>
      {onBack ? (
        <ActionButton label="返回" accessibilityLabel="返回目标详情" onPress={onBack} theme={theme} layout={layout} disabled={busy} />
      ) : null}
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
  );
}

/** 全屏设置屏编辑器（Command Center）：单列输入区 + 按钮行，行为与派单 74 完全一致。 */
export function GoalEditor({ agentId, theme, layout, goal, bounded = false, onBack, onSaved }: {
  agentId: string;
  theme: PluginTheme;
  layout: { compact: boolean };
  goal: GoalDoc | null;
  bounded?: boolean;
  onBack?: () => void;
  onSaved?: (doc: GoalDoc | null, notify: boolean) => void;
}) {
  const state = useGoalEditorState(agentId, goal, onSaved);
  const m = trackMetrics(layout.compact);
  return (
    <View style={{ gap: m.gap }}>
      <GoalEditorFields state={state} theme={theme} layout={layout} bounded={bounded} />
      <GoalEditorActions state={state} theme={theme} layout={layout} onBack={onBack} />
    </View>
  );
}

/** 面板编辑态（派单 79）：固定标题 → ScrollView 包裹输入区 → 底部固定按钮行。
 * 进入编辑不卸载 ScrollView（hasScrollView 恒 true），宿主底抽屉不切换静态自动测高，
 * 根治移动端点击「编辑」白屏；手机弹软键盘时输入区可滚动、底部按钮永远触达。
 * 仅在编辑态挂载（每次进入以最新 goal 初始化草稿），与全屏 GoalEditor 共用同一 hook。 */
function GoalPanelEditor({ agentId, theme, layout, goal, onBack, onSaved }: {
  agentId: string;
  theme: PluginTheme;
  layout: { compact: boolean };
  goal: GoalDoc;
  onBack: () => void;
  onSaved: (doc: GoalDoc | null, notify: boolean) => void;
}) {
  const state = useGoalEditorState(agentId, goal, onSaved);
  const c = theme.colors;
  const base = fontSizeOf(theme, "base", layout.compact ? 15 : 14);
  return (
    <>
      <Text style={{ fontSize: base, color: c.foreground, flexShrink: 0 }}>编辑会话目标</Text>
      <ScrollView style={{ flex: 1, minHeight: 0 }} contentContainerStyle={{ paddingBottom: 4 }} keyboardShouldPersistTaps="handled">
        <GoalEditorFields state={state} theme={theme} layout={layout} bounded />
      </ScrollView>
      <View style={{ flexShrink: 0 }}>
        <GoalEditorActions state={state} theme={theme} layout={layout} onBack={onBack} />
      </View>
    </>
  );
}

/** 胶囊弹层（派单 79 / 83）：顶部固定操作区（状态/进度 + 编辑/暂停·继续/清除三正交按钮 + 错误位 + 分隔线）
 * → 中间可滚动正文（目标全文/AI 来源/修订历史）→ 底部紧凑元信息行。
 * 外层双态（Paseo v0.22.1 官方画布弹层契约）：有 goal 挂载 ScrollView 时 flex: 1 / minHeight: 0（弹性可滚到底）；
 * !goal 无 ScrollView 时 flexShrink: 1 / minHeight: 0（无 flex: 1，静态自动测高绝不 Yoga 塌陷）。 */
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

  /** 手动暂停（派单 74）：互斥锁防重入，失败展示脱敏错误；成功后宿主广播即切「继续」。 */
  async function pause() {
    if (operating.current) return;
    operating.current = true; setBusy(true); setError(null);
    try {
      await call({ agentId, action: "pause" });
    } catch (e) {
      setError(sanitizeError(e));
    } finally {
      operating.current = false; setBusy(false);
    }
  }

  const actionButton = (label: string, accessibilityLabel: string, onPress: () => void, danger = false, disabled = false, icon?: string) => (
    <ActionButton label={label} accessibilityLabel={accessibilityLabel} onPress={onPress} theme={theme} layout={layout} danger={danger} disabled={disabled} icon={icon} />
  );

  // 暂停/继续互斥主控按钮：paused（含回合收尾中）与 stalled 显示「继续」，其余显示「暂停」。
  const showResume = runtime?.state === "paused" || runtime?.state === "stalled";
  const statusColor = !runtime ? c.foregroundMuted
    : runtime.state === "stalled" ? c.statusDanger
    : runtime.state === "running" ? c.statusSuccess
    : runtime.state === "waiting" ? c.accent
    : c.statusWarning; // resuming / paused 橙

  return (
    <View
      testID="session-goal-panel"
      style={{ width: compact ? "100%" : 380, maxWidth: "100%", ...(goal ? { flex: 1 } : { flexShrink: 1 }), minHeight: 0, paddingTop: compact ? 0 : 8, paddingBottom: 8, paddingHorizontal: 12, gap: m.gap }}
    >
      {!goal ? (
        error ? (
          // R2-G5-04：刚删除/完成成功但通知发送失败时，广播已将 goal 置空——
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
        <GoalPanelEditor agentId={agentId} theme={theme} layout={layout} goal={goal} onBack={() => setMode("view")} onSaved={() => setMode("view")} />
      ) : (
        <>
          {/* 顶部固定操作区（派单 74）：flexShrink: 0，永不被长目标顶出 440px 裁切边界。 */}
          <View style={{ flexShrink: 0, gap: m.gap }}>
            {/* 状态与进度行：执行状态（含停止原因）+ 已续跑 n/30。 */}
            <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: m.gap }}>
              {runtime && (
                <Text style={{ fontSize: sm, color: statusColor }}>
                  {`执行：${GOAL_RUNTIME_LABEL[runtime.state]}${(runtime.state === "stalled" || runtime.state === "paused") && runtime.reason ? ` · ${GOAL_STOP_REASON_LABEL[runtime.reason]}` : ""}`}
                </Text>
              )}
              <Text style={{ fontSize: sm, color: c.foregroundMuted }}>{`已续跑 ${goal.continuationCount}/${goal.maxContinuations}`}</Text>
            </View>
            {/* 操作按钮行：兄弟 Pressable + 官方 Icon，绝不嵌套。 */}
            {mode === "confirm-delete" ? (
              <>
                <Text accessibilityRole="alert" style={{ fontSize: sm, color: c.statusDanger }}>
                  清除后将彻底退出目标模式；若会话正在运行，会同步通知 AI 终止目标循环。确认清除？
                </Text>
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: m.gap }}>
                  {actionButton("确认清除", "确认清除会话目标", () => void remove(), true, busy, "Trash2")}
                  {actionButton("取消", "取消清除", () => setMode("view"), false, busy)}
                </View>
              </>
            ) : (
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: m.gap }}>
                {actionButton("编辑", "编辑会话目标", () => setMode("edit"), false, busy, "Pencil")}
                {showResume
                  ? actionButton("继续", "继续目标模式", () => void resume(), false, busy, "Play")
                  : actionButton("暂停", "暂停目标模式", () => void pause(), false, busy, "Pause")}
                {/* 批注 2：退出按钮统一改名「清除」对齐 Codex clear；RPC 仍发 action delete（协议不变）。 */}
                {actionButton("清除", "清除会话目标", () => setMode("confirm-delete"), true, busy, "Trash2")}
              </View>
            )}
            {/* 错误提示位：固定在顶部操作区下方、ScrollView 上方，永不被挤掉。 */}
            {!!error && <Text accessibilityRole="alert" style={{ fontSize: sm, color: c.statusWarning }}>{error}</Text>}
            <View style={{ height: 1, backgroundColor: c.border }} />
          </View>
          {/* 中间有界可滚动正文区：目标全文 / AI 自启来源与理由 / 最近 20 条修订历史。 */}
          {/* 派单 83：ScrollView flex: 1 / minHeight: 0（弹性滚动器 flexible=true），由宿主 440px / 80% 屏高统一约束，
              长目标在正文区内滚动到底；绝不 flexGrow: 0（会锁入 intrinsic 无界测高致 iOS 弹性回弹无法滚到底）。 */}
          <ScrollView style={{ flex: 1, minHeight: 0 }} contentContainerStyle={{ paddingBottom: 4 }}>
            <Text style={{ fontSize: base, color: c.foreground }}>{goal.text}</Text>
            {/* 目标来源（派单 63 返工 1 §A）：AI 自启时如实显示来源与判断理由；旧文档按 user 处理不显示。 */}
            {(goal.origin ?? "user") === "ai" && (
              <Text style={{ fontSize: sm, color: c.foregroundMuted, marginTop: 8 }}>
                {goal.rationale ? `AI 根据你的消息启动 · 理由：${goal.rationale}` : "AI 根据你的消息启动"}
              </Text>
            )}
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
          {/* 底部紧凑元信息行（flexShrink: 0）：状态 · Provider · 模型。 */}
          <Text style={{ fontSize: sm, color: c.foregroundMuted, flexShrink: 0 }}>
            {`状态：${STATUS_LABEL[goal.status]} · Provider：${goal.lastActiveProvider ?? "未知"} · 模型：${goal.lastActiveModel ?? "默认"}`}
          </Text>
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
