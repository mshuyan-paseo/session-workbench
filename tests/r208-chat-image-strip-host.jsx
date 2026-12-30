import React, { forwardRef } from 'react';

/** Minimal faithful browser host for R208 real-Edge tests of the actual production strip + lightbox. */
// React Native numeric lineHeight is px (CSS lineHeight unitless would multiply by font-size -> giant controls/text).
const unitless = new Set(['opacity','flex','flexGrow','flexShrink','zIndex','fontWeight','aspectRatio']);
function css(style) {
  if (Array.isArray(style)) return Object.assign({}, ...style.map(css));
  if (!style || typeof style !== 'object') return {};
  const out = {};
  for (const [k, v] of Object.entries(style)) {
    if (v === undefined || k === 'testID') continue;
    out[k] = typeof v === 'number' && !unitless.has(k) ? `${v}px` : v;
    if (k === 'borderWidth' && out.borderStyle === undefined) out.borderStyle = 'solid';
  }
  return out;
}
const domProps = rest => {
  const out = {};
  for (const [k, v] of Object.entries(rest)) {
    if (k === 'testID') out['data-testid'] = v;
    else if (k === 'accessibilityLabel') out['aria-label'] = v;
    else if (k === 'accessibilityRole' && v === 'button') out.role = 'button';
    else if (k === 'accessibilityState' && v && typeof v === 'object') { if (typeof v.selected === 'boolean') out['aria-selected'] = String(v.selected); }
    else if (k === 'aria-disabled') out['aria-disabled'] = v;
    else if (k.startsWith('on') || k.startsWith('accessibility') || k === 'minimumZoomScale' || k === 'maximumZoomScale') continue;
    else if (['contentContainerStyle','showsHorizontalScrollIndicator','resizeMode','source','horizontal','numberOfLines','collapsable','pointerEvents'].includes(k)) continue;
    else out[k] = v;
  }
  return out;
};
export const Platform = { OS: window.__R208_PLATFORM__ || 'web', Version: 'test' };
export const useWindowDimensions = () => ({ width: window.innerWidth, height: window.innerHeight });
export const StyleSheet = { create: x => x, flatten: css };
export const View = forwardRef(({ children, style, ...rest }, ref) => {
  const raw = Array.isArray(style) ? Object.assign({}, ...style) : (style || {});
  const pe = raw.pointerEvents === 'box-none' || raw.pointerEvents === 'none' ? 'none' : (raw.pointerEvents === 'auto' ? 'auto' : undefined);
  return <div ref={ref} {...domProps(rest)} style={{ display: 'flex', flexDirection: 'column', minWidth: 0, boxSizing: 'border-box', ...css(style), ...(pe ? { pointerEvents: pe } : {}) }}>{children}</div>;
});
export const Text = ({ children, style, ...rest }) => <span {...domProps(rest)} style={{ display: 'inline', ...css(style) }}>{children}</span>;
export const Pressable = forwardRef(({ children, style, onPress, disabled, ...rest }, ref) => {
  const resolved = typeof style === 'function' ? style({ pressed: false }) : style;
  return <div ref={ref} role={rest.accessibilityRole === 'button' ? 'button' : domProps(rest).role} tabIndex={rest.tabIndex ?? (disabled ? -1 : 0)} aria-disabled={disabled ? 'true' : undefined} onClick={e => { if (!disabled) onPress?.(e); }} {...domProps(rest)} style={{ appearance: 'none', padding: 0, font: 'inherit', color: 'inherit', cursor: disabled ? 'default' : 'pointer', pointerEvents: 'auto', boxSizing: 'border-box', display: 'flex', flexDirection: 'column', minWidth: 0, ...css(resolved) }}>{children}</div>;
});
export const Image = ({ source, style, resizeMode, accessibilityLabel, ...rest }) => <img src={source?.uri} alt={accessibilityLabel || ''} draggable={false} style={{ display: 'block', objectFit: resizeMode || 'cover', ...css(style) }} />;
export const ScrollView = forwardRef(({ children, style, contentContainerStyle, horizontal, ...rest }, ref) => {
  if (horizontal) {
    return <div ref={ref} {...domProps(rest)} style={{ overflowX: 'auto', overflowY: 'hidden', scrollbarWidth: 'none', ...css(style) }}><div style={{ display: 'flex', flexDirection: 'row', width: 'max-content', ...css(contentContainerStyle) }}>{children}</div></div>;
  }
  // Vertical ScrollView (lightbox viewport): mirror RNW flex column content container with box-sizing border-box,
  // so stage/slot/surface height:100% and symmetric paddingTop/paddingBottom geometry is real CSS geometry.
  return <div ref={ref} {...domProps(rest)} style={{ overflowY: 'auto', overflowX: 'hidden', scrollbarWidth: 'none', ...css(style) }}><div style={{ display: 'flex', flexDirection: 'column', width: '100%', height: '100%', minHeight: '100%', boxSizing: 'border-box', ...css(contentContainerStyle) }}>{children}</div></div>;
});
export const Modal = ({ visible, children }) => visible ? <div data-r208-modal="true">{children}</div> : null;
/*
 * Controlled rich Markdown host for the R208 original-renderer vs public-<Markdown>-shell A/B.
 * Both paths call the same renderer semantics: the original assistant renderer uses the host's
 * private view, while production WebBodyWithStrip can only import the public Markdown export.
 * Only public calls are recorded, so assertions also prove the shell passes one complete raw string.
 */
