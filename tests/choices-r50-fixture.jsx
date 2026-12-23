import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { createPortal } from 'react-dom';
import { registerChoiceTimeline } from '../client/choices/timeline.tsx';
import { registerChoicePill } from '../client/choices/pending-choices.tsx';
import { listChoiceDraftKeys } from '../client/choices/draft-store.ts';
import { createClient, controls, theme, layout, HostContext, useFixtureRevision } from 'choices-test-host';

// R50 真实生产 UI（时间线卡片 + 顶栏待确认胶囊 + 单一卡片体系弹层）在忠实宿主替身中的渲染。
function TimelineHost({ agentId, items }) {
  useFixtureRevision();
  const t = controls.transformer, r = controls.renderer;
  if (!t || !r) return null;
  const pluginItems = [];
  for (const it of items) {
    const phase = it.status === 'running' ? 'streaming' : 'complete';
    const res = t.transform({ item: it, phase });
    if (res) for (const p of res.items) pluginItems.push(p);
  }
  const C = r.Component;
  const liveTheme = { colors: { ...theme.colors }, fontSize: { ...theme.fontSize } };
  const liveLayout = { ...layout };
  return <HostContext.Provider value="s1">
    <div data-testid="timeline-host" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      {pluginItems.map((p, i) => <C key={p.data.callId + '-' + i} agentId={agentId} host={{ id: 's1', label: 'h' }} item={p} timestamp={new Date()} theme={liveTheme} layout={liveLayout} />)}
    </div>
  </HostContext.Provider>;
}

function ComposerBar() {
  useFixtureRevision();
  const [popover, setPopover] = useState(null);
  const item = controls.pillItem;
  const Pill = item?.Component;
  const liveTheme = { colors: { ...theme.colors }, fontSize: { ...theme.fontSize } };
  const liveLayout = { ...layout };
  const props = {
    host: { id: 's1', label: 'Test host' }, workspaceId: 'w1', agentId: 'a1',
    theme: liveTheme, layout: liveLayout, openScreen() {},
    openPopover: Content => setPopover(() => Content),
  };
  const PopoverContent = popover;
  const compact = Boolean(liveLayout.compact);
  return <>
    <section data-testid="composer-bar" data-theme-surface="true" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, minHeight: 56, padding: '8px 12px', marginBottom: 16, borderRadius: 14, border: `1px solid ${liveTheme.colors.border}`, backgroundColor: liveTheme.colors.surface1 }}>
      <div data-testid="composer-pills" style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
        {Pill ? <Pill {...props} /> : null}
      </div>
      <span style={{ color: liveTheme.colors.foregroundMuted, fontSize: 12, flexShrink: 0 }}>会话输入区</span>
    </section>
    {PopoverContent ? createPortal(
      <div data-testid="choices-popover-layer" style={{ position: 'fixed', inset: 0, zIndex: 50, background: compact ? 'rgba(0,0,0,0.28)' : 'transparent', display: 'flex', justifyContent: compact ? 'flex-end' : 'flex-end', alignItems: compact ? 'flex-end' : 'flex-start' }}>
        <div
          data-testid="choices-popover-shell"
          data-placement={compact ? 'bottom-sheet' : 'popover'}
          style={{
            boxSizing: 'border-box', display: 'flex', flexDirection: 'column',
            width: compact ? '100%' : 460, maxWidth: '100%',
            maxHeight: compact ? '82vh' : '78vh', minHeight: 0,
            marginTop: compact ? 0 : 96, marginRight: compact ? 0 : 24,
            backgroundColor: liveTheme.colors.surface0, color: liveTheme.colors.foreground,
            border: `1px solid ${liveTheme.colors.border}`,
            borderRadius: compact ? '16px 16px 0 0' : 14,
            boxShadow: '0 12px 48px rgba(0,0,0,0.24)', overflow: 'hidden',
          }}
        >
          <PopoverContent {...props} close={() => setPopover(null)} />
        </div>
      </div>,
      document.body,
    ) : null}
  </>;
}

function App() {
  const [items, setItems] = useState([]);
  const [agentId, setAgentId] = useState('a1');
  controls.mountCards = (its, aid = 'a1') => { setAgentId(aid); setItems(its); };
  controls.clearCards = () => setItems([]);
  return <main style={{ maxWidth: 780, margin: '16px auto', padding: '0 12px' }}>
    <ComposerBar />
    <TimelineHost agentId={agentId} items={items} />
  </main>;
}

const client = createClient();
controls.draftKeys = () => listChoiceDraftKeys();
window.cleanupChoices = () => {};
window.cleanupChoicesTimeline = registerChoiceTimeline(client);
window.cleanupChoicesPill = registerChoicePill(client);
createRoot(document.getElementById('root')).render(<App />);
