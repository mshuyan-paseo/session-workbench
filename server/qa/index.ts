import type { PluginHandlerContext, PluginHookResult, PluginServerContext, PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import { shouldInjectChoiceTools } from "../../shared/choices.ts";
import { buildQaAnswerPrompt, qaAnswersRpc, type QaControlInput, type QaControlOutput } from "../../shared/qa-answers.ts";
import { sanitizeText } from "../../shared/sanitize.ts";
import { MetadataTransactionManager } from "../metadata-tx.ts";
import { createQaTools } from "./agent-tools.ts";
import { QaAnswerService } from "./service.ts";
import { QaAnswerStore } from "./store.ts";

type PaseoApi = PluginHandlerContext["paseo"];

export interface QaServerOptions {
  /** 与 choices/requirements/goal 共享的按 agentId 串行事务管理器；未注入时自建。 */
  tx?: MetadataTransactionManager;
  /** 测试可注入确定性时钟。 */
  now?: () => number;
}

/**
 * R122 问答面板服务端处理器集（独立模块，不与 choices metadata 混用）：
 * - open.before：仅交互式顶层根会话且 capabilities 允许时附着 publish_qa_answer + QA 规范；
 * - control：mark_read / mark_unread / mark_all_read / remove，全部经 metadata-tx 原子提交；
 * - dispose：释放自有 service/store/可选的独占 tx，共享 tx 由统一入口释放。
 */
export function createQaHandlers(options: QaServerOptions = {}) {
  const ownsTx = options.tx === undefined;
  const tx = options.tx ?? new MetadataTransactionManager();
  let service: QaAnswerService | undefined;
  let disposed = false;

  const ensure = async (paseo: PaseoApi): Promise<QaAnswerService> => {
    if (disposed) throw new Error("问答面板插件已停止");
    if (!service) {
      tx.bind(paseo.agents);
      const store = new QaAnswerStore(paseo.agents, tx);
      service = new QaAnswerService(store, options.now ? { now: options.now } : {});
    }
    return service;
  };

  return {
    openBefore: async ({ request }: { request: PluginSessionOpenRequest }): Promise<PluginHookResult<"agent.open.before">> => {
      if (disposed || !shouldInjectChoiceTools(request)) return;
      const disabled = new Set(request.capabilities?.disabledTools ?? []);
      const tools = request.capabilities?.tools === false
        ? []
        : createQaTools(ensure).filter(tool => !disabled.has(tool.name));
      const prompt = request.capabilities?.appendSystemPrompt === false
        ? undefined
        : buildQaAnswerPrompt(tools.map(tool => tool.name));
      if (!tools.length && !prompt) return;
      return {
        ...request,
        tools: [...request.tools, ...tools],
        ...(prompt ? { appendSystemPrompt: [...(request.appendSystemPrompt ?? []), prompt] } : {}),
      };
    },
    control: async (input: QaControlInput, context: PluginHandlerContext): Promise<QaControlOutput> => {
      try {
        return await (await ensure(context.paseo)).control(input);
      } catch (error) {
        // RPC 失败出口同样经共享脱敏漏斗（≤200 字），绝不把宿主/底层错误原文传给客户端或日志。
        throw new Error(sanitizeText(error));
      }
    },
    async dispose() {
      if (disposed) {
        if (ownsTx) await tx.dispose();
        return;
      }
      disposed = true;
      await service?.dispose();
      if (ownsTx) await tx.dispose();
    },
  };
}

/** 独立注册包装（测试/独立部署）；生产由统一入口 index.server.ts 共享同一 MetadataTransactionManager 接线。 */
export function createQaServer(server: PluginServerContext, options: QaServerOptions = {}) {
  const handlers = createQaHandlers(options);
  const unhook = server.addHook("agent.open.before", handlers.openBefore);
  server.handle(qaAnswersRpc, handlers.control);
  return async () => {
    unhook();
    await handlers.dispose();
  };
}

export { createQaServer as createQaAnswerServer };
