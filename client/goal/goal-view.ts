import { useEffect, useReducer, useSyncExternalStore } from "react";
import { useAgent } from "@getpaseo/plugin/client";
import { GOAL_METADATA_KEY, goalDocSchema, goalVisible, type GoalDoc } from "../../shared/goal/contracts";
import { decide, GOAL_STOP_REASON_LABEL, type GoalDecision, type GoalDecisionState, type GoalLiveSnapshot, type GoalRuntime } from "../../shared/goal/runtime";
import { CHOICES_METADATA_KEY, choicesDocSchema, summarizePendingChoices } from "../../shared/choices";
import { EMPTY_GOAL_LIVE_STORE, type GoalLiveStore } from "./live-runtime";

/**
 * 目标视图的官方原生响应式读取：useAgent 选择器只取代理 metadata，
 * 宿主写入广播/重连水合即自动重渲染，零私有订阅生命周期。
 * 快照未到达（useAgent 返回 null）→ null（胶囊暂隐藏）；
 * 键缺失/损坏/归属不符 → null（fail-closed 隐藏，不泄露伪造状态）。
 */

/** 纯函数：从代理 metadata 派生目标文档（可单测）。 */
export function goalViewFromMetadata(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
  agentId: string,
): GoalDoc | null {
  const raw = metadata?.[GOAL_METADATA_KEY];
  if (raw === undefined || raw === null) return null;
  const parsed = goalDocSchema.safeParse(raw);
  if (!parsed.success || parsed.data.agentId !== agentId || !goalVisible(parsed.data)) return null;
  return parsed.data;
}

export function useGoalView(agentId: string): GoalDoc | null {
  const metadata = useAgent(agentId, agent => agent.metadata);
  if (metadata === null) return null;
  return goalViewFromMetadata(metadata, agentId);
}

/**
 * R214：只读原始目标锚点的纯展示投影（不改变胶囊标题/状态标签/槽位等既有外部消费者）。
 * - goalOriginalText：有效非空锚点原文；历史旧文档无 originalGoal 返回 null；
 * - goalOriginalDiffers：原始目标与当前阶段计划实质不同（trim 后比较）时为 true，
 *   面板据此决定渲染「原始目标（已锁定 · AI 不可改）」+「当前阶段计划」双区，或只渲染一份正文。
 */
export function goalOriginalText(goal: Pick<GoalDoc, "originalGoal"> | null | undefined): string | null {
  const value = goal?.originalGoal;
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

export function goalOriginalDiffers(goal: Pick<GoalDoc, "text" | "originalGoal"> | null | undefined): boolean {
  if (!goal) return false;
  const original = goalOriginalText(goal);
  return original !== null && original.trim() !== goal.text.trim();
}

function metadataRecord(value: unknown): Readonly<Record<string, unknown>> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Readonly<Record<string, unknown>> : null;
}

function validChoicesDoc(raw: unknown, expectedAgentId?: string): { updatedAt: number } | null {
  if (raw === undefined || raw === null) return null;
  const parsed = choicesDocSchema.safeParse(raw);
  if (!parsed.success) return null;
  if (expectedAgentId !== undefined && parsed.data.agentId !== expectedAgentId) return null;
  return { updatedAt: parsed.data.updatedAt };
}

export interface PendingChoicesLiveProjection {
  pendingChoicesCount: number;
  pendingChoicesEarliestExpiresAt: number | null;
}

/**
 * 派单 196：客户端目标模式的前端投影与服务端 decide() 必须同口径。
 * 同时接收 useAgent 的 snapshot.metadata 与 GoalLiveStore 全量快照 metadata，各自取出
 * agent.metadata[CHOICES_METADATA_KEY] 并用唯一权威 summarizePendingChoices(raw, now) 现算：
 *  - 两端均为有效 ChoicesDoc 时优选 updatedAt 更新者；
 *  - 仅一端有效时选有效者（损坏值绝不覆盖有效状态）；均无效时 fail-closed 零待确认；
 *  - 每次渲染以当前 now 重算，因此最早到期 earliestExpiresAt 到点后自然退场，不卡死等待态。
 */
