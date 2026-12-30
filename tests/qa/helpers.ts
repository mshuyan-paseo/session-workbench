import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { MetadataTransactionManager } from "../../server/metadata-tx.ts";
import { createChoiceHandlers } from "../../server/choices/index.ts";
import { createQaV3Handlers } from "../../server/qa/v3.ts";
import { CHOICES_TOOL, RESOLVE_CHOICES_TOOL } from "../../shared/choices.ts";

/**
 * R145 QA v3 集成测试夹具：真实 MetadataTransactionManager + 真实 choices/QA 服务，
 * 仅替换宿主 PaseoApi（agent.metadata 新鲜读写、timeline.refetch、send、list）。
 */
export type HookFn = (...args: any[]) => any;

export interface FakeQaAgent {
  id: string;
  cwd: string;
  status: string;
  activeTurn: { turnId: string; startedAt: string | null } | null;
  metadata: Record<string, unknown>;
  labels: Record<string, string>;
  parentAgentId?: string | null;
  parentAgent?: unknown;
  background?: boolean;
  archivedAt?: string | null;
  deleted?: boolean;
  /** R235: Paseo 0.23.1 live snapshot fields used by the deterministic mark gate. */
  waitingOn?: number;
  localWaitingOn?: number;
  backgroundWork?: { count?: number; runningCount?: number; heartbeatCount?: number } | null;
  nextTurnPending?: boolean;
}

export interface TimelineEntryLike {
  turnId?: string | null;
  seqStart: number;
  seqEnd?: number;
  provider?: string;
  timestamp?: string;
  item: Record<string, unknown>;
  [key: string]: unknown;
}

export function userEntry(turnId: string, seq: number, text: string, extra: Record<string, unknown> = {}): TimelineEntryLike {
  return {
    turnId, seqStart: seq, seqEnd: seq, provider: "test", timestamp: new Date().toISOString(),
    item: { type: "user_message", text, messageId: `m-${turnId}-${seq}`, ...extra },
  };
}

export function assistantEntry(turnId: string, seq: number, text: string, extra: Record<string, unknown> = {}): TimelineEntryLike {
  return {
    turnId, seqStart: seq, seqEnd: seq, provider: "test", timestamp: new Date().toISOString(),
    item: { type: "assistant_message", text, messageId: `a-${turnId}-${seq}`, ...extra },
  };
}

export function toolEntry(
  turnId: string,
  seq: number,
  input: unknown,
  opts: { callId?: string; status?: string; error?: unknown; form?: "antigravity" | "dsh" } = {},
): TimelineEntryLike {
  const callId = opts.callId ?? `call-${turnId}-${seq}`;
  const status = opts.status ?? "completed";
  const error = opts.error === undefined ? null : opts.error;
  const item: Record<string, any> = {
    type: "tool_call",
    callId,
    status,
    error,
    detail: { type: "unknown", input, output: null },
  };
  if ((opts.form ?? "dsh") === "antigravity") {
    item.name = `paseo.${CHOICES_TOOL}`;
    item.mcp = { server: "paseo", tool: CHOICES_TOOL };
  } else {
    item.name = `mcp__paseo__${CHOICES_TOOL}`;
  }
  return { turnId, seqStart: seq, seqEnd: seq, provider: "test", timestamp: new Date().toISOString(), item };
}

/** R162：timeline 中成功完成的 mark_qa_topic 工具调用（DSH name 形态）。 */
export function markToolEntry(
  turnId: string,
  seq: number,
  input: Record<string, unknown>,
  opts: { callId?: string; status?: string; error?: unknown } = {},
): TimelineEntryLike {
  const callId = opts.callId ?? `call-mark-${turnId}-${seq}`;
  return rawEntry(turnId, seq, {
    type: "tool_call",
    callId,
    status: opts.status ?? "completed",
    error: opts.error === undefined ? null : opts.error,
    name: "mcp__paseo__mark_qa_topic",
    detail: { type: "unknown", input, output: null },
  });
}

