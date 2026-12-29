import { join } from 'node:path';
import type { PluginHandlerContext, PluginHookPayload, PluginHookResult, PluginServerContext, PluginSubscriptionContext } from '@getpaseo/plugin/server';
import { annotationsStateSubscription, mobileDiagnosticRpc, mobileStateRpc, webDiagnosticRpc, type MobileDiagnostic, type MobileStateSnapshot } from '../../shared/mobile-rpc.ts';
import { annotationSearchRpc } from '../../shared/attachment.ts';
import type { MobileRequest } from '../../shared/mobile-rpc.ts';
import type { Scope } from '../../shared/model.ts';
import { sanitizeText } from '../../shared/sanitize.ts';
import { resolvePaseoHome } from '../paseo-home.ts';
import { MobileStorage } from './mobile-storage.ts';
import { migrateAnnotationDrafts } from './migration.ts';
import { createFailureThrottle } from '../failure-throttle.ts';

export interface AnnotationsServerOptions {
  /** 草稿迁移根目录（plugin-data 的父目录）；注入自定义 storage 且未指定时跳过自动迁移。 */
  pluginDataRoot?: string;
  /** R221: long-lived host service API injected from contribute(server.paseo); never a caller-scoped RPC API. */
  paseo?: PluginHandlerContext['paseo'];
}

/**
 * 聊天批注处理器集（完整继承 chat-annotations v0.5.0 的保守清理契约，不注册钩子）：
 * 归档草稿只在宿主确认归档后清理；workspace.archive.before 先警告未发送草稿；
 * 启动时一次性只读拷贝迁移旧目录草稿（绝不删旧目录）。
 * 统一入口把同名钩子合并为一次注册；createAnnotationsServer 是独立注册包装。
 */
