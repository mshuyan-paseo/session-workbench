import type { PluginServerContext } from "@getpaseo/plugin/server";
import { goalControlRpc } from "./shared/goal/contracts.ts";
import { choicesRpc } from "./shared/choices.ts";
import { qaAnswersRpc } from "./shared/qa-answers.ts";
import { qaControlRpc, qaImageReadRpc } from "./shared/qa-contract.ts";
import { chatMessageImageReadRpc, chatSessionImageReadRpc, chatSessionImagesListRpc } from "./shared/chat-image-contract.ts";
import { createChatMessageImageHandler } from "./server/chat/image-strip.ts";
import { createChatSessionGalleryHandlers } from "./server/chat/session-gallery.ts";
import { annotationSearchRpc } from "./shared/attachment.ts";
import { annotationsStateSubscription, mobileDiagnosticRpc, mobileStateRpc, webDiagnosticRpc } from "./shared/mobile-rpc.ts";
import { keyboardBeaconRpc } from "./shared/keyboard-beacon.ts";
import { createKeyboardBeaconHandler } from "./server/keyboard-beacon.ts";
import { createArchifyPromptHandlers } from "./server/archify/index.ts";
import { sanitizeText } from "./shared/sanitize.ts";
import { sessionWorkbenchSettings } from "./shared/settings.ts";
import { MetadataTransactionManager } from "./server/metadata-tx.ts";
import { GoalEngine, type GoalClock } from "./server/goal/engine.ts";
import { createSwitchGuard } from "./server/goal/switch-guard.ts";
import { createAnnotationsHandlers } from "./server/annotations/index.ts";
import { createRequirementHandlers, registerRequirementRpcs } from "./server/requirements/index.ts";
import { createChoiceHandlers } from "./server/choices/index.ts";
import { createQaHandlers } from "./server/qa/index.ts";
import { createQaV3Handlers } from "./server/qa/v3.ts";
import { createRetryScheduler, type RetryScheduler } from "./server/retry-scheduler.ts";
import { requireServicePaseo } from "./server/service-paseo.ts";
import { parseGoalCadenceOverrides, type GoalCadenceOverrides } from "./shared/goal/cadence.ts";

/**
 * 会话工作台统一服务端入口（3 合 1，Paseo 0.23.0+ 单源）：
 *   - 目标胶囊：跨 Provider 目标引擎（/goal 识别、权威规则注入、接力/回合续跑）；
 *   - 需求清单：requirement_upsert / requirement_list 工具与面板 RPC（旧键无损兼容）；
 *   - 聊天批注：草稿存储 RPC/订阅、归档保护与保守清理（旧目录草稿无损迁移）。
 *
 * R225 S-C1：0.23.0 宿主在 contribute(server) 时已提供长命 `server.paseo` service 句柄。
 * 所有后台/长命子系统只从该入口注入；缺失时立即 fail-closed，不回退调用方作用域 RPC 上下文，
 * 也不再自举回连或注册私有唤醒 RPC。
 * 同名钩子（agent.open.before / agent.turn.before / agent.turn.after /
 * agent.archive.after / workspace.archive.before）各只注册一次，内部合并三模块逻辑；
 * 目标与需求共享同一个按 agentId 串行的 MetadataTransactionManager，绝不互相覆盖。
 */
