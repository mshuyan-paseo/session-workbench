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
import { createQaHarness, createFakeQaPaseo, assistantEntry, markToolEntry, toolEntry, userEntry, validCardInput } from "./helpers.ts";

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
    // 构造一次合法历史帧池（含 F-REV-R191-R3-03 同 messageId 失败后原样一键重试：failed(30) -> 同 msg-1 pending(35)/queued(36) -> 新 msg-2 pending(40) -> sent(50)）
    const frames: Array<{ qa: QaDoc; choices: ChoicesDoc }> = [
      { qa: makeQa(1, true), choices: { version: 1, agentId: "a1", nextSeq: 2, updatedAt: now + 10, archivedAt: null, cards: { "c-1": makeCard("awaiting", "", 0) } } },
      { qa: makeQa(1, true), choices: { version: 1, agentId: "a1", nextSeq: 2, updatedAt: now + 20, archivedAt: null, cards: { "c-1": makeCard("pending", "msg-1", now + 20) } } },
      { qa: makeQa(1, true), choices: { version: 1, agentId: "a1", nextSeq: 2, updatedAt: now + 30, archivedAt: null, cards: { "c-1": makeCard("failed", "msg-1", now + 20) } } },
      // 同 messageId 原样重试（updatedAt 严格递增至 35）
      { qa: makeQa(1, true), choices: { version: 1, agentId: "a1", nextSeq: 2, updatedAt: now + 35, archivedAt: null, cards: { "c-1": makeCard("pending", "msg-1", now + 20) } } },
      // 同 messageId R184 无图原样重试（qaDoc.revision 前进或 updatedAt 递增至 36）
      { qa: makeQa(1, true), choices: { version: 1, agentId: "a1", nextSeq: 2, updatedAt: now + 36, archivedAt: null, cards: { "c-1": makeCard("queued", "msg-1", now + 20) } } },
      { qa: makeQa(1, true), choices: { version: 1, agentId: "a1", nextSeq: 2, updatedAt: now + 40, archivedAt: null, cards: { "c-1": makeCard("pending", "msg-2", now + 40) } } },
      { qa: makeQa(2, false), choices: { version: 1, agentId: "a1", nextSeq: 2, updatedAt: now + 50, archivedAt: null, cards: { "c-1": makeCard("sent", "msg-2", now + 40) } } },
    ];

    let observedSent = false;
    let observedNonAwaiting = false;
    let maxUpdatedAt = 0;

    for (let step = 0; step < 14; step += 1) {
      const f = rng.pick(frames);
      const out = applyMonotonicQaSnapshot(guard, "a1", f.qa, f.choices, now + 60);
      const card = out.choicesDoc?.cards["c-1"];
      assert.ok(card);
      const r = rankOf(card);
      const outUpdatedAt = out.choicesDoc?.updatedAt ?? 0;

      if (observedSent) {
        assert.equal(r, 3, `seq=${seq} step=${step} 观测到 sent 后绝不可回退`);
        assert.equal(out.qaDoc?.topics["qa-1"]?.awaiting, null);
      }
      if (observedNonAwaiting) {
        assert.ok(r >= 1, `seq=${seq} step=${step} 绝不可倒退回裸 awaiting`);
      }
      assert.ok(outUpdatedAt >= maxUpdatedAt, `seq=${seq} step=${step} choicesDoc.updatedAt 绝不倒退`);
      // F-REV-R191-R2-02 核心不变量：只要 c-1 当前为 pending，topic.awaiting 绝不可剔除 c-1
      if (card.submission?.delivery === "pending" && !card.submission.sendFailed) {
        assert.deepEqual(out.qaDoc?.topics["qa-1"]?.awaiting?.cardIds, ["c-1"], `seq=${seq} step=${step} pending 卡被误从 awaiting 剔除`);
      }

      if (r === 3) observedSent = true;
      if (r >= 1) observedNonAwaiting = true;
      if (outUpdatedAt > maxUpdatedAt) maxUpdatedAt = outUpdatedAt;
    }

    // 显式验证 F-REV-R191-R3-03：fresh 守卫下同 messageId failed(30) → 乱序旧 pending(20) 必拦；合法重试 pending(35) 必放行
    const gRetry = createMonotonicQaSnapshotState("a1");
    applyMonotonicQaSnapshot(gRetry, "a1", frames[2]!.qa, frames[2]!.choices, now + 60);
    const staleBack = applyMonotonicQaSnapshot(gRetry, "a1", frames[1]!.qa, frames[1]!.choices, now + 60);
    assert.equal(staleBack.choicesDoc?.cards["c-1"]?.submission?.delivery, "failed");
    const validRetry = applyMonotonicQaSnapshot(gRetry, "a1", frames[3]!.qa, frames[3]!.choices, now + 60);
    assert.equal(validRetry.choicesDoc?.cards["c-1"]?.submission?.delivery, "pending");
  }
});

