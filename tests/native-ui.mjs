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
import React, { forwardRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { AnnotationStore } from './shared/store.ts';

export const Platform = { OS: 'ios', Version: 'test' };
const menuMode = new URLSearchParams(location.search).get('menu') ?? 'present';
const flat = style => Array.isArray(style) ? Object.assign({}, ...style.map(flat)) : typeof style === 'function' ? flat(style({ pressed: false })) : typeof style === 'object' ? style : {};
export const View = forwardRef(function View({ children, style, ...rest }, ref) {
  return <div ref={ref} style={flat(style)} role={rest.accessibilityRole} aria-label={rest.accessibilityLabel}>{children}</div>;
});
export const Text = ({ children, style }) => <span style={flat(style)}>{children}</span>;
export const Pressable = ({ children, style, onPress, disabled, accessibilityLabel, accessibilityRole }) => (
  <div role={accessibilityRole ?? 'button'} aria-label={accessibilityLabel} onClick={disabled ? undefined : onPress} style={flat(style)}>{children}</div>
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
export const ScrollView = ({ children }) => <div style={{ display: 'flex', overflowX: 'auto' }}>{children}</div>;
export const Modal = ({ open, title, children }) => open ? createPortal(<div role="dialog" aria-label={title}>{children}</div>, document.body) : null;
Modal.Content = ({ children }) => <div>{children}</div>;
export const TextInput = ({ accessibilityLabel, defaultValue, value, onChangeText, placeholder, editable }) => (
  <textarea aria-label={accessibilityLabel} placeholder={placeholder} disabled={editable === false}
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
  { hostId: 's1', id: 'a1', workspaceId: 'w1', status: 'running', background: false, lastActivityAt: 20 },
  { hostId: 's1', id: 'a3', workspaceId: 'w1', status: 'running', background: false, lastActivityAt: 10 },
  { hostId: 's1', id: 'bg1', workspaceId: 'w1', status: 'running', background: true, lastActivityAt: 30 },
  { hostId: 's1', id: 'closed1', workspaceId: 'w1', status: 'closed', background: false, lastActivityAt: 40 },
  { hostId: 's2', id: 'a2', workspaceId: 'w2', status: 'running', background: false, lastActivityAt: 50 },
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
  const id = typeof reference === 'string' ? reference : reference.id;
  const agent = nativeAgents.find(candidate => candidate.id === id) ?? { workspaceId: 'w1' };
  return selector ? selector(agent) : agent;
};
// 统一入口的目标/需求面板经 useRpc 调宿主；原生夹具未打开这些面板时不会触发。
export const useRpc = contract => async input => {
  if (contract.name === 'session-workbench.goal.control') return { goal: null };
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
export const theme = { colors: Object.fromEntries(['foreground', 'foregroundMuted', 'border', 'accent', 'accentForeground', 'surface0', 'surface1', 'surface2'].map(key => [key, '#444'])) };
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
import { client, Pills, PluginMessage, ManualScreenHost } from 'native-test-host';
import * as selectionMenu from './client/annotations/native-selection-menu.ts';
window.stopNativeAnnotations = contribute(client);
window.EMPTY_SYNC_PASSES_BEFORE_REPORT = selectionMenu.EMPTY_SYNC_PASSES_BEFORE_REPORT;
function App() {
  return <>
    <PluginMessage messageId="m1" text="历史回复的第一段内容。" />
    <Pills />
    <ManualScreenHost />
  </>;
}
createRoot(document.getElementById('root')).render(<App />);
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
  console.log(`PASS native React lifecycle: ${count} checks (streaming skip, selection menu present/absent/broken, official attachment sync, manager, external removal, remote device push/clear, manual fallback)`);
} catch (error) {
  console.error('Page errors captured above; native ops:', error.message);
  throw error;
} finally { await browser.close(); await new Promise(resolve => server.close(resolve)); }
