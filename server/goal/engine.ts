import { createHash, randomUUID } from "node:crypto";
import type { AgentToolDefinition, PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import {
  GOAL_METADATA_KEY,
  GOAL_HISTORY_LIMIT,
  GOAL_MESSAGE_PREFIX,
  goalDocSchema,
  goalVisible,
  newGoalDoc,
  type GoalControlInput,
  type GoalControlOutput,
  type GoalDoc,
  type GoalHistoryEntry,
  type GoalLoop,
  type GoalOrigin,
  type GoalStopReason,
} from "../../shared/goal/contracts.ts";
import { detectGoalMarker, latestInboundMessage, parseGoalCommand, type GoalCommand } from "../../shared/goal/parse.ts";
import type { RequirementItem } from "../../shared/contracts.ts";
import { formatOpenRequirementsIndex } from "../../shared/requirements.ts";
import {
  buildGoalContinuationMessage,
  buildGoalExitMessage,
  buildGoalModePrompt,
  buildGoalRelayMessage,
  buildGoalStartHint,
  buildGoalStartMessage,
  buildGoalUpdateMessage,
  buildGoalPauseMessage,
  buildGoalCompleteNoticeMessage,
} from "../../shared/goal/prompt.ts";
import { sanitizeText } from "../../shared/sanitize.ts";
import type { MetadataTransactionManager } from "../metadata-tx.ts";
import type { SwitchGuard, SwitchGuardStatus } from "./switch-guard.ts";
import { createGoalStartTool, createGoalTools } from "./tools.ts";

/**
 * 跨 Provider 会话目标引擎（派单 58：统一 reconcile 检查步骤）。
 *
 * 两层模型：意图层（active/status/text）+ 执行记录 loop（running/waiting/resuming/stalled）。
 * 所有触发源（turn.after 任何 outcome、turn.before、open.before、启动扫描、宿主 agent_update
 * 状态事件、手动 resume、有界重试、接力确认窗口）汇入唯一的 reconcile(agentId, trigger)：
 * 单飞（同一会话同一时间只有一个在跑）、按 turnId/revision 防重复续跑、决策结果写进 loop。
 * 绿色/蓝色只能由实时快照证明（shared/goal/runtime.ts deriveGoalRuntime，客户端共用）。
 *
 * 宿主契约（Paseo 0.22.0，report-58 §一实证）：
 *   - refresh() 返回全量快照（status/waitingOn/localWaitingOn/nextTurnPending/backgroundWork）；
 *   - 向 closed 会话 send 会重开 provider 会话（agent-loading.js ensureAgentLoaded）；
 *   - canceled outcome 的 reason 依 provider 而定，无保证的 "user" 值：任何 canceled 记
 *     user_stopped、turn.after 不自动恢复；切换/重载诱发的取消由 open.before 触发源恢复；
 *   - 状态变化经官方 agents.list({subscribe}) 观察的 agent_update upsert 获得（无插件 status 钩子）。
 */

/** 引擎所需的最小代理快照面（真实 PaseoAgent / AgentSnapshotPayload 结构满足）。 */
export interface GoalAgentSnapshot {
  id?: string;
  provider: string;
  model: string | null;
  status: string;
  metadata?: Readonly<Record<string, unknown>> | null;
  /** 官方快照标签（0.22.0 AgentSnapshotPayload.labels，ZodDefault 必有；替身可缺省）。 */
  labels?: Readonly<Record<string, string>> | null;
  /** 后台会话标记（0.22.0 AgentSnapshotPayload.background 可选）。 */
  background?: boolean | null;
  backgroundWork?: { count: number } | null;
  nextTurnPending?: boolean;
  /** 等待子会话回调数（含跨主机远程子会话）；等待时 status 仍可为 idle（0.22.0 agent-projections 契约）。 */
  waitingOn?: number;
  localWaitingOn?: number;
}

export interface GoalTimelineEntry {
  turnId?: string | null;
  seqStart?: number;
  item?: { type?: string; text?: unknown; messageId?: unknown; clientMessageId?: unknown; callId?: unknown } | null;
}

/** agents.list({subscribe}) 观察句柄（官方 OwnedSubscription 的最小面）。 */
export interface GoalListSubscription {
  ready: Promise<unknown>;
  subscribe(observer: { snapshot(snapshot: any): void; update(message: any): void }): () => void;
  release(): Promise<void>;
}

/** agents.list 条目最小面：hasActiveWork 只需 status；启动扫描需 id/metadata（真实 FetchAgentsEntry 满足）。 */
export interface GoalAgentListItem {
  status: string;
  id?: string;
  provider?: string;
  model?: string | null;
  metadata?: Readonly<Record<string, unknown>> | null;
  labels?: Readonly<Record<string, string>> | null;
  backgroundWork?: { count: number } | null;
  nextTurnPending?: boolean;
  waitingOn?: number;
  localWaitingOn?: number;
}

/** 引擎所需的最小官方 PaseoApi 面（真实 PaseoApi 结构满足，方法双变）。 */
export interface GoalPaseoApi {
  agents: {
    ref(agentId: string): {
      refresh(): Promise<{ agent: GoalAgentSnapshot | null } | null>;
      send(text: string, options?: { messageId?: string; activeTurnBehavior?: string }): Promise<void>;
      setMetadata(patch: Record<string, unknown>): Promise<void>;
      timeline: {
        refetch(options: { direction: "tail" | "before"; limit: number; wholeTurns: true; cursor?: { epoch: string; seq: number } }): Promise<{
          entries?: readonly GoalTimelineEntry[] | null;
          hasOlder?: boolean;
          startCursor?: { epoch: string; seq: number } | null;
        } | null>;
      };
    };
    list(options: {
      filter?: { labels?: Record<string, string>; includeBackground?: boolean; includeArchived?: boolean };
      page?: { limit: number; cursor?: string };
      subscribe?: Record<string, never>;
    }): Promise<{
      entries: ReadonlyArray<{ agent: GoalAgentListItem }>;
      pageInfo: { hasMore: boolean; nextCursor?: string | null };
      subscription?: GoalListSubscription;
    }>;
  };
}

export interface GoalClock {
  now(): number;
  setTimer(callback: () => void, ms: number): number;
  clearTimer(handle: number): void;
}

const realClock: GoalClock = {
  now: () => Date.now(),
  setTimer: (callback, ms) => setTimeout(callback, ms) as unknown as number,
  clearTimer: handle => clearTimeout(handle),
};

export interface GoalEngineOptions {
  tx: MetadataTransactionManager;
  paseo?: GoalPaseoApi;
  clock?: GoalClock;
  nonce?: () => string;
  log?: (message: string) => void;
  /** Provider 切换后的接力检查延迟（默认 1500ms，可注入时钟单测）。 */
  continuationDelayMs?: number;
  /** 接力确认窗口（默认 30s）：窗口内无回合开始转 relay_missed。 */
  resumeWindowMs?: number;
  /** 有界重试退避（默认 30s/2min/5min）。 */
  retryBackoffMs?: number[];
  /** 有界重试次数上限（默认 3）。 */
  maxRetries?: number;
  /** agent_update 触发去抖（默认 200ms）。 */
  reconcileDebounceMs?: number;
  /** 离线 /goal 回查覆盖的最后 N 条 user_message（默认 50，派单 63 §2.4）。 */
  offlineLookbackUsers?: number;
  /**
   * 需求清单联动只读回调（派单 77 R24）：由 index.server.ts 接入需求服务，
   * 读取失败时接线方安全降级返回空数组并打脱敏 warning。未注入时引擎行为与旧版完全一致。
   */
  getOpenRequirements?: (agentId: string) => Promise<readonly RequirementItem[]>;
  /**
   * 切号守卫读取器（派单 107-C R37）：生产由 index.server.ts 接线 createSwitchGuard()。
   * 真实切号期间暂缓一切合成续跑/接力/重试，落定后按权威快照按需续跑；
   * 未注入时引擎行为与旧版完全一致（fail-open，绝不锁死目标模式）。
   */
  switchGuard?: SwitchGuard;
}

/** session_goal_start / session_goal_update / closeVerified 核实结果（派单 63 返工 1；派单 73-A 扩展关闭）：拒绝必带直白中文原因。 */
export type GoalWriteVerdict =
  | {
      ok: true;
      goal: GoalDoc;
      /** 派单 77（R24）：带未闭需求放行关闭目标时的留痕摘要（工具返回消息用）。 */
      openRequirementsOverride?: { openIds: string[]; reason: string };
    }
  | { ok: false; reason: string };

/** 离线回查分页参数：单页条目上限与页数上限（有界读取，绝不无限翻页）。 */
const OFFLINE_PAGE_LIMIT = 100;
const OFFLINE_MAX_PAGES = 10;

/** reconcile 触发源。 */
export type GoalReconcileTrigger =
  | { kind: "turn.after"; turnId: string | null; outcome: { kind: string }; provider: string }
  | { kind: "turn.before"; turnId: string | null }
  | { kind: "open.before"; provider: string }
  | { kind: "startup" }
  | { kind: "agent-update" }
  | { kind: "retry" }
  | { kind: "confirm"; since: number }
  | { kind: "resume" }
  | { kind: "switch-settled" }
  | { kind: "switch-status" };

/** 停机终态判定（SW-02）：user_paused / user_stopped / max_continuations 一律在 onOpenBefore 豁免，绝不覆写为 resuming。 */
const isTerminalStopLoop = (loop: GoalLoop | undefined): boolean =>
  loop?.state === "stalled" && (
    loop.reason === "user_paused"
    || loop.reason === "user_stopped"
    || loop.reason === "max_continuations"
  );

/** 可自动有界重试的停止原因（user_stopped / max_continuations 只能手动恢复）。
 * native_loop_lost 仅为兼容旧历史文档保留（派单 67 单轨后不再产生）。 */
const RETRYABLE_REASONS = new Set<GoalStopReason>([
  "turn_failed", "send_failed", "relay_missed", "agent_error", "agent_closed", "native_loop_lost",
]);

/** 解析 metadata 中的目标文档：损坏/归属不符一律按无目标处理（读路径 fail-closed 隐藏）。 */
export function parseGoalDoc(metadata: Readonly<Record<string, unknown>> | null | undefined, agentId: string): GoalDoc | null {
  const raw = metadata?.[GOAL_METADATA_KEY];
  if (raw === undefined || raw === null) return null;
  const parsed = goalDocSchema.safeParse(raw);
  if (!parsed.success || parsed.data.agentId !== agentId) return null;
  return parsed.data;
}

/** 本轮 user_message 文本（tail wholeTurns 页内最后一条）。 */
export function lastUserMessageText(entries: readonly GoalTimelineEntry[]): string | null {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const item = entries[index]?.item;
    if (item?.type === "user_message" && typeof item.text === "string") return item.text;
  }
  return null;
}