export function rawEntry(turnId: string, seq: number, item: Record<string, unknown>): TimelineEntryLike {
  return { turnId, seqStart: seq, seqEnd: seq, provider: "test", timestamp: new Date().toISOString(), item };
}

export function payloadOf(entries: unknown[], extra: Record<string, unknown> = {}) {
  const list = Array.isArray(entries) ? entries : [];
  const first = list[0] as any;
  const last = list[list.length - 1] as any;
  const payload = {
    type: "fetch_agent_timeline_response",
    agentId: "test", direction: "tail", projection: "projected",
    entries: list,
    hasOlder: false, hasNewer: false,
    startCursor: first ? { epoch: "e1", seq: first.seqStart } : null,
    endCursor: last ? { epoch: "e1", seq: last.seqEnd ?? last.seqStart } : null,
    error: null,
    ...extra,
  };
  // 真实 refetch 返回扁平 payload（entries/hasOlder/startCursor/error 在顶层）；
  // 同时保留 payload 包裹兼容旧读取方（读取器优先解包 .payload）。
  return { ...payload, payload };
}

export function validCardInput(overrides: Record<string, unknown> = {}) {
  return {
    title: "选择发布方案",
    items: [
      { id: "opt-a", label: "方案 A" },
      { id: "opt-b", label: "方案 B", defaultChecked: true },
    ],
    actions: [
      { id: "send_selected", label: "发送所选", kind: "primary", submitsSelections: true },
      { id: "skip_today", label: "今天不发", kind: "secondary", submitsSelections: false },
    ],
    ...overrides,
  };
}

