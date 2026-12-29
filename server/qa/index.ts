import type { PluginHandlerContext, PluginHookResult, PluginServerContext, PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import { shouldInjectChoiceTools } from "../../shared/choices.ts";
import { buildQaAnswerPrompt, qaAnswersRpc, type QaControlInput, type QaControlOutput } from "../../shared/qa-answers.ts";
import { sanitizeText } from "../../shared/sanitize.ts";
import { MetadataTransactionManager } from "../metadata-tx.ts";
import { createQaTools } from "./agent-tools.ts";
import { guardQaControlTarget } from "./guards.ts";
import { QaAnswerService } from "./service.ts";
import { QaAnswerStore } from "./store.ts";

type PaseoApi = PluginHandlerContext["paseo"];

export interface QaServerOptions {
  /** 与 choices/requirements/goal 共享的按 agentId 串行事务管理器；未注入时自建。 */
  tx?: MetadataTransactionManager;
  /** R221: long-lived host service API injected from contribute(server.paseo). */
  paseo?: PaseoApi;
  /** 测试可注入确定性时钟。 */
  now?: () => number;
}

/**
 * R122 问答面板服务端处理器集（独立模块，不与 choices metadata 混用）：
 * - open.before：仅交互式顶层根会话且 capabilities 允许时附着 publish_qa_answer + QA 规范；
 * - control：mark_read / mark_unread / mark_all_read / remove；写入前实时核验目标会话存在/非归档/非子会话/非后台，
 *   再经 metadata-tx 新鲜读验文档归属并原子提交；任何拒绝明确返回 { ok:false, error } 且零写盘；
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
      const runtimePaseo = options.paseo ?? paseo;
      tx.bind(runtimePaseo.agents);
      const store = new QaAnswerStore(runtimePaseo.agents, tx);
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
        const agentId = input && typeof input.agentId === "string" ? input.agentId : "";
        const target = await guardQaControlTarget(context.paseo, agentId);
        if (!target.ok) return { ok: false, error: target.error };
        return await (await ensure(context.paseo)).control(input);
      } catch (error) {
        // 输入复核/文档缺失或损坏/跨属/事务错误统一明确 ok:false，错误经共享脱敏漏斗（≤200 字）且零写盘。
        return { ok: false, error: sanitizeText(error) };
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
  const servicePaseo = (server as { paseo?: PaseoApi }).paseo;
  const handlers = createQaHandlers({ ...options, ...(servicePaseo ? { paseo: servicePaseo } : {}) });
  const unhook = server.addHook("agent.open.before", handlers.openBefore);
  server.handle(qaAnswersRpc, handlers.control);
  return async () => {
    unhook();
    await handlers.dispose();
  };
}

export { createQaServer as createQaAnswerServer };
