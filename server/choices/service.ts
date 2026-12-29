import {
  actionSubmitsSelections, buildChoiceBatchSubmitMessage, buildChoiceSubmitMessage, choiceBatchSubmitMessageId, choiceDeliveryOf, choiceInputKey, choiceSubmitMessageId, choicesDocSchema, deriveChoiceCardView,
  newChoicesDoc, CHOICES_METADATA_KEY, DEFAULT_TTL_HOURS, MAX_CARDS, MAX_NOTE_LENGTH,
  type ChoiceCardInput, type ChoiceCardView, type ChoiceControlInput, type ChoiceControlOutput,
  type ChoiceResolved, type ChoiceResolveInput, type ChoicesDoc, type ChoiceSubmission, type StoredChoiceCard,
} from "../../shared/choices.ts";
import { ChoiceStore } from "./store.ts";
import { sanitizeText } from "../../shared/sanitize.ts";
import type { ChoiceDeliveryProbeResult } from "./delivery-probe.ts";
import { isTransientNetworkSendError, isUncertainHostSendError } from "../host-delivery.ts";
import { QA_IMAGE_SEND_TIMEOUT_MS, type QaHostImage } from "../../shared/qa-images.ts";

/** 回传发送面：真实 PaseoApi.agents.ref(id).send 满足该契约（R50 统一 queue，不打断并发任务）。 */
export type ChoiceSend = (agentId: string, text: string, options: { messageId: string; activeTurnBehavior: string; images?: QaHostImage[] }) => Promise<void>;

/**
 * 派单 207-A S-03 / R185 r2：单次 send 的有界等待上限。宿主 RPC 硬帽约 30s，SDK send 超时为 150s；
 * 全链路只使用 QA_IMAGE_SEND_TIMEOUT_MS=30s 这一个口径，内层不得再设更短的 20s 假失败窗口。
 * 旧 choices 路径超时仍按原契约落 failed；R185 带图直发（hooks.deferUncertainFailure）超时/断线只返回
 * “结果待确认”，卡片保持待确认投影，迟到成功按同一 messageId 收敛。
 */
export const CHOICE_SEND_TIMEOUT_MS = QA_IMAGE_SEND_TIMEOUT_MS;
/** 派单 207-A S-04：发送失败 warning 节流表的容量上限（按 ${agentId}:${cardId} 键，FIFO/LRU 淘汰）。 */
export const SEND_FAILURE_WARN_MAX_KEYS = 256;
/** R110：时间线核对/送达状态落盘失败 warning 的独立有界节流表容量。 */
export const RECOVERY_WARN_MAX_KEYS = 256;

/** R110：启动扫描枚举到的最小代理快照（真实 agents.list 条目带完整 metadata）。 */
export interface ChoiceRecoveryAgent {
  id: string;
  metadata?: Readonly<Record<string, unknown>> | null;
}

export type ChoiceDeliveryProbe = (agentId: string, messageId: string) => Promise<ChoiceDeliveryProbeResult>;

export interface ChoiceServiceOptions {
  send: ChoiceSend;
  /** R50：每次创建/提交/撤回/落盘后主动通知目标引擎立即重评估并刷新定时器。 */
  onChoicesChanged?: (agentId: string) => void;
  /** R145：两阶段发送真实结果（sent/failed）通知 QA reconcile（发送失败需把主题重新标回待处理可重试）。 */
  onDeliveryStateChanged?: (agentId: string, cardId: string, delivery: "pending" | "sent" | "failed") => void;
  /** 发送有界超时（毫秒）；测试注入短超时，生产默认 CHOICE_SEND_TIMEOUT_MS。 */
  sendTimeoutMs?: number;
  /** R185 r2：可注入时钟定时器，测试用统一虚拟时间推进 19/21/29/31s 迟到成功。 */
  setTimer?: (callback: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  /** R191 r3：可注入统一时钟源，使卡片直发 startedAt 与 QA 协调器看门狗同源同钟。 */
  now?: () => number;
  /** R110：只读宿主时间线核对确定性 messageId 是否已送达（createChoiceHandlers 注入真实 refetch）。 */
  probeDelivery?: ChoiceDeliveryProbe;
  /** R110：启动扫描枚举代理（真实实现经 paseo.agents.list 分页读取，只处理带 choices metadata 的代理）。 */
  listAgents?: () => Promise<readonly ChoiceRecoveryAgent[]>;
}

/** R145 阶段一原子协同钩子：与 choices 提交同一事务/同一次 setMetadata 写入 QA 键。 */
export interface ChoiceSubmitStageHooks {
  augmentStageOne?: (
    recordedDoc: ChoicesDoc,
    card: StoredChoiceCard,
    submission: ChoiceSubmission,
    now: number,
  ) => Promise<Record<string, unknown> | undefined> | Record<string, unknown> | undefined;
  onStageOne?: (pendingView: ChoiceCardView, completion: Promise<ChoiceCardView>) => void;
}

/** R174 r2: one filled card in an atomic multi-card QA submit_batch. */
export interface ChoiceBatchCardInput {
  cardId: string;
  actionId: string;
  selectedIds: readonly string[];
  note?: string;
}

/** R203: the exact fresh snapshot read inside the batch submit transaction. */
export interface ChoiceBatchSnapshotContext {
  metadata: Readonly<Record<string, unknown>>;
  agent: unknown;
}

/**
 * R174 r2: ChoiceService.submitBatch hooks. Stage one can veto the whole transaction (zero write);
 * augmentSent runs inside the promotion transaction after the single merged host send succeeded, so
 * QA state (cards consumed + pure-Q&A cursor) becomes durable atomically with choices delivery:"sent".
 * A failed/uncertain send never calls augmentSent: QA pending cards and readUpToSeq stay untouched.
 */
export interface ChoiceBatchStageHooks {
  /**
   * R174 r3 regression #1: when the batch carries supplementary/follow-up text, sign its deterministic
   * messageId as a focus follow-up (`session-workbench:qa:follow:<topicId>:batch-<digest>`) so the main
   * controller reply turn is auto-admitted by QA v3. Card-only/no-text submissions stay plain choice batches.
   */
  followTopicId?: string;
  /**
   * R203: resolve the signed focus follow topic from the SAME fresh snapshot as the batch stage-one read, so
   * submit_batch does not spend an extra refreshAgent round-trip before entering the transaction.
   */
  resolveFollowTopicId?: (context: ChoiceBatchSnapshotContext) => string | undefined | Promise<string | undefined>;
  /**
   * R203: called once with the transaction snapshot (before validation/write). QA uses it to validate the live
   * target guard and to keep the latest QA doc for the response without any post-write refresh.
   */
  onSnapshot?: (context: ChoiceBatchSnapshotContext) => void | Promise<void>;
  /**
   * R185 phase 2: transient inline images for the direct synchronous legacy `submitBatch` transport only.
   * Held in process memory for the in-flight attempt; never written to ChoicesDoc/agent.metadata/outbox.
   * Production no-image submit_batch never passes them and keeps using the R184 queued outbox.
   */
  images?: QaHostImage[];
  /** SHA-256 digest of the ordered images; salts the payload-bound messageId so changed screenshots never reuse a key. */
  imagesDigest?: string;
  /** R185 r2: stable host idempotency key derived from the client-generated submissionId across retries/restarts. */
  fixedMessageId?: string;
  /** R185 r2: image-bearing direct transport never turns timeout/disconnect into a deterministic failure. */
  deferUncertainFailure?: boolean;
  augmentStageOne?: (
    recordedDoc: ChoicesDoc,
    recordedCards: StoredChoiceCard[],
    submissions: ChoiceSubmission[],
    now: number,
    snapshot?: ChoiceBatchSnapshotContext,
  ) => Promise<Record<string, unknown> | undefined> | Record<string, unknown> | undefined;
  augmentSent?: (
    sentDoc: ChoicesDoc,
    sentCards: StoredChoiceCard[],
    submissions: ChoiceSubmission[],
    now: number,
    meta?: { fromOrphan?: boolean },
  ) => Promise<Record<string, unknown> | undefined> | Record<string, unknown> | undefined;
  /** R185 r2: deterministic failure is persisted together with the durable submission ledger (never for uncertain). */
  augmentFailed?: (
    failedDoc: ChoicesDoc,
    failedCards: StoredChoiceCard[],
    submissions: ChoiceSubmission[],
    now: number,
  ) => Promise<Record<string, unknown> | undefined> | Record<string, unknown> | undefined;
}

export interface ChoiceBatchOutcome {
  ok: boolean;
  delivery: "sent" | "failed" | "unknown";
  messageId: string;
  text: string;
  views: ChoiceCardView[];
  error?: string;
  idempotent?: boolean;
}

/** R184 first-phase acceptance: local durable queued record, no host send awaited here. */
export interface ChoiceQueuedBatchOutcome {
  ok: true;
  delivery: "queued" | "sent";
  messageId: string;
  text: string;
  views: ChoiceCardView[];
  idempotent?: boolean;
}

type BatchRuntimePhase = "sending" | "awaiting_confirmation" | "failed" | "confirmed_pending_persist" | "done";

/**
 * R174 r3 audit #4-#7: in-memory truth for one concrete batch attempt.
 * `inFlight` card attempts are only live while the transport send is actually awaited; after sendPrompt
 * success + persist failure the attempts are cleaned but this state remains `confirmed_pending_persist`
 * so an identical retry persists the already-delivered result without ever sending a duplicate message.
 */
interface BatchRuntimeState {
  agentId: string;
  attemptId: string;
  messageId: string;
  requestKey: string;
  text: string;
  cards: StoredChoiceCard[];
  submissions: ChoiceSubmission[];
  hooks?: ChoiceBatchStageHooks;
  phase: BatchRuntimePhase;
  /** R191 r3 F-REV-R191-R3-02：本次卡片底层传输启动时刻，供协调器看门狗与纯图 livePure.startedAt 对称计算。 */
  startedAt: number;
  /** R191 r2 唯一在途真相：仅在底层 send attempt Promise 真实 settle 后才变为 true，超时绝不置位。 */
  transportSettled: boolean;
  /** I-8 活性看门狗：底层挂死超 T_max 后被标记为孤儿，释放单飞闸门，迟到成功按 I-3 > I-2 诚实落 sent。 */
  orphaned: boolean;
}

export interface ChoiceResolveOutcome {
  card: ChoiceCardView;
  alreadyResolved: boolean;
}

interface DeliveryAttempt {
  promise: Promise<ChoiceCardView>;
  resolve: (view: ChoiceCardView) => void;
  controller: AbortController;
  settled: boolean;
  /** R117 O-01：阶段一落盘 pending 后已同步通知，promote/markFailed 不再重复通知。 */
  stageOneNotified: boolean;
  /** R117 M-01：由 send_failed 用户重试恢复 pending 的路径，先严格核对再决定是否同号重发。 */
  retryFromFailed: boolean;
}

/** submit 阶段 1（metadata 事务锁内）产出：已送达幂等返回 / 合并既有在途 / 新发或恢复 pending。 */
type PreparedSubmit =
  | { kind: "done"; view: ChoiceCardView }
  | { kind: "join"; attempt: DeliveryAttempt }
  | { kind: "send" | "recover"; key: string; attempt: DeliveryAttempt; card: StoredChoiceCard; submission: ChoiceSubmission };

interface TransitionResult {
  view: ChoiceCardView;
  persisted: boolean;
  changed: boolean;
}

/**
 * R174 r4 #4: single-card submit and batch submitBatch share the exact same normalization/validation for
 * (action, selectedIds, note). Used both for first submissions and send_failed edited retries.
 */
function normalizeSubmissionInput(
  card: StoredChoiceCard,
  cardId: string,
  actionId: string,
  selectedIds: readonly string[],
  note?: string,
): { actionId: string; effectiveSelected: string[]; cleanNote: string } {
  const action = card.actions.find(a => a.id === actionId);
  if (!action) throw new Error(`动作 ${actionId} 不存在于卡片 ${cardId}`);
  const itemIds = new Set(card.items.map(i => i.id));
  for (const id of selectedIds) {
    if (!itemIds.has(id)) throw new Error(`所选条目 ${id} 不存在于卡片 ${cardId}`);
  }
  const mode = card.mode ?? "multi";
  const cleanNote = typeof note === "string" ? note.trim().slice(0, MAX_NOTE_LENGTH) : "";
  const submits = actionSubmitsSelections(action);
  let effectiveSelected: string[];
  if (mode === "text") {
    if (submits && (card.noteRequired ?? true) && cleanNote.length === 0) {
      throw new Error(`文本回答不能为空，请输入回答或选择推荐答案后再提交`);
    }
    effectiveSelected = [];
  } else {
    if (mode === "single" && selectedIds.length > 1) {
      throw new Error(`单选卡片 ${cardId} 最多只能选择 1 项`);
    }
    // 服务端拦截零勾选（不只客户端禁用）：提交类动作必须至少勾选一项。
    if (submits && selectedIds.length === 0) {
      throw new Error(`动作 ${actionId} 需要至少勾选一项后再提交`);
    }
    effectiveSelected = submits ? [...selectedIds] : [];
  }
  return { actionId, effectiveSelected, cleanNote };
}

/**
 * 会话确认卡片服务（R50 三模式统一 + 按卡撤回 + TTL + R110 可恢复发件状态机）：
 * 官方 agent.metadata 串行事务，首写获胜 + 确定性 messageId 幂等。
 * 提交采用严格两阶段（S-03 + R110）：
 *   ① 短事务内校验并只落盘 `submission.delivery:"pending"`（sendFailed:false，pending 计数立即清零）后释放事务锁；
 *      在途登记在进程内 Map：同卡并发提交合并等待同一 attempt，绝不双发、绝不提前伪造 submitted；
 *   ② 锁外有界等待 send（queue 回传，不打断后台任务）；成功后才经第二个短事务推进 `delivery:"sent"`（sendFailed:false）；
 *      失败/超时落 `delivery:"failed"`（sendFailed:true），保留已有 submission 不回退 pending，后续重试复用同一 messageId。
 *   重启/重载后：启动扫描与按需访问核对 `delivery:"pending"` 的宿主时间线——已送达补记 sent；确认未送达用原 messageId
 *   幂等重投；时间线失败/无法确定不冒充 sent，转 failed 可重试并脱敏限长节流告警。旧文档缺省 delivery 时按 sendFailed 兼容解释。
 */
export class ChoiceService {
  private disposed = false;
  private store: ChoiceStore;
  private send: ChoiceSend;
  private onChoicesChanged: ((agentId: string) => void) | undefined;
  private onDeliveryStateChanged: ((agentId: string, cardId: string, delivery: "pending" | "sent" | "failed") => void) | undefined;
  private sendTimeoutMs: number;
  private setTimer: (callback: () => void, ms: number) => unknown;
  private clearTimer: (handle: unknown) => void;
  private nowFn: () => number;
  private probeDelivery: ChoiceDeliveryProbe | undefined;
  private listAgents: (() => Promise<readonly ChoiceRecoveryAgent[]>) | undefined;
  /** 发送失败 warning 节流：键 `${agentId}:${cardId}`，Set 插入顺序即 FIFO/LRU，容量有界。 */
  private sendFailureWarned = new Set<string>();
  /** R110：恢复核对/送达状态落盘失败 warning 的独立有界节流表（键 `${agentId}:${cardId}:${kind}`）。 */
  private recoveryWarned = new Set<string>();
  /** 进程内在途发送/恢复 attempt：键 `${agentId}\0${cardId}`。 */
  private inFlight = new Map<string, DeliveryAttempt>();
  /** R174 r2: original merged payload of pending/failed batches, keyed by deterministic messageId for exact retry. */
  private batchPayloads = new Map<string, string>();
  /**
   * R174 r4 #2/#4 & r5 R4-H05: bounded FIFO history (max 256) mapping an actual sent messageId to its
   * original submittedAt, paired with a bounded alias map (max 256) from deterministic baseId -> latest
   * collision-safe suffixed messageId while still tracked in history.
   *
   * Strict invariant:
   *  - A deterministic baseId is reused ONLY when its original submittedAt is provably known (from current
   *    persisted card submission OR from attemptSubmittedAtHistory).
   *  - When both lookups miss on a retry/edit/revisit (any card already carries a prior submission), we NEVER
   *    reuse baseId with a fresh timestamp; instead we allocate a unique suffixed `${baseId}-r-${nonce}` paired
   *    with `now` and record it in both bounded maps.
   *  - Brand-new first-ever submissions (all cards have submission === null) use the clean deterministic baseId
   *    so legacy single-card `session-workbench:choices:a:c` and fresh batch routing stay untouched.
   */
  private attemptSubmittedAtHistory = new Map<string, number>();
  private attemptMessageIdAlias = new Map<string, string>();
  private attemptNoncePrefix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  private attemptNonceSeq = 0;
  /** R174 r3: per-agent latest concrete batch attempt (sending / failed / confirmed-pending-persist). */
  private batchRuntimeByAgent = new Map<string, BatchRuntimeState>();
  /** I-8: 超 T_max 被孤儿化的在途批次，解绑 agent 槽位后若迟到成功仍诚实收敛账本。 */
  private orphanedBatches = new Set<BatchRuntimeState>();
  private batchAttemptSeq = 0;
  private scanInFlight: Promise<void> | null = null;

