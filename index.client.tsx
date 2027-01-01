import { Platform } from 'react-native';
import type { PluginClientContext, PluginComposerPillItemProps } from '@getpaseo/plugin/client';
import { ComposerPill } from '@getpaseo/plugin/client/ui';
import { ANNOTATION_SOURCE_ID, annotationSearchRpc, AttachmentSync } from './shared/attachment.ts';
import { annotationsStateSubscription, mobileStateRpc, webDiagnosticRpc } from './shared/mobile-rpc.ts';
import { goalControlRpc, goalVisible } from './shared/goal/contracts';
import { parseGoalSlashArgs } from './shared/goal/parse';
import { SessionRegistry } from './client/annotations/sessions.ts';
import { createInstanceId, type PluginRuntime } from './client/annotations/runtime.ts';
import { createEditorController } from './client/annotations/editor-state.ts';
import { createAnnotationPillItem } from './client/annotations/annotations.tsx';
import { registerNativeSurfaces } from './client/annotations/native.tsx';
import { createToastBridge } from './client/annotations/toast-bridge.ts';
import { startWebAnnotations } from './client/annotations/web.ts';
import { RequirementPanel } from './client/requirements/requirement-panel';
import { requirementPill, useRequirementView } from './client/requirements/requirement-view';
import { GoalEditScreen, GoalPanel } from './client/goal/goal-panel';
import { goalPillLabel, goalPillSlot, goalPillTitle, useGoalRuntime, useGoalView, type GoalPillSlot } from './client/goal/goal-view';
import { createGoalLiveStore, type GoalLiveStore } from './client/goal/live-runtime';
import { registerChoiceTimeline } from './client/choices/timeline.tsx';
import { registerQaV3 } from './client/qa/index.ts';
import { registerWebChatImageStrip } from './client/chat/web-strip-timeline.tsx';
import { DiagnosticsSettingsScreen } from './client/settings/diagnostics-settings.tsx';

/** 需求清单胶囊：一个会话输入框上方，Paseo 为每个可见会话标签页挂载。 */
function RequirementPill({ agentId, openPopover }: PluginComposerPillItemProps) {
  const view = useRequirementView(agentId);
  const pill = requirementPill(view);
  if (!pill) return null;
  return <ComposerPill icon="ClipboardList" title={pill.title} label={pill.label}
    onPress={() => openPopover(props => <RequirementPanel {...props} seed={view} />)} />;
}

/**
 * 会话目标胶囊工厂（R81，派单 223）：严格绑定当前 agentId，执行状态经共用 deriveGoalRuntime 派生。
 * 同一工厂注册两个位置——前位 attention（批注之后、需求之前）与后位 rest（末位）；
 * 位置只由穷举纯函数 goalPillSlot(runtime) 判定，任一时刻恰好一个位置渲染，另一个返回 null。
 */
function createGoalPillItem(store: GoalLiveStore, slot: Exclude<GoalPillSlot, 'none'>) {
  return function GoalPill({ agentId, openPopover }: PluginComposerPillItemProps) {
    const goal = useGoalView(agentId);
    const runtime = useGoalRuntime(agentId, store);
    if (!goalVisible(goal)) return null;
    if (goalPillSlot(runtime) !== slot) return null;
    const now = Date.now();
    // R78：可见 label 只显示短状态；title 是真实 ComposerPill 的 accessibilityLabel+悬停 tooltip，
    // 只传极简短标题「会话目标 · 短状态」，绝不把整篇目标/Markdown 原文交给宿主渲染成半屏 tooltip。
    // R82（派单 226）：把本注册槽位作为 ownerSlot 交给面板。宿主每个注册项独立帧持有 popover/popoverOpen，
    // 组件因切槽返回 null 只让旧按钮消失、不会关闭旧帧弹层；GoalPanel 据此在桌面端切槽时自行 close，
    // 移动端（compact 底部抽屉）保持打开实时刷新。
    return <ComposerPill icon="Target" title={goalPillTitle(runtime)} label={goalPillLabel(goal, runtime, now)}
      onPress={() => openPopover(props => <GoalPanel key={agentId} {...props} store={store} ownerSlot={slot} />)} />;
  };
}

