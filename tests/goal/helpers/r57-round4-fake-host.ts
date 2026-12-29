/**
 * R57 round-4 black-box test double. Product code is never monkey-patched: the real
 * GoalEngine and MetadataTransactionManager receive only the public options they accept.
 *
 * Host facts modelled from installed Paseo 0.22.3:
 * - message-receipts/index.js: key = sha256(["send", agentId, messageId]); identical
 *   fingerprint completed -> success without a second delivery; pending -> outcome_unknown;
 *   different fingerprint -> key_conflict. Receipts survive a simulated restart.
 * - session.js / websocket-server.js: activeTurnBehavior "queue" admits to the host queue;
 *   a queued message is delivered asynchronously, and its receipt stays pending until then.
 * - public @getpaseo/client PaseoAgentHandle.queue.list/withdraw: withdraw may succeed
 *   ({withdrawn:true}) or lose the race ({withdrawn:false, reason:"already_dispatching"}).
 * - Sending to an archived session cancels the archive in the real host. We model that
 *   side effect so tests can detect an illegal send instead of silently dropping it.
 */
import { createHash } from "node:crypto";

export type HookEvent =
  | { kind: "turn.before"; agentId: string; turnId: string | null }
  | { kind: "turn.after"; agentId: string; turnId: string | null; outcome: any };

export interface FakeQueueItem {
  agentId: string;
  messageId: string;
  text: string;
  state: "queued" | "dispatching" | "delivered" | "withdrawn";
}

export interface FakeDelivery {
  agentId: string;
  messageId: string;
  text: string;
  activeTurnBehavior: string;
  via: "direct" | "queue";
}

export interface FakeSendCall {
  agentId: string;
  text: string;
  messageId: string;
  activeTurnBehavior: string;
  outcome: "direct-delivered" | "queued" | "deduplicated" | "key_conflict" | "outcome_unknown";
}

export interface HostCall {
  method: string;
  agentId?: string;
  options?: any;
}

export class FakeGoalClock {
  private current: number;
  private sequence = 1;
  private timers = new Map<number, { at: number; callback: () => void }>();
  constructor(start: number) { this.current = start; }
  now(): number { return this.current; }
  setTimer(callback: () => void, ms: number): number {
    const id = this.sequence++;
    this.timers.set(id, { at: this.current + Math.max(0, Number.isFinite(ms) ? ms : 0), callback });
    return id;
  }
  clearTimer(id: number): void { this.timers.delete(id); }
  pendingCount(): number { return this.timers.size; }
  pendingAt(): number[] { return [...this.timers.values()].map(t => t.at).sort((a, b) => a - b); }
  setNow(ms: number): void { this.current = ms; }
  async advance(ms: number, step = 250): Promise<void> {
    const target = this.current + ms;
    while (this.current < target) {
      const next = Math.min(target, this.current + step);
      for (;;) {
        let earliest: { id: number; at: number; callback: () => void } | null = null;
        for (const [id, timer] of this.timers) {
          if (timer.at <= next && (earliest === null || timer.at < earliest.at)) earliest = { id, ...timer };
        }
        if (!earliest) break;
        this.timers.delete(earliest.id);
        this.current = Math.max(this.current, earliest.at);
        earliest.callback();
        await settle();
      }
      this.current = next;
      await settle();
    }
  }
}

export async function settle(rounds = 24): Promise<void> {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve();
  await new Promise<void>(resolve => setImmediate(resolve));
  for (let i = 0; i < rounds; i += 1) await Promise.resolve();
}

export function iso(ms: number): string { return new Date(ms).toISOString(); }

interface AgentRecord {
  id: string; status: string; provider: string; model: string | null;
  metadata: Record<string, any>; labels: Record<string, string>;
  archived?: boolean; archivedAt?: string | null; attentionReason?: string | null;
  waitingOn?: number; localWaitingOn?: number; nextTurnPending?: boolean;
  backgroundWork?: { count: number }; pendingPermissions?: unknown[];
}

export interface FakeHostOptions {
  start?: number;
  /** Called before each observable host RPC is allowed to complete. */
  beforeCall?: (call: HostCall) => void | Promise<void>;
  /** Automatic queue delivery when admitted. Disabled by default for deterministic withdrawal tests. */
  autoDispatchQueue?: boolean;
  /** Observational hook fired synchronously when send is admitted (never alters admission). */
  onSendCall?: (call: FakeSendCall) => void;
}

