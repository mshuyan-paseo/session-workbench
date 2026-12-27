import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { createPortal } from 'react-dom';
import { registerQaV3 } from '../client/qa/index.ts';
import { registerChoiceTimeline } from '../client/choices/timeline.tsx';
import { PendingChoicesPill } from '../client/choices/pending-choices.tsx';
import { listChoiceDraftKeys } from '../client/choices/draft-store.ts';
import { controls, theme, layout, HostContext, useFixtureRevision, ComposerPill } from 'choices-test-host';
import { SessionRegistry } from '../client/annotations/sessions.ts';
import { AnnotationStore } from '../shared/store.ts';
import { scopeKey } from '../shared/model.ts';
import { mobileStateRpc } from '../shared/mobile-rpc.ts';
import { createInstanceId } from '../client/annotations/runtime.ts';
import { createEditorController } from '../client/annotations/editor-state.ts';
import { AttachmentSync } from '../shared/attachment.ts';
import { createToastBridge } from '../client/annotations/toast-bridge.ts';
import { startWebAnnotations } from '../client/annotations/web.ts';
import { createAnnotationPillItem } from '../client/annotations/annotations.tsx';

/**
 * R145 真实无头 Edge/Chromium 夹具：同一页面挂载真实 registerQaV3 贡献（官方 ComposerPill 胶囊 + addScreen 全屏专注页 + addChatFooterItem 回主会话轻提示）。
 * 宿主替身来自 tests/choices-host.jsx（metadata 广播 + QA v3 / 图片 RPC）；openScreen/openAgent 忠实路由到同一页面。
 */
