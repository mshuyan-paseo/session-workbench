import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createChoiceServer } from "../../server/choices/index.ts";
import { CHOICES_TOOL } from "../../shared/choices.ts";
import { CHOICES_METADATA_KEY, type ChoicesDoc } from "../../shared/choices.ts";

/**
 * 多选卡片共享测试替身（忠实官方 agent.metadata 契约，与 requirements helpers 同型）。
 * createFakePaseo：内存版 PaseoApi.agents —— refresh 权威新鲜读（未知/删除返回 null）、
 * setMetadata 顶层键替换、可注入读写失败；send 记录调用并可注入失败（验证「选择已记录但通知发送失败」）。
 */
export type HookFn = (...args: any[]) => any;
export const CONTROL = "session-workbench.choices.control";

export interface FakeAgentRecord {
  metadata: Record<string, unknown>;
  deleted?: boolean;
  archivedAt?: string | null;
  labels?: Record<string, string>;
  parentAgentId?: string | null;
  parentAgent?: unknown;
  background?: boolean;
}

export function createFakePaseo() {
  const agents = new Map<string, FakeAgentRecord>();
  const calls = {
    refresh: [] as string[],
    setMetadata: [] as Array<{ agentId: string; patch: Record<string, unknown> }>,
    send: [] as Array<{ agentId: string; text: string; messageId?: string; activeTurnBehavior?: string }>,
    timelineRefetch: [] as Array<{ agentId: string; options?: any }>,
    queueList: [] as Array<{ agentId: string }>,
  };
  const failWrites = new Map<string, Error>();
  const failReads = new Map<string, Error>();
  /** R110：按真实 Paseo 0.22.4 fetch_agent_timeline_response 形状记录已提交的用户消息。 */
  const timelines = new Map<string, any[]>();
  let timelineError: Error | null = null;
  /** R2：畸形时间线响应注入（缺 entries / entries 非数组等），直接作为 refetch 返回值。 */
  let timelineResponseOverride: any = undefined;
  let sendFailure: Error | null = null;
  /** R117：可注入发送实现（模拟宿主 receipt pending/outcome_unknown、迟到成功等真实时序）。 */
  let sendImpl: ((agentId: string, text: string, options?: { messageId?: string; activeTurnBehavior?: string }) => Promise<void> | void) | null = null;
  /** R117：宿主待发送队列（queue.list）与可选查询失败注入。 */
  const queues = new Map<string, any[]>();
  let queueListFailure: Error | null = null;
  interface TimelineRowOptions {
    /** 默认生成有效 accepted turnId；显式 null 省略该字段（rejected wire 投影）；空串/非字符串用于畸形用例。 */
    turnId?: unknown;
    item?: Record<string, unknown>;
    entry?: Record<string, unknown>;
  }
  const pushTimelineUserMessage = (
    agentId: string,
    messageId: string,
    text = "<session-workbench-choices submitted>",
    options: TimelineRowOptions = {},
  ) => {
    const rows = timelines.get(agentId) ?? [];
    const row: any = {
      provider: "test",
      item: { type: "user_message", text, messageId, clientMessageId: messageId, ...(options.item ?? {}) },
      timestamp: new Date().toISOString(),
      seqStart: rows.length + 1,
      seqEnd: rows.length + 1,
      sourceSeqRanges: [{ startSeq: rows.length + 1, endSeq: rows.length + 1 }],
      collapsed: [],
      ...(options.entry ?? {}),
    };
    // 真实 accepted 入回合记录必带非空 turnId（agent-manager.js recordSubmittedPrompt options.turnId）。
    if (options.turnId === null) delete row.turnId;
    else if (options.turnId !== undefined) row.turnId = options.turnId;
    else row.turnId = `turn-accepted-${rows.length + 1}`;
    rows.push(row);
    timelines.set(agentId, rows);
  };
  const ensureRecord = (agentId: string): FakeAgentRecord => {
    let record = agents.get(agentId);
    if (!record) { record = { metadata: {}, labels: {} }; agents.set(agentId, record); }
    return record;
  };
  const snapshotOf = (agentId: string) => {
    const record = agents.get(agentId);
    if (!record || record.deleted) return null;
    return {
      id: agentId,
      metadata: { ...record.metadata },
      labels: { ...(record.labels ?? {}) },
      parentAgentId: record.parentAgentId ?? null,
      ...(record.parentAgent !== undefined ? { parentAgent: record.parentAgent } : {}),
      background: record.background ?? false,
      archivedAt: record.archivedAt ?? null,
    };
  };
  const api = {
    agents: {
      /** R50 服务端工具执行前实时子会话核验（官方新版 agents.get；旧版用 ref.refresh 兜底）。 */
      async get(agentId: string) {
        const record = agents.get(agentId) ?? ensureRecord(agentId);
        return record.deleted ? null : snapshotOf(agentId);
      },
      async list(_options?: any) {
        const entries: Array<{ agent: any }> = [];
        for (const agentId of agents.keys()) {
          const snapshot = snapshotOf(agentId);
          if (snapshot) entries.push({ agent: snapshot });
        }
        return { entries, pageInfo: { hasMore: false }, requestId: "test-list" };
      },
      ref(agentId: string) {
        return {
          id: agentId,
          async refresh() {
            calls.refresh.push(agentId);
            const failure = failReads.get(agentId);
            if (failure) throw failure;
            // 真实 PaseoApi.agents 以 ref(agentId).refresh() 为唯一权威新鲜读（0.22.4 无 agents.get）；
            // 本替身代表「该会话已存在」的内存宿主：未显式 seed 的活跃会话在权威读时按空 metadata 建档。
            if (!agents.has(agentId)) ensureRecord(agentId);
            const snapshot = snapshotOf(agentId);
            if (!snapshot) return null;
            return { agent: snapshot, project: null };
          },
          async setMetadata(patch: Record<string, unknown>) {
            calls.setMetadata.push({ agentId, patch });
            const failure = failWrites.get(agentId);
            if (failure) throw failure;
            const record = agents.get(agentId);
            if (record?.deleted) throw new Error(`代理 ${agentId} 不存在，无法写入 metadata`);
            const target = record ?? ensureRecord(agentId);
            for (const [key, value] of Object.entries(patch)) {
              if (value === null) delete target.metadata[key];
              else target.metadata[key] = value;
            }
          },
          async send(text: string, options?: { messageId?: string; activeTurnBehavior?: string }) {
            calls.send.push({ agentId, text, messageId: options?.messageId, activeTurnBehavior: options?.activeTurnBehavior });
            if (sendFailure) { const failure = sendFailure; sendFailure = null; throw failure; }
            if (sendImpl) { await sendImpl(agentId, text, options); return; }
            // 成功受理后宿主时间线会记录确定性 messageId；恢复扫描据此判定已送达。
            if (options?.messageId) pushTimelineUserMessage(agentId, options.messageId, text.split("\n")[0] ?? text);
          },
          queue: {
            async list() {
              calls.queueList.push({ agentId });
              if (queueListFailure) throw queueListFailure;
              return { items: [...(queues.get(agentId) ?? [])].map(item => ({ ...item })) };
            },
          },
          timeline: {
            async refetch(options?: any) {
              calls.timelineRefetch.push({ agentId, options });
              if (timelineError) throw timelineError;
              if (timelineResponseOverride !== undefined) return timelineResponseOverride;
              const entries = [...(timelines.get(agentId) ?? [])];
              return {
                type: "fetch_agent_timeline_response",
                payload: {
                  agentId,
                  direction: options?.direction ?? "tail",
                  projection: "projected",
                  entries,
                  hasOlder: false,
                  hasNewer: false,
                  startCursor: entries.length ? { epoch: "test", seq: entries[0].seqStart } : null,
                  endCursor: entries.length ? { epoch: "test", seq: entries[entries.length - 1].seqEnd } : null,
                  error: null,
                },
                entries,
                hasOlder: false,
                startCursor: entries.length ? { epoch: "test", seq: entries[0].seqStart } : null,
                endCursor: entries.length ? { epoch: "test", seq: entries[entries.length - 1].seqEnd } : null,
                error: null,
              };
            },
            async *pages(options: any = {}) {
              let direction = options.direction ?? "tail";
              let cursor = options.cursor;
              for (;;) {
                const page = await this.refetch({ ...options, direction, ...(cursor ? { cursor } : {}) });
                yield page;
                const payload = page?.payload ?? page;
                if (!payload || payload.error || payload.hasOlder !== true) return;
                if (payload.startCursor === null || payload.startCursor === undefined) throw new Error("cursor_missing");
                cursor = payload.startCursor;
                direction = "before";
              }
            },
          },
          current() {
            const record = agents.get(agentId);
            return record && !record.deleted ? { id: agentId, metadata: { ...record.metadata } } : null;
          },
        };
      },
    },
  };
  return {
    api, agents, calls, failWrites, failReads, ensureRecord,
    failNextSend(message: string) { sendFailure = new Error(message); },
    setTimelineFailure(error: Error | null) { timelineError = error; },
    setTimelineResponse(response: any) { timelineResponseOverride = response; },
    setSendImpl(impl: typeof sendImpl) { sendImpl = impl; },
    setQueueFailure(error: Error | null) { queueListFailure = error; },
    pushQueueItem(agentId: string, item: Record<string, unknown>) {
      const rows = queues.get(agentId) ?? [];
      rows.push({ ...item });
      queues.set(agentId, rows);
    },
    clearQueue(agentId: string) { queues.delete(agentId); },
    pushTimelineUserMessage,
    seedDoc(agentId: string, doc: ChoicesDoc) { ensureRecord(agentId).metadata[CHOICES_METADATA_KEY] = doc; },
    readDoc(agentId: string): ChoicesDoc | null {
      const raw = agents.get(agentId)?.metadata[CHOICES_METADATA_KEY];
      return raw === undefined || raw === null ? null : raw as ChoicesDoc;
    },
    hookAgent(agentId: string) { return { id: agentId, metadata: { ...(agents.get(agentId)?.metadata ?? {}) }, workspaceId: null, parentAgentId: null, provider: "test", cwd: "", title: null, background: false }; },
  };
}
export type FakePaseo = ReturnType<typeof createFakePaseo>;

