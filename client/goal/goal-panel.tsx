import { useEffect, useRef, useState } from "react";
import { Platform, Pressable, Text, View } from "react-native";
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
 * 派单 86 原地就地编辑：查看/确认清除/编辑三态共用同一棵三段骨架（整张面板布局不动），编辑态仅把顶部按钮槽
 * 原地切换为「保存（主色填充）/ 取消 / 保存后通知开关」、把中间正文原地替换为多行 TextInput，
 * 同一个 ScrollView 实例切态零卸载/零重挂载（hasScrollView 恒 true）；移除多余「编辑会话目标」内部标题与
 * 仅供面板用的 GoalPanelEditor 包装，面板直接复用 useGoalEditorState（进入编辑以最新 goal.text 重置草稿、
 * notify=true、清空旧错误，保存成功切回查看态）。原生端 TextInput scrollEnabled={false}、无硬 maxHeight、
 * minHeight 120 按内容自然撑高（滚动交由外层唯一 ScrollView）；桌面 Web 端 flex: 1 / minHeight 160 填满中间区。
 * 全屏设置屏 GoalEditor / GoalEditScreen 原有功能与测试零回归。
 * 派单 100-C SW-1（audit-98-g2 建议修复根治）：全屏编辑屏防丢草稿——GoalEditScreen 仅按 agentId 键控
 * （移除 revision remount 键），useGoalEditorState 追踪 baseText 权威基线：远程 revision 更新时
 * ① 草稿未修改（draft === baseText）静默同步最新正文并更新基线；② 已有未保存改动（draft !== baseText）
 * 保留用户草稿不丢弃并显示温和中文提示（GoalEditorFields 渲染，面板骨架零回归不渲染提示）；
 * 本地保存成功后以保存正文刷新 baseText/草稿并清空提示。面板原地编辑布局与三态共用骨架零回归。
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
 * 互斥锁防重入；失败经 sanitizeError 脱敏展示，绝不吞错。
 * 派单 100-C SW-1：baseText 追踪草稿所基于的权威正文；远程正文变化时未修改草稿静默同步、
 * 已修改草稿保留并置 remoteNotice 温和提示；保存成功刷新基线并清空提示。 */