export class R57FakeHost {
  readonly clock: FakeGoalClock;
  readonly agents = new Map<string, AgentRecord>();
  readonly timelines = new Map<string, any[]>();
  readonly receipts = new Map<string, { agentId: string; fingerprint: string; state: "pending" | "completed"; text: string; messageId: string }>();
  readonly sendCalls: FakeSendCall[] = [];
  readonly rejectSends: FakeSendCall[] = [];
  readonly deliveries: FakeDelivery[] = [];
  readonly queue: FakeQueueItem[] = [];
  readonly calls: HostCall[] = [];
  readonly logs: string[] = [];
  hookSink: ((event: HookEvent) => Promise<void> | void) | null = null;
  private options: FakeHostOptions;
  private turnSeq = 1;
  /** Controls next queue.withdraw call. */
  withdrawMode: "normal" | "already_dispatching" | "throw" | "omit-like" = "normal";
  /** Simulates a transport failure of the public queue.list query. */
  queueListError: Error | null = null;
  readonly api: any;

  constructor(options: FakeHostOptions = {}) {
    this.options = options;
    this.clock = new FakeGoalClock(options.start ?? Date.parse("2026-01-23T00:00:00.000Z"));
    const host = this;
    this.api = {
      agents: {
        /** R50：新版宿主实时会话查询（返回 {agent} 包装由生产适配层兼容）。 */
        async get(agentId: string) {
          const a = host.agents.get(agentId);
          return a ? { agent: structuredClone(a) } : null;
        },
        ref(agentId: string) {
          return {
            async refresh() {
              await host.note({ method: "refresh", agentId });
              const a = host.agents.get(agentId);
              return a ? { agent: structuredClone(a) } : null;
            },
            send(text: string, sendOptions: { messageId?: string; activeTurnBehavior?: string } = {}) {
              // Deliberately synchronous RPC admission: callers may compare state and immediately
              // invoke send without an await. Receipt bookkeeping is written before returning.
              return host.admitSend(agentId, text, sendOptions);
            },
            async setMetadata(patch: Record<string, unknown>) {
              await host.note({ method: "setMetadata", agentId });
              const a = host.agents.get(agentId);
              if (!a) throw new Error(`missing agent ${agentId}`);
              for (const [key, value] of Object.entries(patch)) {
                if (value === null || value === undefined) delete a.metadata[key];
                else a.metadata[key] = structuredClone(value);
              }
            },
            timeline: {
              async refetch(refetchOptions: any = {}) {
                await host.note({ method: "timeline.refetch", agentId, options: refetchOptions });
                return host.timelinePage(agentId, refetchOptions);
              },
              /** R225 test adapter: production only calls 0.23.0 pages(); yield pages from the overridable refetch fake. */
              async *pages(pagesOptions: any = {}) {
                let direction = pagesOptions.direction ?? "tail";
                let cursor = pagesOptions.cursor;
                for (let pageNo = 0; pageNo < 1000; pageNo += 1) {
                  const page = await this.refetch({ ...pagesOptions, direction, ...(cursor ? { cursor } : {}) });
                  yield page;
                  const payload: any = (page as any)?.payload ?? page;
                  if (!payload || payload.error || payload.hasOlder !== true) return;
                  if (!payload.startCursor || typeof payload.startCursor !== "object") throw new Error("timeline page cursor missing while hasOlder=true");
                  cursor = payload.startCursor;
                  direction = "before";
                }
                throw new Error("timeline pages guard exceeded");
              },
            },
            queue: {
              async list() {
                await host.note({ method: "queue.list", agentId });
                if (host.queueListError) throw host.queueListError;
                return { items: host.queue.filter(item => item.agentId === agentId && (item.state === "queued" || item.state === "dispatching")).map(item => ({ ...item })) };
              },
              async withdraw(messageId: string) {
                await host.note({ method: "queue.withdraw", agentId, options: { messageId } });
                if (host.withdrawMode === "throw") throw new Error("daemon disconnected during withdraw");
                const item = host.queue.find(entry => entry.agentId === agentId && entry.messageId === messageId);
                if (!item || item.state === "delivered" || item.state === "withdrawn") return { withdrawn: false, reason: "not_found" };
                if (item.state === "dispatching" || host.withdrawMode === "already_dispatching") {
                  if (item.state === "dispatching") return { withdrawn: false, reason: "already_dispatching" };
                  return { withdrawn: false, reason: "already_dispatching" };
                }
                item.state = "withdrawn";
                // Completed/withdrawn receipts are retained; a later retry of an explicitly
                // withdrawn message is outside normal delivery and should not happen silently.
                return { withdrawn: true };
              },
            },
          };
        },
        async list(options: any = {}) {
          await host.note({ method: "agents.list", options });
          let entries = [...host.agents.values()];
          if (options.filter?.labels) {
            entries = entries.filter(a => Object.entries(options.filter.labels).every(([k, v]) => a.labels[k] === v));
          }
          if (options.filter?.includeArchived !== true) entries = entries.filter(a => !a.archived);
          return {
            entries: entries.map(a => ({ agent: structuredClone(a) })),
            pageInfo: { hasMore: false },
            ...(options?.subscribe ? { subscription: { ready: Promise.resolve(), subscribe: () => () => {}, release: async () => {} } } : {}),
          };
        },
      },
    };
  }