export interface SessionWorkbenchOptions {
  setTimer?: (callback: () => void, ms: number) => number;
  clearTimer?: (handle: number) => void;
  log?: (line: string) => void;
  /** 测试注入；真实隔离宿主可用 SESSION_WORKBENCH_TEST_CADENCE 环境缩短，生产缺省全部默认值。 */
  cadence?: GoalCadenceOverrides;
  random?: () => number;
  /** 测试注入 GoalEngine 使用的时钟（真实宿主缺省走系统时钟）。 */
  clock?: GoalClock;
  /** R152 测试/配置注入：空着需求静置防遗忘兜底阈值（毫秒，默认 300_000）。 */
  requirementWakeQuietIdleMs?: number;
  /** R145 测试注入：问答 v3 时钟/归档根/退避间隔/暂存 TTL/续问窗口/扫描间隔。 */
  qaNow?: () => number;
  qaArchiveRoot?: string;
  qaRetryDelaysMs?: number[];
  qaStagingTtlMs?: number;
  qaContinuationWindowMs?: number;
  qaRecoverySweepMs?: number;
  /** R184 background queued delivery tuning (production defaults: 1s/3s/8s retries, 30s send wait, 500ms persist retry). */
  qaQueueRetryDelaysMs?: number[];
  qaQueueSendTimeoutMs?: number;
  qaQueuePersistRetryMs?: number;
  qaLog?: (line: string) => void;
  /** R265 测试注入 Archify 规则块的平台判定（生产缺省 process.platform；仅 linux 追加 sshfs 避坑）。 */
  archifyPlatform?: string;
}

