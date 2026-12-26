import { useEffect, useMemo, useReducer, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { ComposerPill, Icon, Markdown, ScrollView, type PluginIconProps } from "@getpaseo/plugin/client/ui";
import {
  useAgent,
  useRpc,
  type PluginClientContext,
  type PluginComposerPillItemProps,
  type PluginComposerPillPopoverProps,
} from "@getpaseo/plugin/client";
import {
  CHOICES_METADATA_KEY, choicesDocSchema, deriveChoiceCardView, summarizePendingChoices,
  type ChoiceCardView, type ChoicesDoc, type PendingChoicesSummary,
} from "../../shared/choices.ts";
import {
  QA_ANSWERS_METADATA_KEY, listQaAnswers, qaAnswersRpc,
  type QaAnswerItem, type QaAnswersSummary, type QaControlInput,
} from "../../shared/qa-answers.ts";
import { formatDisplayError } from "../../shared/sanitize.ts";
import { ChoiceCardSurface } from "./choice-card.tsx";
import { pruneChoiceDrafts } from "./draft-store.ts";

const TIMER_MAX_MS = 2_147_483_000;
/** R74/R122：弹层/底抽屉内列表的可见高度上限；同一预算传给展开卡片，保证底部操作栏始终吸底可见。 */
const DESKTOP_LIST_MAX_HEIGHT = 480;
const MOBILE_LIST_MAX_HEIGHT = 560;
const DESKTOP_PANEL_MAX_HEIGHT = 560;
const MOBILE_PANEL_MAX_HEIGHT = 640;

type QaActionRequest =
  | { action: "mark_read"; answerId: string }
  | { action: "mark_all_read" };

export interface QaReadVersion {
  createdAt: number;
  updatedAt: number;
  read: boolean;
}
export interface QaReadVersionRecord extends QaReadVersion {
  answerId: string;
}
type QaVersionCarrier = Pick<QaAnswerItem, "createdAt" | "updatedAt" | "read">;

function qaVersionOf(item: QaVersionCarrier): QaReadVersion {
  return { createdAt: item.createdAt, updatedAt: item.updatedAt, read: item.read === true };
}
/** 条目是否已被 tombstone 水位覆盖：同版本或更旧版本隐藏；仅真正更晚（updatedAt/createdAt 更新，或同时间戳读态变化）放行。 */
function isQaVersionCoveredBy(item: QaVersionCarrier, tombstone: QaReadVersion): boolean {
  if (item.updatedAt < tombstone.updatedAt) return true;
  if (item.updatedAt > tombstone.updatedAt) return false;
  if (item.createdAt < tombstone.createdAt) return true;
  if (item.createdAt > tombstone.createdAt) return false;
  return (item.read === true) === tombstone.read;
}
function shouldAdvanceQaTombstone(existing: QaReadVersion, incoming: QaReadVersion): boolean {
  if (incoming.updatedAt !== existing.updatedAt) return incoming.updatedAt > existing.updatedAt;
  if (incoming.createdAt !== existing.createdAt) return incoming.createdAt > existing.createdAt;
  return incoming.read !== existing.read;
}

/**
 * R134 r2 / D1：QA 已读 tombstone 提升到面板外部的模块级按 agentId 持久 store。
 * 外层胶囊（PendingChoicesPill）与弹层（PendingChoicesPanel）经 usePendingChoiceState 共享同一份过滤结果：
 * - 关闭并重开面板后仍保持已读隐藏（不依赖面板局部 ref）；
 * - 胶囊计数同步扣除 tombstone，直到权威广播收敛（条目从 props 消失）或该 answerId 收到更新版本才清理；
 * - 仅模块级状态，不写盘/不发 RPC。
 */
const qaReadTombstones = new Map<string, Map<string, QaReadVersion>>();
const qaReadTombstoneRevisions = new Map<string, number>();
const qaReadTombstoneListeners = new Map<string, Set<() => void>>();

function qaTombstoneMapOf(agentId: string): Map<string, QaReadVersion> {
  let map = qaReadTombstones.get(agentId);
  if (!map) {
    map = new Map();
    qaReadTombstones.set(agentId, map);
  }
  return map;
}
function qaTombstoneRevisionOf(agentId: string): number {
  return qaReadTombstoneRevisions.get(agentId) ?? 0;
}
function emitQaReadTombstones(agentId: string): void {
  qaReadTombstoneRevisions.set(agentId, qaTombstoneRevisionOf(agentId) + 1);
  for (const listener of [...(qaReadTombstoneListeners.get(agentId) ?? [])]) {
    try { listener(); } catch { /* 订阅方渲染失败不影响其他订阅者 */ }
  }
}
function subscribeQaReadTombstones(agentId: string, listener: () => void): () => void {
  let set = qaReadTombstoneListeners.get(agentId);
  if (!set) {
    set = new Set();
    qaReadTombstoneListeners.set(agentId, set);
  }
  set.add(listener);
  return () => {
    const current = qaReadTombstoneListeners.get(agentId);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) qaReadTombstoneListeners.delete(agentId);
  };
}
/** 是否已被本地已读 tombstone 覆盖（供 runQaAction 防重入与乐观过滤共用）。 */
export function isQaAnswerCoveredByTombstone(agentId: string, item: QaVersionCarrier & { answerId: string }): boolean {
  const tombstone = qaReadTombstones.get(agentId)?.get(item.answerId);
  if (!tombstone) return false;
  return isQaVersionCoveredBy(item, tombstone);
}
/** RPC 明确成功后按权威版本水位写入（只前进不回退），并通知胶囊/弹层同步重渲染。 */
export function recordQaReadTombstones(agentId: string, records: readonly QaReadVersionRecord[]): void {
  if (!agentId || records.length === 0) return;
  const map = qaTombstoneMapOf(agentId);
  let changed = false;
  for (const record of records) {
    if (!record.answerId) continue;
    const incoming: QaReadVersion = { createdAt: record.createdAt, updatedAt: record.updatedAt, read: record.read === true };
    const existing = map.get(record.answerId);
    if (existing && !shouldAdvanceQaTombstone(existing, incoming)) continue;
    map.set(record.answerId, incoming);
    changed = true;
  }
  if (changed) emitQaReadTombstones(agentId);
}
/** 权威广播收敛（条目从 props 消失）或真正更晚版本到达后自动清理 tombstone。 */
function pruneQaReadTombstones(agentId: string, rawItems: readonly QaAnswerItem[]): void {
  const map = qaReadTombstones.get(agentId);
  if (!map || map.size === 0) return;
  const byId = new Map(rawItems.map(item => [item.answerId, item]));
  let changed = false;
  for (const [answerId, tombstone] of [...map]) {
    const item = byId.get(answerId);
    if (!item) { map.delete(answerId); changed = true; continue; }
    if (!isQaVersionCoveredBy(item, tombstone)) { map.delete(answerId); changed = true; }
  }
  if (changed) emitQaReadTombstones(agentId);
}
/** 仅测试隔离用：清空模块级 tombstone store（生产正常关闭/重开面板绝不清空）。 */
export function resetQaReadTombstonesForTests(agentId?: string): void {
  const ids = new Set<string>([...qaReadTombstones.keys(), ...qaReadTombstoneListeners.keys(), ...(agentId !== undefined ? [agentId] : [])]);
  for (const id of ids) {
    qaReadTombstones.delete(id);
    qaReadTombstoneRevisions.set(id, qaTombstoneRevisionOf(id) + 1);
    for (const listener of [...(qaReadTombstoneListeners.get(id) ?? [])]) {
      try { listener(); } catch { /* 测试重置尽力通知 */ }
    }
  }
}
function validMarkedVersion(value: unknown): value is QaReadVersion {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return typeof record.createdAt === "number" && Number.isFinite(record.createdAt) && record.createdAt >= 0
    && typeof record.updatedAt === "number" && Number.isFinite(record.updatedAt) && record.updatedAt >= 0
    && typeof record.read === "boolean";
}
/**
 * R134 r2 / D2：成功回执 → tombstone 记录。
 * 优先服务端权威 markedVersions / item / markedUpdatedAt（本次事务实际删掉的版本，哪怕客户端闭包仍是 v1）；
 * 旧宿主缺这些字段时：mark_read 退回“最新 ref 水位”（兼取在途已广播的 v2）；mark_all_read 只对点击时冻结的 targetIds
 * 按最新 ref/点击时版本写 tombstone（r3/Y4），绝不触碰点击后新广播的未知新 ID，也绝不退回对 latestRaw 全量兜底。
 */
