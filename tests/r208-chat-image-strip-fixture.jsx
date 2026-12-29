import React from 'react';
import { createRoot } from 'react-dom/client';
import { ChatImageStrip } from '../client/chat/image-strip.tsx';
import { registerWebChatImageStrip } from '../client/chat/web-strip-timeline.tsx';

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