export function createFakeQaPaseo() {
  const agents = new Map<string, FakeQaAgent>();
  const calls = {
    refresh: [] as string[],
    setMetadata: [] as Array<{ agentId: string; patch: Record<string, unknown> }>,
    send: [] as Array<{ agentId: string; text: string; messageId?: string; activeTurnBehavior?: string; images?: Array<{ data: string; mimeType: string }> }>,
    timelineRefetch: [] as Array<{ agentId: string; options: any }>,
  };
  let sendFailure: Error | null = null;
  let sendImpl: ((agentId: string, text: string, options?: any) => Promise<void> | void) | null = null;
  let writeFailure: Error | null = null;
  let refreshFailure: Error | null = null;
  const timelineQueues = new Map<string, any[]>();
  const timelineEntries = new Map<string, TimelineEntryLike[]>();
  let timelineFailure: Error | null = null;

  const ensure = (agentId: string): FakeQaAgent => {
    let record = agents.get(agentId);
    if (!record) {
      record = { id: agentId, cwd: process.cwd(), status: "idle", activeTurn: null, metadata: {}, labels: {} };
      agents.set(agentId, record);
    }
    return record;
  };

  const snapshotOf = (agentId: string) => {
    const r = agents.get(agentId);
    if (!r || r.deleted) return null;
    return {
      id: r.id,
      cwd: r.cwd,
      status: r.status,
      activeTurn: r.activeTurn,
      metadata: structuredClone(r.metadata),
      labels: { ...r.labels },
      parentAgentId: r.parentAgentId ?? null,
      ...(r.parentAgent !== undefined ? { parentAgent: r.parentAgent } : {}),
      background: r.background ?? false,
      archivedAt: r.archivedAt ?? null,
      // 与真实宿主一致：waitingOn 缺省时省略该键，供 shouldAdmitQaMark 走 countedBackgroundWork 回退；
      // 显式 waitingOn:0（包括仅 heartbeat 的计划任务）则保留为权威 0，不得被裸 backgroundWork.count 覆盖。
      ...(r.waitingOn !== undefined ? { waitingOn: r.waitingOn } : {}),
      ...(r.localWaitingOn !== undefined ? { localWaitingOn: r.localWaitingOn } : {}),
      backgroundWork: r.backgroundWork === undefined ? null : r.backgroundWork,
      ...(r.nextTurnPending !== undefined ? { nextTurnPending: r.nextTurnPending } : {}),
    };
  };

  const api = {
    agents: {
      async list(_opts?: any) {
        const entries: Array<{ agent: any }> = [];
        for (const id of agents.keys()) {
          const snap = snapshotOf(id);
          if (snap) entries.push({ agent: snap });
        }
        return { entries, pageInfo: { hasMore: false }, requestId: "test" };
      },
      ref(agentId: string) {
        return {
          id: agentId,
          async refresh() {
            calls.refresh.push(agentId);
            if (refreshFailure) throw refreshFailure;
            const snap = snapshotOf(agentId);
            if (!snap) return null;
            return { agent: snap, project: null };
          },
          async setMetadata(patch: Record<string, unknown>) {
            calls.setMetadata.push({ agentId, patch: structuredClone(patch) });
            if (writeFailure) { const failure = writeFailure; writeFailure = null; throw failure; }
            const record = ensure(agentId);
            if (record.deleted) throw new Error(`agent ${agentId} missing`);
            for (const [k, v] of Object.entries(patch)) {
              if (v === null) delete record.metadata[k];
              else record.metadata[k] = structuredClone(v);
            }
          },
          async send(text: string, options?: any) {
            calls.send.push({
              agentId, text, messageId: options?.messageId, activeTurnBehavior: options?.activeTurnBehavior,
              ...(Array.isArray(options?.images) ? { images: structuredClone(options.images) } : {}),
            });
            if (sendFailure) { const e = sendFailure; sendFailure = null; throw e; }
            if (sendImpl) { await sendImpl(agentId, text, options); return; }
          },
          queue: { async list() { return { items: [] }; } },
          timeline: {
            async refetch(options?: any) {
              calls.timelineRefetch.push({ agentId, options: options ?? {} });
              if (timelineFailure) throw timelineFailure;
              const queue = timelineQueues.get(agentId);
              if (queue && queue.length > 0) {
                const next = queue.shift();
                if (next instanceof Error) throw next;
                return next;
              }
              const all = timelineEntries.get(agentId) ?? [];
              const direction = options?.direction ?? "tail";
              if (direction === "tail") {
                if (all.length === 0) return payloadOf([]);
                const limit = typeof options?.limit === "number" ? options.limit : 20;
                if (options?.wholeTurns === true && limit === 1) {
                  const lastTurn = all[all.length - 1]!.turnId;
                  const turnEntries = all.filter(e => e.turnId === lastTurn);
                  return payloadOf(turnEntries, { hasOlder: all.some(e => e.turnId !== lastTurn) });
                }
                return payloadOf(all.slice(-limit));
              }
              const cursorSeq = options?.cursor?.seq;
              if (typeof cursorSeq === "number") {
                const older = all.filter(e => (e.seqEnd ?? e.seqStart) < cursorSeq);
                const limit = typeof options?.limit === "number" ? options.limit : 20;
                if (options?.wholeTurns === true && limit === 1 && older.length > 0) {
                  const prevTurn = older[older.length - 1]!.turnId;
                  const turnEntries = all.filter(e => e.turnId === prevTurn);
                  return payloadOf(turnEntries, { hasOlder: all.some(e => e.turnId !== prevTurn) });
                }
                return payloadOf(older.slice(-limit));
              }
              return payloadOf(all);
            },
            async *pages(options: any = {}) {
              let direction = options.direction ?? "tail";
              let cursor = options.cursor;
              for (;;) {
                const page = await this.refetch({ ...options, direction, ...(cursor ? { cursor } : {}) });
                yield page;
                const payload = page?.payload ?? page;
                if (!payload || payload.error || payload.hasOlder !== true) return;
                if (!payload.startCursor || typeof payload.startCursor !== "object") throw new Error("cursor_missing");
                cursor = payload.startCursor;
                direction = "before";
              }
            },
          },
        };
      },
    },
  };

  return {
    api, agents, calls, ensure, snapshotOf, timelineEntries, timelineQueues,
    failNextSend(message: string) { sendFailure = new Error(message); },
    setSendImpl(impl: typeof sendImpl) { sendImpl = impl; },
    failNextWrite(message: string) { writeFailure = new Error(message); },
    failNextRefresh(message: string) { refreshFailure = new Error(message); },
    setTimelineFailure(error: Error | null) { timelineFailure = error; },
    setTimeline(agentId: string, entries: TimelineEntryLike[]) { timelineEntries.set(agentId, entries); },
    enqueueTimeline(agentId: string, response: any) {
      const q = timelineQueues.get(agentId) ?? [];
      q.push(response);
      timelineQueues.set(agentId, q);
    },
    metadataOf(agentId: string) { return ensure(agentId).metadata; },
    hookAgent(agentId: string) {
      const r = ensure(agentId);
      return {
        id: agentId, metadata: structuredClone(r.metadata), workspaceId: null, parentAgentId: r.parentAgentId ?? null,
        provider: "test", cwd: r.cwd, title: null, background: r.background ?? false,
      };
    },
  };
}

