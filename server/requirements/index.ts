import { existsSync } from "node:fs";
import { join } from "node:path";
import type { PluginHandlerContext, PluginHookContext, PluginHookPayload, PluginHookResult, PluginServerContext, PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import { LEGACY_METADATA_KEY, METADATA_KEY, requirementLiveRpc, requirementRpc, requirementSessionSchema, type RequirementControlInput, type RequirementItem, type RequirementLiveFacts, type RequirementLiveInput, type RequirementView } from "../../shared/contracts.ts";
import { formatOpenRequirementsIndex } from "../../shared/requirements.ts";
import { sanitizeText } from "../../shared/sanitize.ts";
import { MetadataTransactionManager } from "../metadata-tx.ts";
import { resolvePaseoHome } from "../paseo-home.ts";
import { buildRequirementChecklistPrompt, createRequirementTools, REQUIREMENT_LIST_TOOL, shouldInjectRequirementTools } from "./agent-tools.ts";
import { migrateLegacyLedger, MIGRATION_MARKER } from "./migration.ts";
import { RequirementService } from "./service.ts";
import { RequirementStore } from "./store.ts";
import { createRequirementLeaseRuntime, type RequirementLeaseRuntimeOptions } from "./lease-bootstrap.ts";
import { RequirementLeaseCoordinator } from "./lease-coordinator.ts";

/** 服务端上下文中的完整官方 PaseoApi（类型经 SDK 派生，不直接 import @getpaseo/client）。 */
type PaseoApi = PluginHandlerContext["paseo"];

export interface RequirementServerOptions {
  /** 与目标模块共享的按 agentId 串行事务管理器；未注入时自建。 */
  tx?: MetadataTransactionManager;
  /** V14 P1-09：租约运行时注入口（生产缺省读本机受保护配置；测试可注入临时配置/宿主适配）。 */
  lease?: RequirementLeaseRuntimeOptions;
}

/**
 * 需求清单处理器集（不注册钩子）：统一入口把同名钩子合并为一次注册；
 * createRequirementChecklistServer 是独立注册包装（测试与单独部署用）。
 */
export function createRequirementHandlers(options: RequirementServerOptions = {}) {
  const home = resolvePaseoHome();
  const legacyRoot = join(home, "plugin-settings", "requirement-checklist");
  const log = (message: string) => console.log(`[session-workbench] ${sanitizeText(message)}`);
  let service: RequirementService | undefined;
  let leaseRuntime: ReturnType<typeof createRequirementLeaseRuntime> | undefined;
  let starting: Promise<void> | undefined;
  let disposed = false;
  // 旧账本待迁移判定（工厂创建时一次廉价同步检查）：迁移完成前，回合/归档钩子
  // 即使钩子快照里没有本模块 metadata 也要唤醒服务，保证旧数据先迁入再处置。
  let legacyPending = existsSync(legacyRoot) && !existsSync(join(legacyRoot, MIGRATION_MARKER));

  /**
   * 懒初始化：首个工具执行/RPC/相关钩子到达时绑定该上下文的官方 PaseoApi 并启动服务
   * （含一次性旧账本迁移）。失败的启动不会被半吊子复用：下一次调用从头开始。
   */
  async function ensure(paseo: PaseoApi): Promise<RequirementService> {
    if (disposed) throw new Error("需求清单插件已停止");
    if (!service) {
      const tx = options.tx ?? new MetadataTransactionManager(paseo.agents);
      tx.bind(paseo.agents);
      const runtime = createRequirementLeaseRuntime(paseo, options.lease ?? {});
      const coordinator = new RequirementLeaseCoordinator(runtime.port, runtime.policy);
      leaseRuntime = runtime;
      const created = new RequirementService(new RequirementStore(paseo.agents, tx), {
        migrate: async () => {
          const result = await migrateLegacyLedger({ root: legacyRoot, access: paseo.agents, log });
          // 迁移每服务实例只跑一次；仍有写入失败时下次插件启动幂等重试。
          legacyPending = result.failed.length > 0;
        },
        lease: coordinator,
      });
      service = created;
      starting = (async () => { await created.start(); })().catch(async (error: unknown) => {
        if (service === created) { service = undefined; starting = undefined; }
        await created.dispose();
        await leaseRuntime?.port.dispose();
        leaseRuntime = undefined;
        throw error;
      });
    }
    await starting;
    return service!;
  }

  /** 钩子快照是否表明该会话可能需要服务：已有本模块新/旧 metadata 键，或旧账本尚待迁移。 */
  const relevant = (metadata: Readonly<Record<string, unknown>> | null | undefined): boolean =>
    legacyPending
    || (metadata?.[METADATA_KEY] !== undefined && metadata?.[METADATA_KEY] !== null)
    || (metadata?.[LEGACY_METADATA_KEY] !== undefined && metadata?.[LEGACY_METADATA_KEY] !== null);

  return {
    openBefore: async ({ request }: { request: PluginSessionOpenRequest }): Promise<PluginHookResult<"agent.open.before">> => {
      if (disposed || !shouldInjectRequirementTools(request)) return;
      // Attach only what this open can actually use: no tools at all when the host delivers none,
      // and never a tool the provider's policy blocked.
      const disabled = new Set(request.capabilities?.disabledTools ?? []);
      const tools = request.capabilities?.tools === false
        ? []
        : createRequirementTools(ensure).filter(tool => !disabled.has(tool.name));
      const prompt = request.capabilities?.appendSystemPrompt === false
        ? undefined
        : buildRequirementChecklistPrompt(tools.map(tool => tool.name));
      // 派单 77（R24）：注入未闭需求精简索引。open.before 请求携带代理 metadata 快照
      // （SDK PluginSessionOpenRequest.metadata，0.22.1 lifecycle.d.ts 核实），确定性解析、零 RPC；
      // 损坏/读取异常静默降级并打脱敏 warning，绝不阻塞会话打开。
      // 边界约定（派单 77 §3.3.1，单测 r24-hooks 覆盖）：即使本次 tools 被禁用导致不注入工具定义，
      // 只要 appendSystemPrompt !== false 且确有未关闭需求，仍注入只读索引——
      // allowToolHints:false 使溢出提示不引导调用被禁工具，也不注入工具规范；
      // 无工具且无未闭需求时维持原契约什么都不附加。
      let index: string | undefined;
      if (request.capabilities?.appendSystemPrompt !== false) {
        try {
          const raw = request.metadata?.[METADATA_KEY] ?? request.metadata?.[LEGACY_METADATA_KEY];
          if (raw !== undefined && raw !== null) {
            const parsed = requirementSessionSchema.safeParse(raw);
            if (!parsed.success || parsed.data.agentId !== request.agentId) {
              console.warn("[session-workbench] 会话打开时需求快照读取失败（非致命，未注入索引）：metadata 损坏或归属不符");
            } else if (parsed.data.archivedAt === null) {
              index = formatOpenRequirementsIndex(parsed.data.items, {
                allowToolHints: tools.some(tool => tool.name === REQUIREMENT_LIST_TOOL),
              });
            }
          }
        } catch (error) {
          console.warn(`[session-workbench] 会话打开时需求快照读取失败（非致命，未注入索引）：${sanitizeText(error)}`);
        }
      }
      if (!tools.length && !prompt && !index) return;
      const appended = [prompt, index].filter((text): text is string => Boolean(text));
      return {
        ...request,
        tools: [...request.tools, ...tools],
        ...(appended.length ? { appendSystemPrompt: [...(request.appendSystemPrompt ?? []), ...appended] } : {}),
      };
    },
    turnBefore: async (event: PluginHookPayload<"agent.turn.before">, context: PluginHookContext) => {
      // 归档过的会话重新运行：清除归档标记（宿主广播后客户端 useAgent 自动恢复展示）。
      // 钩子快照无本模块数据且无待迁移旧账本时零 RPC 跳过。
      if (disposed || !relevant(event.agent.metadata)) return;
      const ready = await ensure(context.paseo);
      await ready.resume(event.agent.id);
    },
    /**
     * 派单 77（R24）：agent.turn.after 静默累计 in_progress 条目的停滞轮数。
     * 与目标引擎共用同一按 agentId 串行事务管理器（统一入口接线）；
     * 钩子快照无本模块数据且无待迁移旧账本时零 RPC 跳过；
     * 失败按非致命脱敏 warning 记录，绝不影响回合收尾，绝不向任何会话发消息。
     */
    turnAfter: async (event: PluginHookPayload<"agent.turn.after">, context: PluginHookContext) => {
      if (disposed || !relevant(event.agent.metadata)) return;
      try {
        const ready = await ensure(context.paseo);
        await ready.bumpStaleTurns(event.agent.id);
      } catch (error) {
        console.warn(`[session-workbench] 需求停滞轮数累计失败（非致命）：${sanitizeText(error)}`);
      }
    },
    archiveAfter: async (event: PluginHookPayload<"agent.archive.after">, context: PluginHookContext) => {
      // 宿主不等待这个钩子：失败只记录非致命警告，绝不影响会话归档本身。
      if (disposed || !relevant(event.agent.metadata)) return;
      try {
        const ready = await ensure(context.paseo);
        await ready.archive(event.agent.id);
      } catch (error) {
        console.warn(`[session-workbench] 归档处置失败（非致命）：${sanitizeText(error)}`);
      }
    },
    control: async (input: RequirementControlInput, context: PluginHandlerContext): Promise<RequirementView> =>
      (await ensure(context.paseo)).control(input),
    /** R174：面板挂载时一次性读取实时副行事实（只读；无轮询、无 metadata 写入）。 */
    live: async (input: RequirementLiveInput, context: PluginHandlerContext): Promise<RequirementLiveFacts> =>
      (await ensure(context.paseo)).live(input.agentId, context.paseo),
    /** 目标模式联动只读面（派单 77 R24）：index.server.ts 接入 GoalEngine.getOpenRequirements。 */
    openItems: async (agentId: string, paseo: PaseoApi): Promise<RequirementItem[]> =>
      (await ensure(paseo)).openItems(agentId),
    /** r2-6：需求全集（含已关闭/已并入）供目标引擎守卫锁定曾登记过的运行中子会话。 */
    allItems: async (agentId: string, paseo: PaseoApi): Promise<RequirementItem[]> =>
      (await ensure(paseo)).allItems(agentId),
    /** R134 SW-H1：合并读取 open/all 需求与 metadata 快照（GoalEngine 已取得 metadata 时纯解析零 RPC）。 */
    itemsSnapshot: async (agentId: string, paseo: PaseoApi, metadata?: Readonly<Record<string, unknown>> | null) =>
      (await ensure(paseo)).itemsSnapshot(agentId, metadata),
    /**
     * 返工 #1 M2：正式入口在首次完成宿主上下文绑定（含启动自举 goal.wake）时主动预热运行时；
     * ensure 同步构造租约运行时并立即异步启动恢复，不等待任何工具调用或租约计划。
     */
    warm: (paseo: PaseoApi): void => {
      if (disposed) return;
      void ensure(paseo).catch(error => console.warn(`[session-workbench] 需求运行时预热失败（非致命，下一次访问会重试）：${sanitizeText(error)}`));
    },
    dispose: async () => {
      disposed = true;
      await starting?.catch(() => {});
      await service?.dispose();
      await leaseRuntime?.port.dispose();
    },
  };
}

export function createRequirementChecklistServer(server: PluginServerContext, options: RequirementServerOptions = {}) {
  const handlers = createRequirementHandlers(options);
  const unhooks = [
    server.addHook("agent.open.before", handlers.openBefore),
    server.addHook("agent.turn.before", handlers.turnBefore),
    // 派单 77（R24）：独立部署包装与统一入口同契约注册停滞累计钩子。
    server.addHook("agent.turn.after", handlers.turnAfter),
    server.addHook("agent.archive.after", handlers.archiveAfter),
  ];
  registerRequirementRpcs(server, handlers);
  return async () => {
    for (const unhook of unhooks) unhook();
    await handlers.dispose();
  };
}

/**
 * 242-SW 热修：需求 RPC 注册面唯一实现——正式入口 index.server.ts 与备用独立入口
 * createRequirementChecklistServer 共用，杜绝正式入口漏注册只读 live 契约。
 * - control（面板写/读）：串行事务新鲜读后直接落 agent.metadata，宿主原生广播全端，
 *   客户端 useAgent 响应式更新；get/refresh 为权威新鲜读。
 * - live（R174 实时副行）：独立只读 RPC，输出不是需求视图，故不与 control 合并。
 */
export function registerRequirementRpcs(
  server: Pick<PluginServerContext, "handle">,
  handlers: Pick<ReturnType<typeof createRequirementHandlers>, "control" | "live">,
): void {
  server.handle(requirementRpc, handlers.control);
  server.handle(requirementLiveRpc, handlers.live);
}

export type { RequirementView };
