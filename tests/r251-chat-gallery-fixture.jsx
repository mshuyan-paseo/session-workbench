import React from 'react';
import { createRoot } from 'react-dom/client';
import { ChatImageStrip } from '../client/chat/image-strip.tsx';
import { resetQaImageCacheForTests } from '../client/qa/qa-image.tsx';

let root;
window.__r251ResetImageCache = () => { resetQaImageCacheForTests(); };
window.__r251Mount = config => {
  const el = document.getElementById('r251-root');
  document.documentElement.style.background = config.background || '#f5f6f8';
  document.body.style.background = config.background || '#f5f6f8';
  if (root) { try { root.unmount(); } catch { /* ignore */ } }
  root = createRoot(el);
  root.render(<ChatImageStrip {...config} />);
};
