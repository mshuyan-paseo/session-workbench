import { useEffect, useRef, useState } from "react";
import { Platform, Pressable, Text, View } from "react-native";
import { Icon, Markdown, ScrollView, TextInput } from "@getpaseo/plugin/client/ui";
import { useRpc, type PluginComposerPillPopoverProps, type PluginScreenProps } from "@getpaseo/plugin/client";
import type { PluginTheme } from "@getpaseo/plugin";
import { goalControlRpc, goalVisible, type GoalDoc } from "../../shared/goal/contracts";
import { goalDecisionHint } from "../../shared/goal/runtime";
import { formatDisplayError } from "../../shared/sanitize";
import { fontSizeOf, trackMetrics } from "../requirements/theme";
import { goalPillSlot, goalRuntimeDetailText, useGoalRuntime, useGoalView, type GoalPillSlot } from "./goal-view";
import type { GoalLiveStore } from "./live-runtime";

/**
 * 会话目标面板（胶囊点开，只读查看）与 Command Center 目标设置屏共用的编辑器。
 * 对齐需求清单面板的轨道几何（trackMetrics 桌面/手机响应式）；
 * 所有可按压元素互为兄弟节点，绝不嵌套 Pressable；
 * 写操作经 operating 互斥锁防重入，失败在面板内展示脱敏错误，绝不吞错。
 *
 * 派单 106-A（R36，用户确认）：面板查看态改经官方 <Markdown>（@getpaseo/plugin/client/ui，
 * MarkdownProps = { children: string }）渲染 goal.text，块级排版由宿主主题/选区/链接行为承载；
 * 彻底移除面板「编辑」按钮与原地编辑态（mode 仅 "view" | "confirm-delete"）——后续修改目标
 * 直接在对话里让 AI 调整（session_goal_update）或经 Command Center 全屏编辑屏。
 * 顶部操作区仅保留「暂停/继续」与「清除」（确认清除态保留「确认清除/取消」）、错误位与 1px 分隔线；
 * 底部固定保留 goal-panel-meta。Command Center GoalEditScreen / GoalEditor / useGoalEditorState
 * （含 SW-1 baseText 防丢草稿保护）与服务端 goalControlRpc update/complete 动作完整保留（协议向后兼容）。
 *
 * 派单 83 双态测高契约完整保留（对齐 Paseo v0.22.1 官方原始画布弹层：popover.tsx:64-67、
 * menu-surface.tsx MenuSheetCanvasBody、menu-sheet-layout.ts resolveSheetCanvasScrollContentHeight、
 * bottom-sheet-scope.tsx getScrollStyleSizing）：
 * 外层容器双态——有 goal（查看/确认清除双态均挂载纵向 ScrollView）时 flex: 1, minHeight: 0，
 * 由宿主明确高度（440px / 80% 屏高）约束，弹性滚动器 flexible=true 可滚到底；
 * !goal（加载态、R2-G5-04 错误态，无 ScrollView）时 flexShrink: 1, minHeight: 0，绝不使用 flex: 1
 * （静态自动测高无确定高度，Yoga 下 flexBasis: 0 会塌陷为 0px 白屏）。
 * ScrollView flex: 1, minHeight: 0 + contentContainerStyle={{ paddingBottom: 4 }}（绝不设 flexGrow: 1，
 * 防短目标误拉满宿主有界高度）；查看/确认清除切态同一个 ScrollView 实例零卸载/零重挂载。
 *
 * 历史沿革：派单 79 根治编辑白屏 + 精简冗余「完成」按钮 + 退出按钮改名「清除」（对齐 Codex 四正交操作
 * set/pause/resume/clear）；派单 86 原地就地编辑（派单 106-A 起面板编辑退役，全屏编辑屏保留）；
 * 派单 100-C SW-1 全屏编辑屏防丢草稿——GoalEditScreen 仅按 agentId 键控（移除 revision remount 键），
 * useGoalEditorState 追踪 baseText 权威基线：远程 revision 更新时① 草稿未修改（draft === baseText）
 * 静默同步最新正文并更新基线；② 已有未保存改动（draft !== baseText）保留用户草稿不丢弃并显示温和中文提示
 * （GoalEditorFields 渲染）；本地保存成功后以保存正文刷新 baseText/草稿并清空提示。
 * 「完成」与「清除」（原「删除」）功能重复（都停止循环、隐藏胶囊、运行中通知 AI 停止），面板移除「完成」；
 * 批注 2：退出按钮统一改名「清除」对齐 Codex clear；服务端 action delete 与 status deleted 不变（向后兼容）。
 */

