import { AnnotationStore } from '../../shared/store.ts';
import { scopeKey, type Anchor, type Scope } from '../../shared/model.ts';
import type { MobileRequest, MobileStateSnapshot } from '../../shared/mobile-rpc.ts';
import { formatDisplayError } from '../../shared/sanitize.ts';

/**
 * One annotation session per host/workspace/agent scope. Every platform
 * (desktop, browser web, phone) mirrors the drafts persisted on the connected
 * host: reads and writes go through the mobile state RPC, and a host
 * subscription pushes every remote change, so unsent drafts stay in sync
 * across devices and windows. Sending is not part of a session: the official
 * composer attachment carries the drafts.
 */
export interface AnnotationSession {
  readonly scope: Scope;
  readonly store: AnnotationStore;
  readonly ready: boolean;
  readonly error: string;
  readonly revision: number;
  load(): Promise<void>;
  add(anchor: Anchor, question: string): Promise<void>;
  update(id: string, revision: number, question: string): Promise<void>;
  remove(id: string, revision: number): Promise<void>;
  clear(): Promise<void>;
  subscribe(listener: () => void): () => void;
  /** One UI owner holds the session open; the returned function releases it. */
  retain(): () => void;
}

export type StateCall = (request: MobileRequest) => Promise<MobileStateSnapshot>;
/**
 * Structural port of `client.subscribe`: calling the returned handle ends the
 * subscription. `onClosed` runs when the daemon closes it (plugin stopped,
 * handler failed, event rejected) so the session can drop the dead handle and
 * let a later `load()` rebuild the subscription.
 */
export type StateSubscribe = (
  scope: Scope,
  onEvent: (snapshot: MobileStateSnapshot) => void,
  onClosed?: (error?: Error) => void,
) => () => void;

const emptyRaw = JSON.stringify({ version: 2, notes: [], batchIds: {}, attachmentRevisions: {} });
function readOnlyStore(raw: string): AnnotationStore {
  return new AnnotationStore({ read: () => raw, write: () => { throw new Error('批注存储不可写。'); } });
}

/**
 * How long an unreferenced session waits before releasing its host
 * subscription. A short grace period keeps a just-closed tab from tearing down
 * and immediately recreating the same subscription (selection handlers and a
 * popover can briefly share a scope).
 */
export const SESSION_IDLE_LEASE_MS = 10_000;

