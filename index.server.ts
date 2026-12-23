import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import { goalControlRpc, goalWakeRpc } from "./shared/goal/contracts.ts";
import { requirementRpc } from "./shared/contracts.ts";
import { annotationSearchRpc } from "./shared/attachment.ts";
import { annotationsStateSubscription, mobileDiagnosticRpc, mobileStateRpc, webDiagnosticRpc } from "./shared/mobile-rpc.ts";
import { sanitizeText } from "./shared/sanitize.ts";
import { MetadataTransactionManager } from "./server/metadata-tx.ts";
import { GoalEngine } from "./server/goal/engine.ts";
import { createSwitchGuard } from "./server/goal/switch-guard.ts";
import { createAnnotationsHandlers } from "./server/annotations/index.ts";
import { createRequirementHandlers } from "./server/requirements/index.ts";
import { createChoiceHandlers } from "./server/choices/index.ts";
import { createWaitingUserHandlers } from "./server/waiting-user/index.ts";
import { choicesRpc } from "./shared/choices.ts";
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
  // R50（派单 158 第一段）：等待用户确认与多选卡片/目标/需求共享同一按 agentId 串行事务管理器。
  const waitingUser = createWaitingUserHandlers({ tx });
  // R48（派单 170 / 135 移植）：多选卡片与等待用户确认同事务原子同步，提示词由 waitingUser 合并一次注入。
  const choices = createChoiceHandlers({ tx, waitingUser });
  // 派单 77（R24）：目标引擎 ↔ 需求清单联动——续跑附带精简未闭索引、关目标前置守卫。
  // 只读回调在首个宿主上下文到达后生效；读取失败安全降级返回空数组并打脱敏 warning，
  // 绝不阻断目标续跑/关闭。未绑定宿主前按无未闭需求处理。
  let currentPaseo: PaseoApi | undefined;
  const goal = new GoalEngine({
    tx,
    log,
    // 派单 107-C（R37）：切号守卫——真实切号期间暂缓合成续跑/接力/重试，落定后按需续跑；
    // 读取 fail-open（缺失/损坏/PID 死亡/心跳陈旧一律放行），绝不锁死目标模式。
      switchGuard: createSwitchGuard({ log }),
      ...(options.cadence ?? parseGoalCadenceOverrides(process.env.SESSION_WORKBENCH_TEST_CADENCE) ? { cadence: options.cadence ?? parseGoalCadenceOverrides(process.env.SESSION_WORKBENCH_TEST_CADENCE) } : {}),
      ...(options.random ? { random: options.random } : {}),
    getOpenRequirements: async agentId => {
      if (!currentPaseo) return [];
      try {
        return await requirements.openItems(agentId, currentPaseo);
      } catch (error) {
        log(`未闭需求读取失败（非致命，降级为空数组）：${sanitizeText(error)}`);
        return [];
      }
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
    return true;
  };

  const unhooks = [
    // 合并 open.before：先需求工具注入，再目标规则/工具注入（同一请求链式叠加）。
    server.addHook("agent.open.before", async ({ request }, context) => {
      bind(context.paseo);
      const withRequirements = await requirements.openBefore({ request });
      // withRequirements 运行时是同一 request 的完整展开；类型上补齐必填字段后交给目标引擎。
      const base = { ...request, ...(withRequirements ?? {}) } as typeof request;
      const withGoal = goal.onOpenBefore(base);
      const goalReq = (withGoal ?? base) as typeof request;
      const withChoices = await choices.openBefore({ request: goalReq });
      const choiceReq = (withChoices ?? goalReq) as typeof request;
      const withWaitingUser = await waitingUser.openBefore({ request: choiceReq });
      return withWaitingUser ?? withChoices ?? withGoal ?? withRequirements;
    }),
    server.addHook("agent.turn.before", async (event, context) => {
      bind(context.paseo);
      await requirements.turnBefore(event, context);
      await waitingUser.turnBefore(event, context);
      await goal.onTurnBefore(event);
    }),
    server.addHook("agent.turn.after", async (event, context) => {
      bind(context.paseo);
      // 派单 77（R24）：需求停滞累计先行（与目标共用同一按 agentId 串行事务队列），
      // 目标续跑附带的未闭索引因此反映本回合累计后的最新停滞轮数。
      await requirements.turnAfter(event, context);
      await waitingUser.turnAfter(event, context);
      await goal.onTurnAfter(event);
    }),
    server.addHook("agent.archive.after", async (event, context) => {
      bind(context.paseo);
      await requirements.archiveAfter(event, context);
      await annotations.archiveAfter(event);
      await choices.archiveAfter(event, context);
      await waitingUser.archiveAfter(event, context);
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
  server.handle(choicesRpc, choices.control);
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
    await requirements.dispose();
    await choices.dispose();
    await waitingUser.dispose();
    annotations.dispose();
    await goal.dispose();
    await tx.dispose();
  };
}