export function pendingChoicesLiveFromMetadata(
  metadataFromAgent: unknown,
  metadataFromStore: unknown,
  now: number,
  expectedAgentId?: string,
): PendingChoicesLiveProjection {
  const rawAgent = metadataRecord(metadataFromAgent)?.[CHOICES_METADATA_KEY];
  const rawStore = metadataRecord(metadataFromStore)?.[CHOICES_METADATA_KEY];
  const docAgent = validChoicesDoc(rawAgent, expectedAgentId);
  const docStore = validChoicesDoc(rawStore, expectedAgentId);
  let selected: unknown;
  if (docAgent && docStore) selected = docStore.updatedAt > docAgent.updatedAt ? rawStore : rawAgent;
  else if (docStore) selected = rawStore;
  else if (docAgent) selected = rawAgent;
  else selected = rawAgent !== undefined ? rawAgent : rawStore;
  const summary = summarizePendingChoices(selected, now, expectedAgentId);
  return { pendingChoicesCount: summary.count, pendingChoicesEarliestExpiresAt: summary.earliestExpiresAt };
}

/**
 * 执行状态派生（派单 58 §3.1）：与服务端共用 deriveGoalRuntime。
 * 实时快照取 useAgent 全量投影（status/backgroundWork，宿主每次 agent_update 重渲染）；
 * waitingOn/localWaitingOn/nextTurnPending 由官方观察 store 补齐（useAgent 投影不含，
 * 见 live-runtime.ts 与 report-58 §一降级口径）。store 缺省时降级为仅 useAgent 字段。
 * 严格绑定当前 agentId：切会话不残留上一会话状态。
 */
export function useGoalRuntime(agentId: string, store?: GoalLiveStore | null): GoalRuntime | null {
  const goal = useGoalView(agentId);
  const snapshot = useAgent(agentId, agent => agent);
  // 返工 1 §2：经 useSyncExternalStore 响应式读取实时补充字段（store 更新即重渲染，
  // 同一 agentId 值未变化时引用稳定，React 自动 bail-out）。store 缺省用空 store 保证 hook 顺序。
  const activeStore = store ?? EMPTY_GOAL_LIVE_STORE;
  const extra = useSyncExternalStore(activeStore.subscribe, () => activeStore.getSnapshot(agentId));
  // R111 + R117 R-01：真实宿主观察来源存在时，只有「完整分页快照全部页加载成功且订阅有效」才可用。
  // 首次在途/失败、分页未完成、订阅 error/关闭重建窗口：waitingOn/localWaitingOn/nextTurnPending/
  // pendingPermissions 全为未知，绝不能包装成确定的 undefined 让 decide 按 0/false 误判续跑/权限并错切
  // 暂停槽位；直接以 live=null 交给唯一 decide 契约，如实返回 unknown（live_missing），保留「状态未知 · 继续」。
  // 旧宿主/纯降级模式（无 paseo 观察来源）保持仅 useAgent 字段的既有降级口径。
  const hasSourceMethod = typeof activeStore.hasObservationSource === "function";
  const observationSource = hasSourceMethod ? activeStore.hasObservationSource() : (typeof activeStore.isAvailable === "function" ? activeStore.isAvailable() : activeStore !== EMPTY_GOAL_LIVE_STORE);
  const observationReady = typeof activeStore.isAvailable === "function" ? activeStore.isAvailable() : activeStore !== EMPTY_GOAL_LIVE_STORE;
  const extraReady = !observationSource || (observationReady && extra !== null);
  const [, forceRender] = useReducer((count: number) => count + 1, 0);
  // 派单 196：前端投影补齐待确认卡片状态（useAgent snapshot.metadata 与 store 全量 metadata 优选最新有效文档），
  // 否则服务端已 waiting_user 时前端仍按上一回合 completed 误显示「续跑中」。
  const now = Date.now();
  const pendingChoices = pendingChoicesLiveFromMetadata(snapshot?.metadata, extra?.metadata, now, agentId);
  const live: GoalLiveSnapshot | null = goal && snapshot && extraReady ? {
    status: snapshot.status,
    backgroundWork: snapshot.backgroundWork ?? null,
    nextTurnPending: extra?.nextTurnPending,
    waitingOn: extra?.waitingOn,
    localWaitingOn: extra?.localWaitingOn,
    pendingPermissions: extra?.pendingPermissions,
    pendingChoicesCount: pendingChoices.pendingChoicesCount,
    pendingChoicesEarliestExpiresAt: pendingChoices.pendingChoicesEarliestExpiresAt,
  } : null;
  const runtime = decide({ doc: goal, live }, now);
  // 返工 1 §1：按 recheckAt 设定时器，到点强制重渲染（接力窗口到期不再停留在「接力中」）。
  // R57：等待重试的胶囊时间依赖“用户本地今天/明天/更远日期”，即使计划在明天以后，本地跨零点也要重渲染换相对日期。
  const refreshAt = runtime ? goalPillRefreshAt(runtime, now) : null;
  useEffect(() => {
    if (refreshAt === null) return;
    const timer = setTimeout(forceRender, Math.max(0, refreshAt - Date.now()));
    return () => clearTimeout(timer);
  }, [refreshAt]);
  return runtime;
}