const STATUS_LABEL: Record<GoalDoc["status"], string> = {
  active: "进行中",
  completed: "已完成",
  cancelled: "已取消",
  deleted: "已删除",
};

/** R78：桌面目标面板与移动端共用同一套清爽卡片令牌（宽度 432 受宿主 72vw 约束；字号最小 13；按钮高 36）。 */
const GOAL_CARD_DESKTOP_WIDTH = 432;
const GOAL_CARD_MIN_SM = 13;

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
  // R78：桌面也采用移动端同款舒适触控尺寸（minHeight 36 / 竖向留白 8 / 字号≥13），不再用桌面紧凑 28 高。
  const m = trackMetrics(true);
  const sm = Math.max(GOAL_CARD_MIN_SM, fontSizeOf(theme, "sm", GOAL_CARD_MIN_SM));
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
        minHeight: 36,
        paddingHorizontal: 10,
        paddingVertical: 8,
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

/** 编辑器共享状态与保存逻辑（派单 79 拆分）：Command Center 全屏设置屏 GoalEditor 使用。
 * 互斥锁防重入；失败经 formatDisplayError 脱敏展示，绝不吞错。
 * 派单 100-C SW-1：baseText 追踪草稿所基于的权威正文；远程正文变化时未修改草稿静默同步、
 * 已修改草稿保留并置 remoteNotice 温和提示；保存成功刷新基线并清空提示。
 * 派单 106-A：面板原地编辑退役后，仅供面板 enterEdit 使用的 reset 一并移除，hook 其余契约零改动。 */
function useGoalEditorState(agentId: string, rawGoal: GoalDoc | null, onSaved?: (doc: GoalDoc | null, notify: boolean) => void) {
  const goal = goalVisible(rawGoal) ? rawGoal : null;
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
      setError(formatDisplayError(e));
    } finally {
      operating.current = false; setBusy(false);
    }
  }

  return { draft, setDraft, notify, setNotify, busy, error, remoteNotice, save };
}
type GoalEditorState = ReturnType<typeof useGoalEditorState>;

/** 编辑器可滚动内容：多行输入 + 默认开启的通知开关 + 脱敏错误提示（Command Center 全屏编辑屏）。
 * bounded：输入框限高变体（保留参数契约；派单 106-A 面板编辑退役后全屏屏默认不启用）。 */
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

/** 编辑器底部按钮行：「返回 / 保存目标」同行并排（全屏设置屏；onBack 可选）。 */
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

/** 胶囊弹层（派单 79 / 83 / 106-A）：顶部固定操作区（状态/进度 + 暂停·继续/清除两正交按钮 + 错误位 + 分隔线）
 * → 中间可滚动正文（官方 Markdown 渲染 goal.text；派单 91：仅目标全文，AI 来源/理由与修订历史仅服务端 metadata 留痕）
 * → 底部紧凑元信息行。面板只读：修改目标直接在对话里让 AI 调整或经 Command Center 全屏编辑屏（派单 106-A）。
 * 外层双态（Paseo v0.22.1 官方画布弹层契约）：有 goal 挂载 ScrollView 时 flex: 1 / minHeight: 0（弹性可滚到底）；
 * !goal 无 ScrollView 时 flexShrink: 1 / minHeight: 0（无 flex: 1，静态自动测高绝不 Yoga 塌陷）。 */