  constructor(store: ChoiceStore, options: ChoiceServiceOptions) {
    this.store = store;
    this.send = options.send;
    this.onChoicesChanged = options.onChoicesChanged;
    this.onDeliveryStateChanged = options.onDeliveryStateChanged;
    this.probeDelivery = options.probeDelivery;
    this.listAgents = options.listAgents;
    this.setTimer = options.setTimer ?? ((callback, ms) => setTimeout(callback, ms));
    this.clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
    this.nowFn = options.now ?? (() => Date.now());
    const rawTimeout = options.sendTimeoutMs;
    this.sendTimeoutMs = typeof rawTimeout === "number" && Number.isFinite(rawTimeout) && rawTimeout > 0
      ? Math.max(1, Math.floor(rawTimeout))
      : CHOICE_SEND_TIMEOUT_MS;
  }

  private warnBounded(table: Set<string>, key: string, maxKeys: number): boolean {
    if (table.has(key)) return false;
    table.add(key);
    while (table.size > maxKeys) {
      const oldest = table.values().next().value as string | undefined;
      if (oldest === undefined) break;
      table.delete(oldest);
    }
    return true;
  }

  /** 发送失败脱敏 warning（界面行为不变，仅日志）；同会话同卡只记一次，节流表有界且 dispose 清空。 */
  private warnSendFailure(agentId: string, cardId: string, error: unknown): void {
    if (!this.warnBounded(this.sendFailureWarned, `${agentId}:${cardId}`, SEND_FAILURE_WARN_MAX_KEYS)) return;
    console.warn(`[session-workbench] 多选卡片回传发送失败（非致命，选择已记录可重试）：${sanitizeText(error)}`);
  }

  /** R110：时间线核对失败/无法确定 → 转可重试 failed 前的脱敏限长告警，同卡同类只记一次，表有界。 */
  private warnRecoveryFailure(agentId: string, cardId: string, error: unknown): void {
    if (!this.warnBounded(this.recoveryWarned, `${agentId}:${cardId}:recovery`, RECOVERY_WARN_MAX_KEYS)) return;
    console.warn(`[session-workbench] 多选卡片回传状态核对失败（转可重试，不冒充已送达）：${sanitizeText(error)}`);
  }

  /**
   * R221 D-C5: bounded timeline budget exhaustion is NOT evidence of delivery failure.
   * Keep the persisted pending state for a later authoritative check and name the reason.
   */
  private warnUnknownPending(agentId: string, cardId: string, reason: string, error: unknown): void {
    if (!this.warnBounded(this.recoveryWarned, `${agentId}:${cardId}:unknown:${reason}`, RECOVERY_WARN_MAX_KEYS)) return;
    console.warn(`[session-workbench] 多选卡片回传状态待核对（保留待核对 pending，不误报失败；原因 ${sanitizeText(reason)}）：${sanitizeText(error)}`);
  }

  /** R110：送达状态短事务写回失败（实际 send 已受理时）→ 保留 pending 并告警，下次启动核对补记。 */
  private warnStateWriteFailure(agentId: string, cardId: string, error: unknown): void {
    if (!this.warnBounded(this.recoveryWarned, `${agentId}:${cardId}:state`, RECOVERY_WARN_MAX_KEYS)) return;
    console.warn(`[session-workbench] 多选卡片回传送达状态落盘失败（保留待核对，不冒充已送达）：${sanitizeText(error)}`);
  }

  private notifyChanged(agentId: string): void {
    try { this.onChoicesChanged?.(agentId); } catch { /* 目标重评估通知失败绝不影响卡片落盘结果 */ }
  }

  private notifyDelivery(agentId: string, cardId: string, delivery: "pending" | "sent" | "failed"): void {
    try { this.onDeliveryStateChanged?.(agentId, cardId, delivery); } catch { /* 投递结果通知失败绝不影响卡片落盘结果 */ }
  }

  private viewsOf(doc: ChoicesDoc | null, now: number): ChoiceCardView[] {
    if (!doc) return [];
    const archived = doc.archivedAt !== null;
    return Object.values(doc.cards)
      .sort((a, b) => a.createdAt - b.createdAt)
      .map(card => deriveChoiceCardView(card, now, archived));
  }

  private attemptKey(agentId: string, cardId: string): string {
    return `${agentId}\u0000${cardId}`;
  }

  private createAttempt(): DeliveryAttempt {
    const controller = new AbortController();
    let resolve!: (view: ChoiceCardView) => void;
    const promise = new Promise<ChoiceCardView>(accept => { resolve = accept; });
    return { promise, resolve, controller, settled: false, stageOneNotified: false, retryFromFailed: false };
  }

  private finishAttempt(key: string, attempt: DeliveryAttempt, view: ChoiceCardView): void {
    if (attempt.settled) return;
    attempt.settled = true;
    if (this.inFlight.get(key) === attempt) this.inFlight.delete(key);
    attempt.resolve(view);
  }

  /** 用当前卡片与原提交派生指定发件状态的只读视图（不写盘，不伪造持久化状态）。 */
  private submissionView(card: StoredChoiceCard, submission: ChoiceSubmission, delivery: "pending" | "queued" | "sent" | "failed", now = Date.now()): ChoiceCardView {
    const projection: StoredChoiceCard = {
      ...card,
      submission: { ...submission, delivery, sendFailed: delivery === "failed" },
    };
    return deriveChoiceCardView(projection, now, false);
  }

  /**
   * 锁外有界发送：支持 dispose 立即中止等待并清定时器；底层超时/中止后迟到的 resolve/reject 均被安全消费。
   * R117 M-01：本地有界超时后底层 send 若迟到成功（宿主实际已接收），回调 onLateSuccess 走幂等收敛补记 sent。
   */
  private async sendOutsideLock(
    agentId: string,
    text: string,
    messageId: string,
    signal?: AbortSignal,
    onLateSuccess?: () => void,
    images?: QaHostImage[],
    onLateFailure?: (error: unknown) => void,
    onTransportSettled?: () => void,
  ): Promise<void> {
    if (signal?.aborted) throw new Error("多选卡片回传等待已取消");
    const timeoutMs = this.sendTimeoutMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    let timedOut = false;
    const attempt = Promise.resolve().then(() => this.send(agentId, text, {
      messageId, activeTurnBehavior: "queue", ...(images && images.length > 0 ? { images } : {}),
    }));
    // 无论竞态胜者是谁，底层 attempt 的迟到 rejection 都必须有处理器。
    void attempt.catch(() => {});
    void attempt.then(() => {
      try { onTransportSettled?.(); } catch { /* ignore */ }
      if (!timedOut) return;
      try { onLateSuccess?.(); } catch { /* 迟到成功收敛失败绝不产生未处理拒绝 */ }
    }, lateError => {
      try { onTransportSettled?.(); } catch { /* ignore */ }
      if (!timedOut) return;
      try { onLateFailure?.(lateError); } catch { /* 迟到确定性拒绝收敛失败不产生未处理拒绝 */ }
    });
    try {
      const racers: Array<Promise<void>> = [
        attempt,
        new Promise<never>((_, reject) => {
          timer = this.setTimer(() => {
            timedOut = true;
            const timeoutError = new Error(`多选卡片回传发送超时（${timeoutMs}ms），选择已保留，可稍后重试`) as Error & { code?: string };
            timeoutError.code = "CHOICE_SEND_TIMEOUT";
            reject(timeoutError);
          }, timeoutMs) as ReturnType<typeof setTimeout>;
          (timer as { unref?: () => void }).unref?.();
        }),
      ];
      if (signal) {
        racers.push(new Promise<never>((_, reject) => {
          onAbort = () => reject(new Error("多选卡片回传等待已取消"));
          signal.addEventListener("abort", onAbort, { once: true });
        }));
      }
      await Promise.race(racers);
    } finally {
      if (timer !== undefined) this.clearTimer(timer);
      if (signal && onAbort) signal.removeEventListener("abort", onAbort);
    }
  }

