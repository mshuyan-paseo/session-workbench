import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import { goalControlRpc, goalWakeRpc } from "./shared/goal/contracts.ts";
import { requirementRpc } from "./shared/contracts.ts";
import { choicesRpc } from "./shared/choices.ts";
import { qaAnswersRpc } from "./shared/qa-answers.ts";
import { annotationSearchRpc } from "./shared/attachment.ts";
import { annotationsStateSubscription, mobileDiagnosticRpc, mobileStateRpc, webDiagnosticRpc } from "./shared/mobile-rpc.ts";
import { sanitizeText } from "./shared/sanitize.ts";
import { sessionWorkbenchSettings } from "./shared/settings.ts";
import { MetadataTransactionManager } from "./server/metadata-tx.ts";
import { GoalEngine, type GoalClock } from "./server/goal/engine.ts";
import { createSwitchGuard } from "./server/goal/switch-guard.ts";
import { createAskWithoutCardGuard } from "./server/ask-without-card-guard.ts";
import { createAnnotationsHandlers } from "./server/annotations/index.ts";
import { createRequirementHandlers } from "./server/requirements/index.ts";
import { createChoiceHandlers } from "./server/choices/index.ts";
import { createQaHandlers, qaScrollRiskFromSnapshot } from "./server/qa/index.ts";
import {
  createLocalGoalWake,
  createRetryScheduler,
  type RetryScheduler,
} from "./server/goal/wake-bootstrap.ts";
import { parseGoalCadenceOverrides, type GoalCadenceOverrides } from "./shared/goal/cadence.ts";

/** 服务端上下文中的完整官方 PaseoApi（类型经 SDK 派生，不直接 import @getpaseo/client）。 */
type PaseoApi = PluginHandlerContext["paseo"];

/** 派单147-S B-1：服务端自举的可注入运行参数（宿主只传 server；测试注入时钟/唤醒/日志）。 */
export interface SessionWorkbenchOptions {
  wake?: (signal: AbortSignal) => Promise<boolean>;
  autoWake?: boolean;
  setTimer?: (callback: () => void, ms: number) => number;
  clearTimer?: (handle: number) => void;
    log?: (line: string) => void;
    /** 测试注入；真实隔离宿主可用 SESSION_WORKBENCH_TEST_CADENCE 环境缩短，生产缺省全部默认值。 */
    cadence?: GoalCadenceOverrides;
    random?: () => number;
    /** 测试注入与 GoalEngine/ask 评估器共享的时钟（真实宿主缺省走系统时钟）。 */
    clock?: GoalClock;
    /** R125 r2 测试注入：短超时/并发上限。 */
    askGuardTimeoutMs?: number;
    askGuardMaxConcurrent?: number;
    askGuardNow?: () => number;
}

/**
 * 会话工作台统一服务端入口（3 合 1）：
 *   - 目标胶囊：跨 Provider 目标引擎（/goal 识别、权威规则注入、接力/回合续跑）；
 *   - 需求清单：requirement_upsert / requirement_list 工具与面板 RPC（旧键无损兼容）；
 *   - 聊天批注：草稿存储 RPC/订阅、归档保护与保守清理（旧目录草稿无损迁移）。
 * 同名钩子（agent.open.before / agent.turn.before / agent.turn.after /
 * agent.archive.after / workspace.archive.before）各只注册一次，内部合并三模块逻辑；
 * 目标与需求共享同一个按 agentId 串行的 MetadataTransactionManager，绝不互相覆盖。
 */
