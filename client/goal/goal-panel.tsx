import { useEffect, useRef, useState } from "react";
import { Platform, Pressable, Text, View } from "react-native";
import { Icon, Markdown, ScrollView, TextInput } from "@getpaseo/plugin/client/ui";
import { useRpc, type PluginComposerPillPopoverProps, type PluginScreenProps } from "@getpaseo/plugin/client";
import type { PluginTheme } from "@getpaseo/plugin";
import { goalControlRpc, goalVisible, type GoalDoc } from "../../shared/goal/contracts";
import { goalDecisionHint } from "../../shared/goal/runtime";
import { formatDisplayError } from "../../shared/sanitize";
import { fontSizeOf, trackMetrics } from "../requirements/theme";
import {
  goalOriginalDiffers,
  goalOriginalText,
  goalPillSlot,
  goalRuntimeDetailText,
  useGoalRuntime,
  useGoalView,
  type GoalPillSlot,
} from "./goal-view";
import type { GoalLiveStore } from "./live-runtime";

/**
 * 会话目标只读面板（GoalPanel）与 Command Center 目标设置屏（GoalEditScreen / GoalEditor）共用视觉令牌。
 * 对齐需求清单面板的轨道几何（trackMetrics 桌面/手机响应式）；
 * 所有可按压元素互为兄弟节点，绝不嵌套 Pressable；
 * 写操作经 operating 互斥锁防重入，失败在面板内展示脱敏错误，绝不吞错。
 *
 * R36（派单 106-A，用户正式确认，R214 恪守不推翻）：GoalPanel 胶囊弹层永远只读查看，
 * 顶部仅暂停/继续与清除两个正交按钮，绝不提供原地编辑按钮、TextInput、保存或通知开关；
 * 完整目标编辑统一承载于 Command Center 全屏编辑屏 GoalEditScreen（GoalEditor / useGoalEditorState）。
 *
 * R214（只读双层展示，不改变 R36 只读边界）：
 * - 原始目标锚点存在且与当前阶段计划实质不同（trim 后不等）时，ScrollView 内顶部独立分区展示
 *   Lock 图标 +「原始目标（已锁定 · AI 不可改）」+ 官方 <Markdown> 原始目标，再经分隔线展示
 *   Target 图标 +「当前阶段计划」+ 官方 <Markdown> 当前阶段计划。
 * - 两者一致时只渲染一份正文并附轻标签 goal-anchor-badge「原始目标已锁定」；
 * - 历史旧文档无 originalGoal 时与 v0.8.20 完全一致：仅渲染 <Markdown>{goal.text}</Markdown>。
 *
 * R214 双字段手动编辑完全收敛在 GoalEditScreen：同文默认单输入框同步编辑并可开启
 * 「分开编辑原始目标与当前阶段计划」展开两块；异文直接两块独立输入区；仅用户实际修订锚点才向控制 RPC
 * 传 originalGoal，只改阶段计划绝不传该字段、不刷新 originalGoalSetAt/originalGoalSource；
 * 空白锚点禁用保存，失败脱敏并保留双草稿。
 *
 * 派单 83 双态测高契约完整保留（对齐 Paseo v0.22.1 官方原始画布弹层）：
 * 外层容器双态——有 goal（查看/确认清除双态均挂载纵向 ScrollView）时 flex: 1, minHeight: 0，
 * 由宿主明确高度（440px / 80%+ 屏高）约束，弹性滚动器 flexible=true 可滚到底；
 * !goal（加载态、R2-G5-04 错误态，无 ScrollView）时 flexShrink: 1, minHeight: 0，绝不使用 flex: 1
 * （静态自动测高无确定高度，Yoga 下 flexBasis: 0 会塌陷为 0px 白屏）。
 * ScrollView flex: 1, minHeight: 0 + contentContainerStyle={{ paddingBottom: 4 }}（绝不设 flexGrow: 1，
 * 防短目标误拉满宿主有界高度）；查看/确认清除切态同一个 ScrollView 实例零卸载/零重挂载。
 *
 * 派单 100-C SW-1 全屏编辑屏防丢草稿保留并扩展为双字段基线：GoalEditScreen 仅按 agentId 键控；
 * useGoalEditorState 追踪 baseText/baseOriginal 权威基线：远程更新时未修改草稿静默同步并清提示，
 * 已修改草稿保留并显示温和中文提示，本地保存成功后刷新基线与草稿并清空提示。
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

/**
 * 编辑器共享状态与保存逻辑（派单 79 拆分；R214 扩展双字段）。
 * - draft/baseText：当前阶段计划草稿与基线；originalDraft/baseOriginal：原始目标锚点草稿与基线。
 * - 新格式文档两者初始相同 → 默认同步编辑（separateFields=false），可勾选展开两块独立输入；
 *   两者初始不同 → 直接 separateFields=true，清晰展示两块输入区。
 * - 历史旧文档无 originalGoal 或新建目标 → 仅单栏编辑，只更新阶段草稿，保存 RPC 绝不携带 originalGoal（不偷偷提前冻结）。
 * - R1 MF-01：分开编辑后两端草稿 trim 不等时开关锁定开启并提示「内容已不同，需分别编辑」；
 *   toggleSeparate 硬守卫拒绝关回且绝不改写 originalDraft；仅两端相等时才可安全关回同步单输入框。
 * - R2-MF-01：历史无锚点旧文档在用户输入脏草稿期间遇 AI 首次冻结锚点时，自动对齐新锚点基线并展开双输入保留阶段草稿；
 *   updateLinkedDraft 仅在锚点基线已对齐远端且两端草稿一致时同步写入，绝不在竞态窗口用阶段草稿覆写 originalDraft。
 * - 远程更新时按双字段基线判定草稿是否修改：未修改静默同步，已修改保留并温和提示。
 */
