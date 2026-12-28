// Lightweight local lease lifecycle guardian for one trusted host/server identity.
// Renews active local leases, releases immediately on archive/close events, retries
// undeliverable releases, recovers after restart, and fails closed via onWriteGateClosed.
import { LeaseError } from './errors.mjs';
import { ACTIVE_NORMAL_STATES, normalizeOwner } from './schema.mjs';

export const DEFAULT_RENEW_INTERVAL_MS = 30_000;

const isPlainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

function requireIdentity(value, name) {
  if (typeof value !== 'string' || !value.trim() || CONTROL_RE.test(value)) {
    throw new LeaseError('INVALID_ARGUMENT', `${name} 必须是非空且不含控制字符的字符串`);
  }
  return value.trim();
}

export class LeaseAgent {
  constructor(options = {}) {
    if (!isPlainObject(options)) throw new LeaseError('INVALID_ARGUMENT', 'LeaseAgent 需要配置对象');
    const authority = options.authority;
    if (!authority || typeof authority.acquire !== 'function' || typeof authority.renew !== 'function'
      || typeof authority.release !== 'function' || typeof authority.listLeases !== 'function') {
      throw new LeaseError('INVALID_ARGUMENT', 'LeaseAgent 需要真实 GitCasAuthority 实例');
    }
    this.authority = authority;
    this.hostId = requireIdentity(options.hostId, 'hostId');
    this.serverId = requireIdentity(options.serverId, 'serverId');
    this.renewIntervalMs = options.renewIntervalMs ?? options.intervalMs ?? DEFAULT_RENEW_INTERVAL_MS;
    if (!Number.isSafeInteger(this.renewIntervalMs) || this.renewIntervalMs <= 0) {
      throw new LeaseError('INVALID_ARGUMENT', 'renewIntervalMs 必须是正整数毫秒');
    }
    this.clock = typeof options.clock === 'function' ? options.clock : () => Date.now();
    this.setIntervalFn = typeof options.setIntervalFn === 'function' ? options.setIntervalFn : setInterval;
    this.clearIntervalFn = typeof options.clearIntervalFn === 'function' ? options.clearIntervalFn : clearInterval;
    this.onWriteGateClosed = typeof options.onWriteGateClosed === 'function' ? options.onWriteGateClosed : null;
    this.onLeaseLost = typeof options.onLeaseLost === 'function' ? options.onLeaseLost : null;
    this.onEvent = typeof options.onEvent === 'function' ? options.onEvent : null;
    this.leases = new Map();
    this.pendingReleases = new Map();
    // P1-09 rework M2: release intents accepted while authority recovery is unavailable and no
    // capability/token is known yet. They are fulfilled by the next successful recovery.
    this.deferredReleases = new Map();
    this.gates = new Map();
    this._inflight = new Set();
    this._tickPromise = null;
    this._timer = null;
    this._started = false;
    this._listeners = [];
    this._onInterval = () => {
      const p = this.tick();
      return p.then(() => undefined, (error) => {
        this._emit('timer_error', { code: error?.code ?? 'UNKNOWN' });
      });
    };
    if (options.eventSource) {
      this.attachSessionEvents(options.eventSource, options.events ?? {});
    }
    if (options.autoStart !== false) this.start();
  }

