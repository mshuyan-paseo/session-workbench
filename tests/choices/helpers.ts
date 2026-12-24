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
  };
  const failWrites = new Map<string, Error>();
  const failReads = new Map<string, Error>();
  let sendFailure: Error | null = null;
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