function useGoalEditorState(agentId: string, rawGoal: GoalDoc | null, onSaved?: (doc: GoalDoc | null, notify: boolean) => void) {
  const goal = goalVisible(rawGoal) ? rawGoal : null;
  const call = useRpc(goalControlRpc);
  const hasOriginalAnchor = goalOriginalText(goal) !== null;
  const initialAnchor = goal ? (goalOriginalText(goal) ?? goal.text) : "";
  const [draft, setDraft] = useState(goal?.text ?? "");
  const [baseText, setBaseText] = useState(goal?.text ?? "");
  const [originalDraft, setOriginalDraft] = useState(initialAnchor);
  const [baseOriginal, setBaseOriginal] = useState(initialAnchor);
  const [separateFields, setSeparateFields] = useState(goal ? goalOriginalDiffers(goal) : false);
  const [notify, setNotify] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [remoteNotice, setRemoteNotice] = useState<string | null>(null);
  const operating = useRef(false);

  // 远程 revision 更新（宿主广播 goal 变化）不再经 remount 丢草稿：
  // 未修改草稿（阶段草稿与原始锚点草稿都等于各自基线）静默同步最新正文/锚点并更新基线；
  // 已有未保存改动保留草稿并温和提示（保存将覆盖最新正文）。
  // R2-MF-01：若远端首次出现/更新真实 originalGoal，且用户未手动改过锚点草稿（originalDraft === baseOriginal），
  // 把锚点草稿与基线对齐远端冻结值（不动用户正在输入的阶段草稿 draft），并在两端不同时立即自动展开双输入。
  useEffect(() => {
    if (!goal) return;
    const remoteOriginal = goalOriginalText(goal);
    const nextAnchor = remoteOriginal ?? goal.text;
    if (goal.text === baseText && nextAnchor === baseOriginal) return;
    if (draft === baseText && originalDraft === baseOriginal) {
      setDraft(goal.text);
      setBaseText(goal.text);
      setOriginalDraft(nextAnchor);
      setBaseOriginal(nextAnchor);
      setSeparateFields(goalOriginalDiffers(goal));
      setRemoteNotice(null);
    } else {
      setRemoteNotice("目标已被更新，已保留你的当前草稿，保存将覆盖最新正文。");
      if (remoteOriginal !== null) {
        if (originalDraft === baseOriginal) {
          // 此前无真实锚点（虚拟基线）或用户未动锚点：远端新冻结/更新的锚点成为新基线，阶段草稿完整保留。
          setOriginalDraft(remoteOriginal);
          setBaseOriginal(remoteOriginal);
          if (draft.trim() !== remoteOriginal.trim()) setSeparateFields(true);
        } else if (!separateFields && originalDraft.trim() !== draft.trim()) {
          // 用户此前改过锚点草稿且远端到达后两端已分叉：也自动展开，避免单栏隐藏 originalDraft。
          setSeparateFields(true);
        }
      }
    }
  }, [goal, draft, baseText, originalDraft, baseOriginal]);

  const updateLinkedDraft = (value: string) => {
    setDraft(value);
    // R1 MF-02：历史无锚点旧文档与新建目标只更新阶段草稿，不写入/改写 originalDraft，绝不提前冻结锚点。
    // R2-MF-01 写入硬守卫：只有已有真实锚点、仍处同步单栏、锚点基线已对齐远端当前锚点、且 originalDraft 与 draft 原本一致时
    // 才同步更新 originalDraft；只要两端已不一致或基线尚未对齐远端刚冻结的锚点，绝不覆写 originalDraft。
    const existingOriginal = goalOriginalText(goal);
    const canSyncAnchorDraft = hasOriginalAnchor && !separateFields && existingOriginal !== null
      && baseOriginal.trim() === existingOriginal.trim()
      && originalDraft.trim() === draft.trim();
    if (canSyncAnchorDraft) setOriginalDraft(value);
  };

  const toggleSeparate = () => {
    if (operating.current) return;
    // R1 MF-01：仅已存在原始锚点的文档可分开/合并；两者 trim 后不等时硬守卫拒绝关回，且绝不再用阶段草稿覆写 originalDraft。
    if (!hasOriginalAnchor) return;
    if (separateFields && originalDraft.trim() !== draft.trim()) return;
    setSeparateFields(prev => !prev);
  };

  const resetDraft = () => {
    if (!goal) return;
    const anchor = goalOriginalText(goal) ?? goal.text;
    setDraft(goal.text);
    setBaseText(goal.text);
    setOriginalDraft(anchor);
    setBaseOriginal(anchor);
    setSeparateFields(goalOriginalDiffers(goal));
    setRemoteNotice(null);
    setError(null);
  };

  async function save(): Promise<boolean> {
    const stage = draft.trim();
    const trimmedOriginal = originalDraft.trim();
    // R1 MF-02：仅已有 originalGoal 的文档需要校验/发送锚点；旧文档与新建目标只校验阶段正文。
    if (!stage || (hasOriginalAnchor && !trimmedOriginal) || operating.current) return false;
    operating.current = true; setBusy(true); setError(null);
    try {
      // R214 + R1 MF-02 + R2-MF-01 保存前再次核对：仅当已有原始锚点且用户实际把它改到与原值不同（trim 后比较）时才传 originalGoal；
      // 若 originalDraft.trim() === existingOriginalTrimmed（如 AI 刚冻结的 OLD 仍完好保留在锚点草稿）则绝不传 originalGoal；
      // 仅修改当前阶段计划省略该字段；历史无锚点旧文档单栏改字绝不传 originalGoal（不偷偷冻结）。
      const existingOriginal = hasOriginalAnchor ? goalOriginalText(goal)! : null;
      let originalGoalToSend: string | undefined;
      const anchorTrulyEditedByUser = existingOriginal !== null && trimmedOriginal !== existingOriginal.trim();
      if (goal && anchorTrulyEditedByUser) {
        originalGoalToSend = trimmedOriginal;
      }
      const result = goal
        ? await call({
            agentId, action: "update", text: stage, notify,
            ...(originalGoalToSend !== undefined ? { originalGoal: originalGoalToSend } : {}),
          })
        : await call({ agentId, action: "set", text: stage, notify });
      // 保存成功：以权威保存文档刷新基线与草稿（去首尾空白归一），清空远程更新提示。
      const savedGoal = result.goal ?? null;
      const savedText = savedGoal?.text ?? stage;
      // 旧文档若服务端未返回 originalGoal，仅将本地虚拟基线同步为新正文以便后续继续单栏编辑；真实持久化仍无锚点。
      const savedAnchor = goalOriginalText(savedGoal) ?? originalGoalToSend ?? (hasOriginalAnchor ? existingOriginal! : savedText);
      setBaseText(savedText); setDraft(savedText);
      setBaseOriginal(savedAnchor); setOriginalDraft(savedAnchor);
      setSeparateFields(savedAnchor.trim() !== savedText.trim());
      setRemoteNotice(null);
      onSaved?.(savedGoal, notify);
      return true;
    } catch (e) {
      setError(formatDisplayError(e));
      return false;
    } finally {
      operating.current = false; setBusy(false);
    }
  }

  const draftsDiverged = originalDraft.trim() !== draft.trim();
  const canCollapseSeparate = !separateFields || !draftsDiverged;
  const separateFieldsLocked = separateFields && draftsDiverged;
  const canSeparate = hasOriginalAnchor && baseOriginal.trim() === baseText.trim() && baseText.trim().length > 0;
  return {
    draft, setDraft,
    originalDraft, setOriginalDraft,
    updateLinkedDraft,
    hasOriginalAnchor, separateFields, toggleSeparate, canSeparate,
    draftsDiverged, canCollapseSeparate, separateFieldsLocked, resetDraft,
    notify, setNotify, busy, error, remoteNotice, save,
  };
}
type GoalEditorState = ReturnType<typeof useGoalEditorState>;