  _now() {
    const value = this.clock();
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new LeaseError('INVALID_ARGUMENT', 'agent clock 必须返回有限毫秒时间戳');
    }
    return value;
  }

  _emit(event, payload) {
    if (!this.onEvent) return;
    try {
      const maybe = this.onEvent(event, payload);
      if (maybe && typeof maybe.then === 'function') maybe.catch(() => {});
    } catch {
      // Observability callbacks must never break lease lifecycle.
    }
  }

  _safeCallback(callback, ...args) {
    if (typeof callback !== 'function') return;
    try {
      const maybe = callback(...args);
      if (maybe && typeof maybe.then === 'function') maybe.catch(() => {});
    } catch {
      // Fail-closed state is already recorded in gates map before callback.
    }
  }

  _gate(domainId) {
    let gate = this.gates.get(domainId);
    if (!gate) {
      gate = { open: true, reason: null, closedAtMs: null, details: null };
      this.gates.set(domainId, gate);
    }
    return gate;
  }

  _resetGate(domainId) {
    this.gates.set(domainId, { open: true, reason: null, closedAtMs: null, details: null });
  }

  _closeGate(domainId, reason, details = {}) {
    const gate = this._gate(domainId);
    if (!gate.open) return false;
    const closedAtMs = details.nowMs ?? this._now();
    gate.open = false;
    gate.reason = reason;
    gate.closedAtMs = closedAtMs;
    gate.details = { ...details, nowMs: closedAtMs };
    const payload = { ...gate.details, domainId, reason };
    this._safeCallback(this.onWriteGateClosed, domainId, payload);
    this._emit('write_gate_closed', payload);
    return true;
  }

  /**
   * Deadline-driven local fail-closed: the gate needs NO timer tick and NO
   * network response. Once the injected clock reaches lastProvenLiveness + ttlMs,
   * the gate closes immediately (and its callback fires exactly once).
   */
  _evaluateDeadline(domainId, nowMs = this._now(), { trigger = 'DEADLINE', code = 'LOCAL_TTL_DEADLINE' } = {}) {
    const entry = this.leases.get(domainId);
    if (!entry || entry.inactive || entry.lost) return false;
    const gate = this._gate(domainId);
    if (!gate.open) return false;
    const ttlMs = entry.record.ttlMs;
    const deadlineMs = entry.lastSuccessAtMs + ttlMs;
    if (nowMs >= deadlineMs) {
      this._closeGate(domainId, 'RENEW_TTL_EXCEEDED', {
        nowMs,
        code,
        trigger,
        ttlMs,
        deadlineMs,
        elapsedMs: nowMs - entry.lastSuccessAtMs,
      });
      this._emit('local_ttl_deadline', { domainId, nowMs, deadlineMs, ttlMs, trigger });
      return true;
    }
    return false;
  }

  getGateState(domainId) {
    this._evaluateDeadline(domainId);
    const gate = this.gates.get(domainId);
    return gate ? { ...gate, details: gate.details ? { ...gate.details } : null } : { open: false, reason: 'NOT_TRACKED', closedAtMs: null, details: null };
  }

  isWriteOpen(domainId) {
    this._evaluateDeadline(domainId);
    const entry = this.leases.get(domainId);
    const gate = this.gates.get(domainId);
    if (!entry || entry.inactive || entry.lost || !gate || !gate.open) return false;
    const record = entry.record;
    return record.purpose === 'NORMAL' && ACTIVE_NORMAL_STATES.includes(record.state);
  }

  /**
   * Optional fresh authority revalidation for write paths. While the synchronous
   * isWriteOpen() protects against local TTL expiry, this async check immediately
   * reflects an early remote revocation (e.g. P0 preemption or explicit takeover)
   * without waiting for the next renewal tick.
   */
  async revalidateWriteGate(domainId) {
    const entry = this.leases.get(domainId);
    if (!entry || entry.inactive || entry.lost) return false;
    this._evaluateDeadline(domainId);
    const gate = this.gates.get(domainId);
    if (!gate || !gate.open) return false;
    const record = entry.record;
    try {
      const verified = await this.authority.verifyFencing({
        domainId,
        owner: record.owner,
        fencingToken: record.fencingToken,
        nowMs: this._now(),
      });
      if (!verified || verified.valid !== true) throw new LeaseError('FENCING_TOKEN_STALE', '权威复核未通过', { reason: 'NOT_VALID' });
    } catch (error) {
      const code = error?.code ?? 'UNEXPECTED_REVALIDATION_ERROR';
      if (code === 'FENCING_TOKEN_STALE' || code === 'LEASE_PAUSED_FOR_P0') {
        entry.inactive = true;
        entry.lost = true;
        const paused = error?.details?.state === 'PAUSED_FOR_P0';
        const reason = paused || code === 'LEASE_PAUSED_FOR_P0' ? 'LEASE_PAUSED_FOR_P0' : 'LEASE_STALE';
        this._closeGate(domainId, reason, {
          nowMs: this._now(),
          code,
          reason: error?.details?.reason ?? null,
          trigger: 'AUTHORITY_REVALIDATION',
        });
        this._emit('lease_lost', { domainId, code, reason: error?.details?.reason ?? null, nowMs: this._now() });
        this._safeCallback(this.onLeaseLost, domainId, { code, reason: error?.details?.reason ?? null, nowMs: this._now() });
      }
      // AUTHORITY_UNREACHABLE/transient: local deadline remains the fail-closed bound.
    }
    return this.isWriteOpen(domainId);
  }

  _track(record) {
    const entry = {
      record,
      lastSuccessAtMs: record.heartbeatAt,
      lastRenewedAtMs: null,
      consecutiveRenewFailures: 0,
      totalRenewFailures: 0,
      inactive: false,
      lost: false,
      trackedAtMs: this._now(),
    };
    this.leases.set(record.domainId, entry);
    this._resetGate(record.domainId);
    return entry;
  }

  getTrackedLease(domainId) {
    const entry = this.leases.get(domainId);
    if (!entry || entry.inactive || entry.lost) return null;
    return entry.record;
  }

  async acquire(options = {}) {
    if (!isPlainObject(options)) throw new LeaseError('INVALID_ARGUMENT', 'agent.acquire 需要对象参数');
    const owner = options.owner
      ? normalizeOwner(options.owner)
      : normalizeOwner({
        hostId: this.hostId,
        serverId: this.serverId,
        sessionId: options.sessionId,
        branch: options.branch,
      });
    const nowMs = options.nowMs ?? this._now();
    const result = await this.authority.acquire({ ...options, owner, nowMs });
    this._track(result.record);
    this._emit('acquired', {
      domainId: result.record.domainId,
      generation: result.record.generation,
      sessionId: owner.sessionId,
    });
    return result;
  }

  tick(nowMs = this._now()) {
    if (typeof nowMs !== 'number' || !Number.isFinite(nowMs)) {
      return Promise.reject(new LeaseError('INVALID_ARGUMENT', 'tick nowMs 必须是有限毫秒时间戳'));
    }
    if (this._tickPromise) return this._tickPromise;
    const p = this._doTick(nowMs).finally(() => {
      if (this._tickPromise === p) this._tickPromise = null;
    });
    this._tickPromise = p;
    return p;
  }

  async _doTick(nowMs) {
    await this.retryPendingReleases(nowMs);
    for (const entry of [...this.leases.values()]) {
      if (entry.inactive || entry.lost) continue;
      const record = entry.record;
      if (record.purpose !== 'NORMAL' || !ACTIVE_NORMAL_STATES.includes(record.state)) continue;
      try {
        const result = await this.authority.renew({
          domainId: record.domainId,
          owner: record.owner,
          fencingToken: record.fencingToken,
          nowMs,
        });
        entry.record = result.record;
        entry.lastSuccessAtMs = result.record.heartbeatAt;
        entry.lastRenewedAtMs = nowMs;
        entry.consecutiveRenewFailures = 0;
        this._emit('renewed', {
          domainId: record.domainId,
          generation: result.record.generation,
          heartbeatAt: result.record.heartbeatAt,
        });
      } catch (error) {
        this._handleRenewFailure(entry, error, nowMs);
      }
    }
  }

  _handleRenewFailure(entry, error, nowMs) {
    const domainId = entry.record.domainId;
    const code = error?.code ?? 'UNEXPECTED_RENEW_ERROR';
    entry.consecutiveRenewFailures += 1;
    entry.totalRenewFailures += 1;
    if (code === 'LEASE_PAUSED_FOR_P0' || code === 'FENCING_TOKEN_STALE') {
      entry.inactive = true;
      entry.lost = true;
      const reason = error?.details?.reason;
      this._closeGate(
        domainId,
        code === 'LEASE_PAUSED_FOR_P0' ? 'LEASE_PAUSED_FOR_P0' : 'LEASE_STALE',
        { nowMs, code, reason: reason ?? null },
      );
      this._emit('lease_lost', { domainId, code, reason: reason ?? null, nowMs });
      this._safeCallback(this.onLeaseLost, domainId, { code, reason: reason ?? null, nowMs });
      return;
    }
    // Transient (e.g. AUTHORITY_UNREACHABLE): keep retrying, close gate only once
    // consecutive failures have stretched strictly past the lease TTL.
    const ttlMs = entry.record.ttlMs;
    const elapsedMs = nowMs - entry.lastSuccessAtMs;
    this._evaluateDeadline(domainId, nowMs, { trigger: 'RENEW_FAILURE', code });
    this._emit('renew_failed', {
      domainId,
      code,
      elapsedMs,
      ttlMs,
      consecutiveRenewFailures: entry.consecutiveRenewFailures,
    });
  }

  async onSessionArchived(sessionId, reason = 'SESSION_ARCHIVED') {
    return this._endSession(sessionId, reason);
  }

  async onSessionClosed(sessionId, reason = 'SESSION_CLOSED') {
    return this._endSession(sessionId, reason);
  }

  /**
   * P1-09 P-2: release exactly one tracked domain without touching sibling leases of the same
   * session. The local gate closes immediately, renewals stop, and a transient release failure is
   * queued in pendingReleases for retry. Idempotent: an already released/untracked domain is
   * reported as ALREADY_LOST / PENDING and never triggers a second authority write.
   */
  async relinquishDomain(domainId, { reason = 'RELINQUISHED', nowMs = this._now() } = {}) {
    if (typeof domainId !== 'string' || !domainId) {
      throw new LeaseError('INVALID_ARGUMENT', 'relinquishDomain 需要非空 domainId');
    }
    const entry = this.leases.get(domainId);
    if (!entry || entry.inactive || entry.lost) {
      if (this.pendingReleases.has(domainId)) {
        return { domainId, status: 'PENDING', code: this.pendingReleases.get(domainId).lastErrorCode };
      }
      if (this.deferredReleases.has(domainId)) {
        return { domainId, status: 'PENDING', code: 'RECOVERY_UNAVAILABLE' };
      }
      return { domainId, status: 'ALREADY_LOST', code: 'NOT_TRACKED' };
    }
    // Stop renewals before any await so a concurrent tick cannot extend an abandoned lease.
    entry.inactive = true;
    this._closeGate(domainId, 'LEASE_RELEASED_LOCALLY', { nowMs, code: 'LOCAL_RELEASE', reason });
    const outcome = await this._releaseEntry(entry, reason);
    if (outcome.status === 'QUEUED') {
      return { domainId, status: 'PENDING', code: outcome.code };
    }
    if (outcome.status === 'RELEASED') {
      return { domainId, status: 'RELEASED', alreadyReleased: Boolean(outcome.alreadyReleased) };
    }
    return { domainId, status: 'ALREADY_LOST', code: outcome.code ?? 'UNKNOWN' };
  }

  /**
   * M2: remember a tombstone duty for one session/domain while the authority (and therefore the
   * capability restore) is unavailable. No token is invented; the next successful recovery
   * either releases the restored lease with this reason or records that it was already zombie-released.
   */
  deferRelease(domainId, sessionId, reason = 'SESSION_ARCHIVED') {
    if (typeof domainId !== 'string' || !domainId) throw new LeaseError('INVALID_ARGUMENT', 'deferRelease 需要非空 domainId');
    if (typeof sessionId !== 'string' || !sessionId) throw new LeaseError('INVALID_ARGUMENT', 'deferRelease 需要非空 sessionId');
    const cleanReason = typeof reason === 'string' && reason.trim() ? reason.trim() : 'SESSION_ARCHIVED';
    if (this.pendingReleases.has(domainId)) {
      return { domainId, status: 'PENDING', code: this.pendingReleases.get(domainId).lastErrorCode };
    }
    // 返工 #2 建议1：按 (domainId, sessionId) 分桶保存，别会话同域意向绝不覆盖本会话原因。
    let bySession = this.deferredReleases.get(domainId);
    if (!bySession) {
      bySession = new Map();
      this.deferredReleases.set(domainId, bySession);
    }
    const existing = bySession.get(sessionId);
    if (existing) {
      existing.reason = cleanReason;
      existing.updatedAtMs = this._now();
      return { domainId, status: 'PENDING', code: 'RECOVERY_UNAVAILABLE' };
    }
    bySession.set(sessionId, {
      domainId, sessionId, reason: cleanReason, queuedAtMs: this._now(), updatedAtMs: this._now(),
    });
    this._emit('release_deferred', { domainId, sessionId, reason: cleanReason });
    return { domainId, status: 'PENDING', code: 'RECOVERY_UNAVAILABLE' };
  }

  /** M2: after a successful capability restore, flush deferred tombstone intents (tracked or zombie). */
  getDeferredReleaseReason(domainId, sessionId) {
    return this.deferredReleases.get(domainId)?.get(sessionId)?.reason ?? null;
  }

  _deleteDeferredRelease(domainId, sessionId) {
    const bySession = this.deferredReleases.get(domainId);
    if (!bySession) return;
    bySession.delete(sessionId);
    if (bySession.size === 0) this.deferredReleases.delete(domainId);
  }

  async applyDeferredReleases(nowMs = this._now()) {
    const outcomes = [];
    for (const [domainId, bySession] of [...this.deferredReleases.entries()]) {
      for (const [sessionId, intent] of [...bySession.entries()]) {
        const entry = this.leases.get(domainId);
        if (!entry || entry.inactive || entry.lost) {
          this._deleteDeferredRelease(domainId, sessionId);
          outcomes.push({ domainId, sessionId, status: 'ALREADY_LOST', reason: intent.reason });
          continue;
        }
        if (entry.record.owner.hostId !== this.hostId || entry.record.owner.sessionId !== sessionId) {
          // 其它会话同域的意向独立保留到各自处理；只有与真实 tracked owner 不符的这一条报 ALREADY_LOST。
          this._deleteDeferredRelease(domainId, sessionId);
          outcomes.push({ domainId, sessionId, status: 'ALREADY_LOST', reason: intent.reason, code: 'OWNER_MISMATCH' });
          continue;
        }
        this._deleteDeferredRelease(domainId, sessionId);
        entry.inactive = true;
        this._closeGate(domainId, 'LOCAL_SESSION_ENDED', { nowMs, sessionId, releaseReason: intent.reason });
        const out = await this._releaseEntry(entry, intent.reason);
        if (out.status === 'RELEASED') outcomes.push({ domainId, sessionId, status: 'RELEASED', reason: intent.reason, alreadyReleased: Boolean(out.alreadyReleased) });
        else if (out.status === 'QUEUED') outcomes.push({ domainId, sessionId, status: 'PENDING', reason: intent.reason, code: out.code });
        else outcomes.push({ domainId, sessionId, status: 'ALREADY_LOST', reason: intent.reason, code: out.code ?? 'UNKNOWN' });
      }
    }
    return outcomes;
  }

  async _endSession(sessionId, reason) {
    if (typeof sessionId !== 'string' || !sessionId) {
      throw new LeaseError('INVALID_ARGUMENT', 'sessionId 必须是非空字符串');
    }
    const releaseReason = typeof reason === 'string' && reason.trim() ? reason.trim() : 'SESSION_ARCHIVED';
    const tasks = [];
    for (const entry of [...this.leases.values()]) {
      if (entry.inactive || entry.lost) continue;
      const record = entry.record;
      if (record.owner.hostId !== this.hostId || record.owner.sessionId !== sessionId) continue;
      entry.inactive = true;
      this._closeGate(record.domainId, 'LOCAL_SESSION_ENDED', {
        nowMs: this._now(),
        sessionId,
        releaseReason,
      });
      tasks.push(this._releaseEntry(entry, releaseReason));
    }
    const outcomes = await Promise.all(tasks);
    return { outcomes };
  }

  async _releaseEntry(entry, reason) {
    const record = entry.record;
    const domainId = record.domainId;
    const nowMs = this._now();
    try {
      const result = await this.authority.release({
        domainId,
        owner: record.owner,
        fencingToken: record.fencingToken,
        reason,
        nowMs,
      });
      entry.record = result.record;
      entry.inactive = true;
      entry.lost = false;
      this.leases.delete(domainId);
      this._emit('released', {
        domainId,
        reason,
        commitSha: result.commitSha,
        alreadyReleased: Boolean(result.alreadyReleased),
      });
      return { domainId, status: 'RELEASED', alreadyReleased: Boolean(result.alreadyReleased) };
    } catch (error) {
      const code = error?.code ?? 'UNKNOWN';
      entry.inactive = true;
      this.leases.delete(domainId);
      if (code === 'FENCING_TOKEN_STALE') {
        entry.lost = true;
        this._emit('release_not_needed', { domainId, code, reason: error?.details?.reason ?? null });
        return { domainId, status: 'ALREADY_LOST', code };
      }
      // Authority unreachable/transient: never silently drop the tombstone duty.
      this.pendingReleases.set(domainId, {
        domainId,
        record,
        reason,
        queuedAtMs: this._now(),
        attempts: 1,
        lastErrorCode: code,
        lastAttemptAtMs: nowMs,
      });
      this._emit('release_queued', { domainId, code, attempts: 1 });
      return { domainId, status: 'QUEUED', code };
    }
  }

  getPendingReleases() {
    const queued = [...this.pendingReleases.values()].map((item) => ({
      domainId: item.domainId,
      sessionId: item.record.owner.sessionId,
      reason: item.reason,
      queuedAtMs: item.queuedAtMs,
      attempts: item.attempts,
      lastErrorCode: item.lastErrorCode,
    }));
    const deferred = [...this.deferredReleases.values()].flatMap((bySession) => [...bySession.values()].map((item) => ({
      domainId: item.domainId,
      sessionId: item.sessionId,
      reason: item.reason,
      queuedAtMs: item.queuedAtMs,
      attempts: 0,
      lastErrorCode: 'RECOVERY_UNAVAILABLE',
      deferred: true,
    })));
    return [...queued, ...deferred];
  }

  async retryPendingReleases(nowMs = this._now()) {
    const outcomes = [];
    for (const [domainId, item] of [...this.pendingReleases.entries()]) {
      try {
        const result = await this.authority.release({
          domainId,
          owner: item.record.owner,
          fencingToken: item.record.fencingToken,
          reason: item.reason,
          nowMs,
        });
        this.pendingReleases.delete(domainId);
        outcomes.push({ domainId, status: 'RELEASED', alreadyReleased: Boolean(result.alreadyReleased), attempts: item.attempts });
        this._emit('pending_release_flushed', { domainId, attempts: item.attempts });
      } catch (error) {
        const code = error?.code ?? 'UNKNOWN';
        if (code === 'FENCING_TOKEN_STALE') {
          this.pendingReleases.delete(domainId);
          outcomes.push({ domainId, status: 'ALREADY_LOST', code, attempts: item.attempts });
          this._emit('pending_release_stale', { domainId, code, attempts: item.attempts });
        } else {
          item.attempts += 1;
          item.lastErrorCode = code;
          item.lastAttemptAtMs = nowMs;
          outcomes.push({ domainId, status: 'STILL_PENDING', code, attempts: item.attempts });
        }
      }
    }
    return outcomes;
  }

  attachSessionEvents(emitter, { archivedEvent = 'session.archived', closedEvent = 'session.closed' } = {}) {
    if (!emitter || typeof emitter.on !== 'function') {
      throw new LeaseError('INVALID_ARGUMENT', 'eventSource 必须是 EventEmitter 兼容对象');
    }
    const onArchived = (payload) => this._queueSessionEvent(payload, 'SESSION_ARCHIVED');
    const onClosed = (payload) => this._queueSessionEvent(payload, 'SESSION_CLOSED');
    emitter.on(archivedEvent, onArchived);
    emitter.on(closedEvent, onClosed);
    this._listeners.push({ emitter, archivedEvent, closedEvent, onArchived, onClosed });
    return this;
  }

  detachSessionEvents() {
    for (const l of this._listeners) {
      if (typeof l.emitter.off === 'function') {
        l.emitter.off(l.archivedEvent, l.onArchived);
        l.emitter.off(l.closedEvent, l.onClosed);
      } else if (typeof l.emitter.removeListener === 'function') {
        l.emitter.removeListener(l.archivedEvent, l.onArchived);
        l.emitter.removeListener(l.closedEvent, l.onClosed);
      }
    }
    this._listeners = [];
  }

  _queueSessionEvent(payload, defaultReason) {
    let sessionId;
    let reason = defaultReason;
    if (typeof payload === 'string') {
      sessionId = payload;
    } else if (payload && typeof payload === 'object') {
      sessionId = payload.sessionId ?? payload.id;
      if (typeof payload.reason === 'string' && payload.reason.trim()) reason = payload.reason.trim();
    }
    if (typeof sessionId !== 'string' || !sessionId) return;
    const p = this._endSession(sessionId, reason).catch((error) => {
      this._emit('session_event_error', { sessionId, code: error?.code ?? 'UNKNOWN' });
    });
    this._inflight.add(p);
    p.finally(() => this._inflight.delete(p));
  }

  async flush() {
    for (let i = 0; i < 1000; i += 1) {
      const pending = [...this._inflight];
      if (this._tickPromise) pending.push(this._tickPromise);
      if (pending.length === 0) return;
      await Promise.allSettled(pending);
    }
  }

  async recoverFromAuthority(localAliveSessionIds, options = {}) {
    const alive = localAliveSessionIds instanceof Set
      ? localAliveSessionIds
      : new Set(Array.isArray(localAliveSessionIds) ? localAliveSessionIds : []);
    const nowMs = options.nowMs ?? this._now();
    const statuses = await this.authority.listLeases({ nowMs, includeCapabilities: true });
    this.leases.clear();
    this.gates.clear();
    const restored = [];
    const releasedZombies = [];
    const skipped = [];
    for (const status of statuses) {
      const record = status.record;
      const matchingDeferred = this.deferredReleases.get(record.domainId)?.get(record.owner.sessionId) ?? null;
      if (!ACTIVE_NORMAL_STATES.includes(record.state) || record.purpose !== 'NORMAL') {
        if (record.pausedOwner && record.pausedOwner.hostId === this.hostId) {
          skipped.push({ domainId: record.domainId, reason: 'PAUSED_RESERVATION_NOT_MANAGED_BY_RECOVERY' });
        }
        continue;
      }
      if (record.owner.hostId !== this.hostId) continue; // other host's authority untouched
      if (!status.active) {
        skipped.push({
          domainId: record.domainId,
          reason: 'LEASE_EXPIRED',
          sessionId: record.owner.sessionId,
        });
        continue;
      }
      if (alive.has(record.owner.sessionId)) {
        this._track(record);
        restored.push(record);
        this._emit('recovered', {
          domainId: record.domainId,
          generation: record.generation,
          sessionId: record.owner.sessionId,
        });
        continue;
      }
      // Local holder is no longer in the alive-session set: release the zombie immediately.
      const zombieReason = matchingDeferred ? matchingDeferred.reason : 'RECOVERY_ZOMBIE_RELEASE';
      try {
        const result = await this.authority.release({
          domainId: record.domainId,
          owner: record.owner,
          fencingToken: record.fencingToken,
          reason: zombieReason,
          nowMs,
        });
        if (matchingDeferred) this._deleteDeferredRelease(record.domainId, record.owner.sessionId);
        releasedZombies.push(result.record);
        this._emit('zombie_released', {
          domainId: record.domainId,
          generation: result.record.generation,
          sessionId: record.owner.sessionId,
        });
      } catch (error) {
        const code = error?.code ?? 'UNKNOWN';
        if (code === 'FENCING_TOKEN_STALE') {
          skipped.push({ domainId: record.domainId, reason: 'ZOMBIE_ALREADY_STALE', code });
        } else {
          this.pendingReleases.set(record.domainId, {
            domainId: record.domainId,
            record,
            reason: zombieReason,
            queuedAtMs: this._now(),
            attempts: 1,
            lastErrorCode: code,
            lastAttemptAtMs: nowMs,
          });
          if (matchingDeferred) this._deleteDeferredRelease(record.domainId, record.owner.sessionId);
          skipped.push({ domainId: record.domainId, reason: 'ZOMBIE_RELEASE_QUEUED', code });
          this._emit('zombie_release_queued', { domainId: record.domainId, code });
        }
      }
    }
    return {
      restored,
      releasedZombies,
      skipped,
      pendingReleases: this.getPendingReleases(),
    };
  }

  start() {
    if (this._started) return this;
    this._timer = this.setIntervalFn(this._onInterval, this.renewIntervalMs);
    if (this._timer && typeof this._timer.unref === 'function') this._timer.unref();
    this._started = true;
    return this;
  }

  stop() {
    if (this._started || this._timer !== null) {
      try {
        this.clearIntervalFn(this._timer);
      } catch {
        // ignore timer cleanup errors
      }
    }
    this._timer = null;
    this._started = false;
    return this;
  }

  close() {
    this.stop();
    this.detachSessionEvents();
    return this;
  }
}

export function createLeaseAgent(options) {
  return new LeaseAgent(options);
}
