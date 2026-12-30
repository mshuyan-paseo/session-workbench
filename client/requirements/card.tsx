import { Platform, Pressable, Text, View } from "react-native";
import { Icon } from "@getpaseo/plugin/client/ui";
import type { PluginTheme } from "@getpaseo/plugin";
import type { RequirementItem, RequirementLiveFacts } from "../../shared/contracts";
import {
  deriveRequirementLiveSubline,
  effectiveBlockedBy,
  isMergedRequirement,
  mergedRequirementIdsOf,
  parseRequirementEmphasis,
  partitionRequirements,
  stripRequirementEmphasis,
  type RequirementLiveSublineTone,
} from "../../shared/requirements";
import { EXTRA_MUTED_OPACITY, fontSizeOf, textLineHeight, trackMetrics } from "./theme";

/** R243：副行严格单行尾部省略；RN Web 除 numberOfLines/ellipsizeMode 外显式补齐 CSS 兼容属性。 */
const SUBLINE_WEB_SINGLE_LINE_STYLE: any = Platform.OS === "web"
  ? { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }
  : {};

/**
 * 需求清单列表：对齐 Paseo v0.21.4 原生「任务 / 子代理」轨道面板的行框架
 * （composer/tracks.tsx trackRow：marginHorizontal 4 / paddingHorizontal 8 /
 * paddingVertical 触屏 8 鼠标 4 / minHeight 触屏 44 鼠标 32 / gap 8 / radius 6）。
 * 派单 169（R66）曾按剩余工作量在标题下追加大小徽标/剩余量/等待标签；派单 171（R69）先去掉了
 * 未填写与默认「中」的占位。派单 176（R71）按用户明确纠偏彻底精简：
 *  需求卡片不向用户展示大中小与「还差：…」，折叠列表只简洁列出有哪些需求。
 *  - 折叠态每一行只有 [状态图标 + 标题]（对齐原生任务轨道行几何，无第二行、无元信息换行容器）：
 *    不渲染 sizeLabel / remainingText / blockedLabel / batchLabel / mergedLabel，hasMeta 整块删除；
 *    标题列永远只有标题 <Text> 一个子节点；已关闭项只保留灰化删除线标题。
 *  - 展开态按需展示必要详情：原要求（仅已并入项）、已并入 Rx / 批次：xxx（如有，历史标签只在此处出现）、
 *    等待 Rx 的依据 evidence（仅开放阻塞）、完成标准 doneWhen（如有）、最新备注，以及未完成条目的
 *    「标记完成 / 取消需求」按钮；展开态同样不渲染任何大小徽标或「还差：…」。
 *  - size / remaining / blockedBy / batch / mergedInto 仍完整保留在数据结构、shared/requirements.ts
 *    排序算法与工具契约/系统提示词中，仅供 AI 内部排序调度；本组件只读展示，不改写条目、不参与排序计算。
 *  - 仍无行背景、无竖条；R243 起标题行首内联轻量次色等宽编号（与标题同一 <Text> 节点自然折行、零额外行高），
 *    副行「等 Rxxx」携带目标标题且单行尾部省略；仅展示必要详情，不提供拖动或编辑。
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
 * closed 组（done → cancelled → 已并入）在下；当且仅当两组均非空时中间放一条
 * 原生 MenuSeparator 式分隔线（height 1、marginVertical 4、border 色、无左右缩进）。
 * item.id 与状态文案（含已并入 Rx）保留在 accessibilityLabel 中供无障碍与定位使用。
 */
