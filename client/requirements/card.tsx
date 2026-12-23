import { Pressable, Text, View } from "react-native";
import { Icon } from "@getpaseo/plugin/client/ui";
import type { PluginTheme } from "@getpaseo/plugin";
import type { RequirementItem, RequirementSize } from "../../shared/contracts";
import { effectiveBlockedBy, isMergedRequirement, partitionRequirements } from "../../shared/requirements";
import { EXTRA_MUTED_OPACITY, fontSizeOf, textLineHeight, trackMetrics } from "./theme";

/**
 * 需求清单列表：对齐 Paseo v0.21.4 原生「任务 / 子代理」轨道面板的行框架
 * （composer/tracks.tsx trackRow：marginHorizontal 4 / paddingHorizontal 8 /
 * paddingVertical 触屏 8 鼠标 4 / minHeight 触屏 44 鼠标 32 / gap 8 / radius 6）。
 * 派单 169（R66）：折叠态在标题正下方增加一行克制元信息——剩余工作量大小徽标、remaining 还差什么、
 * 被阻塞时显示「等待 Rx」；展开态在备注上方逐条展示阻塞依据 evidence。仍无行背景、无竖条、无可见编号。
 * 派单 171（R69）：元信息只展示有实际信息量的内容——仅显式设置的 size 才画大小徽标（未设不画默认「中」；
 * 排序函数 requirementSizeOf / sortRequirements 仍按默认 medium，不变）；仅 remaining.trim() 非空才画
 * 「还差：…」，为空绝不画「还差：未填写」；已关闭（done/cancelled）不再画剩余大小与还差，只按需保留
 * 「批次：…」「已并入 Rx」等历史标签；无任何可显示元信息时整行不渲染元信息 View（不占 marginTop 与行高）。
 * 追加一（合并与编批）：有 batch 的行显示同一「批次：xxx」标签；已并入项收在已关闭区显示「已并入 Rx」，
 * 折叠态保留原题，展开态额外显示「原要求：detail」与保留的判据/历史；仅展示不提供拖动或编辑。
 * 行框架是普通 View（承载轨道几何）；仅标题行 [图标 + 标题] 是 Pressable
 * （accessibilityRole="button" + accessibilityState.expanded），点击原地手风琴展开单条
 * expandedId（仅展开一条，再点收起）。展开块是标题行 Pressable 的兄弟节点而非子节点：
 * 杜绝 RN Web 下关单按钮点击冒泡触发外层 onToggle，也杜绝读屏（VoiceOver/TalkBack）
 * 外层 accessible 吞掉内部按钮。展开态在标题正下方（左缩进 statusIcon + gap 对齐标题）
 * 展示完成标准（派单 77 R24：item.doneWhen 非空时在 latestNote 上方渲染一行
 * 「完成标准：…」，同左缩进、克制次要字色；旧条目无 doneWhen 不渲染）与 latestNote，
 * 仅未完成条目（pending/in_progress/waiting）额外渲染克制的
 * 「标记完成 / 取消需求」两个行内按钮，受面板统一 busy 锁保护。
 * 未完成置顶、已结束沉底：顺序完全取自 pure sortRequirements（唯一实现，经 partitionRequirements）：
 * 可推进在前（用户指定优先→剩余量小到大→已开始先于未开始→编号），被阻塞/等用户在中间后段，
 * closed 组（done → cancelled）在下；当且仅当两组均非空时中间放一条
 * 原生 MenuSeparator 式分隔线（height 1、marginVertical 4、border 色、无左右缩进）。
 * item.id 保留在 accessibilityLabel 中供无障碍与定位使用。
 */
