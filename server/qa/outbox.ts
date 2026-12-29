import { QA_QUEUE_RETRY_DELAYS_MS, type QaOutboxJob } from "../../shared/qa-contract.ts";
import { QA_IMAGE_SEND_TIMEOUT_MS } from "../../shared/qa-images.ts";
import { sanitizeText } from "../../shared/sanitize.ts";
import { isTransientNetworkSendError, isUncertainHostSendError } from "../host-delivery.ts";
import type { ChoiceDeliveryProbeResult } from "../choices/delivery-probe.ts";

/**
 * R184 per-agent FIFO background delivery worker.
 *
 * Durability lives in agent metadata (QA_OUTBOX_METADATA_KEY); this worker only holds wake/timer state.
 *  - strictly one in-flight transport call per agentId and only for the earliest persisted queued job;
 *  - transient/uncertain failure: probe first (never blindly resend), then bounded backoff retries with the
 *    SAME job.messageId + byte-identical queuedPayloadText; a late transport success converges through onLateSuccess;
 *  - deterministic rejection fails immediately; exhausted retries fail terminally; both call markFailed for the
 *    atomic send_failed + awaiting/review rollback in the state owner;
 *  - transport-confirmed-but-persist-failed jobs stay in memory as confirmed and retry ONLY persistence (no resend);
 *  - cold start/reconnect simply calls wake(agentId) for agents whose persisted outbox has queued jobs.
 */

export type QaOutboxProbe = (agentId: string, job: QaOutboxJob) => Promise<ChoiceDeliveryProbeResult>;

