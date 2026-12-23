import type {
  PluginHandlerContext,
  PluginHookContext,
  PluginHookPayload,
  PluginHookResult,
  PluginSessionOpenRequest,
} from "@getpaseo/plugin/server";
import { shouldInjectChoiceTools } from "../../shared/choices.ts";
import {
  WAITING_USER_METADATA_KEY,
  buildUserConfirmationPrompt,
} from "../../shared/waiting-user.ts";
import { sanitizeText } from "../../shared/sanitize.ts";
import { MetadataTransactionManager } from "../metadata-tx.ts";
import { createWaitingUserTools } from "./agent-tools.ts";
import { WaitingUserService, type WaitingUserClock } from "./service.ts";
import { WaitingUserStore } from "./store.ts";

type PaseoApi = PluginHandlerContext["paseo"];

export interface WaitingUserServerOptions {
  tx?: MetadataTransactionManager;
  clock?: WaitingUserClock;
}

/**
 * R50「等待用户确认」处理器集（第一段，不注册新 RPC、不挂 agent.permission.before）。
 * 与目标/需求/多选卡片共享同一 MetadataTransactionManager；
 * 同一清除函数同时接入 agent.turn.before 与 agent.turn.after（completed/failed/canceled 全覆盖）。
 */
export function createWaitingUserHandlers(options: WaitingUserServerOptions = {}) {
  const ownsTx = options.tx === undefined;
  const tx = options.tx ?? new MetadataTransactionManager();
  let service: WaitingUserService | undefined;
  let disposed = false;
  const log = (message: string) => console.warn(`[session-workbench] ${sanitizeText(message)}`);

  const ensure = async (paseo: PaseoApi): Promise<WaitingUserService> => {
    if (disposed) throw new Error("等待用户确认模块已停止");
    if (!service) {
      tx.bind(paseo.agents);
      const store = new WaitingUserStore(paseo.agents as any, tx, log);
      service = new WaitingUserService(store, { clock: options.clock, log });
    }
    return service;
  };

  const hasWaitingData = (agentId: string, metadata: Readonly<Record<string, unknown>> | null | undefined): boolean =>
    Boolean(service?.hasPendingRecheck(agentId))
    || (metadata?.[WAITING_USER_METADATA_KEY] !== undefined && metadata?.[WAITING_USER_METADATA_KEY] !== null);

  const handleTurn = async (
    event: { agent: { id: string; metadata?: Readonly<Record<string, unknown>> | null }; turnId: string | null },
    context: PluginHookContext,
  ) => {
    if (disposed) return;
    if (!hasWaitingData(event.agent.id, event.agent.metadata)) return;
    try {
      await (await ensure(context.paseo)).reconcileUserReplies(event.agent.id, event.turnId);
    } catch (error) {
      log(`等待用户确认回合清除失败（非致命）：${sanitizeText(error)}`);
    }
  };

  return {
    openBefore: async ({ request }: { request: PluginSessionOpenRequest }): Promise<PluginHookResult<"agent.open.before">> => {
      if (disposed || !shouldInjectChoiceTools(request)) return;
      const disabled = new Set(request.capabilities?.disabledTools ?? []);
      const tools = request.capabilities?.tools === false
        ? []
        : createWaitingUserTools(ensure).filter(tool => !disabled.has(tool.name));
      const allTools = [...request.tools, ...tools];
      const prompt = request.capabilities?.appendSystemPrompt === false
        ? undefined
        : buildUserConfirmationPrompt(allTools.map(tool => tool.name));
      if (!tools.length && !prompt) return;
      return {
        ...request,
        tools: allTools,
        ...(prompt ? { appendSystemPrompt: [...(request.appendSystemPrompt ?? []), prompt] } : {}),
      };
    },
    turnBefore: async (event: PluginHookPayload<"agent.turn.before">, context: PluginHookContext) => {
      await handleTurn(event, context);
    },
    turnAfter: async (event: PluginHookPayload<"agent.turn.after">, context: PluginHookContext) => {
      await handleTurn(event, context);
    },
    archiveAfter: async (event: PluginHookPayload<"agent.archive.after">, context: PluginHookContext) => {
      if (disposed) return;
      const raw = event.agent.metadata?.[WAITING_USER_METADATA_KEY];
      if (raw === undefined || raw === null) return;
      try {
        await (await ensure(context.paseo)).archive(event.agent.id);
      } catch (error) {
        log(`等待用户确认归档处置失败（非致命）：${sanitizeText(error)}`);
      }
    },
    async dispose() {
      disposed = true;
      await service?.dispose();
      if (ownsTx) await tx.dispose();
    },
  };
}
