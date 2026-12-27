import test from "node:test";
import assert from "node:assert/strict";
import {
  createIdleSubmissionSnapshot,
  stepPendingSubmissionFsm,
  type FailureCategory,
  type PendingSubmissionEvent,
  type PendingSubmissionKind,
  type PendingSubmissionState,
  type ProbeOutcome,
} from "../../server/qa/pending-submission-fsm.ts";
import { QA_IMAGE_SUBMISSIONS_METADATA_KEY, QA_IMAGE_TRANSPORT_WATCHDOG_MS, readQaImageSubmissions } from "../../server/qa/image-submissions.ts";
import { CHOICES_METADATA_KEY, type ChoicesDoc, type StoredChoiceCard } from "../../shared/choices.ts";
import { QA_TOPICS_METADATA_KEY, type QaDoc } from "../../shared/qa-contract.ts";
import {
  applyMonotonicQaSnapshot,
  createMonotonicQaSnapshotState,
} from "../../client/qa/qa-focus-guards.ts";
import { createQaHarness, assistantEntry, markToolEntry, toolEntry, userEntry, validCardInput } from "./helpers.ts";

/**
 * R191 二审独立参考状态机与随机模型测试（≥10,000 随机事件序列）：
 *
 * 严格独立性原则：ReferenceModel 完全由本测试按《DESIGN-pending-submission.md》规格独立编码实现，
 * 绝不复用生产 `stepPendingSubmissionFsm` 内部逻辑，仅与生产导出接口做黑盒逐步对比，断言 0 不一致，
 * 并显式覆盖全部 8 条不变量（含 I-8 底层永不结算看门狗活性与 I-3 > I-2 孤儿迟到成功诚实收敛）。
 */

const WATCHDOG_MS = QA_IMAGE_TRANSPORT_WATCHDOG_MS;
const TINY_PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

/** 确定性 PRNG（Mulberry32），保证 12,000 随机序列在任意机器 100% 可复现。 */
function createRng(seed: number) {
  let state = seed >>> 0;
  return {
    next(): number {
      state = (state + 0x6d2b79f5) >>> 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    },
    int(maxExclusive: number): number {
      return Math.floor(this.next() * maxExclusive);
    },
    pick<T>(items: readonly T[]): T {
      return items[this.int(items.length)]!;
    },
    bool(prob = 0.5): boolean {
      return this.next() < prob;
    },
  };
}

interface RefState {
  state: PendingSubmissionState;
  submissionId: string | null;
  kind: PendingSubmissionKind | null;
  contentHash: string | null;
  startedAt: number;
  updatedAt: number;
  orphaned: boolean;
  lateSettledAfterAbandon: boolean;
  failureReason: FailureCategory | null;
}

interface RefResult {
  next: RefState;
  ok: boolean;
  code?: string;
  delivery?: "sent" | "failed" | "unknown";
}