class VirtualClock {
  now: number;
  private nextId = 1;
  private timers = new Map<number, { at: number; cb: () => void }>();
  constructor(initial: number) { this.now = initial; }
  setTimer = (cb: () => void, ms: number): number => {
    const id = this.nextId++;
    this.timers.set(id, { at: this.now + Math.max(0, ms), cb });
    return id;
  };
  clearTimer = (handle: unknown): void => {
    if (typeof handle === "number") this.timers.delete(handle);
  };
  async advance(ms: number): Promise<void> {
    const target = this.now + ms;
    while (true) {
      let nextId: number | null = null;
      let nextAt = Infinity;
      for (const [id, t] of this.timers) {
        if (t.at <= target && t.at < nextAt) { nextAt = t.at; nextId = id; }
      }
      if (nextId === null) break;
      const entry = this.timers.get(nextId)!;
      this.timers.delete(nextId);
      this.now = entry.at;
      entry.cb();
      for (let i = 0; i < 4; i += 1) await Promise.resolve();
    }
    this.now = target;
    for (let i = 0; i < 4; i += 1) await Promise.resolve();
  }
}

async function flushMicrotasks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve();
}

test("R191-R2/R3 模型测试 3（S-REV-R191-R3-02）：200 条带种子随机事件序列直接驱动真实 createImageSubmissionCoordinator + 虚拟时钟，与独立参考模型 0 不一致", async () => {
  const rng = createRng(0x55aa1913);
  const SEND_TIMEOUT = 30_000;
  const WATCHDOG = QA_IMAGE_TRANSPORT_WATCHDOG_MS;
  let totalCoordinatorSteps = 0;
  let submitSameDuringInflightHits = 0;
  let coldRestartSubmitNewHits = 0;
  let watchdogOrphanHits = 0;

  for (let seq = 0; seq < 240; seq += 1) {
    const kind: PendingSubmissionKind = seq % 2 === 0 ? "cards" : "image";
    const clock = new VirtualClock(Date.now() + seq * 1_000_000);
    const paseo = createFakeQaPaseo();
    const a = "a1";
    let h = await createQaHarness({
      paseo,
      now: () => clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      choiceSendTimeoutMs: SEND_TIMEOUT,
      imageSendTimeoutMs: SEND_TIMEOUT,
      imagePendingTtlMs: WATCHDOG,
      recoverySweepMs: 0,
    });
    const sharedArchive = h.archiveRoot;
    // R235：模型测试的纯问答 mark_qa_topic 入栏正控代表长任务运行中（回答可能被后续输出刷走）的会话，补充真实运行态快照。
    paseo.ensure(a).waitingOn = 1;
    try {
      await h.turnBefore(a, "t-1");
      let cardId: string | undefined;
      if (kind === "cards") {
        const cardInput = validCardInput({ title: `随机协调器卡-${seq}` });
        await h.requestChoices(a, cardInput);
        paseo.setTimeline(a, [
          userEntry("t-1", 1, "请确认"),
          assistantEntry("t-1", 2, "请确认方案"),
          toolEntry("t-1", 3, cardInput),
        ]);
      } else {
        const markInput = { title: `随机协调器纯问答-${seq}` };
        await h.requestMark(a, markInput);
        paseo.setTimeline(a, [
          userEntry("t-1", 1, "看一下进展"),
          assistantEntry("t-1", 2, `回答-${seq}`),
          markToolEntry("t-1", 3, markInput),
        ]);
      }
      await h.turnAfter(a, "t-1");
      if (kind === "cards") {
        const choicesDoc = paseo.metadataOf(a)[CHOICES_METADATA_KEY] as ChoicesDoc | undefined;
        cardId = Object.keys(choicesDoc?.cards ?? {})[0];
        assert.ok(cardId);
      }

      // 跟踪当前活跃提交（参考模型 + 挂起中的宿主 send 回调）
      let ref = initRef();
      let subSeq = 1;
      let curSubId = `qis_rand_${seq}_${subSeq}`;
      let curText = `正文-${seq}-${subSeq}`;
      let curCards = kind === "cards" && cardId ? [{ cardId, actionId: "send_selected", selectedIds: ["opt-b"] }] : [];
      let curHash = `h-${seq}-${subSeq}`;
      type ActiveHostSend = {
        messageId: string;
        resolve: () => void;
        reject: (err: Error) => void;
        settled: boolean;
        orphaned: boolean;
      };
      const hostSendRef: { current: ActiveHostSend | null } = { current: null };
      let hostDeliveredIds = new Set<string>();
      let expectedHostSends = 0;

      const installHungSend = () => {
        paseo.setSendImpl((_agentId, _text, opts) => new Promise<void>((resolve, reject) => {
          hostSendRef.current = {
            messageId: String(opts?.messageId ?? ""),
            resolve,
            reject,
            settled: false,
            orphaned: false,
          };
        }));
      };

      const startSubmissionAndTimeout = async () => {
        hostSendRef.current = null;
        installHungSend();
        const pendingCall = h.callControl({
          agentId: a,
          action: "submit_batch",
          submissionId: curSubId,
          cards: curCards,
          text: curText,
          ...(kind === "image" ? { consumeUnreadUpToSeq: 1 } : {}),
          images: [{ data: TINY_PNG_B64, mimeType: "image/png" }],
        });
        for (let i = 0; i < 20 && !hostSendRef.current; i += 1) await flushMicrotasks(4);
        assert.ok(hostSendRef.current, `seq=${seq} 宿主 send 应已启动`);
        expectedHostSends += 1;
        assert.equal(paseo.calls.send.length, expectedHostSends);

        const r1 = stepReferenceModel(ref, { type: "submit_same", submissionId: curSubId, kind, contentHash: curHash, at: clock.now });
        assert.equal(r1.ok, true);
        ref = r1.next;

        await clock.advance(SEND_TIMEOUT);
        const receipt = await pendingCall;
        assert.equal(receipt.ok, true, `seq=${seq} receipt=${JSON.stringify(receipt)}`);
        assert.equal(receipt.delivery, "unknown");
        const r2 = stepReferenceModel(ref, { type: "timeout_30s", at: clock.now });
        ref = r2.next;
      };

      // 起手：挂起超时进入 UNKNOWN_INFLIGHT
      await startSubmissionAndTimeout();
      const firstUpdatedAt = readQaImageSubmissions(paseo.metadataOf(a), a).submissions.find(r => r.submissionId === curSubId)?.updatedAt;
      assert.ok(typeof firstUpdatedAt === "number");

      const steps = 4 + rng.int(5);
      for (let step = 0; step < steps; step += 1) {
        totalCoordinatorSteps += 1;
        const action = rng.pick([
          "submit_same",
          "submit_new",
          "advance_mid",
          "advance_watchdog",
          "check",
          "abandon",
          "cold_restart",
          "late_resolve",
          "late_reject",
        ] as const);

        if (action === "advance_mid") {
          await clock.advance(90_000);
          continue;
        }
        if (action === "advance_watchdog") {
          await clock.advance(WATCHDOG + 1_000);
          continue;
        }

        if (action === "submit_same") {
          if (ref.state === "UNKNOWN_INFLIGHT") {
            submitSameDuringInflightHits += 1;
            const beforeUpd = readQaImageSubmissions(paseo.metadataOf(a), a).submissions.find(r => r.submissionId === curSubId)?.updatedAt;
            const res = await h.callControl({
              agentId: a,
              action: "submit_batch",
              submissionId: curSubId,
              cards: curCards,
              text: curText,
              ...(kind === "image" ? { consumeUnreadUpToSeq: 1 } : {}),
              images: [{ data: TINY_PNG_B64, mimeType: "image/png" }],
            });
            const afterUpd = readQaImageSubmissions(paseo.metadataOf(a), a).submissions.find(r => r.submissionId === curSubId)?.updatedAt;
            assert.equal(res.ok, true);
            assert.equal(res.delivery, "unknown");
            assert.equal(afterUpd, beforeUpd, `seq=${seq} F-REV-R191-R3-02: UNKNOWN_INFLIGHT 期间 submit_same 绝不可覆写账本 updatedAt`);
            assert.equal(paseo.calls.send.length, expectedHostSends, "UNKNOWN_INFLIGHT 期间 submit_same 绝不重发");
          } else if (ref.state === "FAILED_REJECTED") {
            await startSubmissionAndTimeout();
          } else if (ref.state === "FAILED_ABANDONED") {
            const res = await h.callControl({
              agentId: a,
              action: "submit_batch",
              submissionId: curSubId,
              cards: curCards,
              text: curText,
              ...(kind === "image" ? { consumeUnreadUpToSeq: 1 } : {}),
              images: [{ data: TINY_PNG_B64, mimeType: "image/png" }],
            });
            assert.equal(res.ok, false);
            assert.equal(res.code, "IDEMPOTENCY_CONFLICT");
          }
        } else if (action === "submit_new") {
          const newId = `qis_rand_${seq}_new_${step}`;
          const newText = `新提交-${seq}-${step}`;
          const curSend = hostSendRef.current;
          const probe: ProbeOutcome = curSend && hostDeliveredIds.has(curSend.messageId) ? "delivered" : "absent";
          const expected = stepReferenceModel(ref, {
            type: "submit_new",
            submissionId: newId,
            kind: "image",
            contentHash: `h-new-${step}`,
            at: clock.now,
            probe,
            watchdogMs: WATCHDOG,
          });
          if (!expected.ok) {
            if (ref.state === "UNKNOWN_SETTLED") coldRestartSubmitNewHits += 1;
            const res = await h.callControl({
              agentId: a,
              action: "submit_batch",
              submissionId: newId,
              cards: [],
              text: newText,
              images: [{ data: TINY_PNG_B64, mimeType: "image/png" }],
            });
            assert.equal(res.ok, false, `seq=${seq} step=${step} refState=${ref.state} res=${JSON.stringify(res)}`);
            assert.equal(res.code, expected.code);
            assert.equal(paseo.calls.send.length, expectedHostSends, "被拒绝的 submit_new 绝不可调用宿主 send");
            ref = expected.next;
          }
        } else if (action === "check" || action === "abandon") {
          const curSend = hostSendRef.current;
          const probe: ProbeOutcome = curSend && hostDeliveredIds.has(curSend.messageId) ? "delivered" : "absent";
          const expected = stepReferenceModel(ref, {
            type: action === "abandon" ? "user_abandon" : "user_check",
            at: clock.now,
            probe,
            watchdogMs: WATCHDOG,
          });
          const res = await h.callControl({
            agentId: a,
            action: "reconcile_pending_image",
            submissionId: curSubId,
            mode: action,
          });
          assert.equal(res.ok, expected.ok, `seq=${seq} step=${step} action=${action} ref=${ref.state} res=${JSON.stringify(res)}`);
          if (!expected.ok) {
            assert.equal(res.code, expected.code);
          } else {
            assert.equal(res.delivery, expected.delivery);
          }
          if (expected.next.orphaned && !ref.orphaned) {
            watchdogOrphanHits += 1;
            if (hostSendRef.current) hostSendRef.current.orphaned = true;
          }
          ref = expected.next;
        } else if (action === "cold_restart") {
          if (ref.state === "UNKNOWN_INFLIGHT" || ref.state === "SENDING") {
            await h.dispose();
            hostSendRef.current = null;
            h = await createQaHarness({
              paseo,
              archiveRoot: sharedArchive,
              now: () => clock.now,
              setTimer: clock.setTimer,
              clearTimer: clock.clearTimer,
              choiceSendTimeoutMs: SEND_TIMEOUT,
              imageSendTimeoutMs: SEND_TIMEOUT,
              imagePendingTtlMs: WATCHDOG,
              recoverySweepMs: 0,
            });
            ref = stepReferenceModel(ref, { type: "cold_restart", at: clock.now }).next;
          }
        } else if (action === "late_resolve") {
          const curSend = hostSendRef.current;
          if (curSend && !curSend.settled) {
            curSend.settled = true;
            hostDeliveredIds.add(curSend.messageId);
            paseo.setTimeline(a, [userEntry("t-1", 99, curText, { messageId: curSend.messageId })]);
            const fromOrphan = curSend.orphaned;
            curSend.resolve();
            await flushMicrotasks(20);
            ref = stepReferenceModel(ref, { type: "host_late_resolve", at: clock.now, persistOk: true, fromOrphan }).next;
          }
        } else if (action === "late_reject") {
          const curSend = hostSendRef.current;
          if (curSend && !curSend.settled && !curSend.orphaned && ref.state === "UNKNOWN_INFLIGHT") {
            curSend.settled = true;
            curSend.reject(new Error("deterministic reject"));
            await flushMicrotasks(20);
            ref = stepReferenceModel(ref, { type: "host_late_reject", at: clock.now, uncertain: false }).next;
          }
        }

        // 每步与真实持久化账本比对状态 0 不一致
        const persistedRec = readQaImageSubmissions(paseo.metadataOf(a), a).submissions.find(r => r.submissionId === curSubId);
        assert.ok(persistedRec, `seq=${seq} step=${step} 持久化账本应包含当前记录`);
        if (ref.state === "SENT") {
          assert.equal(persistedRec.status, "sent", `seq=${seq} step=${step} ref=SENT 但账本=${persistedRec.status}`);
          if (ref.lateSettledAfterAbandon) assert.equal(persistedRec.lateSettledAfterAbandon, true);
        } else if (ref.state === "FAILED_REJECTED" || ref.state === "FAILED_ABANDONED") {
          assert.equal(persistedRec.status, "failed", `seq=${seq} step=${step} ref=${ref.state} 但账本=${persistedRec.status}`);
        } else if (ref.state === "UNKNOWN_INFLIGHT" || ref.state === "UNKNOWN_SETTLED") {
          assert.equal(persistedRec.status, "pending", `seq=${seq} step=${step} ref=${ref.state} 但账本=${persistedRec.status}`);
        }
      }

      // 任何序列下 metadata 永不泄漏图片 base64
      const rawLedger = JSON.stringify(paseo.metadataOf(a)[QA_IMAGE_SUBMISSIONS_METADATA_KEY] ?? {});
      assert.ok(!rawLedger.includes(TINY_PNG_B64));
    } finally {
      await h.dispose();
    }
  }

  assert.ok(totalCoordinatorSteps >= 1_000, `总真实协调器步数应 ≥1000（实际 ${totalCoordinatorSteps}）`);
  assert.ok(submitSameDuringInflightHits > 20, `应充分命中 UNKNOWN_INFLIGHT 穿插 submit_same（实际 ${submitSameDuringInflightHits}）`);
  assert.ok(coldRestartSubmitNewHits >= 10, `应充分命中冷重启后 submit_new 拦阻（实际 ${coldRestartSubmitNewHits}）`);
  assert.ok(watchdogOrphanHits > 10, `应充分命中真实看门狗孤儿化（实际 ${watchdogOrphanHits}）`);
});