controls.openAgentCalls = [];
controls.openScreenCalls = [];
controls.closeScreenCalls = [];
controls.qaV3Pill = null;
controls.qaV3Screens = new Map();
controls.qaV3Footers = [];
controls.qaV3MountUnderlyingPill = false;
// R183 r2：F-03 五类保护迁移到仍在使用完整表单的待处理面板（生产 PendingChoicesPill/PendingChoicesPanel + ChoiceCardSurface）；
// 仅当 R183 r2 用例显式开启时额外渲染遗留待处理胶囊，既有 R145/R161/R174 测试保持默认关闭零影响。
controls.qaV3LegacyPillEnabled = false;
controls.draftKeys = () => listChoiceDraftKeys();
// R170：测试宿主在浏览器内提供真实批注持久化 RPC 的内存替身，与生产同一 SessionRegistry/store/sync。
const annotationRaw = new Map();
const annotationSeq = new Map();
const annotationEpoch = 'qa-v3-fixture-epoch';
const EMPTY_ANNOTATION_RAW = JSON.stringify({ version: 2, notes: [], batchIds: {}, attachmentRevisions: {} });
controls.qaAnnotationCalls = [];
const annotationCall = async (request) => {
  const key = scopeKey(request.scope);
  const store = new AnnotationStore({ read: () => annotationRaw.get(key) ?? null, write: value => { annotationRaw.set(key, value); } });
  if (request.op === 'add') store.add(request.scope, request.anchor, request.question);
  else if (request.op === 'update') store.update(request.scope, request.id, request.revision, request.question);
  else if (request.op === 'remove') store.remove(request.scope, request.id, request.revision);
  else if (request.op === 'clear') store.clear(request.scope);
  let seq = annotationSeq.get(key) ?? 0;
  if (request.op !== 'read') { seq += 1; annotationSeq.set(key, seq); }
  controls.qaAnnotationCalls.push(JSON.parse(JSON.stringify(request)));
  return { raw: annotationRaw.get(key) ?? EMPTY_ANNOTATION_RAW, epoch: annotationEpoch, seq };
};
const annotationRegistry = new SessionRegistry(request => annotationCall(request), () => () => {});
const annotationEditor = createEditorController();
const annotationRuntime = {
  instanceId: createInstanceId(),
  client: null,
  registry: annotationRegistry,
  sync: new AttachmentSync(),
  editor: annotationEditor,
  toast: createToastBridge(),
};
const stopWebAnnotations = startWebAnnotations(annotationRuntime);
controls.qaAnnotationRuntime = annotationRuntime;
controls.resetQaAnnotations = () => {
  annotationRaw.clear();
  annotationSeq.clear();
  controls.qaAnnotationCalls.length = 0;
  annotationRuntime.registry.dispose();
  annotationEditor.closeEditor();
  annotationRuntime.sync = new AttachmentSync();
};
controls.qaAnnotationDrafts = (scope = { serverId: 's1', workspaceId: 'w1', agentId: 'a1' }) => {
  const raw = annotationRaw.get(scopeKey(scope));
  if (!raw) return [];
  try { return new AnnotationStore({ read: () => raw, write: () => {} }).drafts(scope); } catch { return []; }
};
controls.qaAnnotationSnapshot = (scope = { serverId: 's1', workspaceId: 'w1', agentId: 'a1' }) => {
  const store = new AnnotationStore({ read: () => annotationRaw.get(scopeKey(scope)) ?? null, write: () => {} });
  return { drafts: store.drafts(scope), batchId: store.batchId(scope) ?? null };
};
controls.resetUiHost = () => {
  controls.openAgentCalls.length = 0;
  controls.openScreenCalls.length = 0;
  controls.closeScreenCalls.length = 0;
};
// R183：同一真实宿主替身同时承载生产时间线渲染器（registerChoiceTimeline）与真实问答专注页（registerQaV3）。
// 时间线「去问答处理 →」经 client.openScreen 闭包调用这里的真实宿主路由，切到当前 QaFocusScreen。
let presentHostScreen = null;
const client = {
  openScreen(request) {
    controls.openScreenCalls.push(request);
    presentHostScreen?.(request);
  },
  addTimelineTransformer(t) { controls.transformer = t; return () => { controls.transformer = null; }; },
  addTimelineRenderer(r) { controls.renderer = r; return () => { controls.renderer = null; }; },
  addComposerPillItem(item) { controls.qaV3Pill = item; return () => { if (controls.qaV3Pill === item) controls.qaV3Pill = null; }; },
  addScreen(screen) { controls.qaV3Screens.set(screen.id, screen); return () => { if (controls.qaV3Screens.get(screen.id) === screen) controls.qaV3Screens.delete(screen.id); }; },
  addChatFooterItem(item) { controls.qaV3Footers.push(item); return () => { controls.qaV3Footers = controls.qaV3Footers.filter(f => f !== item); }; },
  rpc(contract, input) { return contract?.name === mobileStateRpc.name ? annotationCall(input) : Promise.resolve({ ok: true }); },
  subscribe() { return () => {}; },
  composers() { return []; },
};
annotationRuntime.client = client;
const AnnotationPill = createAnnotationPillItem(annotationRuntime);
const unregisterQaV3 = registerQaV3(client, annotationRuntime);
const unregisterChoiceTimeline = registerChoiceTimeline(client);
window.cleanupQaV3 = () => { try { stopWebAnnotations(); } catch { /* ignore */ } try { unregisterChoiceTimeline(); } catch { /* ignore */ } try { annotationRegistry.dispose(); } catch { /* ignore */ } unregisterQaV3(); };

