import React, { forwardRef, useRef } from 'react';

/** Faithful minimal browser host for R251 real-Edge tests of production ChatImageStrip/ChatGalleryLightbox/QaImageLightbox. */
const unitless = new Set(['opacity', 'flex', 'flexGrow', 'flexShrink', 'zIndex', 'fontWeight', 'aspectRatio']);
function css(style) {
  if (Array.isArray(style)) return Object.assign({}, ...style.map(css));
  if (!style || typeof style !== 'object') return {};
  const out = {};
  for (const [k, v] of Object.entries(style)) {
    if (v === undefined || k === 'testID') continue;
    if (k === 'pointerEvents') {
      if (v === 'none' || v === 'box-none') out.pointerEvents = 'none';
      else if (v === 'box-only') out.pointerEvents = 'auto';
      continue;
    }
    if (k === 'transform' && Array.isArray(v)) {
      const parts = v.map(item => {
        if (item && typeof item === 'object') {
          const [name, value] = Object.entries(item)[0] || [];
          if (name === 'translateX') return `translateX(${value}px)`;
          if (name === 'translateY') return `translateY(${value}px)`;
          if (name === 'scale') return `scale(${value})`;
        }
        return '';
      }).filter(Boolean);
      out.transform = parts.join(' ');
      continue;
    }
    out[k] = typeof v === 'number' && !unitless.has(k) ? `${v}px` : v;
  }
  // Yoga sizes bottom-anchored absolute children to their content; keep the browser host faithful
  // instead of letting CSS flex static-position stretching make an invisible full-height controls bar.
  if (out.position === 'absolute' && out.top === undefined && out.height === undefined && out.bottom !== undefined) {
    out.height = 'fit-content';
  }
  return out;
}
const domProps = rest => {
  const out = {};
  for (const [k, v] of Object.entries(rest)) {
    if (k === 'testID') out['data-testid'] = v;
    else if (k === 'accessibilityLabel') out['aria-label'] = v;
    else if (k === 'accessibilityRole') { if (v === 'button') out.role = 'button'; else if (v === 'image') out.role = 'img'; else if (v === 'alert') out.role = 'alert'; }
    else if (k === 'accessibilityLiveRegion') out['aria-live'] = v;
    else if (k === 'aria-disabled') out['aria-disabled'] = v;
    else if (k === 'aria-label') out['aria-label'] = v;
    else if (k === 'onKeyDown' || k === 'onWheel' || k === 'onClick' || k === 'tabIndex') out[k] = v;
    else if (k.startsWith('on') || k.startsWith('accessibility') || k === 'minimumZoomScale' || k === 'maximumZoomScale') continue;
    else if (['contentContainerStyle', 'showsHorizontalScrollIndicator', 'showsVerticalScrollIndicator', 'resizeMode', 'source', 'horizontal', 'numberOfLines', 'collapsable', 'pointerEvents', 'hitSlop', 'ellipsizeMode', 'selectable', 'bounce', 'bounces', 'bouncesZoom', 'pinchGestureEnabled', 'centerContent', 'scrollEnabled', 'keyboardShouldPersistTaps', 'keyboardDismissMode', 'disabled'].includes(k)) continue;
    else out[k] = v;
  }
  return out;
};
export const Platform = { OS: window.__R251_PLATFORM__ || 'web', Version: 'test' };
export const useWindowDimensions = () => ({ width: window.innerWidth, height: window.innerHeight });
export const StyleSheet = { create: x => x, flatten: css };
const responderEvent = e => ({
  nativeEvent: {
    pageX: e.clientX, pageY: e.clientY, clientX: e.clientX, clientY: e.clientY,
    touches: [{ pageX: e.clientX, pageY: e.clientY }],
    changedTouches: [{ pageX: e.clientX, pageY: e.clientY }],
  },
});
const ResponderView = forwardRef(({ children, style, ...rest }, ref) => {
  const latest = useRef(rest); latest.current = rest;
  const state = useRef({ active: false, swiped: false });
  const onPointerDown = e => {
    if (e.button !== undefined && e.button !== 0) return;
    const ev = responderEvent(e);
    state.current.active = false; state.current.swiped = false;
    latest.current.onStartShouldSetResponderCapture?.(ev);
    latest.current.onStartShouldSetResponder?.(ev);
  };
  const onPointerMove = e => {
    const ev = responderEvent(e);
    if (!state.current.active) {
      const capture = latest.current.onMoveShouldSetResponderCapture?.(ev) === true;
      const bubble = capture ? false : latest.current.onMoveShouldSetResponder?.(ev) === true;
      if (capture || bubble) {
        state.current.active = true;
        state.current.swiped = true;
        try { e.currentTarget.setPointerCapture?.(e.pointerId); } catch { /* ignore */ }
        latest.current.onResponderGrant?.(ev);
        latest.current.onResponderMove?.(ev);
      }
      return;
    }
    latest.current.onResponderMove?.(ev);
  };
  const onPointerUp = e => {
    const ev = responderEvent(e);
    if (state.current.active) {
      state.current.active = false;
      latest.current.onResponderRelease?.(ev);
    }
  };
  const onPointerCancel = e => {
    const ev = responderEvent(e);
    if (state.current.active) {
      state.current.active = false;
      latest.current.onResponderTerminate?.(ev);
    }
  };
  const onClickCapture = e => {
    if (state.current.swiped) {
      state.current.swiped = false;
      e.stopPropagation();
      e.preventDefault();
    }
  };
  const mapped = domProps(rest);
  return <div ref={ref} {...mapped} onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp} onPointerCancel={onPointerCancel} onClickCapture={onClickCapture} style={{ display: 'flex', flexDirection: 'column', minWidth: 0, ...css(style) }}>{children}</div>;
});
export const View = forwardRef(({ children, style, ...rest }, ref) => {
  const hasResponder = ['onStartShouldSetResponderCapture', 'onMoveShouldSetResponderCapture', 'onStartShouldSetResponder', 'onMoveShouldSetResponder', 'onResponderGrant', 'onResponderMove', 'onResponderRelease', 'onResponderTerminate'].some(k => typeof rest[k] === 'function');
  const pe = style && typeof style === 'object' && !Array.isArray(style) ? style.pointerEvents : undefined;
  const peAttr = pe === 'box-none' ? { 'data-pe': 'box-none' } : {};
  if (hasResponder) return <ResponderView ref={ref} style={style} {...rest}>{children}</ResponderView>;
  return <div ref={ref} {...peAttr} {...domProps(rest)} style={{ display: 'flex', flexDirection: 'column', minWidth: 0, ...css(style) }}>{children}</div>;
});
export const Text = ({ children, style, ...rest }) => <span {...domProps(rest)} style={{ display: 'inline', ...css(style) }}>{children}</span>;
export const Pressable = forwardRef(({ children, style, onPress, disabled, onKeyDown, onWheel, ...rest }, ref) => {
  const resolved = typeof style === 'function' ? style({ pressed: false }) : style;
  const mapped = domProps({ ...rest, ...(onKeyDown ? { onKeyDown } : {}), ...(onWheel ? { onWheel } : {}) });
  return <div ref={ref} role="button" tabIndex={rest.tabIndex ?? (disabled ? -1 : 0)} aria-disabled={disabled ? 'true' : undefined} onClick={e => { if (!disabled) onPress?.(e); }} {...mapped} style={{ appearance: 'none', padding: 0, font: 'inherit', color: 'inherit', cursor: disabled ? 'default' : 'pointer', boxSizing: 'border-box', display: 'flex', flexDirection: 'column', minWidth: 0, ...css(resolved) }}>{children}</div>;
});
export const Image = ({ source, style, resizeMode, accessibilityLabel, ...rest }) => <img src={source?.uri} alt={accessibilityLabel || ''} draggable={false} {...domProps(rest)} style={{ display: 'block', objectFit: resizeMode || 'cover', ...css(style) }} />;
export const ScrollView = forwardRef(({ children, style, contentContainerStyle, horizontal, ...rest }, ref) => (
  <div ref={ref} {...domProps(rest)} style={{ display: 'flex', flexDirection: 'column', minWidth: 0, overflowX: horizontal ? 'auto' : 'hidden', overflowY: horizontal ? 'hidden' : 'auto', scrollbarWidth: 'none', ...css(style) }}>
    <div style={{ display: 'flex', flexDirection: horizontal ? 'row' : 'column', width: horizontal ? 'max-content' : undefined, ...css(contentContainerStyle) }}>{children}</div>
  </div>
));
export const Modal = ({ visible, children }) => visible ? <div data-r251-modal="true" style={{ position: 'fixed', inset: 0 }}>{children}</div> : null;
export const Icon = () => null;
export const Markdown = ({ children }) => <div>{children}</div>;
export const colors = {};
export const useRpc = contract => async input => {
  const name = contract?.name;
  (window.__R251_CALLS ||= []).push({ name, input });
  return await window.__r251Respond(name, input);
};
export const defineRpc = contract => contract;
export default {};
