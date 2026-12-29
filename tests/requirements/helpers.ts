import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createRequirementChecklistServer } from "../../server/requirements/index";
import { REQUIREMENT_LIST_TOOL, REQUIREMENT_UPSERT_TOOL } from "../../server/requirements/agent-tools";
import { METADATA_KEY, type RequirementSessionDoc } from "../../shared/contracts";
import type { RequirementView } from "../../shared/contracts";
import { CHOICES_METADATA_KEY, choicesDocSchema } from "../../shared/choices";

/**
 * 官方 agent.metadata 架构的共享测试替身。
 *
 * createFakePaseo：内存版官方 PaseoApi.agents 契约替身——
 *   - ref(id).refresh() 权威新鲜读：未知/已删除代理返回 null（官方 fetch_agent 契约）；
 *   - ref(id).setMetadata(patch) 顶层键替换、null 删除键，返回后本地缓存同步；
 *   - 可注入读/写失败、损坏 metadata、已删除代理，覆盖 fail-closed 与迁移边界。
 * 真实 SDK 入口（defineRpc/defineAgentTool/addHook 契约）仍走真实安装版。
 */

export type HookFn = (...args: any[]) => any;
export const CONTROL = "requirement-checklist.control";

export interface FakeAgentRecord {
  metadata: Record<string, unknown>;
  deleted?: boolean;
  /** Optional live turn snapshot (R204 staged-card binding tests). */
  activeTurn?: { turnId: string; startedAt?: string | null } | null;
}

export function createFakePaseo() {
  const agents = new Map<string, FakeAgentRecord>();
  const calls = {
    refresh: [] as string[],
    setMetadata: [] as Array<{ agentId: string; patch: Record<string, unknown> }>,
  };
  const failWrites = new Map<string, Error>();
  const failReads = new Map<string, Error>();

  const ensureRecord = (agentId: string): FakeAgentRecord => {
    let record = agents.get(agentId);
    if (!record) { record = { metadata: {} }; agents.set(agentId, record); }
    return record;
  };

  const api = {
    agents: {
      ref(agentId: string) {
        return {
          id: agentId,
          async refresh() {
            calls.refresh.push(agentId);
            const failure = failReads.get(agentId);
            if (failure) throw failure;
            const record = agents.get(agentId);
            if (!record || record.deleted) return null;
            return {
              agent: {
                id: agentId,
                metadata: { ...record.metadata },
                ...(record.activeTurn !== undefined ? { activeTurn: record.activeTurn === null ? null : { ...record.activeTurn } } : {}),
              },
              project: null,
            };
          },
          async setMetadata(patch: Record<string, unknown>) {
            calls.setMetadata.push({ agentId, patch });
            const failure = failWrites.get(agentId);
            if (failure) throw failure;
            // 真实宿主中工具/RPC 必然作用于已存在的代理：写入时代理记录自动存在；
            // 显式标记 deleted 的代理模拟已彻底删除，宿主拒绝写入。
            const record = agents.get(agentId);
            if (record?.deleted) throw new Error(`代理 ${agentId} 不存在，无法写入 metadata`);
            const target = record ?? ensureRecord(agentId);
            for (const [key, value] of Object.entries(patch)) {
              if (value === null) delete target.metadata[key];
              else target.metadata[key] = value;
            }
          },
          current() {
            const record = agents.get(agentId);
            return record && !record.deleted
              ? {
                id: agentId,
                metadata: { ...record.metadata },
                ...(record.activeTurn !== undefined ? { activeTurn: record.activeTurn === null ? null : { ...record.activeTurn } } : {}),
              }
              : null;
          },
        };
      },
    },
  };

  return {
    api,
    agents,
    calls,
    failWrites,
    failReads,
    ensureRecord,
    /** 直接播种一份会话文档（模拟既有 metadata 状态）。 */
    seedDoc(agentId: string, doc: RequirementSessionDoc): void {
      ensureRecord(agentId).metadata[METADATA_KEY] = doc;
    },
    /** 读取当前存储的会话文档（断言终态用）。 */
    readDoc(agentId: string): RequirementSessionDoc | null {
      const raw = agents.get(agentId)?.metadata[METADATA_KEY];
      return raw === undefined || raw === null ? null : raw as RequirementSessionDoc;
    },
    /** 钩子事件中的代理描述：metadata 取当前存储快照（与宿主钩子载荷一致）。 */
    hookAgent(agentId: string) {
      return { id: agentId, metadata: { ...(agents.get(agentId)?.metadata ?? {}) } };
    },
    setActiveTurn(agentId: string, turnId: string | null) {
      ensureRecord(agentId).activeTurn = turnId === null ? null : { turnId, startedAt: null };
    },
  };
}

export type FakePaseo = ReturnType<typeof createFakePaseo>;