function qaTombstoneRecordsFromSuccess(
  result: any, input: QaActionRequest, latestRaw: readonly QaAnswerItem[], closureItems: readonly QaAnswerItem[], clickTargetIds: readonly string[],
): QaReadVersionRecord[] {
  const records = new Map<string, QaReadVersionRecord>();
  const receipt = result && typeof result === "object" && result.ok !== false ? result : undefined;
  const markedVersions = receipt?.markedVersions;
  if (markedVersions && typeof markedVersions === "object" && !Array.isArray(markedVersions)) {
    for (const [answerId, value] of Object.entries(markedVersions)) {
      if (!answerId || !validMarkedVersion(value)) continue;
      records.set(answerId, { answerId, createdAt: value.createdAt, updatedAt: value.updatedAt, read: value.read });
    }
  }
  if (input.action === "mark_read") {
    const answerId = input.answerId;
    if (!records.has(answerId)) {
      const item = receipt?.item;
      if (item && item.answerId === answerId && validMarkedVersion(item)) {
        records.set(answerId, { answerId, ...qaVersionOf(item as QaAnswerItem) });
      } else {
        const latest = latestRaw.find(entry => entry.answerId === answerId) ?? closureItems.find(entry => entry.answerId === answerId);
        if (latest) {
          const markedUpdatedAt = receipt?.markedUpdatedAt;
          const version = qaVersionOf(latest);
          if (typeof markedUpdatedAt === "number" && Number.isFinite(markedUpdatedAt) && markedUpdatedAt >= 0) version.updatedAt = markedUpdatedAt;
          records.set(answerId, { answerId, ...version });
        }
      }
    }
    return [...records.values()];
  }
  // mark_all_read：仅当回执完全没有 markedVersions 字段（旧宿主）才降级；
  // r3/Y4：严格只覆盖“发起本次点击时已知的 targetIds 快照”，绝不触碰点击后新广播进来的未知新 ID（如 qa-2）。
  // 对每个已知目标按最新 ref 水位（若仍在）或点击时闭包版本写 tombstone；新宿主明确返回空表表示本次事务未删任何条目，不伪造。
  if (!receipt || markedVersions === undefined) {
    const knownIds = clickTargetIds.length > 0 ? clickTargetIds : closureItems.map(item => item.answerId);
    for (const answerId of knownIds) {
      if (records.has(answerId)) continue;
      const latest = latestRaw.find(entry => entry.answerId === answerId);
      const item = latest ?? closureItems.find(entry => entry.answerId === answerId);
      if (item) records.set(answerId, { answerId, ...qaVersionOf(item) });
    }
  }
  return [...records.values()];
}

