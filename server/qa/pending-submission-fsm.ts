import type { QaErrorCode } from "../../shared/qa-contract.ts";
import { QA_IMAGE_TRANSPORT_WATCHDOG_MS } from "./image-submissions.ts";

/**
 * R191 二审重构：带图提交待确认生命周期统一纯有限状态机（8 态 × 12 服务端事件）。
 *
 * 纯图（kind:"image"）与卡片+图（kind:"cards"）共用同一状态空间与转移判定，零 I/O 副作用：
 *  - IDLE：待提交；
 *  - SENDING：发送中（≤30s 等待窗内，底层在飞）；
 *  - UNKNOWN_INFLIGHT：结果未知（>30s 超时，底层仍在飞，已释放内存 base64）；
 *  - UNKNOWN_SETTLED：结果未知（底层已结束未确认：断线/outcome_unknown/冷重启/超过看门狗孤儿化）；
 *  - CONFIRMED_PERSIST_PENDING：宿主已确认送达，仅待 metadata 事务落盘（禁重发、禁放弃）；
 *  - SENT：已送达（不可逆权威终态）；
 *  - FAILED_REJECTED：宿主确定性拒绝（host_rejected，允许同 submissionId 原样一键重试）；
 *  - FAILED_ABANDONED：用户放弃（user_abandoned）或超时放弃（reconcile_timeout），解除单飞阻塞。
 */

export type PendingSubmissionState =
  | "IDLE"
  | "SENDING"
  | "UNKNOWN_INFLIGHT"
  | "UNKNOWN_SETTLED"
  | "CONFIRMED_PERSIST_PENDING"
  | "SENT"
  | "FAILED_REJECTED"
  | "FAILED_ABANDONED";

export type PendingSubmissionKind = "image" | "cards";
export type ProbeOutcome = "delivered" | "queued" | "absent" | "unknown";
export type FailureCategory = "host_rejected" | "user_abandoned" | "reconcile_timeout";

export interface PendingSubmissionSnapshot {
  readonly state: PendingSubmissionState;
  readonly submissionId: string | null;
  readonly kind: PendingSubmissionKind | null;
  readonly contentHash: string | null;
  readonly startedAt: number;
  readonly updatedAt: number;
  readonly orphaned: boolean;
  readonly lateSettledAfterAbandon: boolean;
  readonly failureReason: FailureCategory | null;
}

export function createIdleSubmissionSnapshot(): PendingSubmissionSnapshot {
  return {
    state: "IDLE",
    submissionId: null,
    kind: null,
    contentHash: null,
    startedAt: 0,
    updatedAt: 0,
    orphaned: false,
    lateSettledAfterAbandon: false,
    failureReason: null,
  };
}

export type PendingSubmissionEvent =
  | { type: "submit_same"; submissionId: string; kind: PendingSubmissionKind; contentHash: string; at: number; probe?: ProbeOutcome; persistOk?: boolean }
  | { type: "submit_new"; submissionId: string; kind: PendingSubmissionKind; contentHash: string; at: number; probe?: ProbeOutcome; persistOk?: boolean; watchdogMs?: number }
  | { type: "host_resolve_fast"; at: number; persistOk: boolean }
  | { type: "host_reject_fast"; at: number; uncertain: boolean; probe?: ProbeOutcome; persistOk?: boolean }
  | { type: "timeout_30s"; at: number }
  | { type: "host_late_resolve"; at: number; persistOk: boolean; fromOrphan?: boolean }
  | { type: "host_late_reject"; at: number; uncertain: boolean }
  | { type: "user_check"; at: number; probe: ProbeOutcome; persistOk?: boolean; watchdogMs?: number }
  | { type: "user_abandon"; at: number; probe: ProbeOutcome; persistOk?: boolean; watchdogMs?: number }
  | { type: "cold_restart"; at: number }
  | { type: "watchdog_or_ttl"; at: number; probe: ProbeOutcome; watchdogMs?: number };

export type PendingSubmissionEffect =
  | "none"
  | "start_send"
  | "join_inflight"
  | "persist_sent"
  | "persist_failed_rejected"
  | "persist_failed_abandoned"
  | "persist_failed_timeout"
  | "persist_late_sent_after_abandon"
  | "mark_orphan_settled"
  | "release_memory";

export interface PendingSubmissionTransition {
  readonly next: PendingSubmissionSnapshot;
  readonly ok: boolean;
  readonly code?: QaErrorCode;
  readonly delivery?: "sent" | "failed" | "unknown";
  readonly effect: PendingSubmissionEffect;
}

