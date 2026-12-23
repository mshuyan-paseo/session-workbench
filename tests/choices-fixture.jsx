import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { registerChoiceTimeline } from '../client/choices/timeline.tsx';
import { createClient, controls, theme, layout, HostContext, useFixtureRevision } from 'choices-test-host';

// 忠实时间线宿主：把种子 tool_call 条目经真实 transformer 投影为插件条目，再用真实 renderer 渲染。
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
      {pluginItems.map((p, i) => <C key={p.data.callId + '-' + i} agentId={agentId} item={p} timestamp={new Date()} host={{ id: 's1', label: 'h' }} theme={liveTheme} layout={liveLayout} />)}
    </div>
  </HostContext.Provider>;
}

function App() {
  const [items, setItems] = useState([]);
  const [agentId, setAgentId] = useState('a1');
  controls.mountCards = (its, aid = 'a1') => { setAgentId(aid); setItems(its); };
  controls.clearCards = () => setItems([]);
  return <main style={{ maxWidth: 780, margin: '20px auto', padding: '0 12px' }}><TimelineHost agentId={agentId} items={items} /></main>;
}

window.cleanupChoices = registerChoiceTimeline(createClient());
createRoot(document.getElementById('root')).render(<App />);
