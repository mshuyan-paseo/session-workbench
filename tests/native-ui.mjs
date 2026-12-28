import { build } from 'esbuild';
import { createServer } from 'node:http';
import { mkdir } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { launchHeadlessChromium } from './launch-chromium.mjs';
import { sanitizeError } from '../shared/sanitize.ts';
// 派单 135-B R1：真实主题 + WCAG 可读性自动断言（正文 ≥4.5:1、次要 ≥3:1，浅/深都跑）。
import { scanReadability, hexToRgb, lightTheme, darkTheme } from './host-theme.mjs';

// Real React lifecycle with a native host double. Verifies the public-contract
// native flow (streaming skip, message entry, attachment sync both ways,
// manager, manual fallback) plus the isolated private-surface selection menu:
// present -> “批注” item appears and a selected fragment creates an annotation
// through the official attachment sync; absent/broken -> silent degradation.
const host = `
import React, { createContext, forwardRef, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { AnnotationStore } from './shared/store.ts';
import { requirementViewOf } from './shared/requirements.ts';
// 派单 106-A：官方 <Markdown> 块级渲染替身（与浏览器 E2E 共用同一模块，纯文本逐字保真）。
import { renderMarkdownBlocks } from './tests/shared/markdown-blocks.jsx';
// 派单 135-B R1：真实 Paseo 浅/深主题令牌（出处见 host-theme.mjs PROVENANCE）。
import { lightTheme, darkTheme } from './tests/host-theme.mjs';
// 派单 158：共享 RN-web 样式展开与真实 Lucide SVG 图标。
import { flat, rnStyle, rnTextStyle, Icon } from './tests/shared/rn-test-primitives.jsx';
import { HostComposerPill } from './tests/shared/host-composer-pill.jsx';
export { Icon };

export const Platform = { OS: 'ios', Version: 'test' };
export const Dimensions = { get: () => ({ width: 390, height: 844 }), addEventListener: () => ({ remove() {} }) };
// v0.8.13: faithful RN Keyboard pub/sub double (old inert listener + inert KAV div hid the real iOS bug).
const nativeKeyboardListeners = new Map();
let nativeKeyboardVisible = false;
export const Keyboard = {
  addListener(name, handler) {
    let set = nativeKeyboardListeners.get(name);
    if (!set) { set = new Set(); nativeKeyboardListeners.set(name, set); }
    set.add(handler);
    return { remove() { set.delete(handler); } };
  },
  dismiss() {},
  isVisible() { return nativeKeyboardVisible; },
};
export function KeyboardAvoidingView() {
  throw new Error('KeyboardAvoidingView is not Paseo host keyboard avoidance and is unavailable to plugin UI');
}
window.nativeEmitKeyboard = (eventName, height) => {
  const screenHeight = Number(window.innerHeight) || 844;
  const rawHeight = Math.max(0, Number(height) || 0);
  const hiding = eventName === 'keyboardWillHide' || eventName === 'keyboardDidHide' || rawHeight === 0;
  nativeKeyboardVisible = !hiding;
  const event = { endCoordinates: { height: hiding ? 0 : rawHeight, width: Number(window.innerWidth) || 390, screenX: 0, screenY: hiding ? screenHeight : screenHeight - rawHeight } };
  for (const handler of Array.from(nativeKeyboardListeners.get(eventName) ?? [])) handler(event);
};
window.nativeSetKeyboardHeight = height => {
  const rawHeight = Math.max(0, Number(height) || 0);
  if (rawHeight > 0) {
    window.nativeEmitKeyboard('keyboardWillShow', rawHeight);
    window.nativeEmitKeyboard('keyboardDidShow', rawHeight);
  } else {
    window.nativeEmitKeyboard('keyboardWillHide', 0);
    window.nativeEmitKeyboard('keyboardDidHide', 0);
  }
};
const menuMode = new URLSearchParams(location.search).get('menu') ?? 'present';
export const View = forwardRef(function View({ children, style, ...rest }, ref) {
  return <div ref={ref} data-testid={rest.testID} style={{ boxSizing: 'border-box', display: 'flex', flexDirection: 'column', alignItems: 'stretch', flexShrink: 0, ...rnStyle(style) }} role={rest.accessibilityRole} aria-label={rest.accessibilityLabel}>{children}</div>;
});
export const Text = ({ children, style, accessibilityRole, accessibilityLabel, testID }) => <span data-testid={testID} style={rnTextStyle(style)} role={accessibilityRole} aria-label={accessibilityLabel}>{children}</span>;
export const Pressable = ({ children, style, onPress, disabled, accessibilityLabel, accessibilityRole, accessibilityState, testID }) => (
  <div data-testid={testID} role={accessibilityRole ?? 'button'} aria-label={accessibilityLabel} aria-disabled={disabled ? true : undefined} aria-checked={accessibilityState?.checked} aria-expanded={accessibilityState?.expanded} onClick={disabled ? undefined : onPress} style={{ boxSizing: 'border-box', display: 'flex', flexDirection: 'column', alignItems: 'stretch', flexShrink: 0, ...rnStyle(style) }}>{children}</div>
);
// R204: production ChatTimelineImage / QaImageLightbox use RN Image when available; real <img> keeps Edge checks honest.
export const Image = ({ source, style, resizeMode, accessibilityLabel, testID }) => (
  <img data-testid={testID} alt={accessibilityLabel} src={typeof source === 'string' ? source : source?.uri} style={{ ...rnStyle(style), objectFit: resizeMode === 'contain' ? 'contain' : resizeMode === 'cover' ? 'cover' : undefined }} />
);

// Markdown double: in 'present'/'broken' modes it exposes the private native
// selection surface (viewConfig + canonical + setNativeProps) on a fake fiber
// branch attached to the owning plugin View, exactly the shape the isolated
// injector probes. In 'absent' mode nothing private is exposed. In 'late' mode
// it appears only once the test sets window.__nativeSurfaceReady, i.e. on a
// later render than the one the plugin first synced on.
// 派单 106-A：内部升级为块级/换行渲染（renderMarkdownBlocks），但 attach 选区注入
// 钩子与 data-markdown="true" 包装完整保留——chat-annotations 私有选区测试零回归。
export const Markdown = ({ children }) => {
  const attach = node => {
    if (!node || menuMode === 'absent') return;
    if (menuMode === 'late' && !window.__nativeSurfaceReady) return;
    if (node.__r204Attached || node.__nativeProps) return;
    node.__r204Attached = true;
    const owner = node.parentElement;
    if (!owner) return;
    const baseProps = { markdown: String(children), contextMenuItems: [], onContextMenuItemPress: undefined };
    const canonical = {
      publicInstance: {
        setNativeProps(props) {
          if (menuMode === 'broken') throw new Error('native props rejected');
          node.__nativeProps = { ...(node.__nativeProps ?? {}), ...props };
        },
      },
      viewConfig: { validAttributes: { contextMenuItems: true, onContextMenuItemPress: true } },
      currentProps: baseProps,
    };
    // R204: real native Fabric exposes one host fiber per Markdown view under the message subtree.
    // This DOM double keeps a linked list of host fibers on the nearest plugin message root view so
    // nested/multiple Markdown segments in one rich message are all discoverable by attachSelectionMenu.
    let rootEl = owner;
    while (rootEl.parentElement && !rootEl.parentElement.hasAttribute('data-native-message-id')) rootEl = rootEl.parentElement;
    let state = rootEl.__nativeProbeState;
    if (!state) {
      const probe = { return: null, child: null, stateNode: {} };
      const root = { stateNode: {} }; root.stateNode.current = root;
      probe.return = root;
      state = rootEl.__nativeProbeState = { probe, lastHost: null };
      rootEl.__internalInstanceHandle = probe;
    }
    const hostFiber = { memoizedProps: baseProps, stateNode: { canonical }, child: null, sibling: null, return: state.probe };
    if (state.lastHost) state.lastHost.sibling = hostFiber;
    else state.probe.child = hostFiber;
    state.lastHost = hostFiber;
    node.__canonical = canonical;
  };
  return <div ref={attach} data-markdown="true" style={{ color: theme.colors.foreground }}>{renderMarkdownBlocks(children)}</div>;
};
// ---- 派单 83：忠实还原 Paseo v0.22.1 MenuSheetCanvasBody 双态测高（menu-surface.tsx:560-935）----
// 关键契约（主控已核验上游真实源码，无推测）：
//  · hasScrollView = scrollCount > 0（ScrollView 挂载经 registerScroll 计数）；
//  · 先在 height=maxHeight(0.8*windowHeight-keyboardHeight) + MenuPage(raw="fill") 下测 bodyHeight/contentEndY；
//  · resolveSheetCanvasScrollContentHeight：bodyTruncated = contentEndY>0 && bodyHeight-contentEndY>1，
//    measuring 时 intrinsic=bodyTruncated 并锁存 intrinsicScrollHeight；非 measuring 沿用锁存值；
//  · useIntrinsicMeasure = !hasScrollView || intrinsicScrollMode → 包层 rawStaticMeasure{flexShrink:0}（无界自动测高）
//    + MenuPage(raw=true)；否则 rawSheetBodyFilled{flex:1,minHeight:0} + MenuPage(raw="fill")；
//  · 外层 rawSheetScrollFrame{minHeight:0,overflow:'hidden'} 裁切在 maxHeight；
//  · getScrollStyleSizing：flexible = flex>0 || flexGrow>0（flexGrow:0 → flexible:false，iOS 仅弹性回弹）；
//  · 动态贴合高度 Math.min(maxHeight, resolved.height)。
const ScrollRegisterContext = createContext(null);
// menu-sheet-layout.ts:8-36 逐字端口。
function resolveSheetCanvasScrollContentHeight(input) {
  const hostChrome = Math.max(0, input.frameHeight - input.bodyHeight);
  const bodyTruncated = input.contentEndY > 0 && input.bodyHeight - input.contentEndY > 1;
  const intrinsic = input.measuring ? bodyTruncated : input.intrinsicScrollHeight;
  if (intrinsic) {
    return { height: hostChrome + Math.max(0, input.contentEndY), intrinsicScrollHeight: true };
  }
  const nonScrollHeight = Math.max(0, input.frameHeight - input.scrollLayoutHeight);
  return { height: nonScrollHeight + Math.max(0, input.scrollContentHeight), intrinsicScrollHeight: false };
}
// bottom-sheet-scope.tsx:65-71 getScrollStyleSizing。
function getScrollStyleSizing(style) {
  const s = rnStyle(style);
  const flexible = (typeof s.flex === 'number' && s.flex > 0) || (typeof s.flexGrow === 'number' && s.flexGrow > 0);
  return { flexible, key: flexible + ':' + (s.height ?? '') + ':' + (s.maxHeight ?? '') };
}
export const ScrollView = ({ children, style, contentContainerStyle, testID, horizontal }) => {
  const scope = useContext(ScrollRegisterContext);
  const ref = useRef(null);
  const contentRef = useRef(null);
  const sizing = getScrollStyleSizing(style);
  useEffect(() => {
    if (!scope || horizontal) return undefined;
    return scope.register(ref, contentRef);
  }, [scope, horizontal]);
  useEffect(() => {
    if (!scope || horizontal) return;
    scope.reportStyleSizing(sizing);
  }, [scope, horizontal, sizing.key]);
  return <div ref={ref} data-scrollview="true" data-testid={testID} style={{ boxSizing: 'border-box', display: 'flex', flexDirection: 'column', flexGrow: 1, flexShrink: 1, overflowY: 'auto', ...rnStyle(style) }}>
    <div ref={contentRef} data-scroll-content="true" style={{ boxSizing: 'border-box', display: 'flex', flexDirection: 'column', flexShrink: 0, ...rnStyle(contentContainerStyle) }}>{children}</div>
  </div>;
};
export function BottomSheetScope({ children, windowHeight = 800 }) {
  useRevision(); // 派单 135-B R1：主题切换时底抽屉重渲染（背景随主题）。
  const scrollCountRef = useRef(0);
  // 派单 86：ScrollView 挂载/卸载累计计数探针——原地编辑切态必须零卸载/零重挂载（mount===1 && unmount===0）。
  const scrollMountCountRef = useRef(0);
  const scrollUnmountCountRef = useRef(0);
  const [scrollCount, setScrollCount] = useState(0);
  const [intrinsicScrollMode, setIntrinsicScrollMode] = useState(false);
  const [keyboardHeight, setKeyboardHeight] = useState(0);
  const [committedHeight, setCommittedHeight] = useState(null);
  const metricsRef = useRef({ frameHeight: null, bodyHeight: null, contentEndY: null, scrollLayoutHeight: null, scrollContentHeight: null, intrinsicScrollHeight: false, measuring: false, flexible: false, sizingKey: null, resolvedHeight: null });
  const epochRef = useRef(0);
  const frameRef = useRef(null);
  const bodyRef = useRef(null);
  const markerRef = useRef(null);
  const scrollRef = useRef(null);
  const scrollContentRef = useRef(null);
  const rafRef = useRef(0);
  const maxHeightRef = useRef(0);
  const maxHeight = Math.max(0, 0.8 * windowHeight - keyboardHeight);
  maxHeightRef.current = maxHeight;
  const hasScrollView = scrollCount > 0;
  const useIntrinsicMeasure = !hasScrollView || intrinsicScrollMode;

  const commit = () => {
    const m = metricsRef.current;
    const frame = frameRef.current, body = bodyRef.current, marker = markerRef.current, scroll = scrollRef.current;
    if (frame) m.frameHeight = frame.getBoundingClientRect().height;
    if (body) m.bodyHeight = body.getBoundingClientRect().height;
    if (body && marker) m.contentEndY = marker.getBoundingClientRect().top - body.getBoundingClientRect().top;
    if (scroll) m.scrollLayoutHeight = scroll.getBoundingClientRect().height;
    // RN onContentSizeChange 上报内容容器真实高度（而非 scrollHeight=max(内容,视口)）；短内容才能动态贴合。
    const contentEl = scrollContentRef.current;
    if (contentEl) m.scrollContentHeight = contentEl.getBoundingClientRect().height;
    else if (scroll) m.scrollContentHeight = scroll.scrollHeight;
    if (scrollCountRef.current === 0) {
      m.intrinsicScrollHeight = false; m.measuring = false; m.resolvedHeight = null;
      setIntrinsicScrollMode(false); setCommittedHeight(null);
      return;
    }
    if (m.frameHeight == null || m.bodyHeight == null || m.contentEndY == null || m.scrollLayoutHeight == null || m.scrollContentHeight == null) return;
    const wasMeasuring = m.measuring;
    const resolved = resolveSheetCanvasScrollContentHeight({ frameHeight: m.frameHeight, bodyHeight: m.bodyHeight, contentEndY: m.contentEndY, scrollLayoutHeight: m.scrollLayoutHeight, scrollContentHeight: m.scrollContentHeight, intrinsicScrollHeight: m.intrinsicScrollHeight, measuring: m.measuring });
    if (wasMeasuring) m.measuring = false;
    m.intrinsicScrollHeight = resolved.intrinsicScrollHeight;
    m.resolvedHeight = resolved.height;
    setIntrinsicScrollMode(resolved.intrinsicScrollHeight);
    const target = Math.min(maxHeightRef.current, resolved.height);
    setCommittedHeight(prev => (prev == null || Math.abs(prev - target) > 0.5) ? target : prev);
  };
  const commitRef = useRef(commit);
  commitRef.current = commit;
  const scheduleTick = () => {
    if (rafRef.current) return;
    rafRef.current = requestAnimationFrame(() => { rafRef.current = 0; commitRef.current(); });
  };
  const scheduleRef = useRef(scheduleTick);
  scheduleRef.current = scheduleTick;

  const scope = useMemo(() => ({
    register(elRef, contentElRef) {
      scrollRef.current = elRef.current; scrollContentRef.current = contentElRef.current;
      scrollMountCountRef.current += 1;
      scrollCountRef.current += 1;
      if (scrollCountRef.current === 1) {
        epochRef.current += 1;
        metricsRef.current.intrinsicScrollHeight = false;
        metricsRef.current.measuring = true;
        setIntrinsicScrollMode(false);
        setCommittedHeight(null);
      }
      setScrollCount(scrollCountRef.current);
      scheduleRef.current();
      return () => {
        scrollUnmountCountRef.current += 1;
        scrollCountRef.current = Math.max(0, scrollCountRef.current - 1);
        if (scrollCountRef.current === 0) {
          epochRef.current += 1;
          metricsRef.current.intrinsicScrollHeight = false;
          metricsRef.current.measuring = false;
          setIntrinsicScrollMode(false);
          setCommittedHeight(null);
          scrollRef.current = null; scrollContentRef.current = null;
        }
        setScrollCount(scrollCountRef.current);
        scheduleRef.current();
      };
    },
    reportStyleSizing(sizing) {
      const m = metricsRef.current;
      m.flexible = sizing.flexible;
      if (m.sizingKey != null && m.sizingKey !== sizing.key && scrollCountRef.current > 0) {
        epochRef.current += 1;
        m.intrinsicScrollHeight = false; m.measuring = true;
        setIntrinsicScrollMode(false); setCommittedHeight(null);
        scheduleRef.current();
      }
      m.sizingKey = sizing.key;
    },
  }), []);

  // 每次渲染后安全网测高 + ResizeObserver 捕获内容/布局变化（goal 文本更新、键盘升降）。
  useEffect(() => { scheduleRef.current(); });
  useEffect(() => {
    const nodes = [frameRef.current, bodyRef.current, markerRef.current, scrollRef.current, scrollContentRef.current].filter(Boolean);
    if (!nodes.length || typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver(() => scheduleRef.current());
    nodes.forEach(node => ro.observe(node));
    return () => ro.disconnect();
  }, [scrollCount, committedHeight, intrinsicScrollMode, keyboardHeight]);
  useEffect(() => () => { if (rafRef.current) cancelAnimationFrame(rafRef.current); }, []);

  window.__sheetState = () => ({ scrollCount, hasScrollView, mode: hasScrollView ? 'scroll' : 'static' });
  window.__sheetMetrics = () => ({
    hasScrollView, intrinsicScrollHeight: metricsRef.current.intrinsicScrollHeight, useIntrinsicMeasure,
    flexible: metricsRef.current.flexible, bodyHeight: metricsRef.current.bodyHeight, contentEndY: metricsRef.current.contentEndY,
    scrollLayoutHeight: metricsRef.current.scrollLayoutHeight, scrollContentHeight: metricsRef.current.scrollContentHeight,
    resolvedHeight: metricsRef.current.resolvedHeight, measuring: metricsRef.current.measuring,
    maxHeight, keyboardHeight, frameHeight: committedHeight, scrollCount,
    scrollMountCount: scrollMountCountRef.current, scrollUnmountCount: scrollUnmountCountRef.current,
  });
  window.nativeSetSheetKeyboardHeight = px => setKeyboardHeight(px);

  const col = { boxSizing: 'border-box', display: 'flex', flexDirection: 'column' };
  const frameStyle = hasScrollView
    ? { ...col, backgroundColor: theme.colors.surface1, minHeight: 0, overflow: 'hidden', maxHeight, height: metricsRef.current.measuring ? maxHeight : (committedHeight ?? maxHeight) }
    : { ...col, backgroundColor: theme.colors.surface1, flexShrink: 1, minHeight: 0, maxHeight };
  const insetStyle = hasScrollView ? { ...col, flex: 1, minHeight: 0 } : { ...col, flexShrink: 1, minHeight: 0 };
  const bodyStyle = hasScrollView ? { ...col, flex: 1, minHeight: 0 } : { ...col, flexShrink: 1, minHeight: 0, overflow: 'hidden' };
  const staticMeasureStyle = useIntrinsicMeasure ? { ...col, flexShrink: 0 } : { ...col, flex: 1, minHeight: 0 };
  const pageStyle = useIntrinsicMeasure ? { ...col, flexGrow: 1, flexShrink: 1, minHeight: 0 } : { ...col, flex: 1, minHeight: 0 };
  return <ScrollRegisterContext.Provider value={scope}>
    <div ref={frameRef} data-bottom-sheet="true" data-sheet-mode={hasScrollView ? 'scroll' : 'static'} data-sheet-intrinsic={useIntrinsicMeasure ? 'true' : 'false'} style={frameStyle}>
      <div data-sheet-inset="true" style={insetStyle}>
        <div ref={bodyRef} data-sheet-body="true" style={bodyStyle}>
          <div data-sheet-static-measure="true" style={staticMeasureStyle}>
            <div data-menu-page="true" style={pageStyle}>
              {children}
              <div ref={markerRef} data-raw-end-marker="true" style={{ height: 0, flexShrink: 0 }} />
            </div>
          </div>
        </div>
      </div>
    </div>
  </ScrollRegisterContext.Provider>;
}
export const Modal = ({ open, visible, title, children, onRequestClose }) => {
  const shown = open !== undefined ? open : visible === true;
  return shown ? createPortal(<div role="dialog" aria-modal="true" aria-label={title} data-testid="native-modal" onClick={event => { if (event.target === event.currentTarget && typeof onRequestClose === 'function') onRequestClose(); }}>{children}</div>, document.body) : null;
};
Modal.Content = ({ children }) => <div>{children}</div>;
export const TextInput = ({ accessibilityLabel, defaultValue, value, onChangeText, placeholder, editable, style, multiline, scrollEnabled }) => {
  const ref = useRef(null);
  const s = rnStyle(style);
  // 派单 86 原生保真：RN multiline TextInput scrollEnabled={false}（BottomSheetTextInput/UITextView）
  // 按多行内容自然撑高、无内部滚动、无硬 maxHeight；滚动全部交由外层唯一 ScrollView。
  // 替身用 scrollHeight 模拟 UITextView 内在撑高（短目标紧凑贴合 minHeight，长目标自然展开）。
  const autoGrow = multiline === true && scrollEnabled === false;
  useEffect(() => {
    const el = ref.current;
    if (!el || !autoGrow) return;
    el.style.height = 'auto';
    el.style.height = Math.max(el.scrollHeight, typeof s.minHeight === 'number' ? s.minHeight : 0) + 'px';
  });
  return (
    <textarea ref={ref} aria-label={accessibilityLabel} placeholder={placeholder} disabled={editable === false}
      style={{ boxSizing: 'border-box', ...s, ...(autoGrow ? { overflowY: 'hidden', resize: 'none' } : {}) }}
      {...(value !== undefined ? { value } : { defaultValue })}
      onChange={event => onChangeText(event.target.value)} />
  );
};
const toastErrors = window.__toastErrors = [], toasts = window.__toasts = [];
export const useToast = () => ({
  show(message, options) { toasts.push({ message, variant: options?.variant }); },
  error(message) { toastErrors.push(message); },
});
export const copyText = async () => {};
// 派单 221（R80）：原生 UI 夹具同样改用真实宿主机 0.22.4 Pill 规格替身（此前为无尺寸/无图标裸 button）。
export const ComposerPill = props => <HostComposerPill {...props} theme={theme} />;
export const defineRpc = contract => contract;
export const defineSubscription = contract => contract;
export const PluginAttachmentSearchPayloadSchema = { safeParse: value => ({ success: true, data: value }) };

// ---- composer double with official attachment semantics ----
const PLUGIN_ID = 'chat-annotations';
const composerStates = new Map();
const listeners = new Set(); let revision = 0;
const emit = () => { revision++; listeners.forEach(listener => listener()); };
const useRevision = () => useSyncExternalStore(listener => { listeners.add(listener); return () => listeners.delete(listener); }, () => revision);
function composerState(agentId) {
  let state = composerStates.get(agentId);
  if (!state) { state = { attachments: [] }; composerStates.set(agentId, state); }
  return state;
}
export function composerFor(agentId) {
  const state = composerState(agentId);
  return {
    context: 'agent', prompt: '',
    get attachments() { return state.attachments.filter(a => a.pluginId === PLUGIN_ID).map(a => ({ sourceId: a.sourceId, item: a.item })); },
    addAttachment({ sourceId, item }) {
      if (state.attachments.some(a => a.pluginId === PLUGIN_ID && a.sourceId === sourceId && a.item.id === item.id)) return;
      state.attachments = [...state.attachments, { kind: 'plugin_resource', pluginId: PLUGIN_ID, sourceId, item }];
      emit();
    },
    removeAttachment({ sourceId, itemId }) {
      state.attachments = state.attachments.filter(a => !(a.pluginId === PLUGIN_ID && a.sourceId === sourceId && a.item.id === itemId));
      emit();
    },
  };
}
export const useComposers = selector => { useRevision(); return [composerFor(selector.agentId ?? 'a1')]; };
// A realistic multi-host / multi-session catalogue: the manual screen must pick
// only this host's live foreground conversations, never another host's agent or
// a background helper session.
const nativeAgents = [
  { hostId: 's1', id: 'a1', workspaceId: 'w1', status: 'running', background: false, lastActivityAt: 20, metadata: {} },
  { hostId: 's1', id: 'a3', workspaceId: 'w1', status: 'running', background: false, lastActivityAt: 10, metadata: {} },
  { hostId: 's1', id: 'bg1', workspaceId: 'w1', status: 'running', background: true, lastActivityAt: 30, metadata: {} },
  { hostId: 's1', id: 'closed1', workspaceId: 'w1', status: 'closed', background: false, lastActivityAt: 40, metadata: {} },
  { hostId: 's2', id: 'a2', workspaceId: 'w2', status: 'running', background: false, lastActivityAt: 50, metadata: {} },
];
const agentRef = agent => ({ kind: 'agent', key: '["' + agent.hostId + '","' + agent.id + '"]', hostId: agent.hostId, id: agent.id });
export function useAgents(query = {}) {
  useRevision();
  let list = query.hosts ? nativeAgents.filter(agent => query.hosts.includes(agent.hostId)) : nativeAgents.slice();
  if (query.where) list = list.filter(query.where);
  if (typeof query.orderBy === 'string') list = [...list].sort((left, right) => left[query.orderBy] - right[query.orderBy]);
  return list.map(agentRef);
}
export const useAgent = (reference, selector) => {
  useRevision();
  const id = typeof reference === 'string' ? reference : reference.id;
  const agent = nativeAgents.find(candidate => candidate.id === id) ?? { workspaceId: 'w1' };
  return selector ? selector(agent) : agent;
};
// ---- 派单 79：代理 metadata 写入广播 + 目标控制 RPC 替身（忠实 server/goal/engine 语义）----
window.nativeSetAgentMetadata = (agentId, patch) => {
  const agent = nativeAgents.find(candidate => candidate.id === agentId);
  if (!agent) throw new Error('unknown agent ' + agentId);
  agent.metadata = { ...agent.metadata, ...patch };
  emit();
};
window.nativeRemoveAgentMetadataKeys = (agentId, keys) => {
  const agent = nativeAgents.find(candidate => candidate.id === agentId);
  if (!agent) return;
  const next = { ...agent.metadata };
  for (const key of keys) delete next[key];
  agent.metadata = next;
  emit();
};
const NATIVE_GOAL_KEY = 'session-workbench-goal';
window.nativeGoalCalls = [];
let nativeGoalFailure = null;
window.nativeFailNextGoalRpc = (message, opts) => { nativeGoalFailure = { message, clearGoal: !!(opts && opts.clearGoal) }; };
function nativeGoalDoc(agentId) {
  const agent = nativeAgents.find(candidate => candidate.id === agentId);
  return (agent && agent.metadata[NATIVE_GOAL_KEY]) || null;
}
window.nativeGoalDoc = nativeGoalDoc;
window.nativeSeedGoal = (agentId, text, patch) => {
  const now = Date.now();
  const doc = {
    version: 1, agentId, active: true, status: 'active', text, revision: 1,
    createdAt: now, updatedAt: now, archivedAt: null,
    lastActiveProvider: 'claude', lastActiveModel: 'qwen4-max', nativeGoalProvider: null,
    continuationCount: 2, lastContinuedTurnId: null, maxContinuations: 30, origin: 'user',
    ...(patch || {}),
  };
  window.nativeSetAgentMetadata(agentId, { [NATIVE_GOAL_KEY]: doc });
  return doc;
};
window.nativeRemoveGoal = agentId => window.nativeRemoveAgentMetadataKeys(agentId, [NATIVE_GOAL_KEY]);
function nativeGoalRpc(input) {
  window.nativeGoalCalls.push({ ...input });
  if (nativeGoalFailure) {
    const failure = nativeGoalFailure;
    nativeGoalFailure = null;
    if (failure.clearGoal) {
      // SW-03：忠实模拟真实 closeGoal（engine.ts:441-460）——持久化 active:false/status:"deleted"/loop:undefined，绝不删除 metadata 键。
      const current = nativeGoalDoc(input.agentId);
      if (current) window.nativeSetAgentMetadata(input.agentId, { [NATIVE_GOAL_KEY]: { ...current, active: false, status: 'deleted', loop: undefined, updatedAt: Date.now() } });
    }
    return Promise.reject(new Error(failure.message));
  }
  const agentId = input.agentId;
  const existing = nativeGoalDoc(agentId);
  const now = Date.now();
  const write = doc => window.nativeSetAgentMetadata(agentId, { [NATIVE_GOAL_KEY]: doc });
  if (input.action === 'get') return Promise.resolve({ goal: existing });
  if (input.action === 'set') {
    // R109（240-Q r2）：对齐 engine.buildActiveGoalDoc / clearExecutionFacts——
    // 仅仍活跃可见（active === true && archivedAt === null，即 goalVisible）的旧目标沿用旧 createdAt 与旧文档基底；
    // completed/deleted/cancelled 或已归档旧目标从 newGoalDoc 同形 fresh 文档开始：
    // 仅 revision = (existing?.revision ?? 0) + 1、createdAt = now，绝不继承 paused/obstruction/retryPlan/
    // failureStreak/lastSwitchId/switchRelay/remoteWait/waitingLocal/requirementWake 等旧执行事实。
    // 替身快照无 provider/model：活跃替换沿用旧 lastActiveProvider；全新目标从 null 开始，lastActiveModel 恒为 null。
    const activeExisting = existing && existing.active === true && existing.archivedAt === null ? existing : null;
    const base = activeExisting
      ? { ...activeExisting }
      : {
          version: 1, agentId, active: true, status: 'active', text: input.text,
          revision: 1, createdAt: now, updatedAt: now, archivedAt: null,
          lastActiveProvider: null, lastActiveModel: null, nativeGoalProvider: null,
          continuationCount: 0, lastContinuedTurnId: null, origin: 'user',
        };
    // 对齐 engine.clearExecutionFacts(resetProgress/clearSuspension/clearWaiting/clearRequirementWake)
    // 与 buildActiveGoalDoc 的显式覆盖：旧执行/暂停/阻碍/重试/换号/等待/自动回合/守卫/旧基线一律清空；
    // fresh 基底不含这些字段，仅活跃旧目标可能带有，需逐项删除（生产 stripUndefinedDeep 后为无键）。
    for (const key of [
      'loop', 'retryPlan', 'failureStreak', 'recentContinuations', 'continuationIntent',
      'awaitingAutoTurn', 'autoTurn', 'resumeRequestedAt', 'continuedTurnIds',
      'paused', 'obstruction', 'remoteWait', 'waitingLocal', 'requirementWake',
      'lastTurn', 'baselineTurnId', 'baselineAt', 'rationale', 'triggerMessageId', 'history',
    ]) delete base[key];
    // 活跃旧目标保留其非执行元数据（如 legacy maxContinuations、lastSwitchId/switchRelay）；fresh 目标不含这些旧字段。
    // revision 单调递增（不回退 1）、noProgressCount 归零与 buildActiveGoalDoc 输出一致。
    const doc = {
      ...base,
      text: input.text, active: true, status: 'active', archivedAt: null,
      revision: (existing?.revision ?? 0) + 1,
      createdAt: activeExisting ? activeExisting.createdAt : now, updatedAt: now,
      continuationCount: 0, noProgressCount: 0, lastContinuedTurnId: null, nativeGoalProvider: null,
      origin: 'user', rationale: undefined, triggerMessageId: undefined, history: undefined,
      lastActiveProvider: activeExisting ? (activeExisting.lastActiveProvider ?? null) : null,
      lastActiveModel: null,
    };
    write(doc);
    return Promise.resolve({ goal: doc });
  }
  if (input.action === 'update') {
    // SW-03（修订派单 89-B）：对齐 engine.control update——拒绝不存在与非生效/已归档文档（防止旧计数/旧来源复活）；
    // 历史条目写新正文、changeNote trim 后空值回退默认文案、保留最近 20 条。
    if (!existing) return Promise.reject(new Error('会话 ' + agentId + ' 没有会话目标，无法编辑'));
    if (!existing.active || existing.archivedAt !== null) return Promise.reject(new Error('会话 ' + agentId + ' 没有生效的会话目标，无法编辑（已删除/已完成/已取消或已归档的目标不能复活）'));
    const history = [...(existing.history || []), { text: input.text, changeNote: input.changeNote?.trim() || '用户手动编辑目标', source: 'user', at: now }].slice(-20);
    const doc = { ...existing, text: input.text, revision: existing.revision + 1, active: true, status: 'active', archivedAt: null, updatedAt: now, history };
    write(doc);
    return Promise.resolve({ goal: doc });
  }
  if (input.action === 'delete' || input.action === 'complete' || input.action === 'cancel') {
    if (!existing) return Promise.resolve({ goal: null });
    const status = input.action === 'delete' ? 'deleted' : input.action === 'complete' ? 'completed' : 'cancelled';
    const doc = { ...existing, active: false, status, loop: undefined, updatedAt: now };
    write(doc);
    return Promise.resolve({ goal: doc });
  }
  if (input.action === 'pause') {
    if (!existing || !existing.active) return Promise.reject(new Error('会话没有生效目标，无法暂停'));
    const doc = { ...existing, updatedAt: now, loop: { state: 'stalled', reason: 'user_paused', since: now, attempts: 0, lastTurnId: (existing.loop && existing.loop.lastTurnId) || null } };
    write(doc);
    return Promise.resolve({ goal: doc });
  }
  if (input.action === 'resume') {
    if (!existing || !existing.active) return Promise.reject(new Error('会话没有生效目标，无法恢复'));
    const doc = {
      ...existing, active: true, status: 'active', archivedAt: null, updatedAt: now,
      continuationCount: existing.loop && existing.loop.reason === 'max_continuations' ? 0 : existing.continuationCount,
      loop: { state: 'resuming', reason: null, since: now, attempts: 0, lastTurnId: (existing.loop && existing.loop.lastTurnId) || null },
    };
    write(doc);
    return Promise.resolve({ goal: doc });
  }
  return Promise.reject(new Error('unexpected goal action ' + input.action));
}
// ---- 派单 83：需求控制 RPC 替身（忠实 shared/requirements requirementViewOf + server set_status/clear_closed 语义）----
const NATIVE_REQ_KEY = 'session-workbench-requirements';
window.nativeRequirementCalls = [];
function nativeReqDoc(agentId) {
  const agent = nativeAgents.find(candidate => candidate.id === agentId);
  return (agent && agent.metadata[NATIVE_REQ_KEY]) || null;
}
window.nativeSeedRequirements = (agentId, items) => {
  const now = Date.now();
  const doc = {
    version: 1, agentId, nextSeq: items.length + 1, archivedAt: null, updatedAt: now,
    items: items.map((item, index) => ({
      id: 'R' + (index + 1), title: item.title, detail: item.detail ?? '', status: item.status ?? 'pending',
      revision: 1,
      ...(item.latestNote !== undefined ? { latestNote: item.latestNote } : {}),
      ...(item.doneWhen !== undefined ? { doneWhen: item.doneWhen } : {}),
      ...(item.size !== undefined ? { size: item.size } : {}),
      ...(item.remaining !== undefined ? { remaining: item.remaining } : {}),
      ...(item.blockedBy !== undefined ? { blockedBy: item.blockedBy } : {}),
      ...(item.userPriority !== undefined ? { userPriority: item.userPriority } : {}),
      ...(item.userPriorityReason !== undefined ? { userPriorityReason: item.userPriorityReason } : {}),
      ...(item.area !== undefined ? { area: item.area } : {}),
      ...(item.batch !== undefined ? { batch: item.batch } : {}),
      ...(item.mergedInto !== undefined ? { mergedInto: item.mergedInto } : {}),
      ...(item.mergedFromStatus !== undefined ? { mergedFromStatus: item.mergedFromStatus } : {}),
      ...(item.staleTurns !== undefined ? { staleTurns: item.staleTurns } : {}),
      createdAt: now, updatedAt: now,
    })),
  };
  window.nativeSetAgentMetadata(agentId, { [NATIVE_REQ_KEY]: doc });
  return doc;
};
window.nativeRemoveRequirements = agentId => window.nativeRemoveAgentMetadataKeys(agentId, [NATIVE_REQ_KEY]);
function nativeRequirementRpc(input) {
  window.nativeRequirementCalls.push({ ...input });
  const agentId = input.agentId;
  const doc = nativeReqDoc(agentId);
  if (input.action === 'get' || input.action === 'refresh') return Promise.resolve(requirementViewOf(doc));
  const now = Date.now();
  if (input.action === 'clear_closed') {
    // 派单 89-B：对齐 service.clearClosed（service.ts:88-98）——无文档/已归档/空清单幂等返回隐藏视图，无可清理项零写入。
    if (!doc || doc.archivedAt !== null || doc.items.length === 0) return Promise.resolve(requirementViewOf(doc));
    // 派单169 追加一：已并入项（cancelled+mergedInto）是目标可查来源，clear_closed 保留。
    const items = doc.items.filter(item => (item.status !== 'done' && item.status !== 'cancelled') || (typeof item.mergedInto === 'string' && item.mergedInto.trim().length > 0));
    if (items.length === doc.items.length) return Promise.resolve(requirementViewOf(doc));
    const next = { ...doc, items, updatedAt: now };
    window.nativeSetAgentMetadata(agentId, { [NATIVE_REQ_KEY]: next });
    return Promise.resolve(requirementViewOf(next));
  }
  if (input.action === 'set_status') {
    // 派单 89-B（R3-G4-01）：对齐 service.setStatus（service.ts:106-132）——
    // 无文档/已归档拒绝、未知编号列出有效编号、同状态幂等不递增 revision、写入固定 latestNote。
    if (!doc || doc.archivedAt !== null) return Promise.reject(new Error('会话 ' + agentId + ' 的需求清单不存在或已归档，无法修改需求状态'));
    const target = doc.items.find(item => item.id === input.itemId);
    if (!target) {
      const validIds = doc.items.map(item => item.id);
      return Promise.reject(new Error('需求编号 ' + input.itemId + ' 不存在，无法修改状态。当前有效编号：' + (validIds.length ? validIds.join(', ') : '（无）')));
    }
    if (target.status === input.status) return Promise.resolve(requirementViewOf(doc));
    if (typeof target.mergedInto === 'string' && target.mergedInto.trim().length > 0) {
      return Promise.reject(new Error('需求 ' + input.itemId + ' 已并入 ' + target.mergedInto + '，不可直接修改；如需改动请先拆回（清空 mergedInto 恢复原状态）'));
    }
    // 派单 169（R66）：对齐 service.setStatus——关闭后被等需求从其他条目 blockedBy 自动移除并记历史，不改等待者状态。
    const closedLabel = input.status === 'done' ? '已完成' : '已取消';
    const items = doc.items.map(item => {
      if (item.id === input.itemId) return { ...item, status: input.status, latestNote: input.status === 'done' ? '用户手动标记完成' : '用户手动取消', revision: item.revision + 1, updatedAt: now };
      if (typeof item.mergedInto === 'string' && item.mergedInto.trim().length > 0) return { ...item };
      if (!Array.isArray(item.blockedBy) || !item.blockedBy.some(dep => dep.id === input.itemId)) return { ...item };
      const kept = item.blockedBy.filter(dep => dep.id !== input.itemId);
      const nextItem = { ...item };
      if (kept.length > 0) nextItem.blockedBy = kept; else delete nextItem.blockedBy;
      const canStart = item.status === 'pending' || item.status === 'in_progress';
      nextItem.latestNote = kept.length === 0
        ? '依赖已解除：' + input.itemId + '（' + closedLabel + '）已关闭，已自动移除 blockedBy。' + (canStart ? '现在可以开工。' : '')
        : '依赖部分解除：' + input.itemId + '（' + closedLabel + '）已关闭，已自动移除对应 blockedBy，仍等待 ' + kept.map(dep => dep.id).join('、') + '。';
      nextItem.revision = item.revision + 1;
      nextItem.updatedAt = now;
      return nextItem;
    });
    const next = { ...doc, items, updatedAt: now };
    window.nativeSetAgentMetadata(agentId, { [NATIVE_REQ_KEY]: next });
    return Promise.resolve(requirementViewOf(next));
  }
  return Promise.reject(new Error('unexpected requirement action ' + input.action));
}
// 派单 89-B（R3-G4-01）：RPC 直调助手——契约保真回归用例直接驱动替身（与面板 useRpc 同一入口）。
window.nativeCallGoalRpc = nativeGoalRpc;
window.nativeCallRequirementRpc = nativeRequirementRpc;
window.nativeRequirementDoc = nativeReqDoc;
// R204: position-only main-chat image RPC double. Production client sends only {agentId,messageId,occurrence}.
const nativeChatImages = new Map();
window.nativeChatImageCalls = [];
window.nativeSeedChatImage = (messageId, occurrence, response, agentId = 'a1') => {
  nativeChatImages.set(agentId + '|' + messageId + '|' + occurrence, response);
};
window.nativeResetChatImages = () => { nativeChatImages.clear(); window.nativeChatImageCalls = []; };
async function nativeChatImageRpc(input) {
  window.nativeChatImageCalls.push(JSON.parse(JSON.stringify(input)));
  return nativeChatImages.get(input?.agentId + '|' + input?.messageId + '|' + input?.occurrence) ?? { ok: false, code: 'NOT_FOUND' };
}
// 统一入口的目标/需求面板经 useRpc 调宿主（派单 79 起原生夹具真实挂载目标面板，派单 83 起需求面板同型）。
export const useRpc = contract => async input => {
  if (contract.name === 'session-workbench.goal.control') return nativeGoalRpc(input);
  if (contract.name === 'requirement-checklist.control') return nativeRequirementRpc(input);
  if (contract.name === 'session-workbench.chat.timeline.image.read') return nativeChatImageRpc(input);
  return client.rpc(contract, input);
};

// ---- R193 settings doubles (default off; native drawer handled by production platform gate) ----
export function defineSettings(definition) { return definition; }
export function useSettings(definition) {
  const values = definition?.schema ? definition.schema.parse({}) : {};
  return { status: 'ready', values, revision: 'native-test', saving: false, saveError: null, save: async () => true, reset: async () => true, reload: async () => {} };
}
export function Toggle({ title, value, onValueChange, testID }) {
  return { type: 'Toggle', props: { title, value, onValueChange, testID } };
}
// R193 返工#1 MF-02：设置开关真实契约 SettingsSwitch（label/hint/value/onValueChange(boolean)）。
export function SettingsSection({ title, info, children, testID }) {
  return { type: 'SettingsSection', props: { title, info, children, testID } };
}
export function SettingsSwitch({ label, hint, value, onValueChange, disabled, testID }) {
  return { type: 'SettingsSwitch', props: { label, hint, value, onValueChange, disabled, testID } };
}

// ---- mobile storage RPC + watch double ----
const EMPTY_RAW = JSON.stringify({ version: 2, notes: [], batchIds: {}, attachmentRevisions: {} });
let raw = null;
const store = new AnnotationStore({ read: () => raw, write: value => { raw = value; } });
const scope = { serverId: 's1', workspaceId: 'w1', agentId: 'a1' };
const epoch = 'native-test-epoch';
let seq = 0;
const watchers = new Set();
const snapshot = () => ({ raw: raw ?? EMPTY_RAW, epoch, seq });
function applyOp(request) {
  const previous = raw;
  if (request.op === 'add') store.add(scope, request.anchor, request.question);
  if (request.op === 'update') store.update(scope, request.id, request.revision, request.question);
  if (request.op === 'remove') store.remove(scope, request.id, request.revision);
  if (request.op === 'clear') store.clear(scope);
  if (raw !== previous) { seq++; const next = snapshot(); for (const watcher of [...watchers]) watcher(next); }
  return snapshot();
}
// Another device writing through the same host: the change arrives purely as a push.
window.nativeRemoteOp = request => applyOp(request);
window.nativeOps = [];
// Diagnostics the client forwarded to the host: reasons only, never selected text.
window.nativeDiagnostics = [];
window.nativeAttachmentCount = () => composerState('a1').attachments.length;
window.nativeAttachmentItems = () => composerState('a1').attachments.map(a => a.item);
window.nativeRemoveAttachment = () => {
  const state = composerState('a1');
  const item = state.attachments[0];
  if (item) { state.attachments = state.attachments.filter(a => a !== item); emit(); }
};
window.nativeMenuItems = () => document.querySelector('[data-markdown]')?.__nativeProps?.contextMenuItems ?? [];
// Re-render every subscribed component, as a draft or attachment change does.
window.nativeRerender = () => emit();
window.nativeSelect = (selectedText, start, end) => {
  const handler = document.querySelector('[data-markdown]')?.__nativeProps?.onContextMenuItemPress;
  if (!handler) throw new Error('no injected selection handler');
  handler({ nativeEvent: { itemText: '批注', selectedText, selectionStart: start, selectionEnd: end } });
};

// ---- registrations ----
const pillItems = [], screens = [], transformers = [], renderers = [];
window.commandCenterItems = [];
export const theme = {
  colors: { ...lightTheme.colors },
  fontSize: { ...lightTheme.fontSize },
};
// 派单 135-B R1：真实 Paseo 浅/深主题切换（删除旧 #444 统一映射）。
window.nativeSetTheme = (mode) => { const t = mode === 'dark' ? darkTheme : lightTheme; theme.colors = { ...t.colors }; theme.fontSize = { ...t.fontSize }; emit(); };
export const layout = { compact: true, platform: 'ios' };
export const client = {
  async rpc(contract, request) {
    if (contract.name === 'chat-annotations.search') return { items: [] };
    if (contract.name === 'mobile.annotations.diagnostic') { window.nativeDiagnostics.push(request); return { ok: true }; }
    window.nativeOps.push(request.op);
    return applyOp(request);
  },
  subscribe(contract, input, onEvent) {
    if (contract.name !== 'annotations.state.watch') throw new Error('unexpected subscription ' + contract.name);
    watchers.add(onEvent);
    onEvent(snapshot());
    const handle = () => { watchers.delete(onEvent); };
    handle.ready = Promise.resolve();
    handle.release = async () => { handle(); };
    return handle;
  },
  addAttachmentSource(source) { window.attachmentSource = source; return () => {}; },
  addComposerPillItem(item) { pillItems.push(item); emit(); return () => { const i = pillItems.indexOf(item); if (i >= 0) pillItems.splice(i, 1); emit(); }; },
  addScreen(screen) { screens.push(screen); emit(); return () => { const i = screens.indexOf(screen); if (i >= 0) screens.splice(i, 1); emit(); }; },
  addCommandCenterItem(item) { window.commandCenterItems.push(item.id); return () => {}; },
  // L-5（派单 100-C）：底线 >=0.22.0 宿主必然提供 addSlashCommand，替身忠实补齐。
  addSlashCommand(def) { (window.nativeSlashCommands = window.nativeSlashCommands || []).push(def); return () => {}; },
  addTimelineRenderer(renderer) { renderers.push(renderer); emit(); return () => { const i = renderers.indexOf(renderer); if (i >= 0) renderers.splice(i, 1); emit(); }; },
  addTimelineTransformer(transformer) { transformers.push(transformer); return () => { const i = transformers.indexOf(transformer); if (i >= 0) transformers.splice(i, 1); }; },
  composers(selector) { return [composerFor(selector.agentId ?? 'a1')]; },
};
window.nativeTransformers = transformers;
window.nativeRenderers = renderers;
window.nativeScreens = screens;
const hostProps = { id: 's1', label: 'Test host' };
export function Pills() {
  useRevision();
  const [popover, setPopover] = useState(null);
  const props = { host: hostProps, workspaceId: 'w1', agentId: 'a1', theme, layout, openScreen() {}, openPopover: Content => setPopover(() => Content) };
  const PopoverContent = popover;
  return <>
    {pillItems.map(item => <item.Component key={item.id} {...props} />)}
    {PopoverContent && createPortal(<div data-ca-popover="true"><PopoverContent {...props} close={() => setPopover(null)} /></div>, document.body)}
  </>;
}
export function PluginMessage({ text, messageId }) {
  useRevision();
  const Renderer = renderers[0]?.Component;
  if (!Renderer) return null;
  return <div data-native-message-id={messageId}><Renderer agentId="a1" host={hostProps} layout={layout} theme={theme} timestamp={new Date()} item={{ type: 'plugin', kind: 'chat-annotations', version: 1, data: { messageId, text } }} /></div>;
}
export function ManualScreenHost() {
  useRevision();
  const screen = screens.find(s => s.id === 'manual-annotation');
  if (!screen) return null;
  const Component = screen.Component;
  return <Component theme={theme} layout={layout} host={hostProps} openScreen={() => {}} />;
}
// R185 phase 2: production QaImageBar imports HtmlFrame from the official UI kit even in native test bundles.
// The native-ui annotation fixture never exercises the image picker; an inert component keeps bundling faithful.
export function HtmlFrame() { return null; }
`;
const fixture = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import contribute from './index.client.tsx';
import { client, Pills, PluginMessage, ManualScreenHost, BottomSheetScope, theme, layout } from 'native-test-host';
import { GoalEditScreen, GoalPanel } from './client/goal/goal-panel';
import { RequirementPanel } from './client/requirements/requirement-panel';
import * as selectionMenu from './client/annotations/native-selection-menu.ts';
window.EMPTY_SYNC_PASSES_BEFORE_REPORT = selectionMenu.EMPTY_SYNC_PASSES_BEFORE_REPORT;
const pageParams = new URLSearchParams(location.search);
if (pageParams.get('workbench') === 'goal') {
  // 派单 79：移动端底抽屉测高页——只挂载真实 GoalPanel（不注册批注，避免选区菜单降级噪声）。
  function GoalSheet() {
    const [open, setOpen] = React.useState(true);
    React.useEffect(() => { window.nativeReopenGoalSheet = () => setOpen(true); }, []);
    if (!open) return null;
    return <BottomSheetScope windowHeight={800}>
      <GoalPanel agentId="a1" theme={theme} layout={layout} close={() => setOpen(false)} store={null} />
    </BottomSheetScope>;
  }
  createRoot(document.getElementById('root')).render(<GoalSheet />);
} else if (pageParams.get('workbench') === 'goal-edit') {
  // 派单 100-C SW-1：移动端全屏目标编辑屏（Command Center 路径）——远程 revision 更新草稿保护。
  function GoalEditPage() {
    return <GoalEditScreen theme={theme} layout={layout} params={{ agentId: 'a1' }} openScreen={() => {}} host={{ id: 's1', label: 'Test host' }} />;
  }
  createRoot(document.getElementById('root')).render(<GoalEditPage />);
} else if (pageParams.get('workbench') === 'requirements') {
  // 派单 83：移动端底抽屉测高页——只挂载真实 RequirementPanel（同类滚动反模式一并根治）。
  function RequirementSheet() {
    const [open, setOpen] = React.useState(true);
    React.useEffect(() => { window.nativeReopenRequirementSheet = () => setOpen(true); }, []);
    if (!open) return null;
    return <BottomSheetScope windowHeight={800}>
      <RequirementPanel agentId="a1" theme={theme} layout={layout} close={() => setOpen(false)} seed={null} />
    </BottomSheetScope>;
  }
  createRoot(document.getElementById('root')).render(<RequirementSheet />);
} else {
  window.stopNativeAnnotations = contribute(client);
  function App() {
    const [extra, setExtra] = React.useState([]);
    window.nativeSetExtraMessages = list => setExtra(Array.isArray(list) ? list : []);
    return <>
      <PluginMessage messageId="m1" text="历史回复的第一段内容。" />
      {extra.map(message => <PluginMessage key={message.messageId} messageId={message.messageId} text={message.text} />)}
      <Pills />
      <ManualScreenHost />
    </>;
  }
  createRoot(document.getElementById('root')).render(<App />);
}
`;
const bundle = await build({
  stdin: { contents: fixture, loader: 'jsx', resolveDir: process.cwd() }, bundle: true, write: false, format: 'iife',
  plugins: [{
    name: 'native-host',
    setup(builder) {
      builder.onResolve({ filter: /^(native-test-host|react-native|@getpaseo\/plugin(?:\/client(?:\/ui)?)?)$/ }, () => ({ path: 'host', namespace: 'native-test' }));
      builder.onLoad({ filter: /.*/, namespace: 'native-test' }, () => ({ contents: host, loader: 'jsx', resolveDir: process.cwd() }));
    },
  }],
});
const server = createServer((request, response) => { response.setHeader('Content-Type', 'text/html; charset=utf-8'); response.end('<meta charset="utf-8"><div id="root"></div><script>' + bundle.outputFiles[0].text.replaceAll('</script', '<\\/script') + '</script>'); });
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const browser = await launchHeadlessChromium();
const url = 'http://127.0.0.1:' + server.address().port;
let count = 0;
async function check(name, fn) { await fn(); console.log(`PASS ${++count}: ${name}`); }
async function openPage(query = '') {
  const page = await browser.newPage();
  const errors = [], warnings = [];
  page.on('pageerror', error => errors.push(error.stack ?? error.message));
  page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); if (msg.type() === 'warning') warnings.push(msg.text()); });
  page.setDefaultTimeout(7000);
  await page.goto(url + query);
  return { page, errors, warnings };
}
const pillOf = page => page.getByRole('button', { name: '聊天批注', exact: true });
try {
  // ---- private selection surface present ----
  const { page, errors, warnings } = await openPage();
  await check('streaming messages skip the plugin transform; complete messages convert', async () => {
    const result = await page.evaluate(() => {
      const transformer = window.nativeTransformers[0];
      const item = { type: 'assistant_message', messageId: 'm1', text: '流式中的文本' };
      return {
        streaming: transformer.transform({ item, phase: 'streaming' }),
        complete: transformer.transform({ item, phase: 'complete' }),
        noMessageId: transformer.transform({ item: { type: 'assistant_message', text: '历史' }, phase: 'complete' }),
      };
    });
    assert.equal(result.streaming, undefined);
    assert.equal(result.complete.items[0].kind, 'chat-annotations');
    assert.equal(result.complete.items[0].data.text, '流式中的文本');
    assert.equal(result.noMessageId, undefined);
  });
  await check('private surface present: selection menu gains the annotation item', async () => {
    await page.waitForFunction(() => window.nativeMenuItems().some(item => item.text === '批注'));
    assert.equal(await pillOf(page).count(), 0);
    assert.equal(await page.evaluate(() => window.nativeAttachmentCount()), 0);
    assert.ok(await page.getByRole('button', { name: '批注这条消息' }).isVisible());
    assert.deepEqual(warnings, []);
    assert.deepEqual(await page.evaluate(() => window.nativeDiagnostics), []);
  });
  await check('a native selection that cannot be anchored shows a hint, opens no editor, persists nothing', async () => {
    const opsBefore = await page.evaluate(() => window.nativeOps.length);
    // Text length 3 but the offsets span 4 characters: the native side normalised whitespace.
    await page.evaluate(() => window.nativeSelect('第一段', 5, 9));
    assert.equal(await page.getByRole('textbox', { name: '批注问题' }).count(), 0, 'no editor opens');
    await page.waitForFunction(() => window.__toasts.length === 1);
    const hint = await page.evaluate(() => window.__toasts[0]);
    assert.equal(hint.variant, 'warning');
    assert.ok(hint.message.includes('无法定位所选文字'), hint.message);
    assert.ok(!hint.message.includes('第一段'), 'the hint never repeats the selected text');
    // Whitespace-only selections are equally unusable.
    await page.evaluate(() => window.nativeSelect('   ', 0, 3));
    await page.waitForFunction(() => window.__toasts.length === 2);
    assert.equal(await page.evaluate(() => window.nativeOps.length), opsBefore, 'nothing is stored for an unusable selection');
    assert.equal(await page.getByRole('textbox', { name: '批注问题' }).count(), 0);
    assert.deepEqual(await page.evaluate(() => window.nativeDiagnostics), [], 'an unusable selection is not a degradation');
  });
  await check('selected fragment creates an annotation through the official attachment sync', async () => {
    await page.evaluate(() => window.nativeSelect('第一段', 5, 8));
    await page.getByRole('textbox', { name: '批注问题' }).fill('选区片段的问题');
    await page.getByRole('button', { name: '保存批注' }).click();
    await pillOf(page).waitFor({ state: 'visible' });
    assert.equal(await page.evaluate(() => window.nativeAttachmentCount()), 1);
    const items = await page.evaluate(() => window.nativeAttachmentItems());
    assert.ok(items[0].text.includes('选区片段的问题'));
    assert.ok(items[0].text.includes('第一段'));
    assert.ok(!items[0].text.includes('历史回复的第一段内容。'));
    assert.ok((await page.evaluate(() => window.nativeOps)).includes('add'));
    // menu survives the re-render caused by the draft change
    await page.waitForFunction(() => window.nativeMenuItems().some(item => item.text === '批注'));
  });
  await check('manager edits and deletes; deleting the last draft removes the attachment', async () => {
    await pillOf(page).click();
    await page.getByRole('button', { name: '调整批注：选区片段的问题' }).click();
    await page.getByRole('textbox', { name: '批注问题' }).fill('修改后的批注');
    await page.getByRole('button', { name: '保存批注' }).click();
    await page.waitForFunction(() => window.nativeAttachmentItems()[0]?.text.includes('修改后的批注'));
    assert.equal(await page.evaluate(() => window.nativeAttachmentCount()), 1);
    await pillOf(page).click();
    await page.getByRole('button', { name: '调整批注：修改后的批注' }).click();
    await page.getByRole('button', { name: '删除批注' }).click();
    await pillOf(page).waitFor({ state: 'hidden' });
    assert.equal(await page.evaluate(() => window.nativeAttachmentCount()), 0);
  });
  await check('external attachment removal clears drafts through the host clear op', async () => {
    await page.getByRole('button', { name: '批注这条消息' }).click();
    await page.getByRole('textbox', { name: '批注问题' }).fill('外部移除的问题');
    await page.getByRole('button', { name: '保存批注' }).click();
    await pillOf(page).waitFor({ state: 'visible' });
    await page.evaluate(() => window.nativeRemoveAttachment());
    await pillOf(page).waitFor({ state: 'hidden' });
    await page.waitForFunction(() => window.nativeOps.includes('clear'));
    assert.equal(await page.evaluate(() => window.nativeAttachmentCount()), 0);
  });
  await check('a remote device add arrives as a push: pill and attachment appear without any local RPC', async () => {
    const opsBefore = await page.evaluate(() => window.nativeOps.length);
    await page.evaluate(() => window.nativeRemoteOp({ op: 'add', scope: { serverId: 's1', workspaceId: 'w1', agentId: 'a1' }, anchor: { messageId: 'm1', rowId: '', start: 0, end: 3, quote: '第一段', prefix: '', suffix: '' }, question: '另一台设备的问题' }));
    await pillOf(page).waitFor({ state: 'visible' });
    assert.equal(await page.evaluate(() => window.nativeAttachmentCount()), 1);
    assert.ok((await page.evaluate(() => window.nativeAttachmentItems()))[0].text.includes('另一台设备的问题'));
    assert.equal(await page.evaluate(() => window.nativeOps.length), opsBefore, 'the update arrived through the subscription, not a local RPC');
  });
  await check('a remote device clear removes the local attachment and pill', async () => {
    await page.evaluate(() => window.nativeRemoteOp({ op: 'clear', scope: { serverId: 's1', workspaceId: 'w1', agentId: 'a1' } }));
    await pillOf(page).waitFor({ state: 'hidden' });
    assert.equal(await page.evaluate(() => window.nativeAttachmentCount()), 0);
  });
  await check('manual entry lists only this host\'s live foreground agents', async () => {
    const labels = await page.getByRole('button', { name: /^选择会话 / }).evaluateAll(nodes => nodes.map(node => node.getAttribute('aria-label')));
    // Newest activity first (orderBy lastActivityAt, then the 0.21.2-compatible reverse):
    // a2/bg1/closed1 must never appear.
    assert.deepEqual(labels, ['选择会话 a1', '选择会话 a3']);
    assert.equal(await page.getByRole('button', { name: '选择会话 a2' }).count(), 0, 'another host\'s agent is never offered');
    assert.equal(await page.getByRole('button', { name: '选择会话 bg1' }).count(), 0, 'background helper sessions are never offered');
    assert.equal(await page.getByRole('button', { name: '选择会话 closed1' }).count(), 0, 'closed sessions are never offered');
  });
  await check('manual fallback screen creates an annotation without any selection', async () => {
    await page.getByRole('textbox', { name: '手动批注引用内容' }).fill('手动粘贴的引用');
    await page.getByRole('button', { name: '选择会话 a1' }).click();
    await page.getByRole('button', { name: '添加手动批注' }).click();
    // The quote is kept until the edit is actually saved: opening the editor
    // must not clear the input (the host previously saw it emptied with no dialog).
    assert.equal(await page.getByRole('textbox', { name: '手动批注引用内容' }).inputValue(), '手动粘贴的引用');
    await page.getByRole('textbox', { name: '批注问题' }).fill('手动引用的问题');
    await page.getByRole('button', { name: '保存批注' }).click();
    await page.waitForFunction(() => document.querySelector('[aria-label="手动批注引用内容"]').value === '');
    await pillOf(page).waitFor({ state: 'visible' });
    const items = await page.evaluate(() => window.nativeAttachmentItems());
    assert.ok(items[0].text.includes('手动粘贴的引用'));
    assert.ok(items[0].text.includes('手动引用的问题'));
    assert.ok(await page.evaluate(() => window.commandCenterItems.includes('manual-annotation')));
  });
  await check('cleanup removes registrations and restores native props without errors', async () => {
    await page.evaluate(() => window.stopNativeAnnotations());
    await page.waitForTimeout(300);
    assert.equal(await pillOf(page).count(), 0);
    assert.deepEqual(errors, []);
    assert.deepEqual(await page.evaluate(() => window.__toastErrors), []);
  });
  await page.close();

  // ---- R204: main-chat local design images on the native mobile renderer (real Edge + real RN-style component paths) ----
  {
    const richPage = await openPage();
    const SMALL_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    const richText = [
      '主聊天设计图：',
      '![移动端首页设计稿](file:///C:/Users/designer/r204-design-a.png)',
      '两图之间的说明段落',
      '![第二张设计稿](C:/Users/designer/r204-design-b.png)',
      '```md',
      '![代码块伪图](C:/repo/fake-code.png)',
      '```',
      '行内 `![行内伪图](C:/repo/fake-inline.png)` 保持原文',
      '    ![缩进代码伪图](C:/repo/fake-indented.png)',
      '- 外层列表\n  - 内层列表\n\n    ```md\n    ![列表围栏伪图](C:/repo/fake-list-fence.png)\n    ```',
      '> ```md\n> ![引用围栏伪图](C:/repo/fake-blockquote-fence.png)\n> ```',
      '行内跨行 `开始\n![跨行行内伪图](C:/repo/fake-multiline-code.png)\n结束` 保持原文',
      '<pre>\n![pre块伪图](C:/repo/fake-pre.png)\n</pre>',
      '结尾远程图 ![远程图](https://example.com/remote.png) 保持 Markdown',
    ].join('\n\n');
    await check('R204 原生 Edge：主聊天含本地图消息走真实 Message/ChatRichMarkdown 显示两张可点击缩略图，RPC 只传 {agentId,messageId,occurrence}，代码/远程图不误判', async () => {
      await richPage.page.evaluate(({ richText, png }) => {
        window.nativeResetChatImages();
        window.nativeSeedChatImage('m-rich', 0, { ok: true, mime: 'image/png', byteLength: 68, base64: png });
        window.nativeSeedChatImage('m-rich', 1, { ok: true, mime: 'image/png', byteLength: 68, base64: png });
        window.nativeSetExtraMessages([
          { messageId: 'm-rich', text: richText },
          { messageId: 'm-plain', text: '普通无图消息 ![remote](https://example.com/a.png)' },
          { messageId: 'm-code-only', text: '```\n![fake](C:/repo/a.png)\n```' },
        ]);
      }, { richText, png: SMALL_PNG_B64 });
      await richPage.page.waitForSelector('[data-testid="chat-image-m-rich-0"]', { state: 'visible' });
      await richPage.page.waitForSelector('[data-testid="chat-image-m-rich-1"]', { state: 'visible' });
      await richPage.page.waitForFunction(() => document.querySelectorAll('[data-testid^="chat-image-m-rich-"]').length === 2);
      const calls = await richPage.page.evaluate(() => window.nativeChatImageCalls);
      assert.deepEqual(calls, [
        { agentId: 'a1', messageId: 'm-rich', occurrence: 0 },
        { agentId: 'a1', messageId: 'm-rich', occurrence: 1 },
      ]);
      assert.ok(!JSON.stringify(calls).includes('designer'));
      assert.ok(!JSON.stringify(calls).includes('C:/'));
      const state = await richPage.page.evaluate(() => {
        const rich = document.querySelector('[data-native-message-id="m-rich"]');
        return {
          rich: !!rich,
          firstImgSrc: rich?.querySelector('img[alt="移动端首页设计稿"]')?.getAttribute('src') ?? '',
          secondImgAlt: rich?.querySelector('img[alt="第二张设计稿"]')?.getAttribute('alt') ?? '',
          richText: rich?.innerText ?? '',
          richMarkdowns: rich?.querySelectorAll('[data-markdown]').length ?? 0,
          plainWrapper: !!document.querySelector('[data-native-message-id="m-plain"] [data-testid="chat-rich-markdown-m-plain"]'),
          plainImages: document.querySelectorAll('[data-native-message-id="m-plain"] [data-testid^="chat-image-"]').length,
          plainMarkdown: document.querySelectorAll('[data-native-message-id="m-plain"] [data-markdown]').length,
          codeOnlyImages: document.querySelectorAll('[data-native-message-id="m-code-only"] [data-testid^="chat-image-"]').length,
          codeOnlyKeepsFenceText: (document.querySelector('[data-native-message-id="m-code-only"]')?.innerText ?? '').includes('![fake](C:/repo/a.png)'),
          legacyM1Rich: !!document.querySelector('[data-native-message-id="m1"] [data-testid="chat-rich-markdown-m1"]'),
          legacyM1Markdown: document.querySelectorAll('[data-native-message-id="m1"] [data-markdown]').length,
        };
      });
      assert.equal(state.rich, true);
      assert.ok(state.firstImgSrc.startsWith('data:image/png;base64,') || state.firstImgSrc.startsWith('blob:'), state.firstImgSrc.slice(0, 40));
      assert.equal(state.secondImgAlt, '第二张设计稿');
      assert.ok(state.richText.includes('主聊天设计图：'));
      assert.ok(state.richText.includes('两图之间的说明段落'));
      assert.ok(state.richText.includes('结尾远程图'));
      assert.equal(state.richMarkdowns, 3, '两张本地图前后三个普通文本段各交 Markdown，图片语法不泄漏成原始路径文本');
      assert.ok(!state.richText.includes('r204-design-a.png'));
      assert.ok(!state.richText.includes('r204-design-b.png'));
      assert.equal(state.plainWrapper, false, '无本地图普通消息零额外 wrapper');
      assert.equal(state.plainImages, 0);
      assert.equal(state.plainMarkdown, 1);
      assert.equal(state.codeOnlyImages, 0, '代码块内伪图绝不渲染为图片');
      assert.equal(state.codeOnlyKeepsFenceText, true);
      assert.equal(state.legacyM1Rich, false, '无图历史消息保持原 Markdown 路径');
      assert.equal(state.legacyM1Markdown, 1);
      assert.equal(await richPage.page.evaluate(() => window.nativeChatImageCalls.length), 2, '代码/远程图不额外触发取图 RPC');
      assert.equal(richPage.page.url().includes('m-rich'), false);
    });
    await check('R204 原生 Edge：点击主聊天缩略图弹出真实 QaImageLightbox，放大到 125% 后关闭回到原消息；无图消息仍可保持既有选区批注注入', async () => {
      await richPage.page.getByRole('button', { name: '查看大图：移动端首页设计稿', exact: true }).click();
      await richPage.page.waitForSelector('[data-testid="qa-image-lightbox"]', { state: 'visible' });
      assert.equal(await richPage.page.locator('[data-testid="qa-image-lightbox"] img[alt="移动端首页设计稿"]').count(), 1);
      assert.equal((await richPage.page.locator('[data-testid="qa-image-lightbox-zoom-percent"]').innerText()).trim(), '100%');
      await richPage.page.getByRole('button', { name: '放大', exact: true }).click();
      await richPage.page.waitForFunction(() => document.querySelector('[data-testid="qa-image-lightbox-zoom-percent"]')?.textContent?.trim() === '125%');
      await richPage.page.getByRole('button', { name: '关闭大图预览', exact: true }).click();
      await richPage.page.waitForSelector('[data-testid="qa-image-lightbox"]', { state: 'detached' });
      assert.equal(await richPage.page.locator('[data-native-message-id="m-rich"] [data-testid="chat-image-m-rich-0"]').count(), 1);
      // attachSelectionMenu attaches to every Markdown host inside the rich message too; selecting text there opens the annotation editor.
      await richPage.page.waitForFunction(() => {
        const nodes = Array.from(document.querySelectorAll('[data-native-message-id="m-rich"] [data-markdown]'));
        return nodes.length > 0 && nodes.some(node => node.__nativeProps?.contextMenuItems?.some(item => item.text === '批注'));
      });
      const attached = await richPage.page.evaluate(() => {
        const nodes = Array.from(document.querySelectorAll('[data-native-message-id="m-rich"] [data-markdown]'));
        return nodes.map(node => (node.__nativeProps?.contextMenuItems ?? []).some(item => item.text === '批注'));
      });
      assert.ok(attached.filter(Boolean).length >= 2, `含图消息的多个文本 Markdown 宿主仍需注入批注项: ${JSON.stringify(attached)}`);
      await richPage.page.evaluate(() => {
        const node = Array.from(document.querySelectorAll('[data-native-message-id="m-rich"] [data-markdown]')).find(n => n.__nativeProps?.onContextMenuItemPress);
        const quote = '主聊天设计图';
        node.__nativeProps.onContextMenuItemPress({ nativeEvent: { itemText: '批注', selectedText: quote, selectionStart: 0, selectionEnd: quote.length } });
      });
      await richPage.page.getByRole('textbox', { name: '批注问题' }).fill('含图消息的选区批注仍可用');
      await richPage.page.getByRole('button', { name: '保存批注', exact: true }).click();
      await richPage.page.waitForFunction(() => window.nativeAttachmentItems().some(item => item.text.includes('含图消息的选区批注仍可用') && item.text.includes('主聊天设计图')));
      assert.equal(await richPage.page.locator('[data-native-message-id="m-rich"] [data-testid="chat-image-m-rich-0"]').count(), 1, '批注保存后图片渲染不丢');
      assert.deepEqual(richPage.errors, []);
      await richPage.page.close();
    });
  }

  // ---- private surface absent: silent degradation ----
  const absent = await openPage('?menu=absent');
  await check('private surface absent: no throw, fallback entries still work, one report after repeated empty syncs', async () => {
    await absent.page.waitForSelector('[data-markdown]');
    await absent.page.waitForTimeout(300);
    assert.equal(await absent.page.evaluate(() => window.nativeMenuItems().length), 0);
    assert.deepEqual(absent.errors, []);
    // No host on the first syncs. That can still be a view that is not ready, so it is
    // only written to the console; one console line stands for one continuous absence.
    const threshold = await absent.page.evaluate(() => window.EMPTY_SYNC_PASSES_BEFORE_REPORT);
    assert.deepEqual(await absent.page.evaluate(() => window.nativeDiagnostics), [], 'nothing is reported before the threshold');
    const consoleOnly = () => absent.warnings.filter(text => text.includes('暂未找到')).length;
    const passesAtMount = consoleOnly();
    assert.equal(passesAtMount, 1, 'the absence is visible in the console');
    assert.ok(passesAtMount < threshold, 'fewer passes than the threshold have elapsed since mounting');
    let passes = passesAtMount;
    while (passes < threshold) {
      await absent.page.evaluate(() => window.nativeRerender());
      passes++;
    }
    await absent.page.waitForFunction(() => window.nativeDiagnostics.length === 1);
    assert.deepEqual(await absent.page.evaluate(() => window.nativeDiagnostics), [{ reason: 'selection-menu-unavailable', detail: 'no selection host found' }]);
    assert.equal(absent.warnings.filter(text => text.includes('已降级')).length, 1, 'the persistent absence is announced once');
    assert.equal(consoleOnly(), 1, 'repeated render passes do not flood the console');
    await absent.page.evaluate(() => window.nativeRerender());
    await absent.page.waitForTimeout(200);
    assert.equal(await absent.page.evaluate(() => window.nativeDiagnostics.length), 1, 'the report stays one-shot across renders');
    assert.equal(absent.warnings.filter(text => text.includes('已降级')).length, 1);
    await absent.page.getByRole('button', { name: '批注这条消息' }).click();
    await absent.page.getByRole('textbox', { name: '批注问题' }).fill('降级入口的问题');
    await absent.page.getByRole('button', { name: '保存批注' }).click();
    await pillOf(absent.page).waitFor({ state: 'visible' });
    assert.equal(await absent.page.evaluate(() => window.nativeAttachmentCount()), 1);
    assert.ok((await absent.page.evaluate(() => window.nativeAttachmentItems()))[0].text.includes('降级入口的问题'));
    // The renderer console is invisible to the host: the one degradation is forwarded as a reason.
    assert.equal(await absent.page.evaluate(() => window.nativeDiagnostics.length), 1);
    assert.equal(absent.warnings.filter(text => text.includes('已降级')).length, 1);
  });
  await absent.page.close();

  // ---- private surface appears on a later render: a transient absence is no degradation ----
  const late = await openPage('?menu=late');
  await check('private surface not ready on the first sync: nothing reported, menu works once it appears', async () => {
    await late.page.waitForSelector('[data-markdown]');
    await late.page.waitForTimeout(300);
    assert.equal(await late.page.evaluate(() => window.nativeMenuItems().length), 0);
    assert.deepEqual(late.errors, []);
    assert.deepEqual(await late.page.evaluate(() => window.nativeDiagnostics), [], 'a view without a selection host yet is not reported');
    assert.ok(!late.warnings.some(text => text.includes('已降级')), 'and not announced as a degradation');
    await late.page.evaluate(() => { window.__nativeSurfaceReady = true; window.nativeRerender(); });
    await late.page.waitForFunction(() => window.nativeMenuItems().some(item => item.text === '批注'));
    assert.deepEqual(await late.page.evaluate(() => window.nativeDiagnostics), [], 'the host appearing later clears the absence');
    assert.ok(!late.warnings.some(text => text.includes('已降级')));
    await late.page.evaluate(() => window.nativeSelect('第一段', 5, 8));
    await late.page.getByRole('textbox', { name: '批注问题' }).fill('稍后出现后的问题');
    await late.page.getByRole('button', { name: '保存批注' }).click();
    await pillOf(late.page).waitFor({ state: 'visible' });
    assert.ok((await late.page.evaluate(() => window.nativeAttachmentItems()))[0].text.includes('第一段'));
  });
  await late.page.close();

  // ---- private surface broken: injection throws, still silent ----
  const broken = await openPage('?menu=broken');
  await check('private surface broken: injection failure degrades without affecting rendering or send', async () => {
    await broken.page.waitForSelector('[data-markdown]');
    await broken.page.waitForTimeout(300);
    assert.deepEqual(broken.errors, []);
    assert.equal(broken.warnings.length, 1);
    assert.ok(await broken.page.getByRole('button', { name: '批注这条消息' }).isVisible());
    await broken.page.getByRole('button', { name: '批注这条消息' }).click();
    await broken.page.getByRole('textbox', { name: '批注问题' }).fill('注入失败后的问题');
    await broken.page.getByRole('button', { name: '保存批注' }).click();
    await pillOf(broken.page).waitFor({ state: 'visible' });
    assert.equal(await broken.page.evaluate(() => window.nativeAttachmentCount()), 1);
    assert.deepEqual(await broken.page.evaluate(() => window.nativeDiagnostics), [{ reason: 'selection-menu-unavailable', detail: 'native props rejected' }]);
  });
  await broken.page.close();
  // ---- 派单 79：GoalPanel 移动端底抽屉双模式测高 + 完整点击链路（先红后绿）----
  // 忠实还原 MenuSurface P()：hasScrollView = A.current > 0；静态测高容器内
  // flex:1（flexGrow>0 且 flexBasis:0）在 Yoga 下塌陷为 0px —— 布局不变式显式断言。
  const goalSheet = await openPage('?workbench=goal');
  const SHORT_GOAL = '短目标：面板渲染与交互验证。'.padEnd(50, '标'); // 恰好 50 字
  const sheetState = () => goalSheet.page.evaluate(() => window.__sheetState());
  const rootLayout = () => goalSheet.page.evaluate(() => {
    const el = document.querySelector('[data-testid="session-goal-panel"]');
    if (!el) return null;
    const cs = getComputedStyle(el);
    const r = el.getBoundingClientRect();
    return { flexGrow: Number(cs.flexGrow), flexShrink: Number(cs.flexShrink), flexBasis: cs.flexBasis, height: r.height, hasScrollView: window.__sheetState().hasScrollView };
  });
  // 派单 83 双态契约：静态自动测高（无 ScrollView）绝不 flex:1（Yoga flexBasis:0 塌陷 0px）；
  // 滚动态（有 ScrollView，宿主明确高度）根容器 flex:1 是官方契约且像素高度>0，绝不塌陷。
  const assertNoStaticCollapse = layout => {
    assert.ok(layout, 'panel root must exist');
    assert.ok(layout.height > 0, 'root pixel height must be > 0: ' + JSON.stringify(layout));
    if (!layout.hasScrollView) {
      assert.ok(!(layout.flexGrow > 0 && layout.flexBasis === '0%'), 'static-measure root must not use flex:1 / flexBasis:0 (Yoga collapse to 0px): ' + JSON.stringify(layout));
    }
  };
  const goalPress = name => goalSheet.page.getByRole('button', { name, exact: true });
  const goalPanelLoc = () => goalSheet.page.locator('[data-testid="session-goal-panel"]');
  // ---- 派单 106-A：短 Markdown 目标 + 8000 字长 Markdown 目标（哨兵在正文末尾，总长恰好 8000 字）----
  const MD_GOAL = '### 核心目标\n- 完成导出功能实测\n- **修复登录**问题复现\n\n关键约束：不丢用户草稿';
  const SENTINEL = '【底部终点校验标记-END】';
  const LONG_GOAL_UNIT = '### 长目标板块\n\n长目标段落：持续执行直到全部验收通过，操作按钮永不被顶出裁切边界。\n\n- 里程碑：逐条实测验收\n\n';
  const longLimit = 8000 - SENTINEL.length - 1;
  const longCut = LONG_GOAL_UNIT.repeat(200).slice(0, longLimit);
  const longBody = longCut.slice(0, longCut.lastIndexOf('\n') + 1);
  const LONG_GOAL_TEXT = longBody + '补充约束：所有验收以真实实测证据为准，禁止凭记忆宣称完成。'.repeat(20).slice(0, longLimit - longBody.length) + '\n' + SENTINEL;
  assert.equal(LONG_GOAL_TEXT.length, 8000, 'long markdown goal must be exactly 8000 chars');
  const LONG_GOAL_PATCH = {
    origin: 'ai', rationale: '用户要求持续运营本会话',
    history: [
      { source: 'user', changeNote: '第一次修订', text: '历史目标一', at: 1 },
      { source: 'ai', changeNote: '第二次修订', text: '历史目标二', at: 2 },
      { source: 'user', changeNote: '第三次修订', text: '历史目标三', at: 3 },
    ],
  };
  const GOAL_FORBIDDEN_TEXTS = ['AI 根据你的消息启动', '用户要求持续运营本会话', '修订历史', '第一次修订', '第二次修订', '第三次修订', '历史目标一', '历史目标二', '历史目标三'];
  const metricsOf = page => page.evaluate(() => window.__sheetMetrics());
  const scrollOf = (page, panelSel) => page.evaluate(sel => {
    const el = document.querySelector(sel + ' [data-scrollview="true"]');
    if (!el) return null;
    return { scrollHeight: el.scrollHeight, clientHeight: el.clientHeight, scrollTop: el.scrollTop };
  }, panelSel);
  const rootStyleOf = (page, panelSel) => page.evaluate(sel => {
    const el = document.querySelector(sel);
    if (!el) return null;
    const cs = getComputedStyle(el);
    return { flexGrow: Number(cs.flexGrow), flexShrink: Number(cs.flexShrink), flexBasis: cs.flexBasis, height: el.getBoundingClientRect().height };
  }, panelSel);
  // 拆分布局不变式：无 ScrollView 时绝不 flex:1 静态塌陷；有 ScrollView 时绝不锁入 intrinsic 且滚动器弹性。
  const assertSheetInvariants = async (page, panelSel) => {
    const m = await metricsOf(page);
    const root = await rootStyleOf(page, panelSel);
    assert.ok(root, 'panel root must exist');
    if (!m.hasScrollView) {
      assert.ok(!(root.flexGrow > 0 && root.flexBasis === '0%'), 'no-ScrollView root must not use flex:1 (Yoga static collapse): ' + JSON.stringify(root));
      assert.ok(root.height > 0, 'no-ScrollView root height must be > 0: ' + JSON.stringify(root));
    } else {
      assert.equal(m.intrinsicScrollHeight, false, 'hasScrollView must not latch intrinsicScrollHeight: ' + JSON.stringify(m));
      assert.equal(m.useIntrinsicMeasure, false, 'hasScrollView must not use intrinsic measure: ' + JSON.stringify(m));
      assert.equal(m.flexible, true, 'ScrollView must be flexible (flex>0||flexGrow>0): ' + JSON.stringify(m));
      assert.equal(root.flexGrow, 1, 'hasScrollView root must be flex:1 (flexGrow===1): ' + JSON.stringify(root));
      assert.ok(Math.abs(m.bodyHeight - m.contentEndY) <= 1, 'root must fill body (|bodyHeight-contentEndY|<=1): ' + JSON.stringify(m));
    }
  };
  const withinSheet = (page, handle) => page.evaluate(el => {
    const sheet = document.querySelector('[data-bottom-sheet="true"]');
    const r = el.getBoundingClientRect(); const s = sheet.getBoundingClientRect();
    return { top: r.top, bottom: r.bottom, height: r.height, sheetTop: s.top, sheetBottom: s.bottom };
  }, handle);
  const assertInsideSheet = async (page, locator, what) => {
    const handle = await locator.elementHandle();
    assert.ok(handle, what + ' must exist');
    const v = await withinSheet(page, handle);
    assert.ok(v.height > 0 && v.top >= v.sheetTop - 1 && v.bottom <= v.sheetBottom + 1, what + ' must be fully inside the visible sheet: ' + JSON.stringify(v));
  };
  // 派单 91：哨兵在正文末尾——用 DOM Range 量取正文末尾哨兵字形矩形，
  // 必须严格落在可见抽屉内（整段正文矩形远超抽屉，不能直接量元素）。
  const assertBodyTailSentinelInsideSheet = async (page, panelSel) => {
    const v = await page.evaluate(({ sel, tail }) => {
      const scroll = document.querySelector(sel + ' [data-scrollview="true"]');
      const sheet = document.querySelector('[data-bottom-sheet="true"]');
      if (!scroll || !sheet) return { ok: false, reason: 'scroll/sheet missing' };
      const walker = document.createTreeWalker(scroll, NodeFilter.SHOW_TEXT);
      let node = null;
      for (let n; n = walker.nextNode();) { if (n.data.includes(tail)) node = n; }
      if (!node) return { ok: false, reason: 'sentinel text node missing in scroll body' };
      const start = node.data.lastIndexOf(tail);
      const range = document.createRange();
      range.setStart(node, start); range.setEnd(node, start + tail.length);
      const r = range.getBoundingClientRect(); const s = sheet.getBoundingClientRect();
      return { ok: r.height > 0 && r.top >= s.top - 1 && r.bottom <= s.bottom + 1, top: r.top, bottom: r.bottom, height: r.height, sheetTop: s.top, sheetBottom: s.bottom };
    }, { sel: panelSel, tail: SENTINEL });
    assert.ok(v.ok, 'body-tail sentinel must be fully inside the visible sheet: ' + JSON.stringify(v));
  };
  // 长目标滚到底部全量断言：intrinsic=false / 可滚余量>50 / 实际滚到底 / 正文末尾哨兵落在可见抽屉内；
  // 派单 91：整个面板与滚动区零渲染来源/理由/修订历史；派单 106-A：Markdown 块级渲染、标记不字面输出。
  const assertLongGoalScrollsToBottom = async (page, panelSel) => {
    await page.waitForFunction(() => window.__sheetMetrics().hasScrollView === true);
    await page.waitForTimeout(150);
    await assertSheetInvariants(page, panelSel);
    const panelText = await page.locator(panelSel).textContent();
    const scrollText = await page.evaluate(sel => document.querySelector(sel + ' [data-scrollview="true"]').textContent, panelSel);
    for (const forbidden of GOAL_FORBIDDEN_TEXTS) {
      assert.ok(!panelText.includes(forbidden), `goal panel must not render: ${forbidden}`);
      assert.ok(!scrollText.includes(forbidden), `goal scroll must not render: ${forbidden}`);
    }
    assert.ok(scrollText.includes(SENTINEL), 'sentinel must render at the body tail');
    assert.ok(!scrollText.includes('### '), 'heading markers must render as blocks, never literal');
    assert.ok(await page.locator(panelSel + ' [data-md-block="heading"]').count() > 0, 'long markdown goal must render heading blocks');
    const before = await scrollOf(page, panelSel);
    assert.ok(before && before.scrollHeight > before.clientHeight + 50, 'long goal must overflow the viewport by >50px: ' + JSON.stringify(before));
    await page.evaluate(sel => { const el = document.querySelector(sel + ' [data-scrollview="true"]'); el.scrollTop = el.scrollHeight; }, panelSel);
    await page.waitForTimeout(80);
    const after = await scrollOf(page, panelSel);
    assert.ok(after.scrollTop > 0, 'must actually scroll down (scrollTop>0): ' + JSON.stringify(after));
    assert.ok(after.scrollTop + after.clientHeight >= after.scrollHeight - 2, 'must reach the bottom: ' + JSON.stringify(after));
    await assertBodyTailSentinelInsideSheet(page, panelSel);
  };
  // 派单 106-A：顶部仅暂停/继续 + 清除两正交按钮，与底部元信息行一起钉住。
  const assertGoalPinned = async page => {
    for (const name of ['暂停目标模式', '清除会话目标']) {
      await assertInsideSheet(page, page.getByRole('button', { name, exact: true }), 'top button ' + name);
    }
    await assertInsideSheet(page, goalPanelLoc().locator('span').filter({ hasText: /^状态：/ }), 'bottom meta row');
  };
  await check('派单106-A N1: 查看态官方 Markdown 渲染 + ScrollView 挂载、零编辑按钮/零输入框、根容器无 flex:1 静态塌陷', async () => {
    await goalSheet.page.evaluate(text => window.nativeSeedGoal('a1', text), SHORT_GOAL);
    await goalPanelLoc().waitFor({ state: 'visible' });
    await goalSheet.page.waitForFunction(() => window.__sheetState().hasScrollView === true);
    assert.equal((await sheetState()).mode, 'scroll');
    // 派单 106-A：面板编辑彻底移除——零编辑按钮、零原地输入框、零保存/通知开关。
    assert.equal(await goalPress('编辑会话目标').count(), 0);
    assert.equal(await goalSheet.page.getByRole('textbox', { name: '会话目标全文' }).count(), 0);
    assert.equal(await goalPress('保存会话目标').count(), 0);
    assert.equal(await goalSheet.page.getByRole('switch', { name: '保存后立即通知会话按新目标执行' }).count(), 0);
    // 官方 Markdown 替身包装在滚动区内，纯文本逐字保真。
    const md = goalPanelLoc().locator('[data-markdown="true"]');
    await md.waitFor({ state: 'visible' });
    assert.equal(await md.textContent(), SHORT_GOAL);
    // 状态/进度行（执行：/已续跑）与顶部固定区、底部元信息行像素可见且 height>0。
    const headerBox = await goalPanelLoc().locator('[data-testid="goal-panel-header"]').boundingBox();
    const metaBox = await goalPanelLoc().locator('span').filter({ hasText: /^状态：/ }).boundingBox();
    assert.ok(headerBox && headerBox.height > 0, 'header stays pinned with height>0: ' + JSON.stringify(headerBox));
    assert.ok(metaBox && metaBox.height > 0, 'bottom meta row stays pinned with height>0: ' + JSON.stringify(metaBox));
    await goalPanelLoc().getByText(/执行：/).waitFor({ state: 'visible' });
    await goalPanelLoc().getByText(/已续跑/).waitFor({ state: 'visible' });
    assertNoStaticCollapse(await rootLayout());
    // 查看态 ScrollView 单次挂载、短目标动态贴合（resolvedHeight<640）。
    const m = await goalSheet.page.evaluate(() => window.__sheetMetrics());
    assert.equal(m.scrollMountCount, 1, 'ScrollView mounted exactly once: ' + JSON.stringify(m));
    assert.equal(m.scrollUnmountCount, 0, 'ScrollView never unmounted in view mode: ' + JSON.stringify(m));
    assert.ok(m.resolvedHeight < 640, 'short goal must fit dynamically (<640): ' + JSON.stringify(m));
    // 顶部按钮与底部元信息全部落在可见抽屉内。
    await assertGoalPinned(goalSheet.page);
  });
  await check('派单106-A N2: 短 Markdown 目标（###/- /**）移动底抽屉块级渲染、自然贴合不撑满（resolvedHeight<640）', async () => {
    await goalSheet.page.evaluate(text => window.nativeSeedGoal('a1', text), MD_GOAL);
    const md = goalPanelLoc().locator('[data-markdown="true"]');
    await md.locator('[data-md-block="heading"]').waitFor({ state: 'visible' });
    // 块级渲染：小标题/列表项/行内加粗成形，原始标记不字面输出。
    assert.equal(await md.locator('[data-md-block="heading"]').count(), 1);
    assert.equal(await md.locator('[data-md-block="heading"]').textContent(), '核心目标');
    assert.equal(await md.locator('[data-md-block="list-item"]').count(), 2);
    assert.equal(await md.locator('strong').textContent(), '修复登录');
    const scrollText = await goalSheet.page.evaluate(() => document.querySelector('[data-testid="goal-panel-scroll"]').textContent);
    assert.ok(!scrollText.includes('###'), 'heading markers must render as blocks, never literal');
    assert.ok(!scrollText.includes('**'), 'bold markers must render as strong, never literal');
    assert.ok(scrollText.includes('关键约束：不丢用户草稿'), 'plain paragraph survives verbatim');
    // 短 Markdown 目标动态贴合：不锁 intrinsic、不撑满 80% 屏高。
    await goalSheet.page.waitForTimeout(150);
    const m = await metricsOf(goalSheet.page);
    assert.equal(m.hasScrollView, true);
    assert.equal(m.intrinsicScrollHeight, false, 'short markdown goal must not latch intrinsic: ' + JSON.stringify(m));
    assert.ok(m.frameHeight < 640, 'short markdown goal must fit dynamically (<640): ' + JSON.stringify(m));
    assert.equal(await goalSheet.page.getByRole('textbox', { name: '会话目标全文' }).count(), 0);
    await assertGoalPinned(goalSheet.page);
  });
  await check('派单106-A N3: 确认清除态——Markdown 仍挂载、确认/取消置顶、零输入框；取消回查看态', async () => {
    await goalPress('清除会话目标').click();
    await goalPress('确认清除会话目标').waitFor({ state: 'visible' });
    assert.equal(await goalPanelLoc().locator('[data-markdown="true"]').count(), 1, 'markdown body stays mounted in confirm-delete');
    assert.equal(await goalSheet.page.getByRole('textbox', { name: '会话目标全文' }).count(), 0);
    assert.equal((await sheetState()).hasScrollView, true, 'confirm-delete keeps the ScrollView mounted');
    await assertInsideSheet(goalSheet.page, goalPress('确认清除会话目标'), 'confirm-clear button');
    await assertInsideSheet(goalSheet.page, goalPress('取消清除'), 'cancel-clear button');
    await goalPress('取消清除').click();
    await goalPress('暂停目标模式').waitFor({ state: 'visible' });
    assert.equal(await goalPanelLoc().locator('[data-markdown="true"]').count(), 1);
  });
  await check('派单79 N4: 暂停→RPC pause 切「继续」；继续→RPC resume 切回「暂停」', async () => {
    await goalPress('暂停目标模式').click();
    await goalSheet.page.waitForFunction(() => window.nativeGoalCalls.some(c => c.action === 'pause'));
    await goalPress('继续目标模式').waitFor({ state: 'visible' });
    assert.equal(await goalPress('暂停目标模式').count(), 0);
    await goalPress('继续目标模式').click();
    await goalSheet.page.waitForFunction(() => window.nativeGoalCalls.some(c => c.action === 'resume'));
    await goalPress('暂停目标模式').waitFor({ state: 'visible' });
  });
  await check('派单79 N5: 清除二次确认→取消恢复→确认清除→RPC delete 并关闭面板', async () => {
    await goalPress('清除会话目标').click();
    await goalPress('确认清除会话目标').waitFor({ state: 'visible' });
    assert.equal(await goalSheet.page.evaluate(() => window.nativeGoalCalls.filter(c => c.action === 'delete').length), 0);
    await goalPress('取消清除').click();
    await goalPress('暂停目标模式').waitFor({ state: 'visible' });
    await goalPress('清除会话目标').click();
    await goalPress('确认清除会话目标').click();
    await goalSheet.page.waitForFunction(() => window.nativeGoalCalls.some(c => c.action === 'delete'));
    await goalPanelLoc().waitFor({ state: 'detached' });
  });
  await check('派单79 N6: !goal 加载态——静态测高无 ScrollView，根容器无 flex:1 塌陷', async () => {
    await goalSheet.page.evaluate(() => { window.nativeRemoveGoal('a1'); window.nativeReopenGoalSheet(); });
    await goalSheet.page.getByText('正在读取会话目标…').waitFor({ state: 'visible' });
    const state = await sheetState();
    assert.equal(state.hasScrollView, false);
    assert.equal(state.mode, 'static');
    assertNoStaticCollapse(await rootLayout());
  });
  await check('派单79 N7: 清除失败——脱敏错误展示并回查看态，根容器无 flex:1 塌陷', async () => {
    await goalSheet.page.evaluate(text => window.nativeSeedGoal('a1', text), SHORT_GOAL);
    await goalPanelLoc().waitFor({ state: 'visible' });
    await goalSheet.page.evaluate(() => window.nativeFailNextGoalRpc('宿主暂时不可写 password=hunter2hunter2'));
    await goalPress('清除会话目标').click();
    await goalPress('确认清除会话目标').click();
    await goalSheet.page.getByText('[REDACTED]').waitFor({ state: 'visible' });
    const text = await goalPanelLoc().textContent();
    assert.ok(!text.includes('hunter2hunter2'), 'the raw secret never renders');
    assertNoStaticCollapse(await rootLayout());
  });
  await check('派单79 N8: goal 已空但退出发送失败——脱敏错误+关闭按钮，无读取占位、无塌陷（R2-G5-04）', async () => {
    await goalSheet.page.evaluate(() => window.nativeFailNextGoalRpc('目标已删除，但退出指令发送失败：宿主暂时不可用 token=abcdefghijklmnop', { clearGoal: true }));
    await goalPress('清除会话目标').click();
    await goalPress('确认清除会话目标').click();
    await goalSheet.page.getByText('目标已删除，但退出指令发送失败').waitFor({ state: 'visible' });
    const text = await goalPanelLoc().textContent();
    assert.ok(text.includes('[REDACTED]'));
    assert.ok(!text.includes('abcdefghijklmnop'));
    assert.ok(!text.includes('正在读取会话目标'), 'no misleading loading placeholder');
    assertNoStaticCollapse(await rootLayout());
    await goalPress('关闭目标面板').click();
    assert.equal(await goalPanelLoc().count(), 0);
    assert.deepEqual(goalSheet.errors, []);
  });
  // ---- 派单 106-A：移动端边界与异常用例（面板只读反向锁定/远程 revision 刷新/全屏编辑屏保存失败保留草稿/暂停继续切换与失败）----
  await check('派单106-A N9: 面板只读反向锁定——查看/确认清除双态零输入框/零保存/零通知开关（compact）', async () => {
    await goalSheet.page.evaluate(text => { window.nativeSeedGoal('a1', text); window.nativeReopenGoalSheet(); }, SHORT_GOAL);
    await goalPanelLoc().waitFor({ state: 'visible' });
    const assertReadOnly = async () => {
      assert.equal(await goalSheet.page.getByRole('textbox', { name: '会话目标全文' }).count(), 0);
      assert.equal(await goalPress('编辑会话目标').count(), 0);
      assert.equal(await goalPress('保存会话目标').count(), 0);
      assert.equal(await goalPress('取消编辑会话目标').count(), 0);
      assert.equal(await goalSheet.page.getByRole('switch', { name: '保存后立即通知会话按新目标执行' }).count(), 0);
      assert.equal(await goalPanelLoc().locator('[data-markdown="true"]').count(), 1);
    };
    await assertReadOnly(); // 查看态
    await goalPress('清除会话目标').click();
    await goalPress('确认清除会话目标').waitFor({ state: 'visible' });
    await assertReadOnly(); // 确认清除态
    await goalPress('取消清除').click();
    await assertReadOnly(); // 回到查看态
    await goalPanelLoc().getByText(SHORT_GOAL).waitFor({ state: 'visible' });
    assertNoStaticCollapse(await rootLayout());
  });
  await check('派单106-A N10: 远程 revision+1 广播——面板 Markdown 正文即时刷新，只读面板零 update RPC', async () => {
    const updatesBefore = await goalSheet.page.evaluate(() => window.nativeGoalCalls.filter(c => c.action === 'update').length);
    await goalSheet.page.evaluate(() => {
      const doc = window.nativeGoalDoc('a1');
      window.nativeSeedGoal('a1', '### 远程更新后的目标\n- 新里程碑生效', { revision: doc.revision + 1 });
    });
    await goalPanelLoc().locator('[data-md-block="heading"]').filter({ hasText: '远程更新后的目标' }).waitFor({ state: 'visible' });
    const scrollText = await goalSheet.page.evaluate(() => document.querySelector('[data-testid="goal-panel-scroll"]').textContent);
    assert.ok(scrollText.includes('新里程碑生效'), 'the new body renders immediately');
    assert.ok(!scrollText.includes(SHORT_GOAL), 'the old body is replaced');
    assert.equal(await goalSheet.page.evaluate(() => window.nativeGoalCalls.filter(c => c.action === 'update').length), updatesBefore, 'read-only panel never sends update');
    assert.equal(await goalSheet.page.getByRole('textbox', { name: '会话目标全文' }).count(), 0);
  });
  await check('派单106-A N11: 全屏编辑屏保存 RPC 失败脱敏提示错误且保留用户草稿不丢（移动端紧凑）', async () => {
    const goalEditFail = await openPage('?workbench=goal-edit');
    await goalEditFail.page.evaluate(() => window.nativeSeedGoal('a1', '原始权威目标正文'));
    const input = goalEditFail.page.getByRole('textbox', { name: '会话目标全文' });
    await input.waitFor({ state: 'visible' });
    await goalEditFail.page.evaluate(() => window.nativeFailNextGoalRpc('宿主暂时不可写 token=abcdefghijklmnop'));
    await input.fill('失败时保留的草稿');
    await goalEditFail.page.getByRole('button', { name: '保存会话目标', exact: true }).click();
    await goalEditFail.page.getByText('[REDACTED]').waitFor({ state: 'visible' });
    // 只查渲染根节点（body 的 textContent 会含内联 bundle 脚本里的夹具字面量，非渲染泄漏）。
    assert.ok(!(await goalEditFail.page.locator('#root').textContent()).includes('abcdefghijklmnop'), 'the raw secret never renders');
    assert.equal(await input.inputValue(), '失败时保留的草稿', 'the draft survives the failed save');
    assert.equal(await input.count(), 1, 'save failure keeps the editor mounted');
    assert.deepEqual(goalEditFail.errors, []);
    await goalEditFail.page.close();
  });
  await check('派单79 批注 N12: 暂停/继续连续切换；RPC 失败脱敏报错不崩且面板保持可用', async () => {
    for (let i = 0; i < 2; i++) {
      await goalPress('暂停目标模式').click();
      await goalPress('继续目标模式').waitFor({ state: 'visible' });
      await goalPress('继续目标模式').click();
      await goalPress('暂停目标模式').waitFor({ state: 'visible' });
    }
    const counts = await goalSheet.page.evaluate(() => ({ pause: window.nativeGoalCalls.filter(c => c.action === 'pause').length, resume: window.nativeGoalCalls.filter(c => c.action === 'resume').length }));
    assert.ok(counts.pause >= 3 && counts.resume >= 3, `N4 once + twice here: ${JSON.stringify(counts)}`);
    await goalSheet.page.evaluate(() => window.nativeFailNextGoalRpc('暂停失败 token=abcdefghijklmnop'));
    await goalPress('暂停目标模式').click();
    await goalPanelLoc().getByText('[REDACTED]').waitFor({ state: 'visible' });
    assert.ok(!(await goalPanelLoc().textContent()).includes('abcdefghijklmnop'));
    await goalPress('暂停目标模式').waitFor({ state: 'visible' });
    await goalPress('暂停目标模式').click();
    await goalPress('继续目标模式').waitFor({ state: 'visible' });
    assertNoStaticCollapse(await rootLayout());
  });
  // ---- 派单 83：移动端底抽屉滚到底部根治（先红后绿）----
  // 哨兵/长目标常量与测高助手已上移至 N1 之前（派单 106-A 起 N2/N3 也复用）。
  await check('派单83 N13: 8000 字长目标直接打开——长 Markdown 双态测高不锁 intrinsic、滚动器弹性、可滚到底部哨兵可见（派单91：哨兵在正文末尾、来源/历史零渲染；派单106-A：块级渲染、零编辑元素）', async () => {
    await goalSheet.page.evaluate(({ text, patch }) => { window.nativeSeedGoal('a1', text, patch); window.nativeReopenGoalSheet(); }, { text: LONG_GOAL_TEXT, patch: LONG_GOAL_PATCH });
    await goalPanelLoc().getByText('长目标段落').first().waitFor({ state: 'visible' });
    await assertLongGoalScrollsToBottom(goalSheet.page, '[data-testid="session-goal-panel"]');
    await assertGoalPinned(goalSheet.page);
    // 派单 106-A：长目标下同样零编辑入口，正文经官方 Markdown 块级渲染。
    assert.equal(await goalPress('编辑会话目标').count(), 0);
    assert.equal(await goalSheet.page.getByRole('textbox', { name: '会话目标全文' }).count(), 0);
    assert.equal(await goalPress('保存会话目标').count(), 0);
    assert.ok(await goalPanelLoc().locator('[data-md-block="list-item"]').count() > 0, 'long markdown goal must render list-item blocks');
    assertNoStaticCollapse(await rootLayout());
    const longM = await metricsOf(goalSheet.page);
    assert.equal(longM.intrinsicScrollHeight, false, 'long-goal view must not latch intrinsic: ' + JSON.stringify(longM));
    assert.equal(longM.flexible, true, 'long-goal view ScrollView must stay flexible: ' + JSON.stringify(longM));
    assert.deepEqual(goalSheet.errors, []);
  });
  await check('派单83 N14: 长目标四条路径（短目标更新变长 / !goal 加载态过渡 / 确认清除取消返回查看态 / 直接打开）均可滚到底部哨兵可见（派单91：哨兵在正文末尾、来源/历史零渲染；派单106-A：Markdown 渲染）', async () => {
    const panelSel = '[data-testid="session-goal-panel"]';
    // 路径 1：50 字短目标动态贴合（resolvedHeight<640），再更新为 8000 字长目标——ScrollView 不重挂，锁存绝不发生。
    await goalSheet.page.evaluate(text => { window.nativeSeedGoal('a1', text); window.nativeReopenGoalSheet(); }, SHORT_GOAL);
    await goalPanelLoc().getByText(SHORT_GOAL).waitFor({ state: 'visible' });
    await goalSheet.page.waitForTimeout(150);
    const shortMetrics = await metricsOf(goalSheet.page);
    assert.equal(shortMetrics.hasScrollView, true);
    assert.equal(shortMetrics.intrinsicScrollHeight, false, 'short goal must not latch intrinsic: ' + JSON.stringify(shortMetrics));
    assert.ok(shortMetrics.frameHeight < 640, 'short goal must fit dynamically (<640): ' + JSON.stringify(shortMetrics));
    await goalSheet.page.evaluate(({ text, patch }) => window.nativeSeedGoal('a1', text, patch), { text: LONG_GOAL_TEXT, patch: LONG_GOAL_PATCH });
    await goalPanelLoc().getByText('长目标段落').first().waitFor({ state: 'visible' });
    await assertLongGoalScrollsToBottom(goalSheet.page, panelSel);
    await assertGoalPinned(goalSheet.page);
    // 路径 2：!goal 加载态（无 ScrollView，静态测高无塌陷）过渡到长目标。
    await goalSheet.page.evaluate(() => { window.nativeRemoveGoal('a1'); window.nativeReopenGoalSheet(); });
    await goalPanelLoc().getByText('正在读取会话目标…').waitFor({ state: 'visible' });
    await goalSheet.page.waitForTimeout(120);
    await assertSheetInvariants(goalSheet.page, panelSel);
    await goalSheet.page.evaluate(({ text, patch }) => window.nativeSeedGoal('a1', text, patch), { text: LONG_GOAL_TEXT, patch: LONG_GOAL_PATCH });
    await goalPanelLoc().getByText('长目标段落').first().waitFor({ state: 'visible' });
    await assertLongGoalScrollsToBottom(goalSheet.page, panelSel);
    // 路径 3：确认清除态取消返回查看态（派单 106-A：双态共用骨架，ScrollView 零卸载/零重挂载）后仍可滚到底。
    const beforeConfirm = await metricsOf(goalSheet.page);
    await goalPress('清除会话目标').click();
    await goalPress('确认清除会话目标').waitFor({ state: 'visible' });
    await goalPress('取消清除').click();
    await goalPanelLoc().getByText('长目标段落').first().waitFor({ state: 'visible' });
    const afterConfirm = await metricsOf(goalSheet.page);
    assert.equal(afterConfirm.scrollMountCount, beforeConfirm.scrollMountCount, 'confirm-delete roundtrip must not remount ScrollView');
    assert.equal(afterConfirm.scrollUnmountCount, beforeConfirm.scrollUnmountCount, 'confirm-delete roundtrip must not unmount ScrollView');
    await assertLongGoalScrollsToBottom(goalSheet.page, panelSel);
    // 路径 4：直接打开长目标（重开面板）。
    await goalSheet.page.evaluate(({ text, patch }) => { window.nativeSeedGoal('a1', text, patch); window.nativeReopenGoalSheet(); }, { text: LONG_GOAL_TEXT, patch: LONG_GOAL_PATCH });
    await goalPanelLoc().getByText('长目标段落').first().waitFor({ state: 'visible' });
    await assertLongGoalScrollsToBottom(goalSheet.page, panelSel);
    assert.deepEqual(goalSheet.errors, []);
  });
  await check('派单106-A N15: 长 Markdown 目标 + 软键盘 300px——可用高度缩减后仍不锁 intrinsic、可滚到底哨兵可见、顶底钉住不裁切', async () => {
    await goalSheet.page.evaluate(({ text, patch }) => { window.nativeSeedGoal('a1', text, patch); window.nativeReopenGoalSheet(); }, { text: LONG_GOAL_TEXT, patch: LONG_GOAL_PATCH });
    await goalPanelLoc().getByText('长目标段落').first().waitFor({ state: 'visible' });
    const beforeKeyboard = await metricsOf(goalSheet.page);
    await goalSheet.page.evaluate(() => window.nativeSetSheetKeyboardHeight(300));
    await goalSheet.page.waitForTimeout(180);
    const m = await metricsOf(goalSheet.page);
    assert.equal(m.hasScrollView, true, 'view + keyboard keeps ScrollView mounted');
    assert.equal(m.intrinsicScrollHeight, false, 'view + keyboard must not latch intrinsic: ' + JSON.stringify(m));
    assert.equal(m.flexible, true, 'view + keyboard ScrollView must stay flexible: ' + JSON.stringify(m));
    assert.equal(m.keyboardHeight, 300);
    assert.ok(m.maxHeight <= 640 - 300 + 1, 'maxHeight must shrink by keyboard height: ' + JSON.stringify(m));
    assert.equal(m.scrollMountCount, beforeKeyboard.scrollMountCount, 'keyboard rise must not remount ScrollView: ' + JSON.stringify(m));
    assert.equal(m.scrollUnmountCount, beforeKeyboard.scrollUnmountCount, 'keyboard rise must not unmount ScrollView: ' + JSON.stringify(m));
    // 缩减后的抽屉内：正文仍可滚到底、末尾哨兵严格可见，顶部按钮与底部元信息钉住不裁切。
    await assertLongGoalScrollsToBottom(goalSheet.page, '[data-testid="session-goal-panel"]');
    await assertGoalPinned(goalSheet.page);
    // 软键盘下可直接物理点击暂停（顶部按钮不被键盘裁切，点击生效切「继续」）。
    await goalPress('暂停目标模式').click();
    await goalSheet.page.waitForFunction(() => window.nativeGoalCalls.some(c => c.action === 'pause'));
    await goalPress('继续目标模式').waitFor({ state: 'visible' });
    await goalPress('继续目标模式').click();
    await goalSheet.page.waitForFunction(() => window.nativeGoalCalls.filter(c => c.action === 'resume').length >= 1);
    await goalSheet.page.evaluate(() => window.nativeSetSheetKeyboardHeight(0));
    assert.deepEqual(goalSheet.errors, []);
  });
  await goalSheet.page.close();
  // ---- 派单 100-C SW-1（N20）：全屏目标编辑屏远程 revision+1 草稿保护（移动端紧凑布局）----
  const goalEditPage = await openPage('?workbench=goal-edit');
  await check('派单100-C N20: 全屏编辑屏远程 revision+1——未保存草稿保留且温和提示；保存后提示清空；未修改草稿静默同步', async () => {
    await goalEditPage.page.evaluate(() => window.nativeSeedGoal('a1', '原始权威目标正文', { revision: 2 }));
    const input = goalEditPage.page.getByRole('textbox', { name: '会话目标全文' });
    await input.waitFor({ state: 'visible' });
    await goalEditPage.page.waitForFunction(() => document.querySelector('textarea')?.value === '原始权威目标正文');
    await input.fill('用户正在编辑的草稿');
    // 模拟远程 revision+1（AI session_goal_update 或另一端编辑）：宿主写 metadata 后广播。
    await goalEditPage.page.evaluate(() => {
      const doc = window.nativeGoalDoc('a1');
      window.nativeSeedGoal('a1', '远程更新后的最新正文', { revision: doc.revision + 1, history: [...(doc.history ?? []), { text: '远程更新后的最新正文', changeNote: 'AI 整理更新', source: 'ai', at: Date.now() }] });
    });
    await goalEditPage.page.getByText('目标已被更新，已保留你的当前草稿，保存将覆盖最新正文').waitFor({ state: 'visible' });
    assert.equal(await input.inputValue(), '用户正在编辑的草稿', 'the unsaved draft must survive the remote revision bump');
    await goalEditPage.page.getByRole('button', { name: '保存会话目标', exact: true }).click();
    await goalEditPage.page.waitForFunction(() => window.nativeGoalCalls.some(c => c.action === 'update' && c.text === '用户正在编辑的草稿'));
    await goalEditPage.page.waitForFunction(() => !document.body.textContent.includes('目标已被更新'));
    assert.equal(await input.inputValue(), '用户正在编辑的草稿');
    // 未修改草稿（draft === baseText）：再次远程更新静默同步最新正文，无提示。
    await goalEditPage.page.evaluate(() => {
      const doc = window.nativeGoalDoc('a1');
      window.nativeSeedGoal('a1', '第二次远程静默更新', { revision: doc.revision + 1 });
    });
    await goalEditPage.page.waitForFunction(() => document.querySelector('textarea')?.value === '第二次远程静默更新');
    assert.equal(await goalEditPage.page.getByText(/目标已被更新/).count(), 0, 'an unmodified draft syncs silently without a notice');
    assert.deepEqual(goalEditPage.errors, []);
  });
  await goalEditPage.page.close();
  // ---- 派单 120-B N21 (SW-03): 清除目标保留 active:false/status:deleted 后打开全屏编辑屏走 set ----
  const goalEditClosed = await openPage('?workbench=goal-edit');
  await check('派单120-B N21 (SW-03): 清除目标保留 active:false/status:deleted/continuationCount:30 后打开全屏编辑屏——走设置会话目标与 action:set', async () => {
    await goalEditClosed.page.evaluate(() => window.nativeSeedGoal('a1', '已清除的旧目标正文', { active: false, status: 'deleted', continuationCount: 30, origin: 'ai', loop: undefined }));
    await goalEditClosed.page.getByText('设置会话目标').waitFor({ state: 'visible' });
    assert.ok(!(await goalEditClosed.page.locator('#root').textContent()).includes('编辑会话目标'));
    const input = goalEditClosed.page.getByRole('textbox', { name: '会话目标全文' });
    assert.equal(await input.inputValue(), '');
    const setBefore = await goalEditClosed.page.evaluate(() => window.nativeGoalCalls.filter(c => c.action === 'set').length);
    const updateBefore = await goalEditClosed.page.evaluate(() => window.nativeGoalCalls.filter(c => c.action === 'update').length);
    await input.fill('移动端清除后新建目标');
    await goalEditClosed.page.getByRole('button', { name: '保存会话目标', exact: true }).click();
    await goalEditClosed.page.waitForFunction(n => window.nativeGoalCalls.filter(c => c.action === 'set').length === n + 1, setBefore);
    assert.equal(await goalEditClosed.page.evaluate(() => window.nativeGoalCalls.filter(c => c.action === 'update').length), updateBefore);
    const doc = await goalEditClosed.page.evaluate(() => window.nativeGoalDoc('a1'));
    assert.equal(doc.continuationCount, 0);
    assert.equal(doc.active, true);
    await goalEditClosed.page.evaluate(() => window.nativeRemoveGoal('a1'));
    assert.deepEqual(goalEditClosed.errors, []);
  });
  await goalEditClosed.page.close();
  // ---- 派单 83 N16：RequirementPanel 移动底抽屉同类滚动根治 ----
  const reqSheet = await openPage('?workbench=requirements');
  const reqPanelSel = '[data-testid="requirement-checklist-panel"]';
  const reqPanelLoc = () => reqSheet.page.locator(reqPanelSel);
  const reqItems = n => Array.from({ length: n }, (_, i) => ({ title: '第' + (i + 1) + '条需求：持续验收项目标 ' + (i + 1), status: i === 0 || i === 1 ? 'done' : 'pending', latestNote: '进展备注 ' + (i + 1) }));
  await check('派单83 N16: 需求面板移动底抽屉——2 条短列表贴合不锁 intrinsic，30 条长列表可滚到底 R30 可见、清理栏钉顶、展开关单生效', async () => {
    // 先 2 条短列表（含 1 条已完成以展示清理栏）：动态贴合且 intrinsic=false。
    await reqSheet.page.evaluate(items => window.nativeSeedRequirements('a1', items), reqItems(2));
    await reqPanelLoc().waitFor({ state: 'visible' });
    await reqSheet.page.waitForTimeout(150);
    const shortM = await metricsOf(reqSheet.page);
    assert.equal(shortM.hasScrollView, true);
    assert.equal(shortM.intrinsicScrollHeight, false, 'short requirement list must not latch intrinsic: ' + JSON.stringify(shortM));
    assert.ok(shortM.frameHeight < 640, 'short list must fit dynamically (<640): ' + JSON.stringify(shortM));
    // 再 30 条长列表（R1–R30，含 2 条已完成）：不锁 intrinsic、可滚余量>50、滚到底 R30 严格可见、清理栏钉顶。
    await reqSheet.page.evaluate(items => window.nativeSeedRequirements('a1', items), reqItems(30));
    await reqSheet.page.getByRole('button', { name: /^R30 / }).waitFor({ state: 'visible' });
    await reqSheet.page.waitForTimeout(150);
    await assertSheetInvariants(reqSheet.page, reqPanelSel);
    const before = await scrollOf(reqSheet.page, reqPanelSel);
    assert.ok(before && before.scrollHeight > before.clientHeight + 50, '30-item list must overflow by >50px: ' + JSON.stringify(before));
    const clearBar = reqSheet.page.getByRole('button', { name: '清理已完成和已取消的需求', exact: true });
    await assertInsideSheet(reqSheet.page, clearBar, 'clear bar before scroll');
    await reqSheet.page.evaluate(sel => { const el = document.querySelector(sel + ' [data-scrollview="true"]'); el.scrollTop = el.scrollHeight; }, reqPanelSel);
    await reqSheet.page.waitForTimeout(80);
    const after = await scrollOf(reqSheet.page, reqPanelSel);
    assert.ok(after.scrollTop > 0, 'requirement list must actually scroll: ' + JSON.stringify(after));
    assert.ok(after.scrollTop + after.clientHeight >= after.scrollHeight - 2, 'requirement list must reach bottom: ' + JSON.stringify(after));
    await assertInsideSheet(reqSheet.page, reqSheet.page.getByRole('button', { name: /^R30 / }), 'R30 after scroll');
    await assertInsideSheet(reqSheet.page, clearBar, 'clear bar pinned after scroll');
    // 点击 R30 展开并「标记完成 R30」生效（RPC set_status）。
    await reqSheet.page.getByRole('button', { name: /^R30 / }).click();
    await reqSheet.page.getByRole('button', { name: '标记完成 R30', exact: true }).waitFor({ state: 'visible' });
    await reqSheet.page.getByRole('button', { name: '标记完成 R30', exact: true }).click();
    await reqSheet.page.waitForFunction(() => window.nativeRequirementCalls.some(c => c.action === 'set_status' && c.itemId === 'R30' && c.status === 'done'));
    await reqSheet.page.getByRole('button', { name: /^R30 .*已完成/ }).waitFor({ state: 'visible' });
    assert.deepEqual(reqSheet.errors, []);
  });
  await reqSheet.page.close();
  // ---- 派单 89-B（R3-G4-01）：原生 RPC 替身契约保真回归（与 browser G14/G15/R6 同型，对齐真实 engine/service）----
  const rpcSheet = await openPage('?workbench=goal');
  await check('派单89-B N17 / R109: set 仅活跃旧目标保留 createdAt/revision+1 并清旧执行事实；已关闭或归档旧目标重设为全新目标 createdAt=now、revision 仍递增', async () => {
    // R109（240-Q r2）：与 engine.buildActiveGoalDoc 同口径——仅 goalVisible(existing)（active 且未归档）
    // 沿用旧 createdAt 与旧文档基底；completed/deleted/cancelled/archived 旧目标从 newGoalDoc 同形 fresh 文档开始。
    const stale = {
      origin: 'ai', rationale: '旧理由', triggerMessageId: 'msg-old',
      history: [{ source: 'ai', changeNote: '旧修订', text: '更旧目标', at: 1 }],
      loop: { state: 'stalled', reason: 'user_paused', since: 1, attempts: 0, lastTurnId: 't-old' },
      paused: true,
      obstruction: { reason: 'turn_failed', since: 1 },
      retryPlan: { id: 'plan-old', at: 2, reason: 'turn_failed', failures: 2, firstFailureAt: 1, mode: 'transient' },
      failureStreak: { count: 2, firstFailureAt: 1, kind: 'transient' },
      recentContinuations: [1, 2],
      noProgressCount: 2,
      continuedTurnIds: ['t-old'],
      continuationIntent: { key: 'intent-old', turnId: 't-old', at: 1, messageId: 'session-workbench:goal-continue:a1:r1-c1-deadbeef:n1', text: '旧续跑', action: 'goal-continue', attempts: 1, lastAttemptAt: 1 },
      awaitingAutoTurn: true,
      autoTurn: { turnId: 't-old', requirementDigest: 'old-req', childDigest: 'old-child' },
      resumeRequestedAt: 1,
      lastSwitchId: 'switch-old',
      switchRelay: { id: 'provider:1:n1', at: 1 },
      remoteWait: { hosts: [{ serverId: 'srv-old', label: '旧主机', connectedAt: null }] },
      waitingLocal: true,
      requirementWake: { remindedFingerprint: 'fp-old', remindedAt: 1, remindedCount: 1, remindedTurnId: 't-old', pending: { fingerprint: 'fp-old', messageId: 'session-workbench:goal-requirement-wake:a1:fp-old:n1', text: '旧提醒', at: 1, attempts: 0, deadline: 2 } },
      lastTurn: { turnId: 't-old', outcome: 'failed', at: 1, message: '旧错误' },
      baselineTurnId: 't-old', baselineAt: 1,
      lastContinuedTurnId: 't-old', continuationCount: 7,
      lastActiveProvider: 'antigravity', lastActiveModel: 'gemini-old', maxContinuations: 30,
    };
    const seeded = await rpcSheet.page.evaluate(({ stale }) => {
      const old = Date.now() - 60_000;
      return window.nativeSeedGoal('a1', '旧目标', { ...stale, revision: 4, createdAt: old, updatedAt: old });
    }, { stale });
    const doc = (await rpcSheet.page.evaluate(() => window.nativeCallGoalRpc({ agentId: 'a1', action: 'set', text: '新目标' }))).goal;
    assert.equal(doc.continuationCount, 0, 'active replace must reset continuationCount to 0');
    assert.equal(doc.lastContinuedTurnId, null, 'active replace must reset lastContinuedTurnId');
    assert.equal(doc.nativeGoalProvider, null);
    assert.equal(doc.loop, undefined, 'active replace must clear legacy loop');
    assert.equal(doc.origin, 'user');
    assert.equal(doc.rationale, undefined);
    assert.equal(doc.triggerMessageId, undefined);
    assert.equal(doc.history, undefined, 'active replace must clear revision history');
    assert.equal(doc.revision, seeded.revision + 1);
    assert.equal(doc.createdAt, seeded.createdAt, 'active replace must preserve createdAt');
    assert.equal(doc.active, true); assert.equal(doc.status, 'active'); assert.equal(doc.archivedAt, null);
    assert.equal(doc.noProgressCount, 0, 'active replace must reset noProgressCount');
    for (const key of ['paused', 'obstruction', 'retryPlan', 'failureStreak', 'recentContinuations', 'continuedTurnIds', 'continuationIntent', 'awaitingAutoTurn', 'autoTurn', 'resumeRequestedAt', 'remoteWait', 'waitingLocal', 'requirementWake', 'lastTurn', 'baselineTurnId', 'baselineAt']) {
      assert.equal(doc[key], undefined, `active replace must clear ${key}`);
    }
    // 关闭（deleted/completed/cancelled）或归档旧目标：revision 单调递增、createdAt 取新 now、旧事实全部清空。
    await rpcSheet.page.evaluate(() => window.nativeCallGoalRpc({ agentId: 'a1', action: 'delete' }));
    const deleted = await rpcSheet.page.evaluate(() => window.nativeGoalDoc('a1'));
    assert.equal(deleted.active, false);
    const closedCases = [
      { label: 'deleted', patch: { active: false, status: 'deleted' }, archived: false },
      { label: 'completed', patch: { active: false, status: 'completed' }, archived: false },
      { label: 'cancelled', patch: { active: false, status: 'cancelled' }, archived: false },
      { label: 'archived', patch: { active: true, status: 'active' }, archived: true },
    ];
    const freshClearedKeys = ['loop', 'paused', 'obstruction', 'retryPlan', 'failureStreak', 'recentContinuations', 'continuedTurnIds', 'continuationIntent', 'awaitingAutoTurn', 'autoTurn', 'resumeRequestedAt', 'lastSwitchId', 'switchRelay', 'remoteWait', 'waitingLocal', 'requirementWake', 'lastTurn', 'baselineTurnId', 'baselineAt', 'rationale', 'triggerMessageId', 'history', 'maxContinuations'];
    for (const closedCase of closedCases) {
      const closed = await rpcSheet.page.evaluate(({ stale, label, patch, archived }) => {
        const old = Date.now() - 120_000;
        return window.nativeSeedGoal('a1', `${label} 旧目标`, { ...stale, ...patch, archivedAt: archived ? old : null, revision: 9, createdAt: old, updatedAt: old });
      }, { stale, ...closedCase });
      const beforeReset = await rpcSheet.page.evaluate(() => Date.now());
      const revived = (await rpcSheet.page.evaluate(({ label }) => window.nativeCallGoalRpc({ agentId: 'a1', action: 'set', text: `${label} 新目标` }), { label: closedCase.label })).goal;
      assert.equal(revived.revision, closed.revision + 1, `${closedCase.label}: revision must stay monotonic`);
      assert.ok(revived.createdAt >= beforeReset, `${closedCase.label}: fresh goal createdAt must be the new now`);
      assert.ok(revived.createdAt > closed.createdAt, `${closedCase.label}: createdAt must not inherit the closed/archived old doc value`);
      assert.equal(revived.active, true); assert.equal(revived.status, 'active'); assert.equal(revived.archivedAt, null);
      assert.equal(revived.text, `${closedCase.label} 新目标`);
      assert.equal(revived.origin, 'user');
      assert.equal(revived.continuationCount, 0);
      assert.equal(revived.noProgressCount, 0);
      assert.equal(revived.lastContinuedTurnId, null);
      assert.equal(revived.nativeGoalProvider, null);
      assert.equal(revived.lastActiveProvider, null, `${closedCase.label}: fresh goal must not inherit old provider`);
      assert.equal(revived.lastActiveModel, null);
      for (const key of freshClearedKeys) assert.equal(revived[key], undefined, `${closedCase.label}: fresh goal must clear old ${key}`);
    }
    await rpcSheet.page.evaluate(() => window.nativeRemoveGoal('a1'));
  });
  await check('派单89-B N18: update 历史末条为新正文/默认 changeNote/上限 20/复活非生效文档/无文档拒绝（engine.control update 契约）', async () => {
    await rpcSheet.page.evaluate(() => window.nativeSeedGoal('a1', '目标甲'));
    const r1 = (await rpcSheet.page.evaluate(() => window.nativeCallGoalRpc({ agentId: 'a1', action: 'update', text: '目标乙', changeNote: '   ' }))).goal;
    const h1 = r1.history.at(-1);
    assert.equal(h1.text, '目标乙', 'history entry must carry the NEW text, not the old one');
    assert.equal(h1.changeNote, '用户手动编辑目标');
    assert.equal(h1.source, 'user');
    const r2 = (await rpcSheet.page.evaluate(() => window.nativeCallGoalRpc({ agentId: 'a1', action: 'update', text: '目标丙', changeNote: '  第二次修订  ' }))).goal;
    assert.equal(r2.history.at(-1).text, '目标丙');
    assert.equal(r2.history.at(-1).changeNote, '第二次修订');
    await rpcSheet.page.evaluate(() => window.nativeSeedGoal('a1', '目标 v20', {
      history: Array.from({ length: 20 }, (_, i) => ({ source: 'user', changeNote: `第 ${i} 次修订`, text: `目标 v${i}`, at: i + 1 })),
    }));
    const capped = (await rpcSheet.page.evaluate(() => window.nativeCallGoalRpc({ agentId: 'a1', action: 'update', text: '目标 v21', changeNote: '第 21 次修订' }))).goal;
    assert.equal(capped.history.length, 20);
    assert.equal(capped.history.at(-1).text, '目标 v21');
    assert.equal(capped.history[0].changeNote, '第 1 次修订');
    // SW-03 契约修订：非生效文档必须被 update 拒绝（防旧计数/旧来源复活），不得复活。
    await rpcSheet.page.evaluate(() => window.nativeCallGoalRpc({ agentId: 'a1', action: 'delete' }));
    const errClosed = await rpcSheet.page.evaluate(async () => {
      try { await window.nativeCallGoalRpc({ agentId: 'a1', action: 'update', text: '复活正文' }); return null; }
      catch (e) { return e.message; }
    });
    assert.ok(errClosed && errClosed.includes('没有生效'), 'closed-doc update must reject with SW-03 message');
    assert.equal((await rpcSheet.page.evaluate(() => window.nativeGoalDoc('a1'))).active, false);
    await rpcSheet.page.evaluate(() => window.nativeRemoveGoal('a1'));
    const err = await rpcSheet.page.evaluate(async () => {
      try { await window.nativeCallGoalRpc({ agentId: 'a1', action: 'update', text: 'x' }); return null; }
      catch (e) { return e.message; }
    });
    assert.ok(err && err.includes('没有会话目标'), 'no-doc update must reject with the engine message');
    await rpcSheet.page.evaluate(() => window.nativeRemoveGoal('a1'));
  });
  await check('派单89-B N19: 需求 set_status 写 latestNote/同状态幂等/未知编号与已归档报错（service.setStatus 契约）', async () => {
    await rpcSheet.page.evaluate(() => window.nativeSeedRequirements('a1', [
      { title: '需求一', status: 'in_progress' },
      { title: '需求二', status: 'pending' },
    ]));
    const errUnknown = await rpcSheet.page.evaluate(async () => {
      try { await window.nativeCallRequirementRpc({ agentId: 'a1', action: 'set_status', itemId: 'R99', status: 'done' }); return null; }
      catch (e) { return e.message; }
    });
    assert.ok(errUnknown && errUnknown.includes('R99') && errUnknown.includes('R1') && errUnknown.includes('R2'));
    const v0 = await rpcSheet.page.evaluate(() => window.nativeCallRequirementRpc({ agentId: 'a1', action: 'get' }));
    const before = v0.items.find(item => item.id === 'R1');
    const done = await rpcSheet.page.evaluate(() => window.nativeCallRequirementRpc({ agentId: 'a1', action: 'set_status', itemId: 'R1', status: 'done' }));
    const r1 = done.items.find(item => item.id === 'R1');
    assert.equal(r1.latestNote, '用户手动标记完成');
    assert.equal(r1.revision, before.revision + 1);
    const again = await rpcSheet.page.evaluate(() => window.nativeCallRequirementRpc({ agentId: 'a1', action: 'set_status', itemId: 'R1', status: 'done' }));
    assert.equal(again.items.find(item => item.id === 'R1').revision, r1.revision, 'same-status must be idempotent');
    const cancelled = await rpcSheet.page.evaluate(() => window.nativeCallRequirementRpc({ agentId: 'a1', action: 'set_status', itemId: 'R2', status: 'cancelled' }));
    assert.equal(cancelled.items.find(item => item.id === 'R2').latestNote, '用户手动取消');
    await rpcSheet.page.evaluate(() => {
      const doc = window.nativeRequirementDoc('a1');
      window.nativeSetAgentMetadata('a1', { 'session-workbench-requirements': { ...doc, archivedAt: Date.now() } });
    });
    const errArchived = await rpcSheet.page.evaluate(async () => {
      try { await window.nativeCallRequirementRpc({ agentId: 'a1', action: 'set_status', itemId: 'R1', status: 'done' }); return null; }
      catch (e) { return e.message; }
    });
    assert.ok(errArchived && errArchived.includes('已归档'));
    await rpcSheet.page.evaluate(() => window.nativeRemoveRequirements('a1'));
    const errNoDoc = await rpcSheet.page.evaluate(async () => {
      try { await window.nativeCallRequirementRpc({ agentId: 'a1', action: 'set_status', itemId: 'R1', status: 'done' }); return null; }
      catch (e) { return e.message; }
    });
    assert.ok(errNoDoc && errNoDoc.includes('不存在'));
    await rpcSheet.page.evaluate(() => window.nativeRemoveRequirements('a1'));
    assert.deepEqual(rpcSheet.errors, []);
  });
  await rpcSheet.page.close();
  // ---- 派单 135-B R1：移动端既有界面真实主题可读性自动断言（浅/深）+ 截图 ----
  // SW-R46-03：默认证据收回系统临时目录，绝不默认写入/覆写仓外战役证据；仅显式传 R1_EVIDENCE_DIR 才写指定路径。
  const r1EvidenceDir = process.env.R1_EVIDENCE_DIR?.trim() || join(tmpdir(), 'session-workbench-r1-evidence');
  await mkdir(r1EvidenceDir, { recursive: true });
  const readableSheet = await openPage('?workbench=goal');
  await readableSheet.page.evaluate(() => window.nativeSeedGoal('a1', '### 目标\n- 完成多选卡片可读性根治\n- 真实主题令牌'));
  await readableSheet.page.waitForSelector('[data-bottom-sheet]');
  for (const mode of ['light', 'dark']) {
    await check(`原生可读性（${mode}）：目标面板每个可见文字节点对比度达标（正文≥4.5/次要≥3）`, async () => {
      await readableSheet.page.evaluate(m => window.nativeSetTheme(m), mode);
      await readableSheet.page.waitForTimeout(200);
      const mutedRgb = hexToRgb((mode === 'dark' ? darkTheme : lightTheme).colors.foregroundMuted);
      const result = await readableSheet.page.evaluate(scanReadability, { mutedRgb, roots: ['[data-bottom-sheet]'] });
      assert.ok(result.scanned > 0, '应扫描到可见文字节点');
      assert.deepEqual(result.violations, [], `${mode} 主题可读性违规：${JSON.stringify(result.violations)}`);
      await readableSheet.page.screenshot({ path: join(r1EvidenceDir, `native-${mode}.png`), fullPage: true });
    });
  }
  await readableSheet.page.close();
  console.log(`PASS native React lifecycle: ${count} checks (streaming skip, selection menu present/absent/broken, official attachment sync, manager, external removal, remote device push/clear, manual fallback, dispatch106a goal official-Markdown read-only panel + full click chain, dispatch83 mobile scroll-to-bottom root fix N13-N16)`);
} catch (error) {
  console.error('Page errors captured above; native ops:', error.message);
  throw error;
} finally {
  // SW-R46-05（移植 browser.mjs SW-01，派单 134-C）：有界、故障隔离收尾。close 瞬时竞态绝不把主结果
  // 翻成非确定退出码，也绝不吞掉主流程自身失败（上方 catch 原样重抛；本 finally 永不抛出）。
  const teardownNotes = [];
  const closeWithTimeout = async (label, fn, { ms = 5000, onTimeout } = {}) => {
    let timer;
    let timedOut = false;
    try {
      await Promise.race([
        Promise.resolve().then(fn),
        new Promise((_, reject) => { timer = setTimeout(() => { timedOut = true; reject(new Error(`${label} timed out after ${ms}ms`)); }, ms); }),
      ]);
    } catch (err) {
      if (timedOut && onTimeout) { try { onTimeout(); } catch { /* best-effort */ } }
      const detail = String(err instanceof Error ? err.message : err).split(homedir()).join('~');
      teardownNotes.push(`${label}: ${sanitizeError(detail)}`);
    } finally {
      clearTimeout(timer);
    }
  };
  const killBrowser = () => browser.process()?.kill('SIGKILL');
  await closeWithTimeout('browser.close', async () => {
    try {
      await browser.close();
    } catch (err) {
      try { killBrowser(); } catch { /* 进程可能已退出 */ }
      throw err;
    }
  }, { onTimeout: killBrowser });
  server.closeAllConnections?.();
  await closeWithTimeout('server.close', () => new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))));
  if (teardownNotes.length > 0) {
    console.warn(`native React lifecycle teardown diagnostics (main result unaffected): ${teardownNotes.join(' | ').slice(0, 300)}`);
  }
}