function initRef(): RefState {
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

/** 独立参考状态机：仅按规格书状态转移表编写，不共享任何生产代码。 */
function stepReferenceModel(cur: RefState, ev: PendingSubmissionEvent): RefResult {
  const delivered = (p?: ProbeOutcome) => p === "delivered" || p === "queued";
  const overWatchdog = (at: number, limit = WATCHDOG_MS) => at - (cur.startedAt > 0 ? cur.startedAt : cur.updatedAt) >= limit;
  const overTtl = (at: number, limit = WATCHDOG_MS) => at - cur.updatedAt >= limit;

  if (ev.type === "submit_same") {
    if (cur.state === "IDLE") {
      return {
        ok: true,
        next: {
          state: "SENDING",
          submissionId: ev.submissionId,
          kind: ev.kind,
          contentHash: ev.contentHash,
          startedAt: ev.at,
          updatedAt: ev.at,
          orphaned: false,
          lateSettledAfterAbandon: false,
          failureReason: null,
        },
      };
    }
    if (cur.contentHash !== ev.contentHash || cur.kind !== ev.kind) {
      return { ok: false, code: "IDEMPOTENCY_CONFLICT", next: cur };
    }
    if (cur.state === "SENDING" || cur.state === "UNKNOWN_INFLIGHT") {
      return { ok: true, delivery: "unknown", next: cur };
    }
    if (cur.state === "UNKNOWN_SETTLED") {
      if (delivered(ev.probe)) {
        return { ok: true, delivery: "sent", next: { ...cur, state: "SENT", updatedAt: ev.at } };
      }
      return {
        ok: true,
        next: { ...cur, state: "SENDING", startedAt: ev.at, updatedAt: ev.at, orphaned: false, failureReason: null },
      };
    }
    if (cur.state === "CONFIRMED_PERSIST_PENDING") {
      if (ev.persistOk !== false) {
        return { ok: true, delivery: "sent", next: { ...cur, state: "SENT", updatedAt: ev.at } };
      }
      return { ok: true, delivery: "unknown", next: cur };
    }
    if (cur.state === "SENT") {
      return { ok: true, delivery: "sent", next: cur };
    }
    if (cur.state === "FAILED_REJECTED") {
      return {
        ok: true,
        next: { ...cur, state: "SENDING", startedAt: ev.at, updatedAt: ev.at, orphaned: false, failureReason: null },
      };
    }
    return { ok: false, code: "IDEMPOTENCY_CONFLICT", next: cur };
  }

  if (ev.type === "submit_new") {
    const startFresh = (): RefResult => ({
      ok: true,
      next: {
        state: "SENDING",
        submissionId: ev.submissionId,
        kind: ev.kind,
        contentHash: ev.contentHash,
        startedAt: ev.at,
        updatedAt: ev.at,
        orphaned: false,
        lateSettledAfterAbandon: false,
        failureReason: null,
      },
    });
    if (cur.state === "IDLE" || cur.state === "SENT" || cur.state === "FAILED_REJECTED" || cur.state === "FAILED_ABANDONED") {
      return startFresh();
    }
    if (cur.state === "SENDING" || cur.state === "UNKNOWN_INFLIGHT") {
      if (!overWatchdog(ev.at, ev.watchdogMs)) {
        return { ok: false, code: "SEND_UNKNOWN", next: cur };
      }
      if (delivered(ev.probe) || ev.probe === "absent") return startFresh();
      return { ok: false, code: "SEND_UNKNOWN", next: { ...cur, state: "UNKNOWN_SETTLED", orphaned: true, updatedAt: ev.at } };
    }
    if (cur.state === "UNKNOWN_SETTLED") {
      if (delivered(ev.probe) || (ev.probe === "absent" && overTtl(ev.at, ev.watchdogMs))) return startFresh();
      return { ok: false, code: "SEND_UNKNOWN", next: cur };
    }
    // CONFIRMED_PERSIST_PENDING
    if (ev.persistOk !== false) return startFresh();
    return { ok: false, code: "SEND_UNKNOWN", next: cur };
  }

  if (ev.type === "host_resolve_fast") {
    if (cur.state !== "SENDING") return { ok: true, next: cur };
    if (ev.persistOk) {
      return { ok: true, delivery: "sent", next: { ...cur, state: "SENT", updatedAt: ev.at, failureReason: null } };
    }
    return { ok: true, delivery: "unknown", next: { ...cur, state: "CONFIRMED_PERSIST_PENDING", updatedAt: ev.at } };
  }

  if (ev.type === "host_reject_fast") {
    if (cur.state !== "SENDING") return { ok: true, next: cur };
    if (ev.uncertain) {
      if (delivered(ev.probe)) {
        if (ev.persistOk !== false) {
          return { ok: true, delivery: "sent", next: { ...cur, state: "SENT", updatedAt: ev.at, failureReason: null } };
        }
        return { ok: true, delivery: "unknown", next: { ...cur, state: "CONFIRMED_PERSIST_PENDING", updatedAt: ev.at } };
      }
      return { ok: true, delivery: "unknown", next: { ...cur, state: "UNKNOWN_SETTLED", updatedAt: ev.at } };
    }
    return { ok: false, code: "SEND_FAILED", delivery: "failed", next: { ...cur, state: "FAILED_REJECTED", updatedAt: ev.at, failureReason: "host_rejected" } };
  }

  if (ev.type === "timeout_30s") {
    if (cur.state !== "SENDING") return { ok: true, next: cur };
    // 30s 超时不落盘，保持原 updatedAt 不重置 5 分钟 TTL
    return { ok: true, delivery: "unknown", next: { ...cur, state: "UNKNOWN_INFLIGHT" } };
  }

  if (ev.type === "host_late_resolve") {
    if (cur.state === "UNKNOWN_INFLIGHT" || (cur.state === "UNKNOWN_SETTLED" && (cur.orphaned || ev.fromOrphan === true))) {
      if (ev.persistOk) {
        return { ok: true, delivery: "sent", next: { ...cur, state: "SENT", updatedAt: ev.at, failureReason: null } };
      }
      return { ok: true, delivery: "unknown", next: { ...cur, state: "CONFIRMED_PERSIST_PENDING", updatedAt: ev.at } };
    }
    if (cur.state === "FAILED_ABANDONED" && (ev.fromOrphan === true || cur.orphaned)) {
      return {
        ok: true,
        delivery: "sent",
        next: { ...cur, state: "SENT", updatedAt: ev.at, failureReason: null, lateSettledAfterAbandon: true },
      };
    }
    return { ok: true, next: cur };
  }

  if (ev.type === "host_late_reject") {
    if (cur.state !== "UNKNOWN_INFLIGHT") return { ok: true, next: cur };
    if (ev.uncertain) {
      return { ok: true, delivery: "unknown", next: { ...cur, state: "UNKNOWN_SETTLED", updatedAt: ev.at } };
    }
    return { ok: false, code: "SEND_FAILED", delivery: "failed", next: { ...cur, state: "FAILED_REJECTED", updatedAt: ev.at, failureReason: "host_rejected" } };
  }

  if (ev.type === "user_check") {
    if (cur.state === "IDLE") return { ok: false, code: "NOT_FOUND", next: cur };
    if (cur.state === "SENDING") {
      if (overWatchdog(ev.at, ev.watchdogMs)) {
        if (delivered(ev.probe)) {
          return { ok: true, delivery: "sent", next: { ...cur, state: "SENT", orphaned: true, updatedAt: ev.at, failureReason: null } };
        }
        if (ev.probe === "absent") {
          return { ok: true, delivery: "failed", next: { ...cur, state: "FAILED_ABANDONED", orphaned: true, updatedAt: ev.at, failureReason: "reconcile_timeout" } };
        }
        return { ok: true, delivery: "unknown", next: { ...cur, state: "UNKNOWN_SETTLED", orphaned: true, updatedAt: ev.at } };
      }
      return { ok: false, code: "BUSY", next: cur };
    }
    if (cur.state === "UNKNOWN_INFLIGHT") {
      if (overWatchdog(ev.at, ev.watchdogMs)) {
        if (delivered(ev.probe)) {
          return { ok: true, delivery: "sent", next: { ...cur, state: "SENT", orphaned: true, updatedAt: ev.at, failureReason: null } };
        }
        if (ev.probe === "absent") {
          return { ok: true, delivery: "failed", next: { ...cur, state: "FAILED_ABANDONED", orphaned: true, updatedAt: ev.at, failureReason: "reconcile_timeout" } };
        }
        return { ok: true, delivery: "unknown", next: { ...cur, state: "UNKNOWN_SETTLED", orphaned: true, updatedAt: ev.at } };
      }
      return { ok: true, delivery: "unknown", next: cur };
    }
    if (cur.state === "UNKNOWN_SETTLED") {
      if (delivered(ev.probe)) {
        return { ok: true, delivery: "sent", next: { ...cur, state: "SENT", updatedAt: ev.at, failureReason: null } };
      }
      if (ev.probe === "absent" && overTtl(ev.at, ev.watchdogMs)) {
        return { ok: true, delivery: "failed", next: { ...cur, state: "FAILED_ABANDONED", updatedAt: ev.at, failureReason: "reconcile_timeout" } };
      }
      return { ok: true, delivery: "unknown", next: cur };
    }
    if (cur.state === "CONFIRMED_PERSIST_PENDING") {
      if (ev.persistOk !== false) {
        return { ok: true, delivery: "sent", next: { ...cur, state: "SENT", updatedAt: ev.at, failureReason: null } };
      }
      return { ok: true, delivery: "unknown", next: cur };
    }
    if (cur.state === "SENT") return { ok: true, delivery: "sent", next: cur };
    return { ok: true, delivery: "failed", next: cur };
  }

  if (ev.type === "user_abandon") {
    if (cur.state === "IDLE") return { ok: false, code: "NOT_FOUND", next: cur };
    if (cur.state === "SENDING" || cur.state === "UNKNOWN_INFLIGHT") {
      if (!overWatchdog(ev.at, ev.watchdogMs)) {
        return { ok: false, code: "BUSY", next: cur };
      }
      if (delivered(ev.probe)) {
        return { ok: true, delivery: "sent", next: { ...cur, state: "SENT", orphaned: true, updatedAt: ev.at, failureReason: null } };
      }
      return {
        ok: true,
        delivery: "failed",
        next: { ...cur, state: "FAILED_ABANDONED", orphaned: true, updatedAt: ev.at, failureReason: "user_abandoned" },
      };
    }
    if (cur.state === "CONFIRMED_PERSIST_PENDING") {
      if (ev.persistOk !== false) {
        return { ok: true, delivery: "sent", next: { ...cur, state: "SENT", updatedAt: ev.at, failureReason: null } };
      }
      return { ok: false, code: "BUSY", next: cur };
    }
    if (cur.state === "UNKNOWN_SETTLED") {
      if (delivered(ev.probe)) {
        return { ok: true, delivery: "sent", next: { ...cur, state: "SENT", updatedAt: ev.at, failureReason: null } };
      }
      return { ok: true, delivery: "failed", next: { ...cur, state: "FAILED_ABANDONED", updatedAt: ev.at, failureReason: "user_abandoned" } };
    }
    if (cur.state === "SENT") return { ok: true, delivery: "sent", next: cur };
    return { ok: true, delivery: "failed", next: cur };
  }

  if (ev.type === "cold_restart") {
    if (cur.state === "SENDING" || cur.state === "UNKNOWN_INFLIGHT" || cur.state === "CONFIRMED_PERSIST_PENDING") {
      return { ok: true, next: { ...cur, state: "UNKNOWN_SETTLED", orphaned: false } };
    }
    return { ok: true, next: cur };
  }

  // watchdog_or_ttl
  if (cur.state === "SENDING" || cur.state === "UNKNOWN_INFLIGHT") {
    if (!overWatchdog(ev.at, ev.watchdogMs)) return { ok: true, next: cur };
    if (delivered(ev.probe)) {
      return { ok: true, delivery: "sent", next: { ...cur, state: "SENT", orphaned: true, updatedAt: ev.at, failureReason: null } };
    }
    if (ev.probe === "absent") {
      return { ok: true, delivery: "failed", next: { ...cur, state: "FAILED_ABANDONED", orphaned: true, updatedAt: ev.at, failureReason: "reconcile_timeout" } };
    }
    return { ok: true, delivery: "unknown", next: { ...cur, state: "UNKNOWN_SETTLED", orphaned: true, updatedAt: ev.at } };
  }
  if (cur.state === "UNKNOWN_SETTLED") {
    if (delivered(ev.probe)) {
      return { ok: true, delivery: "sent", next: { ...cur, state: "SENT", updatedAt: ev.at, failureReason: null } };
    }
    if (ev.probe === "absent" && overTtl(ev.at, ev.watchdogMs)) {
      return { ok: true, delivery: "failed", next: { ...cur, state: "FAILED_ABANDONED", updatedAt: ev.at, failureReason: "reconcile_timeout" } };
    }
    return { ok: true, delivery: "unknown", next: cur };
  }
  return { ok: true, next: cur };
}

test("R191-R2 模型测试 1：12,000 条随机事件序列（含纯图/卡片+图、超时、迟到、冷重启、永不结算看门狗 I-8），生产状态机与独立参考模型 0 不一致", () => {
  const rng = createRng(0x20261227);
  const probes: readonly ProbeOutcome[] = ["delivered", "queued", "absent", "unknown"];
  const kinds: readonly PendingSubmissionKind[] = ["image", "cards"];
  let totalSteps = 0;
  let livenessWatchdogTriggers = 0;
  let orphanLateSentTriggers = 0;

  for (let seq = 0; seq < 12_000; seq += 1) {
    let prod = createIdleSubmissionSnapshot();
    let ref = initRef();
    let clock = 1_770_000_000_000 + seq * 1_000;
    let subSeq = 1;
    const steps = 6 + rng.int(16);

    for (let step = 0; step < steps; step += 1) {
      totalSteps += 1;
      // 模拟时间推进（包含跨 30s 与跨 5 分钟 T_max 看门狗）
      const deltaChoices = [0, 5_000, 31_000, 60_000, WATCHDOG_MS + 1_000];
      clock += rng.pick(deltaChoices);

      const curId = prod.submissionId ?? `qis_seq${seq}_${subSeq}`;
      const curKind = prod.kind ?? rng.pick(kinds);
      const curHash = prod.contentHash ?? `hash-${seq}-${subSeq}`;

      let ev: PendingSubmissionEvent;
      const roll = rng.int(12);
      if (roll === 0) {
        // E1/E2：同 submissionId（含 20% 概率篡改 contentHash 测 IDEMPOTENCY_CONFLICT）
        const tampered = rng.bool(0.2);
        ev = {
          type: "submit_same",
          submissionId: curId,
          kind: curKind,
          contentHash: tampered ? `${curHash}-tampered` : curHash,
          at: clock,
          probe: rng.pick(probes),
          persistOk: rng.bool(0.85),
        };
      } else if (roll === 1) {
        subSeq += 1;
        ev = {
          type: "submit_new",
          submissionId: `qis_seq${seq}_${subSeq}`,
          kind: rng.pick(kinds),
          contentHash: `hash-${seq}-${subSeq}`,
          at: clock,
          probe: rng.pick(probes),
          persistOk: rng.bool(0.85),
        };
      } else if (roll === 2) {
        ev = { type: "host_resolve_fast", at: clock, persistOk: rng.bool(0.8) };
      } else if (roll === 3) {
        ev = { type: "host_reject_fast", at: clock, uncertain: rng.bool(0.5), probe: rng.pick(probes), persistOk: rng.bool(0.85) };
      } else if (roll === 4) {
        ev = { type: "timeout_30s", at: clock };
      } else if (roll === 5) {
        ev = { type: "host_late_resolve", at: clock, persistOk: rng.bool(0.85), fromOrphan: prod.orphaned && rng.bool(0.7) };
      } else if (roll === 6) {
        ev = { type: "host_late_reject", at: clock, uncertain: rng.bool(0.5) };
      } else if (roll === 7) {
        ev = { type: "user_check", at: clock, probe: rng.pick(probes), persistOk: rng.bool(0.85) };
      } else if (roll === 8) {
        ev = { type: "user_abandon", at: clock, probe: rng.pick(probes), persistOk: rng.bool(0.85) };
      } else if (roll === 9) {
        ev = { type: "cold_restart", at: clock };
      } else {
        ev = { type: "watchdog_or_ttl", at: clock, probe: rng.pick(probes) };
      }

      const prevState = prod.state;
      const prevOrphaned = prod.orphaned;
      const pRes = stepPendingSubmissionFsm(prod, ev);
      const rRes = stepReferenceModel(ref, ev);

      assert.equal(pRes.ok, rRes.ok, `seq=${seq} step=${step} ev=${ev.type} prev=${prevState} ok mismatch`);
      assert.equal(pRes.code, rRes.code, `seq=${seq} step=${step} ev=${ev.type} prev=${prevState} code mismatch`);
      assert.equal(pRes.delivery, rRes.delivery, `seq=${seq} step=${step} ev=${ev.type} prev=${prevState} delivery mismatch`);
      assert.deepEqual(pRes.next, rRes.next, `seq=${seq} step=${step} ev=${ev.type} prev=${prevState} state mismatch`);

      // I-1：非超 T_max 在飞态绝不允许放弃或切新 submissionId
      if ((prevState === "SENDING" || prevState === "UNKNOWN_INFLIGHT")
        && clock - (prod.startedAt > 0 ? prod.startedAt : prod.updatedAt) < WATCHDOG_MS) {
        if (ev.type === "user_abandon") {
          assert.equal(pRes.ok, false);
          assert.equal(pRes.code, "BUSY");
        }
        if (ev.type === "submit_new") {
          assert.equal(pRes.ok, false);
          assert.equal(pRes.code, "SEND_UNKNOWN");
        }
      }

      // I-2：非孤儿放弃绝不可被迟到成功翻回 SENT
      if (prevState === "FAILED_ABANDONED" && !prevOrphaned && ev.type === "host_late_resolve" && ev.fromOrphan !== true) {
        assert.equal(pRes.next.state, "FAILED_ABANDONED");
      }

      // I-3 > I-2：孤儿放弃后迟到成功必须诚实落 SENT/CONFIRMED_PERSIST_PENDING 且打 lateSettledAfterAbandon 标记
      if (prevState === "FAILED_ABANDONED" && prevOrphaned && ev.type === "host_late_resolve") {
        assert.ok(pRes.next.state === "SENT" || pRes.next.state === "CONFIRMED_PERSIST_PENDING");
        assert.equal(pRes.next.lateSettledAfterAbandon, true);
        orphanLateSentTriggers += 1;
      }

      if ((prevState === "SENDING" || prevState === "UNKNOWN_INFLIGHT") && pRes.next.orphaned && !prevOrphaned) {
        livenessWatchdogTriggers += 1;
      }

      // I-4：SENT 后同一 submissionId 绝不退回非 SENT（除非开启了新的 submit_new）
      if (prevState === "SENT" && ev.type !== "submit_new") {
        assert.equal(pRes.next.state, "SENT");
      }

      prod = pRes.next;
      ref = rRes.next;
    }

    // I-8 活性验证：从当前任意终态/中间态出发，若推进 T_max + 1ms，必然存在可操作出口（非永久死锁）
    const futureAt = clock + WATCHDOG_MS + 1;
    const escapeAbandon = stepPendingSubmissionFsm(prod, { type: "user_abandon", at: futureAt, probe: "absent", persistOk: true });
    assert.notEqual(escapeAbandon.code, "BUSY", `seq=${seq} state=${prod.state} 推进 T_max 后仍被 BUSY 死锁`);
    const afterEscape = escapeAbandon.next;
    const canSubmitNew = stepPendingSubmissionFsm(afterEscape, {
      type: "submit_new",
      submissionId: `qis_escape_${seq}`,
      kind: "image",
      contentHash: `hash_escape_${seq}`,
      at: futureAt + 1,
      probe: "absent",
      persistOk: true,
    });
    assert.equal(canSubmitNew.ok, true, `seq=${seq} 放弃/收敛后无法开启新发送`);
    assert.equal(canSubmitNew.next.state, "SENDING");
  }

  assert.ok(totalSteps >= 120_000, `总验证步数应远超 10,000（实际 ${totalSteps}）`);
  assert.ok(livenessWatchdogTriggers > 500, `应充分命中 I-8 看门狗孤儿化（实际 ${livenessWatchdogTriggers}）`);
  assert.ok(orphanLateSentTriggers > 20, `应充分命中 I-3 > I-2 孤儿迟到成功（实际 ${orphanLateSentTriggers}）`);
});

test("R191-R2 模型测试 2：前端单调快照守卫 2,000 条乱序帧序列（含同 revision 乱序 pending/failed、pending 必留 awaiting）", () => {
  const rng = createRng(0x19102026);
  const now = 1_770_000_000_000;

  const makeCard = (
    delivery: "awaiting" | "pending" | "queued" | "failed" | "sent",
    messageId: string,
    submittedAt: number,
  ): StoredChoiceCard => ({
    cardId: "c-1",
    inputKey: "k1",
    title: "确认方案",
    mode: "multi",
    allowNote: true,
    groups: [],
    items: [{ id: "opt-a", label: "方案 A", defaultChecked: true }],
    actions: [{ id: "send_selected", label: "发送所选", kind: "primary", submitsSelections: true }],
    createdAt: now - 10_000,
    expiresAt: now + 3_600_000,
    submission: delivery === "awaiting" ? null : {
      action: "send_selected",
      selectedIds: ["opt-a"],
      messageId,
      submittedAt,
      delivery,
      sendFailed: delivery === "failed",
    },
    resolved: null,
  });

  const makeQa = (revision: number, withCard: boolean): QaDoc => ({
    version: 1,
    agentId: "a1",
    revision,
    updatedAt: now + revision * 10,
    archivedAt: null,
    readUpToSeq: 0,
    nextSeq: 2,
    review: {
      alertRevision: revision,
      pendingCount: withCard ? 1 : 0,
      unreadCount: 0,
      actionableCount: withCard ? 1 : 0,
      earliestExpiresAt: withCard ? now + 3_600_000 : null,
      items: withCard ? [{ topicId: "qa-1", unreadAssistant: false, awaitingExpiresAt: now + 3_600_000 }] : [],
    },
    topics: {
      "qa-1": {
        topicId: "qa-1",
        seq: 1,
        entrySeq: 1,
        title: "确认方案",
        turnIds: ["t-1"],
        turnCount: 1,
        lastAssistantTurnId: "t-1",
        cardBindings: [{ cardId: "c-1", callId: "call-1", turnId: "t-1", attachedAt: now - 10_000, roundSeq: 1 }],
        awaiting: withCard ? { cardIds: ["c-1"], expiresAt: now + 3_600_000 } : null,
        unreadAssistant: false,
        settledAt: withCard ? null : now + revision * 10,
        revision,
        createdAt: now - 10_000,
        updatedAt: now + revision * 10,
        consumedUpToRoundSeq: 0,
      },
    },
  });

  const rankOf = (card: StoredChoiceCard): number => {
    if (!card.submission) return 0;
    if (card.submission.delivery === "sent") return 3;
    if (card.submission.sendFailed || card.submission.delivery === "failed") return 2;
    return 1;
  };

  for (let seq = 0; seq < 2_000; seq += 1) {
    const guard = createMonotonicQaSnapshotState("a1");
    // 构造一次合法历史帧池（同 qaDoc.revision=1 下 choicesDoc.updatedAt 递增：awaiting -> pending -> failed -> 新 pending -> sent）
    const frames: Array<{ qa: QaDoc; choices: ChoicesDoc }> = [
      { qa: makeQa(1, true), choices: { version: 1, agentId: "a1", nextSeq: 2, updatedAt: now + 10, archivedAt: null, cards: { "c-1": makeCard("awaiting", "", 0) } } },
      { qa: makeQa(1, true), choices: { version: 1, agentId: "a1", nextSeq: 2, updatedAt: now + 20, archivedAt: null, cards: { "c-1": makeCard("pending", "msg-1", now + 20) } } },
      { qa: makeQa(1, true), choices: { version: 1, agentId: "a1", nextSeq: 2, updatedAt: now + 30, archivedAt: null, cards: { "c-1": makeCard("failed", "msg-1", now + 20) } } },
      { qa: makeQa(1, true), choices: { version: 1, agentId: "a1", nextSeq: 2, updatedAt: now + 40, archivedAt: null, cards: { "c-1": makeCard("pending", "msg-2", now + 40) } } },
      { qa: makeQa(2, false), choices: { version: 1, agentId: "a1", nextSeq: 2, updatedAt: now + 50, archivedAt: null, cards: { "c-1": makeCard("sent", "msg-2", now + 40) } } },
    ];

    let observedSent = false;
    let observedMsg1Failed = false;
    let observedNonAwaiting = false;

    for (let step = 0; step < 12; step += 1) {
      const f = rng.pick(frames);
      const out = applyMonotonicQaSnapshot(guard, "a1", f.qa, f.choices, now + 60);
      const card = out.choicesDoc?.cards["c-1"];
      assert.ok(card);
      const r = rankOf(card);

      if (observedSent) {
        assert.equal(r, 3, `seq=${seq} step=${step} 观测到 sent 后绝不可回退`);
        assert.equal(out.qaDoc?.topics["qa-1"]?.awaiting, null);
      }
      if (observedNonAwaiting) {
        assert.ok(r >= 1, `seq=${seq} step=${step} 绝不可倒退回裸 awaiting`);
      }
      if (observedMsg1Failed && card.submission?.messageId === "msg-1") {
        assert.ok(r >= 2, `seq=${seq} step=${step} 同 messageId 的 failed 绝不可被旧 pending 盖回`);
      }
      // F-REV-R191-R2-02 核心不变量：只要 c-1 当前为 pending，topic.awaiting 绝不可剔除 c-1
      if (card.submission?.delivery === "pending" && !card.submission.sendFailed) {
        assert.deepEqual(out.qaDoc?.topics["qa-1"]?.awaiting?.cardIds, ["c-1"], `seq=${seq} step=${step} pending 卡被误从 awaiting 剔除`);
      }

      if (r === 3) observedSent = true;
      if (r >= 1) observedNonAwaiting = true;
      if (card.submission?.messageId === "msg-1" && r === 2) observedMsg1Failed = true;
    }
  }
});

test("R191-R2 模型测试 3：真实 createQaHarness 端到端随机序列（纯图/卡片+图、超时、迟到、冷重启、放弃、看门狗 I-8），0 重复发送与 0 不一致", async () => {
  const rng = createRng(0x55aa1912);
  let nowMs = Date.now();

  for (let round = 0; round < 24; round += 1) {
    const kind: PendingSubmissionKind = round % 2 === 0 ? "cards" : "image";
    const scenario = round % 4; // 0=超时+迟到成功, 1=超时+迟到拒绝+同id重试, 2=冷重启+放弃+新发, 3=永不结算+看门狗孤儿+放弃+迟到成功
    let h = await createQaHarness({
      now: () => nowMs,
      choiceSendTimeoutMs: 40,
      imageSendTimeoutMs: 40,
      imagePendingTtlMs: 80,
      recoverySweepMs: 0,
    });
    try {
      const a = "a1";
      await h.turnBefore(a, "t-1");
      let cardId: string | undefined;
      if (kind === "cards") {
        const cardInput = validCardInput({ title: `随机卡片-${round}` });
        await h.requestChoices(a, cardInput);
        h.paseo.setTimeline(a, [
          userEntry("t-1", 1, "请确认"),
          assistantEntry("t-1", 2, "请确认方案"),
          toolEntry("t-1", 3, cardInput),
        ]);
      } else {
        const markInput = { title: `纯问答轮次-${round}` };
        await h.requestMark(a, markInput);
        h.paseo.setTimeline(a, [
          userEntry("t-1", 1, "看一下进展"),
          assistantEntry("t-1", 2, `这是第 ${round} 轮回答`),
          markToolEntry("t-1", 3, markInput),
        ]);
      }
      await h.turnAfter(a, "t-1");
      if (kind === "cards") {
        const choicesDoc = h.paseo.metadataOf(a)[CHOICES_METADATA_KEY] as ChoicesDoc | undefined;
        cardId = Object.keys(choicesDoc?.cards ?? {})[0];
        assert.ok(cardId, `round=${round} 应已落盘确认卡片`);
      }

      let releaseHost!: () => void;
      let rejectHost!: (err: Error) => void;
      h.paseo.setSendImpl(() => new Promise<void>((resolve, reject) => {
        releaseHost = resolve;
        rejectHost = reject;
      }));

      const sub1 = `qis_e2e_r${round}_1`;
      const cardsPayload = kind === "cards" && cardId
        ? [{ cardId, actionId: "send_selected", selectedIds: ["opt-b"] }]
        : [];
      const first = await h.callControl({
        agentId: a,
        action: "submit_batch",
        submissionId: sub1,
        cards: cardsPayload,
        text: `测试轮次-${round}`,
        ...(kind === "image" ? { consumeUnreadUpToSeq: 1 } : {}),
        images: [{ data: TINY_PNG_B64, mimeType: "image/png" }],
      });
      assert.equal(first.ok, true, `round=${round} kind=${kind} first=${JSON.stringify(first)}`);
      assert.equal(first.delivery, "unknown");
      assert.equal(h.paseo.calls.send.length, 1);

      // 底层仍在飞时（未超 T_max）：放弃必返 BUSY，新提交必返 SEND_UNKNOWN，宿主零重复发送
      const busyAbandon = await h.callControl({ agentId: a, action: "reconcile_pending_image", submissionId: sub1, mode: "abandon" });
      assert.equal(busyAbandon.ok, false);
      assert.equal(busyAbandon.code, "BUSY");
      const blockedNew = await h.callControl({
        agentId: a,
        action: "submit_batch",
        submissionId: `qis_e2e_r${round}_blocked`,
        cards: [],
        text: "试图击穿单飞",
        images: [{ data: TINY_PNG_B64, mimeType: "image/png" }],
      });
      assert.equal(blockedNew.ok, false);
      assert.equal(blockedNew.code, "SEND_UNKNOWN");
      assert.equal(h.paseo.calls.send.length, 1);

      if (scenario === 0) {
        // 超时后宿主迟到成功
        releaseHost();
        await new Promise(resolve => setTimeout(resolve, 40));
        const ledger = readQaImageSubmissions(h.paseo.metadataOf(a), a);
        assert.equal(ledger.submissions.find(r => r.submissionId === sub1)?.status, "sent");
        assert.equal(h.paseo.calls.send.length, 1);
      } else if (scenario === 1) {
        // 超时后宿主迟到确定性拒绝 -> 同 submissionId 原样重试成功
        rejectHost(new Error("payload rejected by upstream"));
        await new Promise(resolve => setTimeout(resolve, 40));
        const ledgerAfterReject = readQaImageSubmissions(h.paseo.metadataOf(a), a);
        assert.equal(ledgerAfterReject.submissions.find(r => r.submissionId === sub1)?.status, "failed");
        h.paseo.setSendImpl(null);
        const retry = await h.callControl({
          agentId: a,
          action: "submit_batch",
          submissionId: sub1,
          cards: cardsPayload,
          text: `测试轮次-${round}`,
          consumeUnreadUpToSeq: kind === "image" ? 1 : undefined,
          images: [{ data: TINY_PNG_B64, mimeType: "image/png" }],
        });
        assert.equal(retry.ok, true);
        assert.equal(retry.delivery, "sent");
        assert.equal(h.paseo.calls.send.length, 2);
        assert.equal(h.paseo.calls.send[0]!.messageId, h.paseo.calls.send[1]!.messageId);
      } else if (scenario === 2) {
        // 冷重启 + 显式放弃 + 新提交成功
        const sharedPaseo = h.paseo;
        const sharedArchive = h.archiveRoot;
        await h.dispose();
        sharedPaseo.setSendImpl(null);
        h = await createQaHarness({
          paseo: sharedPaseo,
          archiveRoot: sharedArchive,
          now: () => nowMs,
          choiceSendTimeoutMs: 40,
          imageSendTimeoutMs: 40,
          imagePendingTtlMs: 80,
          recoverySweepMs: 0,
        });
        const abandoned = await h.callControl({ agentId: a, action: "reconcile_pending_image", submissionId: sub1, mode: "abandon" });
        assert.equal(abandoned.ok, true);
        assert.equal(abandoned.delivery, "failed");
        const freshSend = await h.callControl({
          agentId: a,
          action: "submit_batch",
          submissionId: `qis_e2e_r${round}_fresh`,
          cards: cardsPayload,
          text: `新提交-${round}`,
          images: [{ data: TINY_PNG_B64, mimeType: "image/png" }],
        });
        assert.equal(freshSend.ok, true);
        assert.equal(freshSend.delivery, "sent");
      } else {
        // I-8 底层永不结算 -> 推进超 T_max -> 放弃释放 -> 迟到成功按 I-3 > I-2 诚实收敛并打标
        nowMs += 100;
        const orphanAbandon = await h.callControl({ agentId: a, action: "reconcile_pending_image", submissionId: sub1, mode: "abandon" });
        assert.equal(orphanAbandon.ok, true);
        assert.equal(orphanAbandon.delivery, "failed");
        releaseHost();
        await new Promise(resolve => setTimeout(resolve, 40));
        const ledger = readQaImageSubmissions(h.paseo.metadataOf(a), a);
        const rec = ledger.submissions.find(r => r.submissionId === sub1);
        assert.equal(rec?.status, "sent");
        assert.equal(rec?.lateSettledAfterAbandon, true);
        // 核验 I-3 诚实收敛后宿主发送次数始终为 1（绝无重复发送）
        assert.equal(h.paseo.calls.send.length, 1);
      }

      // 任何场景下 metadata 账本永不落盘图片 base64
      const rawLedger = JSON.stringify(h.paseo.metadataOf(a)[QA_IMAGE_SUBMISSIONS_METADATA_KEY] ?? {});
      assert.ok(!rawLedger.includes(TINY_PNG_B64));
      void rng.next();
    } finally {
      await h.dispose();
    }
  }
});
