import type { PluginHandlerContext, PluginHookContext, PluginHookPayload, PluginHookResult, PluginServerContext, PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import { buildChoicePrompt, CHOICES_METADATA_KEY, choicesRpc, shouldInjectChoiceTools, type ChoiceControlInput, type ChoiceControlOutput, type ChoicesDoc, type ChoiceSubmission, type StoredChoiceCard } from "../../shared/choices.ts";
import { sanitizeText } from "../../shared/sanitize.ts";
import { MetadataTransactionManager } from "../metadata-tx.ts";
import { createChoiceTools, type ChoiceToolDelegates } from "./agent-tools.ts";
import { ChoiceService, type ChoiceBatchCardInput, type ChoiceBatchOutcome, type ChoiceBatchStageHooks, type ChoiceRecoveryAgent } from "./service.ts";
import { ChoiceStore } from "./store.ts";
import { probeChoiceTimelineDelivery } from "./delivery-probe.ts";

type PaseoApi = PluginHandlerContext["paseo"];

export interface ChoiceServerOptions {
  tx?: MetadataTransactionManager;
  /** R221: long-lived host service API injected from contribute(server.paseo); preferred over any caller-scoped fallback. */
  paseo?: PaseoApi;
  /** R50：卡片创建/提交/撤回后通知目标引擎立即重评估并刷新定时器。 */
  onChoicesChanged?: (agentId: string) => void;
  /** R145：发送终态通知（sent/failed）供 QA reconcile；旧测试不注入时零影响。 */
  onDeliveryStateChanged?: (agentId: string, cardId: string, delivery: "pending" | "sent" | "failed") => void;
  /** R145：生产统一入口注入的 QA v3 暂存/草稿撤回委托。 */
  stageChoice?: ChoiceToolDelegates["stageChoice"];
  resolveStaged?: ChoiceToolDelegates["resolveStaged"];
  /**
   * R184 r2 M2: direct timeline ChoiceCard / legacy `choices.submit` atomic QA stage-one delegate. The returned patch
   * (frozen public QA + private state) is written in the SAME metadata transaction as ChoicesDoc, so awaiting clears
   * and consumedUpToRoundSeq advances together. Absent for pure legacy installs/tests without QA v3.
   */
  augmentSingleSubmit?: (
    agentId: string,
    recordedDoc: ChoicesDoc,
    card: StoredChoiceCard,
    submission: ChoiceSubmission,
    now: number,
  ) => Promise<Record<string, unknown> | undefined> | Record<string, unknown> | undefined;
  /** R110：测试/嵌入方可注入更短发送超时；生产缺省 CHOICE_SEND_TIMEOUT_MS。 */
  sendTimeoutMs?: number;
  /** R185 r2：可注入统一时钟定时器（与 QA v3 同一虚拟时钟），生产缺省 setTimeout/clearTimeout。 */
  setTimer?: (callback: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  /** R191 r3：可注入统一时钟源，供卡片直发看门狗 startedAt 与 QA 协调器同源同钟。 */
  now?: () => number;
}

/**
 * R110：启动扫描枚举候选代理（真实 Paseo 0.22.4 agents.list 分页，entries[].agent 含完整 metadata）。
 * 旧测试替身若未实现 list，按无候选返回空集，不把宿主能力缺失误报为恢复失败。
 */
async function listChoiceRecoveryAgents(paseo: PaseoApi): Promise<ChoiceRecoveryAgent[]> {
  const agents = paseo?.agents as any;
  if (!agents || typeof agents.list !== "function") return [];
  const recovered: ChoiceRecoveryAgent[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < 50; page += 1) {
    const listed: any = await agents.list({
      filter: { includeArchived: false, includeBackground: true },
      page: { limit: 200, ...(cursor !== undefined ? { cursor } : {}) },
    });
    for (const entry of listed?.entries ?? []) {
      const agent = (entry as any)?.agent ?? entry;
      if (typeof agent?.id !== "string" || agent.id.length === 0) continue;
      recovered.push({
        id: agent.id,
        metadata: agent.metadata !== null && typeof agent.metadata === "object" && !Array.isArray(agent.metadata)
          ? agent.metadata as Readonly<Record<string, unknown>>
          : null,
      });
    }
    if (listed?.pageInfo?.hasMore !== true) break;
    const next = typeof listed.pageInfo.nextCursor === "string" && listed.pageInfo.nextCursor.length > 0
      ? listed.pageInfo.nextCursor : null;
    if (next === null || seenCursors.has(next)) break;
    seenCursors.add(next);
    cursor = next;
  }
  return recovered;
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
  let startupRecoveryStarted = false;
  const log = (message: string) => console.warn(`[session-workbench] ${sanitizeText(message)}`);

  const ensure = async (paseo: PaseoApi): Promise<ChoiceService> => {
    if (disposed) throw new Error("多选卡片插件已停止");
    if (!service) {
      const runtimePaseo = options.paseo ?? paseo;
      tx.bind(runtimePaseo.agents);
      const store = new ChoiceStore(runtimePaseo.agents, tx);
      // R50：回传统一 activeTurnBehavior:"queue"（不打断后台正在执行的其他任务；idle/waiting_user 立即唤醒）。
      const send = (agentId: string, text: string, opts: { messageId: string; activeTurnBehavior: string; images?: Array<{ data: string; mimeType: string }> }) =>
        runtimePaseo.agents.ref(agentId).send(text, {
          messageId: opts.messageId, activeTurnBehavior: "queue",
          ...(opts.images && opts.images.length > 0 ? { images: opts.images } : {}),
        });
      service = new ChoiceService(store, {
        send,
        onChoicesChanged: options.onChoicesChanged,
        ...(options.onDeliveryStateChanged ? { onDeliveryStateChanged: options.onDeliveryStateChanged } : {}),
  ...(options.sendTimeoutMs !== undefined ? { sendTimeoutMs: options.sendTimeoutMs } : {}),
  ...(options.setTimer !== undefined ? { setTimer: options.setTimer } : {}),
  ...(options.clearTimer !== undefined ? { clearTimer: options.clearTimer } : {}),
  ...(options.now !== undefined ? { now: options.now } : {}),
        probeDelivery: (agentId, messageId) => probeChoiceTimelineDelivery(runtimePaseo, agentId, messageId),
        listAgents: () => listChoiceRecoveryAgents(runtimePaseo),
      });
      // R110：服务创建即启动异步 pending 扫描（不阻塞首次 open/工具调用）；on-demand getCards 再次兜底核对。
      if (!startupRecoveryStarted) {
        startupRecoveryStarted = true;
        void service.recoverPending().catch(error => log(`多选卡片启动恢复失败（非致命）：${sanitizeText(error)}`));
      }
    }
    return service;
  };

  return {
    openBefore: async ({ request }: { request: PluginSessionOpenRequest }): Promise<PluginHookResult<"agent.open.before">> => {
      if (disposed || !shouldInjectChoiceTools(request)) return;
      const disabled = new Set(request.capabilities?.disabledTools ?? []);
      const tools = request.capabilities?.tools === false
        ? []
        : createChoiceTools(ensure, {
          ...(options.stageChoice ? { stageChoice: options.stageChoice } : {}),
          ...(options.resolveStaged ? { resolveStaged: options.resolveStaged } : {}),
        }).filter(tool => !disabled.has(tool.name));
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
    control: async (input: ChoiceControlInput, context: PluginHandlerContext): Promise<ChoiceControlOutput> => {
      const service = await ensure(context.paseo);
      if (input.action !== "submit" || !options.augmentSingleSubmit) return service.control(input);
      const augment = options.augmentSingleSubmit;
      const card = await service.submit(input.agentId, input.cardId, input.actionId, input.selectedIds, input.note, {
        augmentStageOne: (recordedDoc, recordedCard, submission, at) =>
          augment(input.agentId, recordedDoc, recordedCard, submission, at),
      });
      return { card };
    },
    /** R145：QA 提交新卡后经同一回调通知目标重评估（不重复创建服务）。 */
    notifyChanged: (agentId: string): void => {
      try { options.onChoicesChanged?.(agentId); } catch { /* 通知失败不影响原子提交 */ }
    },
    /** R145：QA 专注页 submit_choice 复用完整 ChoiceService 两阶段发送/校验，并在阶段一原子附加 QA patch。 */
    submitForQa: async (
      paseo: PaseoApi,
      agentId: string,
      cardId: string,
      actionId: string,
      selectedIds: readonly string[],
      note: string | undefined,
      hooks: import("./service.ts").ChoiceSubmitStageHooks,
    ) => (await ensure(paseo)).submit(agentId, cardId, actionId, selectedIds, note, hooks),
    /** R174 r2: QA 专注页 submit_batch 复用同一 ChoiceService 的单事务多卡校验 + 唯一合并消息两阶段投递。 */
    submitBatchForQa: async (
      paseo: PaseoApi,
      agentId: string,
      items: readonly ChoiceBatchCardInput[],
      text: string | undefined,
      hooks: ChoiceBatchStageHooks,
    ): Promise<ChoiceBatchOutcome> => (await ensure(paseo)).submitBatch(agentId, items, text, hooks),
    /** R191 r2：暴露底层批次传输真实在途/落盘待完成/看门狗孤儿化入口，供 QA 协调器单一真相查询。 */
    isBatchMessageInflight: (agentId: string, messageId: string): boolean =>
      service?.isBatchMessageInflight(agentId, messageId) ?? false,
    getBatchTransportStartedAt: (agentId: string, messageId: string): number | undefined =>
      service?.getBatchTransportStartedAt(agentId, messageId),
    isBatchConfirmedPersistPending: (agentId: string, messageId: string): boolean =>
      service?.isBatchConfirmedPersistPending(agentId, messageId) ?? false,
    markBatchTransportOrphaned: (agentId: string, messageId: string): boolean =>
      service?.markBatchTransportOrphaned(agentId, messageId) ?? false,
    flushConfirmedBatch: async (agentId: string, messageId: string): Promise<boolean> =>
      service ? service.flushConfirmedBatch(agentId, messageId) : false,
    /**
     * R184 production queued batch: durable first-phase acceptance only. QA v3 owns the per-agent background
     * FIFO worker and calls this to persist choices + QA + outbox in one transaction.
     */
    enqueueBatchForQa: async (
      paseo: PaseoApi,
      agentId: string,
      items: readonly ChoiceBatchCardInput[],
      text: string | undefined,
      hooks: ChoiceBatchStageHooks,
    ) => (await ensure(paseo)).enqueueBatch(agentId, items, text, hooks),
    /** R110：index.server 绑定宿主后 await 此入口，完成启动扫描后才继续（测试可确定性等待）。 */
    recoverPending: async (paseo: PaseoApi): Promise<void> => {
      if (disposed) return;
      try {
        await (await ensure(paseo)).recoverPending();
      } catch (error) {
        log(`多选卡片启动恢复失败（非致命）：${sanitizeText(error)}`);
      }
    },
    async dispose() {
      disposed = true;
      await service?.dispose();
      if (ownsTx) await tx.dispose();
    },
  };
}

/** 独立注册包装（测试与单独部署用）；统一入口经 createChoiceHandlers 合并接线。 */
export function createChoiceServer(server: PluginServerContext, options: ChoiceServerOptions = {}) {
  const servicePaseo = (server as { paseo?: PaseoApi }).paseo;
  const handlers = createChoiceHandlers({ ...options, ...(servicePaseo ? { paseo: servicePaseo } : {}) });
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