export class GoalEngine {
  private options: GoalEngineOptions;
  private paseo: GoalPaseoApi | undefined;
  private clock: GoalClock;
  private nonce: () => string;
  private log: (message: string) => void;
  private delayMs: number;
  private windowMs: number;
  private backoffMs: number[];
  private maxRetries: number;
  private debounceMs: number;
  private offlineLookbackUsers: number;
  private disposed = false;
  /** 各类定时器统一按 agentId 归集，dispose/close/archive 一次取消。 */
  private timers = new Map<string, Set<number>>();
  private inFlight = new Set<string>();
  private pendingTrigger = new Map<string, GoalReconcileTrigger>();
  /** 已发送续跑、正在等待确认窗口的会话：非恢复触发不重复发送。 */
  private confirmPending = new Set<string>();
  /** 由启动扫描/状态事件（而非接力或回合）续跑的会话：同一空闲的 turn.after 不再重复发送。 */
  private confirmIdleScan = new Set<string>();
  /** agent_update 指纹去重：避免自身 metadata 写入引发反馈循环。 */
  private fingerprint = new Map<string, string>();
  private observationUnsub: (() => void) | null = null;
  private observation: GoalListSubscription | null = null;
  private background = new Set<Promise<unknown>>();
  private switchGuard: SwitchGuard | undefined;

  constructor(options: GoalEngineOptions) {
    this.options = options;
    this.paseo = options.paseo;
    this.clock = options.clock ?? realClock;
    this.nonce = options.nonce ?? (() => randomUUID().slice(0, 8));
    this.log = options.log ?? (() => {});
    this.delayMs = options.continuationDelayMs ?? 1500;
    this.windowMs = options.resumeWindowMs ?? 30_000;
    this.backoffMs = options.retryBackoffMs ?? [30_000, 120_000, 300_000];
    this.maxRetries = options.maxRetries ?? 3;
    this.debounceMs = options.reconcileDebounceMs ?? 200;
    this.offlineLookbackUsers = options.offlineLookbackUsers ?? 50;
    this.switchGuard = options.switchGuard;
  }

  /** 首个宿主上下文绑定；后续幂等忽略。 */
  bind(paseo: GoalPaseoApi): void {
    if (!this.paseo) this.paseo = paseo;
  }

  private api(): GoalPaseoApi {
    if (!this.paseo) throw new Error("目标引擎尚未绑定宿主上下文");
    return this.paseo;
  }

  /** 跟踪后台 Promise：统一捕获，dispose 时等待落定，零 unhandledRejection。 */
  private track(work: Promise<unknown>): void {
    const settled = work.catch(() => {});
    this.background.add(settled);
    void settled.then(() => { this.background.delete(settled); });
  }

  private fail(scope: string, error: unknown): void {
    this.log(`[session-workbench] 目标引擎${scope}失败（非致命）：${sanitizeText(error)}`);
  }

  // ---- 定时器归集 ----

  private addTimer(agentId: string, callback: () => void, ms: number): void {
    if (this.disposed) return;
    const handle = this.clock.setTimer(() => {
      this.timers.get(agentId)?.delete(handle);
      callback();
    }, ms);
    let set = this.timers.get(agentId);
    if (!set) { set = new Set(); this.timers.set(agentId, set); }
    set.add(handle);
  }

  private cancelTimers(agentId: string): void {
    const set = this.timers.get(agentId);
    if (set) { for (const handle of set) this.clock.clearTimer(handle); set.clear(); }
  }

  private guardStatusOf(provider: string, agentId: string): SwitchGuardStatus {
    return this.switchGuard?.status?.(provider, agentId)
      ?? (this.switchGuard?.isBusy(provider, agentId) ? "switching" : "idle");
  }

  /**
   * 切号暂缓（派单 107-C R37；SW-01 扩展三态跃迁通知）：取消该会话全部 retry/confirm/open.before
   * 定时器与确认标志，登记守卫监听——switching ↔ quota_wait 跃迁时立即触发 switch-status 重判；
   * 切号落定（busy→idle 去抖二次确认）后汇入 switch-settled 重判。
   */
  private deferForSwitch(agentId: string, provider: string): void {
    this.cancelTimers(agentId);
    this.confirmPending.delete(agentId);
    this.confirmIdleScan.delete(agentId);
    this.switchGuard?.watchAgent(
      agentId,
      provider,
      () => { this.track(this.reconcile(agentId, { kind: "switch-settled" })); },
      () => { this.track(this.reconcile(agentId, { kind: "switch-status" })); },
    );
  }

  /** 权威新鲜读目标（只读，不入事务队列）。 */
  async readGoal(agentId: string): Promise<GoalDoc | null> {
    const snapshot = await this.api().agents.ref(agentId).refresh();
    return parseGoalDoc(snapshot?.agent?.metadata, agentId);
  }

  private async sendGoal(agentId: string, text: string, action: string, ref: string): Promise<void> {
    const messageId = `${GOAL_MESSAGE_PREFIX}${action}:${agentId}:${ref}:${this.nonce()}`;
    await this.api().agents.ref(agentId).send(text, { messageId, activeTurnBehavior: "steer" });
  }

  // ---- 控制 RPC（面板 / Command Center / 工具共用） ----

