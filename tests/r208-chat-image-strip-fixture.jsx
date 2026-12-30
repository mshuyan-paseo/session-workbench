import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { OriginalAssistantMessage } from 'react-native';
import { ChatImageStrip } from '../client/chat/image-strip.tsx';
import { ChatAssistantBody } from '../client/chat/chat-assistant-body.tsx';
import { registerWebChatImageStrip } from '../client/chat/web-strip-timeline.tsx';
import { resetQaImageCacheForTests } from '../client/qa/qa-image.tsx';

let root;
window.__r208Mount = config => {
  const el = document.getElementById('r208-root');
  document.documentElement.style.background = config.background || '#f5f6f8';
  document.body.style.background = config.background || '#f5f6f8';
  if (root) { try { root.unmount(); } catch {} }
  root = createRoot(el);
  root.render(<ChatImageStrip {...config} />);
};
window.__r208RegisterProbe = () => {
  let renderer; let transformer; const removed = [];
  const stop = registerWebChatImageStrip({
    addTimelineRenderer: r => { renderer = r; return () => removed.push('renderer'); },
    addTimelineTransformer: t => { transformer = t; return () => removed.push('transformer'); },
  });
  return { renderer, transformer, stop, removed };
};
window.__r208MountMany = configs => {
  const el = document.getElementById('r208-root');
  if (root) { try { root.unmount(); } catch {} }
  root = createRoot(el);
  root.render(<div>{configs.map((c, i) => <section key={i} data-r208-section={i}><ChatImageStrip {...c} /></section>)}</div>);
};
window.__r256ResetCache = () => { resetQaImageCacheForTests(); };
window.__r256MountBody = config => {
  const el = document.getElementById('r208-root');
  document.documentElement.style.background = config.background || '#f5f6f8';
  document.body.style.background = config.background || '#f5f6f8';
  if (root) { try { root.unmount(); } catch {} }
  root = createRoot(el);
  root.render(<ChatAssistantBody {...config} />);
};

function HostTimelineTransition({ text, theme, renderer, transformer }) {
  const [phase, setPhase] = useState('streaming');
  window.__r208FinishTurn = () => setPhase('complete');
  if (phase === 'streaming') {
    const whileStreaming = transformer.transform({ item: { type: 'assistant_message', messageId: 'msg-web-ab', text }, phase: 'streaming' });
    if (whileStreaming !== undefined) throw new Error('R208 transformer claimed a streaming item');
    return <div data-testid="host-timeline-message"><OriginalAssistantMessage text={text} /></div>;
  }
  const transformed = transformer.transform({ item: { type: 'assistant_message', messageId: 'msg-web-ab', text }, phase: 'complete' });
  if (!transformed?.items?.[0]) throw new Error('R208 transformer did not claim completed candidate message');
  const Shell = renderer.Component;
  return <div data-testid="host-timeline-message"><Shell agentId="agent-ab" item={transformed.items[0]} theme={theme} host={{ id: 'host-ab' }} /></div>;
}

/**
 * Original-host-renderer vs plugin-shell A/B on one controlled rich Markdown host. 'transition'
 * starts in streaming (plugin MUST return undefined => original host renderer) then switches to
 * completed (plugin claims => public Markdown shell). Tests observe DOM, geometry, selection/copy.
 */
window.__r208MountWebScenario = ({ mode, text, theme }) => {
  let renderer; let transformer;
  registerWebChatImageStrip({
    addTimelineRenderer: r => { renderer = r; return () => {}; },
    addTimelineTransformer: t => { transformer = t; return () => {}; },
  });
  window.__R208_MARKDOWN_CALLS = [];
  const el = document.getElementById('r208-root');
  if (root) { try { root.unmount(); } catch {} }
  root = createRoot(el);
  if (mode === 'original') root.render(<div><OriginalAssistantMessage text={text} /></div>);
  else if (mode === 'shell') {
    const transformed = transformer.transform({ item: { type: 'assistant_message', messageId: 'msg-web-ab', text }, phase: 'complete' });
    if (!transformed?.items?.[0]) throw new Error('R208 transformer did not claim completed candidate message');
    const Shell = renderer.Component;
    root.render(<div><Shell agentId="agent-ab" item={transformed.items[0]} theme={theme} host={{ id: 'host-ab' }} /></div>);
  } else if (mode === 'transition') root.render(<HostTimelineTransition text={text} theme={theme} renderer={renderer} transformer={transformer} />);
  else throw new Error('unknown comparison scenario: ' + mode);
};
