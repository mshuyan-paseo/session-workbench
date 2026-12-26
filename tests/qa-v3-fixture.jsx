import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { createPortal } from 'react-dom';
import { registerQaV3 } from '../client/qa/index.ts';
import { controls, theme, layout, HostContext, useFixtureRevision, ComposerPill } from 'choices-test-host';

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
controls.resetUiHost = () => {
  controls.openAgentCalls.length = 0;
  controls.openScreenCalls.length = 0;
  controls.closeScreenCalls.length = 0;
};
const client = {
  addComposerPillItem(item) { controls.qaV3Pill = item; return () => { if (controls.qaV3Pill === item) controls.qaV3Pill = null; }; },
  addScreen(screen) { controls.qaV3Screens.set(screen.id, screen); return () => { if (controls.qaV3Screens.get(screen.id) === screen) controls.qaV3Screens.delete(screen.id); }; },
  addChatFooterItem(item) { controls.qaV3Footers.push(item); return () => { controls.qaV3Footers = controls.qaV3Footers.filter(f => f !== item); }; },
  rpc() { return Promise.resolve({ ok: true }); },
  subscribe() { return () => {}; },
};
window.cleanupQaV3 = registerQaV3(client);

function App() {
  useFixtureRevision();
  const [screen, setScreen] = useState(null);
  const [popover, setPopover] = useState(null);
  const liveTheme = { colors: { ...theme.colors }, fontSize: { ...theme.fontSize } };
  const liveLayout = { ...layout };
  const host = { id: 's1', label: 'Test host' };
  const compact = Boolean(liveLayout.compact);
  const openScreen = request => {
    controls.openScreenCalls.push(request);
    if (request?.screenId === 'session-workbench-qa-focus') setScreen({ screenId: request.screenId, params: request.params });
  };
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
          </div>
        </section>
        <section style={{ flex: '1 1 auto', display: 'flex', flexDirection: 'column', gap: 10, padding: compact ? '4px 2px' : '8px 4px', minHeight: 0 }}>
          <div style={{ alignSelf: 'flex-end', maxWidth: '86%', padding: '9px 12px', borderRadius: 12, backgroundColor: liveTheme.colors.surface1, color: liveTheme.colors.foreground, fontSize: 14, lineHeight: '22px' }}>
            请帮我看下这个配置是否可以直接上线。
          </div>
          <div style={{ alignSelf: 'flex-start', maxWidth: '92%', color: liveTheme.colors.foreground, fontSize: 14, lineHeight: '22px' }}>
            我先核对关键设置，随后把原文与需要你确认的事项收进问答胶囊。
          </div>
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