function inlineMarkdown(text, keyBase = 'i') {
  const out = []; const re = /(`[^`\n]+`|!\[[^\]]*\]\([^)\n]+\)|\[[^\]\n]+\]\([^)\n]+\)|\*\*[^*\n]+\*\*|\*[^*\n]+\*)/g;
  let last = 0; let m; let k = 0;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const token = m[0]; const key = `${keyBase}-${k++}`;
    let node;
    if (token.startsWith('`')) node = <code key={key} data-md-inline-code="true">{token.slice(1, -1)}</code>;
    else if (token.startsWith('![')) {
      const x = /^!\[([^\]]*)\]\(([^)\n]+)\)$/.exec(token);
      // Controlled fallback: keep the raw local-image source visible/selectable as literal text.
      node = <span key={key} data-md-image-literal="true" data-alt={x?.[1] || ''}>{token}</span>;
    } else if (token.startsWith('[')) {
      const x = /^\[([^\]\n]+)\]\(([^)\n]+)\)$/.exec(token);
      node = <a key={key} href={x?.[2] || '#'} data-md-link="true">{x?.[1] || ''}</a>;
    } else if (token.startsWith('**')) node = <strong key={key}>{token.slice(2, -2)}</strong>;
    else node = <em key={key}>{token.slice(1, -1)}</em>;
    out.push(node); last = m.index + token.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

function renderMarkdownBlocks(raw) {
  const lines = String(raw ?? '').replace(/\r\n?/g, '\n').split('\n');
  const blocks = []; let i = 0; let key = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i += 1; continue; }
    if (line.startsWith('```')) {
      const code = []; i += 1;
      while (i < lines.length && !lines[i].startsWith('```')) code.push(lines[i++]);
      if (i < lines.length) i += 1;
      blocks.push(<pre key={`b${key++}`}><code>{code.join('\n')}</code></pre>); continue;
    }
    const heading = /^(#{1,6})\s+(.+)$/.exec(line);
    if (heading) { const H = `h${heading[1].length}`; blocks.push(<H key={`b${key++}`}>{inlineMarkdown(heading[2],`h${key}`)}</H>); i += 1; continue; }
    if (/^\[\^?[^\]]+\]:\s*/.test(line)) { i += 1; continue; } // reference definition is not visible Markdown text
    if (/^[-*]\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^[-*]\s+/.test(lines[i])) items.push(<li key={`li${i}`}>{inlineMarkdown(lines[i].replace(/^[-*]\s+/, ''), `l${i}`)}</li>), i += 1;
      blocks.push(<ul key={`b${key++}`}>{items}</ul>); continue;
    }
    if (/^\|.*\|$/.test(line) && i + 1 < lines.length && /^\|[\s|:-]+\|$/.test(lines[i + 1])) {
      const cells = row => row.slice(1, -1).split('|').map(c => c.trim());
      const head = cells(line); i += 2; const rows = [];
      while (i < lines.length && /^\|.*\|$/.test(lines[i])) rows.push(cells(lines[i++]));
      blocks.push(<table key={`b${key++}`}><thead><tr>{head.map((c, n) => <th key={n}>{inlineMarkdown(c, `th${key}-${n}`)}</th>)}</tr></thead><tbody>{rows.map((r, rn) => <tr key={rn}>{r.map((c, n) => <td key={n}>{inlineMarkdown(c, `td${key}-${rn}-${n}`)}</td>)}</tr>)}</tbody></table>); continue;
    }
    const para = [line]; i += 1;
    while (i < lines.length && lines[i].trim() && !/^(```|#{1,6}\s+|[-*]\s+|\|.*\|$)/.test(lines[i])) para.push(lines[i++]);
    blocks.push(<p key={`b${key++}`}>{inlineMarkdown(para.join(' '), `p${key}`)}</p>);
  }
  return blocks;
}

function HostRichMarkdown({ children }) {
  return <div data-host-markdown="true" style={{ minWidth: 0, maxWidth: '100%', color: 'rgb(23, 26, 31)', fontSize: '15px', lineHeight: '27px', userSelect: 'text' }}>{renderMarkdownBlocks(children)}</div>;
}
/** Public SDK export: each invocation records the exact raw children handed to the host. */
export const Markdown = ({ children }) => {
  (window.__R208_MARKDOWN_CALLS ||= []).push(children);
  return <HostRichMarkdown>{children}</HostRichMarkdown>;
};
/** Stand-in for the already-shipped private host renderer; deliberately NOT recorded as public call. */
export const OriginalHostMarkdown = ({ children }) => <HostRichMarkdown>{children}</HostRichMarkdown>;
export function OriginalAssistantMessage({ text }) {
  // The already-shipped host message is itself built from RN primitives, hence the same flex-column
  // wrapper as production WebBodyWithStrip uses. This keeps the A/B faithful (no artificial block wrapper).
  return <View testID="host-original-message"><OriginalHostMarkdown>{text}</OriginalHostMarkdown></View>;
}
export const useRpc = rpc => async input => {
  // R256 browser checks route by RPC name through __R256_RESPOND; legacy R208 checks keep their input-only responder.
  if (typeof window.__R256_RESPOND === 'function') return await window.__R256_RESPOND((rpc && rpc.name) || '', input);
  (window.__R208_CALLS ||= []).push(input);
  return await window.__r208Respond(input);
};
export const defineRpc = contract => contract;
export const Icon = () => null;
export const colors = {};
export default {};
