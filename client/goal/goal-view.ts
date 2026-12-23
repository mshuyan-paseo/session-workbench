import { useEffect, useReducer, useSyncExternalStore } from "react";
import { useAgent } from "@getpaseo/plugin/client";
import { GOAL_METADATA_KEY, goalDocSchema, goalVisible, type GoalDoc } from "../../shared/goal/contracts";
import { decide, GOAL_STOP_REASON_LABEL, type GoalDecision, type GoalLiveSnapshot, type GoalRuntime } from "../../shared/goal/runtime";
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
  const [, forceRender] = useReducer((count: number) => count + 1, 0);
  const live: GoalLiveSnapshot | null = goal && snapshot ? {
    status: snapshot.status,
    backgroundWork: snapshot.backgroundWork ?? null,
    nextTurnPending: extra?.nextTurnPending,
    waitingOn: extra?.waitingOn,
    localWaitingOn: extra?.localWaitingOn,
    pendingPermissions: extra?.pendingPermissions,
  } : null;
  const runtime = decide({ doc: goal, live }, Date.now());
  // 返工 1 §1：按 recheckAt 设定时器，到点强制重渲染（接力窗口到期不再停留在「接力中」）。
  // R57：等待重试的胶囊时间依赖“用户本地今天/明天/更远日期”，即使计划在明天以后，本地跨零点也要重渲染换相对日期。
  const refreshAt = runtime ? goalPillRefreshAt(runtime, Date.now()) : null;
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

/** 160px 宿主胶囊的紧凑状态词（主控 R57 定稿）；blocked/conversing 等保留完整运行时短句。 */
const COMPACT_GOAL_STATUS: Partial<Record<GoalRuntime["state"], string>> = {
  paused: "已暂停",
  waiting_user: "等待用户",
  running: "运行中",
  waiting: "等待子会话",
  stopped: "已停",
  resuming: "续跑中",
  verifying: "核对中",
};

const goalSummaryOf = (doc: GoalDoc): string => {
  const line = doc.text.replace(/\s+/g, " ").trim();
  return line.length > 24 ? `${line.slice(0, 24)}…` : line;
};

/**
 * 胶囊可见文案（R57 主控定稿，宿主真实 maxWidth:160 + 单行省略）：
 * - waiting_retry：时间/动作放最前（今天 HH:mm、明天、更远 MM-DD），去掉“目标 · ”前缀与摘要；
 *   临时错误「HH:mm 重试 · 原因」，限额「HH:mm 续跑 · 限额」，只允许末尾原因被省略。
 * - 其他状态：状态词在前，目标摘要只用剩余宽度（宿主 ellipsis 截摘要尾部，不裁状态词）；去掉长前缀/origin。
 * - 无 runtime 保持原降级文案。完整原因/绝对日期时间/完整目标在 goalRuntimeDetailText、GoalPanel 与无障碍标签。
 */
export function goalPillLabel(doc: GoalDoc, runtime?: GoalRuntime | null, now: number = Date.now()): string {
  const summary = goalSummaryOf(doc);
  const origin = (doc.origin ?? "user") === "ai" ? "AI 根据你的消息启动 · " : "";
  if (!runtime) return `目标 · ${origin}${summary}`;
  if (runtime.state === "waiting_retry" && runtime.recheckAt !== null) {
    const when = formatGoalPillWhen(runtime.recheckAt, now);
    if (runtime.reason === "quota_wait") return `${when} 续跑 · 限额`;
    const reason = runtime.reason ? GOAL_STOP_REASON_LABEL[runtime.reason] : "";
    return reason ? `${when} 重试 · ${reason}` : `${when} 重试`;
  }
  return `${COMPACT_GOAL_STATUS[runtime.state] ?? runtime.text} · ${summary}`;
}

/**
 * 无障碍标签 + 宿主悬浮提示（真实 ComposerPill title）：不省略地保留来源、完整原因、
 * 绝对本地日期时间（若在等待/续跑）与完整目标正文；可见胶囊的省略号绝不丢信息。
 */
export function goalPillAccessibilityLabel(doc: GoalDoc, runtime?: GoalRuntime | null, now: number = Date.now()): string {
  const fullGoal = doc.text.replace(/\s+/g, " ").trim();
  const origin = (doc.origin ?? "user") === "ai" ? "AI 根据你的消息启动 · " : "";
  if (!runtime) return `目标 · ${origin}${fullGoal}`;
  return `目标 · ${origin}${goalRuntimeDetailText(runtime, now)} · ${fullGoal}`;
}