  async control(input: GoalControlInput): Promise<GoalControlOutput> {
    if (this.disposed) throw new Error("会话工作台插件已停止");
    const agentId = input.agentId;
    if (input.action === "get") return { goal: await this.readGoal(agentId) };

    if (input.action === "set") {
      const { doc, replaced } = await this.setGoalTransaction(agentId, input.text, "user");
      if (!doc) throw new Error("目标写入失败");
      if (input.notify === true) {
        try {
          // 派单 67 语义收口：替换已有生效目标发变更通知，新建发启动通知。
          const message = replaced ? buildGoalUpdateMessage(doc) : buildGoalStartMessage(doc);
          await this.sendGoal(agentId, message, replaced ? "goal-update" : "goal-set", String(doc.revision));
        } catch (error) {
          throw new Error(`目标已保存，但通知发送失败：${sanitizeText(error)}`);
        }
      }
      return { goal: doc };
    }

    if (input.action === "update") {
      const doc = await this.options.tx.run(agentId, async tx => {
        const existing = parseGoalDoc((await tx.refresh())?.agent?.metadata, agentId);
        if (!existing) throw new Error(`会话 ${agentId} 没有会话目标，无法编辑`);
        // SW-03：拒绝复活已关闭/已归档目标文档，避免旧续跑计数/旧来源/旧历史污染新目标。
        if (!goalVisible(existing)) throw new Error(`会话 ${agentId} 没有生效的会话目标，无法编辑（已删除/已完成/已取消或已归档的目标不能复活）`);
        const now = this.clock.now();
        const entry: GoalHistoryEntry = { text: input.text, changeNote: input.changeNote?.trim() || "用户手动编辑目标", source: "user", at: now };
        const next: GoalDoc = {
          ...existing,
          text: input.text,
          revision: existing.revision + 1,
          active: true,
          status: "active",
          archivedAt: null,
          updatedAt: now,
          history: [...(existing.history ?? []), entry].slice(-GOAL_HISTORY_LIMIT),
        };
        await tx.write({ [GOAL_METADATA_KEY]: next });
        return next;
      });
      if (input.notify !== false) {
        try {
          await this.sendGoal(agentId, buildGoalUpdateMessage(doc), "goal-update", String(doc.revision));
        } catch (error) {
          throw new Error(`目标已保存，但变更通知发送失败：${sanitizeText(error)}`);
        }
      }
      return { goal: doc };
    }

    if (input.action === "resume") {
      // 手动恢复（派单 58 §3.3；派单 67 收紧）：只恢复生效目标（active 且未归档）；
      // 禁止复活 deleted/completed/cancelled 历史目标。清除停止原因与重试计数；
      // max_continuations 清零续跑计数；立即强制检查。
      const doc = await this.options.tx.run(agentId, async tx => {
        const existing = parseGoalDoc((await tx.refresh())?.agent?.metadata, agentId);
        if (!goalVisible(existing)) throw new Error(`会话 ${agentId} 没有生效目标，无法恢复（已删除/已完成/已取消的目标不能复活）`);
        const now = this.clock.now();
        const next: GoalDoc = {
          ...existing,
          active: true,
          status: "active",
          archivedAt: null,
          updatedAt: now,
          continuationCount: existing.loop?.reason === "max_continuations" ? 0 : existing.continuationCount,
          loop: { state: "resuming", reason: null, since: now, attempts: 0, lastTurnId: existing.loop?.lastTurnId ?? null },
        };
        await tx.write({ [GOAL_METADATA_KEY]: next });
        return next;
      });
      this.cancelTimers(agentId);
      await this.reconcile(agentId, { kind: "resume" });
      return { goal: await this.readGoal(agentId) };
    }

    // 手动暂停（派单 74）：写 stalled/user_paused、取消全部待发续跑；运行中同步发暂停通知。
    if (input.action === "pause") {
      const doc = await this.pauseGoal(agentId);
      return { goal: doc };
    }

    // delete / complete / cancel：关闭目标并取消待发续跑。
    const status = input.action === "delete" ? "deleted" : input.action === "complete" ? "completed" : "cancelled";
    const doc = await this.closeGoal(agentId, status);
    if ((input.action === "delete" || input.action === "complete") && doc) {
      const snapshot = await this.api().agents.ref(agentId).refresh();
      if (snapshot?.agent?.status === "running") {
        // R2-G5-04 / 派单 74：与 set/update 同一契约——目标已关闭，退出/结束指令发送失败统一结构化中文报错（脱敏）。
        const isDelete = input.action === "delete";
        try {
          await this.sendGoal(
            agentId,
            isDelete ? buildGoalExitMessage() : buildGoalCompleteNoticeMessage(),
            isDelete ? "goal-exit" : "goal-complete-exit",
            String(doc.revision),
          );
        } catch (error) {
          throw new Error(isDelete
            ? `目标已删除，但退出指令发送失败：${sanitizeText(error)}`
            : `目标已标记完成，但结束通知发送失败：${sanitizeText(error)}`);
        }
      }
    }
    return { goal: doc };
  }

  /**
   * 手动暂停（派单 74）：仅生效目标可暂停（事务内新鲜读核实，无生效目标直白中文拒绝）。
   * 写 loop stalled/user_paused（4 态不变，旧文档兼容），立即取消全部定时器与确认标志；
   * 实时快照 running 时同步发暂停通知（goal-pause 唯一 messageId），发送失败按统一契约
   * 抛脱敏错误「目标已暂停，但暂停通知发送失败：…」。暂停期间 reconcile 铁壁守卫保证
   * 任何非 resume 触发零覆写、零续跑。
   */
  private async pauseGoal(agentId: string): Promise<GoalDoc> {
    const doc = await this.options.tx.run(agentId, async tx => {
      const existing = parseGoalDoc((await tx.refresh())?.agent?.metadata, agentId);
      if (!goalVisible(existing)) throw new Error(`会话 ${agentId} 没有生效目标，无法暂停（已删除/已完成/已取消的目标不能暂停）`);
      const now = this.clock.now();
      const next: GoalDoc = {
        ...existing,
        updatedAt: now,
        loop: { state: "stalled", reason: "user_paused", since: now, attempts: 0, lastTurnId: existing.loop?.lastTurnId ?? null },
      };
      await tx.write({ [GOAL_METADATA_KEY]: next });
      return next;
    });
    this.cancelTimers(agentId);
    this.confirmPending.delete(agentId);
    this.confirmIdleScan.delete(agentId);
    this.switchGuard?.unwatchAgent(agentId);
    const snapshot = await this.api().agents.ref(agentId).refresh();
    if (snapshot?.agent?.status === "running") {
      try {
        await this.sendGoal(agentId, buildGoalPauseMessage(), "goal-pause", String(doc.revision));
      } catch (error) {
        throw new Error(`目标已暂停，但暂停通知发送失败：${sanitizeText(error)}`);
      }
    }
    return doc;
  }

  /** 关闭目标（幂等）：写状态、取消续跑定时器；无目标时返回 null。 */
  private async closeGoal(agentId: string, status: "completed" | "cancelled" | "deleted"): Promise<GoalDoc | null> {
    const doc = await this.options.tx.run(agentId, async tx => {
      const existing = parseGoalDoc((await tx.refresh())?.agent?.metadata, agentId);
      if (!existing) return null;
      if (!existing.active && existing.status === status) return existing;
      // 派单 67：关闭即彻底清除残留执行态（running/waiting/resuming/stalled），避免过期 loop 残留。
      const next: GoalDoc = { ...existing, active: false, status, loop: undefined, updatedAt: this.clock.now() };
      await tx.write({ [GOAL_METADATA_KEY]: next });
      return next;
    });
    this.cancelTimers(agentId);
    this.confirmPending.delete(agentId);
    this.confirmIdleScan.delete(agentId);
    this.switchGuard?.unwatchAgent(agentId);
    return doc;
  }

  // ---- /goal 命令应用（turn.before 与 turn.after 共用，幂等） ----

  private async applyCommand(agentId: string, command: GoalCommand, provider: string, model: string | null): Promise<void> {
    if (command.kind === "clear") {
      await this.closeGoal(agentId, "cancelled");
      return;
    }
    // 派单 74：CLI（paseo send）兜底识别 pause/resume，与面板 RPC 完全同语义。
    if (command.kind === "pause") {
      await this.control({ agentId, action: "pause" });
      return;
    }
    if (command.kind === "resume") {
      await this.control({ agentId, action: "resume" });
      return;
    }
    await this.options.tx.run(agentId, async tx => {
      const existing = parseGoalDoc((await tx.refresh())?.agent?.metadata, agentId);
      const now = this.clock.now();
      if (existing && existing.active && existing.archivedAt === null && existing.text === command.text) {
        if (existing.lastActiveProvider !== provider || existing.lastActiveModel !== model) {
          await tx.write({ [GOAL_METADATA_KEY]: { ...existing, lastActiveProvider: provider, lastActiveModel: model, updatedAt: now } });
        }
        return;
      }
      const next: GoalDoc = {
        ...(existing ?? newGoalDoc(agentId, command.text, now)),
        text: command.text,
        active: true,
        status: "active",
        archivedAt: null,
        revision: existing ? existing.revision + 1 : 1,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
        continuationCount: 0,
        lastContinuedTurnId: null,
        lastActiveProvider: provider,
        lastActiveModel: model,
        nativeGoalProvider: null,
        loop: undefined,
        origin: "user",
        rationale: undefined,
        triggerMessageId: undefined,
        history: undefined,
      };
      await tx.write({ [GOAL_METADATA_KEY]: next });
    });
    this.cancelTimers(agentId);
  }

  // ---- AI 自启与更新目标（派单 63 返工 1 REQ-18/REQ-20） ----

  /**
   * set 事务（面板 set 与 AI 自启共用）：新建或整体替换，revision 递增。
   * 整体替换清空修订历史与 AI 来源字段；rejectIfActive 供 start 在事务内再守一道「已有生效目标拒绝」。
   * 绝不发送通知——set 的通知由 control 按 notify 开关处理，AI 自启永不通知。
   */
  private async setGoalTransaction(
    agentId: string,
    text: string,
    origin: GoalOrigin,
    extras: { rationale?: string; triggerMessageId?: string; rejectIfActive?: boolean } = {},
  ): Promise<{ doc: GoalDoc | null; replaced: boolean }> {
    let replaced = false;
    let rejected = false;
    const doc = await this.options.tx.run(agentId, async tx => {
      const snapshot = await tx.refresh();
      const existing = parseGoalDoc(snapshot?.agent?.metadata, agentId);
      if (extras.rejectIfActive && goalVisible(existing)) { rejected = true; return null; }
      replaced = existing !== null;
      const now = this.clock.now();
      const next: GoalDoc = {
        ...(existing ?? newGoalDoc(agentId, text, now)),
        text,
        active: true,
        status: "active",
        archivedAt: null,
        revision: existing ? existing.revision + 1 : 1,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
        continuationCount: 0,
        lastContinuedTurnId: null,
        nativeGoalProvider: null,
        loop: undefined,
        origin,
        rationale: origin === "ai" ? extras.rationale : undefined,
        triggerMessageId: origin === "ai" ? extras.triggerMessageId : undefined,
        history: undefined,
        lastActiveProvider: snapshot?.agent?.provider ?? existing?.lastActiveProvider ?? null,
        lastActiveModel: snapshot?.agent?.model ?? null,
      };
      await tx.write({ [GOAL_METADATA_KEY]: next });
      return next;
    });
    if (rejected || !doc) return { doc: null, replaced };
    this.cancelTimers(agentId);
    return { doc, replaced };
  }

