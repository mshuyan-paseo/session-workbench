import type { PluginHandlerContext, PluginHookContext, PluginHookPayload, PluginHookResult, PluginServerContext, PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import { buildChoicePrompt, CHOICES_METADATA_KEY, choicesRpc, shouldInjectChoiceTools, type ChoiceControlInput, type ChoiceControlOutput } from "../../shared/choices.ts";
import { sanitizeText } from "../../shared/sanitize.ts";
import { MetadataTransactionManager } from "../metadata-tx.ts";
import { createChoiceTools } from "./agent-tools.ts";
import { ChoiceService, type ChoiceClock } from "./service.ts";
import { ChoiceStore } from "./store.ts";

type PaseoApi = PluginHandlerContext["paseo"];

export interface ChoiceServerOptions {
  tx?: MetadataTransactionManager;
  clock?: ChoiceClock;
  /** 统一入口与 R50 waitingUser 协同时传入：同事务同步等待项，提示词改由 waitingUser 合并一次注入不重复。 */
  waitingUser?: unknown;
}

/**
 * 多选卡片处理器集（不注册钩子）：统一入口把同名钩子合并为一次注册。
 * 与需求/目标共享 MetadataTransactionManager，同会话并发读改写互不覆写。
 */
export function createChoiceHandlers(options: ChoiceServerOptions = {}) {
  const ownsTx = options.tx === undefined;
  const tx = options.tx ?? new MetadataTransactionManager();
  const hasWaitingUser = options.waitingUser !== undefined;
  let service: ChoiceService | undefined;
  let disposed = false;
  const log = (message: string) => console.warn(`[session-workbench] ${sanitizeText(message)}`);

  const ensure = async (paseo: PaseoApi): Promise<ChoiceService> => {
    if (disposed) throw new Error("多选卡片插件已停止");
    if (!service) {
      tx.bind(paseo.agents);
      const store = new ChoiceStore(paseo.agents, tx);
      const send = (agentId: string, text: string, opts: { messageId: string; activeTurnBehavior: string }) =>
        paseo.agents.ref(agentId).send(text, { messageId: opts.messageId, activeTurnBehavior: "steer" });
      service = new ChoiceService(store, { send, clock: options.clock, syncWaitingUser: hasWaitingUser });
    }
    return service;
  };

  return {
    openBefore: async ({ request }: { request: PluginSessionOpenRequest }): Promise<PluginHookResult<"agent.open.before">> => {
      if (disposed || !shouldInjectChoiceTools(request)) return;
      const disabled = new Set(request.capabilities?.disabledTools ?? []);
      const tools = request.capabilities?.tools === false
        ? []
        : createChoiceTools(ensure).filter(tool => !disabled.has(tool.name));
      // 与 R50 waitingUser 协同时，由 waitingUser.openBefore 按合并工具集一次性注入 ≤4 行指引，避免重复。
      const prompt = hasWaitingUser || request.capabilities?.appendSystemPrompt === false
        ? undefined
        : buildChoicePrompt(tools.map(tool => tool.name));
      if (!tools.length && !prompt) return;
      return {
        ...request,
        tools: [...request.tools, ...tools],
        ...(prompt ? { appendSystemPrompt: [...(request.appendSystemPrompt ?? []), prompt] } : {}),
      };
    },
    archiveAfter: async (event: PluginHookPayload<"agent.archive.after">, context: PluginHookContext) => {
      if (disposed) return;
      const raw = event.agent.metadata?.[CHOICES_METADATA_KEY];
      if (raw === undefined || raw === null) return;
      try {
        await (await ensure(context.paseo)).archive(event.agent.id);
      } catch (error) {
        log(`多选卡片归档处置失败（非致命）：${sanitizeText(error)}`);
      }
    },
    control: async (input: ChoiceControlInput, context: PluginHandlerContext): Promise<ChoiceControlOutput> =>
      (await ensure(context.paseo)).control(input),
    async dispose() {
      disposed = true;
      await service?.dispose();
      if (ownsTx) await tx.dispose();
    },
  };
}

/** 独立注册包装（测试与单独部署用）；统一入口经 createChoiceHandlers 合并接线。 */
export function createChoiceServer(server: PluginServerContext, options: ChoiceServerOptions = {}) {
  const handlers = createChoiceHandlers(options);
  const unhooks = [
    server.addHook("agent.open.before", handlers.openBefore),
    server.addHook("agent.archive.after", handlers.archiveAfter),
  ];
  server.handle(choicesRpc, handlers.control);
  return async () => {
    for (const unhook of unhooks) unhook();
    await handlers.dispose();
  };
}