  private async note(call: HostCall): Promise<void> {
    this.calls.push(call);
    if (this.options.beforeCall) await this.options.beforeCall(call);
  }

  addAgent(id: string, patch: Partial<AgentRecord> = {}): AgentRecord {
    const agent: AgentRecord = {
      id, status: "idle", provider: "claude", model: "m1", metadata: {}, labels: {},
      archived: false, archivedAt: null, attentionReason: null, waitingOn: 0, localWaitingOn: 0,
      backgroundWork: { count: 0 }, pendingPermissions: [], ...patch,
    };
    this.agents.set(id, agent);
    if (!this.timelines.has(id)) this.timelines.set(id, []);
    return agent;
  }

  metadata(agentId: string): Record<string, any> { return this.agents.get(agentId)!.metadata; }
  goal(agentId: string): any { return this.metadata(agentId)["session-workbench-goal"]; }

  setTimeline(agentId: string, entries: any[]): void { this.timelines.set(agentId, structuredClone(entries)); }
  /** Append entries the way the real provider does: a new turn emits user/tool messages then assistant. */
  pushEntries(agentId: string, entries: any[]): void {
    const list = this.timelines.get(agentId) ?? [];
    list.push(...structuredClone(entries));
    this.timelines.set(agentId, list);
  }

  timelinePage(agentId: string, options: any = {}) {
    const all = this.timelines.get(agentId) ?? [];
    const limit = Math.max(1, Number(options.limit ?? 50));
    let slice: any[];
    if (options.direction === "before" && options.cursor?.seq !== undefined) slice = all.filter(e => Number(e.seqStart ?? 0) < Number(options.cursor.seq)).slice(-limit);
    else slice = all.slice(-limit);
    if (options.wholeTurns && slice.length > 0) {
      const oldest = slice[0]!.turnId;
      const firstSeq = Number(slice[0]!.seqStart ?? 0);
      slice = [...all.filter(e => e.turnId === oldest && Number(e.seqStart ?? 0) < firstSeq), ...slice];
    }
    const first = slice[0];
    const hasOlder = !!first && all.some(e => Number(e.seqStart ?? 0) < Number(first.seqStart ?? 0));
    return { entries: structuredClone(slice), hasOlder, startCursor: first ? { epoch: "epoch-1", seq: Number(first.seqStart ?? 0) } : null };
  }

  private receiptKey(agentId: string, messageId: string): string {
    return createHash("sha256").update(JSON.stringify(["send", agentId, messageId])).digest("hex");
  }

  private fingerprint(text: string, behavior: string): string {
    // Real host digest covers the whole request; these are the fields the workbench varies.
    return createHash("sha256").update(JSON.stringify({ prompt: text, activeTurnBehavior: behavior })).digest("hex");
  }