function App() {
  useFixtureRevision();
  const [screen, setScreen] = useState(null);
  const [popover, setPopover] = useState(null);
  const [timelineItems, setTimelineItems] = useState([]);
  const [timelineAgentId, setTimelineAgentId] = useState('a1');
  const liveTheme = { colors: { ...theme.colors }, fontSize: { ...theme.fontSize } };
  const liveLayout = { ...layout };
  const host = { id: 's1', label: 'Test host' };
  const compact = Boolean(liveLayout.compact);
  const showScreen = request => {
    if (request?.screenId === 'session-workbench-qa-focus') setScreen({ screenId: request.screenId, params: request.params });
  };
  presentHostScreen = showScreen;
  controls.mountTimeline = (items, aid = 'a1') => { setTimelineAgentId(aid); setTimelineItems(Array.isArray(items) ? items : []); };
  controls.clearTimeline = () => setTimelineItems([]);
  const openScreen = request => {
    controls.openScreenCalls.push(request);
    showScreen(request);
  };
  const timelineRenderer = controls.renderer;
  const timelineTransformer = controls.transformer;
  const timelinePluginItems = [];
  if (timelineTransformer && timelineRenderer) {
    for (const it of timelineItems) {
      const phase = it.status === 'running' ? 'streaming' : 'complete';
      const res = timelineTransformer.transform({ item: it, phase });
      if (res) for (const p of res.items) timelinePluginItems.push(p);
    }
  }
  const closeScreen = () => setScreen(null);
  if (screen) {
    const contribution = controls.qaV3Screens.get(screen.screenId);
    const Component = contribution?.Component;
    const navigation = {
      openAgent(arg) { controls.openAgentCalls.push(arg); setScreen(null); },
      openWorkspace() {},
    };
    return (
      <div
        data-testid="qa-v3-screen-host"
        data-screen={screen.screenId}
        style={{
          position: 'relative', width: '100%', height: '100vh', maxWidth: '100%', overflow: 'hidden', boxSizing: 'border-box', display: 'flex', flexDirection: 'column',
          background: liveTheme.colors.surface0, color: liveTheme.colors.foreground,
          fontFamily: 'system-ui, -apple-system, "Segoe UI", Roboto, Helvetica, Arial, sans-serif',
        }}
      >
        <HostContext.Provider value="s1">
          {Component ? <Component params={screen.params} theme={liveTheme} layout={liveLayout} host={host} navigation={navigation} openScreen={openScreen} /> : null}
          {controls.qaV3MountUnderlyingPill ? (
            <div data-testid="qa-v3-underlying-pill" style={{ position: 'absolute', left: -9999, top: 0, width: 1, height: 1, overflow: 'hidden' }}>
              {React.createElement(AnnotationPill, { agentId: 'a1', workspaceId: 'w1', host, theme: liveTheme, layout: liveLayout, openScreen, openPopover: () => {}, close: () => {}, popoverOpen: false })}
            </div>
          ) : null}
        </HostContext.Provider>
        {/* 忠实宿主外壳：真实 Paseo 0.22.4 桌面右上角关闭 / 紧凑返回按钮由宿主渲染，只负责关闭路由，不参与插件动作。 */}
        <button
          type="button"
          data-testid="plugin-surface-close"
          aria-label="Close plugin"
          onClick={() => { controls.closeScreenCalls.push({ screenId: screen.screenId, params: { ...screen.params } }); setScreen(null); }}
          style={{
            position: 'absolute', top: compact ? 10 : 14, right: compact ? 12 : 18, zIndex: 20,
            width: compact ? 40 : 34, height: compact ? 40 : 34, borderRadius: 17, padding: 0,
            display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer',
            border: `1px solid ${liveTheme.colors.border}`, backgroundColor: liveTheme.colors.surface1, color: liveTheme.colors.foreground,
            fontSize: 20, lineHeight: '24px',
          }}
        >×</button>
      </div>
    );
  }
  const Pill = controls.qaV3Pill?.Component;
  const Footer = controls.qaV3Footers[0]?.Component;
  const LegacyPill = controls.qaV3LegacyPillEnabled ? PendingChoicesPill : null;
  const commonProps = { agentId: 'a1', workspaceId: 'w1', host, theme: liveTheme, layout: liveLayout, openScreen };
  const PopoverContent = popover;
  return (
    <main
      data-testid="qa-v3-main"
      style={{
        minHeight: '100vh', width: '100%', maxWidth: '100%', boxSizing: 'border-box', display: 'flex', flexDirection: 'column',
        background: liveTheme.colors.surface0, color: liveTheme.colors.foreground,
        fontFamily: 'system-ui, -apple-system, "Segoe UI", Roboto, Helvetica, Arial, sans-serif',
      }}
    >
      <div style={{ width: '100%', maxWidth: 860, margin: '0 auto', boxSizing: 'border-box', padding: compact ? '12px 12px 0' : '18px 20px 0', flex: '1 1 auto', display: 'flex', flexDirection: 'column', minHeight: 0 }}>
        <header style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, paddingBottom: 10 }}>
          <strong style={{ fontSize: compact ? 16 : 18, fontWeight: 600 }}>主会话 · 工作台</strong>
          <span style={{ color: liveTheme.colors.foregroundMuted, fontSize: 12 }}>会话输入区</span>
        </header>
        <section
          data-testid="qa-v3-composer"
          style={{
            boxSizing: 'border-box', display: 'flex', alignItems: 'center', gap: 10, minHeight: 56, padding: '8px 12px', marginBottom: 16,
            borderRadius: 14, border: `1px solid ${liveTheme.colors.border}`, backgroundColor: liveTheme.colors.surface1,
          }}
        >
          <div data-testid="qa-v3-pills" style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
            {Pill ? <Pill {...commonProps} openPopover={Content => setPopover(() => Content)} /> : null}
            {LegacyPill ? <LegacyPill {...commonProps} openPopover={Content => setPopover(() => Content)} /> : null}
          </div>
        </section>
        <section style={{ flex: '1 1 auto', display: 'flex', flexDirection: 'column', gap: 10, padding: compact ? '4px 2px' : '8px 4px', minHeight: 0 }}>
          <div style={{ alignSelf: 'flex-end', maxWidth: '86%', padding: '9px 12px', borderRadius: 12, backgroundColor: liveTheme.colors.surface1, color: liveTheme.colors.foreground, fontSize: 14, lineHeight: '22px' }}>
            请帮我看下这个配置是否可以直接上线。
          </div>
          <div style={{ alignSelf: 'flex-start', maxWidth: '92%', color: liveTheme.colors.foreground, fontSize: 14, lineHeight: '22px' }}>
            我先核对关键设置，随后把原文与需要你确认的事项收进问答胶囊。
          </div>
          {timelinePluginItems.length > 0 && timelineRenderer?.Component ? (
            <div
              data-testid="timeline-host"
              style={{ width: '100%', maxWidth: 860, margin: '0 auto', display: 'flex', flexDirection: 'column', gap: 12, boxSizing: 'border-box', minWidth: 0 }}
            >
              {timelinePluginItems.map((p, i) => {
                const TimelineComponent = timelineRenderer.Component;
                return <TimelineComponent key={p.data.callId + '-' + i} agentId={timelineAgentId} item={p} timestamp={new Date()} host={host} theme={liveTheme} layout={liveLayout} />;
              })}
            </div>
          ) : null}
        </section>
        <footer data-testid="qa-v3-footer-slot" style={{ width: '100%', minHeight: compact ? 52 : 44, display: 'flex', alignItems: 'center', justifyContent: 'center', paddingBottom: compact ? 8 : 10 }}>
          {Footer ? <Footer {...commonProps} /> : null}
        </footer>
      </div>
      {PopoverContent ? createPortal(
        <div
          data-testid="qa-v3-popover-layer"
          style={{
            position: 'fixed', inset: 0, zIndex: 50,
            background: compact ? 'rgba(0,0,0,0.28)' : 'rgba(0,0,0,0.06)',
            display: 'flex', justifyContent: 'flex-end',
            alignItems: compact ? 'flex-end' : 'flex-start',
          }}
        >
          <div
            data-testid="qa-v3-popover-shell"
            data-placement={compact ? 'bottom-sheet' : 'popover'}
            style={{
              boxSizing: 'border-box', display: 'flex', flexDirection: 'column',
              width: compact ? '100%' : 440, maxWidth: '100%',
              maxHeight: compact ? '82vh' : '78vh', minHeight: 0,
              marginTop: compact ? 0 : 84, marginRight: compact ? 0 : 24,
              backgroundColor: liveTheme.colors.surface0, color: liveTheme.colors.foreground,
              border: `1px solid ${liveTheme.colors.border}`,
              borderRadius: compact ? '16px 16px 0 0' : 14,
              boxShadow: '0 12px 48px rgba(0,0,0,0.24)', overflow: 'hidden',
            }}
          >
            <PopoverContent {...commonProps} close={() => setPopover(null)} />
          </div>
        </div>,
        document.body,
      ) : null}
    </main>
  );
}

createRoot(document.getElementById('root')).render(<App />);
