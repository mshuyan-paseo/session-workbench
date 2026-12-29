import React, { forwardRef } from 'react';

/** Minimal faithful browser host for R208 real-Edge tests of the actual production strip + lightbox. */
const unitless = new Set(['opacity','flex','flexGrow','flexShrink','zIndex','fontWeight','lineHeight','aspectRatio']);
function css(style) {
  if (Array.isArray(style)) return Object.assign({}, ...style.map(css));
  if (!style || typeof style !== 'object') return {};
  const out = {};
  for (const [k, v] of Object.entries(style)) {
    if (v === undefined || k === 'testID') continue;
    out[k] = typeof v === 'number' && !unitless.has(k) ? `${v}px` : v;
  }
  return out;
}
const domProps = rest => {
  const out = {};
  for (const [k, v] of Object.entries(rest)) {
    if (k === 'testID') out['data-testid'] = v;
    else if (k === 'accessibilityLabel') out['aria-label'] = v;
    else if (k === 'accessibilityRole' && v === 'button') out.role = 'button';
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
export const View = forwardRef(({ children, style, ...rest }, ref) => <div ref={ref} {...domProps(rest)} style={{ display: 'flex', flexDirection: 'column', minWidth: 0, ...css(style) }}>{children}</div>);
export const Text = ({ children, style, ...rest }) => <span {...domProps(rest)} style={{ display: 'inline', ...css(style) }}>{children}</span>;
export const Pressable = forwardRef(({ children, style, onPress, disabled, ...rest }, ref) => {
  const resolved = typeof style === 'function' ? style({ pressed: false }) : style;
  return <button ref={ref} type="button" disabled={disabled} onClick={onPress} {...domProps(rest)} style={{ appearance: 'none', padding: 0, font: 'inherit', color: 'inherit', cursor: disabled ? 'default' : 'pointer', ...css(resolved) }}>{children}</button>;
});
export const Image = ({ source, style, resizeMode, accessibilityLabel, ...rest }) => <img src={source?.uri} alt={accessibilityLabel || ''} draggable={false} style={{ display: 'block', objectFit: resizeMode || 'cover', ...css(style) }} />;
export const ScrollView = forwardRef(({ children, style, contentContainerStyle, ...rest }, ref) => <div ref={ref} {...domProps(rest)} style={{ overflowX: 'auto', scrollbarWidth: 'none', ...css(style) }}><div style={{ display: 'flex', flexDirection: 'row', width: 'max-content', ...css(contentContainerStyle) }}>{children}</div></div>);
export const Modal = ({ visible, children }) => visible ? <div data-r208-modal="true">{children}</div> : null;
export const Markdown = ({ children }) => <div data-host-markdown="true">{children}</div>;
export const useRpc = () => async input => {
  (window.__R208_CALLS ||= []).push(input);
  return await window.__r208Respond(input);
};
export const defineRpc = contract => contract;
export const Icon = () => null;
export const colors = {};
export default {};