export interface PendingChoiceState {
  doc: ChoicesDoc | null;
  summary: PendingChoicesSummary;
  pendingViews: ChoiceCardView[];
  /** R122：独立 QA 键的响应式汇总/列表；绝不混入上面的 choices 文档/待确认计数。 */
  qaSummary: QaAnswersSummary;
  qaItems: QaAnswerItem[];
  /** 权威 props 原始回答列表（未扣 tombstone）；供写 tombstone 时取最新 ref 水位。 */
  allQaItems: QaAnswerItem[];
}

/**
 * R50/R122 统一响应式读取：经官方 useAgent 读取 agent.metadata，
 * - choices 键：summarizePendingChoices(raw, now, agentId) 实时计算待确认数/最早到期，并在最早到期时刻定时重渲染；
 *   同时清理已提交/撤回/过期/归档卡的本地内存草稿；
 * - QA 键：summarizeQaAnswers(raw, agentId) 与 listQaAnswers(raw, agentId) 各自独立计算，更新广播即重渲染。
 */
export function usePendingChoiceState(agentId: string, hostId: string): PendingChoiceState {
  const metadata = useAgent(agentId, agent => agent.metadata);
  const raw = metadata?.[CHOICES_METADATA_KEY];
  const qaRaw = metadata?.[QA_ANSWERS_METADATA_KEY];
  const [, forceRender] = useReducer((count: number) => count + 1, 0);
  const now = Date.now();
  const parsed = choicesDocSchema.safeParse(raw);
  const doc = parsed.success && parsed.data.agentId === agentId ? parsed.data : null;
  const summary = summarizePendingChoices(raw, now, agentId);
  const pendingViews = doc
    ? summary.cardIds.map(id => doc.cards[id]).filter((card): card is NonNullable<typeof card> => Boolean(card)).map(card => deriveChoiceCardView(card, now, false))
    : [];
  // metadata 引用变化时重新解析/排序；避免每次渲染产生新数组导致展开态 effect 抖动。
  const rawQaItems = useMemo(() => listQaAnswers(qaRaw, agentId), [metadata, agentId]);
  // R134 r2 / D1：胶囊与弹层订阅同一个模块级按 agentId 持久 tombstone store，共享同源过滤与计数扣除。
  const [, bumpQaTombstones] = useReducer((count: number) => count + 1, 0);
  useEffect(() => subscribeQaReadTombstones(agentId, bumpQaTombstones), [agentId]);
  const tombstoneRevision = qaTombstoneRevisionOf(agentId);
  const qaItems = useMemo(() => {
    const tombstones = qaReadTombstones.get(agentId);
    if (!tombstones || tombstones.size === 0) return rawQaItems;
    return rawQaItems.filter(item => {
      const tombstone = tombstones.get(item.answerId);
      return !tombstone || !isQaVersionCoveredBy(item, tombstone);
    });
  }, [rawQaItems, agentId, tombstoneRevision]);
  useEffect(() => {
    pruneQaReadTombstones(agentId, rawQaItems);
  }, [rawQaItems, agentId, tombstoneRevision]);
  // 胶囊/面板可见计数以乐观过滤后的集合为准，直到权威广播收敛或新版本放行。
  const qaSummary = useMemo<QaAnswersSummary>(() => ({
    totalAnswers: qaItems.length,
    unreadCount: qaItems.filter(item => item.read !== true).length,
  }), [qaItems]);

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

  return { doc, summary, pendingViews, qaSummary, qaItems, allQaItems: rawQaItems };
}

/**
 * 顶栏「问答」分层胶囊（addComposerPillItem，id 保持 choices-pending）：
 * - 有待处理（原待确认）项：高亮提醒 statusWarning，文案「问答 · N待答[ · M新答]」；
 * - 无待处理仅有未读 AI 回答：柔和提示 accent，「问答 · M新答」；
 * - 两者皆 0 但有历史 AI 回答：安静常驻 foregroundMuted，「问答」；
 * - 待处理与历史回答均为 0：返回 null 彻底隐藏。
 * 仍直接复用宿主 ComposerPill，仅传 icon/label/onPress；图标组件按颜色 useMemo 稳定。
 */