/** 根据持久化账本记录与进程内在途/落盘状态派生唯一 8 态投影。 */
export function derivePendingSubmissionState(input: {
  ledgerStatus: "pending" | "sent" | "failed" | null;
  failureReason?: string | null;
  transportInflight: boolean;
  timedOut30s: boolean;
  confirmedPersistPending: boolean;
}): PendingSubmissionState {
  if (input.ledgerStatus === null) return "IDLE";
  if (input.ledgerStatus === "sent") return "SENT";
  if (input.ledgerStatus === "failed") {
    return input.failureReason === "user_abandoned" || input.failureReason === "reconcile_timeout"
      ? "FAILED_ABANDONED"
      : "FAILED_REJECTED";
  }
  if (input.confirmedPersistPending) return "CONFIRMED_PERSIST_PENDING";
  if (input.transportInflight) return input.timedOut30s ? "UNKNOWN_INFLIGHT" : "SENDING";
  return "UNKNOWN_SETTLED";
}

function isHostDelivered(probe: ProbeOutcome | undefined): boolean {
  return probe === "delivered" || probe === "queued";
}

function exceededWatchdog(snap: PendingSubmissionSnapshot, at: number, watchdogMs?: number): boolean {
  const limit = watchdogMs ?? QA_IMAGE_TRANSPORT_WATCHDOG_MS;
  const anchor = snap.startedAt > 0 ? snap.startedAt : snap.updatedAt;
  return at - anchor >= limit;
}

function exceededTtl(snap: PendingSubmissionSnapshot, at: number, watchdogMs?: number): boolean {
  const limit = watchdogMs ?? QA_IMAGE_TRANSPORT_WATCHDOG_MS;
  return at - snap.updatedAt >= limit;
}