/** 编辑器可滚动内容：双字段/同步单栏输入 + 可选分开编辑开关 + 通知开关 + 脱敏提示。
 * autoGrow=true 供 Command Center 全屏 GoalEditScreen 使用：关闭输入框内部滚动，由外层唯一 ScrollView 承担长文本滚动；
 * 其余嵌入场景保持既有 bounded/maxHeight 变体零回归。 */
function GoalEditorFields({ state, theme, layout, bounded = false, autoGrow = false, showMessages = true }: {
  state: GoalEditorState;
  theme: PluginTheme;
  layout: { compact: boolean };
  bounded?: boolean;
  autoGrow?: boolean;
  showMessages?: boolean;
}) {
  const c = theme.colors;
  const compact = layout.compact;
  const m = trackMetrics(compact);
  const base = fontSizeOf(theme, "base", compact ? 15 : 14);
  const sm = fontSizeOf(theme, "sm", compact ? 13 : 12);
  const { draft, originalDraft, separateFields, hasOriginalAnchor, separateFieldsLocked, canSeparate, notify, setNotify, busy, error, remoteNotice } = state;
  const baseInputStyle = {
    color: c.foreground,
    fontSize: base,
    borderWidth: 1,
    borderColor: c.border,
    borderRadius: m.radius,
    padding: 10,
    textAlignVertical: "top" as const,
  };
  const fieldStyle = autoGrow
    ? { ...baseInputStyle, minHeight: compact ? 120 : 112 }
    : { ...baseInputStyle, minHeight: bounded ? 88 : compact ? 120 : 96, maxHeight: bounded ? (compact ? 180 : 150) : 240 };
  const fieldLabelStyle = { fontSize: sm, color: c.foreground };
  const fieldHintStyle = { fontSize: sm, color: c.foregroundMuted };
  return (
    <View style={{ gap: m.gap }}>
      {showMessages && !!remoteNotice && <Text accessibilityLabel="目标远程更新提示" style={{ fontSize: sm, color: c.foregroundMuted }}>{remoteNotice}</Text>}
      {showMessages && !!error && <Text accessibilityRole="alert" style={{ fontSize: sm, color: c.statusWarning }}>{error}</Text>}
      {separateFields ? (
        <>
          <View testID="goal-edit-original-field" style={{ gap: 4 }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
              <Icon name="Lock" size={m.statusIcon} color={c.foregroundMuted} />
              <Text style={fieldLabelStyle}>原始目标（锚点）</Text>
            </View>
            <Text style={fieldHintStyle}>用户设定的长期方向；仅用户本人可手动修订，AI 无法改写。</Text>
            <TextInput
              accessibilityLabel="原始目标（锚点）"
              multiline
              scrollEnabled={autoGrow ? false : undefined}
              value={originalDraft}
              onChangeText={state.setOriginalDraft}
              editable={!busy}
              placeholder="输入不可被 AI 改写的原始目标锚点…"
              placeholderTextColor={c.foregroundMuted}
              style={fieldStyle}
            />
          </View>
          <View testID="goal-edit-stage-field" style={{ gap: 4 }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
              <Icon name="Target" size={m.statusIcon} color={c.foregroundMuted} />
              <Text style={fieldLabelStyle}>当前阶段计划</Text>
            </View>
            <Text style={fieldHintStyle}>AI 可在执行中继续整理与迭代更新，不会改动上方原始目标锚点。</Text>
            <TextInput
              accessibilityLabel="当前阶段计划"
              multiline
              scrollEnabled={autoGrow ? false : undefined}
              value={draft}
              onChangeText={state.setDraft}
              editable={!busy}
              placeholder="输入当前阶段计划…"
              placeholderTextColor={c.foregroundMuted}
              style={fieldStyle}
            />
          </View>
        </>
      ) : (
        <>
          {hasOriginalAnchor && (
            <Text style={fieldHintStyle}>原始目标锚点与当前阶段计划当前一致，默认同步编辑；需要分别修改时可开启下方开关。</Text>
          )}
          <TextInput
            accessibilityLabel="会话目标全文"
            multiline
            scrollEnabled={autoGrow ? false : undefined}
            value={draft}
            onChangeText={state.updateLinkedDraft}
            editable={!busy}
            placeholder={canSeparate ? "输入原始目标与当前阶段计划…" : "输入本次会话要持续执行的目标…"}
            placeholderTextColor={c.foregroundMuted}
            style={fieldStyle}
          />
        </>
      )}
      {hasOriginalAnchor && (
        <>
          <Pressable
            accessibilityRole="switch"
            accessibilityLabel="分开编辑原始目标与当前阶段计划"
            accessibilityState={{ checked: separateFields, disabled: busy || separateFieldsLocked }}
            disabled={busy || separateFieldsLocked}
            onPress={state.toggleSeparate}
            style={{ flexDirection: "row", alignItems: "center", gap: m.gap, paddingVertical: m.rowPaddingV, paddingHorizontal: m.rowPaddingH, minHeight: m.rowMinHeight, borderRadius: m.radius, opacity: busy || separateFieldsLocked ? 0.65 : 1 }}
          >
            <Icon name={separateFields ? "CheckSquare" : "Square"} size={m.statusIcon} color={separateFields ? c.accent : c.foregroundMuted} />
            <Text style={{ flex: 1, fontSize: sm, color: c.foreground }}>分开编辑原始目标与当前阶段计划</Text>
          </Pressable>
          {separateFieldsLocked && (
            <Text testID="goal-separate-locked-hint" style={{ fontSize: sm, color: c.foregroundMuted }}>
              原始目标与当前阶段计划内容已不同，需分别编辑
            </Text>
          )}
        </>
      )}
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
    </View>
  );
}

/** 编辑器按钮行：「取消或返回 / 保存目标」同行并排（Command Center 全屏编辑屏专用）。 */
function GoalEditorActions({ state, theme, layout, onBack, backAccessibilityLabel = "返回目标详情" }: {
  state: GoalEditorState;
  theme: PluginTheme;
  layout: { compact: boolean };
  onBack?: () => void;
  backAccessibilityLabel?: string;
}) {
  const c = theme.colors;
  const compact = layout.compact;
  const m = trackMetrics(compact);
  const base = fontSizeOf(theme, "base", compact ? 15 : 14);
  const { draft, originalDraft, hasOriginalAnchor, busy, save } = state;
  // R1 MF-02：历史无锚点旧文档/新建目标只校验阶段正文；只有已有原始锚点的文档才要求锚点非空。
  const invalid = !draft.trim() || (hasOriginalAnchor && !originalDraft.trim());
  return (
    <View style={{ flexDirection: "row", justifyContent: "flex-end", alignItems: "center", flexWrap: "wrap", gap: m.gap }}>
      {onBack ? (
        <ActionButton label={compact ? "取消" : "返回"} accessibilityLabel={backAccessibilityLabel} onPress={onBack} theme={theme} layout={layout} disabled={busy} />
      ) : null}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="保存会话目标"
        disabled={busy || invalid}
        onPress={() => void save()}
        style={({ pressed }) => ({
          minHeight: 36,
          alignItems: "center",
          justifyContent: "center",
          paddingVertical: 8,
          paddingHorizontal: 14,
          borderRadius: m.radius,
          backgroundColor: pressed ? c.surface2 : c.accent,
          opacity: busy || invalid ? 0.5 : 1,
        })}
      >
        <Text style={{ fontSize: base, color: c.accentForeground }}>{busy ? "保存中…" : "保存目标"}</Text>
      </Pressable>
    </View>
  );
}

/** 全屏设置屏编辑器（Command Center）：输入区 + 按钮行，行为与派单 74 完全一致（R214 双字段同步扩展）。
 * scrollable=true（GoalEditScreen 专用）：双字段输入随内容自然撑高，由唯一外层 ScrollView 承担长文本滚动，
 * 「保存目标」按钮固定在底部始终可见，避免 390×844 手机/桌面长文时按钮被顶出可视区或输入区被压成小窗。 */
export function GoalEditor({ agentId, theme, layout, goal, bounded = false, scrollable = false, onBack, onSaved }: {
  agentId: string;
  theme: PluginTheme;
  layout: { compact: boolean };
  goal: GoalDoc | null;
  bounded?: boolean;
  scrollable?: boolean;
  onBack?: () => void;
  onSaved?: (doc: GoalDoc | null, notify: boolean) => void;
}) {
  const state = useGoalEditorState(agentId, goal, onSaved);
  const m = trackMetrics(layout.compact);
  const c = theme.colors;
  const sm = fontSizeOf(theme, "sm", layout.compact ? 13 : 12);
  if (scrollable) {
    return (
      <>
        <ScrollView
          testID="goal-edit-scroll"
          style={{ flex: 1, minHeight: 0 }}
          contentContainerStyle={{ paddingBottom: 4 }}
          keyboardShouldPersistTaps="handled"
        >
          <GoalEditorFields state={state} theme={theme} layout={layout} bounded={bounded} autoGrow showMessages={false} />
        </ScrollView>
        {/* 远程更新温和提示/保存失败脱敏错误固定于滚动区与按钮之间：长文滚到底部保存失败也立即可见。 */}
        {!!state.remoteNotice && <Text accessibilityLabel="目标远程更新提示" style={{ fontSize: sm, color: c.foregroundMuted }}>{state.remoteNotice}</Text>}
        {!!state.error && <Text accessibilityRole="alert" style={{ fontSize: sm, color: c.statusWarning }}>{state.error}</Text>}
        <GoalEditorActions state={state} theme={theme} layout={layout} onBack={onBack} />
      </>
    );
  }
  return (
    <View style={{ gap: m.gap }}>
      <GoalEditorFields state={state} theme={theme} layout={layout} bounded={bounded} />
      <GoalEditorActions state={state} theme={theme} layout={layout} onBack={onBack} />
    </View>
  );
}

/** 胶囊弹层（派单 79 / 83 / R36 只读 Markdown / R214 只读双层锚点与阶段计划展示）：
 * 顶部固定操作区（状态/进度 + 暂停·继续/清除两个正交按钮 + 错误位 + 分隔线）
 * → 中间唯一可滚动正文（只读官方 Markdown 单/双区）→ 底部紧凑元信息行。
 * R214：绝不在此弹层内提供编辑入口；双字段手动编辑只在 Command Center GoalEditScreen。 */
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

  /** R82（派单 226）：目标胶囊切槽位后关闭旧槽位持有的桌面弹层（R36 只读面板原条件）。 */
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
  const originalText = goalOriginalText(goal);
  const distinctOriginal = goalOriginalDiffers(goal);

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
          {/* 顶部固定区：查看/确认清除共用同一三段骨架，原地切换零跳动。flexShrink: 0 永不被长目标顶出裁切边界。 */}
          <View testID="goal-panel-header" style={{ flexShrink: 0, gap: m.gap }}>
            {/* 第一行：执行状态（含等待重试原因+本地时间/停止原因）+ 已续跑 N 次（不限总次数）。 */}
            <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: m.gap }}>
              {runtime && (
                <Text style={{ fontSize: sm, color: statusColor }}>
                  {`执行：${goalRuntimeDetailText(runtime)}`}
                </Text>
              )}
              <Text style={{ fontSize: sm, color: c.foregroundMuted }}>{`已续跑 ${goal.continuationCount} 次`}</Text>
            </View>
            {/* 第二行：按钮槽。R36 只读查看态严格两正交按钮（暂停/继续、清除）；确认清除态确认/取消。兄弟 Pressable 绝不嵌套。 */}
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
                {showResume
                  ? actionButton("继续", "继续目标模式", () => void resume(), false, busy, "Play")
                  : actionButton("暂停", "暂停目标模式", () => void pause(), false, busy, "Pause")}
                {/* 批注 2：退出按钮统一改名「清除」对齐 Codex clear；RPC 仍发 action delete（协议不变）。 */}
                {actionButton("清除", "清除会话目标", () => setMode("confirm-delete"), true, busy, "Trash2")}
              </View>
            )}
            {/* 固定错误/提示位：只读态暂停/继续等错误钉在头部可见。 */}
            {!!error && <Text accessibilityRole="alert" style={{ fontSize: sm, color: c.statusWarning }}>{error}</Text>}
            {!!hint && <Text style={{ fontSize: sm, color: c.foregroundMuted }}>{hint}</Text>}
            {/* 1px 分隔线（原位不动）。 */}
            <View style={{ height: 1, backgroundColor: c.border }} />
          </View>
          {/* 中间唯一可滚动区：同一个 ScrollView 实例，查看/确认清除切态零卸载/零重挂载。
              flex: 1 / minHeight: 0（弹性滚动器 flexible=true），由宿主 440px / 手机抽屉高度统一约束。
              铁律：contentContainerStyle 仅 paddingBottom: 4，绝不设 flexGrow: 1（防短目标误拉满宿主有界高度）。 */}
          <ScrollView
            testID="goal-panel-scroll"
            style={{ flex: 1, minHeight: 0 }}
            contentContainerStyle={{ paddingBottom: 4 }}
            keyboardShouldPersistTaps="handled"
          >
            {distinctOriginal ? (
              <>
                <View testID="goal-original-section" style={{ gap: 4 }}>
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                    <Icon name="Lock" size={m.statusIcon} color={c.foregroundMuted} />
                    <Text accessibilityRole="header" style={{ fontSize: sm, fontWeight: "600", color: c.foreground }}>原始目标（已锁定 · AI 不可改）</Text>
                  </View>
                  <Markdown>{originalText!}</Markdown>
                </View>
                <View testID="goal-stage-divider" style={{ height: 1, backgroundColor: c.border, marginVertical: m.gap }} />
                <View testID="goal-stage-section" style={{ gap: 4 }}>
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                    <Icon name="Target" size={m.statusIcon} color={c.foregroundMuted} />
                    <Text accessibilityRole="header" style={{ fontSize: sm, fontWeight: "600", color: c.foreground }}>当前阶段计划</Text>
                  </View>
                  <Markdown>{goal.text}</Markdown>
                </View>
              </>
            ) : originalText !== null ? (
              <View testID="goal-single-section" style={{ gap: 4 }}>
                <Text testID="goal-anchor-badge" style={{ fontSize: sm, color: c.foregroundMuted }}>原始目标已锁定</Text>
                <Markdown>{goal.text}</Markdown>
              </View>
            ) : (
              /* 历史旧文档无 originalGoal：与 v0.8.20 完全一致，仅渲染一份官方 Markdown 正文。 */
              <Markdown>{goal.text}</Markdown>
            )}
          </ScrollView>
          {/* 底部固定元信息行：状态 · Provider · 模型。 */}
          <Text testID="goal-panel-meta" style={{ fontSize: sm, color: c.foregroundMuted, flexShrink: 0 }}>
            {`状态：${STATUS_LABEL[goal.status]} · Provider：${goal.lastActiveProvider ?? "未知"} · 模型：${goal.lastActiveModel ?? "默认"}`}
          </Text>
        </>
      )}
    </View>
  );
}