  /**
   * 交互式根会话判定（start/update 共用，与 onOpenBefore 一致）：
   * context 的 parentAgentId/background + 新鲜快照 labels["paseo.parent-agent-id"]/background。
   * 通过返回 null，否则返回直白中文拒绝原因。
   */
  private async rootRejection(agentId: string, caller: { parentAgentId?: string | null; background?: boolean }): Promise<string | null> {
    if (caller.background === true) return "后台会话不能操作目标模式，只有交互式根会话可以调用";
    if (typeof caller.parentAgentId === "string" && caller.parentAgentId.length > 0) {
      return "子会话不能操作目标模式，只有交互式根会话可以调用";
    }
    let snap: GoalAgentSnapshot | null | undefined;
    try {
      snap = (await this.api().agents.ref(agentId).refresh())?.agent;
    } catch {
      return "无法读取会话快照，核实失败，未写入任何数据";
    }
    if (!snap) return "无法读取会话快照，核实失败，未写入任何数据";
    const parentLabel = snap.labels?.["paseo.parent-agent-id"];
    if ((typeof parentLabel === "string" && parentLabel.trim().length > 0) || snap.background === true) {
      return "子会话或后台会话不能操作目标模式，只有交互式根会话可以调用";
    }
    return null;
  }

  /**
   * session_goal_start 的确定性边界（意图由 AI 判断，程序只守边界）：
   * 1) 交互式根会话；2) 无生效目标（有则提示改用 session_goal_update，事务内再守一道）；
   * 3) 本回合必须由真实用户消息触发——最新入站消息是 user_message 且非本插件前缀
   *    （latestInboundMessage，宿主源码文件:行号依据见 REQUIREMENTS.md REQ-18）；
   *    插件续跑/接力、其他会话消息/通知、定时任务触发的回合一律拒绝。
   * 任何一项不过或读取失败返回直白中文拒绝原因，不写入任何数据（fail-closed）。
   * 通过后沿用 set 事务（origin ai + rationale + triggerMessageId），不发 set 通知，
   * 之后由 reconcile 照常接管续跑。
   */
  async startVerified(
    agentId: string,
    text: string,
    rationale: string,
    caller: { parentAgentId?: string | null; background?: boolean },
  ): Promise<GoalWriteVerdict> {
    if (this.disposed) return { ok: false, reason: "会话工作台插件已停止，无法启动目标模式" };
    const rootReason = await this.rootRejection(agentId, caller);
    if (rootReason) return { ok: false, reason: rootReason };
    const existing = await this.readGoal(agentId);
    if (goalVisible(existing)) {
      return { ok: false, reason: "本会话已有生效目标，不能重复启动；如需调整目标请改用 session_goal_update" };
    }
    let entries: readonly GoalTimelineEntry[];
    try {
      entries = (await this.api().agents.ref(agentId).timeline.refetch({ direction: "tail", limit: 1, wholeTurns: true }))?.entries ?? [];
    } catch {
      return { ok: false, reason: "无法读取会话时间线，无法核实触发来源，未启动目标模式" };
    }
    const inbound = latestInboundMessage(entries);
    if (!inbound) return { ok: false, reason: "本回合没有找到入站消息，无法核实触发来源，未启动目标模式" };
    if (inbound.kind === "plugin") {
      return { ok: false, reason: "本回合由插件自身的续跑/接力消息触发，不能自行启动目标模式" };
    }
    if (inbound.kind === "non-user") {
      return { ok: false, reason: "本回合由其他会话的消息/通知或定时任务触发，不能自行启动目标模式" };
    }
    const triggerMessageId = inbound.messageId ?? inbound.clientMessageId ?? undefined;
    const { doc } = await this.setGoalTransaction(agentId, text, "ai", { rationale, triggerMessageId, rejectIfActive: true });
    if (!doc) return { ok: false, reason: "本会话已有生效目标，不能重复启动；如需调整目标请改用 session_goal_update" };
    return { ok: true, goal: doc };
  }

  /**
   * session_goal_update（REQ-20）：仅交互式根会话、目标生效时可用。
   * 覆写最新完整目标正文（revision+1），写入修订历史（source ai，保留最近 20 条）。
   * 绝不向本会话发送目标变更消息（避免自激循环）；用户手动编辑走 control update 仍发通知。
   */
  async updateVerified(
    agentId: string,
    text: string,
    changeNote: string,
    caller: { parentAgentId?: string | null; background?: boolean },
  ): Promise<GoalWriteVerdict> {
    if (this.disposed) return { ok: false, reason: "会话工作台插件已停止，无法更新目标" };
    const rootReason = await this.rootRejection(agentId, caller);
    if (rootReason) return { ok: false, reason: rootReason };
    let updated: GoalDoc | null = null;
    await this.options.tx.run(agentId, async tx => {
      const fresh = parseGoalDoc((await tx.refresh())?.agent?.metadata, agentId);
      if (!goalVisible(fresh)) return;
      const now = this.clock.now();
      const entry: GoalHistoryEntry = { text, changeNote, source: "ai", at: now };
      updated = {
        ...fresh,
        text,
        revision: fresh.revision + 1,
        updatedAt: now,
        history: [...(fresh.history ?? []), entry].slice(-GOAL_HISTORY_LIMIT),
      };
      await tx.write({ [GOAL_METADATA_KEY]: updated });
    });
    if (!updated) return { ok: false, reason: "本会话没有生效目标，无法更新；请先用 session_goal_start 启动" };
    return { ok: true, goal: updated };
  }

  /**
   * session_goal_complete / session_goal_cancel 的确定性守卫（派单 73-A，与 startVerified/updateVerified 同型）：
   * 1) 插件未停止；2) 仅交互式根会话；3) 事务内新鲜读核实 goalVisible——
   * 无生效目标时 fail-closed 拒绝（零写入，绝不覆盖历史文档）；存在生效目标时关闭目标并清空 loop
   * （与 closeGoal 同语义：取消定时器、清理 confirmPending/confirmIdleScan）。
   * 面板/RPC 的 control complete/cancel 行为保持不变。
   *
   * 派单 77（R24）完成前置守卫（仅 status completed 且接入了 getOpenRequirements 时生效）：
   * 写入前读取未关闭需求——默认 fail-closed 拒绝（零写入、目标保持生效），返回中文原因与
   * 未闭条目精简列表（id/status/title/doneWhen?）；allowOpenRequirements:true 必须附非空
   * openRequirementsReason 才放行（verdict 携带留痕摘要）。session_goal_cancel 与面板手动完成不受影响。
   */
  async closeVerified(
    agentId: string,
    status: "completed" | "cancelled",
    caller: { parentAgentId?: string | null; background?: boolean },
    override: { allowOpenRequirements?: boolean; openRequirementsReason?: string } = {},
  ): Promise<GoalWriteVerdict> {
    if (this.disposed) return { ok: false, reason: "会话工作台插件已停止，无法关闭目标" };
    const rootReason = await this.rootRejection(agentId, caller);
    if (rootReason) return { ok: false, reason: rootReason };
    let openRequirementsOverride: { openIds: string[]; reason: string } | undefined;
    if (status === "completed" && this.options.getOpenRequirements) {
      let openItems: readonly RequirementItem[] = [];
      try {
        openItems = await this.options.getOpenRequirements(agentId);
      } catch (error) {
        // 接线方已降级；此处双保险：读取失败按无未闭需求处理，绝不阻断关闭，只记脱敏日志。
        this.fail("未闭需求读取", error);
      }
      if (openItems.length > 0) {
        if (override.allowOpenRequirements !== true) {
          const list = openItems.map(item =>
            `- ${item.id} [${item.status}] ${item.title}${item.doneWhen?.trim() ? `（完成标准：${item.doneWhen.trim()}）` : ""}`).join("\n");
          return {
            ok: false,
            reason: `本会话仍有 ${openItems.length} 条未关闭需求，默认不能标记目标完成。请先逐条处置：doneWhen 已实测达成的标 done，需等待确认的改标 waiting，用户撤销的标 cancelled；确需带未闭需求关闭目标时，传 allowOpenRequirements: true 并在 openRequirementsReason 写清理由。\n未关闭需求：\n${list}`,
          };
        }
        const reason = override.openRequirementsReason?.trim();
        if (!reason) {
          return { ok: false, reason: "已传 allowOpenRequirements: true 但缺少 openRequirementsReason（或为纯空白）：请用一句话说明为何带未关闭需求关闭目标（如剩余需求转入下一目标、用户确认搁置），再重试。" };
        }
        openRequirementsOverride = { openIds: openItems.map(item => item.id), reason };
      }
    }
    let closed: GoalDoc | null = null;
    await this.options.tx.run(agentId, async tx => {
      const fresh = parseGoalDoc((await tx.refresh())?.agent?.metadata, agentId);
      if (!goalVisible(fresh)) return;
      closed = { ...fresh, active: false, status, loop: undefined, updatedAt: this.clock.now() };
      await tx.write({ [GOAL_METADATA_KEY]: closed });
    });
    if (!closed) return { ok: false, reason: "本会话当前没有生效目标，无需关闭" };
    this.cancelTimers(agentId);
    this.confirmPending.delete(agentId);
    this.confirmIdleScan.delete(agentId);
    this.switchGuard?.unwatchAgent(agentId);
    return { ok: true, goal: closed, ...(openRequirementsOverride ? { openRequirementsOverride } : {}) };
  }

