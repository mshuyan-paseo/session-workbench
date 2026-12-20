import { build } from 'esbuild';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { launchHeadlessChromium } from './launch-chromium.mjs';

// Real React lifecycle with a native host double. Verifies the public-contract
// native flow (streaming skip, message entry, attachment sync both ways,
// manager, manual fallback) plus the isolated private-surface selection menu:
// present -> “批注” item appears and a selected fragment creates an annotation
// through the official attachment sync; absent/broken -> silent degradation.
const host = `
import React, { createContext, forwardRef, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { AnnotationStore } from './shared/store.ts';

export const Platform = { OS: 'ios', Version: 'test' };
const menuMode = new URLSearchParams(location.search).get('menu') ?? 'present';
const flat = style => Array.isArray(style) ? Object.assign({}, ...style.map(flat)) : typeof style === 'function' ? flat(style({ pressed: false })) : typeof style === 'object' ? style : {};
export const View = forwardRef(function View({ children, style, ...rest }, ref) {
  return <div ref={ref} data-testid={rest.testID} style={{ boxSizing: 'border-box', display: 'flex', flexDirection: 'column', alignItems: 'stretch', flexShrink: 0, ...flat(style) }} role={rest.accessibilityRole} aria-label={rest.accessibilityLabel}>{children}</div>;
});
export const Text = ({ children, style, accessibilityRole, accessibilityLabel }) => <span style={flat(style)} role={accessibilityRole} aria-label={accessibilityLabel}>{children}</span>;
export const Pressable = ({ children, style, onPress, disabled, accessibilityLabel, accessibilityRole }) => (
  <div role={accessibilityRole ?? 'button'} aria-label={accessibilityLabel} aria-disabled={disabled ? true : undefined} onClick={disabled ? undefined : onPress} style={{ boxSizing: 'border-box', display: 'flex', flexDirection: 'column', alignItems: 'stretch', flexShrink: 0, ...flat(style) }}>{children}</div>
);
export const Icon = ({ name }) => <span data-icon={name} />;

// Markdown double: in 'present'/'broken' modes it exposes the private native
// selection surface (viewConfig + canonical + setNativeProps) on a fake fiber
// branch attached to the owning plugin View, exactly the shape the isolated
// injector probes. In 'absent' mode nothing private is exposed. In 'late' mode
// it appears only once the test sets window.__nativeSurfaceReady, i.e. on a
// later render than the one the plugin first synced on.
export const Markdown = ({ children }) => {
  const attach = node => {
    if (!node || menuMode === 'absent') return;
    if (menuMode === 'late' && !window.__nativeSurfaceReady) return;
    const owner = node.parentElement;
    if (!owner || owner.__internalInstanceHandle) return;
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
    const hostFiber = { memoizedProps: baseProps, stateNode: { canonical }, child: null, sibling: null };
    const probe = { return: null, child: hostFiber, stateNode: {} };
    hostFiber.return = probe;
    const root = { stateNode: {} }; root.stateNode.current = root;
    probe.return = root;
    owner.__internalInstanceHandle = probe;
    node.__canonical = canonical;
  };
  return <div ref={attach} data-markdown="true">{children}</div>;
};
// ---- 派单 79：忠实还原 Paseo 0.22.1 MenuSurface P() / BottomSheetScope 双模式测高 ----
// 宿主模块 806/1506/1522：ScrollView 挂载经 registerScroll() 计数（A.current），
// hasScrollView = A.current > 0 决定「明确高度 0.8*windowHeight」还是「静态自动测高」
// （rawStaticMeasure { flexShrink: 0 } + rawSheetBodyClipped { flexShrink: 1, minHeight: 0, overflow: hidden }，无明确高度）。
const ScrollRegisterContext = createContext(null);
export const ScrollView = ({ children, style, testID }) => {
  const scope = useContext(ScrollRegisterContext);
  useEffect(() => {
    if (!scope) return undefined;
    scope.register();
    return () => scope.unregister();
  }, [scope]);
  const measure = node => {
    if (node && scope) {
      scope.reportLayoutHeight(node.getBoundingClientRect().height);
      scope.reportContentHeight(node.scrollHeight);
    }
  };
  return <div ref={measure} data-scrollview="true" data-testid={testID} style={{ boxSizing: 'border-box', display: 'flex', flexDirection: 'column', flexGrow: 1, flexShrink: 1, overflowY: 'auto', ...flat(style) }}>{children}</div>;
};
export function BottomSheetScope({ children, windowHeight = 800 }) {
  const A = useRef(0);
  const [mode, setMode] = useState('static');
  const scope = useMemo(() => ({
    register() { A.current += 1; setMode('scroll'); },
    unregister() { A.current = Math.max(0, A.current - 1); if (A.current === 0) setMode('static'); },
    reportLayoutHeight(h) { window.__sheetLayoutHeight = h; },
    reportContentHeight(h) { window.__sheetContentHeight = h; },
  }), []);
  window.__sheetState = () => ({ scrollCount: A.current, hasScrollView: A.current > 0, mode });
  return <ScrollRegisterContext.Provider value={scope}>
    <div data-bottom-sheet="true" data-sheet-mode={mode} style={mode === 'scroll'
      ? { boxSizing: 'border-box', height: 0.8 * windowHeight, display: 'flex', flexDirection: 'column', overflow: 'hidden' }
      : { boxSizing: 'border-box', flexShrink: 0, display: 'flex', flexDirection: 'column' }}>
      <div data-sheet-body-clipped="true" style={mode === 'scroll'
        ? { boxSizing: 'border-box', flexGrow: 1, flexShrink: 1, minHeight: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden' }
        : { boxSizing: 'border-box', flexShrink: 1, minHeight: 0, overflow: 'hidden', display: 'flex', flexDirection: 'column' }}>
        {children}
      </div>
    </div>
  </ScrollRegisterContext.Provider>;
}
export const Modal = ({ open, title, children }) => open ? createPortal(<div role="dialog" aria-label={title}>{children}</div>, document.body) : null;
Modal.Content = ({ children }) => <div>{children}</div>;
export const TextInput = ({ accessibilityLabel, defaultValue, value, onChangeText, placeholder, editable, style }) => (
  <textarea aria-label={accessibilityLabel} placeholder={placeholder} disabled={editable === false} style={{ boxSizing: 'border-box', ...flat(style) }}
    {...(value !== undefined ? { value } : { defaultValue })}
    onChange={event => onChangeText(event.target.value)} />
);
const toastErrors = window.__toastErrors = [], toasts = window.__toasts = [];
export const useToast = () => ({
  show(message, options) { toasts.push({ message, variant: options?.variant }); },
  error(message) { toastErrors.push(message); },
});
export const copyText = async () => {};
export const ComposerPill = ({ label, title, onPress }) => <button aria-label={title ?? label} onClick={onPress}>{label}</button>;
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
    if (failure.clearGoal) window.nativeRemoveGoal(input.agentId);
    return Promise.reject(new Error(failure.message));
  }
  const agentId = input.agentId;
  const existing = nativeGoalDoc(agentId);
  const now = Date.now();
  const write = doc => window.nativeSetAgentMetadata(agentId, { [NATIVE_GOAL_KEY]: doc });
  if (input.action === 'get') return Promise.resolve({ goal: existing });
  if (input.action === 'set') {
    const base = existing && existing.active ? existing : null;
    const doc = {
      version: 1, agentId, createdAt: now, continuationCount: 0, lastContinuedTurnId: null,
      maxContinuations: 30, lastActiveProvider: null, lastActiveModel: null, nativeGoalProvider: null, origin: 'user',
      ...(base || {}),
      active: true, status: 'active', archivedAt: null, text: input.text,
      revision: (base ? base.revision : 0) + 1, updatedAt: now,
    };
    write(doc);
    return Promise.resolve({ goal: doc });
  }
  if (input.action === 'update') {
    if (!existing || !existing.active) return Promise.reject(new Error('会话没有生效目标，无法更新'));
    const history = [...(existing.history || []), { text: existing.text, changeNote: input.changeNote || '', source: 'user', at: now }].slice(-20);
    const doc = { ...existing, text: input.text, revision: existing.revision + 1, updatedAt: now, history };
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
// 统一入口的目标/需求面板经 useRpc 调宿主（派单 79 起原生夹具真实挂载目标面板）。
export const useRpc = contract => async input => {
  if (contract.name === 'session-workbench.goal.control') return nativeGoalRpc(input);
  if (contract.name === 'requirement-checklist.control') return { visible: false, sessionState: 'active', items: [], summary: { total: 0, activeTotal: 0, pending: 0, inProgress: 0, waiting: 0, done: 0, cancelled: 0 }, updatedAt: null };
  return client.rpc(contract, input);
};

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
  colors: Object.fromEntries(['foreground', 'foregroundMuted', 'border', 'accent', 'accentForeground', 'surface0', 'surface1', 'surface2', 'statusSuccess', 'statusWarning', 'statusDanger'].map(key => [key, '#444'])),
  fontSize: { base: 14, sm: 12 },
};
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
  return <Renderer agentId="a1" host={hostProps} layout={layout} theme={theme} timestamp={new Date()} item={{ type: 'plugin', kind: 'chat-annotations', version: 1, data: { messageId, text } }} />;
}
export function ManualScreenHost() {
  useRevision();
  const screen = screens.find(s => s.id === 'manual-annotation');
  if (!screen) return null;
  const Component = screen.Component;
  return <Component theme={theme} layout={layout} host={hostProps} openScreen={() => {}} />;
}
`;
const fixture = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import contribute from './index.client.tsx';
import { client, Pills, PluginMessage, ManualScreenHost, BottomSheetScope, theme, layout } from 'native-test-host';
import { GoalPanel } from './client/goal/goal-panel';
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
} else {
  window.stopNativeAnnotations = contribute(client);
  function App() {
    return <>
      <PluginMessage messageId="m1" text="历史回复的第一段内容。" />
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
    return { flexGrow: Number(cs.flexGrow), flexShrink: Number(cs.flexShrink), flexBasis: cs.flexBasis, height: r.height };
  });
  const assertNoStaticCollapse = layout => {
    assert.ok(layout, 'panel root must exist');
    assert.ok(!(layout.flexGrow > 0 && layout.flexBasis === '0%'), 'root must not use flex:1 / flexBasis:0 (Yoga static-measure collapse to 0px): ' + JSON.stringify(layout));
    assert.ok(layout.height > 0, 'root pixel height must be > 0: ' + JSON.stringify(layout));
  };
  const goalPress = name => goalSheet.page.getByRole('button', { name, exact: true });
  const goalPanelLoc = () => goalSheet.page.locator('[data-testid="session-goal-panel"]');
  await check('派单79 N1: 查看→编辑 ScrollView 持续挂载（hasScrollView 恒 true）且根容器无 flex:1 静态塌陷', async () => {
    await goalSheet.page.evaluate(text => window.nativeSeedGoal('a1', text), SHORT_GOAL);
    await goalPanelLoc().waitFor({ state: 'visible' });
    await goalSheet.page.waitForFunction(() => window.__sheetState().hasScrollView === true);
    assert.equal((await sheetState()).mode, 'scroll');
    await goalPress('编辑会话目标').click();
    await goalSheet.page.getByRole('textbox', { name: '会话目标全文' }).waitFor({ state: 'visible' });
    const state = await sheetState();
    assert.equal(state.hasScrollView, true, 'edit mode must keep the ScrollView mounted (no hasScrollView true→false flip)');
    assert.equal(state.mode, 'scroll');
    assertNoStaticCollapse(await rootLayout());
    for (const locator of [
      goalSheet.page.getByText('编辑会话目标', { exact: true }),
      goalSheet.page.getByRole('textbox', { name: '会话目标全文' }),
      goalSheet.page.getByRole('switch', { name: '保存后立即通知会话按新目标执行' }),
      goalPress('返回目标详情'),
      goalPress('保存会话目标'),
    ]) {
      const handle = await locator.elementHandle();
      assert.ok(handle, 'edit element must exist');
      const height = await goalSheet.page.evaluate(el => el.getBoundingClientRect().height, handle);
      assert.ok(height > 0, 'edit element must have pixel height > 0 (never a white screen)');
    }
  });
  await check('派单79 N2: 编辑保存——RPC update 收到，切回查看态显示新目标且 ScrollView 仍挂载', async () => {
    await goalSheet.page.getByRole('textbox', { name: '会话目标全文' }).fill('原生夹具修改后的目标');
    await goalPress('保存会话目标').click();
    await goalSheet.page.waitForFunction(() => window.nativeGoalCalls.some(c => c.action === 'update' && c.text === '原生夹具修改后的目标'));
    await goalPanelLoc().getByText('原生夹具修改后的目标').waitFor({ state: 'visible' });
    assert.equal(await goalSheet.page.getByRole('textbox', { name: '会话目标全文' }).count(), 0);
    assert.equal((await sheetState()).hasScrollView, true);
    assertNoStaticCollapse(await rootLayout());
  });
  await check('派单79 N3: 再进编辑点「返回」——切回查看态', async () => {
    await goalPress('编辑会话目标').click();
    await goalSheet.page.getByRole('textbox', { name: '会话目标全文' }).waitFor({ state: 'visible' });
    await goalPress('返回目标详情').click();
    assert.equal(await goalSheet.page.getByRole('textbox', { name: '会话目标全文' }).count(), 0);
    await goalPress('编辑会话目标').waitFor({ state: 'visible' });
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
    await goalPress('编辑会话目标').waitFor({ state: 'visible' });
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
  // ---- 派单 79 批注 1：移动端边界与异常用例（空白禁用/返回不丢原目标/保存失败保留草稿/暂停继续切换与失败/8000 字长目标）----
  await check('派单79 批注 N9: 编辑态空白/纯空白输入禁用「保存目标」，有效输入恢复可用', async () => {
    await goalSheet.page.evaluate(text => { window.nativeSeedGoal('a1', text); window.nativeReopenGoalSheet(); }, SHORT_GOAL);
    await goalPanelLoc().waitFor({ state: 'visible' });
    await goalPress('编辑会话目标').click();
    const input = goalSheet.page.getByRole('textbox', { name: '会话目标全文' });
    await input.waitFor({ state: 'visible' });
    const save = goalPress('保存会话目标');
    await input.fill('');
    assert.equal(await save.isDisabled(), true, 'empty draft disables save');
    await input.fill('   ');
    assert.equal(await save.isDisabled(), true, 'whitespace-only draft disables save');
    await input.fill('有效目标文本');
    assert.equal(await save.isDisabled(), false);
  });
  await check('派单79 批注 N10: 编辑改字后点「返回」不保存——原目标完整保留，无 update RPC', async () => {
    const updatesBefore = await goalSheet.page.evaluate(() => window.nativeGoalCalls.filter(c => c.action === 'update').length);
    await goalSheet.page.getByRole('textbox', { name: '会话目标全文' }).fill('不应保存的草稿');
    await goalPress('返回目标详情').click();
    await goalPanelLoc().getByText(SHORT_GOAL).waitFor({ state: 'visible' });
    assert.equal(await goalPanelLoc().getByText('不应保存的草稿').count(), 0);
    assert.equal(await goalSheet.page.evaluate(() => window.nativeGoalCalls.filter(c => c.action === 'update').length), updatesBefore);
  });
  await check('派单79 批注 N11: 保存 RPC 失败脱敏提示错误且保留用户编辑草稿不丢', async () => {
    await goalSheet.page.evaluate(() => window.nativeFailNextGoalRpc('宿主暂时不可写 token=abcdefghijklmnop'));
    await goalPress('编辑会话目标').click();
    const input = goalSheet.page.getByRole('textbox', { name: '会话目标全文' });
    await input.waitFor({ state: 'visible' });
    await input.fill('失败时保留的草稿');
    await goalPress('保存会话目标').click();
    await goalPanelLoc().getByText('[REDACTED]').waitFor({ state: 'visible' });
    assert.ok(!(await goalPanelLoc().textContent()).includes('abcdefghijklmnop'), 'the raw secret never renders');
    assert.equal(await input.inputValue(), '失败时保留的草稿', 'the draft survives the failed save');
    assertNoStaticCollapse(await rootLayout());
    await goalPress('返回目标详情').click();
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
  await check('派单79 批注 N13: 8000 字长目标移动底抽屉——查看/编辑均无塌陷，编辑元素像素可见', async () => {
    const longGoal = '长目标段落：持续执行直到全部验收通过，操作按钮永不被顶出裁切边界。'.repeat(300).slice(0, 8000);
    await goalSheet.page.evaluate(text => window.nativeSeedGoal('a1', text), longGoal);
    await goalPanelLoc().getByText('长目标段落').first().waitFor({ state: 'visible' });
    await goalSheet.page.waitForFunction(() => window.__sheetState().hasScrollView === true);
    assertNoStaticCollapse(await rootLayout());
    await goalPress('编辑会话目标').click();
    await goalSheet.page.getByRole('textbox', { name: '会话目标全文' }).waitFor({ state: 'visible' });
    assert.equal((await sheetState()).hasScrollView, true, 'long-goal edit keeps the ScrollView mounted');
    assertNoStaticCollapse(await rootLayout());
    for (const locator of [
      goalSheet.page.getByRole('textbox', { name: '会话目标全文' }),
      goalPress('返回目标详情'),
      goalPress('保存会话目标'),
    ]) {
      const handle = await locator.elementHandle();
      assert.ok(handle, 'long-goal edit element must exist');
      const height = await goalSheet.page.evaluate(el => el.getBoundingClientRect().height, handle);
      assert.ok(height > 0, 'long-goal edit element must have pixel height > 0');
    }
    await goalPress('返回目标详情').click();
    assert.deepEqual(goalSheet.errors, []);
  });
  await goalSheet.page.close();
  console.log(`PASS native React lifecycle: ${count} checks (streaming skip, selection menu present/absent/broken, official attachment sync, manager, external removal, remote device push/clear, manual fallback, dispatch79 goal bottom-sheet dual-mode measure + full click chain)`);
} catch (error) {
  console.error('Page errors captured above; native ops:', error.message);
  throw error;
} finally { await browser.close(); await new Promise(resolve => server.close(resolve)); }
