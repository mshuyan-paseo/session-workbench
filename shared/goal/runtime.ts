import { goalVisible, type GoalDoc, type GoalStopReason } from "./contracts.ts";

/**
 * 目标执行状态唯一判定（派单 58 §3.1）——客户端胶囊与服务端 reconcile 共用这一个纯函数。
 *
 * 铁律：绿色（运行中）和蓝色（等待中）只能由实时快照证明；持久化记录（doc.loop）只用来
 * 解释停下的原因。持久化记录说「在跑」而实时状态不支持时，必须显示红色。
 *
 * 实时快照字段以 Paseo 0.22.0 真实契约为准：
 *   - 服务端 refresh() 返回全量 AgentSnapshotPayload（status/nextTurnPending/waitingOn/
 *     localWaitingOn/backgroundWork 齐全）；
 *   - 客户端 useAgent 只投影 status/backgroundWork（contracts.d.ts:81-110），waitingOn 等
 *     由官方 agents.list({subscribe}) 观察补齐；拿不到时按可选缺省降级（见 report-58 §一）。
 */

export interface GoalLiveSnapshot {
  /** 宿主原生状态枚举：initializing | idle | running | error | closed。 */
  status: string;
  nextTurnPending?: boolean;
  waitingOn?: number;
  localWaitingOn?: number;
  backgroundWork?: { count: number } | null;
}

export type GoalRuntimeState = "running" | "waiting" | "resuming" | "stalled";

export interface GoalRuntime {
  state: GoalRuntimeState;
  /** 红色时解释停下的原因；其余状态为 null。 */
  reason: GoalStopReason | null;
}

/** 接力确认窗口（默认 30 秒，可配置、可注入时钟）。 */
export const DEFAULT_RESUME_WINDOW_MS = 30_000;

/**
 * 从目标文档 + 实时快照派生显示用执行状态。
 * 目标不可见或实时快照未到达 → null（胶囊隐藏，fail-closed）。
 */
export function deriveGoalRuntime(
  doc: GoalDoc | null | undefined,
  live: GoalLiveSnapshot | null | undefined,
  now: number,
  windowMs: number = DEFAULT_RESUME_WINDOW_MS,
): GoalRuntime | null {
  if (!goalVisible(doc) || !live) return null;

  // 绿色·运行中：实时快照证明在跑（running 或已有新轮排队）。
  if (live.status === "running" || live.nextTurnPending === true) {
    return { state: "running", reason: null };
  }

  // 蓝色·等待中：实时快照空闲，但有等待工作（子会话回调/后台工作）。
  if (
    live.status === "idle" &&
    ((live.waitingOn ?? 0) > 0 || (live.localWaitingOn ?? 0) > 0 || (live.backgroundWork?.count ?? 0) > 0)
  ) {
    return { state: "waiting", reason: null };
  }

  // 实时 error / closed：红色，原因取实时状态。
  if (live.status === "error") return { state: "stalled", reason: "agent_error" };
  if (live.status === "closed") return { state: "stalled", reason: "agent_closed" };

  const loop = doc.loop;

  // 黄色·接力中：持久化 resuming 且仍在确认窗口内。
  if (loop?.state === "resuming" && now - loop.since < windowMs) {
    return { state: "resuming", reason: null };
  }

  // 红色·未在目标模式运行：其余所有情况。原因取持久化记录；记录说在跑而实时不支持时
  // 记 relay_missed（接力没成功）；无记录可解释时 unknown。
  let reason: GoalStopReason;
  if (loop?.state === "stalled" && loop.reason) reason = loop.reason;
  else if (loop?.state === "resuming" || loop?.state === "running") reason = "relay_missed";
  else reason = "unknown";
  return { state: "stalled", reason };
}

/** 胶囊状态文案（极简，派单 58 §3.3 示例口径）。 */
export const GOAL_RUNTIME_LABEL: Record<GoalRuntimeState, string> = {
  running: "运行中",
  waiting: "等待子任务",
  resuming: "接力中",
  stalled: "未运行",
};

/** 红色原因的直白中文解释（面板展示）。 */
export const GOAL_STOP_REASON_LABEL: Record<GoalStopReason, string> = {
  user_stopped: "你手动停止了会话",
  turn_failed: "回合失败，自动重试已用尽",
  max_continuations: "续跑次数已到上限",
  send_failed: "续跑消息发送失败",
  agent_error: "会话进入错误状态",
  agent_closed: "会话已关闭",
  relay_missed: "切换后接力没有成功",
  native_loop_lost: "原生目标循环没有续上",
  unknown: "目标还在，但会话没有在目标模式运行",
};