  // ---- 离线 /goal 回查补建（派单 63 REQ-19） ----

  /**
   * 没有目标文档的交互式根会话回查时间线最后 N 条 user_message：
   * 最后一条 /goal <文本> 且其后 assistant 消息无完成/取消标记（沿用 detectGoalMarker
   * 代码块剥离规则）→ 补建 origin user 目标；clear/cancel/pause/resume（派单 74：回查仅对设目标生效）、已有任何目标文档
   * （含 completed/cancelled/deleted/损坏）一律不动，绝不复活删掉的目标。
   * 返回是否补建；永不抛出，读取失败只记脱敏日志，不阻塞会话打开与启动扫描。
   */
  async recoverOfflineGoal(agentId: string): Promise<boolean> {
    if (this.disposed) return false;
    try {
      const snap = (await this.api().agents.ref(agentId).refresh())?.agent;
      if (!snap) return false;
      if (snap.metadata?.[GOAL_METADATA_KEY] != null) return false;
      const entries = await this.offlineEntries(agentId);
      // 裁剪到最后 N 条 user_message（切点必为某回合起点，其后条目全保留）。
      let users = 0;
      let cut = 0;
      for (let index = entries.length - 1; index >= 0; index -= 1) {
        if (entries[index]?.item?.type === "user_message") {
          users += 1;
          if (users >= this.offlineLookbackUsers) { cut = index; break; }
        }
      }
      const window = entries.slice(cut);
      let command: GoalCommand | null = null;
      let commandIndex = -1;
      for (let index = window.length - 1; index >= 0; index -= 1) {
        const item = window[index]?.item;
        if (item?.type === "user_message" && typeof item.text === "string") {
          const parsed = parseGoalCommand(item.text);
          if (parsed) { command = parsed; commandIndex = index; break; }
        }
      }
      if (!command || command.kind !== "set") return false;
      const afterText = window.slice(commandIndex + 1)
        .filter(entry => entry.item?.type === "assistant_message" && typeof entry.item.text === "string")
        .map(entry => entry.item!.text as string)
        .join("\n");
      if (detectGoalMarker(afterText) !== null) return false;
      const provider = snap.provider;
      const model = snap.model ?? null;
      const text = command.text;
      let created = false;
      await this.options.tx.run(agentId, async tx => {
        const fresh = (await tx.refresh())?.agent?.metadata;
        if (fresh?.[GOAL_METADATA_KEY] != null) return; // 并发出现文档 → 绝不覆盖。
        const now = this.clock.now();
        const next: GoalDoc = { ...newGoalDoc(agentId, text, now), origin: "user", lastActiveProvider: provider, lastActiveModel: model };
        await tx.write({ [GOAL_METADATA_KEY]: next });
        created = true;
      });
      if (!created) return false;
      this.cancelTimers(agentId);
      return true;
    } catch (error) {
      this.fail("离线目标回查", error);
      return false;
    }
  }

  /** 回查时间线页：tail 起步、before 翻页，直到覆盖最后 N 条 user_message 或历史读完（页数有界）。 */
  private async offlineEntries(agentId: string): Promise<readonly GoalTimelineEntry[]> {
    const collected: GoalTimelineEntry[] = [];
    const seen = new Set<number>();
    let cursor: { epoch: string; seq: number } | undefined;
    let users = 0;
    for (let page = 0; page < OFFLINE_MAX_PAGES; page += 1) {
      const result = await this.api().agents.ref(agentId).timeline.refetch({
        direction: cursor ? "before" : "tail",
        limit: OFFLINE_PAGE_LIMIT,
        wholeTurns: true,
        ...(cursor ? { cursor } : {}),
      });
      const entries = result?.entries ?? [];
      const fresh: GoalTimelineEntry[] = [];
      for (const entry of entries) {
        if (typeof entry.seqStart === "number") {
          if (seen.has(entry.seqStart)) continue;
          seen.add(entry.seqStart);
        }
        fresh.push(entry);
      }
      collected.unshift(...fresh);
      users += fresh.filter(entry => entry.item?.type === "user_message").length;
      if (users >= this.offlineLookbackUsers) break;
      if (!result?.hasOlder || !result.startCursor) break;
      cursor = result.startCursor;
    }
    return collected;
  }

  /** 读取本轮 tail wholeTurns 时间线页；turnId 为 null 时不做归属过滤。 */
  private async turnEntries(agentId: string, turnId: string | null): Promise<readonly GoalTimelineEntry[]> {
    const page = await this.api().agents.ref(agentId).timeline.refetch({ direction: "tail", limit: 1, wholeTurns: true });
    const entries = page?.entries ?? [];
    return turnId === null ? entries : entries.filter(entry => entry.turnId === turnId);
  }

  // ---- 生命周期钩子 ----

  async onTurnBefore(event: { agent: { id: string; provider: string }; turnId: string | null }): Promise<void> {
    if (this.disposed) return;
    try {
      const entries = await this.turnEntries(event.agent.id, event.turnId);
      const text = lastUserMessageText(entries);
      const command = text === null ? null : parseGoalCommand(text);
      if (command) {
        const snapshot = await this.api().agents.ref(event.agent.id).refresh();
        await this.applyCommand(event.agent.id, command, event.agent.provider, snapshot?.agent?.model ?? null);
      }
      // 回合真正开始：汇入 reconcile（写 running、清零重试计数、取消恢复定时器）。
      await this.reconcile(event.agent.id, { kind: "turn.before", turnId: event.turnId });
    } catch (error) {
      this.fail("回合前处理", error);
    }
  }

  async onTurnAfter(event: { agent: { id: string; provider: string }; turnId: string | null; outcome: { kind: string } }): Promise<void> {
    if (this.disposed) return;
    try {
      const agentId = event.agent.id;
      const entries = await this.turnEntries(agentId, event.turnId);
      const text = lastUserMessageText(entries);
      const command = text === null ? null : parseGoalCommand(text);
      if (command) {
        const snapshot = await this.api().agents.ref(agentId).refresh();
        await this.applyCommand(agentId, command, event.agent.provider, snapshot?.agent?.model ?? null);
      }
      const assistantText = entries
        .filter(entry => entry.item?.type === "assistant_message" && typeof entry.item.text === "string")
        .map(entry => entry.item!.text as string)
        .join("\n");
      const marker = detectGoalMarker(assistantText);
      if (marker === "complete") {
        await this.closeGoal(agentId, "completed");
        return;
      }
      if (marker === "cancelled") {
        await this.closeGoal(agentId, "cancelled");
        return;
      }
      // 任何 outcome（completed/failed/canceled）都汇入统一 reconcile，不再静默 return。
      await this.reconcile(agentId, { kind: "turn.after", turnId: event.turnId, outcome: event.outcome, provider: event.agent.provider });
    } catch (error) {
      this.fail("回合后处理", error);
    }
  }