export type FakeQaPaseo = ReturnType<typeof createFakeQaPaseo>;

export interface QaHarnessOptions {
  now?: () => number;
  archiveRoot?: string;
  retryDelaysMs?: number[];
  stagingTtlMs?: number;
  continuationWindowMs?: number;
  recoverySweepMs?: number;
  maxRetryWindowMs?: number;
  log?: (line: string) => void;
  /** 兼容旧 choices 包装使用；默认走 R145 staged 流程。 */
  legacyImmediate?: boolean;
  /** R174 r3: tests inject a short ChoiceService send timeout for deterministic late-success coverage. */
  choiceSendTimeoutMs?: number;
  /** R184: reuse the same fake host + archive across a cold handler restart. */
  paseo?: FakeQaPaseo;
  /** R184: background queued-delivery retry delays (empty = no automatic retry). */
  queueRetryDelaysMs?: number[];
  queueSendTimeoutMs?: number;
  queuePersistRetryMs?: number;
  /** R185 r2: shorter pure-image wait budget for deterministic unknown-UI browser tests. */
  imageSendTimeoutMs?: number;
  /** R191 r2 I-8: injectable pending TTL / transport watchdog upper bound for deterministic liveness tests. */
  imagePendingTtlMs?: number;
  /** R184 amendment: isolated temporary home for trusted artifact image roots. */
  trustedImageHome?: string;
  /** R185 r2: injectable virtual clock timers shared by ChoiceService and QA v3 transport wait. */
  setTimer?: (callback: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

export async function createQaHarness(options: QaHarnessOptions = {}) {
  const paseo = options.paseo ?? createFakeQaPaseo();
  const ownArchive = options.archiveRoot === undefined;
  const archiveRoot = options.archiveRoot ?? mkdtempSync(join(tmpdir(), "sw-qa-v3-"));
  const tx = new MetadataTransactionManager(paseo.api.agents as any);
  let choices: ReturnType<typeof createChoiceHandlers>;
  const hooks = new Map<string, HookFn>();
  const handlers = new Map<string, HookFn>();
  const server = {
    addHook(name: string, fn: HookFn) { hooks.set(name, fn); return () => hooks.delete(name); },
    handle(contract: { name: string }, fn: HookFn) { handlers.set(contract.name, fn); },
  } as unknown as PluginServerContext;
  const qa = createQaV3Handlers({
    tx,
    paseo: paseo.api as any,
    ...(options.now ? { now: options.now } : {}),
    archiveRoot,
    ...(options.retryDelaysMs ? { retryDelaysMs: options.retryDelaysMs } : {}),
    ...(options.stagingTtlMs !== undefined ? { stagingTtlMs: options.stagingTtlMs } : {}),
    ...(options.continuationWindowMs !== undefined ? { continuationWindowMs: options.continuationWindowMs } : {}),
    ...(options.recoverySweepMs !== undefined ? { recoverySweepMs: options.recoverySweepMs } : {}),
    ...(options.maxRetryWindowMs !== undefined ? { maxRetryWindowMs: options.maxRetryWindowMs } : {}),
    ...(options.queueRetryDelaysMs !== undefined ? { queueRetryDelaysMs: options.queueRetryDelaysMs } : {}),
    ...(options.queueSendTimeoutMs !== undefined ? { queueSendTimeoutMs: options.queueSendTimeoutMs } : {}),
    ...(options.queuePersistRetryMs !== undefined ? { queuePersistRetryMs: options.queuePersistRetryMs } : {}),
    ...(options.imageSendTimeoutMs !== undefined ? { imageSendTimeoutMs: options.imageSendTimeoutMs } : {}),
    ...(options.imagePendingTtlMs !== undefined ? { imagePendingTtlMs: options.imagePendingTtlMs } : {}),
    ...(options.setTimer !== undefined ? { setTimer: options.setTimer } : {}),
    ...(options.clearTimer !== undefined ? { clearTimer: options.clearTimer } : {}),
    ...(options.trustedImageHome !== undefined ? { trustedImageHome: options.trustedImageHome } : {}),
    log: options.log ?? (() => {}),
    onCommitted: (agentId: string) => { try { choices?.notifyChanged(agentId); } catch { /* ignore */ } },
    submitChoiceCard: (agentId, cardId, actionId, selectedIds, note, hooks) => choices.submitForQa(paseo.api as any, agentId, cardId, actionId, selectedIds, note, hooks),
    submitBatchCards: (agentId, cards, text, hooks) => choices.enqueueBatchForQa(paseo.api as any, agentId, cards, text, hooks),
    submitBatchCardsDirect: (agentId, cards, text, hooks) => choices.submitBatchForQa(paseo.api as any, agentId, cards, text, hooks),
    isChoiceBatchInflight: (agentId, messageId) => choices?.isBatchMessageInflight(agentId, messageId) ?? false,
    getChoiceBatchStartedAt: (agentId, messageId) => choices?.getBatchTransportStartedAt(agentId, messageId),
    isChoiceBatchConfirmedPersistPending: (agentId, messageId) => choices?.isBatchConfirmedPersistPending(agentId, messageId) ?? false,
    markChoiceBatchOrphaned: (agentId, messageId) => choices?.markBatchTransportOrphaned(agentId, messageId) ?? false,
    flushChoiceBatchConfirmed: (agentId, messageId) => choices ? choices.flushConfirmedBatch(agentId, messageId) : Promise.resolve(false),
  });
  choices = createChoiceHandlers({
    tx,
    paseo: paseo.api as any,
    ...(options.now ? { now: options.now } : {}),
    ...(options.choiceSendTimeoutMs !== undefined ? { sendTimeoutMs: options.choiceSendTimeoutMs } : {}),
    ...(options.setTimer !== undefined ? { setTimer: options.setTimer } : {}),
    ...(options.clearTimer !== undefined ? { clearTimer: options.clearTimer } : {}),
    ...(options.legacyImmediate ? {} : {
      stageChoice: (_paseo: any, agentId: string, input: any) => qa.stageChoice(agentId, input),
      resolveStaged: (paseo: any, agentId: string, input: any) => qa.resolveStaged(paseo, agentId, input),
    }),
    onChoicesChanged: (agentId: string) => { void qa.reconcileChoices(agentId).catch(() => {}); },
    onDeliveryStateChanged: (agentId: string) => { void qa.reconcileChoices(agentId).catch(() => {}); },
    augmentSingleSubmit: async (agentId, recordedDoc, card, submission, at) => {
      const augmented = await qa.augmentSingleChoiceSubmitStageOne(agentId, recordedDoc, card, submission, at);
      return augmented?.patch;
    },
  });
  const request = {
    background: false, purpose: "interactive", labels: {}, agentId: "a1", workspaceId: "w1", provider: "test", cwd: process.cwd(), title: null, reason: "create", metadata: {}, appendSystemPrompt: [], tools: [], mcpServers: {}, env: {},
    capabilities: { tools: true, appendSystemPrompt: true, mcpServers: true, disabledTools: [] },
  };
  const openedChoices = await choices.openBefore({ request } as any) as { tools: Array<{ name: string; execute: HookFn }>; appendSystemPrompt?: string[] } | undefined;
  // R162：与生产统一入口一致，在确认卡片链之后追加问答标记工具/规范（仅交互式顶层根会话）。
  const openedQa = await qa.openBefore({ request: (openedChoices ?? request) as any }) as { tools: Array<{ name: string; execute: HookFn }>; appendSystemPrompt?: string[] } | undefined;
  const opened = openedQa ?? openedChoices;
  const tools = opened?.tools ?? [];
  const toolContext = (agentId: string) => ({ agent: { id: agentId }, paseo: paseo.api, notifications: {}, signal: new AbortController().signal }) as any;
  const callTool = async (name: string, agentId: string, input: unknown) => {
    const tool = tools.find(t => t.name === name);
    if (!tool) throw new Error(`tool ${name} not attached (got ${tools.map(t => t.name).join(",")})`);
    const result = await tool.execute(input, toolContext(agentId)) as { structuredContent?: any; text?: string; isError?: boolean };
    return { ...(result.structuredContent ?? { text: result.text }), isError: result.isError ?? false };
  };
  const requestChoices = (agentId: string, input: unknown) => callTool(CHOICES_TOOL, agentId, input);
  const resolveChoices = (agentId: string, input: unknown) => callTool(RESOLVE_CHOICES_TOOL, agentId, input);
  const requestMark = (agentId: string, input: unknown) => callTool("mark_qa_topic", agentId, input);
  const callControl = (input: unknown) => qa.control(input as any, { paseo: paseo.api } as any) as Promise<any>;
  const callImage = (input: unknown) => qa.imageRead(input as any, { paseo: paseo.api } as any) as Promise<any>;
  const turnBefore = async (agentId: string, turnId: string | null) => {
    paseo.ensure(agentId);
    await qa.onTurnBefore({ agent: paseo.hookAgent(agentId) as any, turnId });
  };
  const turnAfter = async (agentId: string, turnId: string | null, outcome: any = { kind: "completed" }) => {
    paseo.ensure(agentId);
    await qa.onTurnAfter({ agent: paseo.hookAgent(agentId) as any, turnId, outcome } as any);
  };
  const archiveAfter = async (agentId: string) => {
    const agent = paseo.hookAgent(agentId);
    paseo.ensure(agentId).archivedAt = new Date().toISOString();
    await qa.archiveAfter({ agent: agent as any, archivedAt: new Date().toISOString() } as any);
  };
  return {
    paseo, tx, qa, choices, handlers, hooks, archiveRoot, opened, tools, request,
    callTool, requestChoices, resolveChoices, requestMark, callControl, callImage, turnBefore, turnAfter, archiveAfter,
    startTurn(agentId: string, turnId: string, status = "running") {
      const r = paseo.ensure(agentId);
      r.activeTurn = { turnId, startedAt: new Date().toISOString() };
      r.status = status;
    },
    endTurn(agentId: string, status = "idle") {
      const r = paseo.ensure(agentId);
      r.activeTurn = null;
      r.status = status;
    },
    async dispose() {
      await choices.dispose();
      await qa.dispose();
      await tx.dispose();
      if (ownArchive) { try { rmSync(archiveRoot, { recursive: true, force: true }); } catch { /* best effort */ } }
    },
  };
}

export type QaHarness = Awaited<ReturnType<typeof createQaHarness>>;

export const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