function useGoalEditorState(agentId: string, goal: GoalDoc | null, onSaved?: (doc: GoalDoc | null, notify: boolean) => void) {
  const call = useRpc(goalControlRpc);
  const [draft, setDraft] = useState(goal?.text ?? "");
  const [baseText, setBaseText] = useState(goal?.text ?? "");
  const [notify, setNotify] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [remoteNotice, setRemoteNotice] = useState<string | null>(null);
  const operating = useRef(false);

  // 远程 revision 更新（宿主广播 goal 变化）不再经 remount 丢草稿：
  // 未修改草稿静默同步最新正文；已有未保存改动保留草稿并温和提示（保存将覆盖最新正文）。
  useEffect(() => {
    if (!goal || goal.text === baseText) return;
    if (draft === baseText) {
      setDraft(goal.text);
      setBaseText(goal.text);
      setRemoteNotice(null);
    } else {
      setRemoteNotice("目标已被更新，已保留你的当前草稿，保存将覆盖最新正文。");
    }
  }, [goal, draft, baseText]);

  async function save() {
    const text = draft.trim();
    if (!text || operating.current) return;
    operating.current = true; setBusy(true); setError(null);
    try {
      const result = goal
        ? await call({ agentId, action: "update", text, notify })
        : await call({ agentId, action: "set", text, notify });
      // 保存成功：以权威保存正文刷新基线与草稿（去首尾空白归一），清空远程更新提示。
      const savedText = result.goal?.text ?? text;
      setBaseText(savedText); setDraft(savedText); setRemoteNotice(null);
      onSaved?.(result.goal, notify);
    } catch (e) {
      setError(sanitizeError(e));
    } finally {
      operating.current = false; setBusy(false);
    }
  }

  /** 派单 86：面板进入编辑态时以最新 goal.text 重置草稿、通知开关默认开启、清空旧错误。
   * 全屏 GoalEditor 不调用此函数（挂载即初始化），行为零回归。
   * 派单 100-C SW-1：重置同时刷新 baseText 基线并清空远程更新提示。 */
  function reset(text: string) {
    setDraft(text); setBaseText(text); setNotify(true); setError(null); setRemoteNotice(null);
  }

  return { draft, setDraft, notify, setNotify, busy, error, remoteNotice, save, reset };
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
  const { draft, setDraft, notify, setNotify, busy, error, remoteNotice } = state;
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
      {/* 派单 100-C SW-1：远程修订温和提示（仅全屏编辑器渲染；面板原地编辑骨架零回归不渲染）。 */}
      {!!remoteNotice && <Text accessibilityLabel="目标远程更新提示" style={{ fontSize: sm, color: c.foregroundMuted }}>{remoteNotice}</Text>}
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

/** 胶囊弹层（派单 79 / 83 / 86）：顶部固定操作区（状态/进度 + 编辑/暂停·继续/清除三正交按钮 + 错误位 + 分隔线）
 * → 中间可滚动正文（派单 91：仅目标全文；AI 来源/理由与修订历史仅服务端 metadata 留痕，不在面板展示）→ 底部紧凑元信息行。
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
  // 派单 86：面板原地编辑复用全屏编辑器同一 hook（零重复保存校验逻辑）。hook 无条件调用保证顺序稳定；
  // 进入编辑以最新 goal.text 初始化草稿、notify=true、清空旧错误，保存成功切回查看态。
  const editor = useGoalEditorState(agentId, goal, () => setMode("view"));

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

  /** 派单 86：进入编辑——以最新 goal.text 重置草稿、通知默认开启、清空面板旧错误，原地切编辑态。 */
  function enterEdit() {
    editor.reset(goal?.text ?? "");
    setError(null);
    setMode("edit");
  }

  /** 派单 86：取消编辑——不发 update RPC，恢复查看态，原目标完整保留。 */
  function cancelEdit() {
    setMode("view");
  }

  // 暂停/继续互斥主控按钮：paused（含回合收尾中）与 stalled 显示「继续」，其余显示「暂停」。
  const showResume = runtime?.state === "paused" || runtime?.state === "stalled";
  const statusColor = !runtime ? c.foregroundMuted
    : runtime.state === "stalled" ? c.statusDanger
    : runtime.state === "running" ? c.statusSuccess
    : runtime.state === "waiting" ? c.accent
    : c.statusWarning; // resuming / paused 橙
  // 派单 86：查看态与编辑态共用同一个顶部错误位——编辑态显示保存失败脱敏错误，其余显示暂停/清除失败错误。
  const shownError = mode === "edit" ? editor.error : error;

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
      ) : (
        <>
          {/* 顶部固定区（派单 86）：查看/确认清除/编辑三态共用同一三段骨架，原地切换零跳动。flexShrink: 0 永不被长目标顶出裁切边界。 */}
          <View testID="goal-panel-header" style={{ flexShrink: 0, gap: m.gap }}>
            {/* 第一行（原位保留不动）：执行状态（含停止原因）+ 已续跑 n/30，三态全部显示。 */}
            <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: m.gap }}>
              {runtime && (
                <Text style={{ fontSize: sm, color: statusColor }}>
                  {`执行：${GOAL_RUNTIME_LABEL[runtime.state]}${(runtime.state === "stalled" || runtime.state === "paused") && runtime.reason ? ` · ${GOAL_STOP_REASON_LABEL[runtime.reason]}` : ""}`}
                </Text>
              )}
              <Text style={{ fontSize: sm, color: c.foregroundMuted }}>{`已续跑 ${goal.continuationCount}/${goal.maxContinuations}`}</Text>
            </View>
            {/* 第二行（同一排按钮槽，统一 minHeight）：三态原地切换；兄弟 Pressable + 官方 Icon，绝不嵌套。 */}
            {mode === "confirm-delete" ? (
              <>
                <Text accessibilityRole="alert" style={{ fontSize: sm, color: c.statusDanger }}>
                  清除后将彻底退出目标模式；若会话正在运行，会同步通知 AI 终止目标循环。确认清除？
                </Text>
                <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: m.gap }}>
                  {actionButton("确认清除", "确认清除会话目标", () => void remove(), true, busy, "Trash2")}
                  {actionButton("取消", "取消清除", () => setMode("view"), false, busy)}
                </View>
              </>
            ) : mode === "edit" ? (
              <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: m.gap }}>
                {/* 主按钮：保存（强调主色填充 c.accent + c.accentForeground，Check 图标；空白草稿或保存中禁用）。 */}
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="保存会话目标"
                  disabled={editor.busy || !editor.draft.trim()}
                  onPress={() => void editor.save()}
                  style={({ pressed }) => ({
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 4,
                    minHeight: compact ? 36 : 28,
                    paddingHorizontal: 10,
                    paddingVertical: compact ? 8 : 4,
                    borderRadius: m.radius,
                    borderWidth: 1,
                    borderColor: c.accent,
                    backgroundColor: pressed ? c.surface2 : c.accent,
                    opacity: editor.busy || !editor.draft.trim() ? 0.6 : 1,
                  })}
                >
                  <Icon name="Check" size={m.actionIcon} color={c.accentForeground} />
                  <Text style={{ fontSize: sm, color: c.accentForeground }}>{editor.busy ? "保存中…" : "保存"}</Text>
                </Pressable>
                {/* 次按钮：取消（复用 ActionButton，与查看态完全一致的尺寸与描边；不发 update RPC，原目标完整保留）。 */}
                {actionButton("取消", "取消编辑会话目标", cancelEdit, false, editor.busy)}
                {/* 同排轻量通知开关（默认开启，点击切换 true/false；不单独占整行，窄屏/大字号安全换行）。 */}
                <Pressable
                  accessibilityRole="switch"
                  accessibilityLabel="保存后立即通知会话按新目标执行"
                  accessibilityState={{ checked: editor.notify }}
                  disabled={editor.busy}
                  onPress={() => editor.setNotify(value => !value)}
                  style={{ flexDirection: "row", alignItems: "center", gap: 4, minHeight: compact ? 36 : 28, paddingHorizontal: 10, paddingVertical: compact ? 8 : 4, borderRadius: m.radius, borderWidth: 1, borderColor: c.border, backgroundColor: "transparent" }}
                >
                  <Icon name={editor.notify ? "CheckSquare" : "Square"} size={m.actionIcon} color={editor.notify ? c.accent : c.foregroundMuted} />
                  <Text style={{ fontSize: sm, color: c.foregroundMuted }}>保存后通知</Text>
                </Pressable>
              </View>
            ) : (
              <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: m.gap }}>
                {actionButton("编辑", "编辑会话目标", enterEdit, false, busy, "Pencil")}
                {showResume
                  ? actionButton("继续", "继续目标模式", () => void resume(), false, busy, "Play")
                  : actionButton("暂停", "暂停目标模式", () => void pause(), false, busy, "Pause")}
                {/* 批注 2：退出按钮统一改名「清除」对齐 Codex clear；RPC 仍发 action delete（协议不变）。 */}
                {actionButton("清除", "清除会话目标", () => setMode("confirm-delete"), true, busy, "Trash2")}
              </View>
            )}
            {/* 错误位（原位共用）：查看态与编辑态共用同一个顶部 alert，保存/暂停/清除失败统一脱敏展示；保存失败保持编辑态且草稿不丢。 */}
            {!!shownError && <Text accessibilityRole="alert" style={{ fontSize: sm, color: c.statusWarning }}>{shownError}</Text>}
            {/* 1px 分隔线（原位不动）。 */}
            <View style={{ height: 1, backgroundColor: c.border }} />
          </View>
          {/* 中间可滚动区（派单 86）：同一个 ScrollView 实例，查看/确认清除/编辑切态零卸载/零重挂载。
              flex: 1 / minHeight: 0（弹性滚动器 flexible=true），由宿主 440px / 80% 屏高统一约束，长目标在正文区内滚动到底。
              铁律：移动端原生 contentContainerStyle 绝不设 flexGrow: 1（防短目标误拉满 80% 屏高）；仅桌面 Web 编辑态 flexGrow: 1 填满中间区。 */}
          <ScrollView
            testID="goal-panel-scroll"
            style={{ flex: 1, minHeight: 0 }}
            contentContainerStyle={mode === "edit" && Platform.OS === "web" ? { flexGrow: 1, paddingBottom: 4 } : { paddingBottom: 4 }}
            keyboardShouldPersistTaps="handled"
          >
            {mode === "edit" ? (
              /* 原地编辑：多行 TextInput。原生端 scrollEnabled={false}、无硬 maxHeight、minHeight 120，
                 由 BottomSheetTextInput（UITextView）按多行文本自然撑高，滚动全部交由外层唯一 ScrollView，零嵌套滚动冲突；
                 桌面 Web 端 flex: 1 / minHeight 160 填满 440px 弹层扣除固定头尾后的中间区并在需要时顺畅滚动。 */
              <TextInput
                accessibilityLabel="会话目标全文"
                multiline
                value={editor.draft}
                onChangeText={editor.setDraft}
                editable={!editor.busy}
                placeholder="输入本次会话要持续执行的目标…"
                placeholderTextColor={c.foregroundMuted}
                {...(Platform.OS === "web" ? {} : { scrollEnabled: false })}
                style={{
                  ...(Platform.OS === "web" ? { flex: 1, minHeight: 160 } : { minHeight: 120 }),
                  fontSize: base,
                  color: c.foreground,
                  borderWidth: 1,
                  borderColor: c.border,
                  borderRadius: m.radius,
                  padding: 8,
                  textAlignVertical: "top",
                }}
              />
            ) : (
              /* 派单 91（R30，2026-12-20 用户明确精简）：查看态滚动区仅承载目标正文 goal.text。
                 AI 来源（origin/rationale）与修订历史（history，最近 20 条）仍由服务端完整记录于
                 agent.metadata["session-workbench-goal"] 供审计，胶囊「AI 根据你的消息启动」提示保留；
                 面板不再渲染来源/理由/修订历史块。 */
              <Text style={{ fontSize: base, color: c.foreground }}>{goal.text}</Text>
            )}
          </ScrollView>
          {/* 底部固定元信息行（派单 86：查看/确认清除/编辑三态全部原位保留不动）：状态 · Provider · 模型。 */}
          <Text testID="goal-panel-meta" style={{ fontSize: sm, color: c.foregroundMuted, flexShrink: 0 }}>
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
          {/* 派单 100-C SW-1：仅按 agentId 键控——远程 revision 更新不再 remount 丢草稿，
              草稿保护与温和提示由 useGoalEditorState 的 baseText 基线策略接管。 */}
          <GoalEditor key={agentId} agentId={agentId} theme={theme} layout={layout} goal={goal} onSaved={(_doc, notify) => setSaved(notify ? "notified" : "quiet")} />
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