  admitSend(agentId: string, text: string, sendOptions: { messageId?: string; activeTurnBehavior?: string }): Promise<void> {
    const messageId = sendOptions.messageId ?? "";
    const behavior = sendOptions.activeTurnBehavior ?? "interrupt";
    const call: FakeSendCall = { agentId, text, messageId, activeTurnBehavior: behavior, outcome: "direct-delivered" };
    this.sendCalls.push(call);
    this.options.onSendCall?.(call);
    const key = messageId ? this.receiptKey(agentId, messageId) : "";
    const fp = this.fingerprint(text, behavior);
    const existing = key ? this.receipts.get(key) : undefined;
    if (existing) {
      if (existing.fingerprint !== fp) { call.outcome = "key_conflict"; this.rejectSends.push(call); return Promise.reject(new Error("agent_request_key_conflict")); }
      if (existing.state === "completed") { call.outcome = "deduplicated"; return Promise.resolve(); }
      call.outcome = "outcome_unknown"; this.rejectSends.push(call); return Promise.reject(new Error("agent_request_outcome_unknown"));
    }
    if (key) this.receipts.set(key, { agentId, fingerprint: fp, state: "pending", text, messageId });
    const a = this.agents.get(agentId);
    if (!a) return Promise.reject(new Error("agent_not_found"));
    if (behavior === "queue") {
      call.outcome = "queued";
      this.queue.push({ agentId, messageId: messageId || `host-${this.queue.length + 1}`, text, state: "queued" });
      if (this.options.autoDispatchQueue) void Promise.resolve().then(() => this.dispatchQueued(agentId));
      return Promise.resolve();
    }
    // steer/interrupt is delivered directly even when a turn is already running.
    this.deliver(agentId, messageId || `host-${this.deliveries.length + 1}`, text, behavior, "direct");
    return Promise.resolve();
  }

  /** Materialize the queued turn. AI/state tests call this explicitly after inspecting the queue. */
  async dispatchQueued(agentId: string, messageId?: string): Promise<boolean> {
    const item = this.queue.find(q => q.agentId === agentId && q.state === "queued" && (messageId === undefined || q.messageId === messageId));
    if (!item) return false;
    const a = this.agents.get(agentId);
    if (!a || a.status === "running") return false;
    item.state = "delivered";
    this.deliver(agentId, item.messageId, item.text, "queue", "queue");
    await settle();
    return true;
  }

  private deliver(agentId: string, messageId: string, text: string, behavior: string, via: "direct" | "queue"): void {
    this.deliveries.push({ agentId, messageId, text, activeTurnBehavior: behavior, via });
    const key = this.receiptKey(agentId, messageId);
    const receipt = this.receipts.get(key);
    if (receipt) receipt.state = "completed";
    const a = this.agents.get(agentId)!;
    if (a.archived) { a.archived = false; a.archivedAt = null; }
    const turnId = `host-turn-${this.turnSeq++}`;
    a.status = "running";
    a.attentionReason = null;
    const inboundType = messageId.startsWith("session-workbench:") ? "plugin" : "user";
    this.pushEntries(agentId, [
      { turnId, seqStart: this.nextSeq(agentId), item: { type: "user_message", text, messageId, clientMessageId: messageId, source: inboundType } },
    ]);
    if (this.hookSink) void Promise.resolve().then(() => this.hookSink?.({ kind: "turn.before", agentId, turnId }));
  }

  private nextSeq(agentId: string): number {
    const entries = this.timelines.get(agentId) ?? [];
    return entries.reduce((m, e) => Math.max(m, Number(e.seqStart ?? 0)), 0) + 1;
  }

  /** Simulate completion of the running turn: updates authoritative snapshot + fires the hook asynchronously. */
  async finishTurn(agentId: string, outcome: any, options: { attentionReason?: string | null; assistantText?: string; fireHook?: boolean } = {}): Promise<string | null> {
    const a = this.agents.get(agentId)!;
    const lastTurn = [...(this.timelines.get(agentId) ?? [])].reverse().find(e => typeof e.turnId === "string" && e.turnId.startsWith("host-turn-"));
    const turnId = lastTurn?.turnId ?? null;
    if (turnId && options.assistantText !== undefined) this.pushEntries(agentId, [{ turnId, seqStart: this.nextSeq(agentId), item: { type: "assistant_message", text: options.assistantText, messageId: `assistant-${this.nextSeq(agentId)}` } }]);
    a.status = outcome.kind === "failed" && options.attentionReason === undefined ? "error" : "idle";
    a.attentionReason = options.attentionReason === undefined ? (outcome.kind === "completed" ? "finished" : outcome.kind === "failed" ? "error" : null) : options.attentionReason;
    if (options.fireHook !== false) await this.hookSink?.({ kind: "turn.after", agentId, turnId, outcome });
    return turnId;
  }

  pendingQueueFor(agentId: string): FakeQueueItem[] { return this.queue.filter(q => q.agentId === agentId && (q.state === "queued" || q.state === "dispatching")); }
  actualDeliveriesFor(agentId: string): FakeDelivery[] { return this.deliveries.filter(d => d.agentId === agentId); }
}

export function goalContinuations(host: R57FakeHost, agentId: string): FakeSendCall[] {
  return host.sendCalls.filter(call => call.agentId === agentId && (call.text.includes("【目标模式续跑") || call.text.includes("【目标模式接力")));
}