  /**
   * agent.open.before（派单 63 §2.2/§2.4；派单 73-A 修订）：交互式根会话无论当前是否已有生效目标，
   * 始终注入全部 4 个目标工具（start/update/complete/cancel，各自遵守 disabledTools）——
   * 真实宿主仅在进程打开时触发一次本钩子，中途激活的目标必须能在同一工具实例上更新/关闭；
   * 无生效目标时 update/complete/cancel 由引擎确定性拒绝（fail-closed 零写入）。
   * 完整权威规则仍只在目标可见时注入；无目标时仅简短提示（含启动后的管理工具指引）。
   * 无目标文档且 reason resume/create 时异步回查离线 /goal（钩子内绝不 await
   * 对正在打开会话的写入）；检测真实 Provider 切换并安排接力。
   */
  onOpenBefore(request: PluginSessionOpenRequest): PluginSessionOpenRequest | undefined {
    if (this.disposed) return undefined;
    if (request.background || request.purpose !== "interactive") return undefined;
    const parentLabel = request.labels?.["paseo.parent-agent-id"];
    if (typeof parentLabel === "string" && parentLabel.trim().length > 0) return undefined;
    const goal = parseGoalDoc(request.metadata, request.agentId);
    const visible = goalVisible(goal);

    if (visible) {
      // SW-02：统一豁免全部停机终态（user_paused / user_stopped / max_continuations）——
      // 切 Provider 或重开会话绝不覆写为 resuming、绝不排接力定时器（仍注入 4 工具）。
      const terminalStopped = isTerminalStopLoop(goal.loop);
      const providerChanged = goal.lastActiveProvider !== null && request.provider !== goal.lastActiveProvider;
      const reopenedSession = request.reason === "resume" || request.reason === "create";
      if (!terminalStopped && (providerChanged || reopenedSession)) {
        const guardStatus = this.guardStatusOf(request.provider, request.agentId);
        // 钩子内绝不 await 对正在打开的代理的写入：异步落盘接力状态（避免红闪）。
        this.track(this.options.tx.run(request.agentId, async tx => {
          const fresh = parseGoalDoc((await tx.refresh())?.agent?.metadata, request.agentId);
          if (!fresh || !fresh.active) return;
          // SW-02：异步落盘前二次核验——并发暂停/停止/达上限绝不覆写。
          if (isTerminalStopLoop(fresh.loop)) return;
          const freshGuardStatus = this.guardStatusOf(request.provider, request.agentId);
          const now = this.clock.now();
          const nextLoop: GoalLoop = freshGuardStatus === "quota_wait"
            ? { state: "stalled", reason: "quota_wait", since: now, attempts: fresh.loop?.attempts ?? 0, lastTurnId: fresh.loop?.lastTurnId ?? null }
            : { state: "resuming", reason: null, since: now, attempts: fresh.loop?.attempts ?? 0, lastTurnId: fresh.loop?.lastTurnId ?? null };
          await tx.write({
            [GOAL_METADATA_KEY]: {
              ...fresh,
              lastActiveProvider: request.provider,
              nativeGoalProvider: null,
              updatedAt: now,
              loop: nextLoop,
            },
          });
        }).catch(error => this.fail("接力状态记录", error)));
        if (guardStatus !== "idle") {
          // R37 / SW-02：切号或 quota_wait 期间严禁启动 1500ms 接力定时器——改为守卫监听，落定后按需重判。
          this.deferForSwitch(request.agentId, request.provider);
        } else {
          // 单一定时器：延迟后汇入 reconcile（open.before 触发源）。
          this.cancelTimers(request.agentId);
          this.addTimer(request.agentId, () => {
            this.track(this.reconcile(request.agentId, { kind: "open.before", provider: request.provider }));
          }, this.delayMs);
        }
      }
    } else if ((request.reason === "resume" || request.reason === "create") && request.metadata?.[GOAL_METADATA_KEY] == null) {
      // REQ-19：无目标文档 → 异步回查离线 /goal；补建后短延迟汇入 reconcile 恢复。
      const agentId = request.agentId;
      const provider = request.provider;
      this.track((async () => {
        const created = await this.recoverOfflineGoal(agentId);
        if (!created || this.disposed) return;
        this.cancelTimers(agentId);
        this.addTimer(agentId, () => {
          this.track(this.reconcile(agentId, { kind: "open.before", provider }));
        }, this.delayMs);
      })().catch(error => this.fail("离线目标回查", error)));
    }

    const capabilities = request.capabilities;
    const disabled = new Set(capabilities?.disabledTools ?? []);
    const tools: AgentToolDefinition[] = [];
    if (capabilities?.tools !== false) {
      // 派单 73-A：始终注入全部 4 个目标工具（无目标时后三者调用确定性拒绝）。
      for (const tool of [createGoalStartTool(this), ...createGoalTools(this)]) {
        if (!disabled.has(tool.name)) tools.push(tool);
      }
    }
    const prompts: string[] = [];
    if (capabilities?.appendSystemPrompt !== false) {
      prompts.push(buildGoalStartHint());
      if (visible) prompts.push(buildGoalModePrompt(goal, tools.map(tool => tool.name)));
    }
    if (!tools.length && !prompts.length) return undefined;
    return {
      ...request,
      tools: [...request.tools, ...tools],
      ...(prompts.length ? { appendSystemPrompt: [...(request.appendSystemPrompt ?? []), ...prompts] } : {}),
    };
  }

  /** 会话归档：目标文档打归档标记，胶囊隐藏（数据保留）。 */
  async archive(agentId: string): Promise<void> {
    if (this.disposed) return;
    await this.options.tx.run(agentId, async tx => {
      const existing = parseGoalDoc((await tx.refresh())?.agent?.metadata, agentId);
      if (existing && existing.archivedAt === null) {
        await tx.write({ [GOAL_METADATA_KEY]: { ...existing, archivedAt: this.clock.now() } });
      }
    });
    this.cancelTimers(agentId);
    this.confirmPending.delete(agentId);
    this.confirmIdleScan.delete(agentId);
    this.switchGuard?.unwatchAgent(agentId);
  }

  // ---- 启动扫描与宿主状态事件观察（派单 58 §3.2） ----

  /** 插件启动时扫描全部带目标的会话（覆盖 daemon 重启/切号重启后内存态丢失）。 */
  async startupScan(): Promise<void> {
    if (this.disposed) return;
    try {
      let cursor: string | undefined;
      for (let page = 0; page < 50; page++) {
        const result = await this.api().agents.list({ filter: { includeArchived: false }, page: { limit: 200, ...(cursor ? { cursor } : {}) } });
        for (const { agent } of result.entries) {
          const id = agent.id;
          if (!id) continue;
          const goal = parseGoalDoc(agent.metadata, id);
          if (goalVisible(goal)) {
            this.fingerprint.set(id, this.fingerprintOf(agent, goal));
            await this.reconcile(id, { kind: "startup" });
            continue;
          }
          // REQ-19：无目标文档的交互式根会话回查离线 /goal（宿主默认列表已排除后台会话；
          // 子会话按 labels 排除；已有任何文档——含损坏——在 recoverOfflineGoal 内保守跳过）。
          const parent = agent.labels?.["paseo.parent-agent-id"];
          if (typeof parent === "string" && parent.trim().length > 0) continue;
          if (agent.metadata?.[GOAL_METADATA_KEY] != null) continue;
          if (await this.recoverOfflineGoal(id)) {
            await this.reconcile(id, { kind: "startup" });
          }
        }
        if (!result.pageInfo.hasMore || !result.pageInfo.nextCursor) break;
        cursor = result.pageInfo.nextCursor;
      }
    } catch (error) {
      this.fail("启动扫描", error);
    }
  }

  /** 建立官方 agents.list({subscribe}) 观察，把宿主状态变化汇入 reconcile。 */
  async startObservation(): Promise<void> {
    if (this.disposed || this.observation) return;
    try {
      const result = await this.api().agents.list({ filter: { includeArchived: false }, page: { limit: 200 }, subscribe: {} });
      const subscription = result.subscription;
      if (!subscription) return;
      // SW-06：await 期间已 disposed 则立刻释放订阅句柄，防止泄漏。
      if (this.disposed) {
        void subscription.release().catch(() => {});
        return;
      }
      this.observation = subscription;
      const seed = (entries: ReadonlyArray<{ agent: GoalAgentListItem }>) => {
        for (const { agent } of entries) {
          if (!agent.id) continue;
          const goal = parseGoalDoc(agent.metadata, agent.id);
          if (goalVisible(goal)) this.fingerprint.set(agent.id, this.fingerprintOf(agent, goal));
        }
      };
      seed(result.entries);
      this.observationUnsub = subscription.subscribe({
        snapshot: (snap: any) => { if (snap?.entries) seed(snap.entries); },
        update: (message: any) => {
          if (message?.type !== "agent_update") return;
          this.onAgentUpdate(message.payload);
        },
      });
    } catch (error) {
      this.fail("状态观察建立", error);
    }
  }

  private fingerprintOf(agent: GoalAgentListItem, goal: GoalDoc): string {
    // R2-G5-01：纳入宿主自有实时工作字段（插件从不写回，无反馈环）；
    // 严格区分 undefined（""/false 缺失）与 0，工作清零必须触发 reconcile。
    return [
      agent.status, goal.revision, goal.continuationCount, goal.lastContinuedTurnId,
      goal.loop?.state ?? "", goal.loop?.reason ?? "", goal.loop?.attempts ?? 0,
      agent.waitingOn ?? "", agent.localWaitingOn ?? "", agent.backgroundWork?.count ?? "", agent.nextTurnPending ?? false,
    ].join("|");
  }

  /** 宿主 agent_update：目标还在且状态/记录变化时汇入 reconcile（指纹去重防反馈循环）。 */
  onAgentUpdate(payload: any): void {
    if (this.disposed || !payload) return;
    if (payload.kind === "remove") { this.fingerprint.delete(payload.agentId); return; }
    if (payload.kind !== "upsert" || !payload.agent) return;
    const agent = payload.agent as GoalAgentListItem;
    const id = agent.id;
    if (!id) return;
    const goal = parseGoalDoc(agent.metadata, id);
    if (!goalVisible(goal)) { this.fingerprint.delete(id); return; }
    const fp = this.fingerprintOf(agent, goal);
    if (this.fingerprint.get(id) === fp) return;
    this.fingerprint.set(id, fp);
    // 去抖：合并突发状态事件。
    this.addTimer(id, () => { this.track(this.reconcile(id, { kind: "agent-update" })); }, this.debounceMs);
  }

  // ---- 统一 reconcile 检查步骤 ----

  /** 单飞 + 防重：同一会话同一时间只有一个 reconcile 在跑，期间的触发合并为一次重跑。 */
  private async reconcile(agentId: string, trigger: GoalReconcileTrigger): Promise<void> {
    if (this.disposed) return;
    if (this.inFlight.has(agentId)) { this.pendingTrigger.set(agentId, trigger); return; }
    this.inFlight.add(agentId);
    try {
      await this.reconcileNow(agentId, trigger);
    } catch (error) {
      this.fail("reconcile", error);
    } finally {
      this.inFlight.delete(agentId);
      const pending = this.pendingTrigger.get(agentId);
      if (pending) { this.pendingTrigger.delete(agentId); this.track(this.reconcile(agentId, pending)); }
    }
  }