/** 纯确定性转移函数：涵盖全部 8 态 × 11 服务端事件，无空格、无副作用。 */
export function stepPendingSubmissionFsm(
  snap: PendingSubmissionSnapshot,
  event: PendingSubmissionEvent,
): PendingSubmissionTransition {
  const s = snap.state;

  switch (event.type) {
    case "submit_same": {
      if (s === "IDLE") {
        return {
          next: {
            state: "SENDING",
            submissionId: event.submissionId,
            kind: event.kind,
            contentHash: event.contentHash,
            startedAt: event.at,
            updatedAt: event.at,
            orphaned: false,
            lateSettledAfterAbandon: false,
            failureReason: null,
          },
          ok: true,
          effect: "start_send",
        };
      }
      // E2：同 submissionId 但内容或类型变更一律 IDEMPOTENCY_CONFLICT
      if (snap.contentHash !== event.contentHash || snap.kind !== event.kind) {
        return { next: snap, ok: false, code: "IDEMPOTENCY_CONFLICT", effect: "none" };
      }
      if (s === "SENDING") {
        return { next: snap, ok: true, delivery: "unknown", effect: "join_inflight" };
      }
      if (s === "UNKNOWN_INFLIGHT") {
        return { next: snap, ok: true, delivery: "unknown", effect: "none" };
      }
      if (s === "CONFIRMED_PERSIST_PENDING") {
        if (event.persistOk !== false) {
          return { next: { ...snap, state: "SENT", updatedAt: event.at }, ok: true, delivery: "sent", effect: "persist_sent" };
        }
        return { next: snap, ok: true, delivery: "unknown", effect: "none" };
      }
      if (s === "SENT") {
        return { next: snap, ok: true, delivery: "sent", effect: "none" };
      }
      if (s === "FAILED_ABANDONED") {
        return { next: snap, ok: false, code: "IDEMPOTENCY_CONFLICT", effect: "none" };
      }
      if (s === "UNKNOWN_SETTLED") {
        if (isHostDelivered(event.probe)) {
          return { next: { ...snap, state: "SENT", updatedAt: event.at }, ok: true, delivery: "sent", effect: "persist_sent" };
        }
        return {
          next: { ...snap, state: "SENDING", startedAt: event.at, updatedAt: event.at, orphaned: false, failureReason: null },
          ok: true,
          effect: "start_send",
        };
      }
      // FAILED_REJECTED：允许同 submissionId 原样重发
      return {
        next: { ...snap, state: "SENDING", startedAt: event.at, updatedAt: event.at, orphaned: false, failureReason: null },
        ok: true,
        effect: "start_send",
      };
    }

    case "submit_new": {
      if (s === "IDLE" || s === "SENT" || s === "FAILED_REJECTED" || s === "FAILED_ABANDONED") {
        return {
          next: {
            state: "SENDING",
            submissionId: event.submissionId,
            kind: event.kind,
            contentHash: event.contentHash,
            startedAt: event.at,
            updatedAt: event.at,
            orphaned: false,
            lateSettledAfterAbandon: false,
            failureReason: null,
          },
          ok: true,
          effect: "start_send",
        };
      }
      if (s === "SENDING" || s === "UNKNOWN_INFLIGHT") {
        if (!exceededWatchdog(snap, event.at, event.watchdogMs)) {
          return { next: snap, ok: false, code: "SEND_UNKNOWN", effect: "none" };
        }
        // 看门狗超过 T_max：先看对账结果；若已送达或确认 absent 则释放单飞放行新发
        if (isHostDelivered(event.probe) || event.probe === "absent") {
          return {
            next: {
              state: "SENDING",
              submissionId: event.submissionId,
              kind: event.kind,
              contentHash: event.contentHash,
              startedAt: event.at,
              updatedAt: event.at,
              orphaned: false,
              lateSettledAfterAbandon: false,
              failureReason: null,
            },
            ok: true,
            effect: "start_send",
          };
        }
        // probe 本身 unknown：先孤儿化进入 UNKNOWN_SETTLED，通知用户先查询或放弃
        return {
          next: { ...snap, state: "UNKNOWN_SETTLED", orphaned: true, updatedAt: event.at },
          ok: false,
          code: "SEND_UNKNOWN",
          effect: "mark_orphan_settled",
        };
      }
      if (s === "CONFIRMED_PERSIST_PENDING") {
        if (event.persistOk !== false) {
          return {
            next: {
              state: "SENDING",
              submissionId: event.submissionId,
              kind: event.kind,
              contentHash: event.contentHash,
              startedAt: event.at,
              updatedAt: event.at,
              orphaned: false,
              lateSettledAfterAbandon: false,
              failureReason: null,
            },
            ok: true,
            effect: "start_send",
          };
        }
        return { next: snap, ok: false, code: "SEND_UNKNOWN", effect: "none" };
      }
      // UNKNOWN_SETTLED：若对账已送达或 absent+超 TTL 则自动结算并放行新提交
      if (isHostDelivered(event.probe) || (event.probe === "absent" && exceededTtl(snap, event.at, event.watchdogMs))) {
        return {
          next: {
            state: "SENDING",
            submissionId: event.submissionId,
            kind: event.kind,
            contentHash: event.contentHash,
            startedAt: event.at,
            updatedAt: event.at,
            orphaned: false,
            lateSettledAfterAbandon: false,
            failureReason: null,
          },
          ok: true,
          effect: "start_send",
        };
      }
      return { next: snap, ok: false, code: "SEND_UNKNOWN", effect: "none" };
    }

    case "host_resolve_fast": {
      if (s !== "SENDING") return { next: snap, ok: true, effect: "none" };
      if (event.persistOk) {
        return { next: { ...snap, state: "SENT", updatedAt: event.at, failureReason: null }, ok: true, delivery: "sent", effect: "persist_sent" };
      }
      return { next: { ...snap, state: "CONFIRMED_PERSIST_PENDING", updatedAt: event.at }, ok: true, delivery: "unknown", effect: "none" };
    }

    case "host_reject_fast": {
      if (s !== "SENDING") return { next: snap, ok: true, effect: "none" };
      if (event.uncertain) {
        if (isHostDelivered(event.probe)) {
          if (event.persistOk !== false) {
            return { next: { ...snap, state: "SENT", updatedAt: event.at, failureReason: null }, ok: true, delivery: "sent", effect: "persist_sent" };
          }
          return { next: { ...snap, state: "CONFIRMED_PERSIST_PENDING", updatedAt: event.at }, ok: true, delivery: "unknown", effect: "none" };
        }
        return { next: { ...snap, state: "UNKNOWN_SETTLED", updatedAt: event.at }, ok: true, delivery: "unknown", effect: "release_memory" };
      }
      return {
        next: { ...snap, state: "FAILED_REJECTED", updatedAt: event.at, failureReason: "host_rejected" },
        ok: false,
        code: "SEND_FAILED",
        delivery: "failed",
        effect: "persist_failed_rejected",
      };
    }

    case "timeout_30s": {
      if (s !== "SENDING") return { next: snap, ok: true, effect: "none" };
      return { next: { ...snap, state: "UNKNOWN_INFLIGHT" }, ok: true, delivery: "unknown", effect: "release_memory" };
    }

    case "host_late_resolve": {
      if (s === "UNKNOWN_INFLIGHT") {
        if (event.persistOk) {
          return { next: { ...snap, state: "SENT", updatedAt: event.at, failureReason: null }, ok: true, delivery: "sent", effect: "persist_sent" };
        }
        return { next: { ...snap, state: "CONFIRMED_PERSIST_PENDING", updatedAt: event.at }, ok: true, delivery: "unknown", effect: "none" };
      }
      if (s === "UNKNOWN_SETTLED" && (snap.orphaned || event.fromOrphan)) {
        if (event.persistOk) {
          return { next: { ...snap, state: "SENT", updatedAt: event.at, failureReason: null }, ok: true, delivery: "sent", effect: "persist_sent" };
        }
        return { next: { ...snap, state: "CONFIRMED_PERSIST_PENDING", updatedAt: event.at }, ok: true, delivery: "unknown", effect: "none" };
      }
      // 孤儿放弃后极端迟到成功：I-3 高于 I-2，诚实收敛为 SENT 并标记可见提示
      if (s === "FAILED_ABANDONED" && (snap.orphaned || event.fromOrphan)) {
        return {
          next: { ...snap, state: "SENT", updatedAt: event.at, failureReason: null, lateSettledAfterAbandon: true },
          ok: true,
          delivery: "sent",
          effect: "persist_late_sent_after_abandon",
        };
      }
      return { next: snap, ok: true, effect: "none" };
    }

    case "host_late_reject": {
      if (s !== "UNKNOWN_INFLIGHT") return { next: snap, ok: true, effect: "none" };
      if (event.uncertain) {
        return { next: { ...snap, state: "UNKNOWN_SETTLED", updatedAt: event.at }, ok: true, delivery: "unknown", effect: "release_memory" };
      }
      return {
        next: { ...snap, state: "FAILED_REJECTED", updatedAt: event.at, failureReason: "host_rejected" },
        ok: false,
        code: "SEND_FAILED",
        delivery: "failed",
        effect: "persist_failed_rejected",
      };
    }

    case "user_check": {
      if (s === "IDLE") return { next: snap, ok: false, code: "NOT_FOUND", effect: "none" };
      if (s === "SENDING") {
        if (exceededWatchdog(snap, event.at, event.watchdogMs)) {
          if (isHostDelivered(event.probe)) {
            return { next: { ...snap, state: "SENT", orphaned: true, updatedAt: event.at, failureReason: null }, ok: true, delivery: "sent", effect: "persist_sent" };
          }
          if (event.probe === "absent") {
            return { next: { ...snap, state: "FAILED_ABANDONED", orphaned: true, updatedAt: event.at, failureReason: "reconcile_timeout" }, ok: true, delivery: "failed", effect: "persist_failed_timeout" };
          }
          return { next: { ...snap, state: "UNKNOWN_SETTLED", orphaned: true, updatedAt: event.at }, ok: true, delivery: "unknown", effect: "mark_orphan_settled" };
        }
        return { next: snap, ok: false, code: "BUSY", effect: "none" };
      }
      if (s === "UNKNOWN_INFLIGHT") {
        if (exceededWatchdog(snap, event.at, event.watchdogMs)) {
          if (isHostDelivered(event.probe)) {
            return { next: { ...snap, state: "SENT", orphaned: true, updatedAt: event.at, failureReason: null }, ok: true, delivery: "sent", effect: "persist_sent" };
          }
          if (event.probe === "absent") {
            return { next: { ...snap, state: "FAILED_ABANDONED", orphaned: true, updatedAt: event.at, failureReason: "reconcile_timeout" }, ok: true, delivery: "failed", effect: "persist_failed_timeout" };
          }
          return { next: { ...snap, state: "UNKNOWN_SETTLED", orphaned: true, updatedAt: event.at }, ok: true, delivery: "unknown", effect: "mark_orphan_settled" };
        }
        return { next: snap, ok: true, delivery: "unknown", effect: "none" };
      }
      if (s === "CONFIRMED_PERSIST_PENDING") {
        if (event.persistOk !== false) {
          return { next: { ...snap, state: "SENT", updatedAt: event.at, failureReason: null }, ok: true, delivery: "sent", effect: "persist_sent" };
        }
        return { next: snap, ok: true, delivery: "unknown", effect: "none" };
      }
      if (s === "SENT") return { next: snap, ok: true, delivery: "sent", effect: "none" };
      if (s === "FAILED_REJECTED" || s === "FAILED_ABANDONED") return { next: snap, ok: true, delivery: "failed", effect: "none" };
      // UNKNOWN_SETTLED
      if (isHostDelivered(event.probe)) {
        return { next: { ...snap, state: "SENT", updatedAt: event.at, failureReason: null }, ok: true, delivery: "sent", effect: "persist_sent" };
      }
      if (event.probe === "absent" && exceededTtl(snap, event.at, event.watchdogMs)) {
        return { next: { ...snap, state: "FAILED_ABANDONED", updatedAt: event.at, failureReason: "reconcile_timeout" }, ok: true, delivery: "failed", effect: "persist_failed_timeout" };
      }
      return { next: snap, ok: true, delivery: "unknown", effect: "none" };
    }

    case "user_abandon": {
      if (s === "IDLE") return { next: snap, ok: false, code: "NOT_FOUND", effect: "none" };
      if (s === "SENDING" || s === "UNKNOWN_INFLIGHT") {
        if (!exceededWatchdog(snap, event.at, event.watchdogMs)) {
          return { next: snap, ok: false, code: "BUSY", effect: "none" };
        }
        // 看门狗超过 T_max：先核实宿主是否实际已送达（I-3 优先），未送达才标记孤儿并允许用户放弃
        if (isHostDelivered(event.probe)) {
          return { next: { ...snap, state: "SENT", orphaned: true, updatedAt: event.at, failureReason: null }, ok: true, delivery: "sent", effect: "persist_sent" };
        }
        return {
          next: { ...snap, state: "FAILED_ABANDONED", orphaned: true, updatedAt: event.at, failureReason: "user_abandoned" },
          ok: true,
          delivery: "failed",
          effect: "persist_failed_abandoned",
        };
      }
      if (s === "CONFIRMED_PERSIST_PENDING") {
        if (event.persistOk !== false) {
          return { next: { ...snap, state: "SENT", updatedAt: event.at, failureReason: null }, ok: true, delivery: "sent", effect: "persist_sent" };
        }
        return { next: snap, ok: false, code: "BUSY", effect: "none" };
      }
      if (s === "SENT") return { next: snap, ok: true, delivery: "sent", effect: "none" };
      if (s === "FAILED_REJECTED" || s === "FAILED_ABANDONED") return { next: snap, ok: true, delivery: "failed", effect: "none" };
      // UNKNOWN_SETTLED：先核对宿主（I-3 优先）
      if (isHostDelivered(event.probe)) {
        return { next: { ...snap, state: "SENT", updatedAt: event.at, failureReason: null }, ok: true, delivery: "sent", effect: "persist_sent" };
      }
      return {
        next: { ...snap, state: "FAILED_ABANDONED", updatedAt: event.at, failureReason: "user_abandoned" },
        ok: true,
        delivery: "failed",
        effect: "persist_failed_abandoned",
      };
    }

    case "cold_restart": {
      if (s === "SENDING" || s === "UNKNOWN_INFLIGHT" || s === "CONFIRMED_PERSIST_PENDING") {
        return { next: { ...snap, state: "UNKNOWN_SETTLED", orphaned: false }, ok: true, effect: "release_memory" };
      }
      return { next: snap, ok: true, effect: "none" };
    }

    case "watchdog_or_ttl": {
      if (s === "SENDING" || s === "UNKNOWN_INFLIGHT") {
        if (!exceededWatchdog(snap, event.at, event.watchdogMs)) return { next: snap, ok: true, effect: "none" };
        if (isHostDelivered(event.probe)) {
          return { next: { ...snap, state: "SENT", orphaned: true, updatedAt: event.at, failureReason: null }, ok: true, delivery: "sent", effect: "persist_sent" };
        }
        if (event.probe === "absent") {
          return { next: { ...snap, state: "FAILED_ABANDONED", orphaned: true, updatedAt: event.at, failureReason: "reconcile_timeout" }, ok: true, delivery: "failed", effect: "persist_failed_timeout" };
        }
        return { next: { ...snap, state: "UNKNOWN_SETTLED", orphaned: true, updatedAt: event.at }, ok: true, delivery: "unknown", effect: "mark_orphan_settled" };
      }
      if (s === "UNKNOWN_SETTLED") {
        if (isHostDelivered(event.probe)) {
          return { next: { ...snap, state: "SENT", updatedAt: event.at, failureReason: null }, ok: true, delivery: "sent", effect: "persist_sent" };
        }
        if (event.probe === "absent" && exceededTtl(snap, event.at, event.watchdogMs)) {
          return { next: { ...snap, state: "FAILED_ABANDONED", updatedAt: event.at, failureReason: "reconcile_timeout" }, ok: true, delivery: "failed", effect: "persist_failed_timeout" };
        }
        return { next: snap, ok: true, delivery: "unknown", effect: "none" };
      }
      return { next: snap, ok: true, effect: "none" };
    }
  }
}