  /** 等待时间线核对结果，但 dispose 时立即放弃等待（底层 promise 已有处理器，不会未处理拒绝）。 */
  private awaitAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      if (signal.aborted) {
        void promise.catch(() => {});
        reject(new Error("多选卡片恢复核对已取消"));
        return;
      }
      let done = false;
      const onAbort = () => {
        if (done) return;
        done = true;
        reject(new Error("多选卡片恢复核对已取消"));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      promise.then(value => {
        if (done) return;
        done = true;
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      }, error => {
        if (done) return;
        done = true;
        signal.removeEventListener("abort", onAbort);
        reject(error);
      });
    });
  }

  /** 阶段二成功后的短事务：仅把该 messageId 的 pending 推进为 sent（sendFailed:false）；已 sent 幂等零写。 */
  private async promoteSent(
    agentId: string,
    cardId: string,
    messageId: string,
    fallbackCard: StoredChoiceCard,
    fallbackSubmission: ChoiceSubmission,
    options: { suppressNotify?: boolean } = {},
  ): Promise<TransitionResult> {
    try {
      const outcome = await this.store.transaction(agentId, async (): Promise<TransitionResult> => {
        const fresh = await this.store.readDocLocked(agentId);
        const freshCard = fresh?.cards[cardId];
        const now = Date.now();
        if (!fresh || !freshCard) {
          return { view: this.submissionView(fallbackCard, fallbackSubmission, "sent", now), persisted: false, changed: false };
        }
        const current = freshCard.submission;
        if (!current || current.messageId !== messageId) {
          return { view: deriveChoiceCardView(freshCard, now, fresh.archivedAt !== null), persisted: true, changed: false };
        }
        if (choiceDeliveryOf(current) === "sent") {
          return { view: deriveChoiceCardView(freshCard, now, fresh.archivedAt !== null), persisted: true, changed: false };
        }
        const sentCard: StoredChoiceCard = {
          ...freshCard,
          submission: { ...current, delivery: "sent", sendFailed: false },
        };
        const next: ChoicesDoc = { ...fresh, cards: { ...fresh.cards, [cardId]: sentCard }, updatedAt: now };
        await this.store.writeDocLocked(agentId, next);
        this.notifyDelivery(agentId, cardId, "sent");
        return { view: deriveChoiceCardView(sentCard, now, next.archivedAt !== null), persisted: true, changed: true };
      });
      if (outcome.changed && options.suppressNotify !== true) this.notifyChanged(agentId);
      return outcome;
    } catch (error) {
      // 实际 send 已成功但状态短事务未能落盘（dispose/宿主写入失败）：保留 pending（或已落盘 sent），绝不反向标 failed。
      if (!this.disposed) this.warnStateWriteFailure(agentId, cardId, error);
      return { view: this.submissionView(fallbackCard, fallbackSubmission, "pending"), persisted: false, changed: false };
    }
  }

  /** 发送失败/超时/核对不明的短事务：pending → failed（sendFailed:true）；已 sent 绝不降级，已 failed 幂等零写。 */
  private async markFailed(
    agentId: string,
    cardId: string,
    messageId: string,
    fallbackCard: StoredChoiceCard,
    fallbackSubmission: ChoiceSubmission,
  ): Promise<TransitionResult> {
    try {
      const outcome = await this.store.transaction(agentId, async (): Promise<TransitionResult> => {
        const fresh = await this.store.readDocLocked(agentId);
        const freshCard = fresh?.cards[cardId];
        const now = Date.now();
        if (!fresh || !freshCard) {
          return { view: this.submissionView(fallbackCard, fallbackSubmission, "failed", now), persisted: false, changed: false };
        }
        const current = freshCard.submission;
        if (!current || current.messageId !== messageId) {
          return { view: deriveChoiceCardView(freshCard, now, fresh.archivedAt !== null), persisted: true, changed: false };
        }
        const delivery = choiceDeliveryOf(current);
        if (delivery === "sent" || delivery === "failed") {
          return { view: deriveChoiceCardView(freshCard, now, fresh.archivedAt !== null), persisted: true, changed: false };
        }
        const failedCard: StoredChoiceCard = {
          ...freshCard,
          submission: { ...current, delivery: "failed", sendFailed: true },
        };
        const next: ChoicesDoc = { ...fresh, cards: { ...fresh.cards, [cardId]: failedCard }, updatedAt: now };
        await this.store.writeDocLocked(agentId, next);
        this.notifyDelivery(agentId, cardId, "failed");
        return { view: deriveChoiceCardView(failedCard, now, next.archivedAt !== null), persisted: true, changed: true };
      });
      return outcome;
    } catch (error) {
      if (!this.disposed) this.warnStateWriteFailure(agentId, cardId, error);
      return { view: this.submissionView(fallbackCard, fallbackSubmission, "failed"), persisted: false, changed: false };
    }
  }

  /** R117 M-01：唯一严格宿主核对入口（时间线 accepted + queue.list 待发队列），dispose 可立即中止等待。 */
  private async probeHostDelivery(agentId: string, messageId: string, signal?: AbortSignal): Promise<ChoiceDeliveryProbeResult> {
    if (!this.probeDelivery) return { status: "unknown", error: new Error("未配置宿主时间线核对接口"), reason: "unavailable" };
    try {
      const invoke = Promise.resolve().then(() => this.probeDelivery!(agentId, messageId));
      return signal ? await this.awaitAbort(invoke, signal) : await invoke;
    } catch (error) {
      return { status: "unknown", reason: "unavailable", error };
    }
  }

  /** R117 M-01：本地超时后底层 send 迟到成功 → 幂等推进 sent（已 sent 零写、已失败可纠正、dispose 后不写）。 */
  private async reconcileLateSuccess(
    agentId: string,
    cardId: string,
    messageId: string,
    card: StoredChoiceCard,
    submission: ChoiceSubmission,
    suppressNotify: boolean,
  ): Promise<void> {
    if (this.disposed) return;
    const promoted = await this.promoteSent(agentId, cardId, messageId, card, submission, { suppressNotify });
    if (this.disposed) return;
    // promoteSent 内部仅在 changed 且未抑制时通知；此处无需额外状态回写。
    void promoted;
  }

  /** 锁外实际发送 + 两阶段状态推进；dispose 中止时立即返回 sending 投影，安全保留持久化 pending。 */
  private async deliverAndFinalize(
    agentId: string,
    cardId: string,
    card: StoredChoiceCard,
    submission: ChoiceSubmission,
    attempt: DeliveryAttempt,
  ): Promise<ChoiceCardView> {
    const pendingSubmission: ChoiceSubmission = { ...submission, delivery: "pending", sendFailed: false };
    const pendingView = this.submissionView(card, pendingSubmission, "pending");
    try {
      const onLateSuccess = () => {
        void this.reconcileLateSuccess(agentId, cardId, pendingSubmission.messageId, card, pendingSubmission, attempt.stageOneNotified).catch(() => {});
      };
      await this.sendOutsideLock(agentId, buildChoiceSubmitMessage(card, pendingSubmission), pendingSubmission.messageId, attempt.controller.signal, onLateSuccess);
      if (this.disposed) return pendingView;
      const promoted = await this.promoteSent(agentId, cardId, pendingSubmission.messageId, card, pendingSubmission, { suppressNotify: attempt.stageOneNotified });
      return promoted.view;
    } catch (error) {
      if (this.disposed) return pendingView;
      // R117 M-01：宿主 outcome_unknown/key_conflict/重复/待定回执/超时等未定结果，绝不直接伪失败或重投；
      // 先经统一严格时间线+队列核对：accepted/queued → 补记 sent；其余才转可重试 failed。
      if (isUncertainHostSendError(error)) {
        const probe = await this.probeHostDelivery(agentId, pendingSubmission.messageId, attempt.controller.signal);
        if (this.disposed) return pendingView;
        if (probe.status === "delivered" || probe.status === "queued") {
          const promoted = await this.promoteSent(agentId, cardId, pendingSubmission.messageId, card, pendingSubmission, { suppressNotify: attempt.stageOneNotified });
          return promoted.view;
        }
        if (probe.status === "unknown") {
          // R221 R1 MF-03: ANY unknown probe outcome (page_limit/malformed/queue_error/unavailable/
          // rejected/missing_turn/timeout/...) is not evidence of failure. Keep the durable pending
          // submission for a later authoritative check and never manufacture send_failed.
          this.warnUnknownPending(agentId, cardId, probe.reason ?? "unknown", probe.error);
          return pendingView;
        }
        this.warnRecoveryFailure(agentId, cardId, error);
      }
      this.warnSendFailure(agentId, cardId, error);
      const failed = await this.markFailed(agentId, cardId, pendingSubmission.messageId, card, pendingSubmission);
      if (failed.changed && !attempt.stageOneNotified) this.notifyChanged(agentId);
      return failed.view;
    }
  }

  /** 创建卡片：落盘 + 超限淘汰最旧已提交/已撤回/已过期未提交卡（活跃待确认卡与发送中 pending 卡永不淘汰）。 */
  async createCard(agentId: string, input: ChoiceCardInput): Promise<{ cardId: string; view: ChoiceCardView }> {
    const result = await this.store.transaction(agentId, async () => {
      const doc = (await this.store.readDocLocked(agentId)) ?? newChoicesDoc(agentId);
      const now = Date.now();
      const cardId = `c-${doc.nextSeq}`;
      const ttlHours = input.ttlHours ?? DEFAULT_TTL_HOURS;
      const mode = input.mode ?? "multi";
      const card: StoredChoiceCard = {
        cardId,
        inputKey: choiceInputKey(input),
        title: input.title,
        ...(input.hint !== undefined ? { hint: input.hint } : {}),
        ...(input.detail !== undefined && input.detail.length > 0 ? { detail: input.detail } : {}),
        mode,
        allowNote: input.allowNote === true || mode === "text",
        ...(input.notePlaceholder !== undefined ? { notePlaceholder: input.notePlaceholder } : {}),
        ...(input.noteRequired !== undefined ? { noteRequired: input.noteRequired } : {}),
        groups: input.groups ?? [],
        items: input.items,
        actions: input.actions,
        createdAt: now,
        expiresAt: now + ttlHours * 3600_000,
        submission: null,
        resolved: null,
      };
      const cards = { ...doc.cards, [cardId]: card };
      // 派单 207-A S-05：超出 MAX_CARDS 时移除最旧已提交/已撤回/已过期未提交卡（同一 now 判定过期）；
      // R110：pending（回传在途）必须保留供恢复，不可当终态垃圾淘汰。
      let entries = Object.values(cards);
      while (entries.length > MAX_CARDS) {
        const evictable = entries
          .filter(c => (c.submission !== null && choiceDeliveryOf(c.submission) !== "pending" && choiceDeliveryOf(c.submission) !== "queued") || c.resolved != null || (c.submission === null && !(c.expiresAt > now)))
          .sort((a, b) => a.createdAt - b.createdAt || (a.cardId < b.cardId ? -1 : a.cardId > b.cardId ? 1 : 0))[0];
        if (!evictable) break;
        delete cards[evictable.cardId];
        entries = Object.values(cards);
      }
      const next: ChoicesDoc = { ...doc, cards, nextSeq: doc.nextSeq + 1, updatedAt: now, archivedAt: null };
      await this.store.writeDocLocked(agentId, next);
      return { cardId, view: deriveChoiceCardView(card, now, false) };
    });
    this.notifyChanged(agentId);
    return result;
  }

  /** 提交：首写获胜、幂等、send 失败可重试（messageId 不变）；两阶段落盘/外发，RPC 返回即状态已落盘。 */
  private rememberAttemptTimestamp(messageId: string, submittedAt: number): number {
    const existing = this.attemptSubmittedAtHistory.get(messageId);
    if (existing !== undefined) return existing;
    if (this.attemptSubmittedAtHistory.size >= 256) {
      const oldest = this.attemptSubmittedAtHistory.keys().next().value as string | undefined;
      if (oldest !== undefined) {
        this.attemptSubmittedAtHistory.delete(oldest);
        for (const [baseId, aliasId] of this.attemptMessageIdAlias) {
          if (aliasId === oldest) { this.attemptMessageIdAlias.delete(baseId); break; }
        }
      }
    }
    this.attemptSubmittedAtHistory.set(messageId, submittedAt);
    return submittedAt;
  }

  private rememberAttemptAlias(baseId: string, actualId: string): void {
    if (baseId === actualId) return;
    if (this.attemptMessageIdAlias.has(baseId)) {
      this.attemptMessageIdAlias.delete(baseId);
    } else if (this.attemptMessageIdAlias.size >= 256) {
      const oldest = this.attemptMessageIdAlias.keys().next().value as string | undefined;
      if (oldest !== undefined) this.attemptMessageIdAlias.delete(oldest);
    }
    this.attemptMessageIdAlias.set(baseId, actualId);
  }

  private allocateCollisionSafeAttemptId(baseId: string): string {
    // `-r-` keeps follow-up IDs within the allowed [A-Za-z0-9_-] suffix alphabet after the last colon.
    const nonce = `${this.attemptNoncePrefix}-${(++this.attemptNonceSeq).toString(36)}`;
    return `${baseId}-r-${nonce}`;
  }

  /**
   * R174 r5 R4-H05: single authority resolving (messageId, submittedAt) for both single-card and batch paths.
   *  1) persisted match (current failed/pending card still carries base or its `-r-` replacement)
   *     => reuse persisted id + original submittedAt;
   *  2) baseId (or its tracked `-r-` alias) still in bounded attemptSubmittedAtHistory
   *     => reuse tracked id + original submittedAt;
   *  3) both lookups miss AND any card already had a prior submission (evicted history or post-restart revisit)
   *     => NEVER reuse baseId; allocate a fresh collision-safe `${baseId}-r-${nonce}` paired with `now`;
   *  4) brand-new first-ever submission => use clean deterministic baseId with `now`.
   */
  private resolveAttemptIdentity(
    baseId: string,
    persisted: { messageId: string; submittedAt: number } | undefined,
    now: number,
    hasPriorSubmission: boolean,
  ): { messageId: string; submittedAt: number } {
    if (persisted && (persisted.messageId === baseId || persisted.messageId.startsWith(`${baseId}-r-`))) {
      const submittedAt = this.rememberAttemptTimestamp(persisted.messageId, persisted.submittedAt);
      this.rememberAttemptAlias(baseId, persisted.messageId);
      return { messageId: persisted.messageId, submittedAt };
    }
    const trackedBaseAt = this.attemptSubmittedAtHistory.get(baseId);
    if (trackedBaseAt !== undefined) return { messageId: baseId, submittedAt: trackedBaseAt };
    const aliasId = this.attemptMessageIdAlias.get(baseId);
    if (aliasId !== undefined) {
      const aliasAt = this.attemptSubmittedAtHistory.get(aliasId);
      if (aliasAt !== undefined) return { messageId: aliasId, submittedAt: aliasAt };
      this.attemptMessageIdAlias.delete(baseId);
    }
    if (hasPriorSubmission) {
      const freshId = this.allocateCollisionSafeAttemptId(baseId);
      const submittedAt = this.rememberAttemptTimestamp(freshId, now);
      this.rememberAttemptAlias(baseId, freshId);
      return { messageId: freshId, submittedAt };
    }
    const submittedAt = this.rememberAttemptTimestamp(baseId, now);
    return { messageId: baseId, submittedAt };
  }

  async submit(agentId: string, cardId: string, actionId: string, selectedIds: readonly string[], note?: string, stageHooks?: ChoiceSubmitStageHooks): Promise<ChoiceCardView> {
    // ---------- 阶段 1：短事务（只做校验 + 只落盘 pending；登记/合并进程内在途 attempt），不 await send ----------
    const prepared = await this.store.transaction(agentId, async (): Promise<PreparedSubmit> => {
      const doc = await this.store.readDocLocked(agentId);
      if (!doc) throw new Error(`会话 ${agentId} 没有多选卡片`);
      const card = doc.cards[cardId];
      if (!card) throw new Error(`卡片 ${cardId} 不存在`);
      if (doc.archivedAt !== null) throw new Error(`会话 ${agentId} 已归档，卡片不可提交`);
      const now = Date.now();
      const messageId = choiceSubmitMessageId(agentId, cardId);
      const key = this.attemptKey(agentId, cardId);

      if (card.submission) {
        const delivery = choiceDeliveryOf(card.submission);
        if (delivery === "sent") {
          // 仅持久化 delivery:"sent" 才允许幂等短路（含旧文档缺省 delivery 且 sendFailed:false）。
          return { kind: "done", view: deriveChoiceCardView(card, now, false) };
        }
        if (delivery === "pending") {
          // 崩溃/重载后才可能无在途：此时允许核对时间线后恢复/重投，绝不当作 done。
          const existingAttempt = this.inFlight.get(key);
          if (existingAttempt) return { kind: "join", attempt: existingAttempt };
          const attempt = this.createAttempt();
          this.inFlight.set(key, attempt);
          return { kind: "recover", key, attempt, card, submission: card.submission };
        }
        // R174 r4 #4: send_failed retry follows the exact same rules as batch submit:
        //  - changed (action, selectedIds, note) => brand-new deterministic messageId + fresh submittedAt + new payload;
        //  - unchanged triple => reuse old messageId AND old submittedAt, so the host receives byte-identical text
        //    (messageIdSame === true => textByteIdentical === true) and deterministic-ID fingerprint idempotency holds.
        const normalized = normalizeSubmissionInput(card, cardId, actionId, selectedIds, note);
        const priorNote = typeof card.submission.note === "string" ? card.submission.note.trim() : "";
        const sameAsPrior = card.submission.action === normalized.actionId
          && card.submission.selectedIds.length === normalized.effectiveSelected.length
          && card.submission.selectedIds.every((id, index) => id === normalized.effectiveSelected[index])
          && priorNote === normalized.cleanNote;
        const retryIdentity = sameAsPrior
          ? { messageId: card.submission.messageId, submittedAt: this.rememberAttemptTimestamp(card.submission.messageId, card.submission.submittedAt) }
          : (() => {
              const baseId = choiceBatchSubmitMessageId(agentId, [{
                cardId, actionId: normalized.actionId, selectedIds: normalized.effectiveSelected,
                ...(normalized.cleanNote.length > 0 ? { note: normalized.cleanNote } : {}),
              }], undefined, undefined, { forcePayloadKey: true });
              const persisted = card.submission.messageId === baseId || card.submission.messageId.startsWith(`${baseId}-r-`)
                ? { messageId: card.submission.messageId, submittedAt: card.submission.submittedAt }
                : undefined;
              return this.resolveAttemptIdentity(baseId, persisted, now, true);
            })();
        const retryMessageId = retryIdentity.messageId;
        const retrySubmittedAt = retryIdentity.submittedAt;
        const retrySubmission: ChoiceSubmission = {
          action: normalized.actionId,
          selectedIds: [...normalized.effectiveSelected],
          ...(normalized.cleanNote.length > 0 ? { note: normalized.cleanNote } : {}),
          messageId: retryMessageId,
          submittedAt: retrySubmittedAt,
          delivery: "pending",
          sendFailed: false,
        };
        const retryCard: StoredChoiceCard = { ...card, submission: retrySubmission };
        const retryDoc: ChoicesDoc = { ...doc, cards: { ...doc.cards, [cardId]: retryCard }, updatedAt: now };
        const retryExtra = await stageHooks?.augmentStageOne?.(retryDoc, retryCard, retrySubmission, now);
        await this.store.writeDocLocked(agentId, retryDoc, retryExtra);
        const attempt = this.createAttempt();
        // R117 M-01/O-01：阶段一落盘 pending 即通知；锁外先经统一核对，再决定补记 sent 或同号重发。
        attempt.stageOneNotified = true;
        attempt.retryFromFailed = true;
        this.inFlight.set(key, attempt);
        return { kind: "recover", key, attempt, card: retryCard, submission: retrySubmission };
      }

      // 已撤回/标记已解决：不可再提交。
      if (card.resolved != null) throw new Error(`卡片 ${cardId} 已撤回，不可提交`);

      // 首次提交：校验过期/动作/条目/模式；提交类语义统一走 actionSubmitsSelections。
      if (!(card.expiresAt > now)) throw new Error(`卡片 ${cardId} 已过期，不可提交`);
      const normalized = normalizeSubmissionInput(card, cardId, actionId, selectedIds, note);
      const { effectiveSelected, cleanNote } = normalized;
      const freshIdentity = this.resolveAttemptIdentity(messageId, undefined, now, false);
      const submission: ChoiceSubmission = {
        action: actionId,
        selectedIds: effectiveSelected,
        ...(cleanNote.length > 0 ? { note: cleanNote } : {}),
        messageId: freshIdentity.messageId,
        submittedAt: freshIdentity.submittedAt,
        delivery: "pending",
        sendFailed: false,
      };
      // 先落盘「选择已记录、回传在途」，事务提交即释放锁；发送在锁外进行。
      const recordedCard: StoredChoiceCard = { ...card, submission };
      const recorded: ChoicesDoc = { ...doc, cards: { ...doc.cards, [cardId]: recordedCard }, updatedAt: now };
      const recordedExtra = await stageHooks?.augmentStageOne?.(recorded, recordedCard, submission, now);
      await this.store.writeDocLocked(agentId, recorded, recordedExtra);
      const attempt = this.createAttempt();
      attempt.stageOneNotified = true;
      this.inFlight.set(key, attempt);
      return { kind: "send", key, attempt, card: recordedCard, submission };
    });

    if (prepared.kind === "done") return prepared.view;
    if (prepared.kind === "join") return prepared.attempt.promise;
    // R117 O-01：阶段一事务提交后立即同步通知目标引擎重评估（不等 promoteSent/markFailed/20s 超时窗）。
    if (prepared.attempt.stageOneNotified) this.notifyChanged(agentId);
    if (stageHooks?.onStageOne) {
      try {
        stageHooks.onStageOne(this.submissionView(prepared.card, prepared.submission, "pending"), prepared.attempt.promise);
      } catch { /* 通知失败不影响两阶段发送 */ }
    }
    if (this.disposed) {
      // dispose 发生在阶段一落盘/登记竞态窗口：立即收敛为 sending 投影，不启动发送，不泄漏 attempt。
      const pendingView = this.submissionView(prepared.card, prepared.submission, "pending");
      this.finishAttempt(prepared.key, prepared.attempt, pendingView);
      return pendingView;
    }
    if (prepared.kind === "send") {
      void this.runSendAttempt(prepared.key, prepared.attempt, prepared.card, prepared.submission).catch(() => {});
    } else {
      void this.runRecoveryAttempt(prepared.key, prepared.attempt, agentId, cardId, prepared.submission.messageId, prepared.card, prepared.submission).catch(() => {});
    }
    return prepared.attempt.promise;
  }

  /**
   * R174 r2: atomic multi-card submission with ONE merged host message.
   *  1) single metadata transaction validates EVERY card against the existing choices constraints and records all
   *     submissions delivery:"pending" (or re-arms failed retries in place); any failure aborts the whole batch zero-write;
   *  2) outside the lock exactly one agents.ref.send(mergedText, deterministic messageId, queue);
   *  3) on success one short transaction promotes every card to delivery:"sent" and runs augmentSent (QA consume +
   *     cursor) in that same setMetadata patch; on certain failure one short transaction marks every card
   *     send_failed/sendFailed:true keeping action/selectedIds/note for retry and never calling augmentSent.
   * A single card without text keeps the legacy buildChoiceSubmitMessage text + choiceSubmitMessageId.
   */
  private batchRequestKey(items: readonly ChoiceBatchCardInput[], inputText: string | undefined): string {
    return JSON.stringify({
      v: 2,
      items: items.map(item => ({
        cardId: item.cardId,
        actionId: item.actionId,
        selectedIds: [...item.selectedIds],
        note: typeof item.note === "string" ? item.note : null,
      })),
      text: inputText ?? null,
    });
  }

  /**
   * R174 r3 audit #7: transport already confirmed success but the promotion transaction failed to persist.
   * Retry ONLY the durable promotion (never re-send). If it still fails the in-memory confirmed state stays.
   */
  private async retryConfirmedBatch(agentId: string, state: BatchRuntimeState, hooks?: ChoiceBatchStageHooks): Promise<ChoiceBatchOutcome> {
    if (this.disposed) {
      return {
        ok: false, delivery: "failed", messageId: state.messageId, text: state.text,
        views: state.cards.map((card, index) => this.submissionView(card, state.submissions[index]!, "pending")),
        error: "多选卡片回传等待已取消",
      };
    }
    const promoted = await this.promoteBatchSent(agentId, state.messageId, state.cards, state.submissions, hooks ?? state.hooks);
    if (promoted.delivery === "sent") {
      state.phase = "done";
      if (this.batchRuntimeByAgent.get(agentId) === state) this.batchRuntimeByAgent.delete(agentId);
      this.batchPayloads.delete(state.messageId);
      return { ok: true, delivery: "sent", messageId: state.messageId, text: state.text, views: promoted.views };
    }
    state.phase = "confirmed_pending_persist";
    this.batchRuntimeByAgent.set(agentId, state);
    return {
      ok: false, delivery: (hooks ?? state.hooks)?.deferUncertainFailure === true ? "unknown" : "failed",
      messageId: state.messageId, text: state.text, views: promoted.views,
      error: promoted.error ?? "送达状态落盘重试失败",
    };
  }

  /** R191 r2 唯一在途真相查询：仅当底层 send Promise 尚未 settle 且未被看门狗孤儿化时返回 true。 */
  isBatchMessageInflight(agentId: string, messageId: string): boolean {
    const state = this.batchRuntimeByAgent.get(agentId);
    if (!state || state.messageId !== messageId) return false;
    if (state.orphaned || state.transportSettled) return false;
    return state.phase === "sending" || state.phase === "awaiting_confirmation";
  }

  /** R191 r3 F-REV-R191-R3-02：返回当前在飞卡片批次传输启动时刻，供看门狗与纯图对称判断。 */
  getBatchTransportStartedAt(agentId: string, messageId: string): number | undefined {
    const state = this.batchRuntimeByAgent.get(agentId);
    if (!state || state.messageId !== messageId) return undefined;
    if (state.orphaned || state.transportSettled) return undefined;
    if (state.phase !== "sending" && state.phase !== "awaiting_confirmation") return undefined;
    return state.startedAt;
  }

  /** R191 r2：宿主已确认但落盘未完成态查询，避免协调器对已送达消息发起重复发送或放弃。 */
  isBatchConfirmedPersistPending(agentId: string, messageId: string): boolean {
    const state = this.batchRuntimeByAgent.get(agentId);
    return Boolean(state && state.messageId === messageId && state.phase === "confirmed_pending_persist");
  }

  /** I-8 活性看门狗：底层挂死超 T_max 时把传输标为孤儿并解绑槽位，解锁用户放弃与新发送。 */
  markBatchTransportOrphaned(agentId: string, messageId: string): boolean {
    const state = this.batchRuntimeByAgent.get(agentId);
    if (!state || state.messageId !== messageId) return false;
    if (state.transportSettled) return false;
    state.orphaned = true;
    this.orphanedBatches.add(state);
    if (this.batchRuntimeByAgent.get(agentId) === state) this.batchRuntimeByAgent.delete(agentId);
    return true;
  }

  /** R191 r2：立即重试已确认但未落盘批次的持久化推进（零重发）。 */
  async flushConfirmedBatch(agentId: string, messageId: string): Promise<boolean> {
    const state = this.batchRuntimeByAgent.get(agentId);
    if (!state || state.messageId !== messageId || state.phase !== "confirmed_pending_persist") return false;
    const outcome = await this.retryConfirmedBatch(agentId, state, state.hooks);
    return outcome.delivery === "sent";
  }

  /** R174 r3 audit #6: bounded wait timed out, but the underlying host send resolved late. Converge if still ours. */
  private async reconcileBatchLateSuccess(agentId: string, state: BatchRuntimeState): Promise<void> {
    this.orphanedBatches.delete(state);
    if (this.disposed) return;
    if (state.orphaned) {
      // I-3 > I-2：孤儿传输迟到 resolve，诚实收敛旧账本（标记 lateSettledAfterAbandon）及仍匹配该 messageId 的卡片，
      // 绝不触碰已被后续新提交占用的 batchRuntimeByAgent 或新 messageId。
      await this.promoteBatchSent(agentId, state.messageId, state.cards, state.submissions, state.hooks, { fromOrphan: true });
      this.batchPayloads.delete(state.messageId);
      return;
    }
    if (state.phase !== "sending" && state.phase !== "awaiting_confirmation" && state.phase !== "failed") return;
    // R174 r4 #1: strict ownership double-check BEFORE any mutation/map write/hook invocation.
    //  a) runtime must still point to this exact timed-out attempt (a newer edited attempt supersedes it);
    //  b) every persisted card in the batch must still carry this stale messageId (not re-edited/re-numbered).
    const currentRuntime = this.batchRuntimeByAgent.get(agentId);
    if (!currentRuntime || currentRuntime !== state || currentRuntime.attemptId !== state.attemptId || currentRuntime.messageId !== state.messageId) return;
    let fresh: ChoicesDoc | null;
    try {
      fresh = await this.store.readDoc(agentId);
    } catch {
      return;
    }
    if (!fresh || fresh.archivedAt !== null) return;
    for (const card of state.cards) {
      const persisted = fresh.cards[card.cardId];
      if (!persisted?.submission || persisted.submission.messageId !== state.messageId) return;
    }
    // Re-check runtime after the await: a new attempt may have been staged while we were reading persistence.
    const again = this.batchRuntimeByAgent.get(agentId);
    if (this.disposed || again !== state || (state.phase !== "sending" && state.phase !== "awaiting_confirmation" && state.phase !== "failed")) return;
    state.phase = "confirmed_pending_persist";
    this.batchRuntimeByAgent.set(agentId, state);
    await this.retryConfirmedBatch(agentId, state, state.hooks);
  }

  /** R185 r2: a timed-out image attempt later rejected deterministically; settle honestly as failed (same id can be retried). */
  private async reconcileBatchLateFailure(agentId: string, state: BatchRuntimeState, error: unknown): Promise<void> {
    this.orphanedBatches.delete(state);
    if (this.disposed) return;
    if (state.orphaned) return;
    if (state.phase !== "awaiting_confirmation") return;
    if (this.batchRuntimeByAgent.get(agentId) !== state || this.batchRuntimeByAgent.get(agentId)?.attemptId !== state.attemptId) return;
    if (isUncertainHostSendError(error) || isTransientNetworkSendError(error)) {
      // Still unknown, but the underlying transport is finished: allow a same-identifier retry to resend safely.
      if (this.batchRuntimeByAgent.get(agentId) === state) this.batchRuntimeByAgent.delete(agentId);
      return;
    }
    await this.markBatchFailed(agentId, state.messageId, state.cards, state.submissions, state.hooks);
    if (this.batchRuntimeByAgent.get(agentId) === state) this.batchRuntimeByAgent.delete(agentId);
  }

  /**
   * R174 r3 unified batch transaction state machine (audit #4/#5/#6/#7):
   *  1) single agent-serialized transaction validates EVERY card against fresh input, computes a payload-bound
   *     deterministic messageId (order + cardId/action/selectedIds/note + full text), overwrites any previous
   *     send_failed/delivered-pending record with the latest submission and registers in-memory runtime + attempts;
   *  2) outside the lock exactly one send(mergedText, messageId, queue) with onLateSuccess convergence;
   *  3) success -> promote all cards sent + QA augment atomically; if that write fails the memory state remains
   *     confirmed_pending_persist and a same-payload retry persists only (zero duplicate send);
   *  4) certain failure -> cards send_failed with latest payload retained; late transport success still converges.
   */
  async submitBatch(
    agentId: string,
    items: readonly ChoiceBatchCardInput[],
    text?: string,
    hooks?: ChoiceBatchStageHooks,
  ): Promise<ChoiceBatchOutcome> {
    if (!Array.isArray(items) || items.length === 0) throw new Error("批量提交至少需要一张已填卡片");
    if (new Set(items.map(i => i.cardId)).size !== items.length) throw new Error("批量提交存在重复卡片");
    const inputText = typeof text === "string" ? text : undefined;
    // R185: only the image-bearing direct path passes transient images; R184 no-image callers are untouched.
    const images = Array.isArray(hooks?.images) && hooks.images.length > 0 ? hooks.images : undefined;
    const imagesDigest = images !== undefined && typeof hooks?.imagesDigest === "string" && hooks.imagesDigest.length > 0
      ? hooks.imagesDigest : undefined;
    const fixedMessageId = typeof hooks?.fixedMessageId === "string" && hooks.fixedMessageId.length > 0 ? hooks.fixedMessageId : undefined;
    const requestKey = `${this.batchRequestKey(items, inputText)}${imagesDigest !== undefined ? `\u0000${imagesDigest}` : ""}${fixedMessageId !== undefined ? `\u0000${fixedMessageId}` : ""}`;
    const activeNow = this.batchRuntimeByAgent.get(agentId);
    if (activeNow && !activeNow.orphaned && !activeNow.transportSettled && (activeNow.phase === "sending" || activeNow.phase === "awaiting_confirmation")) {
      const views = activeNow.cards.map((card, index) => this.submissionView(card, activeNow.submissions[index]!, "pending"));
      if (activeNow.requestKey === requestKey) {
        return {
          ok: false, delivery: "unknown", messageId: activeNow.messageId, text: activeNow.text, views,
          error: "上一条带图消息结果待确认；请按同一提交标识查询或重试，不会分配新标识重复发送",
        };
      }
      if (activeNow.phase === "awaiting_confirmation") {
        return {
          ok: false, delivery: "unknown", messageId: activeNow.messageId, text: activeNow.text, views,
          error: "上一条带图消息结果待确认，确认前不会以新标识重发",
        };
      }
    }
    const confirmed = this.batchRuntimeByAgent.get(agentId);
    if (confirmed?.phase === "confirmed_pending_persist") {
      if (confirmed.requestKey === requestKey) return this.retryConfirmedBatch(agentId, confirmed, hooks ?? confirmed.hooks);
      // A previous transport-confirmed batch still needs durable promotion; flush it before accepting newer edits.
      const flushed = await this.retryConfirmedBatch(agentId, confirmed, confirmed.hooks);
      if (flushed.delivery !== "sent") return flushed;
    }
    type DraftEntry = { original: StoredChoiceCard; actionId: string; effectiveSelected: string[]; cleanNote: string };
    type PendingBatch = {
      kind: "pending"; state: BatchRuntimeState;
      attempts: Array<{ key: string; attempt: DeliveryAttempt }>;
    };
    type PreparedBatch = { kind: "sent"; delivery: "sent" | "queued"; messageId: string; text: string; views: ChoiceCardView[] } | PendingBatch;
    const prepared = await this.store.transaction(agentId, async (): Promise<PreparedBatch> => {
      const doc = await this.store.readDocLocked(agentId);
      if (!doc) throw new Error(`会话 ${agentId} 没有多选卡片`);
      if (doc.archivedAt !== null) throw new Error(`会话 ${agentId} 已归档，卡片不可提交`);
      const now = Date.now();
      const activeRuntime = this.batchRuntimeByAgent.get(agentId);
      if (activeRuntime?.phase === "sending") throw new Error("批量提交正在发送中，请稍候");
      let acceptedCount = 0;
      let anyQueued = false;
      for (const item of items) {
        const existing = doc.cards[item.cardId];
        if (!existing?.submission) continue;
        const delivery = choiceDeliveryOf(existing.submission);
        if (delivery === "sent" || delivery === "queued") {
          acceptedCount += 1;
          if (delivery === "queued") anyQueued = true;
        }
      }
      if (acceptedCount > 0 && acceptedCount < items.length) throw new Error("批量中部分卡片已提交，无法合并重复发送");
      if (acceptedCount === items.length) {
        // Whole batch already durably accepted (sent or queued): idempotent zero-write zero-send.
        const views = items.map(item => deriveChoiceCardView(doc.cards[item.cardId]!, now, false));
        const firstSub = doc.cards[items[0]!.cardId]!.submission!;
        const messageId = firstSub.messageId;
        const stored = this.batchPayloads.get(messageId) ?? firstSub.queuedPayloadText;
        const textOut = stored ?? buildChoiceBatchSubmitMessage(items.map(item => ({ card: doc.cards[item.cardId]!, submission: doc.cards[item.cardId]!.submission! })), inputText);
        return { kind: "sent", delivery: anyQueued ? "queued" : "sent", messageId, text: textOut, views };
      }
      const drafts: DraftEntry[] = [];
      for (const item of items) {
        const original = doc.cards[item.cardId];
        if (!original) throw new Error(`卡片 ${item.cardId} 不存在`);
        if (original.submission && choiceDeliveryOf(original.submission) === "sent") throw new Error(`卡片 ${item.cardId} 已完成提交`);
        if (original.resolved != null) throw new Error(`卡片 ${item.cardId} 已撤回，不可提交`);
        if (!(original.expiresAt > now)) throw new Error(`卡片 ${item.cardId} 已过期，不可提交`);
        const action = original.actions.find(a => a.id === item.actionId);
        if (!action) throw new Error(`动作 ${item.actionId} 不存在于卡片 ${item.cardId}`);
        const itemIds = new Set(original.items.map(i => i.id));
        for (const id of item.selectedIds) {
          if (!itemIds.has(id)) throw new Error(`所选条目 ${id} 不存在于卡片 ${item.cardId}`);
        }
        const mode = original.mode ?? "multi";
        const cleanNote = typeof item.note === "string" ? item.note.trim().slice(0, MAX_NOTE_LENGTH) : "";
        const submits = actionSubmitsSelections(action);
        if (mode === "single" && item.selectedIds.length > 1) throw new Error(`单选卡片 ${item.cardId} 最多只能选择 1 项`);
        if (mode === "text") {
          if (submits && (original.noteRequired ?? true) && cleanNote.length === 0) {
            throw new Error(`文本回答不能为空，请输入回答或选择推荐答案后再提交`);
          }
        } else if (submits && item.selectedIds.length === 0) {
          throw new Error(`动作 ${item.actionId} 需要至少勾选一项后再提交`);
        }
        const effectiveSelected = mode === "text" || !submits ? [] : [...item.selectedIds];
        drafts.push({ original, actionId: item.actionId, effectiveSelected, cleanNote });
      }
      const normalizedEntries = drafts.map(draft => ({
        cardId: draft.original.cardId, actionId: draft.actionId, selectedIds: draft.effectiveSelected, ...(draft.cleanNote.length > 0 ? { note: draft.cleanNote } : {}),
      }));
      const hasText = typeof inputText === "string" && inputText.trim().length > 0;
      const priorOnly = items.length === 1 ? doc.cards[items[0]!.cardId]?.submission : undefined;
      let retryIdentity: { messageId: string; submittedAt: number };
      if (fixedMessageId !== undefined) {
        // R185 r2: client submissionId owns the host idempotency key for the whole life of this submission,
        // including cold restarts. Persisted submittedAt is reused when the same key is still on the cards.
        const priorAt = priorOnly?.messageId === fixedMessageId
          ? priorOnly.submittedAt
          : drafts.map(draft => draft.original.submission).find(prior => prior?.messageId === fixedMessageId)?.submittedAt;
        retryIdentity = { messageId: fixedMessageId, submittedAt: this.rememberAttemptTimestamp(fixedMessageId, priorAt ?? now) };
      } else if (items.length === 1 && !hasText && priorOnly && choiceDeliveryOf(priorOnly) !== "sent") {
        const draft = drafts[0]!;
        const priorNote = typeof priorOnly.note === "string" ? priorOnly.note.trim() : "";
        const imageBaseId = imagesDigest !== undefined
          ? choiceBatchSubmitMessageId(agentId, normalizedEntries, inputText, undefined, { imagesDigest })
          : undefined;
        const sameImageSet = imageBaseId === undefined
          || priorOnly.messageId === imageBaseId || priorOnly.messageId.startsWith(`${imageBaseId}-r-`);
        const sameAsPrior = priorOnly.action === draft.actionId
          && priorOnly.selectedIds.length === draft.effectiveSelected.length
          && priorOnly.selectedIds.every((id, index) => id === draft.effectiveSelected[index])
          && priorNote === draft.cleanNote
          && sameImageSet;
        if (sameAsPrior) {
          retryIdentity = { messageId: priorOnly.messageId, submittedAt: this.rememberAttemptTimestamp(priorOnly.messageId, priorOnly.submittedAt) };
        } else {
          const baseId = choiceBatchSubmitMessageId(agentId, normalizedEntries, inputText, undefined, {
            forcePayloadKey: true, ...(imagesDigest !== undefined ? { imagesDigest } : {}),
          });
          const persisted = priorOnly.messageId === baseId || priorOnly.messageId.startsWith(`${baseId}-r-`)
            ? { messageId: priorOnly.messageId, submittedAt: priorOnly.submittedAt }
            : undefined;
          retryIdentity = this.resolveAttemptIdentity(baseId, persisted, now, true);
        }
      } else {
        const baseId = choiceBatchSubmitMessageId(agentId, normalizedEntries, inputText, hooks?.followTopicId,
          imagesDigest !== undefined ? { imagesDigest } : undefined);
        const priorSubs = drafts.map(draft => draft.original.submission);
        const hasPriorSubmission = priorSubs.some(prior => prior !== null);
        let persisted: { messageId: string; submittedAt: number } | undefined;
        if (priorSubs.length === drafts.length && priorSubs.every((prior): prior is ChoiceSubmission => Boolean(prior) && choiceDeliveryOf(prior!) !== "sent")) {
          const first = priorSubs[0]!;
          const allSameAttempt = priorSubs.every(prior => prior!.messageId === first.messageId && prior!.submittedAt === first.submittedAt);
          if (allSameAttempt && (first.messageId === baseId || first.messageId.startsWith(`${baseId}-r-`))) {
            persisted = { messageId: first.messageId, submittedAt: first.submittedAt };
          }
        }
        retryIdentity = this.resolveAttemptIdentity(baseId, persisted, now, hasPriorSubmission);
      }
      const messageId = retryIdentity.messageId;
      const attemptSubmittedAt = retryIdentity.submittedAt;
      const cards: Record<string, StoredChoiceCard> = { ...doc.cards };
      const recordedCards: StoredChoiceCard[] = [];
      const submissions: ChoiceSubmission[] = [];
      for (const draft of drafts) {
        const submission: ChoiceSubmission = {
          action: draft.actionId,
          selectedIds: [...draft.effectiveSelected],
          ...(draft.cleanNote.length > 0 ? { note: draft.cleanNote } : {}),
          messageId,
          submittedAt: attemptSubmittedAt,
          delivery: "pending",
          sendFailed: false,
        };
        // Latest edit always overwrites any previous send_failed or orphan delivery:pending record.
        const recordedCard: StoredChoiceCard = { ...draft.original, submission };
        cards[recordedCard.cardId] = recordedCard;
        recordedCards.push(recordedCard);
        submissions.push(submission);
      }
      const recordedDoc: ChoicesDoc = { ...doc, cards, updatedAt: Math.max(now, doc.updatedAt + 1) };
      const mergedText = buildChoiceBatchSubmitMessage(recordedCards.map((card, index) => ({ card, submission: submissions[index]! })), inputText);
      if (this.batchPayloads.size >= 64 && !this.batchPayloads.has(messageId)) {
        const oldest = this.batchPayloads.keys().next().value as string | undefined;
        if (oldest !== undefined) this.batchPayloads.delete(oldest);
      }
      this.batchPayloads.set(messageId, mergedText);
      const extra = await hooks?.augmentStageOne?.(recordedDoc, recordedCards, submissions, now);
      await this.store.writeDocLocked(agentId, recordedDoc, extra);
      const attempts: Array<{ key: string; attempt: DeliveryAttempt }> = [];
      for (const recordedCard of recordedCards) {
        const key = this.attemptKey(agentId, recordedCard.cardId);
        if (this.inFlight.has(key)) continue;
        const attempt = this.createAttempt();
        this.inFlight.set(key, attempt);
        attempts.push({ key, attempt });
      }
      // S-REV-R191-R3-01：提取局部 images 传给单次 sendOutsideLock，不把最高 12 MiB base64 留在 BatchRuntimeState.hooks 闭包上。
      const sanitizedHooks: ChoiceBatchStageHooks | undefined = hooks ? { ...hooks, images: undefined } : undefined;
      const state: BatchRuntimeState = {
        agentId, attemptId: `batch-${++this.batchAttemptSeq}-${now}`, messageId, requestKey, text: mergedText,
        cards: recordedCards, submissions, hooks: sanitizedHooks, phase: "sending",
        startedAt: this.nowFn(),
        transportSettled: false, orphaned: false,
      };
      this.batchRuntimeByAgent.set(agentId, state);
      return { kind: "pending", state, attempts };
    });
    if (prepared.kind === "sent") {
      return { ok: true, delivery: "sent", messageId: prepared.messageId, text: prepared.text, views: prepared.views, idempotent: true };
    }
    const { state, attempts } = prepared;
    let finalViews: ChoiceCardView[] = state.cards.map((card, index) => this.submissionView(card, state.submissions[index]!, "pending"));
    const onTransportSettled = () => {
      state.transportSettled = true;
    };
    const onLateSuccess = () => {
      state.transportSettled = true;
      void this.reconcileBatchLateSuccess(agentId, state).catch(() => {});
    };
    const onLateFailure = (lateError: unknown) => {
      state.transportSettled = true;
      void this.reconcileBatchLateFailure(agentId, state, lateError).catch(() => {});
    };
    try {
      let sendError: unknown = undefined;
      try {
        await this.sendOutsideLock(agentId, state.text, state.messageId, undefined, onLateSuccess, images, onLateFailure, onTransportSettled);
      } catch (error) {
        sendError = error;
      }
      if (sendError !== undefined) {
        let treatAsDelivered = false;
        const uncertainSend = isUncertainHostSendError(sendError) || isTransientNetworkSendError(sendError);
        if (uncertainSend) {
          const probe = await this.probeHostDelivery(agentId, state.messageId).catch(() => ({ status: "unknown" as const, reason: "probe_failed" as const, error: sendError }));
          if (probe.status === "delivered" || probe.status === "queued") treatAsDelivered = true;
        }
        if (!treatAsDelivered) {
          if (hooks?.deferUncertainFailure === true && uncertainSend) {
            // R185 r2: timeout/disconnect is NOT a failure. Keep cards in their honest pending projection and
            // the runtime as the ownership marker; a late host resolve continues through reconcileBatchLateSuccess
            // with the same messageId. Only a later deterministic rejection may ever mark failed.
            const locallyTimedOut = (sendError as { code?: unknown })?.code === "CHOICE_SEND_TIMEOUT";
            if (locallyTimedOut) {
              state.phase = "awaiting_confirmation";
              if (this.batchRuntimeByAgent.get(agentId) === state) this.batchRuntimeByAgent.set(agentId, state);
            } else if (this.batchRuntimeByAgent.get(agentId) === state) {
              // Transport already rejected (disconnect/outcome_unknown): no late callback will arrive. Drop only
              // the live marker; cards stay persisted pending and a same-identifier retry restages/sends the same id.
              this.batchRuntimeByAgent.delete(agentId);
            }
            return {
              ok: false, delivery: "unknown", messageId: state.messageId, text: state.text, views: finalViews,
              error: "发送结果待确认；请按同一提交重试，不会分配新标识重复发送",
            };
          }
          if (!this.disposed) this.warnSendFailure(agentId, items[0]!.cardId, sendError);
          const failed = await this.markBatchFailed(agentId, state.messageId, state.cards, state.submissions, hooks ?? state.hooks);
          finalViews = failed.views;
          if (state.phase === "sending") {
            state.phase = "failed";
            // Keep the failed runtime as the ownership marker for this attempt. A late transport success may
            // converge only while this exact runtime is still current; a new edited attempt replaces it.
            if (this.batchRuntimeByAgent.get(agentId) === state) this.batchRuntimeByAgent.set(agentId, state);
          }
          return {
            ok: false, delivery: "failed", messageId: state.messageId, text: state.text, views: failed.views,
            error: sendError instanceof Error ? sendError.message : String(sendError),
          };
        }
      }
      if (this.disposed) {
        const views = state.cards.map((card, index) => this.submissionView(card, state.submissions[index]!, "pending"));
        finalViews = views;
        if (state.phase === "sending") {
          state.phase = "failed";
          if (this.batchRuntimeByAgent.get(agentId) === state) this.batchRuntimeByAgent.delete(agentId);
        }
        return { ok: false, delivery: "failed", messageId: state.messageId, text: state.text, views, error: "多选卡片回传等待已取消" };
      }
      // Transport already confirmed success: from this point failures are persist-only, never resend candidates.
      state.phase = "confirmed_pending_persist";
      if (!this.batchRuntimeByAgent.has(agentId) || this.batchRuntimeByAgent.get(agentId) === state) this.batchRuntimeByAgent.set(agentId, state);
      const promoted = await this.promoteBatchSent(agentId, state.messageId, state.cards, state.submissions, hooks ?? state.hooks);
      finalViews = promoted.views;
      if (promoted.delivery === "sent") {
        state.phase = "done";
        if (this.batchRuntimeByAgent.get(agentId) === state) this.batchRuntimeByAgent.delete(agentId);
        this.batchPayloads.delete(state.messageId);
        return { ok: true, delivery: "sent", messageId: state.messageId, text: state.text, views: promoted.views };
      }
      state.phase = "confirmed_pending_persist";
      this.batchRuntimeByAgent.set(agentId, state);
      return {
        ok: false, delivery: hooks?.deferUncertainFailure === true ? "unknown" : "failed",
        messageId: state.messageId, text: state.text, views: promoted.views,
        error: promoted.error ?? "送达状态落盘失败，已保留待重试保存",
      };
    } finally {
      for (const { key, attempt } of attempts) {
        const cardId = key.slice(key.indexOf("\u0000") + 1);
        const view = finalViews.find(v => v.cardId === cardId);
        if (view) this.finishAttempt(key, attempt, view);
      }
    }
  }

  /**
   * R184 production batch submission: one metadata transaction validates the whole batch, persists every card as
   * submitted with delivery:"queued" (exact messageId, submittedAt, queuedPayloadText, watermark snapshot) and writes
   * the QA + durable outbox patch returned by augmentStageOne. NO host send is awaited or started here: the RPC caller
   * wakes the per-agent FIFO worker immediately after local persistence returns.
   *
   * The legacy `submitBatch` above remains the direct synchronous transport API for old callers/tests; production
   * QA `submit_batch` routes exclusively through this queued method.
   */
  async enqueueBatch(
    agentId: string,
    items: readonly ChoiceBatchCardInput[],
    text?: string,
    hooks?: ChoiceBatchStageHooks,
  ): Promise<ChoiceQueuedBatchOutcome> {
    if (!Array.isArray(items) || items.length === 0) throw new Error("批量提交至少需要一张已填卡片");
    if (new Set(items.map(i => i.cardId)).size !== items.length) throw new Error("批量提交存在重复卡片");
    const inputText = typeof text === "string" ? text : undefined;
    type DraftEntry = { original: StoredChoiceCard; actionId: string; effectiveSelected: string[]; cleanNote: string };
    const prepared = await this.store.transaction(agentId, async (): Promise<{ outcome: ChoiceQueuedBatchOutcome }> => {
      const snapshot = await this.store.readSnapshotLocked(agentId);
      const snapshotContext: ChoiceBatchSnapshotContext = { metadata: snapshot.metadata, agent: snapshot.agent };
      // R203: live target guard + QA capture from the same transaction snapshot (before any validation/write).
      await hooks?.onSnapshot?.(snapshotContext);
      const doc = snapshot.doc;
      if (!doc) throw new Error(`会话 ${agentId} 没有多选卡片`);
      if (doc.archivedAt !== null) throw new Error(`会话 ${agentId} 已归档，卡片不可提交`);
      const now = Date.now();
      let acceptedCount = 0;
      let anyQueued = false;
      for (const item of items) {
        const existing = doc.cards[item.cardId];
        if (!existing?.submission) continue;
        const delivery = choiceDeliveryOf(existing.submission);
        if (delivery === "sent" || delivery === "queued") {
          acceptedCount += 1;
          if (delivery === "queued") anyQueued = true;
        }
      }
      if (acceptedCount > 0 && acceptedCount < items.length) throw new Error("批量中部分卡片已提交，无法合并重复发送");
      if (acceptedCount === items.length) {
        // Whole batch already durably accepted (queued or sent): idempotent zero-write zero-new-job.
        const firstCard = doc.cards[items[0]!.cardId]!;
        const firstSub = firstCard.submission!;
        const views = items.map(item => deriveChoiceCardView(doc.cards[item.cardId]!, now, false));
        const textOut = firstSub.queuedPayloadText
          ?? buildChoiceBatchSubmitMessage(items.map(item => ({ card: doc.cards[item.cardId]!, submission: doc.cards[item.cardId]!.submission! })), inputText);
        return { outcome: { ok: true, delivery: anyQueued ? "queued" : "sent", messageId: firstSub.messageId, text: textOut, views, idempotent: true } };
      }
      const drafts: DraftEntry[] = [];
      for (const item of items) {
        const original = doc.cards[item.cardId];
        if (!original) throw new Error(`卡片 ${item.cardId} 不存在`);
        if (original.submission) {
          const delivery = choiceDeliveryOf(original.submission);
          if (delivery === "sent" || delivery === "queued") throw new Error(`卡片 ${item.cardId} 已完成提交`);
          // R184 upgrade compatibility: a persisted legacy delivery:"pending" with no live in-process attempt is an
          // orphan from a previous process. Allow the user's fresh edited submission to supersede it deterministically;
          // a genuinely live legacy send still rejects as BUSY.
          if (delivery === "pending" && this.inFlight.has(this.attemptKey(agentId, original.cardId))) {
            throw new Error(`卡片 ${item.cardId} 正在发送中`);
          }
        }
        if (original.resolved != null) throw new Error(`卡片 ${item.cardId} 已撤回，不可提交`);
        if (!(original.expiresAt > now)) throw new Error(`卡片 ${item.cardId} 已过期，不可提交`);
        const action = original.actions.find(a => a.id === item.actionId);
        if (!action) throw new Error(`动作 ${item.actionId} 不存在于卡片 ${item.cardId}`);
        const itemIds = new Set(original.items.map(i => i.id));
        for (const id of item.selectedIds) {
          if (!itemIds.has(id)) throw new Error(`所选条目 ${id} 不存在于卡片 ${item.cardId}`);
        }
        const mode = original.mode ?? "multi";
        const cleanNote = typeof item.note === "string" ? item.note.trim().slice(0, MAX_NOTE_LENGTH) : "";
        const submits = actionSubmitsSelections(action);
        if (mode === "single" && item.selectedIds.length > 1) throw new Error(`单选卡片 ${item.cardId} 最多只能选择 1 项`);
        if (mode === "text") {
          if (submits && (original.noteRequired ?? true) && cleanNote.length === 0) {
            throw new Error(`文本回答不能为空，请输入回答或选择推荐答案后再提交`);
          }
        } else if (submits && item.selectedIds.length === 0) {
          throw new Error(`动作 ${item.actionId} 需要至少勾选一项后再提交`);
        }
        const effectiveSelected = mode === "text" || !submits ? [] : [...item.selectedIds];
        drafts.push({ original, actionId: item.actionId, effectiveSelected, cleanNote });
      }
      const normalizedEntries = drafts.map(draft => ({
        cardId: draft.original.cardId, actionId: draft.actionId, selectedIds: draft.effectiveSelected,
        ...(draft.cleanNote.length > 0 ? { note: draft.cleanNote } : {}),
      }));
      const hasText = typeof inputText === "string" && inputText.trim().length > 0;
      const priorOnly = items.length === 1 ? doc.cards[items[0]!.cardId]?.submission : undefined;
      let retryIdentity: { messageId: string; submittedAt: number };
      if (items.length === 1 && !hasText && priorOnly && choiceDeliveryOf(priorOnly) !== "sent") {
        const draft = drafts[0]!;
        const priorNote = typeof priorOnly.note === "string" ? priorOnly.note.trim() : "";
        const sameAsPrior = priorOnly.action === draft.actionId
          && priorOnly.selectedIds.length === draft.effectiveSelected.length
          && priorOnly.selectedIds.every((id, index) => id === draft.effectiveSelected[index])
          && priorNote === draft.cleanNote;
        if (sameAsPrior) {
          retryIdentity = { messageId: priorOnly.messageId, submittedAt: this.rememberAttemptTimestamp(priorOnly.messageId, priorOnly.submittedAt) };
        } else {
          const baseId = choiceBatchSubmitMessageId(agentId, normalizedEntries, inputText, undefined, { forcePayloadKey: true });
          const persisted = priorOnly.messageId === baseId || priorOnly.messageId.startsWith(`${baseId}-r-`)
            ? { messageId: priorOnly.messageId, submittedAt: priorOnly.submittedAt }
            : undefined;
          retryIdentity = this.resolveAttemptIdentity(baseId, persisted, now, true);
        }
      } else {
        const followTopicId = hooks?.followTopicId ?? await hooks?.resolveFollowTopicId?.(snapshotContext);
        const baseId = choiceBatchSubmitMessageId(agentId, normalizedEntries, inputText, followTopicId);
        const priorSubs = drafts.map(draft => draft.original.submission);
        const hasPriorSubmission = priorSubs.some(prior => prior !== null);
        let persisted: { messageId: string; submittedAt: number } | undefined;
        if (priorSubs.length === drafts.length && priorSubs.every((prior): prior is ChoiceSubmission => Boolean(prior) && choiceDeliveryOf(prior!) !== "sent")) {
          const first = priorSubs[0]!;
          const allSameAttempt = priorSubs.every(prior => prior!.messageId === first.messageId && prior!.submittedAt === first.submittedAt);
          if (allSameAttempt && (first.messageId === baseId || first.messageId.startsWith(`${baseId}-r-`))) {
            persisted = { messageId: first.messageId, submittedAt: first.submittedAt };
          }
        }
        retryIdentity = this.resolveAttemptIdentity(baseId, persisted, now, hasPriorSubmission);
      }
      const messageId = retryIdentity.messageId;
      const attemptSubmittedAt = retryIdentity.submittedAt;
      const baseSubmissions: ChoiceSubmission[] = drafts.map(draft => ({
        action: draft.actionId,
        selectedIds: [...draft.effectiveSelected],
        ...(draft.cleanNote.length > 0 ? { note: draft.cleanNote } : {}),
        messageId,
        submittedAt: attemptSubmittedAt,
        delivery: "queued" as const,
        sendFailed: false,
      }));
      const preliminaryCards = drafts.map((draft, index) => ({ ...draft.original, submission: baseSubmissions[index]! }));
      const mergedText = buildChoiceBatchSubmitMessage(
        preliminaryCards.map((card, index) => ({ card, submission: baseSubmissions[index]! })),
        inputText,
      );
      // queuedPayloadText + watermark snapshot are durable BEFORE any host I/O. The QA stage-one hook fills the
      // snapshot in-place on these same submission objects (part of recordedDoc) before the single metadata write.
      const submissions: ChoiceSubmission[] = baseSubmissions.map(submission => ({
        ...submission, queuedPayloadText: mergedText, queuedWatermarkSnapshot: [],
      }));
      const cards: Record<string, StoredChoiceCard> = { ...doc.cards };
      const recordedCards: StoredChoiceCard[] = [];
      for (let index = 0; index < drafts.length; index += 1) {
        const recordedCard: StoredChoiceCard = { ...drafts[index]!.original, submission: submissions[index]! };
        cards[recordedCard.cardId] = recordedCard;
        recordedCards.push(recordedCard);
      }
      const recordedDoc: ChoicesDoc = { ...doc, cards, updatedAt: Math.max(now, doc.updatedAt + 1) };
      const extra = await hooks?.augmentStageOne?.(recordedDoc, recordedCards, submissions, now, snapshotContext);
      // Recorded cards share submission object references, so hook-filled snapshots are validated and persisted atomically.
      choicesDocSchema.parse(recordedDoc);
      await this.store.writeDocLocked(agentId, recordedDoc, extra);
      return {
        outcome: {
          ok: true, delivery: "queued", messageId, text: mergedText,
          views: recordedCards.map((card, index) => this.submissionView(card, submissions[index]!, "queued", now)),
        },
      };
    });
    return prepared.outcome;
  }

  private async promoteBatchSent(
    agentId: string,
    messageId: string,
    fallbackCards: StoredChoiceCard[],
    fallbackSubmissions: ChoiceSubmission[],
    hooks?: ChoiceBatchStageHooks,
    meta?: { fromOrphan?: boolean },
  ): Promise<{ delivery: "sent" | "failed"; views: ChoiceCardView[]; error?: string }> {
    try {
      const outcome = await this.store.transaction(agentId, async () => {
        const fresh = await this.store.readDocLocked(agentId);
        const now = Date.now();
        if (!fresh) {
          return {
            delivery: "sent" as const, changed: false,
            views: fallbackCards.map((card, index) => this.submissionView(card, fallbackSubmissions[index]!, "sent", now)),
          };
        }
        const nextCards: Record<string, StoredChoiceCard> = { ...fresh.cards };
        const sentCards: StoredChoiceCard[] = [];
        const sentSubs: ChoiceSubmission[] = [];
        const matchedCards: StoredChoiceCard[] = [];
        let changed = false;
        let matched = 0;
        for (let i = 0; i < fallbackCards.length; i += 1) {
          const cardId = fallbackCards[i]!.cardId;
          const freshCard = fresh.cards[cardId];
          if (!freshCard) {
            sentCards.push(fallbackCards[i]!);
            sentSubs.push(fallbackSubmissions[i]!);
            continue;
          }
          const current = freshCard.submission;
          if (!current || current.messageId !== messageId) {
            sentCards.push(freshCard);
            sentSubs.push(current ?? fallbackSubmissions[i]!);
            continue;
          }
          matched += 1;
          if (choiceDeliveryOf(current) === "sent") {
            sentCards.push(freshCard);
            sentSubs.push(current);
            matchedCards.push(freshCard);
            continue;
          }
          const sentCard: StoredChoiceCard = { ...freshCard, submission: { ...current, delivery: "sent", sendFailed: false } };
          nextCards[cardId] = sentCard;
          sentCards.push(sentCard);
          sentSubs.push(sentCard.submission!);
          matchedCards.push(sentCard);
          changed = true;
        }
        const next: ChoicesDoc = { ...fresh, cards: nextCards, updatedAt: changed ? Math.max(now, fresh.updatedAt + 1) : fresh.updatedAt };
        // R174 r4 #1 defense-in-depth: QA hooks belong ONLY to a batch whose every card still matches this
        // exact messageId. I-3 > I-2 orphan exception: an orphaned transport resolving late may still honestly
        // mark its own ledger record sent (+ lateSettledAfterAbandon) while touching ONLY still-matching cards.
        const extra = (matched === fallbackCards.length || meta?.fromOrphan === true)
          ? await hooks?.augmentSent?.(next, meta?.fromOrphan === true ? matchedCards : sentCards, sentSubs, now, meta)
          : undefined;
        if (changed || extra !== undefined) await this.store.writeDocLocked(agentId, next, extra);
        for (let i = 0; i < sentCards.length; i += 1) {
          if (nextCards[sentCards[i]!.cardId] && changed) this.notifyDelivery(agentId, sentCards[i]!.cardId, "sent");
        }
        return {
          delivery: "sent" as const, changed,
          views: sentCards.map(card => deriveChoiceCardView(card, now, next.archivedAt !== null)),
        };
      });
      if (outcome.changed) this.notifyChanged(agentId);
      return { delivery: "sent", views: outcome.views };
    } catch (error) {
      if (!this.disposed) this.warnStateWriteFailure(agentId, fallbackCards[0]?.cardId ?? "batch", error);
      return {
        delivery: "failed",
        views: fallbackCards.map((card, index) => this.submissionView(card, fallbackSubmissions[index]!, "pending")),
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  private async markBatchFailed(
    agentId: string,
    messageId: string,
    fallbackCards: StoredChoiceCard[],
    fallbackSubmissions: ChoiceSubmission[],
    hooks?: ChoiceBatchStageHooks,
  ): Promise<{ delivery: "failed"; views: ChoiceCardView[] }> {
    try {
      const outcome = await this.store.transaction(agentId, async () => {
        const fresh = await this.store.readDocLocked(agentId);
        const now = Date.now();
        if (!fresh) {
          return {
            changed: false,
            views: fallbackCards.map((card, index) => this.submissionView(card, fallbackSubmissions[index]!, "failed", now)),
          };
        }
        const nextCards: Record<string, StoredChoiceCard> = { ...fresh.cards };
        const failedCards: StoredChoiceCard[] = [];
        let changed = false;
        for (let i = 0; i < fallbackCards.length; i += 1) {
          const cardId = fallbackCards[i]!.cardId;
          const freshCard = fresh.cards[cardId];
          if (!freshCard) {
            failedCards.push({ ...fallbackCards[i]!, submission: { ...fallbackSubmissions[i]!, delivery: "failed", sendFailed: true } });
            continue;
          }
          const current = freshCard.submission;
          if (!current || current.messageId !== messageId) {
            failedCards.push(freshCard);
            continue;
          }
          const delivery = choiceDeliveryOf(current);
          if (delivery === "sent" || delivery === "failed") {
            failedCards.push(freshCard);
            continue;
          }
          const failedCard: StoredChoiceCard = { ...freshCard, submission: { ...current, delivery: "failed", sendFailed: true } };
          nextCards[cardId] = failedCard;
          failedCards.push(failedCard);
          changed = true;
        }
        const next: ChoicesDoc = { ...fresh, cards: nextCards, updatedAt: changed ? Math.max(now, fresh.updatedAt + 1) : fresh.updatedAt };
        const extra = changed ? await hooks?.augmentFailed?.(next, failedCards, fallbackSubmissions, now) : undefined;
        if (changed || extra !== undefined) await this.store.writeDocLocked(agentId, next, extra);
        if (changed) {
          for (const card of failedCards) {
            if (nextCards[card.cardId]?.submission?.messageId === messageId) this.notifyDelivery(agentId, card.cardId, "failed");
          }
        }
        const at = Date.now();
        return { changed, views: failedCards.map(card => deriveChoiceCardView(card, at, next.archivedAt !== null)) };
      });
      if (outcome.changed) this.notifyChanged(agentId);
      return { delivery: "failed", views: outcome.views };
    } catch (error) {
      if (!this.disposed) this.warnStateWriteFailure(agentId, fallbackCards[0]?.cardId ?? "batch", error);
      const now = Date.now();
      return {
        delivery: "failed",
        views: fallbackCards.map((card, index) => this.submissionView(card, fallbackSubmissions[index]!, "failed", now)),
      };
    }
  }

  private async runSendAttempt(key: string, attempt: DeliveryAttempt, card: StoredChoiceCard, submission: ChoiceSubmission): Promise<void> {
    const agentId = key.split("\u0000")[0]!;
    const cardId = key.split("\u0000")[1]!;
    let finalView = this.submissionView(card, submission, "pending");
    try {
      finalView = await this.deliverAndFinalize(agentId, cardId, card, submission, attempt);
    } catch (error) {
      if (!this.disposed) this.warnSendFailure(agentId, cardId, error);
      finalView = this.submissionView(card, submission, "pending");
    } finally {
      this.finishAttempt(key, attempt, finalView);
    }
  }

  /**
   * 恢复 pending 卡 / R117 failed 重试前核对：统一严格时间线+队列核对 →
   * 已送达或宿主队列已持有补记 sent（零重投）/ 确认 absent 同号重投 / 不明转 failed 可重试（不盲目重发）；
   * 仅旧失败重试遇到核对通道本身不可用（历史 R110 兼容）时允许同号幂等重发；dispose 时安全留在 pending。
   */
  private async runRecoveryAttempt(
    key: string,
    attempt: DeliveryAttempt,
    agentId: string,
    cardId: string,
    expectedMessageId: string,
    fallbackCard: StoredChoiceCard,
    fallbackSubmission: ChoiceSubmission,
  ): Promise<void> {
    let finalView = this.submissionView(fallbackCard, fallbackSubmission, "pending");
    try {
      if (this.disposed) return;
      let doc: ChoicesDoc | null;
      try {
        doc = await this.store.readDoc(agentId);
      } catch (error) {
        if (this.disposed) return;
        this.warnRecoveryFailure(agentId, cardId, error);
        const failed = await this.markFailed(agentId, cardId, expectedMessageId, fallbackCard, fallbackSubmission);
        if (failed.changed && !attempt.stageOneNotified) this.notifyChanged(agentId);
        finalView = failed.view;
        return;
      }
      const freshCard = doc?.cards[cardId];
      const freshSubmission = freshCard?.submission;
      if (!doc || doc.archivedAt !== null || !freshCard || !freshSubmission || freshSubmission.messageId !== expectedMessageId) {
        finalView = freshCard ? deriveChoiceCardView(freshCard, Date.now(), doc?.archivedAt !== null) : finalView;
        return;
      }
      if (choiceDeliveryOf(freshSubmission) !== "pending") {
        finalView = deriveChoiceCardView(freshCard, Date.now(), false);
        return;
      }
      const probe = await this.probeHostDelivery(agentId, expectedMessageId, attempt.controller.signal);
      if (this.disposed) return;
      if (probe.status === "delivered" || probe.status === "queued") {
        const promoted = await this.promoteSent(agentId, cardId, expectedMessageId, freshCard, freshSubmission, { suppressNotify: attempt.stageOneNotified });
        finalView = promoted.view;
        return;
      }
      if (probe.status === "absent") {
        finalView = await this.deliverAndFinalize(agentId, cardId, freshCard, freshSubmission, attempt);
        return;
      }
      // R117 M-01：失败重试在时间线核对通道本身瞬时不可用（reason=unavailable，兼容 R110 既有测试/旧宿主）时，按原需求保持
      // 「同 messageId 幂等重发」兼容（宿主同号同指纹会自动去重）；rejected/无 turnId/畸形证据一律禁止重发。
      const transientLookupFailure = probe.status === "unknown"
        && probe.reason === "unavailable";
      if (attempt.retryFromFailed && transientLookupFailure) {
        finalView = await this.deliverAndFinalize(agentId, cardId, freshCard, freshSubmission, attempt);
        return;
      }
      if (probe.status === "unknown") {
        // R221 R1 MF-03: all unknown probe reasons keep durable pending and surface the reason;
        // only legacy failed retry + transient unavailable was already retried above.
        this.warnUnknownPending(agentId, cardId, probe.reason ?? "unknown", probe.error);
        finalView = deriveChoiceCardView(freshCard, Date.now(), false);
        return;
      }
      // All probe outcomes are handled above (delivered/queued/absent/unknown); no fall-through failure.
    } catch (error) {
      if (!this.disposed) {
        this.warnRecoveryFailure(agentId, cardId, error);
        const failed = await this.markFailed(agentId, cardId, expectedMessageId, fallbackCard, fallbackSubmission);
        if (failed.changed && !attempt.stageOneNotified) this.notifyChanged(agentId);
        finalView = failed.view;
      }
    } finally {
      this.finishAttempt(key, attempt, finalView);
    }
  }

  /** 按需核对单个卡（允许与 submit 在途合并；同一卡并发只登记一个 attempt）。 */
  private recoverPendingCard(agentId: string, cardId: string, expectedMessageId: string, card: StoredChoiceCard, submission: ChoiceSubmission): Promise<ChoiceCardView> {
    const key = this.attemptKey(agentId, cardId);
    const existing = this.inFlight.get(key);
    if (existing) return existing.promise;
    const pendingView = this.submissionView(card, submission, "pending");
    if (this.disposed) return Promise.resolve(pendingView);
    // R174 r3 audit #7: transport already confirmed this batch; recovery may ONLY retry durable promotion, never resend.
    const confirmed = this.batchRuntimeByAgent.get(agentId);
    if (confirmed?.phase === "confirmed_pending_persist" && confirmed.messageId === expectedMessageId) {
      const attempt = this.createAttempt();
      this.inFlight.set(key, attempt);
      void this.retryConfirmedBatch(agentId, confirmed, confirmed.hooks)
        .then(outcome => {
          const view = outcome.views.find(v => v.cardId === cardId) ?? pendingView;
          this.finishAttempt(key, attempt, view);
        })
        .catch(() => { this.finishAttempt(key, attempt, pendingView); });
      return attempt.promise;
    }
    const attempt = this.createAttempt();
    this.inFlight.set(key, attempt);
    void this.runRecoveryAttempt(key, attempt, agentId, cardId, expectedMessageId, card, submission).catch(() => {});
    return attempt.promise;
  }

  /** 扫描/按需恢复某会话的全部 pending 卡；已归档会话保持安全 pending，不改写归档事实。 */
  async recoverAgent(agentId: string): Promise<void> {
    if (this.disposed) return;
    let doc: ChoicesDoc | null;
    try {
      doc = await this.store.readDoc(agentId);
    } catch (error) {
      if (!this.disposed) {
        if (this.warnBounded(this.recoveryWarned, `${agentId}:*:scan`, RECOVERY_WARN_MAX_KEYS)) {
          console.warn(`[session-workbench] 多选卡片待发记录扫描读取失败（保留待核对）：${sanitizeText(error)}`);
        }
      }
      return;
    }
    if (!doc || doc.archivedAt !== null) return;
    // R174 r3 audit #7: transport-confirmed but persistence-failed batch: recover by persisting only, never resending.
    const confirmed = this.batchRuntimeByAgent.get(agentId);
    if (confirmed?.phase === "confirmed_pending_persist") {
      await this.retryConfirmedBatch(agentId, confirmed, confirmed.hooks);
      return;
    }
    for (const card of Object.values(doc.cards)) {
      if (this.disposed) break;
      if (!card.submission || choiceDeliveryOf(card.submission) !== "pending") continue;
      await this.recoverPendingCard(agentId, card.cardId, card.submission.messageId, card, card.submission);
    }
  }

  /** R110：服务启动/首次绑定后的全量 pending 扫描（并发调用合并为同一轮，内部失败不抛出、不刷屏）。 */
  recoverPending(): Promise<void> {
    if (this.disposed || !this.listAgents) return Promise.resolve();
    if (this.scanInFlight) return this.scanInFlight;
    const run = (async () => {
      try {
        const agents = await this.listAgents!();
        for (const agent of agents ?? []) {
          if (this.disposed) break;
          if (!agent || typeof agent.id !== "string" || agent.id.length === 0) continue;
          const metadata = agent.metadata;
          if (metadata && typeof metadata === "object" && (metadata as Record<string, unknown>)[CHOICES_METADATA_KEY] === undefined) continue;
          try {
            await this.recoverAgent(agent.id);
          } catch (error) {
            if (!this.disposed && this.warnBounded(this.recoveryWarned, `${agent.id}:*:scan`, RECOVERY_WARN_MAX_KEYS)) {
              console.warn(`[session-workbench] 多选卡片待发记录恢复失败（保留待核对）：${sanitizeText(error)}`);
            }
          }
        }
      } catch (error) {
        if (!this.disposed && this.warnBounded(this.recoveryWarned, `*:*:scan`, RECOVERY_WARN_MAX_KEYS)) {
          console.warn(`[session-workbench] 多选卡片待发记录启动扫描失败（非致命）：${sanitizeText(error)}`);
        }
      }
    })();
    this.scanInFlight = run;
    const clearScan = () => { if (this.scanInFlight === run) this.scanInFlight = null; };
    void run.then(clearScan, clearScan);
    return run;
  }

  /** R50：按 cardId 精准撤回/标记已解决；已撤回幂等零写，已提交明确拒绝零写。 */
  async resolve(agentId: string, input: ChoiceResolveInput): Promise<ChoiceResolveOutcome> {
    const outcome = await this.store.transaction(agentId, async (): Promise<ChoiceResolveOutcome & { changed: boolean }> => {
      const doc = await this.store.readDocLocked(agentId);
      if (!doc) throw new Error(`会话 ${agentId} 没有多选卡片`);
      const card = doc.cards[input.cardId];
      if (!card) throw new Error(`卡片 ${input.cardId} 不存在`);
      if (doc.archivedAt !== null) throw new Error(`会话 ${agentId} 已归档，卡片不可撤回`);
      if (card.submission) throw new Error(`卡片 ${input.cardId} 已提交，不可撤回`);
      if (card.resolved != null) return { card: deriveChoiceCardView(card, Date.now(), false), alreadyResolved: true, changed: false };
      const now = Date.now();
      const note = typeof input.note === "string" ? input.note.trim() : "";
      const resolved: ChoiceResolved = {
        at: now,
        reason: input.reason ?? "withdrawn",
        ...(note.length > 0 ? { note } : {}),
      };
      const nextCard: StoredChoiceCard = { ...card, resolved };
      const next: ChoicesDoc = { ...doc, cards: { ...doc.cards, [input.cardId]: nextCard }, updatedAt: now };
      await this.store.writeDocLocked(agentId, next);
      return { card: deriveChoiceCardView(nextCard, now, false), alreadyResolved: false, changed: true };
    });
    if (outcome.changed) this.notifyChanged(agentId);
    return { card: outcome.card, alreadyResolved: outcome.alreadyResolved };
  }

  /** 按需访问卡片：先核对本会话 pending 卡（已送达补记/未送达同号重投/不明转 failed），再返回权威视图。 */
  async getCards(agentId: string): Promise<ChoiceCardView[]> {
    if (!this.disposed) {
      try { await this.recoverAgent(agentId); } catch { /* 恢复内部已脱敏告警，读取仍返回已持久化事实 */ }
    }
    const doc = await this.store.readDoc(agentId);
    return this.viewsOf(doc, Date.now());
  }

  async control(input: ChoiceControlInput): Promise<ChoiceControlOutput> {
    if (input.action === "submit") {
      const card = await this.submit(input.agentId, input.cardId, input.actionId, input.selectedIds, input.note);
      return { card };
    }
    if (input.action === "resolve") {
      const outcome = await this.resolve(input.agentId, {
        cardId: input.cardId,
        ...(input.reason !== undefined ? { reason: input.reason } : {}),
        ...(input.note !== undefined ? { note: input.note } : {}),
      });
      return { card: outcome.card };
    }
    return { cards: await this.getCards(input.agentId) };
  }

  /** agent.archive.after：标记归档（客户端视图转 archived）。无文档/已归档零写入。 */
  async archive(agentId: string): Promise<void> {
    await this.store.transaction(agentId, async () => {
      const doc = await this.store.readDocLocked(agentId);
      if (doc && doc.archivedAt === null) {
        await this.store.writeDocLocked(agentId, { ...doc, archivedAt: Date.now() });
      }
    });
  }

  /**
   * R110 dispose 优雅收尾：中止全部在途发送/恢复等待并清掉发送超时定时器，等待 attempt 收敛（不产生未处理拒绝、
   * 不把 pending 误写 sent/failed），随后释放 store。阶段一已只落 pending，即使此刻卸载持久化也安全供下次启动恢复。
   */
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    const attempts = [...this.inFlight.values()];
    for (const attempt of attempts) {
      try { attempt.controller.abort(); } catch { /* abort best effort */ }
    }
    await Promise.allSettled(attempts.map(attempt => attempt.promise));
    this.inFlight.clear();
    this.batchPayloads.clear();
    this.attemptSubmittedAtHistory.clear();
    this.attemptMessageIdAlias.clear();
    this.batchRuntimeByAgent.clear();
    this.orphanedBatches.clear();
    this.sendFailureWarned.clear();
    this.recoveryWarned.clear();
    this.scanInFlight = null;
    await this.store.dispose();
  }
}