export function PendingChoicesPill({ agentId, openPopover, theme, host }: PluginComposerPillItemProps) {
  const hostId = host?.id ?? "web";
  const { summary, qaSummary } = usePendingChoiceState(agentId, hostId);
  const pendingCount = summary.count;
  const unreadCount = qaSummary.unreadCount;
  const totalAnswers = qaSummary.totalAnswers;
  const iconColor = pendingCount > 0
    ? theme.colors.statusWarning
    : unreadCount > 0
      ? theme.colors.accent
      : theme.colors.foregroundMuted;
  const icon = useMemo(() => {
    function QaAnswersIcon({ size }: PluginIconProps) {
      return <Icon name="MessageSquareText" size={size} color={iconColor} />;
    }
    return QaAnswersIcon;
  }, [iconColor]);
  if (pendingCount === 0 && totalAnswers === 0) return null;
  const label = pendingCount > 0
    ? (unreadCount > 0 ? `问答 · ${pendingCount}待答 · ${unreadCount}新答` : `问答 · ${pendingCount}待答`)
    : unreadCount > 0
      ? `问答 · ${unreadCount}新答`
      : "问答";
  return (
    <ComposerPill
      icon={icon}
      label={label}
      onPress={() => openPopover(props => <PendingChoicesPanel {...props} />)}
    />
  );
}

/** 面板通用小按钮：兄弟节点 + 清晰可读前景色；移动端热区 ≥40。 */
function PanelButton({ testID, label, accessibilityLabel, onPress, theme, compact, disabled = false, expanded }: {
  testID: string;
  label: string;
  accessibilityLabel?: string;
  onPress: () => void;
  theme: PluginComposerPillPopoverProps["theme"];
  compact: boolean;
  disabled?: boolean;
  expanded?: boolean;
}) {
  const c = theme.colors;
  const sm = theme.fontSize?.sm ?? 12;
  return (
    <Pressable
      testID={testID}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityState={expanded !== undefined ? { expanded } : undefined}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => ({
        minHeight: compact ? 40 : 30,
        paddingHorizontal: 10,
        paddingVertical: compact ? 8 : 5,
        borderRadius: 6,
        borderWidth: 1,
        borderColor: c.border,
        backgroundColor: pressed && !disabled ? c.surface2 : "transparent",
        justifyContent: "center",
        alignItems: "center",
        opacity: disabled ? 0.55 : 1,
        flexShrink: 0,
      })}
    >
      <Text style={{ color: c.foreground, fontSize: sm, lineHeight: sm + 4, fontWeight: "500" }}>
        {label}
      </Text>
    </Pressable>
  );
}

/**
 * R122 AI 回答卡片：默认展开的正文/折叠的 detail 均完全交官方 <Markdown> 渲染，容器 minWidth:0 限宽断行。
 * R127：不再提供单独「移除」按钮（不接收移除回调、无危险色按钮），唯一操作「标已读」点击即由服务端直接移除该回答；
 * 即使渲染的是旧版残留 read:true 历史条目，也固定显示「标已读」并同样直接移除，不再出现「标未读」。
 */
function QaAnswerCard({ item, expanded, detailOpen, busy, theme, compact, onToggle, onToggleDetail, onMark }: {
  item: QaAnswerItem;
  expanded: boolean;
  detailOpen: boolean;
  busy: boolean;
  theme: PluginComposerPillPopoverProps["theme"];
  compact: boolean;
  onToggle: () => void;
  onToggleDetail: () => void;
  onMark: () => void;
}) {
  const c = theme.colors;
  const base = theme.fontSize?.base ?? 14;
  const sm = theme.fontSize?.sm ?? 12;
  const summary = typeof item.summary === "string" && item.summary.length > 0 ? item.summary : undefined;
  const detail = typeof item.detail === "string" && item.detail.length > 0 ? item.detail : undefined;
  return (
    <View
      testID={`qa-answer-card-${item.answerId}`}
      style={{
        minWidth: 0, maxWidth: "100%", width: "100%", boxSizing: "border-box",
        padding: 10, gap: 8, borderRadius: 10, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface1,
        overflow: "hidden",
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 6, minWidth: 0 }}>
        <Pressable
          testID={`qa-answer-toggle-${item.answerId}`}
          accessibilityRole="button"
          accessibilityLabel={`${expanded ? "折叠" : "展开"}回答：${item.question}`}
          accessibilityState={{ expanded }}
          onPress={onToggle}
          style={({ pressed }) => ({
            flex: 1, minWidth: 0, minHeight: compact ? 40 : 28,
            paddingVertical: compact ? 4 : 2, paddingHorizontal: 2, borderRadius: 6,
            backgroundColor: pressed ? c.surface2 : "transparent",
          })}
        >
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6, minWidth: 0 }}>
            {item.read ? null : (
              <View testID={`qa-answer-unread-dot-${item.answerId}`} style={{ width: 7, height: 7, borderRadius: 3.5, backgroundColor: c.accent, flexShrink: 0 }} />
            )}
            <Text style={{ flexShrink: 1, minWidth: 0, color: c.foreground, fontSize: base, lineHeight: base + 5, fontWeight: "600" }}>
              {item.question}
            </Text>
            {item.read ? null : (
              <View testID={`qa-answer-unread-badge-${item.answerId}`} style={{ paddingHorizontal: 6, paddingVertical: 1, borderRadius: 6, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface2, flexShrink: 0 }}>
                <Text style={{ color: c.foreground, fontSize: Math.max(11, sm - 1), lineHeight: sm + 3, fontWeight: "600" }}>未读</Text>
              </View>
            )}
          </View>
          {summary ? (
            <Text
              testID={`qa-answer-summary-${item.answerId}`}
              numberOfLines={expanded ? undefined : 2}
              style={{ marginTop: 4, color: c.foreground, fontSize: sm, lineHeight: sm + 5, fontWeight: "500" }}
            >
              {summary}
            </Text>
          ) : null}
        </Pressable>
        <View style={{ paddingTop: compact ? 10 : 5, flexShrink: 0 }} pointerEvents="none">
          <Icon name={expanded ? "ChevronDown" : "ChevronRight"} size={16} color={c.foregroundMuted} />
        </View>
      </View>

      {expanded ? (
        <>
          <View testID={`qa-answer-body-${item.answerId}`} style={{ minWidth: 0, maxWidth: "100%", width: "100%", alignSelf: "stretch", flexShrink: 1 }}>
            <Markdown>{item.answer}</Markdown>
          </View>
          {detail ? (
            <View style={{ gap: 6, minWidth: 0, maxWidth: "100%" }}>
              <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8, minWidth: 0 }}>
                <PanelButton
                  testID={`qa-answer-detail-toggle-${item.answerId}`}
                  label={detailOpen ? "收起依据/详情" : "展开依据/详情"}
                  expanded={detailOpen}
                  onPress={onToggleDetail}
                  theme={theme}
                  compact={compact}
                />
              </View>
              {detailOpen ? (
                <View testID={`qa-answer-detail-${item.answerId}`} style={{ minWidth: 0, maxWidth: "100%", width: "100%", alignSelf: "stretch", flexShrink: 1 }}>
                  <Markdown>{detail}</Markdown>
                </View>
              ) : null}
            </View>
          ) : null}
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8, minWidth: 0, flexShrink: 0 }}>
            <PanelButton
              testID={`qa-answer-mark-read-${item.answerId}`}
              label="标已读"
              onPress={onMark}
              disabled={busy}
              theme={theme}
              compact={compact}
            />
          </View>
        </>
      ) : null}
    </View>
  );
}