export function createAnnotationsHandlers(
  log: { warn(message: string): void } = console,
  storage?: MobileStorage,
  options: AnnotationsServerOptions = {},
) {
  const store = storage ?? new MobileStorage();
  const warn = (message: string) => log.warn(sanitizeText(message));
  let disposed = false;
  // Drafts of archived sessions are never sent: drop them on archive, and once per plugin run
  // sweep the drafts of sessions whose archive is CONFIRMED by the host. 27B (26A1 P2): the
  // sweep is conservative — from Paseo 0.21.7 on, agents inside projectless workspaces are
  // invisible to the plugin connection, so "absent from the list" no longer proves a session
  // ended. Only an explicit archivedAt in the full archived-inclusive walk (or the
  // agent.archive.after hook) authorizes removal; a merely invisible session keeps its drafts.
  // Hard-deleted sessions' drafts are retained for the same reason: on a connection without
  // the projectless capability no host signal distinguishes deletion from invisibility.
  // The sweep needs the host API, which only handler/hook contexts carry.
  // Dispatch 34-S2: on Paseo 0.22.0 the workspace.archive.before check warns about unsent
  // drafts BEFORE a workspace archive destroys them; cleanup still happens only in
  // agent.archive.after, i.e. after the archive is confirmed (the user forced past the warning).
  let swept = false;
  let sweepTask: Promise<void> | null = null;
  const sweepThrottle = createFailureThrottle({ log: line => warn(line), everyN: 10, everyMs: 60_000 });
  const sweepOnce = (legacyPaseo?: PluginHandlerContext['paseo']) => {
    if (swept || disposed) return;
    // 0.23.0 always injects the long-lived service handle at construction. Only the 0.22.4
    // legacy branch (no injected service) may fall back to the old hook/RPC context API.
    const paseo = options.paseo ?? legacyPaseo;
    if (!paseo?.agents?.list) return;
    swept = true;
    const task = (async () => {
      const confirmedArchived = new Set<string>();
      let cursor: string | undefined;
      let complete = false;
      // An incomplete walk removes nothing: either the 50-page cap was hit, or the host
      // said there is another page but supplied no cursor to reach it.
      for (let page = 0; page < 50; page++) {
        const result = await paseo.agents.list({ page: { limit: 200, ...(cursor ? { cursor } : {}) }, filter: { includeBackground: true, includeArchived: true } });
        for (const { agent } of result.entries) {
          if (agent.archivedAt) confirmedArchived.add(agent.id);
        }
        if (!result.pageInfo.hasMore) { complete = true; break; }
        if (!result.pageInfo.nextCursor) return;
        cursor = result.pageInfo.nextCursor;
      }
      if (!complete) return;
      const removed = await store.forgetAgents(agentId => confirmedArchived.has(agentId));
      sweepThrottle.recovered('annotations:sweep', '[chat-annotations] 清理已结束会话的批注草稿已恢复');
      if (removed > 0) console.log(`[chat-annotations] 已清理 ${removed} 个已确认归档会话的批注草稿`);
    })().catch(error => {
      swept = false;
      sweepThrottle.failure('annotations:sweep', '[chat-annotations] 清理已结束会话的批注草稿失败', error);
    }).finally(() => {
      if (sweepTask === task) sweepTask = null;
    });
    sweepTask = task;
  };

  // 旧目录草稿一次性只读拷贝迁移：先于任何存储读写完成；失败只记警告不阻塞批注功能。
  // 注入自定义 storage（测试夹具）且未指定迁移根目录时跳过，绝不触碰真实用户目录。
  const pluginDataRoot = options.pluginDataRoot ?? join(resolvePaseoHome(), 'plugin-data');
  const autoMigrate = options.pluginDataRoot !== undefined || storage === undefined;
  let migrating: Promise<void> | undefined;
  const ensureMigrated = (): Promise<void> => {
    if (!autoMigrate) return Promise.resolve();
    if (!migrating) {
      migrating = migrateAnnotationDrafts({ pluginDataRoot, log: message => console.log(`[chat-annotations] ${sanitizeText(message)}`) })
        .then(() => {})
        .catch(error => { warn(`[chat-annotations] 旧目录草稿迁移失败（非致命，旧文件保留）：${error instanceof Error ? error.message : String(error)}`); });
    }
    return migrating;
  };

  return {
    /** 只读检查；任何警告都会阻止非强制归档直到用户确认。 */
    workspaceArchiveBefore: async ({ workspace }: PluginHookPayload<'workspace.archive.before'>): Promise<PluginHookResult<'workspace.archive.before'>> => {
      await ensureMigrated();
      const drafts = await store.countWorkspaceDrafts(workspace.id);
      if (drafts === 0) return { warnings: [] };
      return { warnings: [{ code: 'unsent-annotation-drafts', message: `该工作区还有 ${drafts} 条未发送的聊天批注草稿，继续归档将清理这些草稿且无法恢复。请先发送或删除批注；确认放弃草稿后再继续归档。` }] };
    },
    archiveAfter: async ({ agent }: PluginHookPayload<'agent.archive.after'>) => {
      await ensureMigrated();
      await store.forgetAgent(agent.id).catch(error => warn(`[chat-annotations] 清理已归档会话的批注草稿失败：${error instanceof Error ? error.message : String(error)}`));
    },
    mobileState: async (request: MobileRequest, context: PluginHandlerContext | undefined): Promise<MobileStateSnapshot> => {
      await ensureMigrated();
      // On 0.23.0+ the injected service handle is the only identity allowed for this background sweep.
      if (options.paseo) sweepOnce();
      else if (context?.paseo?.agents?.list) sweepOnce(context.paseo);
      return store.action(request);
    },
    // Real-time draft watch: one initial snapshot, then one push per actual change.
    // The async handler must return its cleanup to stay open; the cleanup is
    // idempotent because both our abort listener and the host may invoke it.
    watchState: async ({ scope }: { scope: Scope }, { push, signal }: PluginSubscriptionContext<MobileStateSnapshot>) => {
      if (signal.aborted) return;
      await ensureMigrated();
      const watch = store.watch(scope, snapshot => {
        if (signal.aborted) return;
        void push(snapshot).catch(() => { /* subscriber went away; abort cleanup releases the watch */ });
      });
      const cleanup = () => { watch.unsubscribe(); };
      signal.addEventListener('abort', cleanup, { once: true });
      try {
        await watch.ready;
      } catch (error) {
        cleanup();
        throw error;
      }
      return cleanup;
    },
    // Renderer-side console output never reaches `paseo plugin logs`; the native
    // client forwards this one degradation so a host upgrade that breaks the
    // private selection surface is visible on the host.
    mobileDiagnostic: async (report: MobileDiagnostic) => {
      warn(`[chat-annotations] 手机端原生选区菜单不可用，已降级为消息批注按钮与手动引用（${report.reason}）：${report.detail}`);
      return { ok: true as const };
    },
    // Web/desktop DOM-anchor degradation: the renderer console never reaches
    // `paseo plugin logs`, so the selection layer forwards a structural report
    // (reason + match count + fixed detail, never any user text).
    webDiagnostic: async (report: {
      reason: 'chat-scroll-missing' | 'chat-scroll-ambiguous'; selectorCount: number; detail: string;
      composerConnected?: boolean; ancestorDepth?: number; scrollRegionCount?: number;
      testidHits?: number; scrollIdHits?: number; virtualizedIdHits?: number;
    }) => {
      const reasonText = report.reason === 'chat-scroll-missing'
        ? '未找到聊天滚动区锚点，选区批注已降级为手动引用'
        : '聊天滚动区锚点不唯一，无法安全归属窗格，选区批注已降级为手动引用';
      const counts = report.composerConnected === undefined && report.ancestorDepth === undefined && report.scrollRegionCount === undefined
        ? ''
        : `（composerConnected=${String(report.composerConnected ?? false)}，ancestorDepth=${String(report.ancestorDepth ?? 0)}，scrollRegionCount=${String(report.scrollRegionCount ?? 0)}，testidHits=${String(report.testidHits ?? 0)}，scrollIdHits=${String(report.scrollIdHits ?? 0)}，virtualizedIdHits=${String(report.virtualizedIdHits ?? 0)}）`;
      warn(`[chat-annotations] Web 端诊断（${report.reason}，锚点匹配数 ${report.selectorCount}）${counts}：${reasonText}；${report.detail}`);
      return { ok: true as const };
    },
    // The attachment picker stays empty: annotations are created from chat selections.
    search: async () => ({ items: [] }),
    dispose: async () => {
      disposed = true;
      try { if (sweepTask) await sweepTask; } finally { sweepThrottle.dispose(); }
    },
  };
}

export function createAnnotationsServer(
  server: PluginServerContext,
  log: { warn(message: string): void } = console,
  storage?: MobileStorage,
  options: AnnotationsServerOptions = {},
) {
  const handlers = createAnnotationsHandlers(log, storage, options);
  // 派单 100-C L-5（同类横扫第二处）：manifest 底线 >=0.22.0，workspace.archive.before 必然在位，
  // 移除 <0.22.0 try/catch 降级，直接注册；不支持的宿主由 manifest 底线拒装。
  server.addHook('workspace.archive.before', handlers.workspaceArchiveBefore);
  server.addHook('agent.archive.after', handlers.archiveAfter);
  server.handle(mobileStateRpc, handlers.mobileState);
  server.handle(annotationsStateSubscription, handlers.watchState);
  server.handle(mobileDiagnosticRpc, handlers.mobileDiagnostic);
  server.handle(webDiagnosticRpc, handlers.webDiagnostic);
  server.handle(annotationSearchRpc, handlers.search);
  return handlers.dispose;
}
