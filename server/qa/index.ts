import type { PluginHandlerContext, PluginHookResult, PluginServerContext, PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import { shouldInjectChoiceTools } from "../../shared/choices.ts";
import {
  LEGACY_METADATA_KEY as LEGACY_REQUIREMENTS_METADATA_KEY,
  METADATA_KEY as REQUIREMENTS_METADATA_KEY,
  requirementSessionSchema,
} from "../../shared/contracts.ts";
import { GOAL_METADATA_KEY, goalDocSchema, goalVisible } from "../../shared/goal/contracts.ts";
import { isOpenRequirement } from "../../shared/requirements.ts";
import {
  QA_ANSWERS_TOOL, buildQaAnswerPrompt, qaAnswersRpc,
  type QaControlInput, type QaControlOutput, type QaScrollRiskState,
} from "../../shared/qa-answers.ts";
import { sanitizeText } from "../../shared/sanitize.ts";
import { MetadataTransactionManager } from "../metadata-tx.ts";
import { createQaTools } from "./agent-tools.ts";
import { guardQaControlTarget } from "./guards.ts";
import { QaAnswerService } from "./service.ts";
import { QaAnswerStore } from "./store.ts";

type PaseoApi = PluginHandlerContext["paseo"];

/** R128：实时刷屏风险只读派生的短超时上限（毫秒）；超时/异常静默降级为 null，绝不阻断 open.before。 */
export const DEFAULT_QA_SCROLL_RISK_TIMEOUT_MS = 300;

export interface QaServerOptions {
  /** 与 choices/requirements/goal 共享的按 agentId 串行事务管理器；未注入时自建。 */
  tx?: MetadataTransactionManager;
  /** 测试可注入确定性时钟。 */
  now?: () => number;
  /**
   * R128 可选只读实时上下文提供器（由 index.server.ts 注入；测试可直接传 stub）。
   * 返回 null/undefined 或未提供时：不输出实时状态行，仍输出完整分流规则。
   * 抛错/超时 fail-safe 降级为 null，绝不阻断 agent.open.before。
   */
  resolveScrollRisk?: (request: PluginSessionOpenRequest, paseo: PaseoApi) => Promise<QaScrollRiskState | null> | QaScrollRiskState | null;
  /** R128 可选的只读派生超时（毫秒）；仅测试注入短值，生产缺省 DEFAULT_QA_SCROLL_RISK_TIMEOUT_MS。 */
  scrollRiskTimeoutMs?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * R128：从单个会话的公开只读快照派生刷屏风险状态（零额外 RPC、零写盘）。
 * - 目标：复用 shared/goal/contracts.ts 的 goalDocSchema（含旧 loop 迁移）解析 metadata 目标文档，
 *   必须是归属本会话、可见活跃（active/status=active/未归档）、未暂停且无 obstruction；
 * - 需求：复用 shared/contracts.ts 的 requirementSessionSchema 与 shared/requirements.ts 的 isOpenRequirement，
 *   只统计 pending | in_progress | waiting 且未并入的开放需求（已归档需求清单按既有 openItems 口径为 0）；
 * - 子会话/后台：waitingOn / localWaitingOn / backgroundWork.count 任一 > 0。
 * metadata 损坏/归属不符/快照畸形一律返回 null（fail-safe 降级，不冒充“无风险”）。
 * 同时兼容 agents.get 直接快照与 agents.ref().refresh() 的 { agent, project } 包装。
 */
export function qaScrollRiskFromSnapshot(agentId: string, snapshot: unknown): QaScrollRiskState | null {
  try {
    if (!isRecord(snapshot)) return null;
    const agent = Object.hasOwn(snapshot, "agent") ? snapshot.agent : snapshot;
    if (!isRecord(agent)) return null;
    const snapshotId = agent.id;
    if (typeof snapshotId === "string" && snapshotId.length > 0 && snapshotId !== agentId) return null;
    const rawMetadata = agent.metadata;
    if (rawMetadata !== undefined && rawMetadata !== null && !isRecord(rawMetadata)) return null;
    const metadata = (rawMetadata ?? {}) as Readonly<Record<string, unknown>>;

    let goalActive = false;
    const rawGoal = metadata[GOAL_METADATA_KEY];
    if (rawGoal !== undefined && rawGoal !== null) {
      const parsed = goalDocSchema.safeParse(rawGoal);
      if (!parsed.success || parsed.data.agentId !== agentId) return null;
      const goal = parsed.data;
      goalActive = goalVisible(goal)
        && goal.status === "active"
        && goal.paused !== true
        && goal.obstruction === undefined;
    }

    let openRequirementsCount = 0;
    const rawRequirements = metadata[REQUIREMENTS_METADATA_KEY] ?? metadata[LEGACY_REQUIREMENTS_METADATA_KEY];
    if (rawRequirements !== undefined && rawRequirements !== null) {
      const parsed = requirementSessionSchema.safeParse(rawRequirements);
      if (!parsed.success || parsed.data.agentId !== agentId) return null;
      const doc = parsed.data;
      openRequirementsCount = doc.archivedAt === null ? doc.items.filter(isOpenRequirement).length : 0;
    }

    const waitingOn = agent.waitingOn;
    const localWaitingOn = agent.localWaitingOn;
    const backgroundWork = agent.backgroundWork;
    const backgroundCount = isRecord(backgroundWork) ? backgroundWork.count : undefined;
    const hasActiveChildren = (typeof waitingOn === "number" ? waitingOn : 0) > 0
      || (typeof localWaitingOn === "number" ? localWaitingOn : 0) > 0
      || (typeof backgroundCount === "number" ? backgroundCount : 0) > 0;
    return { goalActive, openRequirementsCount, hasActiveChildren };
  } catch {
    return null;
  }
}

/**
 * R122 问答面板服务端处理器集（独立模块，不与 choices metadata 混用）：
 * - open.before：仅交互式顶层根会话且 capabilities 允许时始终附着 publish_qa_answer + QA 规范；
 *   R128 起工具始终保留挂载（防中途状态变化调不到工具），规范按实时刷屏风险追加当前态提示行；
 * - control：mark_read / mark_unread / mark_all_read / remove；写入前实时核验目标会话存在/非归档/非子会话/非后台，
 *   再经 metadata-tx 新鲜读验文档归属并原子提交；任何拒绝明确返回 { ok:false, error } 且零写盘；
 * - dispose：释放自有 service/store/可选的独占 tx，共享 tx 由统一入口释放。
 */
export function createQaHandlers(options: QaServerOptions = {}) {
  const ownsTx = options.tx === undefined;
  const tx = options.tx ?? new MetadataTransactionManager();
  const riskTimeoutMs = typeof options.scrollRiskTimeoutMs === "number"
    && Number.isFinite(options.scrollRiskTimeoutMs)
    && options.scrollRiskTimeoutMs > 0
    ? Math.max(1, Math.floor(options.scrollRiskTimeoutMs))
    : DEFAULT_QA_SCROLL_RISK_TIMEOUT_MS;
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

  /** R128 有界实时只读：异常/超时/非对象返回一律静默降级为 null；不写盘、不发送、不阻断打开。 */
  const readScrollRisk = async (request: PluginSessionOpenRequest, paseo: PaseoApi): Promise<QaScrollRiskState | null> => {
    const resolver = options.resolveScrollRisk;
    if (typeof resolver !== "function") return null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const pending = Promise.resolve().then(() => resolver(request, paseo));
      const timeout = new Promise<null>(resolve => {
        timer = setTimeout(() => resolve(null), riskTimeoutMs);
      });
      const result = await Promise.race([pending, timeout]);
      if (!isRecord(result)) return null;
      return result as QaScrollRiskState;
    } catch {
      return null;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };

  return {
    openBefore: async (
      { request }: { request: PluginSessionOpenRequest },
      context?: { paseo?: PaseoApi } | null,
    ): Promise<PluginHookResult<"agent.open.before">> => {
      if (disposed || !shouldInjectChoiceTools(request)) return;
      const disabled = new Set(request.capabilities?.disabledTools ?? []);
      const tools = request.capabilities?.tools === false
        ? []
        : createQaTools(ensure).filter(tool => !disabled.has(tool.name));
      const paseo = context?.paseo;
      const shouldReadRisk = request.capabilities?.appendSystemPrompt !== false
        && tools.some(tool => tool.name === QA_ANSWERS_TOOL)
        && typeof options.resolveScrollRisk === "function"
        && paseo !== undefined && paseo !== null;
      const scrollRisk = shouldReadRisk ? await readScrollRisk(request, paseo) : null;
      const prompt = request.capabilities?.appendSystemPrompt === false
        ? undefined
        : buildQaAnswerPrompt(tools.map(tool => tool.name), scrollRisk);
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
  const handlers = createQaHandlers(options);
  const unhook = server.addHook("agent.open.before", handlers.openBefore);
  server.handle(qaAnswersRpc, handlers.control);
  return async () => {
    unhook();
    await handlers.dispose();
  };
}

export { createQaServer as createQaAnswerServer };