/**
 * R112：为只验证需求其它语义的既有夹具播种一张当前活跃待确认卡（真实 Date.now 验证期）。
 * waiting 硬约束/守卫失联专项测试不调用本函数，或另行撤回/过期后再断言。
 */
export function seedActiveChoiceCard(paseo: FakePaseo, agentId: string, cardId = "c-active"): void {
  const now = Date.now();
  const doc = choicesDocSchema.parse({
    version: 1,
    agentId,
    nextSeq: 2,
    archivedAt: null,
    updatedAt: now,
    cards: {
      [cardId]: {
        cardId,
        inputKey: `seed-${cardId}`,
        title: "测试用活跃待确认卡",
        mode: "single",
        allowNote: false,
        groups: [],
        items: [{ id: "done", label: "我已完成" }],
        actions: [{ id: "confirm", label: "确认", kind: "primary", submitsSelections: true }],
        createdAt: now,
        expiresAt: now + 3_600_000,
        submission: null,
        resolved: null,
      },
    },
  });
  paseo.ensureRecord(agentId).metadata[CHOICES_METADATA_KEY] = doc;
}

export function createHarness(paseo: FakePaseo["api"] = createFakePaseo().api) {
  const hooks = new Map<string, HookFn>(), handlers = new Map<string, HookFn>();
  const server = {
    paseo,
    addHook(name: string, fn: HookFn) { hooks.set(name, fn); return () => hooks.delete(name); },
    handle(contract: { name: string }, fn: HookFn) { handlers.set(contract.name, fn); },
  } as unknown as PluginServerContext;
  return { hooks, handlers, server, context: { paseo } };
}

const roots: string[] = [];

/**
 * 完整夹具：临时 PASEO_HOME（旧账本迁移用）+ 真实服务入口 + 假 PaseoApi 上下文。
 * seedLegacy 在 contribute 之前执行（legacyPending 判定发生在 contribute 时）。
 */
export async function fixture(prefix: string, seedLegacy?: (legacyRoot: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), prefix));
  roots.push(root);
  const previousHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = join(root, "home");
  const legacyRoot = join(process.env.PASEO_HOME, "plugin-settings", "requirement-checklist");
  if (seedLegacy) await seedLegacy(legacyRoot);
  const paseo = createFakePaseo();
  const harness = createHarness(paseo.api);
  const cleanup = createRequirementChecklistServer(harness.server);
  const opened = await harness.hooks.get("agent.open.before")!({
    request: { background: false, purpose: "interactive", labels: {}, appendSystemPrompt: [], tools: [] },
  }) as { tools: Array<{ name: string; input: { safeParse: (v: unknown) => { success: boolean }; parse: (v: unknown) => unknown }; execute: HookFn }> };
  const upsert = opened.tools.find(tool => tool.name === REQUIREMENT_UPSERT_TOOL)!;
  const list = opened.tools.find(tool => tool.name === REQUIREMENT_LIST_TOOL)!;
  const toolContext = (agentId: string) => ({
    agent: { id: agentId }, paseo: paseo.api, notifications: {}, signal: new AbortController().signal,
  }) as any;
  const callUpsert = (agentId: string, items: unknown) => upsert.execute({ items }, toolContext(agentId)) as Promise<any>;
  const callList = (agentId: string, input: unknown = {}) => list.execute(input, toolContext(agentId)) as Promise<any>;
  const callControl = (agentId: string, action: "get" | "refresh" | "clear_closed" = "get") =>
    harness.handlers.get(CONTROL)!({ agentId, action }, harness.context) as Promise<RequirementView>;
  const setStatus = (agentId: string, itemId: string, status: "done" | "cancelled") =>
    harness.handlers.get(CONTROL)!({ agentId, action: "set_status", itemId, status }, harness.context) as Promise<RequirementView>;
  const fireTurnBefore = (agentId: string) =>
    harness.hooks.get("agent.turn.before")!({ agent: paseo.hookAgent(agentId), turnId: "turn-1" }, harness.context) as Promise<void>;
  const fireArchive = (agentId: string) =>
    harness.hooks.get("agent.archive.after")!({ agent: paseo.hookAgent(agentId), archivedAt: new Date().toISOString() }, harness.context) as Promise<void>;
  return {
    root, paseo, ...harness, upsert, list, callUpsert, callList, callControl, setStatus, fireTurnBefore, fireArchive, cleanup,
    legacyRoot,
    async dispose() {
      await cleanup();
      if (previousHome === undefined) delete process.env.PASEO_HOME; else process.env.PASEO_HOME = previousHome;
      await rm(root, { recursive: true, force: true });
    },
  };
}

/** 测试收尾统一清理临时目录（afterEach 调用）。 */
export async function cleanupFixtureRoots(): Promise<void> {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
}