export function createHarness(paseo: FakePaseo["api"]) {
  const hooks = new Map<string, HookFn>(), handlers = new Map<string, HookFn>();
  const server = {
    paseo,
    addHook(name: string, fn: HookFn) { hooks.set(name, fn); return () => hooks.delete(name); },
    handle(contract: { name: string }, fn: HookFn) { handlers.set(contract.name, fn); },
  } as unknown as PluginServerContext;
  return { hooks, handlers, server, context: { paseo } };
}

/** 完整夹具：假 PaseoApi + 真实服务入口 + 打开交互根会话取出工具。 */
export async function fixture() {
  const paseo = createFakePaseo();
  const harness = createHarness(paseo.api);
  const cleanup = createChoiceServer(harness.server);
  const opened = await harness.hooks.get("agent.open.before")!({
    request: { background: false, purpose: "interactive", labels: {}, appendSystemPrompt: [], tools: [], capabilities: { tools: true, appendSystemPrompt: true, disabledTools: [] } },
  }) as { tools: Array<{ name: string; execute: HookFn }>; appendSystemPrompt?: string[] };
  const tool = opened.tools.find(t => t.name === CHOICES_TOOL)!;
  const toolContext = (agentId: string) => ({ agent: { id: agentId }, paseo: paseo.api, notifications: {}, signal: new AbortController().signal }) as any;
  const callTool = async (agentId: string, input: unknown) => {
    const result = await tool.execute(input, toolContext(agentId)) as { structuredContent?: any; isError?: boolean };
    return { ...(result.structuredContent ?? result), isError: result.isError ?? false };
  };
  const callControl = (input: unknown) => harness.handlers.get(CONTROL)!(input, harness.context) as Promise<any>;
  const fireArchive = (agentId: string) => harness.hooks.get("agent.archive.after")!({ agent: paseo.hookAgent(agentId), archivedAt: new Date().toISOString() }, harness.context) as Promise<void>;
  return {
    paseo, ...harness, tool, callTool, callControl, fireArchive, cleanup, opened,
    async dispose() { await cleanup(); },
  };
}

/** 合法最小卡片入参。 */
export function validInput(overrides: Record<string, unknown> = {}) {
  return {
    title: "选择要发送的日报条目",
    items: [
      { id: "opt-a", label: "条目 A" },
      { id: "opt-b", label: "条目 B", defaultChecked: true },
    ],
    actions: [
      { id: "send_selected", label: "发送所选", kind: "primary", submitsSelections: true },
      { id: "skip_today", label: "今天不发", kind: "secondary", submitsSelections: false },
    ],
    ...overrides,
  };
}