export function RequirementCard({ items, theme, compact = false, expandedId = null, onToggle, busy = false, onSetStatus, live = null, liveStale = false }: {
  items: readonly RequirementItem[];
  theme: PluginTheme;
  compact?: boolean;
  expandedId?: string | null;
  onToggle?: (itemId: string) => void;
  busy?: boolean;
  onSetStatus?: (itemId: string, status: "done" | "cancelled") => void;
  /** R174 + 242-SW 热修：面板按需拉取的实时事实；缺省/未到达/视图已变更/失败时传 null，由共享派生函数诚实降级。 */
  live?: RequirementLiveFacts | null;
  /** R187 r2：live 是同一会话上一次成功、当前视图重读仍在途的旧事实；只允许肯定结论，规则由共享派生函数唯一决定。 */
  liveStale?: boolean;
}) {
  const colors = theme.colors;
  const { open, closed } = partitionRequirements(items);
  const byId = new Map(items.map(entry => [entry.id, entry]));
  const rowProps = { theme, compact, expandedId, onToggle, busy, onSetStatus, byId, live, liveStale };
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

/** R152：显式免催派豁免的克制短文案（仅展开详情展示，折叠标题行保持 R71 极简几何）。 */
const WAKE_EXEMPT_LABEL: Record<NonNullable<RequirementItem["wakeExempt"]>, string> = {
  // R248：面向用户的大白话，不再泄露内部「免催派」调度术语；存储值/判定语义不变。
  umbrella: "总目标",
  window_wait: "暂缓等待",
};

/**
 * R248：标题与展开说明共用的纯内联关键词强调。
 * 只输出原始字符串与嵌套的 <Text testID="requirement-emphasis-mark">，绝不生成背景色块、圆角胶囊或 padding：
 *  - 标题未完成项：主题 accent + 600，一眼定位核心词；普通片段沿用外层颜色/字重；
 *  - 标题已关闭项：高亮仅加 600，继承外层灰化色、opacity 与删除线，不抢焦点；
 *  - 展开说明：高亮正文主色 foreground + 600，普通说明由外层保持 foregroundMuted + 400。
 * 外层 <Text> 负责字号/行高/颜色继承，因此 Web 与 iOS/Android 原生的自然折行、行盒几何完全一致。
 */
function EmphasizedText({ text, variant, closed = false, theme }: {
  text: string;
  variant: "title" | "detail";
  closed?: boolean;
  theme: PluginTheme;
}) {
  const colors = theme.colors;
  const segments = parseRequirementEmphasis(text);
  return (
    <>
      {segments.map((segment, index) => {
        if (!segment.highlighted) return segment.text;
        const style = variant === "title"
          ? (closed ? { fontWeight: "600" as const } : { color: colors.accent, fontWeight: "600" as const })
          : { color: colors.foreground, fontWeight: "600" as const };
        return (
          <Text key={`emphasis-${index}`} testID="requirement-emphasis-mark" style={style}>
            {segment.text}
          </Text>
        );
      })}
    </>
  );
}

/**
 * 一条轨道行。外层普通 View 承载轨道几何并用 justifyContent:"center"（纵向主轴）让单行内容在
 * minHeight 内垂直居中；仅标题行是 Pressable（accessible/button/expanded），其内层
 * row + alignItems:"flex-start" 保证多行标题时状态图标贴首行。展开块与标题行 Pressable
 * 平级（兄弟节点），内部关单按钮绝不嵌套在标题行 Pressable 内。
 * 图标盒高度 = 标题行高，图标在盒内居中：单行时与文字中线对齐，多行时与首行中线对齐。
 * 折叠态视觉与 v0.2.2 已验收样式完全一致（无按压填充、无行背景、只有 [状态图标 + 标题]）；
 * 派单176（R71）起展开态在标题下方按需追加：原要求（仅已并入项）、批次/已并入历史标签（如有）、
 * 等待依据（仅开放阻塞）、完成标准、最新备注与（未完成条目的）手动关单按钮；不改变标题行本身，
 * 也绝不在任何状态展示大小徽标或「还差：…」。
 */
function RequirementRow({ item, theme, compact, expandedId, onToggle, busy, onSetStatus, byId, live, liveStale }: {
  item: RequirementItem;
  theme: PluginTheme;
  compact: boolean;
  expandedId?: string | null;
  onToggle?: (itemId: string) => void;
  busy?: boolean;
  onSetStatus?: (itemId: string, status: "done" | "cancelled") => void;
  byId: ReadonlyMap<string, RequirementItem>;
  live: RequirementLiveFacts | null;
  liveStale: boolean;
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
  // R189/R233/R248：暂缓等待有可选短原因（最多 12 个用户可见字符）时，展开详情与无障碍名一并带上人话标签。
  const wakeExemptReason = item.wakeExempt === "window_wait" && typeof item.windowWaitReason === "string" ? item.windowWaitReason.trim() : "";
  const wakeExemptLabel = item.wakeExempt !== undefined
    ? (wakeExemptReason.length > 0 ? `${WAKE_EXEMPT_LABEL[item.wakeExempt]} · ${wakeExemptReason}` : WAKE_EXEMPT_LABEL[item.wakeExempt])
    : null;
  const expanded = expandedId === item.id;
  // R174：折叠态第二行——仅未关闭且未并入的条目由唯一纯函数派生；已关闭/已并入为 null（无第二行）。
  const subline = deriveRequirementLiveSubline({ item, byId, live, liveStale });
  // R174：主条目展开时按需汇总挂在其名下的已并入子项（扁平列表不再绘制子项行）。
  const mergedIds = merged && expanded ? [] : mergedRequirementIdsOf([...byId.values()], item.id);
  const note = item.latestNote && item.latestNote.trim() ? item.latestNote : "暂无进展备注";
  // R248：无有效 **关键词** 的普通标题/说明保持原有纯字符串子节点，零额外组件/文本碎片；
  // 仅含成对高亮标记时才经 EmphasizedText 产出纯内联嵌套 <Text>。
  const titleHasEmphasis = parseRequirementEmphasis(item.title).some(segment => segment.highlighted);
  const doneWhenText = item.doneWhen?.trim() ?? "";
  const doneWhenHasEmphasis = doneWhenText.length > 0 && parseRequirementEmphasis(doneWhenText).some(segment => segment.highlighted);
  const noteHasEmphasis = parseRequirementEmphasis(note).some(segment => segment.highlighted);
  // 派单 176（R71）：size / remaining 仍完整保留在 item 与 shared 排序算法中供 AI 内部调度，
  // 但面板任何状态都不读取、不渲染它们；blockedBy 只用于展开详情里的依据（开放阻塞项）。
  // 已关闭/已并入行不再展示依据；只有仍开放的阻塞项可在展开详情逐条核对 evidence。
  const blockers = closed ? [] : effectiveBlockedBy(item, byId);
  // 展开详情里的批次/已并入历史标签专用行高（与旧元信息同令牌，只出现在展开块内）。
  const historyLineHeight = textLineHeight(sm);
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
        accessibilityLabel={`${item.id} ${stripRequirementEmphasis(item.title)}，${statusText}${wakeExemptLabel !== null ? `，${wakeExemptLabel}` : ""}`}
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
          {/* 标题列：R71 起折叠态不再有任何第二行元信息（大小徽标 / 还差 / 等待 Rx / 批次 / 已并入 全部不进列表）；
              R243 起标题 <Text> 行首内联轻量次色等宽编号（同一文本节点自然同行折行、不增行高、不截断长标题），
              已关闭态删除线/透明度仍落在这同一标题 <Text> 上。 */}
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
              {/* R243 × R248：行首轻量等宽编号与标题共处同一外层标题 <Text>；标题内成对 **关键词** 仅生成纯内联嵌套 <Text>，
                  编号保持次色等宽、两段在同一内联格式化上下文中自然混排与折行，无额外行盒或块级强调背景。 */}
              <Text
                testID={`requirement-title-id-${item.id}`}
                style={{ color: colors.foregroundMuted, fontVariant: ["tabular-nums"] }}
              >
                {`${item.id} `}
              </Text>
              {titleHasEmphasis
                ? <EmphasizedText text={item.title} variant="title" closed={closed} theme={theme} />
                : item.title}
            </Text>
            {/* R174 + R243：实时副行（仅 active 条目，六层互斥优先级由 deriveRequirementLiveSubline 唯一决定）；
                「等 Rxxx」带目标标题且固定前缀「等 R1 等 N 项 · 」在前，长标题单行尾部省略不折行不撑高。
                非 Pressable、无按钮：等待确认只是状态提示，绝不新增确认卡片按钮。 */}
            {subline !== null ? (
              <View
                testID={`requirement-live-subline-${item.id}`}
                style={{ flexDirection: "row", alignItems: "center", gap: 4, marginTop: 1, minWidth: 0 }}
              >
              <View style={{ flexShrink: 0 }}>
                  <Icon name={subline.icon} size={12} color={sublineColor(subline.tone, theme)} />
                </View>
                <Text
                  numberOfLines={1}
                  ellipsizeMode="tail"
                  style={{
                    flexShrink: 1,
                    minWidth: 0,
                    fontSize: sm,
                    lineHeight: textLineHeight(sm),
                    fontWeight: "400",
                    color: subline.tone === "muted" ? colors.foregroundMuted : sublineColor(subline.tone, theme),
                    ...SUBLINE_WEB_SINGLE_LINE_STYLE,
                  }}
                >
                  {subline.text}
                </Text>
              </View>
            ) : null}
          </View>
        </View>
      </Pressable>
      {/* 展开块是标题行 Pressable 的兄弟节点：关单按钮不嵌套在可按压标题行内，
          RN Web 点击不冒泡触发收起，读屏不会吞掉内部按钮。 */}
      {expanded && (
        <View style={{ marginLeft: m.statusIcon + m.gap, marginTop: 4 }}>
          {/* R174：主条目展开时汇总其名下已并入子项；无子项不渲染该行，也不提供任何确认卡片按钮。 */}
          {mergedIds.length > 0 ? (
            <Text style={{ fontSize: sm, lineHeight: historyLineHeight, fontWeight: "400", color: colors.foregroundMuted, marginBottom: 2 }}>
              {`已合并：${mergedIds.join("、")}`}
            </Text>
          ) : null}
          {/* 派单169 追加一：已并入项可展开查看原要求正文（原文原样保留，不拼接进目标正文）。 */}
          {merged && item.detail.trim() ? (
            <Text style={{ fontSize: sm, fontWeight: "400", color: colors.foregroundMuted }}>{`原要求：${item.detail}`}</Text>
          ) : null}
          {/* 派单176（R71）：批次与已并入 Rx 是有历史意义的核对信息，只放进展开详情按需查看，
              不污染折叠列表；未设置时不渲染该行。 */}
          {batchLabel !== null || mergedLabel !== null ? (
            <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", columnGap: 6, rowGap: 2, marginBottom: 2 }}>
              {batchLabel !== null ? (
                <Text style={{ fontSize: sm, lineHeight: historyLineHeight, fontWeight: "400", color: colors.accent, flexShrink: 0 }}>{batchLabel}</Text>
              ) : null}
              {mergedLabel !== null ? (
                <Text style={{ fontSize: sm, lineHeight: historyLineHeight, fontWeight: "400", color: colors.statusWarning, flexShrink: 0 }}>{mergedLabel}</Text>
              ) : null}
            </View>
          ) : null}
          {wakeExemptLabel !== null ? (
            <Text style={{ fontSize: sm, lineHeight: historyLineHeight, fontWeight: "400", color: colors.foregroundMuted, marginBottom: 2 }}>{wakeExemptLabel}</Text>
          ) : null}
          {/* 派单169 R66：被阻塞条目展开后逐条展示等待依据（具体代码位置/接口/同一处代码文件）；
              旧条目或未阻塞条目不渲染任何依据行；R71 起折叠态也不再画「等待 Rx」标签。 */}
          {blockers.map(entry => {
            const target = byId.get(entry.id);
            const targetTitle = target ? stripRequirementEmphasis(target.title) : "";
            const waitingText = targetTitle.trim().length > 0
              ? `等待 ${entry.id}「${targetTitle}」：${entry.evidence}`
              : `等待 ${entry.id}：${entry.evidence}`;
            return (
              <Text key={entry.id} style={{ fontSize: sm, fontWeight: "400", color: colors.foregroundMuted }}>{waitingText}</Text>
            );
          })}
          {/* 派单 77（R24）：完成判据克制展示——做到哪一步即关单一目了然；
              折叠态零变化，旧条目无 doneWhen 时不渲染该行。 */}
          {doneWhenText ? (
            <Text style={{ fontSize: sm, fontWeight: "400", color: colors.foregroundMuted }}>
              {doneWhenHasEmphasis
                ? <EmphasizedText text={`完成标准：${doneWhenText}`} variant="detail" theme={theme} />
                : `完成标准：${doneWhenText}`}
            </Text>
          ) : null}
          <Text style={{ fontSize: sm, fontWeight: "400", color: colors.foregroundMuted }}>
            {noteHasEmphasis ? <EmphasizedText text={note} variant="detail" theme={theme} /> : note}
          </Text>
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

/**
 * 副行语义色调 → 官方主题色。蓝/橙/灰直接取 accent/statusWarning/foregroundMuted；
 * PluginTheme 未暴露中性灰蓝令牌，用可读性达标的 foregroundMuted 作为中性灰蓝降级，绝不降低透明度牺牲暗色对比度。
 */
function sublineColor(tone: RequirementLiveSublineTone, theme: PluginTheme): string {
  const colors = theme.colors;
  if (tone === "accent") return colors.accent;
  if (tone === "warning") return colors.statusWarning;
  if (tone === "neutral") return colors.foregroundMuted;
  return colors.foregroundMuted;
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