  private async reconcileNow(agentId: string, trigger: GoalReconcileTrigger): Promise<void> {
    const snapshot = await this.api().agents.ref(agentId).refresh();
    const snap = snapshot?.agent;
    const goal = parseGoalDoc(snap?.metadata, agentId);
    if (!snap || !goalVisible(goal)) return;
    const now = this.clock.now();

    // 派单 74 铁壁守卫：手动暂停期间，除显式 resume 外任何触发源（回合开始/结束、
    // 普通聊天、插件重启扫描、agent_update）绝不覆写 user_paused、绝不自动续跑。
    if (goal.loop?.state === "stalled" && goal.loop.reason === "user_paused" && trigger.kind !== "resume") {
      this.cancelTimers(agentId);
      this.confirmPending.delete(agentId);
      this.confirmIdleScan.delete(agentId);
      return;
    }

    // 实时 running / 新轮排队 / 回合开始 → running，清零重试计数，取消恢复定时器。
    if (trigger.kind === "turn.before" || snap.status === "running" || snap.nextTurnPending) {
      // R37：切号已完成并已由切号插件续跑起来（或真实新回合开始）→ 释放切号监听。
      this.switchGuard?.unwatchAgent(agentId);
      this.cancelTimers(agentId);
      this.confirmPending.delete(agentId);
    this.confirmIdleScan.delete(agentId);
      // SW-R46-01：实时 running 可覆盖 user_stopped/max_continuations（真实新回合权威），但 user_paused 铁壁绝不覆写。
      await this.writeLoop(agentId, { state: "running", reason: null, since: now, attempts: 0, lastTurnId: trigger.kind === "turn.before" ? trigger.turnId : (goal.loop?.lastTurnId ?? null) }, { blocked: true });
      return;
    }

    // R37（派单 107-C）切号总闸：真实切号期间（含关闸未放行与切号插件待续跑名单）绝不发送
    // 任何消息、绝不把切号诱发的 canceled 误判 user_stopped、绝不把闸门报错记 turn_failed/
    // agent_error/agent_closed 或消耗重试次数；温和写 resuming 如实显示接力中，落定后重判。
    // 切号前已 user_stopped/max_continuations 的终态绝不覆写（落定后仍保持阻断）。
    // 派单 109-B（F4）：总闸查询三态权威——quota_wait（全耗尽等待额度恢复）诚实写 stalled/quota_wait
    // （直白中文提示，不消耗重试、不在 blocked 终态名单），switching 维持温和 resuming；
    // 两种 busy 态均 deferForSwitch 零发送，落定 idle 后经 350ms 去抖汇入 switch-settled 按需重判。
    const guardStatus = this.guardStatusOf(snap.provider, agentId);
    if (guardStatus !== "idle") {
      this.deferForSwitch(agentId, snap.provider);
      const terminalStop = goal.loop?.state === "stalled"
        && (goal.loop.reason === "user_stopped" || goal.loop.reason === "max_continuations");
      if (guardStatus === "quota_wait") {
        if (!terminalStop && !(goal.loop?.state === "stalled" && goal.loop.reason === "quota_wait")) {
          await this.writeLoop(agentId, { state: "stalled", reason: "quota_wait", since: now, attempts: goal.loop?.attempts ?? 0, lastTurnId: goal.loop?.lastTurnId ?? null });
        }
      } else if (!terminalStop && goal.loop?.state !== "resuming") {
        await this.writeLoop(agentId, { state: "resuming", reason: null, since: now, attempts: goal.loop?.attempts ?? 0, lastTurnId: goal.loop?.lastTurnId ?? null });
      }
      return;
    }
    // SW-01：switch-status 仅处理 switching ↔ quota_wait 跃迁；回到 idle 必须走 switch-settled 去抖通道。
    if (trigger.kind === "switch-status") return;

    // 会话仍在打开/初始化：不续跑，等下一次状态触发（派单 58 §4 测试项 2）。
    if (snap.status === "initializing") return;

    // 有等待工作（保守判定）→ waiting，不催促。
    if (await this.hasActiveWork(agentId, snap)) {
      this.cancelTimers(agentId);
      this.confirmPending.delete(agentId);
    this.confirmIdleScan.delete(agentId);
      await this.writeLoop(agentId, { state: "waiting", reason: null, since: now, attempts: goal.loop?.attempts ?? 0, lastTurnId: goal.loop?.lastTurnId ?? null });
      return;
    }

    // 会话 error / closed：首次检测写 stalled + 安排有界重试；retry/resume 触发时落到下方发送续跑
    // （closed 发送续跑消息即重开 provider 会话，0.22.0 实测语义）。
    // R37：switch-settled 与 retry/resume 同属恢复触发——落定后会话仍 error/closed 且未被
    // 切号插件续跑时直接走下方续跑判定（closed 发送即重开），不再空转一轮退避。
    if ((snap.status === "error" || snap.status === "closed") && trigger.kind !== "retry" && trigger.kind !== "resume" && trigger.kind !== "switch-settled") {
      await this.stallAndRetry(agentId, goal, snap.status === "error" ? "agent_error" : "agent_closed");
      return;
    }

    // 上一回合用户手动 Stop（任何 canceled）→ user_stopped，不自动恢复。
    if (trigger.kind === "turn.after" && trigger.outcome.kind === "canceled") {
      this.cancelTimers(agentId);
      this.confirmPending.delete(agentId);
    this.confirmIdleScan.delete(agentId);
      await this.writeLoop(agentId, { state: "stalled", reason: "user_stopped", since: now, attempts: goal.loop?.attempts ?? 0, lastTurnId: trigger.turnId });
      return;
    }

    // 上一回合 failed → turn_failed 有界重试。
    if (trigger.kind === "turn.after" && trigger.outcome.kind === "failed") {
      await this.stallAndRetry(agentId, goal, "turn_failed");
      return;
    }

    // 续跑次数达到上限 → max_continuations，只能手动恢复。
    if (goal.continuationCount >= goal.maxContinuations) {
      this.cancelTimers(agentId);
      this.confirmPending.delete(agentId);
    this.confirmIdleScan.delete(agentId);
      await this.writeLoop(agentId, { state: "stalled", reason: "max_continuations", since: now, attempts: goal.loop?.attempts ?? 0, lastTurnId: goal.loop?.lastTurnId ?? null });
      return;
    }

    // 接力确认窗口到期：仍 resuming 且 since 未变 → relay_missed 有界重试。
    if (trigger.kind === "confirm") {
      this.confirmPending.delete(agentId);
    this.confirmIdleScan.delete(agentId);
      if (goal.loop?.state === "resuming" && goal.loop.since === trigger.since) {
        await this.stallAndRetry(agentId, goal, "relay_missed");
      }
      return;
    }

    // 停止原因阻断自动恢复（user_stopped / max_continuations）：仅 resume / open.before / 新完成回合可覆盖。
    const blocked = goal.loop?.state === "stalled" && (goal.loop.reason === "user_stopped" || goal.loop.reason === "max_continuations");
    const allowOverride = trigger.kind === "resume" || trigger.kind === "open.before"
      || (trigger.kind === "turn.after" && trigger.outcome.kind === "completed");
    if (blocked && !allowOverride) return;

    // turnId 防重：同一回合绝不续跑两次。
    if (trigger.kind === "turn.after" && trigger.turnId !== null && goal.lastContinuedTurnId === trigger.turnId) return;

    // 已发送续跑正在等待确认：非恢复触发（startup/agent-update 等）不重复发送，等窗口结果。
    const isRecoveryTrigger = trigger.kind === "retry" || trigger.kind === "resume" || trigger.kind === "open.before" || trigger.kind === "switch-settled";
    const isNewCompletedTurn = trigger.kind === "turn.after" && trigger.outcome.kind === "completed";
    if (this.confirmPending.has(agentId) && !isRecoveryTrigger) {
      // 扫描已续跑同一空闲：紧随的 turn.after（同一回合）不重复发送；接力/回合续跑后的新回合不受此限。
      if (!isNewCompletedTurn || this.confirmIdleScan.has(agentId)) return;
    }

    // 其余空闲情况 → resuming，发送续跑消息。
    await this.sendContinuation(agentId, goal, snap, trigger);
  }

  /** 是否存在活跃子会话或后台工作（保守判定：读不全/读失败一律视为有，绝不催促）。 */
  private async hasActiveWork(agentId: string, snapshot: GoalAgentSnapshot): Promise<boolean> {
    if ((snapshot.waitingOn ?? 0) > 0 || (snapshot.localWaitingOn ?? 0) > 0) return true;
    if ((snapshot.backgroundWork?.count ?? 0) > 0) return true;
    try {
      const result = await this.api().agents.list({
        filter: { labels: { "paseo.parent-agent-id": agentId }, includeBackground: true },
        page: { limit: 200 },
      });
      if (result.pageInfo.hasMore) return true;
      return result.entries.some(({ agent }) => agent.status === "running" || agent.status === "initializing");
    } catch {
      return true;
    }
  }