export interface QaOutboxWorkerOptions {
  readNextQueued: (agentId: string) => Promise<QaOutboxJob | null>;
  hasQueued: (agentId: string) => Promise<boolean>;
  send: (agentId: string, job: QaOutboxJob) => Promise<void>;
  probe: QaOutboxProbe;
  /** Persist queued -> sent (+ card submissions). Return false when the job is no longer the current queued attempt. */
  markSent: (agentId: string, job: QaOutboxJob) => Promise<boolean>;
  /** Persist queued -> failed AND atomically roll back QA/choices. Return false when ownership was lost. */
  markFailed: (agentId: string, job: QaOutboxJob, reason: string, error: unknown) => Promise<boolean>;
  /** Persist attempts/nextAttemptAt; return false when a late success already settled the job. */
  recordRetry: (agentId: string, job: QaOutboxJob, nextAttempts: number, nextAttemptAt: number) => Promise<boolean>;
  /** Underlying timed-out send later resolved: converge queued or already-failed job without another send. */
  onLateSuccess?: (agentId: string, job: QaOutboxJob) => Promise<void>;
  retryDelaysMs?: readonly number[];
  sendTimeoutMs?: number;
  persistRetryMs?: number;
  setTimer?: (callback: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  log?: (line: string) => void;
}

export interface QaOutboxWorker {
  wake(agentId: string): void;
  recover(agentIds: readonly string[]): void;
  dispose(): Promise<void>;
  isRunning(agentId?: string): boolean;
  /**
   * R185 phase 2: run an in-memory direct task (image-bearing host send) inside the SAME per-agent FIFO lane.
   * Earlier persisted queued jobs always finish/persist first; while the returned promise is pending the lane
   * never starts another transport call. Callers (QA submit_batch single-flight) keep new queued jobs out.
   */
  runExclusive<T>(agentId: string, task: () => Promise<T>): Promise<T>;
}

const DEFAULT_SEND_TIMEOUT_MS = QA_IMAGE_SEND_TIMEOUT_MS;
const DEFAULT_PERSIST_RETRY_MS = 500;

export function createQaOutboxWorker(options: QaOutboxWorkerOptions): QaOutboxWorker {
  const retryDelays = (options.retryDelaysMs ?? QA_QUEUE_RETRY_DELAYS_MS).filter(ms => typeof ms === "number" && Number.isFinite(ms) && ms >= 0);
  const sendTimeoutMs = typeof options.sendTimeoutMs === "number" && Number.isFinite(options.sendTimeoutMs) && options.sendTimeoutMs > 0
    ? Math.max(1, Math.floor(options.sendTimeoutMs)) : DEFAULT_SEND_TIMEOUT_MS;
  const persistRetryMs = typeof options.persistRetryMs === "number" && Number.isFinite(options.persistRetryMs) && options.persistRetryMs > 0
    ? Math.max(1, Math.floor(options.persistRetryMs)) : DEFAULT_PERSIST_RETRY_MS;
  const setTimer = options.setTimer ?? ((callback: () => void, ms: number) => {
    const handle = setTimeout(callback, ms) as unknown as { unref?: () => void };
    handle.unref?.();
    return handle;
  });
  const clearTimer = options.clearTimer ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  const warn = (line: string): void => { try { options.log?.(line); } catch { /* non-fatal */ } };

  let disposed = false;
  let disposeResolve!: () => void;
  const disposePromise = new Promise<void>(resolve => { disposeResolve = resolve; });
  const waits = new Set<() => void>();
  const lanes = new Map<string, { running: boolean; promise: Promise<void> }>();
  /** transport-confirmed jobs whose markSent write has not succeeded yet: never resend them. */
  const confirmed = new Set<string>();
  /** R185: in-memory direct tasks (never persisted, may carry image bytes) waiting behind earlier outbox jobs. */
  type DirectEntry = { run: () => Promise<unknown>; resolve: (value: unknown) => void; reject: (error: unknown) => void };
  const directQueues = new Map<string, DirectEntry[]>();

  const wait = (ms: number): Promise<void> => {
    if (disposed || ms <= 0) return Promise.resolve();
    return new Promise<void>(resolve => {
      let handle: unknown;
      let done = false;
      const finish = (): void => {
        if (done) return;
        done = true;
        waits.delete(cancel);
        resolve();
      };
      const cancel = (): void => {
        if (handle !== undefined) { try { clearTimer(handle); } catch { /* ignore */ } }
        finish();
      };
      waits.add(cancel);
      handle = setTimer(finish, ms);
    });
  };

  const jobKey = (agentId: string, job: QaOutboxJob): string => `${agentId}\u0000${job.jobId}`;

  async function persistSent(agentId: string, job: QaOutboxJob): Promise<boolean> {
    const key = jobKey(agentId, job);
    confirmed.add(key);
    while (!disposed) {
      try {
        const owned = await options.markSent(agentId, job);
        confirmed.delete(key);
        return owned;
      } catch (error) {
        warn(`队列投递已成功但状态落盘失败（仅重试落盘，绝不重发）：${sanitizeText(error)}`);
        await wait(persistRetryMs);
      }
    }
    return false;
  }

  async function persistFailure(agentId: string, job: QaOutboxJob, reason: string, error: unknown): Promise<boolean> {
    while (!disposed) {
      try {
        return await options.markFailed(agentId, job, reason, error);
      } catch (writeError) {
        warn(`队列失败回翻落盘失败（将重试回翻）：${sanitizeText(writeError)}`);
        await wait(persistRetryMs);
      }
    }
    return false;
  }

  type AttemptOutcome = { kind: "sent" } | { kind: "error"; error: unknown; uncertain: boolean } | { kind: "disposed" };

  async function attempt(agentId: string, job: QaOutboxJob): Promise<AttemptOutcome> {
    let timedOut = false;
    const sendPromise = Promise.resolve().then(() => options.send(agentId, job));
    void sendPromise.then(() => {
      if (!timedOut || disposed) return;
      // The same attempt actually succeeded after our local wait expired. Converge with zero re-send.
      void (async () => {
        try { await options.onLateSuccess?.(agentId, job); } catch (error) { warn(`队列迟到成功收敛失败：${sanitizeText(error)}`); }
        wake(agentId);
      })();
    }, () => {});
    let timeoutHandle: unknown;
    let timeoutReject!: (error: Error) => void;
    const timeoutPromise = new Promise<never>((_, reject) => { timeoutReject = reject; });
    timeoutHandle = setTimer(() => {
      if (disposed) return;
      timedOut = true;
      timeoutReject(new Error(`队列后台投递超时（${sendTimeoutMs}ms）`));
    }, sendTimeoutMs);
    try {
      const winner = await Promise.race([
        sendPromise.then(() => "sent" as const),
        timeoutPromise,
        disposePromise.then(() => "disposed" as const),
      ]);
      if (winner === "disposed" || disposed) return { kind: "disposed" };
      return { kind: "sent" };
    } catch (error) {
      if (disposed) return { kind: "disposed" };
      // A local timeout is uncertain by definition even if isUncertainHostSendError cannot inspect our wrapper text.
      const uncertain = timedOut || isUncertainHostSendError(error) || isTransientNetworkSendError(error);
      return { kind: "error", error, uncertain };
    } finally {
      try { clearTimer(timeoutHandle); } catch { /* ignore */ }
    }
  }

  async function drain(agentId: string): Promise<void> {
    while (!disposed) {
      const job = await options.readNextQueued(agentId);
      if (disposed) return;
      if (!job) {
        // All earlier persisted queued jobs are settled: run the next in-memory direct task in this same lane.
        const queue = directQueues.get(agentId);
        const entry = queue && queue.length > 0 ? queue.shift()! : undefined;
        if (queue && queue.length === 0) directQueues.delete(agentId);
        if (!entry) return;
        try {
          entry.resolve(await entry.run());
        } catch (error) {
          entry.reject(error);
        }
        continue;
      }
      const dueAt = typeof job.nextAttemptAt === "number" ? job.nextAttemptAt : 0;
      const waitMs = dueAt - Date.now();
      if (waitMs > 0) {
        await wait(waitMs);
        continue;
      }
      const key = jobKey(agentId, job);
      if (confirmed.has(key)) {
        const persisted = await persistSent(agentId, job);
        if (!persisted) return;
        continue;
      }
      const outcome = await attempt(agentId, job);
      if (disposed || outcome.kind === "disposed") return;
      if (outcome.kind === "sent") {
        const persisted = await persistSent(agentId, job);
        if (!persisted && disposed) return;
        continue;
      }
      let uncertain = outcome.uncertain;
      let probeUnknown = false;
      if (uncertain) {
        // Never blindly resend: check timeline + host queue first. delivered/queued is positive evidence of success.
        let probe: ChoiceDeliveryProbeResult;
        try { probe = await options.probe(agentId, job); } catch (error) { probe = { status: "unknown", error }; }
        if (disposed) return;
        if (probe.status === "delivered" || probe.status === "queued") {
          const persisted = await persistSent(agentId, job);
          if (!persisted && disposed) return;
          continue;
        }
        // R221 D-C5: an unknown probe (including page_limit/truncated budget) is not terminal
        // evidence of failure. Keep the durable queued job for later reconciliation; never mark
        // it failed merely because the bounded timeline probe could not prove delivery.
        probeUnknown = probe.status === "unknown";
        // absent or unknown: same messageId retry is host-idempotent; persist bounded retry accounting below.
      } else {
        uncertain = false;
      }
      if (!uncertain) {
        const persisted = await persistFailure(agentId, job, "host_rejected", outcome.error);
        if (!persisted && disposed) return;
        continue;
      }
      if (job.attempts >= retryDelays.length) {
        if (probeUnknown) {
          const recheckMs = retryDelays.length > 0 ? Math.max(1, retryDelays[retryDelays.length - 1]!) : 30_000;
          let recorded = false;
          let stillQueued = false;
          while (!disposed && !recorded) {
            try {
              stillQueued = await options.recordRetry(agentId, job, job.attempts, Date.now() + recheckMs);
              recorded = true;
            } catch (error) {
              warn(`队列待核对任务重检计划落盘失败（保留 queued，绝不误判失败）：${sanitizeText(error)}`);
              await wait(persistRetryMs);
            }
          }
          if (!recorded) return;
          if (!stillQueued) continue;
          // Keep waiting in this lane with the same durable messageId; every future send/recheck
          // remains idempotent and the job is never rolled back to failed on unknown evidence.
          continue;
        }
        const persisted = await persistFailure(agentId, job, "retry_exhausted", outcome.error);
        if (!persisted && disposed) return;
        continue;
      }
      const nextAttempts = job.attempts + 1;
      const delayMs = retryDelays[job.attempts] ?? 0;
      const nextAttemptAt = Date.now() + delayMs;
      // Never send another attempt until this retry has been durably counted: otherwise a metadata write outage
      // could exceed the bounded retry count while the persisted attempts value still says zero.
      let recorded = false;
      let stillQueued = false;
      while (!disposed && !recorded) {
        try {
          stillQueued = await options.recordRetry(agentId, job, nextAttempts, nextAttemptAt);
          recorded = true;
        } catch (error) {
          warn(`队列重试计数落盘失败（不重发，等待计数落盘后继续）：${sanitizeText(error)}`);
          await wait(persistRetryMs);
        }
      }
      if (!recorded) return;
      if (!stillQueued) continue;
    }
  }

  function wake(agentId: string): void {
    if (disposed || typeof agentId !== "string" || agentId.length === 0) return;
    let lane = lanes.get(agentId);
    if (lane?.running) return;
    if (!lane) { lane = { running: false, promise: Promise.resolve() }; lanes.set(agentId, lane); }
    lane.running = true;
    const current = lane;
    current.promise = (async () => {
      try {
        await drain(agentId);
      } catch (error) {
        warn(`队列后台投递循环异常（保留持久化任务待下次唤醒恢复）：${sanitizeText(error)}`);
      } finally {
        current.running = false;
        if (!disposed) {
          // Close the wake/exit race: a job appended after the last empty read must still be noticed.
          try {
            if ((await options.hasQueued(agentId)) || (directQueues.get(agentId)?.length ?? 0) > 0) wake(agentId);
          } catch { /* next explicit wake/startup recovery still covers it */ }
        }
      }
    })();
  }

  async function dispose(): Promise<void> {
    if (disposed) return;
    disposed = true;
    disposeResolve();
    for (const cancel of [...waits]) {
      try { cancel(); } catch { /* ignore */ }
    }
    waits.clear();
    for (const queue of directQueues.values()) {
      for (const entry of queue) {
        try { entry.reject(new Error("问答图片发送已停止")); } catch { /* ignore */ }
      }
    }
    directQueues.clear();
    // Underlying host sends are intentionally not cancelled (the host may already have accepted them);
    // durable queued/sent records make a process restart idempotent. Do not block plugin shutdown on them.
    const pending = [...lanes.values()].map(lane => lane.promise.catch(() => {}));
    await Promise.race([Promise.allSettled(pending), wait(0)]);
    lanes.clear();
    confirmed.clear();
  }

  return {
    wake,
    recover(agentIds: readonly string[]) { for (const id of agentIds) wake(id); },
    dispose,
    runExclusive<T>(agentId: string, task: () => Promise<T>): Promise<T> {
      if (disposed) return Promise.reject(new Error("问答后台投递已停止"));
      if (typeof agentId !== "string" || agentId.length === 0) return Promise.reject(new Error("会话无效"));
      return new Promise<T>((resolve, reject) => {
        const queue = directQueues.get(agentId) ?? [];
        queue.push({ run: task as () => Promise<unknown>, resolve: resolve as (value: unknown) => void, reject });
        directQueues.set(agentId, queue);
        wake(agentId);
      });
    },
    isRunning(agentId?: string) {
      if (agentId !== undefined) return lanes.get(agentId)?.running === true;
      return [...lanes.values()].some(lane => lane.running);
    },
  };
}