class HostSession implements AnnotationSession {
  readonly scope: Scope;
  store: AnnotationStore = readOnlyStore(emptyRaw);
  ready = false;
  error = '';
  revision = 0;
  private disposed = false;
  private refCount = 0;
  /** RPCs in flight hold an implicit lease so the idle timer cannot dispose mid-request. */
  private inFlight = 0;
  private idleTimer?: ReturnType<typeof setTimeout>;
  private listeners = new Set<() => void>();
  private queue: Promise<unknown> = Promise.resolve();
  private loading?: Promise<void>;
  private unsubscribe?: () => void;
  private lastEpoch?: string;
  private lastSeq = -1;
  private call: StateCall;
  private subscribeState: StateSubscribe;
  private onIdle?: (session: HostSession) => void;
  private idleLeaseMs: number;
  constructor(
    scope: Scope,
    call: StateCall,
    subscribeState: StateSubscribe,
    options: { idleLeaseMs?: number; onIdle?: (session: HostSession) => void } = {},
  ) {
    this.scope = scope; this.call = call; this.subscribeState = subscribeState;
    this.idleLeaseMs = options.idleLeaseMs ?? SESSION_IDLE_LEASE_MS;
    this.onIdle = options.onIdle;
    if (this.onIdle) this.scheduleIdleDispose();
  }
  /** Arrow property: safe to pass unbound to useSyncExternalStore. */
  subscribe = (listener: () => void): (() => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  private emit(): void {
    if (this.disposed) return;
    this.revision++;
    for (const listener of [...this.listeners]) listener();
    // An unreferenced session whose drafts just emptied (send/clear, locally or
    // from another device) can release its subscription after the grace period.
    if (this.refCount === 0) this.scheduleIdleDispose();
  }
  /**
   * Registers one UI owner of this session and returns its idempotent release.
   * While any owner holds a reference the host subscription stays alive.
   */
  retain(): () => void {
    this.refCount++;
    this.cancelIdleDispose();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.refCount = Math.max(0, this.refCount - 1);
      if (this.refCount === 0) this.scheduleIdleDispose();
    };
  }
  private cancelIdleDispose(): void {
    if (this.idleTimer === undefined) return;
    clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
  }
  private scheduleIdleDispose(): void {
    if (this.disposed || this.refCount > 0 || this.inFlight > 0 || this.idleTimer !== undefined) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      this.disposeIfIdle();
    }, this.idleLeaseMs);
    // A plugin lease must never keep a Node test process alive.
    (this.idleTimer as { unref?: () => void }).unref?.();
  }
  /**
   * Releases the host subscription and forgets the session once nothing mounts
   * it and no unsent draft needs mirroring. Drafts keep the session alive so a
   * later send/clear from any device is still observed.
   */
  private disposeIfIdle(): void {
    if (this.disposed || this.refCount > 0 || this.inFlight > 0) return;
    if (this.store.drafts(this.scope).length > 0) return;
    this.dispose();
    this.onIdle?.(this);
  }
  /**
   * Apply a host snapshot unless it is stale: within one epoch only a strictly
   * newer seq may overwrite local state, because RPC responses and subscription
   * pushes interleave; a different epoch means the host restarted and its seq
   * reset must be accepted. The first snapshot always applies (seq >= 0).
   */
  private applySnapshot(snapshot: MobileStateSnapshot): void {
    if (this.disposed) return;
    if (this.lastEpoch !== undefined && snapshot.epoch === this.lastEpoch && snapshot.seq <= this.lastSeq) return;
    let store: AnnotationStore;
    try { store = readOnlyStore(snapshot.raw); }
    catch (error) { this.error = formatDisplayError(error); this.emit(); return; }
    this.lastEpoch = snapshot.epoch; this.lastSeq = snapshot.seq;
    this.store = store;
    this.ready = true; this.error = ''; this.emit();
  }
  /** Idempotent: one host subscription per session, established at load(). */
  private ensureSubscription(): void {
    if (this.disposed || this.unsubscribe) return;
    let handle: (() => void) | undefined;
    let closed = false;
    handle = this.subscribeState(
      this.scope,
      snapshot => { this.applySnapshot(snapshot); },
      error => {
        closed = true;
        if (this.disposed) return;
        // Keep the handle only while it still belongs to this subscription: a
        // close racing a dispose/replace must not clear the newer one.
        if (this.unsubscribe === handle) this.unsubscribe = undefined;
        // The next load() must be able to rebuild the subscription. Surface the
        // reason instead of leaving the panel silently frozen on the last frame.
        if (error) { this.error = formatDisplayError(error); this.emit(); }
      },
    );
    // A subscription that closed while it was being established is already
    // gone: keep `unsubscribe` empty so the next load() rebuilds it.
    if (!closed) this.unsubscribe = handle;
  }
  private request(request: MobileRequest): Promise<void> {
    if (scopeKey(request.scope) !== scopeKey(this.scope)) return Promise.reject(new Error('批注不属于当前会话。'));
    const work = async () => { this.applySnapshot(await this.call(request)); };
    // An idle lease must not release the session while its own RPC is still in
    // flight: a disposed session drops the response, so a transient lookup would
    // silently lose the read it asked for.
    this.inFlight++;
    this.cancelIdleDispose();
    const result = this.queue.then(work, work);
    const settled = result.finally(() => {
      this.inFlight = Math.max(0, this.inFlight - 1);
      if (this.inFlight === 0 && this.refCount === 0) this.scheduleIdleDispose();
    });
    this.queue = settled.catch(error => { if (this.disposed) return; this.error = formatDisplayError(error); this.emit(); });
    return settled;
  }
  load(): Promise<void> {
    this.ensureSubscription();
    if (!this.loading) this.loading = this.request({ op: 'read', scope: this.scope }).catch(error => { this.loading = undefined; throw error; });
    return this.loading;
  }
  add(anchor: Anchor, question: string): Promise<void> { return this.request({ op: 'add', scope: this.scope, anchor, question }); }
  update(id: string, revision: number, question: string): Promise<void> { return this.request({ op: 'update', scope: this.scope, id, revision, question }); }
  remove(id: string, revision: number): Promise<void> { return this.request({ op: 'remove', scope: this.scope, id, revision }); }
  clear(): Promise<void> { return this.request({ op: 'clear', scope: this.scope }); }
  dispose(): void {
    this.disposed = true;
    this.cancelIdleDispose();
    this.unsubscribe?.(); this.unsubscribe = undefined;
    this.listeners.clear();
  }
}

export interface SessionRegistryOptions {
  /** Overrides the idle grace period (tests use a short lease). */
  idleLeaseMs?: number;
}

export class SessionRegistry {
  private sessions = new Map<string, HostSession>();
  private globalListeners = new Set<() => void>();
  private call: StateCall;
  private subscribeState: StateSubscribe;
  private idleLeaseMs?: number;
  constructor(call: StateCall, subscribeState: StateSubscribe, options: SessionRegistryOptions = {}) {
    this.call = call; this.subscribeState = subscribeState; this.idleLeaseMs = options.idleLeaseMs;
  }
  /** Fires whenever any session's drafts change, including remote pushes and post-send cleanup. */
  subscribe(listener: () => void): () => void {
    this.globalListeners.add(listener);
    return () => { this.globalListeners.delete(listener); };
  }
  /** Scopes this client has opened sessions for, e.g. for the manual entry screen. */
  knownScopes(): Scope[] { return [...this.sessions.values()].map(session => session.scope); }
  /** Stop all notifications and release host subscriptions so late async results never re-render unmounted UI. */
  dispose(): void {
    for (const session of this.sessions.values()) session.dispose();
    this.sessions.clear();
    this.globalListeners.clear();
  }
  /**
   * One session per scope. Callers that mount UI must also call
   * `session.retain()`; a session without references releases its host
   * subscription after the idle grace period (and only once its drafts are
   * empty), so transient handler lookups cannot accumulate watch subscriptions.
   */
  get(scope: Scope): AnnotationSession {
    const key = scopeKey(scope);
    let session = this.sessions.get(key);
    if (!session) {
      session = new HostSession(scope, this.call, this.subscribeState, {
        ...(this.idleLeaseMs !== undefined ? { idleLeaseMs: this.idleLeaseMs } : {}),
        onIdle: idle => {
          if (this.sessions.get(key) === idle) this.sessions.delete(key);
        },
      });
      session.subscribe(() => { for (const listener of [...this.globalListeners]) listener(); });
      this.sessions.set(key, session);
    }
    return session;
  }
}