export function RequirementCard({ items, theme, compact = false, expandedId = null, onToggle, busy = false, onSetStatus }: {
  items: readonly RequirementItem[];
  theme: PluginTheme;
  compact?: boolean;
  expandedId?: string | null;
  onToggle?: (itemId: string) => void;
  busy?: boolean;
  onSetStatus?: (itemId: string, status: "done" | "cancelled") => void;
}) {
  const colors = theme.colors;
  const { open, closed } = partitionRequirements(items);
  const byId = new Map(items.map(entry => [entry.id, entry]));
  const rowProps = { theme, compact, expandedId, onToggle, busy, onSetStatus, byId };
  return (
    <View>
      {open.map(item => <RequirementRow key={item.id} item={item} {...rowProps} />)}
      {open.length > 0 && closed.length > 0 && (
        <View style={{ height: 1, marginVertical: 4, backgroundColor: colors.border }} />
      )}
      {closed.map(item => <RequirementRow key={item.id} item={item} {...rowProps} />)}
    </View>
  );
}

const STATUS_LABEL: Record<RequirementItem["status"], string> = {
  pending: "待办",
  in_progress: "进行中",
  waiting: "待确认",
  done: "已完成",
  cancelled: "已取消",
};

/** 剩余工作量大小的面板短标签（派单169 R66）：仅用宿主主题字号/颜色，紧凑不溢出。 */
const SIZE_LABEL: Record<RequirementSize, string> = { small: "小", medium: "中", large: "大" };

/**
 * 一条轨道行。外层普通 View 承载轨道几何并用 justifyContent:"center"（纵向主轴）让单行内容在
 * minHeight 内垂直居中；仅标题行是 Pressable（accessible/button/expanded），其内层
 * row + alignItems:"flex-start" 保证多行标题时状态图标贴首行。展开块与标题行 Pressable
 * 平级（兄弟节点），内部关单按钮绝不嵌套在标题行 Pressable 内。
 * 图标盒高度 = 标题行高，图标在盒内居中：单行时与文字中线对齐，多行时与首行中线对齐。
 * 折叠态视觉与 v0.2.2 已验收样式完全一致（无按压填充、无行背景）；展开态仅在标题下方
 * 追加备注与（未完成条目的）手动关单按钮，不改变标题行本身。
 */