/**
 * R122 双分区「问答面板」（桌面 440px 弹层 / 移动底抽屉）：
 * - 顶部栏「问答」+ 精简状态提示；R127 起只要还有 AI 回答（totalAnswers>0，含旧版 read:true 残留）就显示「全部已读」，
 *   始终有「关闭」；「全部已读」一键清空全部回答（含旧残留），绝不让旧已读条卡死在列表里；
 * - 两类并存时紧凑分段「待我处理 (N)」「AI 回答 (M)」（未读圆点），默认先展待处理；
 *   仅有一类时直接展示该区、省掉标签；「待我处理」100% 复用原 ChoiceCardSurface；
 * - 「AI 回答」按 updatedAt 倒序，默认展开最新未读（无则最新），其余折叠；
 * - R127：每张回答卡只有唯一「标已读」按钮，点击固定走 mark_read RPC 由服务端直接移除该回答（无单独移除/标未读按钮）；
 *   移除后立即从列表消失并回退展开下一条最新回答；「全部已读」走 mark_all_read 一键清空；
 *   mark_unread/remove 仅保留服务端兼容供滚动升级旧端使用；失败脱敏提示不丢状态、不锁死按钮可重试；
 * - 提交最后一张待处理卡：无任何 AI 回答沿用自动 close；还有未读回答或旧版已读残留则切到 AI 回答视图；
 * - 移除/清空最后一条回答：仍有待处理卡则自动回「待我处理」，两区皆空则自动 close 并隐藏胶囊。
 */