  /** 写 stalled 并按退避安排有界重试（重试用尽则停下）。 */
  private async stallAndRetry(agentId: string, goal: GoalDoc, reason: GoalStopReason): Promise<void> {
    const attempts = goal.loop?.attempts ?? 0;
    const now = this.clock.now();
    this.confirmPending.delete(agentId);
    this.confirmIdleScan.delete(agentId);
    // R1-C：writeLoop 被停机终态/已关闭拦截（返回 false）时立即 return，绝不挂重试定时器。
    const wrote = await this.writeLoop(agentId, { state: "stalled", reason, since: now, attempts, lastTurnId: goal.loop?.lastTurnId ?? null });
    if (!wrote) return;
    if (!RETRYABLE_REASONS.has(reason) || attempts >= this.maxRetries) return;
    const delay = this.backoffMs[Math.min(attempts, this.backoffMs.length - 1)] ?? 30_000;
    this.addTimer(agentId, () => { this.track(this.reconcile(agentId, { kind: "retry" })); }, delay);
  }

  /** 发送续跑消息（唯一 messageId）：写 resuming、原子计数、安排确认窗口；失败转 send_failed。 */
  private async sendContinuation(agentId: string, goal: GoalDoc, snap: GoalAgentSnapshot, trigger: GoalReconcileTrigger): Promise<void> {
    const recovering = goal.loop?.state === "stalled" && goal.loop.reason !== null && RETRYABLE_REASONS.has(goal.loop.reason);
    const attempts = goal.loop?.attempts ?? 0;
    if (recovering && attempts >= this.maxRetries) return;
    const nextAttempts = recovering ? attempts + 1 : 0;
    const isRelay = trigger.kind === "open.before";
    // SW-R46-01：与 reconcileNow 阻断判定同口径的显式合法恢复（resume/open.before/新完成回合）才可覆盖 blocked 终态；user_paused 仅 resume 经自身事务清除。
    const allowOverride = trigger.kind === "resume" || trigger.kind === "open.before"
      || (trigger.kind === "turn.after" && trigger.outcome.kind === "completed");
    const turnId = trigger.kind === "turn.after" ? trigger.turnId : null;
    // 派单 77（R24）：回合续跑附带精简未闭需求索引（接力消息保持原契约不变）。
    // 回调读取失败安全降级为无索引，绝不阻断续跑；接线方已打脱敏 warning，此处双保险。
    let openRequirements: string | undefined;
    if (!isRelay && this.options.getOpenRequirements) {
      try {
        openRequirements = formatOpenRequirementsIndex(await this.options.getOpenRequirements(agentId));
      } catch (error) {
        this.fail("未闭需求索引读取", error);
      }
    }
    const text = isRelay ? buildGoalRelayMessage(goal) : buildGoalContinuationMessage(goal, goal.continuationCount + 1, openRequirements);
    const action = isRelay ? "goal-relay" : "goal-continue";
    // 派单 73-A：定长唯一续跑 ref——真实 ACP/DSH 会把上一条消息的 messageId 包装为下一轮
    // turnId（acp:<messageId>），直接拼接原始 turnId 会逐轮递归嵌套膨胀；改为
    // revision+续跑序号+turnId sha256 前 8 位十六进制短哈希（turnId 为空则不带哈希段）。
    const continuationRef = `r${goal.revision}-c${goal.continuationCount + 1}`;
    const ref = isRelay
      ? String(goal.revision)
      : turnId
        ? `${continuationRef}-${createHash("sha256").update(turnId).digest("hex").slice(0, 8)}`
        : continuationRef;
    const now = this.clock.now();
    // R1-A：新鲜读守卫（!active/turnId 防重/达上限/停机终态）与写 resuming 合并同一事务（零间隙），
    // 未获准写入立即 return 不调用 sendGoal，消除「守卫后/写前」双事务 TOCTOU。
    let sendAuthorized = false;
    await this.options.tx.run(agentId, async tx => {
      const fresh = parseGoalDoc((await tx.refresh())?.agent?.metadata, agentId);
      if (!fresh || !fresh.active) return;
      if (turnId !== null && fresh.lastContinuedTurnId === turnId) return;
      if (fresh.continuationCount >= fresh.maxContinuations) return;
      if (isTerminalStopLoop(fresh.loop) && !(fresh.loop!.reason !== "user_paused" && allowOverride)) return;
      await tx.write({
        [GOAL_METADATA_KEY]: {
          ...fresh,
          updatedAt: this.clock.now(),
          loop: { state: "resuming", reason: null, since: now, attempts: nextAttempts, lastTurnId: turnId ?? fresh.loop?.lastTurnId ?? null },
        },
      });
      sendAuthorized = true;
    });
    if (!sendAuthorized) return;
    // R1-A：发送前终检——合并事务提交后到 sendGoal 之间落盘的停机态/已关闭/达上限/同回合防重一律中止。
    let preSendAborted = false;
    await this.options.tx.run(agentId, async tx => {
      const fresh = parseGoalDoc((await tx.refresh())?.agent?.metadata, agentId);
      if (!fresh || !fresh.active) { preSendAborted = true; return; }
      if (turnId !== null && fresh.lastContinuedTurnId === turnId) { preSendAborted = true; return; }
      if (fresh.continuationCount >= fresh.maxContinuations) { preSendAborted = true; return; }
      if (isTerminalStopLoop(fresh.loop) && !(fresh.loop!.reason !== "user_paused" && allowOverride)) { preSendAborted = true; return; }
    });
    if (preSendAborted) return;
    try {
      await this.sendGoal(agentId, text, action, ref);
    } catch (error) {
      this.fail("续跑发送", error);
      await this.stallAndRetry(agentId, { ...goal, loop: { state: "stalled", reason: "send_failed", since: now, attempts: nextAttempts, lastTurnId: turnId } }, "send_failed");
      return;
    }
    // R1-B：后置增量仅在真正提交写入时才设置 confirmPending/注册 confirm 定时器，停机/已关闭绝不泄漏。
    let postSendCommitted = false;
    await this.options.tx.run(agentId, async tx => {
      const fresh = parseGoalDoc((await tx.refresh())?.agent?.metadata, agentId);
      if (!fresh || !fresh.active) return;
      if (turnId !== null && fresh.lastContinuedTurnId === turnId) return;
      if (fresh.continuationCount >= fresh.maxContinuations) return;
      if (isTerminalStopLoop(fresh.loop) && !(fresh.loop!.reason !== "user_paused" && allowOverride)) return;
      await tx.write({
        [GOAL_METADATA_KEY]: {
          ...fresh,
          continuationCount: fresh.continuationCount + 1,
          lastContinuedTurnId: turnId ?? fresh.lastContinuedTurnId,
          lastActiveProvider: snap.provider,
          lastActiveModel: snap.model,
          nativeGoalProvider: null,
          updatedAt: this.clock.now(),
          loop: { state: "resuming", reason: null, since: now, attempts: nextAttempts, lastTurnId: turnId ?? fresh.loop?.lastTurnId ?? null },
        },
      });
      postSendCommitted = true;
    });
    if (!postSendCommitted) return;
    // 确认窗口：窗口内无回合开始转 relay_missed。
    this.confirmPending.add(agentId);
    if (trigger.kind === "startup" || trigger.kind === "agent-update") this.confirmIdleScan.add(agentId);
    else this.confirmIdleScan.delete(agentId);
    this.addTimer(agentId, () => { this.track(this.reconcile(agentId, { kind: "confirm", since: now })); }, this.windowMs);
  }

  /** 幂等写 loop：状态/原因/计数/回合未变则不写（避免 agent_update 反馈循环）。 */
  /** R1-B/C：返回是否实际写入或幂等已一致；被 !active/停机终态守卫拦截返回 false（调用方据此不挂定时器）。 */
  private async writeLoop(agentId: string, loop: GoalLoop, stopOverride?: { blocked?: boolean }): Promise<boolean> {
    return await this.options.tx.run(agentId, async tx => {
      const fresh = parseGoalDoc((await tx.refresh())?.agent?.metadata, agentId);
      if (!fresh || !fresh.active) return false;
      // SW-R46-01：新鲜读复查停机终态——正常在途 reconcile 绝不覆写 user_paused/user_stopped/max_continuations；
      // 仅显式合法恢复（stopOverride.blocked）可覆盖 blocked，user_paused 只由 resume 自身事务清除。
      if (isTerminalStopLoop(fresh.loop)) {
        const sameStop = loop.state === "stalled" && loop.reason === fresh.loop!.reason;
        if (!sameStop && !(fresh.loop!.reason !== "user_paused" && stopOverride?.blocked === true)) return false;
      }
      const prev = fresh.loop;
      if (prev && prev.state === loop.state && prev.reason === loop.reason && prev.attempts === loop.attempts && prev.lastTurnId === loop.lastTurnId) return true;
      await tx.write({ [GOAL_METADATA_KEY]: { ...fresh, loop, updatedAt: this.clock.now() } });
      return true;
    });
  }

  /** 取消全部定时器与在途标志，解除观察，等待后台 Promise 落定。 */
  async dispose(): Promise<void> {
    this.disposed = true;
    for (const set of this.timers.values()) for (const handle of set) this.clock.clearTimer(handle);
    this.timers.clear();
    this.confirmPending.clear();
    this.confirmIdleScan.clear();
    this.switchGuard?.dispose();
    this.observationUnsub?.();
    this.observationUnsub = null;
    if (this.observation) { await this.observation.release().catch(() => {}); this.observation = null; }
    await Promise.all([...this.background]);
  }
}