export function GoalPanel({ agentId, theme, layout, close, store, ownerSlot }: PluginComposerPillPopoverProps & { store?: GoalLiveStore | null; ownerSlot?: Exclude<GoalPillSlot, "none"> }) {
  const call = useRpc(goalControlRpc);
  const goal = useGoalView(agentId);
  const runtime = useGoalRuntime(agentId, store);
  const [mode, setMode] = useState<"view" | "confirm-delete">("view");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const operating = useRef(false);
  // R82：面板请求宿主关闭至多一次（显式清除成功与桌面切槽自动关闭共用同一闸门，避免重复 close）。
  const closeRequested = useRef(false);
  const requestClose = () => {
    if (closeRequested.current) return;
    closeRequested.current = true;
    close();
  };
  const c = theme.colors;
  const compact = layout.compact;
  // R78（用户原话「pc上的目标面板要按照移动端风格做」）：桌面与移动端统一使用同一套清爽卡片令牌——
  // 宽 432（420–440 内，web 受 maxWidth 72vw 约束）、水平 12/底部 8 留白、gap 8、字号 ≥13、按钮高 36。
  const m = trackMetrics(true);
  const sm = Math.max(GOAL_CARD_MIN_SM, fontSizeOf(theme, "sm", GOAL_CARD_MIN_SM));

  /**
   * R82（派单 226）：目标胶囊切槽位后关闭旧槽位持有的桌面弹层。
   * 本机 Paseo 0.22.4 宿主模块 3680 为每个注册项建独立帧持有 popover；公开 API 只有 openPopover 与弹层 props.close，
   * 没有重锚定接口。旧槽位组件返回 null 后按钮消失，但宿主帧里的弹层仍留在旧坐标——由面板自己 close 根治。
   * - 仅桌面端（!compact）：宽屏气泡弹层锚定在胶囊上方 12px，锚点消失后绝不允许悬停旧位置；
   *   移动端/窄屏 compact 是贴底全宽抽屉，无水平胶囊锚点，点暂停/继续后保持打开并实时刷新状态体验最佳。
   * - ownerSlot 与当前有效槽位一致（或未由胶囊传入）时绝不关闭；goal 不可见时有效槽位为 none。
   * - error 非空时严格保留 R2-G5-04 错误展示（优先展示脱敏错误与关闭按钮）；busy 期间（暂停/继续/清除 RPC 在途）
   *   也不抢先关闭：若广播先到而 RPC 随后失败（如清除已落盘但退出指令发送失败），必须等结果落定后按 error 保留弹层。
   */
  const activeSlot = goalVisible(goal) ? goalPillSlot(runtime) : "none";
  useEffect(() => {
    if (compact || !ownerSlot || error || busy) return;
    if (activeSlot !== ownerSlot) requestClose();
  }, [compact, ownerSlot, activeSlot, error, busy, close]);

  async function remove() {
    if (operating.current) return;
    operating.current = true; setBusy(true); setError(null);
    try {
      await call({ agentId, action: "delete" });
      requestClose();
    } catch (e) {
      setError(formatDisplayError(e));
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
      setError(formatDisplayError(e));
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
      setError(formatDisplayError(e));
    } finally {
      operating.current = false; setBusy(false);
    }
  }

  const actionButton = (label: string, accessibilityLabel: string, onPress: () => void, danger = false, disabled = false, icon?: string) => (
    <ActionButton label={label} accessibilityLabel={accessibilityLabel} onPress={onPress} theme={theme} layout={layout} danger={danger} disabled={disabled} icon={icon} />
  );

  // 暂停/继续互斥主控按钮（派单 143-B 状态机）：任何停下/受阻/未知状态显示「继续」，运行/等待/即将继续显示「暂停」。
  const showResume = !!runtime && ["paused", "blocked", "stopped", "unknown", "conversing", "verifying"].includes(runtime.state);
  const statusColor = !runtime ? c.foregroundMuted
    : runtime.state === "blocked" || runtime.state === "stopped" || runtime.state === "conversing" ? c.statusDanger
    : runtime.state === "running" ? c.statusSuccess
    : runtime.state === "waiting" ? c.accent
    : runtime.state === "unknown" || runtime.state === "hidden" ? c.foregroundMuted
    : c.statusWarning; // resuming / paused / waiting_user / waiting_retry 橙（等待重试非故障，不用危险红）
  const hint = goalDecisionHint(runtime);

  return (
    <View
      testID="session-goal-panel"
      style={{
        width: compact ? "100%" : GOAL_CARD_DESKTOP_WIDTH,
        maxWidth: compact ? "100%" : (Platform.OS === "web" ? ("72vw" as unknown as number) : "100%"),
        ...(!compact && Platform.OS === "web" ? { marginLeft: "max(0px, calc(440px - 100vw))" as unknown as number } : {}),
        ...(goal ? { flex: 1 } : { flexShrink: 1 }),
        minHeight: 0,
        paddingTop: compact ? 0 : 8,
        paddingBottom: 8,
        paddingHorizontal: 12,
        gap: m.gap,
      }}
    >
      {!goal ? (
        error ? (
          // R2-G5-04：刚删除/完成成功但通知发送失败时，广播已将 goal 置空——
          // 优先展示脱敏错误与关闭按钮，绝不渲染误导性的「正在读取会话目标…」占位。
          <>
            <Text accessibilityRole="alert" style={{ fontSize: sm, color: c.statusWarning, paddingVertical: 12 }}>{error}</Text>
            <View style={{ flexDirection: "row", justifyContent: "flex-start" }}>
              {actionButton("关闭", "关闭目标面板", () => requestClose())}
            </View>
          </>
        ) : (
          <Text style={{ fontSize: sm, color: c.foregroundMuted, paddingVertical: 12 }}>正在读取会话目标…</Text>
        )
      ) : (
        <>
          {/* 顶部固定区（派单 106-A）：查看/确认清除双态共用同一三段骨架，原地切换零跳动。flexShrink: 0 永不被长目标顶出裁切边界。 */}
          <View testID="goal-panel-header" style={{ flexShrink: 0, gap: m.gap }}>
            {/* 第一行（原位保留不动）：执行状态（含等待重试原因+本地时间/停止原因）+ 已续跑 N 次（不限总次数）。 */}
            <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: m.gap }}>
              {runtime && (
                <Text style={{ fontSize: sm, color: statusColor }}>
                  {`执行：${goalRuntimeDetailText(runtime)}`}
                </Text>
              )}
              <Text style={{ fontSize: sm, color: c.foregroundMuted }}>{`已续跑 ${goal.continuationCount} 次`}</Text>
            </View>
            {/* 第二行（同一排按钮槽，统一 minHeight）：双态原地切换；兄弟 Pressable + 官方 Icon，绝不嵌套。 */}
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
            ) : (
              <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: m.gap }}>
                {/* 派单 106-A：面板编辑彻底移除——顶部仅暂停/继续互斥主控 + 清除；修改目标走对话 AI 或 Command Center。 */}
                {showResume
                  ? actionButton("继续", "继续目标模式", () => void resume(), false, busy, "Play")
                  : actionButton("暂停", "暂停目标模式", () => void pause(), false, busy, "Pause")}
                {/* 批注 2：退出按钮统一改名「清除」对齐 Codex clear；RPC 仍发 action delete（协议不变）。 */}
                {actionButton("清除", "清除会话目标", () => setMode("confirm-delete"), true, busy, "Trash2")}
              </View>
            )}
            {/* 错误位：暂停/继续/清除失败统一脱敏展示（派单 106-A：面板只读，无保存错误分支）。 */}
            {!!error && <Text accessibilityRole="alert" style={{ fontSize: sm, color: c.statusWarning }}>{error}</Text>}
            {!!hint && <Text style={{ fontSize: sm, color: c.foregroundMuted }}>{hint}</Text>}
            {/* 1px 分隔线（原位不动）。 */}
            <View style={{ height: 1, backgroundColor: c.border }} />
          </View>
          {/* 中间可滚动区（派单 106-A）：同一个 ScrollView 实例，查看/确认清除切态零卸载/零重挂载。
              flex: 1 / minHeight: 0（弹性滚动器 flexible=true），由宿主 440px / 80% 屏高统一约束，长目标在正文区内滚动到底。
              铁律：contentContainerStyle 仅 paddingBottom: 4，绝不设 flexGrow: 1（防短目标误拉满宿主有界高度）。 */}
          <ScrollView
            testID="goal-panel-scroll"
            style={{ flex: 1, minHeight: 0 }}
            contentContainerStyle={{ paddingBottom: 4 }}
            keyboardShouldPersistTaps="handled"
          >
            {/* 派单 106-A（R36，用户确认）：查看态经官方 <Markdown> 渲染 goal.text（MarkdownProps = { children: string }），
                ### 小标题/- 列表项/**加粗** 等块级排版由宿主主题/选区/链接行为承载，桌面弹层与手机抽屉同一契约。
                派单 91 精简不变：滚动区仅承载目标正文；AI 来源（origin/rationale）与修订历史（history，最近 20 条）
                仍由服务端完整记录于 agent.metadata["session-workbench-goal"] 供审计，面板零渲染。 */}
            <Markdown>{goal.text}</Markdown>
          </ScrollView>
          {/* 底部固定元信息行（查看/确认清除双态原位保留不动）：状态 · Provider · 模型。 */}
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