/**
 * 会话工作台统一客户端入口（3 合 1）：目标胶囊 session-goal、需求胶囊
 * requirement-checklist、批注胶囊 annotations 与全部批注原有入口。
 * 每个 contribute 实例一套完全隔离的批注运行时（桌面同窗多宿主并行）。
 */
export default function contribute(client: PluginClientContext) {
  // One fully isolated runtime per contribute instance: the desktop app may
  // run several hosts side by side in the same window/DOM.
  const instanceId = createInstanceId();
  const sync = new AttachmentSync();
  const editor = createEditorController();
  const toast = createToastBridge();
  // 目标胶囊实时执行字段观察（官方 agents.list 订阅，补齐 useAgent 投影缺失的 waitingOn 等）。
  const goalStore = createGoalLiveStore(client.paseo);
  void goalStore.start();
  // Every platform reads and writes the host-persisted drafts through the same
  // RPC, and receives remote changes through the same host subscription.
  const registry = new SessionRegistry(
    request => client.rpc(mobileStateRpc, request),
    (scope, onEvent, onClosed) => {
      const handle = client.subscribe(annotationsStateSubscription, { scope }, onEvent, {
        onClosed: closed => onClosed?.(closed.error),
      });
      // A corrupt draft or a schema-rejected acknowledgement rejects `ready`;
      // the read RPC surfaces the same failure, so this only prevents an
      // unhandled rejection when the subscription itself is refused.
      handle.ready.catch(() => { /* surfaced through session.error / load() */ });
      return handle;
    },
  );
  // One report per reason per instance: a remounting pill must not spam the host
  // log, and a failed report never breaks the annotation flow (manual fallback).
  const reportedWebDiagnostics = new Set<string>();
  const runtime: PluginRuntime = {
    instanceId, client, registry, sync, editor, toast,
    reportWebDiagnostic: (reason, selectorCount, detail, counts) => {
      if (reportedWebDiagnostics.has(reason)) return;
      reportedWebDiagnostics.add(reason);
      void client.rpc(webDiagnosticRpc, { reason, selectorCount, detail, ...(counts ?? {}) }).catch(() => { /* diagnostics are best-effort */ });
    },
  };
  const removers = [
    // R193 诊断设置页（REQ-95）：键盘诊断信标开关（默认关闭）；R265 起同页上方承载 Archify 主动配图模式设置。
    // id 与注册顺序保持不变，仅将可见标题改为「配图与诊断」（经核查无测试钉死旧标题）。
    ...(typeof (client as any).addSettingsScreen === 'function'
      ? [(client as any).addSettingsScreen({ id: 'diagnostics', title: '配图与诊断', icon: 'Bug', Component: DiagnosticsSettingsScreen })]
      : []),
    client.addAttachmentSource({
      id: ANNOTATION_SOURCE_ID,
      title: '聊天批注',
      icon: 'MessageSquareText',
      pickerTitle: '聊天批注',
      searchPlaceholder: '批注从聊天选区创建',
      search: annotationSearchRpc,
    }),
    // R81（派单 223，取代 R80 顺序）：宿主按注册顺序从左到右渲染插件胶囊；宿主自带的后台任务/心跳/父会话/任务列表/子会话
    // 已固定在插件之前，插件只需按「是否要用户操作、是否常看」排自己的胶囊：
    // 待确认 → 批注 → 目标（停下位 session-goal-attention）→ 需求 → 目标（末位 session-goal）。
    // 目标平时（自己会继续）只出现在末位；blocked/stopped/conversing/paused/waiting_user 时只出现在批注之后、需求之前。
    // 批注排在第二位：无草稿时其根 View 用 position:'absolute' 脱离排版（仍承载 paneRef/编辑器容器并供 tagComposerPane 打标），
    // 不额外占间距；有草稿时恢复常规流式布局。两处目标注册由同一 createGoalPillItem 工厂生成。
    // R145 问答面板 v3：官方胶囊（choices-pending，「问答 · N」）+ 全屏专注页（addScreen）+ 回主会话轻提示（addChatFooterItem）。
    registerQaV3(client, runtime),
    client.addComposerPillItem({ id: 'annotations', title: '聊天批注', Component: createAnnotationPillItem(runtime) }),
    client.addComposerPillItem({ id: 'session-goal-attention', title: '会话目标', Component: createGoalPillItem(goalStore, 'attention') }),
    client.addComposerPillItem({ id: 'requirement-checklist', title: '需求清单', Component: RequirementPill }),
    client.addComposerPillItem({ id: 'session-goal', title: '会话目标', Component: createGoalPillItem(goalStore, 'rest') }),
    client.addScreen({ id: 'session-goal-edit', title: '设置会话目标', Component: GoalEditScreen }),
    // /goal 已由客户端斜杠命令统一接管（派单 67，发送前拦截、单一权威）；
    // Command Center 为辅助快捷入口，适用于所有 Provider。
    client.addCommandCenterItem({
      id: 'session-goal-set',
      title: '设置会话目标',
      icon: 'Target',
      context: 'agent',
      onSelect: ({ agent, openScreen }) => openScreen({ screenId: 'session-goal-edit', params: { agentId: agent.id } }),
    }),
  ];
  // 派单 67：客户端 addSlashCommand("goal") 全权接管 /goal——宿主在发送消息前拦截，
  // 优先级高于 Provider 原生命令，杜绝底层执行器原生目标循环劫持与双轨漂移。
  // 派单 74：对齐 Codex 四子命令——pause 暂停 / resume 继续 / clear 清除 / 文本设目标。
  // 派单 100-C L-5：manifest 底线抬升 >=0.22.0（addSlashCommand 自 0.22.0 在位，四机统一 0.22.1），
  // 移除旧宿主缺失守卫，直接注册；cleanup 纳入 removers。
  removers.push(client.addSlashCommand({
    name: 'goal',
    context: 'agent',
    description: '设置、恢复或清除当前会话目标（由会话工作台统一接管）',
    argumentHint: '<目标内容> | pause | resume | clear（留空打开面板）',
    onSubmit: async ({ args, agent, rpc, openScreen }) => {
      const parsed = parseGoalSlashArgs(args);
      if (parsed.kind === 'open') {
        openScreen({ screenId: 'session-goal-edit', params: { agentId: agent.id } });
        return;
      }
      if (parsed.kind === 'delete') {
        await rpc(goalControlRpc, { agentId: agent.id, action: 'delete' });
        return;
      }
      if (parsed.kind === 'pause') {
        await rpc(goalControlRpc, { agentId: agent.id, action: 'pause' });
        return;
      }
      if (parsed.kind === 'resume') {
        await rpc(goalControlRpc, { agentId: agent.id, action: 'resume' });
        return;
      }
      await rpc(goalControlRpc, { agentId: agent.id, action: 'set', text: parsed.text, notify: true });
    },
  }));
  if (Platform.OS !== 'web') removers.push(registerNativeSurfaces(client, runtime));
  // R48 多选卡片时间线渲染器与 transformer（桌面/移动共用，提交态经 useAgent 响应式读取）。
  removers.push(registerChoiceTimeline(client));
  // R50 统一待确认胶囊（顶栏「待确认 · N」，R80 起直接复用宿主 ComposerPill，仅图标保留 statusWarning）与三模式卡片弹层；
  // 其注册在 removers 胶囊区首位（R81 顺序：待确认 → 批注 → 目标停下位 → 需求 → 目标末位），解除函数仍由同一 removers 统一完整执行。
  const stopWeb = startWebAnnotations(runtime);
  if (Platform.OS === 'web') removers.push(registerWebChatImageStrip(client));
  if (Platform.OS === 'web') {
    // Desktop/browser: the same annotation flow as the context menu, reachable
    // from Settings → Shortcuts and the Command Center without touching the host
    // context menu.
    removers.push(client.addAction({
      id: 'annotate-selection',
      title: '批注选中的聊天文字',
      icon: 'MessageSquarePlus',
      context: 'global',
      run: () => { runtime.annotateSelection?.(); },
    }));
    removers.push(client.addKeybinding({ action: 'annotate-selection', combo: 'Mod+Shift+A' }));
  }
  return () => {
    stopWeb();
    for (const remove of removers) remove();
    registry.dispose();
    goalStore.stop();
  };
}