const pad2 = (value: number): string => String(value).padStart(2, "0");
const startOfLocalDay = (date: Date): number => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();

/** 下一次用户本地零点（毫秒时间戳）；用于等待重试相对日期跨零点自动刷新。 */
export function nextLocalMidnightAfter(now: number): number {
  const d = new Date(now);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1, 0, 0, 0, 0).getTime();
}

/** 等待重试胶囊时间（用户本地时区）：今天 HH:mm；明天「明天 HH:mm」；更远「MM-DD HH:mm」。 */
export function formatGoalPillWhen(at: number, now: number): string {
  const target = new Date(at);
  const current = new Date(now);
  const hm = `${pad2(target.getHours())}:${pad2(target.getMinutes())}`;
  const dayDelta = Math.round((startOfLocalDay(target) - startOfLocalDay(current)) / 86_400_000);
  if (dayDelta === 0) return hm;
  if (dayDelta === 1) return `明天 ${hm}`;
  return `${pad2(target.getMonth() + 1)}-${pad2(target.getDate())} ${hm}`;
}

/** 面板/无障碍标签用完整本地日期时间（YYYY-MM-DD HH:mm），不省日期，避免把未来重置误读成今天。 */
export function formatGoalFullDateTime(at: number): string {
  const d = new Date(at);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/** 展开面板/无障碍标签的完整执行说明：等待重试保留完整原因+绝对本地日期时间；续跑保留计划原因。 */
export function goalRuntimeDetailText(runtime: GoalRuntime, now: number = Date.now()): string {
  if (runtime.state === "waiting_retry" && runtime.recheckAt !== null) {
    const reason = runtime.reason ? GOAL_STOP_REASON_LABEL[runtime.reason] : runtime.text;
    const suffix = runtime.reason === "quota_wait" ? "自动继续" : "重试";
    return `${reason} · ${formatGoalFullDateTime(runtime.recheckAt)} ${suffix}`;
  }
  if (runtime.state === "resuming" && runtime.reason) {
    const reason = GOAL_STOP_REASON_LABEL[runtime.reason];
    if (reason && !runtime.text.includes(reason)) return `${runtime.text} · ${reason}`;
  }
  return runtime.text;
}

/**
 * 下一次为了胶囊相对日期/执行状态必须重评估的时刻：recheckAt 与（等待重试时）下一个本地零点取最早。
 * 非等待重试不因日期刷新，保持既有 recheckAt 语义。
 */
export function goalPillRefreshAt(runtime: GoalRuntime, now: number): number | null {
  let refreshAt = runtime.recheckAt;
  if (runtime.state === "waiting_retry" && runtime.recheckAt !== null) {
    const midnight = nextLocalMidnightAfter(now);
    if (refreshAt === null || midnight < refreshAt) refreshAt = midnight;
  }
  return refreshAt;
}

/**
 * 160px 宿主胶囊的完整短状态词（追加 2026-12-23 16:05）。
 * 只是 runtime.state 的展示投影，不重新判断业务状态；原因/摘要/次数/日期时间细节只进面板与无障碍说明。
 */
const COMPACT_GOAL_STATUS: Record<GoalRuntime["state"], string> = {
  hidden: "",
  paused: "已暂停",
  waiting_user: "等待你确认",
  running: "运行中",
  waiting: "等待子会话",
  stopped: "已停",
  resuming: "续跑中",
  verifying: "核对中",
  blocked: "受阻",
  conversing: "未运行",
  unknown: "状态未知",
  waiting_retry: "等待重试",
};

/**
 * 派单 223（R81）：顶栏目标胶囊的注册位置（纯展示投影，不改 shared/goal/runtime.ts 的唯一状态判定）。
 * - "attention"：目标不会自己继续、需要用户处置或确认的状态——显示在批注之后、需求之前（前位 id session-goal-attention）；
 * - "rest"：目标自己会继续/仅需偶尔确认的状态——留在末位（后位 id session-goal）；
 * - "none"：文档不可见（hidden），两个位置都不渲染。
 * 用 Record<GoalDecisionState, GoalPillSlot> 穷举全部状态：新增状态时 typecheck 强制补齐位置，不写散落字符串判断。
 */
export type GoalPillSlot = "none" | "attention" | "rest";

const GOAL_PILL_SLOT: Record<GoalDecisionState, GoalPillSlot> = {
  hidden: "none",
  paused: "attention",
  waiting_user: "attention",
  blocked: "attention",
  stopped: "attention",
  conversing: "attention",
  running: "rest",
  waiting: "rest",
  resuming: "rest",
  verifying: "rest",
  waiting_retry: "rest",
  unknown: "rest",
};

/** R81：唯一位置判定入口；runtime 为空（尚未派生执行态）按末位处理，实际可见性仍由 goalVisible 把关。 */
export function goalPillSlot(runtime?: GoalRuntime | null): GoalPillSlot {
  return runtime ? GOAL_PILL_SLOT[runtime.state] : "rest";
}

/**
 * 胶囊可见文案（追加 2026-12-23 16:05）：只从唯一 decide() 的 runtime.state/recheckAt 取短状态，绝不拼摘要、原因、次数或“目标 ·”前缀。
 * - 等待重试：本地今天「HH:mm 续跑」、明天「明天 HH:mm 续跑」、更远「MM-DD HH:mm 续跑」；不显示重试原因或限额字样。
 * - 其他状态：完整短状态词；桌面与390宽整段文字必须无省略地放下（真实浏览器 scrollWidth <= clientWidth）。
 * - 完整原因/绝对日期时间/全文只进 goalRuntimeDetailText、GoalPanel 与无障碍标签。
 */
export function goalPillLabel(doc: GoalDoc, runtime?: GoalRuntime | null, now: number = Date.now()): string {
  void doc;
  if (!runtime) return "目标";
  if (runtime.state === "waiting_retry" && runtime.recheckAt !== null) return `${formatGoalPillWhen(runtime.recheckAt, now)} 续跑`;
  return COMPACT_GOAL_STATUS[runtime.state];
}

/**
 * 派单 207-A R78：真实 ComposerPill.title 的唯一权威投影（宿主把 title 同时用作无障碍标签与悬停 tooltip）。
 * 只返回极简短标题「会话目标 · 短状态」（不携带目标正文、Markdown、原因、日期时间或次数）：
 * 与需求胶囊 title「需求清单」的克制风格一致，彻底杜绝 PC 悬停目标胶囊时宿主把整篇 Markdown
 * 原文渲染成盖满半屏的暗灰 tooltip。状态细节与全文只保留在点击展开的 GoalPanel 内。
 */
export function goalPillTitle(runtime?: GoalRuntime | null): string {
  if (!runtime) return "会话目标";
  const status = COMPACT_GOAL_STATUS[runtime.state];
  return status ? `会话目标 · ${status}` : "会话目标";
}

/**
 * 纯无障碍摘要（历史完整文本辅助，面板/测试可独立调用）：不省略地保留来源、完整原因、
 * 绝对本地日期时间与完整目标正文。R78 起绝不传给 ComposerPill.title（避免宿主悬停大框）；
 * 可见胶囊的省略号不丢信息的目标由点击展开的 GoalPanel 与 goalPillTitle 的短状态共同承担。
 */
export function goalPillAccessibilityLabel(doc: GoalDoc, runtime?: GoalRuntime | null, now: number = Date.now()): string {
  const fullGoal = doc.text.replace(/\s+/g, " ").trim();
  const origin = (doc.origin ?? "user") === "ai" ? "AI 根据你的消息启动 · " : "";
  if (!runtime) return `目标，${origin}${fullGoal}`;
  return `目标，${origin}${goalRuntimeDetailText(runtime, now)} · ${fullGoal}`;
}
