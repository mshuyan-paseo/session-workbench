import type { PluginHandlerContext, PluginHookContext, PluginHookPayload, PluginHookResult, PluginServerContext, PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import { buildChoicePrompt, CHOICES_METADATA_KEY, choicesRpc, shouldInjectChoiceTools, type ChoiceControlInput, type ChoiceControlOutput } from "../../shared/choices.ts";
import { sanitizeText } from "../../shared/sanitize.ts";
import { MetadataTransactionManager } from "../metadata-tx.ts";
import { createChoiceTools } from "./agent-tools.ts";
import { ChoiceService } from "./service.ts";
import { ChoiceStore } from "./store.ts";

type PaseoApi = PluginHandlerContext["paseo"];

export interface ChoiceServerOptions {
  tx?: MetadataTransactionManager;
  /** R50：卡片创建/提交/撤回后通知目标引擎立即重评估并刷新定时器。 */
  onChoicesChanged?: (agentId: string) => void;
}

/**
 * 多选卡片处理器集（不注册钩子）：统一入口把同名钩子合并为一次注册。
 * 与需求/目标共享 MetadataTransactionManager，同会话并发读改写互不覆写。
 */
export function createChoiceHandlers(options: ChoiceServerOptions = {}) {
  const ownsTx = options.tx === undefined;
  const tx = options.tx ?? new MetadataTransactionManager();
  let service: ChoiceService | undefined;
  let disposed = false;
  const log = (message: string) => console.warn(`[session-workbench] ${sanitizeText(message)}`);

  const ensure = async (paseo: PaseoApi): Promise<ChoiceService> => {
    if (disposed) throw new Error("多选卡片插件已停止");
    if (!service) {
      tx.bind(paseo.agents);
      const store = new ChoiceStore(paseo.agents, tx);
      // R50：回传统一 activeTurnBehavior:"queue"（不打断后台正在执行的其他任务；idle/waiting_user 立即唤醒）。
      const send = (agentId: string, text: string, opts: { messageId: string; activeTurnBehavior: string }) =>
        paseo.agents.ref(agentId).send(text, { messageId: opts.messageId, activeTurnBehavior: "queue" });
      service = new ChoiceService(store, { send, onChoicesChanged: options.onChoicesChanged });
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
      const prompt = request.capabilities?.appendSystemPrompt === false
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
