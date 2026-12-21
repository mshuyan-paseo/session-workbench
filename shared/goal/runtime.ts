import { goalVisible, type GoalDoc, type GoalStopReason } from "./contracts.ts";

/**
 * 目标执行状态唯一判定（派单 58 §3.1）——客户端胶囊与服务端 reconcile 共用这一个纯函数。
 *
 * 铁律：绿色（运行中）和蓝色（等待中）只能由实时快照证明；持久化记录（doc.loop）只用来
 * 解释停下的原因。持久化记录说「在跑」而实时状态不支持时，必须显示红色。
 *
 * 实时快照字段以 Paseo 0.22.0 真实契约为准：
 *   - 服务端 refresh() 返回全量 AgentSnapshotPayload（status/nextTurnPending/waitingOn/
 *     localWaitingOn/backgroundWork 齐全），行为不变；
 *   - 客户端 useAgent 只投影 status/backgroundWork（contracts.d.ts:81-110），waitingOn 等
 *     由官方 agents.list({subscribe}) 观察补齐。
 *
 * 返工 1（派单 58-rework-1）：
 *   - §1 返回 recheckAt（resuming 时为 loop.since + windowMs，否则 null），客户端 hook 据此
 *     设定时器到点重渲染，窗口到期不再停留在「接力中」。
 *   - §3 区分「字段已知」与「字段未知」（undefined = 未知，绝不当成 0）：空闲 + backgroundWork
 *     已知为 0 + 等待字段未知时，若持久化 loop.state === "waiting" 显示蓝色（服务端用全量快照
 *     且每次状态变化重写该记录）；否则按现有规则红/黄。任何情况都不得显示绿色。
 */

export interface GoalLiveSnapshot {
  /** 宿主原生状态枚举：initializing | idle | running | error | closed。 */
  status: string;
  nextTurnPending?: boolean;
  /** undefined 表示「未知」（观察降级/快照未到达），绝不等同于 0。 */
  waitingOn?: number;
  localWaitingOn?: number;
  backgroundWork?: { count: number } | null;
}

export type GoalRuntimeState = "running" | "waiting" | "resuming" | "paused" | "stalled";

export interface GoalRuntime {
  state: GoalRuntimeState;
  /** 红色/暂停时解释停下的原因；其余状态为 null。 */
  reason: GoalStopReason | null;
  /** 下一次需要重新评估的时刻（resuming 窗口到期）；无需重评估为 null。客户端据此设定时器。 */
  recheckAt: number | null;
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

  // 橙色·已暂停（派单 74）：用户手动暂停最先判断——即使点暂停时当前回合还在收尾
  // （实时 running/排队/等待），胶囊和面板也立即如实显示「已暂停」并提供「继续」。
  if (doc.loop?.state === "stalled" && doc.loop.reason === "user_paused") {
    return { state: "paused", reason: "user_paused", recheckAt: null };
  }

  // 绿色·运行中：实时快照证明在跑（running 或已有新轮排队）。
  if (live.status === "running" || live.nextTurnPending === true) {
    return { state: "running", reason: null, recheckAt: null };
  }

  const loop = doc.loop;
  const waitingKnown = live.waitingOn !== undefined || live.localWaitingOn !== undefined;
  const waitingPositive = (live.waitingOn ?? 0) > 0 || (live.localWaitingOn ?? 0) > 0;
  const bgCount = live.backgroundWork?.count;

  // 蓝色·等待中：实时快照空闲，且实时证明有等待工作（已知等待计数 > 0 或后台工作 > 0）。
  if (live.status === "idle" && (waitingPositive || (bgCount ?? 0) > 0)) {
    return { state: "waiting", reason: null, recheckAt: null };
  }

  // 蓝色·等待中（降级保真，返工 1 §3）：空闲 + backgroundWork 已知为 0 + 等待字段未知，
  // 持久化记录为 waiting（服务端全量快照判定且每次状态变化重写）→ 蓝色。绝不显示绿色。
  if (live.status === "idle" && !waitingKnown && bgCount === 0 && loop?.state === "waiting") {
    return { state: "waiting", reason: null, recheckAt: null };
  }

  // 实时 error / closed：红色，原因取实时状态。
  // 派单 109-B（F4）：全耗尽等待（stalled/quota_wait）期间会话落 error 是额度耗尽的真实表现，
  // 保留 quota_wait 原因（直白中文「等待账号额度恢复」），绝不盖成通用 agent_error。
  if (live.status === "error") {
    const reason = loop?.state === "stalled" && loop.reason === "quota_wait" ? "quota_wait" : "agent_error";
    return { state: "stalled", reason, recheckAt: null };
  }
  if (live.status === "closed") return { state: "stalled", reason: "agent_closed", recheckAt: null };

  // 黄色·接力中：持久化 resuming 且仍在确认窗口内；返回窗口到期时刻供客户端定时重评估。
  if (loop?.state === "resuming" && now - loop.since < windowMs) {
    return { state: "resuming", reason: null, recheckAt: loop.since + windowMs };
  }

  // 红色·未在目标模式运行：其余所有情况。原因取持久化记录；记录说在跑而实时不支持时
  // 记 relay_missed（接力没成功）；无记录可解释时 unknown。
  let reason: GoalStopReason;
  if (loop?.state === "stalled" && loop.reason) reason = loop.reason;
  else if (loop?.state === "resuming" || loop?.state === "running") reason = "relay_missed";
  else reason = "unknown";
  return { state: "stalled", reason, recheckAt: null };
}

/** 胶囊状态文案（极简，派单 58 §3.3 示例口径）。 */
export const GOAL_RUNTIME_LABEL: Record<GoalRuntimeState, string> = {
  running: "运行中",
  waiting: "等待子任务",
  resuming: "接力中",
  paused: "已暂停",
  stalled: "未运行",
};

/** 红色原因的直白中文解释（面板展示）。 */
export const GOAL_STOP_REASON_LABEL: Record<GoalStopReason, string> = {
  // 返工 1 §4：插件区分不了手动停止与切号/重启取消（reason 依 provider），文案如实涵盖两者；
  // 原因码保持 user_stopped 兼容已持久化文档，恢复语义不变。
  user_stopped: "回合被中止（手动停止或切换导致）；会话重开后会自动恢复，也可以点恢复",
  user_paused: "已手动暂停，点「继续」或输入恢复命令后继续自动续跑",
  turn_failed: "回合失败，自动重试已用尽",
  max_continuations: "续跑次数已到上限",
  send_failed: "续跑消息发送失败",
  agent_error: "会话进入错误状态",
  agent_closed: "会话已关闭",
  quota_wait: "所有账号额度已用尽，等待账号额度恢复后自动续跑",
  relay_missed: "切换后接力没有成功",
  native_loop_lost: "原生目标循环没有续上",
  unknown: "目标还在，但会话没有在目标模式运行",
};
