import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import { goalControlRpc } from "./shared/goal/contracts.ts";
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
import { choicesRpc } from "./shared/choices.ts";

/** 服务端上下文中的完整官方 PaseoApi（类型经 SDK 派生，不直接 import @getpaseo/client）。 */
type PaseoApi = PluginHandlerContext["paseo"];

/**
 * 会话工作台统一服务端入口（3 合 1）：
 *   - 目标胶囊：跨 Provider 目标引擎（/goal 识别、权威规则注入、接力/回合续跑）；
 *   - 需求清单：requirement_upsert / requirement_list 工具与面板 RPC（旧键无损兼容）；
 *   - 聊天批注：草稿存储 RPC/订阅、归档保护与保守清理（旧目录草稿无损迁移）。
 * 同名钩子（agent.open.before / agent.turn.before / agent.turn.after /
 * agent.archive.after / workspace.archive.before）各只注册一次，内部合并三模块逻辑；
 * 目标与需求共享同一个按 agentId 串行的 MetadataTransactionManager，绝不互相覆盖。
 */
export default function contribute(server: PluginServerContext) {
  const log = (message: string) => console.warn(`[session-workbench] ${sanitizeText(message)}`);
  const tx = new MetadataTransactionManager();
  const requirements = createRequirementHandlers({ tx });
  // 多选卡片（R48 / 派单 135）：与目标/需求共享同一按 agentId 串行事务管理器。
  const choices = createChoiceHandlers({ tx });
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
  const bind = (paseo: PaseoApi) => {
    if (bound) return;
    bound = true;
    currentPaseo = paseo;
    tx.bind(paseo.agents);
    goal.bind(paseo);
    // 派单 58 §3.2：建立宿主状态变化观察 + 启动扫描全部带目标会话（覆盖 daemon/切号重启）。
    void goal.startObservation().then(() => goal.startupScan()).catch(error => {
      log(`目标状态观察/启动扫描失败（非致命）：${sanitizeText(error)}`);
    });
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
      return withChoices ?? withGoal ?? withRequirements;
    }),
    server.addHook("agent.turn.before", async (event, context) => {
      bind(context.paseo);
      await requirements.turnBefore(event, context);
      await goal.onTurnBefore(event);
    }),
    server.addHook("agent.turn.after", async (event, context) => {
      bind(context.paseo);
      // 派单 77（R24）：需求停滞累计先行（与目标共用同一按 agentId 串行事务队列），
      // 目标续跑附带的未闭索引因此反映本回合累计后的最新停滞轮数。
      await requirements.turnAfter(event, context);
      await goal.onTurnAfter(event);
    }),
    server.addHook("agent.archive.after", async (event, context) => {
      bind(context.paseo);
      await requirements.archiveAfter(event, context);
      await annotations.archiveAfter(event);
      await choices.archiveAfter(event, context);
      try {
        await goal.archive(event.agent.id);
      } catch (error) {
        log(`目标归档处置失败（非致命）：${sanitizeText(error)}`);
      }
    }),
  ];

  // 派单 100-C L-5（SELF-CHECK 兼容三分法·旧宿主降级清理）：manifest 底线抬升 >=0.22.0，
  // 四机已统一 0.22.1，workspace.archive.before 为底线内必然支持的钩子——移除 <0.22.0 try/catch
  // 降级分支，直接注册（不支持的宿主由 manifest 底线拒装，不再静默降级）。
  // 解除函数必须纳入统一 cleanup，否则重载/停止时钩子泄漏。
  unhooks.push(server.addHook("workspace.archive.before", annotations.workspaceArchiveBefore));

  server.handle(requirementRpc, requirements.control);
  server.handle(choicesRpc, choices.control);
  server.handle(goalControlRpc, async (input, context) => {
    bind(context.paseo);
    return goal.control(input);
  });
  server.handle(mobileStateRpc, annotations.mobileState);
  server.handle(annotationsStateSubscription, annotations.watchState);
  server.handle(mobileDiagnosticRpc, annotations.mobileDiagnostic);
  server.handle(webDiagnosticRpc, annotations.webDiagnostic);
  server.handle(annotationSearchRpc, annotations.search);

  // 完整幂等清理：解除钩子 → 停需求服务 → 停批注 → 取消目标定时器 → 事务队列落定。
  return async () => {
    for (const unhook of unhooks) unhook();
    await requirements.dispose();
    await choices.dispose();
    annotations.dispose();
    await goal.dispose();
    await tx.dispose();
  };
}