function RequirementRow({ item, theme, compact, expandedId, onToggle, busy, onSetStatus, byId }: {
  item: RequirementItem;
  theme: PluginTheme;
  compact: boolean;
  expandedId?: string | null;
  onToggle?: (itemId: string) => void;
  busy?: boolean;
  onSetStatus?: (itemId: string, status: "done" | "cancelled") => void;
  byId: ReadonlyMap<string, RequirementItem>;
}) {
  const colors = theme.colors;
  const m = trackMetrics(compact);
  const base = fontSizeOf(theme, "base", compact ? 15 : 14);
  const sm = fontSizeOf(theme, "sm", compact ? 13 : 12);
  const lineHeight = textLineHeight(base);
  const emphasized = item.status === "in_progress" || item.status === "waiting";
  const closed = item.status === "done" || item.status === "cancelled";
  const merged = isMergedRequirement(item);
  const mergedTarget = merged ? item.mergedInto!.trim() : null;
  const mergedLabel = mergedTarget ? `已并入 ${mergedTarget}` : null;
  const statusText = mergedLabel ?? STATUS_LABEL[item.status];
  const batchLabel = item.batch?.trim() ? `批次：${item.batch.trim()}` : null;
  const expanded = expandedId === item.id;
  const note = item.latestNote && item.latestNote.trim() ? item.latestNote : "暂无进展备注";
  // 派单 171（R69）：未显式设置 size 的旧数据不画默认兜底的「中」徽标（排序仍按 medium，见 shared/requirements.ts）；
  // 已关闭条目不再展示剩余工作量大小与还差，只保留有历史意义的批次/已并入标签。
  const sizeLabel = !closed && item.size !== undefined ? SIZE_LABEL[item.size] : null;
  const remainingText = !closed && item.remaining?.trim() ? item.remaining.trim() : null;
  // 已关闭/已并入行不再展示等待标签或依据；只有仍开放的阻塞项可提示/展开依据。
  const blockers = closed ? [] : effectiveBlockedBy(item, byId);
  const blockedLabel = blockers.length > 0 ? `等待 ${blockers.map(entry => entry.id).join("、")}` : null;
  // 没有任何实际要显示的元信息时整行不渲染元信息 View（连 marginTop: 2 都不占，保持列表紧凑）。
  const hasMeta = batchLabel !== null || mergedLabel !== null || sizeLabel !== null || blockedLabel !== null || remainingText !== null;
  const metaLineHeight = textLineHeight(sm);
  return (
    <View
      style={{
        marginHorizontal: m.rowMarginH,
        paddingHorizontal: m.rowPaddingH,
        paddingVertical: m.rowPaddingV,
        minHeight: m.rowMinHeight,
        justifyContent: "center",
      }}
    >
      <Pressable
        accessible
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        accessibilityLabel={`${item.id} ${item.title}，${statusText}`}
        onPress={() => onToggle?.(item.id)}
      >
        <View style={{ flexDirection: "row", alignItems: "flex-start", gap: m.gap }}>
          <View
            style={{
              width: m.statusIcon,
              height: lineHeight,
              alignItems: "center",
              justifyContent: "center",
              flexShrink: 0,
              opacity: emphasized ? undefined : EXTRA_MUTED_OPACITY,
            }}
          >
            <StatusIcon status={item.status} theme={theme} size={m.statusIcon} />
          </View>
          {/* 标题 + 元信息同列：标题仍完整换行不截断；元信息行紧贴标题下方（仅 2 间距），
              批次标签 / 已并入 Rx / 大小徽标 / 等待 Rx / 还差什么 按可用宽度自动换行，390 窄宽与长文本不溢出。 */}
          <View style={{ flex: 1, minWidth: 0 }}>
            <Text
              style={{
                fontSize: base,
                lineHeight,
                fontWeight: "400",
                color: emphasized ? colors.foreground : colors.foregroundMuted,
                opacity: closed ? EXTRA_MUTED_OPACITY : undefined,
                textDecorationLine: closed ? "line-through" : "none",
              }}
            >
              {item.title}
            </Text>
            {hasMeta && (
              <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", columnGap: 6, rowGap: 2, marginTop: 2 }}>
                {batchLabel ? (
                  <Text style={{ fontSize: sm, lineHeight: metaLineHeight, fontWeight: "400", color: colors.accent, flexShrink: 0 }}>{batchLabel}</Text>
                ) : null}
                {mergedLabel ? (
                  <Text style={{ fontSize: sm, lineHeight: metaLineHeight, fontWeight: "400", color: colors.statusWarning, flexShrink: 0 }}>{mergedLabel}</Text>
                ) : null}
                {sizeLabel ? (
                  <View style={{ paddingHorizontal: 6, borderRadius: m.radius, backgroundColor: colors.surface2, flexShrink: 0 }}>
                    <Text style={{ fontSize: sm, lineHeight: metaLineHeight, fontWeight: "400", color: colors.foregroundMuted }}>{sizeLabel}</Text>
                  </View>
                ) : null}
                {blockedLabel ? (
                  <Text style={{ fontSize: sm, lineHeight: metaLineHeight, fontWeight: "400", color: colors.statusWarning, flexShrink: 0 }}>{blockedLabel}</Text>
                ) : null}
                {/* 仅 remaining.trim() 非空时渲染；以 flexBasis 0 + flexGrow 1 占满徽标/等待标签右侧余宽并在自身内换行，
                    长文本不会把徽标单独挤成一行产生多余留白；极窄时仍可整体换行。 */}
                {remainingText ? (
                  <Text style={{ fontSize: sm, lineHeight: metaLineHeight, fontWeight: "400", color: colors.foregroundMuted, flexGrow: 1, flexBasis: 0, flexShrink: 1, minWidth: 0 }}>{`还差：${remainingText}`}</Text>
                ) : null}
              </View>
            )}
          </View>
        </View>
      </Pressable>
      {/* 展开块是标题行 Pressable 的兄弟节点：关单按钮不嵌套在可按压标题行内，
          RN Web 点击不冒泡触发收起，读屏不会吞掉内部按钮。 */}
      {expanded && (
        <View style={{ marginLeft: m.statusIcon + m.gap, marginTop: 4 }}>
          {/* 派单169 追加一：已并入项可展开查看原要求正文（原文原样保留，不拼接进目标正文）。 */}
          {merged && item.detail.trim() ? (
            <Text style={{ fontSize: sm, fontWeight: "400", color: colors.foregroundMuted }}>{`原要求：${item.detail}`}</Text>
          ) : null}
          {/* 派单169 R66：被阻塞条目展开后逐条展示等待依据（具体代码位置/接口/同一处代码文件）；
              旧条目或未阻塞条目不渲染任何依据行。 */}
          {blockers.map(entry => (
            <Text key={entry.id} style={{ fontSize: sm, fontWeight: "400", color: colors.foregroundMuted }}>{`等待 ${entry.id} 的依据：${entry.evidence}`}</Text>
          ))}
          {/* 派单 77（R24）：完成判据克制展示——做到哪一步即关单一目了然；
              折叠态零变化，旧条目无 doneWhen 时不渲染该行。 */}
          {item.doneWhen?.trim() ? (
            <Text style={{ fontSize: sm, fontWeight: "400", color: colors.foregroundMuted }}>{`完成标准：${item.doneWhen.trim()}`}</Text>
          ) : null}
          <Text style={{ fontSize: sm, fontWeight: "400", color: colors.foregroundMuted }}>{note}</Text>
          {/* 仅未完成条目可手动关单；已结束条目只展示备注，不渲染任何按钮。 */}
          {!closed && (
            <View style={{ flexDirection: "row", gap: m.gap, marginTop: 6 }}>
              <RowActionButton
                label="标记完成"
                icon="Check"
                accessibilityLabel={`标记完成 ${item.id}`}
                disabled={busy === true}
                onPress={() => onSetStatus?.(item.id, "done")}
                theme={theme}
                compact={compact}
              />
              <RowActionButton
                label="取消需求"
                icon="X"
                accessibilityLabel={`取消需求 ${item.id}`}
                disabled={busy === true}
                onPress={() => onSetStatus?.(item.id, "cancelled")}
                theme={theme}
                compact={compact}
              />
            </View>
          )}
        </View>
      )}
    </View>
  );
}