export function PendingChoicesPanel({ agentId, theme, layout, close, host }: PluginComposerPillPopoverProps) {
  const hostId = host?.id ?? "web";
  const { summary, pendingViews, qaItems, allQaItems } = usePendingChoiceState(agentId, hostId);
  const qaRpc = useRpc(qaAnswersRpc);
  const compact = Boolean(layout?.compact);
  const c = theme.colors;
  const base = theme.fontSize?.base ?? 14;
  const sm = theme.fontSize?.sm ?? 12;
  const pendingCount = summary.count;
  // R134 r2 / D1：tombstone 已提升到面板外模块级 store，usePendingChoiceState 返回的 qaItems 即同源乐观可见集合；
  // 这里保留最新权威 props 原始回答 ref，供 D2 在服务端回执缺水位时取最新 ref 水位（绝不取发起时旧闭包）。
  const latestRawQaItemsRef = useRef(allQaItems);
  latestRawQaItemsRef.current = allQaItems;
  const visibleQaItems: QaAnswerItem[] = qaItems;
  // 展示/计数/自动关闭/自动展开均以乐观可见集合为准（其他未读回答不受影响）。
  const totalAnswers = visibleQaItems.length;
  const unreadCount = visibleQaItems.filter(item => !item.read).length;
  const both = pendingCount > 0 && totalAnswers > 0;
  const pendingKey = summary.cardIds.join("|");
  const listMaxHeight = compact ? MOBILE_LIST_MAX_HEIGHT : DESKTOP_LIST_MAX_HEIGHT;

  const [expandedId, setExpandedId] = useState<string | null>(() => summary.cardIds[0] ?? null);
  const [activeTab, setActiveTab] = useState<"pending" | "answers">(() => (pendingCount > 0 ? "pending" : "answers"));
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => {
    const first = visibleQaItems.find(item => !item.read) ?? visibleQaItems[0];
    return new Set(first ? [first.answerId] : []);
  });
  // O-01：逐条记录已观察到的修订状态（updatedAt/read）与用户主动折叠的修订签名。
  // 新到未读、已有回答原位更新重标未读（updatedAt 变更）、已读→未读均自动展开；仅对用户主动折叠的本次修订保持折叠。
  const seenStatesRef = useRef<Map<string, { updatedAt: number; read: boolean }>>(
    new Map(visibleQaItems.map(item => [item.answerId, { updatedAt: item.updatedAt, read: item.read }])),
  );
  const dismissedRevisionRef = useRef<Map<string, string>>(new Map());
  const [detailOpen, setDetailOpen] = useState<Record<string, boolean>>({});
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const operatingRef = useRef(false);
  const hadPendingRef = useRef(pendingCount > 0);
  const prevPendingRef = useRef(pendingCount);

  // 原待处理卡展开态维护（与 R50/R74 一致）。
  useEffect(() => {
    if (summary.count > 0) {
      setExpandedId(prev => (prev !== null && summary.cardIds.includes(prev) ? prev : summary.cardIds[0] ?? null));
    }
  }, [pendingKey, summary.count]);

  // 待处理清空/新增时切换分区：清空且仍有回答 → 自动切 AI 回答（最后一张提交场景）；新待办到达 → 回待处理。
  useEffect(() => {
    if (pendingCount > 0) {
      hadPendingRef.current = true;
      if (prevPendingRef.current === 0) setActiveTab("pending");
    } else if (hadPendingRef.current) {
      hadPendingRef.current = false;
      if (totalAnswers > 0) setActiveTab("answers");
    }
    prevPendingRef.current = pendingCount;
  }, [pendingCount, totalAnswers]);

  // 两区皆空才自动关闭：仅剩旧版已读残留时绝不误关（仍可查看/标已读/全部已读清空）；有待处理时由 ChoiceCardSurface 提交/过期驱动计数。
  useEffect(() => {
    if (pendingCount === 0 && totalAnswers === 0) close();
  }, [pendingCount, totalAnswers, close]);

  // AI 回答修订状态变化（新增/移除/原位更新/读态切换）：清理已不存在 ID 的展开/详情态；
  // 新到未读、原位更新重标未读、已读→未读自动展开；用户主动折叠的同一修订不被重渲染强行展开；
  // R127：若先前展开的项（唯一或全部）被移除，必须回退展开下一条最新回答（未读优先/否则最新一条），
  // 即使用户此前手动折叠过该下一条也要重新展开，保证标已读移除当前条后自然接续阅读下一条；
  // 用户主动折叠全部时 prev.size===0 且非首次加载仍不触发回退，保持 O-01 同版折叠不被强行展开。
  const qaStateKey = visibleQaItems.map(item => `${item.answerId}:${item.updatedAt}:${item.read ? 1 : 0}`).join("|");
  useEffect(() => {
    const ids = new Set(visibleQaItems.map(item => item.answerId));
    const previousStates = seenStatesRef.current;
    const hadItems = previousStates.size > 0;
    const nextStates = new Map<string, { updatedAt: number; read: boolean }>();
    const freshUnread: string[] = [];
    for (const item of visibleQaItems) {
      const previous = previousStates.get(item.answerId);
      nextStates.set(item.answerId, { updatedAt: item.updatedAt, read: item.read });
      const revised = !previous || previous.updatedAt !== item.updatedAt;
      const becameUnread = Boolean(previous && previous.read === true && item.read === false);
      if (revised || becameUnread) {
        // 新条目 / 新版修订 / 已读重新标未读：旧版本的主动折叠不再约束本次新状态。
        dismissedRevisionRef.current.delete(item.answerId);
        if (!item.read) freshUnread.push(item.answerId);
      }
    }
    seenStatesRef.current = nextStates;
    for (const id of Array.from(dismissedRevisionRef.current.keys())) {
      if (!ids.has(id)) dismissedRevisionRef.current.delete(id);
    }
    setExpandedIds(prev => {
      const next = new Set<string>();
      for (const id of prev) if (ids.has(id)) next.add(id);
      for (const id of freshUnread) {
        if (ids.has(id) && !dismissedRevisionRef.current.has(id)) next.add(id);
      }
      if (next.size === 0 && visibleQaItems.length > 0 && (prev.size > 0 || !hadItems)) {
        const first = visibleQaItems.find(item => !item.read) ?? visibleQaItems[0];
        if (first) next.add(first.answerId);
      }
      if (next.size === prev.size && [...next].every(id => prev.has(id))) return prev;
      return next;
    });
    setDetailOpen(prev => {
      let changed = false;
      const next: Record<string, boolean> = {};
      for (const [id, value] of Object.entries(prev)) {
        if (ids.has(id)) next[id] = value;
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [qaStateKey]);

  const effectiveTab: "pending" | "answers" = both ? activeTab : pendingCount > 0 ? "pending" : "answers";

  function handleSubmitted(cardId: string) {
    if (pendingCount === 0) return;
    const remaining = summary.cardIds.filter(id => id !== cardId);
    if (remaining.length === 0) {
      if (totalAnswers === 0) {
        close();
        return;
      }
      // 存在 AI 回答（未读新答优先，或兼容保留的旧版已读残留）：不强行关面板，自动切到 AI 回答视图。
      setActiveTab("answers");
      return;
    }
    setExpandedId(remaining[0] ?? null);
  }

  async function runQaAction(key: string, input: QaActionRequest) {
    if (operatingRef.current) return;
    // R134 SW-S2 + r2/D1：防重入守卫读取模块级持久 tombstone（与面板生命周期无关）；
    // 即使陈旧组件闭包在面板关闭/重开后再次触发，也不得重发已成功删除的 RPC（去掉本守卫此回归必发第 2 次 RPC 必红）。
    const latestRaw = latestRawQaItemsRef.current;
    if (input.action === "mark_read") {
      const latest = latestRaw.find(item => item.answerId === input.answerId);
      if (latest) {
        if (isQaAnswerCoveredByTombstone(agentId, latest)) return;
      } else {
        const stale = visibleQaItems.find(item => item.answerId === input.answerId);
        if (!stale || isQaAnswerCoveredByTombstone(agentId, stale)) return;
      }
    }
    if (input.action === "mark_all_read" && !latestRaw.some(item => !isQaAnswerCoveredByTombstone(agentId, item))) return;
    // r3/Y4：在任何 await 之前冻结本次点击已知的目标 ID 快照（mark_all_read 仅这些 ID 可由旧宿主降级路径写 tombstone）。
    const clickTargetIds = input.action === "mark_all_read"
      ? latestRaw.filter(item => !isQaAnswerCoveredByTombstone(agentId, item)).map(item => item.answerId)
      : [input.answerId];
    operatingRef.current = true;
    setBusyKey(key);
    setError(null);
    try {
      const result = await qaRpc({ agentId, ...input } as QaControlInput);
      if (result && result.ok === false) {
        setError(formatDisplayError(result.error));
      } else {
        // 仅在 RPC 明确成功（非 {ok:false} 且未抛错）后写模块级 tombstone；失败保持可重试、不隐藏。
        // r2/D2：以服务端权威 markedVersions/item/markedUpdatedAt 为准，缺水位时用最新 ref；绝不使用发起时旧闭包 qaItems 的版本。
        const records = qaTombstoneRecordsFromSuccess(result, input, latestRawQaItemsRef.current, visibleQaItems, clickTargetIds);
        if (records.length > 0) recordQaReadTombstones(agentId, records);
      }
    } catch (err) {
      setError(formatDisplayError(err));
    } finally {
      operatingRef.current = false;
      setBusyKey(null);
    }
  }

  function toggleExpanded(answerId: string) {
    const item = visibleQaItems.find(entry => entry.answerId === answerId);
    setExpandedIds(prev => {
      const next = new Set(prev);
      if (next.has(answerId)) {
        next.delete(answerId);
        if (item) dismissedRevisionRef.current.set(answerId, `${item.updatedAt}|${item.read ? 1 : 0}`);
      } else {
        next.add(answerId);
        dismissedRevisionRef.current.delete(answerId);
      }
      return next;
    });
  }
  function toggleDetail(answerId: string) {
    setDetailOpen(prev => ({ ...prev, [answerId]: !prev[answerId] }));
  }

  const statusText = pendingCount > 0
    ? (unreadCount > 0 ? `${pendingCount}待答 · ${unreadCount}新答` : `${pendingCount}待答`)
    : unreadCount > 0
      ? `${unreadCount}新答`
      : totalAnswers > 0
        ? `共 ${totalAnswers} 条`
        : "";
  const statusColor = pendingCount > 0 ? c.statusWarning : c.foregroundMuted;
  const busy = busyKey !== null;
  const showAllExpanded = summary.count <= 1;

  const headerButtonStyle = ({ pressed }: { pressed: boolean }) => ({
    minHeight: compact ? 40 : 28,
    paddingHorizontal: 10,
    justifyContent: "center" as const,
    alignItems: "center" as const,
    borderRadius: 6,
    borderWidth: 1,
    borderColor: c.border,
    backgroundColor: pressed ? c.surface2 : "transparent",
    opacity: busy ? 0.55 : 1,
    flexShrink: 0,
  });

  return (
    <View
      testID="choices-pending-panel"
      style={{
        width: compact ? "100%" : 440,
        maxWidth: "100%",
        maxHeight: compact ? MOBILE_PANEL_MAX_HEIGHT : DESKTOP_PANEL_MAX_HEIGHT,
        flexShrink: 1,
        minWidth: 0,
        minHeight: 0,
        padding: 12,
        gap: 8,
        backgroundColor: c.surface0,
      }}
    >
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8, flexShrink: 0, minWidth: 0 }}>
        <View style={{ flex: 1, minWidth: 0, flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
          <Text testID="choices-pending-title" style={{ color: c.foreground, fontSize: base, lineHeight: base + 6, fontWeight: "600", flexShrink: 0 }}>
            问答
          </Text>
          {statusText ? (
            <Text testID="qa-panel-status" style={{ color: statusColor, fontSize: sm, lineHeight: sm + 4, fontWeight: "500", flexShrink: 1 }}>
              {statusText}
            </Text>
          ) : null}
        </View>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 0 }}>
          {totalAnswers > 0 ? (
            <Pressable
              testID="qa-mark-all-read"
              accessibilityRole="button"
              accessibilityLabel="全部已读"
              disabled={busy}
              onPress={() => { void runQaAction("all", { action: "mark_all_read" }); }}
              style={headerButtonStyle}
            >
              <Text style={{ color: c.foreground, fontSize: sm, lineHeight: sm + 4, fontWeight: "500" }}>全部已读</Text>
            </Pressable>
          ) : null}
          <Pressable
            testID="qa-panel-close"
            accessibilityRole="button"
            accessibilityLabel="关闭问答面板"
            onPress={close}
            style={headerButtonStyle}
          >
            <Text style={{ color: c.foregroundMuted, fontSize: sm, lineHeight: sm + 4 }}>关闭</Text>
          </Pressable>
        </View>
      </View>

      {error ? (
        <View
          testID="qa-panel-error"
          accessibilityRole="alert"
          style={{ flexShrink: 0, paddingHorizontal: 8, paddingVertical: 6, borderRadius: 6, borderWidth: 1, borderColor: c.statusDanger, backgroundColor: c.surface1 }}
        >
          <Text style={{ color: c.foreground, fontSize: sm, lineHeight: sm + 4 }}>{error}</Text>
        </View>
      ) : null}

      {both ? (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 0, minWidth: 0 }}>
          <Pressable
            testID="qa-tab-pending"
            accessibilityRole="button"
            accessibilityLabel={`待我处理 (${pendingCount})`}
            accessibilityState={{ selected: effectiveTab === "pending" }}
            onPress={() => setActiveTab("pending")}
            style={({ pressed }) => ({
              flex: 1, minWidth: 0, minHeight: compact ? 40 : 32, paddingHorizontal: 8, paddingVertical: 6,
              flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 6,
              borderRadius: 8, borderWidth: 1,
              borderColor: effectiveTab === "pending" ? c.border : "transparent",
              backgroundColor: effectiveTab === "pending" ? c.surface2 : pressed ? c.surface1 : "transparent",
            })}
          >
            <Text numberOfLines={1} style={{ color: effectiveTab === "pending" ? c.foreground : c.foregroundMuted, fontSize: sm, lineHeight: sm + 4, fontWeight: effectiveTab === "pending" ? "600" : "400" }}>
              {`待我处理 (${pendingCount})`}
            </Text>
          </Pressable>
          <Pressable
            testID="qa-tab-answers"
            accessibilityRole="button"
            accessibilityLabel={`AI 回答 (${totalAnswers})`}
            accessibilityState={{ selected: effectiveTab === "answers" }}
            onPress={() => setActiveTab("answers")}
            style={({ pressed }) => ({
              flex: 1, minWidth: 0, minHeight: compact ? 40 : 32, paddingHorizontal: 8, paddingVertical: 6,
              flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 6,
              borderRadius: 8, borderWidth: 1,
              borderColor: effectiveTab === "answers" ? c.border : "transparent",
              backgroundColor: effectiveTab === "answers" ? c.surface2 : pressed ? c.surface1 : "transparent",
            })}
          >
            {unreadCount > 0 ? (
              <View testID="qa-tab-answers-dot" style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: c.accent, flexShrink: 0 }} />
            ) : null}
            <Text numberOfLines={1} style={{ flexShrink: 1, color: effectiveTab === "answers" ? c.foreground : c.foregroundMuted, fontSize: sm, lineHeight: sm + 4, fontWeight: effectiveTab === "answers" ? "600" : "400" }}>
              {`AI 回答 (${totalAnswers})`}
            </Text>
          </Pressable>
        </View>
      ) : null}

      {effectiveTab === "pending" ? (
        pendingViews.length > 0 ? (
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
          <Text style={{ color: c.foregroundMuted, fontSize: sm, lineHeight: sm + 4 }}>当前没有待处理事项</Text>
        )
      ) : (
        <ScrollView
          testID="qa-answers-scroll"
          style={{ flexShrink: 1, minHeight: 0, maxHeight: listMaxHeight, minWidth: 0 }}
          contentContainerStyle={{ gap: 8, paddingBottom: 4 }}
          keyboardShouldPersistTaps="handled"
        >
          {visibleQaItems.length === 0 ? (
            <Text style={{ color: c.foregroundMuted, fontSize: sm, lineHeight: sm + 4 }}>暂无 AI 回答</Text>
          ) : visibleQaItems.map(item => (
            <QaAnswerCard
              key={item.answerId}
              item={item}
              expanded={expandedIds.has(item.answerId)}
              detailOpen={detailOpen[item.answerId] === true}
              busy={busy}
              theme={theme}
              compact={compact}
              onToggle={() => toggleExpanded(item.answerId)}
              onToggleDetail={() => toggleDetail(item.answerId)}
              onMark={() => { void runQaAction(`read:${item.answerId}`, { action: "mark_read", answerId: item.answerId }); }}
            />
          ))}
        </ScrollView>
      )}
    </View>
  );
}

/** 注册顶栏「问答」胶囊（保持 choices-pending 注册位，排在批注前第一位；返回解除函数）。 */
export function registerChoicePill(client: PluginClientContext): () => void {
  return client.addComposerPillItem({ id: "choices-pending", title: "问答", Component: PendingChoicesPill });
}