export default function contribute(server: PluginServerContext, options: SessionWorkbenchOptions = {}) {
  const log = options.log ?? ((message: string) => console.warn(`[session-workbench] ${sanitizeText(message)}`));
  const tx = new MetadataTransactionManager();
  const requirements = createRequirementHandlers({ tx });
  // 派单 77（R24）：目标引擎 ↔ 需求清单联动——续跑附带精简未闭索引、关目标前置守卫。
  // 只读回调在首个宿主上下文到达后生效；读取失败安全降级返回空数组并打脱敏 warning，
  // 绝不阻断目标续跑/关闭。未绑定宿主前按无未闭需求处理。
  let currentPaseo: PaseoApi | undefined;
  // R125 r2：官方宿主设置开关（默认开）+ 高精度粗筛评估器；GoalEngine 单一协调本回合全部提醒。
  // 不注册新钩子/RPC/定时器；ask 评估器只读，pending/送达/重试由 GoalEngine 统一落盘与投递。
  const settings = server.registerSettings(sessionWorkbenchSettings);
  const askGuardNow = options.askGuardNow ?? (options.clock ? () => options.clock!.now() : undefined);
  const askGuard = createAskWithoutCardGuard({
    settings,
    log,
    ...(askGuardNow ? { now: askGuardNow } : {}),
    ...(options.askGuardTimeoutMs !== undefined ? { timeoutMs: options.askGuardTimeoutMs } : {}),
    ...(options.askGuardMaxConcurrent !== undefined ? { maxConcurrent: options.askGuardMaxConcurrent } : {}),
  });
  const goal = new GoalEngine({
    tx,
    log,
    askGuard,
    ...(options.clock ? { clock: options.clock } : {}),
    // 派单 107-C（R37）：切号守卫——真实切号期间暂缓合成续跑/接力/重试，落定后按需续跑；
    // 读取 fail-open（缺失/损坏/PID 死亡/心跳陈旧一律放行），绝不锁死目标模式。
      switchGuard: createSwitchGuard({ log }),
      ...(options.cadence ?? parseGoalCadenceOverrides(process.env.SESSION_WORKBENCH_TEST_CADENCE) ? { cadence: options.cadence ?? parseGoalCadenceOverrides(process.env.SESSION_WORKBENCH_TEST_CADENCE) } : {}),
      ...(options.random ? { random: options.random } : {}),
    getOpenRequirements: async agentId => {
      // S-01：读取失败 ≠ 没有开放需求。把异常如实交给目标引擎各读取方：
      // 续跑索引沿用既有 catch 降级为空索引；需求守卫把本轮基线/handled 判为不可靠并降级未知不误报。
      if (!currentPaseo) throw new Error("宿主上下文尚未绑定，无法读取需求清单");
      return await requirements.openItems(agentId, currentPaseo);
    },
    getAllRequirements: async agentId => {
      // r2-6：守卫需要需求全集（含已关闭/已并入）的 assignees 来锁定曾登记过的子会话，禁止回退旧标签。
      if (!currentPaseo) throw new Error("宿主上下文尚未绑定，无法读取需求清单");
      return await requirements.allItems(agentId, currentPaseo);
    },
  });
  // R50：确认卡片创建/提交/撤回后主动通知目标引擎立即重评估并刷新唯一调度定时器。
  const choices = createChoiceHandlers({
    tx,
    onChoicesChanged: agentId => {
      void goal.onChoicesChanged(agentId).catch(error => log(`确认卡片变更后目标重评估失败（非致命）：${sanitizeText(error)}`));
    },
  });
  // R122：问答回答独立 metadata 键 + 同一串行事务管理器，与 choices/R112 守卫严格隔离。
  // R128：注入只读实时刷屏风险派生——仅单会话轻量读（宿主提供 agents.get 时优先使用；
  // 官方 Paseo 0.22.4 无 agents.get，则用 ref(agentId).refresh() 单会话权威新鲜快照，绝不走全量 list），
  // 解析同一 metadata 中的目标/需求文档并投影 waitingOn/localWaitingOn/backgroundWork；全程零写盘、零发送。
  const qaAnswers = createQaHandlers({
    tx,
    resolveScrollRisk: async (request, paseo) => {
      const agents = paseo.agents as typeof paseo.agents & { get?: (agentId: string) => Promise<unknown> | unknown };
      const snapshot = typeof agents.get === "function"
        ? await agents.get(request.agentId)
        : await paseo.agents.ref(request.agentId).refresh();
      return qaScrollRiskFromSnapshot(request.agentId, snapshot);
    },
  });
  const annotations = createAnnotationsHandlers();
  let bound = false;
  let disposed = false;
  let wakeAbort: AbortController | null = null;
  let wakeLoop: RetryScheduler | null = null;
  let startupLoop: RetryScheduler | null = null;
  const retryTimers = { setTimer: options.setTimer, clearTimer: options.clearTimer };
  const cancelWakeAttempt = () => {
    const abort = wakeAbort;
    wakeAbort = null;
    try { abort?.abort(); } catch { /* abort is best effort */ }
  };
  const runStartup = async (): Promise<boolean> => {
    if (disposed || !bound) return true;
    const observed = await goal.startObservation();
    if (!observed || disposed) return observed || disposed;
    return await goal.startupScan();
  };
  const bind = (paseo: PaseoApi, fromWake = false): boolean => {
    if (bound) return true;
    if (disposed) return false;
    bound = true;
    currentPaseo = paseo;
    tx.bind(paseo.agents);
    goal.bind(paseo);
    // 派单147-S B-1：非自举路径先取消回连；自举 RPC 返回后再由官方 client 自己断开。
    if (!fromWake) cancelWakeAttempt();
    // 派单 58 §3.2 + 147-S B-1：观察/启动扫描首次失败仍要有界退避重试，不能一次失败永久失效。
    startupLoop = createRetryScheduler({
      label: "目标状态观察/启动扫描",
      attempt: runStartup,
      isCancelled: () => disposed || !bound,
      log,
      ...retryTimers,
    });
    startupLoop.start();
    // R110：确认卡片待发（delivery:"pending"）启动恢复扫描——核对时间线补记/同号幂等重投/不明转可重试；
    // 与首次工具/控制访问的 on-demand 核对共用进程内在途表，重复触发幂等合并，失败不影响目标/需求启动。
    void choices.recoverPending(paseo).catch(error => log(`多选卡片启动恢复失败（非致命）：${sanitizeText(error)}`));
    return true;
  };

  const unhooks = [
    // 合并 open.before：需求工具 → 多选卡片工具 → 问答面板工具（R128 实时刷屏风险只读上下文）→ 目标规则/工具（同一请求链式叠加）。
    server.addHook("agent.open.before", async ({ request }, context) => {
      bind(context.paseo);
      const withRequirements = await requirements.openBefore({ request });
      const afterRequirements = { ...request, ...(withRequirements ?? {}) } as typeof request;
      const withChoices = await choices.openBefore({ request: afterRequirements });
      const afterChoices = { ...afterRequirements, ...(withChoices ?? {}) } as typeof request;
      const withQaAnswers = await qaAnswers.openBefore({ request: afterChoices }, context);
      const base = { ...afterChoices, ...(withQaAnswers ?? {}) } as typeof request;
      const withGoal = goal.onOpenBefore(base);
      return withGoal ?? withQaAnswers ?? withChoices ?? withRequirements;
    }),
    server.addHook("agent.turn.before", async (event, context) => {
      bind(context.paseo);
      // R125：尽早记录回合起始时钟（纯内存），供回合结束判断卡片 createdAt 是否落在本回合。
      askGuard.onTurnBefore(event);
      await requirements.turnBefore(event, context);
      await goal.onTurnBefore(event);
    }),
    server.addHook("agent.turn.after", async (event, context) => {
      bind(context.paseo);
      // 派单 77（R24）：需求停滞累计先行（与目标共用同一按 agentId 串行事务队列），
      // 目标续跑附带的未闭索引因此反映本回合累计后的最新停滞轮数。
      await requirements.turnAfter(event, context);
      await goal.onTurnAfter(event);
      // R125 r2：提问未发卡粗筛与目标续跑/R112 的合并、独立发送、pending 重试全部由
      // goal.onTurnAfter 内的 GoalEngine reconcile 单一协调，此处不再另发第二条提醒。
    }),
    server.addHook("agent.archive.after", async (event, context) => {
      bind(context.paseo);
      await requirements.archiveAfter(event, context);
      await choices.archiveAfter(event, context);
      await annotations.archiveAfter(event);
      try {
        await goal.archive(event.agent.id);
      } catch (error) {
        log(`目标归档处置失败（非致命）：${sanitizeText(error)}`);
      }
    }),
  ];

  // 派单 100-C L-5（SELF-CHECK 兼容三分法·旧宿主降级清理）：移除 <0.22.0 try/catch 降级分支，
  // 直接注册（不支持的宿主由 manifest 底线拒装，不再静默降级）。派单 137-B C1：manifest 底线
  // 抬升 >=0.22.2，四机已统一 0.22.2，workspace.archive.before 为底线内必然支持的钩子。
  // 解除函数必须纳入统一 cleanup，否则重载/停止时钩子泄漏。
  unhooks.push(server.addHook("workspace.archive.before", annotations.workspaceArchiveBefore));

  server.handle(requirementRpc, requirements.control);
  server.handle(choicesRpc, async (input, context) => {
    bind(context.paseo);
    return choices.control(input, context);
  });
  server.handle(qaAnswersRpc, async (input, context) => {
    bind(context.paseo);
    return qaAnswers.control(input, context);
  });
  server.handle(goalControlRpc, async (input, context) => {
    bind(context.paseo);
    return goal.control(input);
  });
  // 派单147-S B-1：仅绑定上下文的内部唤醒 RPC；由插件自己的自举连接调用，不暴露给客户端。
  server.handle(goalWakeRpc, (_input, context) => bind(context.paseo, true));
  server.handle(mobileStateRpc, annotations.mobileState);
  server.handle(annotationsStateSubscription, annotations.watchState);
  server.handle(mobileDiagnosticRpc, annotations.mobileDiagnostic);
  server.handle(webDiagnosticRpc, annotations.webDiagnostic);
  server.handle(annotationSearchRpc, annotations.search);

  if (options.autoWake !== false) {
    const wake = options.wake ?? createLocalGoalWake();
    wakeLoop = createRetryScheduler({
      label: "目标引擎自举唤醒",
      attempt: async () => {
        if (bound || disposed) return true;
        const abort = new AbortController();
        wakeAbort = abort;
        try {
          const ok = await wake(abort.signal);
          return ok || bound;
        } finally {
          if (wakeAbort === abort) wakeAbort = null;
        }
      },
      isCancelled: () => disposed || bound,
      log,
      ...retryTimers,
    });
    // 贡献完成后异步开始，不阻塞插件启动；只回连调用本插件 goal.wake。
    wakeLoop.start();
  }

  // 完整幂等清理：取消自举重试/在途连接 → 解除钩子 → 停需求/批注/目标/事务。
  return async () => {
    disposed = true;
    cancelWakeAttempt();
    const pendingLoops = [wakeLoop, startupLoop].filter((loop): loop is RetryScheduler => loop !== null);
    wakeLoop = null;
    startupLoop = null;
    await Promise.allSettled(pendingLoops.map(loop => loop.stop()));
    for (const unhook of unhooks) unhook();
    await askGuard.dispose();
    await requirements.dispose();
    await choices.dispose();
    await qaAnswers.dispose();
    annotations.dispose();
    await goal.dispose();
    await tx.dispose();
  };
}