/** Command Center「设置会话目标」打开的屏幕：无目标时创建，有目标时编辑（R214 支持双字段锚点/阶段计划）。 */
export function GoalEditScreen({ theme, layout, params }: PluginScreenProps) {
  const agentId = params.agentId ?? "";
  const goal = useGoalView(agentId);
  const [saved, setSaved] = useState<null | "notified" | "quiet">(null);
  const c = theme.colors;
  const base = fontSizeOf(theme, "base", layout.compact ? 15 : 14);
  const sm = fontSizeOf(theme, "sm", layout.compact ? 13 : 12);
  return (
    <View style={{ flex: 1, minHeight: 0, padding: layout.compact ? 16 : 24, gap: 12, backgroundColor: c.surface0 }}>
      <Text style={{ fontSize: base, color: c.foreground }}>{goal ? "编辑会话目标" : "设置会话目标"}</Text>
      {!agentId ? (
        <Text style={{ fontSize: sm, color: c.foregroundMuted }}>缺少会话参数，请从会话上下文打开。</Text>
      ) : (
        <>
          {/* 派单 100-C SW-1：仅按 agentId 键控——远程 revision 更新不再 remount 丢草稿，
              草稿保护与温和提示由 useGoalEditorState 的 baseText/baseOriginal 基线策略接管。 */}
          <GoalEditor key={agentId} agentId={agentId} theme={theme} layout={layout} goal={goal} scrollable onSaved={(_doc, notify) => setSaved(notify ? "notified" : "quiet")} />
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