/** 展开态的行内关单按钮：克制描边样式，compact（移动端底抽屉）触控高度 ≥ 36。 */
function RowActionButton({ label, icon, accessibilityLabel, disabled, onPress, theme, compact }: {
  label: string;
  icon: string;
  accessibilityLabel: string;
  disabled: boolean;
  onPress: () => void;
  theme: PluginTheme;
  compact: boolean;
}) {
  const colors = theme.colors;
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
        borderColor: colors.border,
        backgroundColor: pressed ? colors.surface2 : "transparent",
        opacity: disabled ? EXTRA_MUTED_OPACITY : undefined,
      })}
    >
      <Icon name={icon} size={m.actionIcon} color={colors.foregroundMuted} />
      <Text style={{ fontSize: sm, color: colors.foregroundMuted }}>{label}</Text>
    </Pressable>
  );
}

/** 状态图标与原生 task-list-row.tsx 同名同尺寸（Lucide，size 16）：
 * 待办 Circle / 进行中 CircleDot / 待确认 Clock / 已完成 CircleCheck / 已取消 CircleX。
 * 颜色近似：待办/已完成/已取消 foregroundMuted（盒上 opacity 0.6 近似 foregroundExtraMuted），
 * 进行中 accent（近似 statusDotRunning，插件主题未暴露）；待确认 statusWarning 且不降不透明度，
 * 标题用 foreground，与进行中的 CircleDot/accent 明显区分。 */
function StatusIcon({ status, theme, size }: { status: RequirementItem["status"]; theme: PluginTheme; size: number }) {
  const colors = theme.colors;
  if (status === "in_progress") return <Icon name="CircleDot" size={size} color={colors.accent} />;
  if (status === "waiting") return <Icon name="Clock" size={size} color={colors.statusWarning} />;
  if (status === "done") return <Icon name="CircleCheck" size={size} color={colors.foregroundMuted} />;
  if (status === "cancelled") return <Icon name="CircleX" size={size} color={colors.foregroundMuted} />;
  return <Icon name="Circle" size={size} color={colors.foregroundMuted} />;
}