export default function contribute(server: PluginServerContext, options: SessionWorkbenchOptions = {}) {
  // S-C1 fail-closed：在任何注册/启动副作用之前要求宿主长命 service API。
  const servicePaseo = requireServicePaseo(server);
  const log = options.log ?? ((message: string) => console.warn(`[session-workbench] ${sanitizeText(message)}`));
  const tx = new MetadataTransactionManager(servicePaseo.agents);
  const requirements = createRequirementHandlers({ tx, paseo: servicePaseo });
  // 宿主设置定义保持注册（R186：唯一历史开关已退役，旧设置字段由空 schema 安全忽略）。
  const settings = server.registerSettings(sessionWorkbenchSettings);
  // R265：Archify 主动调用规则生命周期（构造即订阅设置并立刻 read；仅交互式顶层根会话注入）。
  const archifyPrompt = createArchifyPromptHandlers({
    settings,
    platform: options.archifyPlatform ?? process.platform,
    log,
  });
  const goal = new GoalEngine({
    tx,
    paseo: servicePaseo,
    log,
    ...(options.clock ? { clock: options.clock } : {}),
    ...(options.requirementWakeQuietIdleMs !== undefined ? { requirementWakeQuietIdleMs: options.requirementWakeQuietIdleMs } : {}),
    // 派单 107-C（R37）：切号守卫——真实切号期间暂缓合成续跑/接力/重试，落定后按需续跑；
    // 读取 fail-open（缺失/损坏/PID 死亡/心跳陈旧一律放行），绝不锁死目标模式。
    switchGuard: createSwitchGuard({ log }),
    ...(options.cadence ?? parseGoalCadenceOverrides(process.env.SESSION_WORKBENCH_TEST_CADENCE) ? { cadence: options.cadence ?? parseGoalCadenceOverrides(process.env.SESSION_WORKBENCH_TEST_CADENCE) } : {}),
    ...(options.random ? { random: options.random } : {}),
    // R134 SW-H1：open/all 需求与 metadata 快照合并读取；优先复用 GoalEngine 已取得的权威 metadata（零额外 RPC）。
    getRequirementSnapshot: async (agentId, metadata) => requirements.itemsSnapshot(agentId, metadata),
    // S-01：读取失败 ≠ 没有开放需求。把异常如实交给目标引擎各读取方：
    // 续跑索引沿用既有 catch 降级为空索引；需求守卫把本轮基线/handled 判为不可靠并降级未知不误报。
    getOpenRequirements: async agentId => requirements.openItems(agentId),
    // r2-6：守卫需要需求全集（含已关闭/已并入）的 assignees 来锁定曾登记过的子会话，禁止回退旧标签。
    getAllRequirements: async agentId => requirements.allItems(agentId),
  });
  // R145：问答面板 v3 唯一状态真相（staged → turn.after 原子提交）。choices 工具经注入委托暂存；
  // 提交/发送终态回调触发 QA reconcile（发送失败重新标回待处理可重试）。
  let qaV3: ReturnType<typeof createQaV3Handlers> | undefined;
  // R208: message-bottom attachment strip reader uses the same long-lived service handle.
  const chatMessageImageRead = createChatMessageImageHandler({
    getPaseo: () => servicePaseo,
    log,
  });
  // R251: whole-session gallery index + unified safe image read for cross-turn image switching.
  const chatSessionGallery = createChatSessionGalleryHandlers({
    getPaseo: () => servicePaseo,
    log,
  });
  const qaNow = options.qaNow ?? (options.clock ? () => options.clock!.now() : undefined);
  // R50：确认卡片创建/提交/撤回后主动通知目标引擎立即重评估并刷新唯一调度定时器。
  const choices = createChoiceHandlers({
    tx,
    paseo: servicePaseo,
    ...(qaNow ? { now: qaNow } : {}),
    onChoicesChanged: agentId => {
      void goal.onChoicesChanged(agentId).catch(error => log(`确认卡片变更后目标重评估失败（非致命）：${sanitizeText(error)}`));
      void qaV3?.reconcileChoices(agentId).catch(error => log(`问答状态对账失败（非致命）：${sanitizeText(error)}`));
    },
    onDeliveryStateChanged: agentId => {
      void qaV3?.reconcileChoices(agentId).catch(error => log(`问答投递状态对账失败（非致命）：${sanitizeText(error)}`));
    },
    stageChoice: (_paseo, agentId, input) => qaV3
      ? qaV3.stageChoice(agentId, input)
      : Promise.resolve({ ok: false, error: "问答服务尚未就绪" }),
    resolveStaged: (_paseo, agentId, input) => qaV3
      ? qaV3.resolveStaged(_paseo, agentId, input)
      : Promise.resolve({ matched: false }),
    // R184 r2 M2: direct timeline ChoiceCard / legacy choices.submit shares QA v3's atomic stage-one augmentation.
    augmentSingleSubmit: async (agentId, recordedDoc, card, submission, at) => {
      if (!qaV3) return undefined;
      const augmented = await qaV3.augmentSingleChoiceSubmitStageOne(agentId, recordedDoc, card, submission, at);
      return augmented?.patch;
    },
  });
  qaV3 = createQaV3Handlers({
    tx,
    paseo: servicePaseo,
    ...(qaNow ? { now: qaNow } : {}),
    ...(options.qaArchiveRoot !== undefined ? { archiveRoot: options.qaArchiveRoot } : {}),
    ...(options.qaRetryDelaysMs !== undefined ? { retryDelaysMs: options.qaRetryDelaysMs } : {}),
    ...(options.qaStagingTtlMs !== undefined ? { stagingTtlMs: options.qaStagingTtlMs } : {}),
    ...(options.qaContinuationWindowMs !== undefined ? { continuationWindowMs: options.qaContinuationWindowMs } : {}),
    ...(options.qaRecoverySweepMs !== undefined ? { recoverySweepMs: options.qaRecoverySweepMs } : {}),
    ...(options.qaQueueRetryDelaysMs !== undefined ? { queueRetryDelaysMs: options.qaQueueRetryDelaysMs } : {}),
    ...(options.qaQueueSendTimeoutMs !== undefined ? { queueSendTimeoutMs: options.qaQueueSendTimeoutMs } : {}),
    ...(options.qaQueuePersistRetryMs !== undefined ? { queuePersistRetryMs: options.qaQueuePersistRetryMs } : {}),
    log: options.qaLog ?? log,
    onCommitted: agentId => { try { choices.notifyChanged(agentId); } catch { /* non fatal */ } },
    submitChoiceCard: (agentId, cardId, actionId, selectedIds, note, hooks) =>
      choices.submitForQa(servicePaseo, agentId, cardId, actionId, selectedIds, note, hooks),
    submitBatchCards: (agentId, cards, text, hooks) =>
      choices.enqueueBatchForQa(servicePaseo, agentId, cards, text, hooks),
    // R185 phase 2: image-bearing card batches use the direct transport; images stay transient in hooks.
    submitBatchCardsDirect: (agentId, cards, text, hooks) =>
      choices.submitBatchForQa(servicePaseo, agentId, cards, text, hooks),
    isChoiceBatchInflight: (agentId, messageId) => choices.isBatchMessageInflight(agentId, messageId),
    getChoiceBatchStartedAt: (agentId, messageId) => choices.getBatchTransportStartedAt(agentId, messageId),
    isChoiceBatchConfirmedPersistPending: (agentId, messageId) => choices.isBatchConfirmedPersistPending(agentId, messageId),
    markChoiceBatchOrphaned: (agentId, messageId) => choices.markBatchTransportOrphaned(agentId, messageId),
    flushChoiceBatchConfirmed: (agentId, messageId) => choices.flushConfirmedBatch(agentId, messageId),
  });
  // R122 旧 qa-answers：仅保留旧控制 RPC 与只读/清空兼容；publish_qa_answer 工具与系统提示词注入彻底退役，
  // 生产 open.before 绝不调用旧 QA 注入入口，也绝不把旧摘要写回任何新键。
  const qaAnswers = createQaHandlers({ tx, paseo: servicePaseo });
  const annotations = createAnnotationsHandlers(console, undefined, { paseo: servicePaseo });
  let disposed = false;
  let startupLoop: RetryScheduler | null = null;
  const retryTimers = { setTimer: options.setTimer, clearTimer: options.clearTimer };
  const runStartup = async (): Promise<boolean> => {
    if (disposed) return true;
    const observed = await goal.startObservation();
    if (!observed || disposed) return observed || disposed;
    return await goal.startupScan();
  };
  const startSubsystems = (): void => {
    // 派单 58 §3.2：观察/启动扫描首次失败仍要有界退避重试，不能一次失败永久失效。
    // R221 D-C8: failures are logged once by GoalEngine's state-keyed throttle (establish/rebuild/
    // startup/offline); the outer scheduler must not emit a second duplicate line on either track.
    startupLoop = createRetryScheduler({
      label: "目标状态观察/启动扫描",
      attempt: runStartup,
      isCancelled: () => disposed,
      ...retryTimers,
    });
    startupLoop.start();
    // R110：确认卡片待发（delivery:"pending"）启动恢复扫描——核对时间线补记/同号幂等重投/不明转可重试；
    // 与首次工具/控制访问的 on-demand 核对共用进程内在途表，重复触发幂等合并，失败不影响目标/需求启动。
    void choices.recoverPending(servicePaseo).catch(error => log(`多选卡片启动恢复失败（非致命）：${sanitizeText(error)}`));
    // R145：启动恢复扫描 staged/journal 遗留草稿；先持久成功证据核对再补提交或清理孤儿，不抢跑。
    // startRecovery 使用构造时注入的长命 service 句柄，绝不使用调用方作用域 RPC API。
    try {
      qaV3!.startRecovery();
    } catch (error) {
      log(`问答启动恢复失败（非致命）：${sanitizeText(error)}`);
    }
  };

  const unhooks = [
    // 合并 open.before：需求工具 → 多选卡片工具 → 问答面板工具 → 目标规则/工具（同一请求链式叠加）。
    server.addHook("agent.open.before", async ({ request }) => {
      const withRequirements = await requirements.openBefore({ request });
      const afterRequirements = { ...request, ...(withRequirements ?? {}) } as typeof request;
      const withChoices = await choices.openBefore({ request: afterRequirements });
      const afterChoices = { ...afterRequirements, ...(withChoices ?? {}) } as typeof request;
      const withGoal = goal.onOpenBefore(afterChoices);
      // R162：问答面板 v3 仅向交互式顶层根会话补充 mark_qa_topic 极简语义标记与精简规范。
      const withQaMark = await qaV3!.openBefore({ request: (withGoal ?? afterChoices) as any });
      const previousResult = (withQaMark as any) ?? withGoal ?? withChoices ?? withRequirements;
      // R265：唯一 open.before 链末尾按宿主设置注入 Archify 规则；关闭时原样保留此前所有模块的输出。
      const effectiveRequest = ((withQaMark as any) ?? withGoal ?? afterChoices) as typeof request;
      const withArchify = await archifyPrompt.openBefore({ request: effectiveRequest });
      return (withArchify as any) ?? previousResult;
    }),
    server.addHook("agent.turn.before", async (event, context) => {
      await requirements.turnBefore(event, context);
      await qaV3!.onTurnBefore(event as any);
      await goal.onTurnBefore(event);
    }),
    server.addHook("agent.turn.after", async (event, context) => {
      // R145-r2 D8：问答完稿原子提交（QA+choices+清 staged）必须是 turn.after 第一个写入方，
      // 先让本回合新卡/新回复成为权威可见状态，再做需求停滞累计与目标 reconcile。
      await qaV3!.onTurnAfter(event as any);
      // 派单 77（R24）：需求停滞累计（与目标共用同一按 agentId 串行事务队列），
      // 排在 QA 原子提交之后，目标续跑附带的未闭索引反映本回合累计后的最新停滞轮数。
      await requirements.turnAfter(event, context);
      await goal.onTurnAfter(event);
    }),
    server.addHook("agent.archive.after", async (event, context) => {
      await requirements.archiveAfter(event, context);
      await choices.archiveAfter(event, context);
      await qaV3!.archiveAfter(event as any);
      await annotations.archiveAfter(event);
      try {
        await goal.archive(event.agent.id);
      } catch (error) {
        log(`目标归档处置失败（非致命）：${sanitizeText(error)}`);
      }
    }),
  ];

  // 派单 100-C L-5：直接注册必然钩子（不支持的宿主由 manifest 底线拒装，不再静默降级）。
  // 解除函数必须纳入统一 cleanup，否则重载/停止时钩子泄漏。
  unhooks.push(server.addHook("workspace.archive.before", annotations.workspaceArchiveBefore));

  registerRequirementRpcs(server, requirements);
  server.handle(choicesRpc, input => choices.control(input));
  server.handle(qaAnswersRpc, (input, context) => qaAnswers.control(input, context));
  server.handle(qaControlRpc, (input, context) => qaV3!.control(input as any, context));
  server.handle(qaImageReadRpc, (input, context) => qaV3!.imageRead(input as any, context));
  server.handle(chatMessageImageReadRpc, input => chatMessageImageRead(input));
  server.handle(chatSessionImagesListRpc, input => chatSessionGallery.list(input));
  server.handle(chatSessionImageReadRpc, input => chatSessionGallery.read(input));
  server.handle(goalControlRpc, input => goal.control(input));
  server.handle(mobileStateRpc, annotations.mobileState);
  server.handle(annotationsStateSubscription, annotations.watchState);
  server.handle(mobileDiagnosticRpc, annotations.mobileDiagnostic);
  server.handle(webDiagnosticRpc, annotations.webDiagnostic);
  // R193 键盘诊断信标：默认关闭（客户端设置 keyboardBeacon 开启才上报）；服务端限频+脱敏写插件日志。
  server.handle(keyboardBeaconRpc, createKeyboardBeaconHandler({ log }));
  server.handle(annotationSearchRpc, annotations.search);

  // R225 S-C1: 0.23.0 单源启动：立即从长命 service API 启动观察/扫描/恢复，无自举连接/私有唤醒 RPC。
  startSubsystems();

  // 完整幂等清理：取消启动重试/在途恢复 → 解除钩子 → 停问答/需求/批注/目标/事务。
  return async () => {
    disposed = true;
    archifyPrompt.dispose();
    const pendingLoops = [startupLoop].filter((loop): loop is RetryScheduler => loop !== null);
    startupLoop = null;
    await Promise.allSettled(pendingLoops.map(loop => loop.stop()));
    for (const unhook of unhooks) unhook();
    await qaV3?.dispose();
    await requirements.dispose();
    await choices.dispose();
    await qaAnswers.dispose();
    await annotations.dispose();
    await goal.dispose();
    await tx.dispose();
  };
}
