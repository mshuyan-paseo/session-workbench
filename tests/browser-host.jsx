import React, { createContext, forwardRef, useContext, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { AnnotationStore } from './shared/store.ts';
import { scopeKey } from './shared/model.ts';

// ---- fixture state: models the official composer attachment contract ----
export const controls = window.fixture = {
  calls: [], running: false,
  composers: new Map(), // `${hostId}:${agentId}` -> { attachments (published), pending, publishTimer }
  listeners: new Set(),
  revision: 0,
  // Instrumentation for the "keystrokes must not re-run the sync" regression:
  // every scan of a composer's attachment list (reconcile/push) is counted.
  attachmentScans: 0,
  storageOps: [],
  // Web DOM-anchor degradation reports forwarded through webDiagnosticRpc.
  webDiagnostics: [],
};
window.__toastErrors = [];
window.__toastShows = [];
window.__copied = null;
const emit = () => { controls.revision++; controls.listeners.forEach(listener => listener()); };
const useFixtureRevision = () => useSyncExternalStore(
  listener => { controls.listeners.add(listener); return () => controls.listeners.delete(listener); },
  () => controls.revision,
);
function composerState(agentId, hostId = 's1') {
  const key = `${hostId}:${agentId}`;
  let state = controls.composers.get(key);
  if (!state) { state = { attachments: [], pending: [], publishTimer: undefined }; controls.composers.set(key, state); }
  return state;
}
controls.composerState = composerState;
const PLUGIN_ID = 'chat-annotations';
const isPlugin = a => a.kind === 'plugin_resource' && a.pluginId === PLUGIN_ID;
// The host applies attachment commands to its pending React state at once, but
// publishes the new rendered snapshot asynchronously (setTimeout) — the real
// Paseo rhythm: a just-pushed attachment is invisible to the current frame.
function schedulePublish(state) {
  if (state.publishTimer !== undefined) return;
  state.publishTimer = setTimeout(() => {
    state.publishTimer = undefined;
    state.attachments = state.pending;
    emit();
  }, 0);
}
export function composerFor(agentId, hostId = 's1') {
  const state = composerState(agentId, hostId);
  // Frozen immutable snapshot of the current rendered frame — NOT a live getter
  // into the newest state, so stale-frame races surface exactly like production.
  // The array identity is stable until the host publishes a new attachment set,
  // while the wrapper object itself is fresh per call (like the real hook).
  if (state.publishedSource !== state.attachments) {
    state.publishedSource = state.attachments;
    const rows = state.attachments.filter(isPlugin).map(a => ({ sourceId: a.sourceId, item: a.item }));
    state.publishedSnapshot = new Proxy(rows, {
      get(target, property, receiver) {
        if (property === 'filter') controls.attachmentScans++;
        return Reflect.get(target, property, receiver);
      },
    });
  }
  const attachments = state.publishedSnapshot;
  return {
    context: 'agent',
    prompt: '',
    attachments,
    addAttachment({ sourceId, item }) {
      // Official semantics: an existing (pluginId, sourceId, item.id) is kept, not replaced.
      if (state.pending.some(a => isPlugin(a) && a.sourceId === sourceId && a.item.id === item.id)) return;
      state.pending = [...state.pending, { kind: 'plugin_resource', pluginId: PLUGIN_ID, sourceId, sourceTitle: '聊天批注', sourceIcon: 'MessageSquareText', item }];
      schedulePublish(state);
    },
    removeAttachment({ sourceId, itemId }) {
      state.pending = state.pending.filter(a => !(isPlugin(a) && a.sourceId === sourceId && a.item.id === itemId));
      schedulePublish(state);
    },
  };
}
controls.attachmentCount = (agentId, hostId = 's1') => composerState(agentId, hostId).attachments.filter(isPlugin).length;
controls.attachmentItems = (agentId, hostId = 's1') => composerState(agentId, hostId).attachments.filter(isPlugin).map(a => a.item);
// Simulates the user removing the attachment pill from the composer.
controls.removePluginAttachment = (agentId, hostId = 's1') => {
  const state = composerState(agentId, hostId);
  const item = state.attachments.find(isPlugin);
  if (item) {
    state.pending = state.pending.filter(a => a !== item);
    schedulePublish(state);
  }
};

// ---- SDK doubles (aliased over @getpaseo/plugin, /client, /client/ui, react-native) ----
export const Platform = { OS: 'web', Version: 'test' };
// Each host instance renders its pills inside its own provider, so the shared
// useComposers double resolves against the calling instance's host.
export const HostContext = createContext('s1');
export const useComposers = selector => {
  useFixtureRevision();
  const hostId = useContext(HostContext);
  return [composerFor(selector.agentId ?? 'a1', hostId)];
};
export const useAgent = (id, selector) => selector({ workspaceId: 'w1' });
export const useAgents = () => [];
// 统一入口的目标/需求面板经 useRpc 调宿主；夹具未打开这些面板时不会触发。
export function useRpc(contract) {
  const hostId = useContext(HostContext);
  return async input => hostRpc(hostId, contract, input);
}
const flat = style => Array.isArray(style) ? Object.assign({}, ...style.map(flat)) : typeof style === 'function' ? flat(style({ pressed: false })) : typeof style === 'object' ? style : {};
export const View = forwardRef(function View({ children, style, ...rest }, ref) {
  return <div ref={ref} style={flat(style)} aria-label={rest.accessibilityLabel} role={rest.accessibilityRole}>{children}</div>;
});
export const Text = ({ children, style }) => <span style={flat(style)}>{children}</span>;
export const Pressable = ({ children, style, onPress, disabled, accessibilityLabel, accessibilityRole }) => (
  <div role={accessibilityRole ?? 'button'} aria-label={accessibilityLabel} onClick={disabled ? undefined : onPress} style={flat(style)}>{children}</div>
);
export const ComposerPill = ({ label, title, onPress }) => <button aria-label={title ?? label} onClick={onPress}>{label}</button>;
export const Icon = ({ name }) => <span data-icon={name} />;
export const Markdown = ({ children }) => <div data-markdown="true">{children}</div>;
export const ScrollView = ({ children }) => <div style={{ display: 'flex', overflowX: 'auto' }}>{children}</div>;
export const useToast = () => ({
  show(message, options) { window.__toastShows.push({ message, variant: options?.variant ?? 'default' }); },
  error(message) { window.__toastErrors.push(message); },
});
let copyFailure = null;
controls.failNextCopy = message => { copyFailure = message; };
export const copyText = async text => {
  if (copyFailure) { const message = copyFailure; copyFailure = null; throw new Error(message); }
  window.__copied = text;
};
export const Modal = ({ open, title, children }) => open ? createPortal(<div role="dialog" aria-label={title}>{children}</div>, document.body) : null;
Modal.Content = ({ children }) => <div>{children}</div>;
export const TextInput = ({ accessibilityLabel, defaultValue, value, onChangeText, placeholder, editable }) => (
  <textarea aria-label={accessibilityLabel} placeholder={placeholder} disabled={editable === false}
    {...(value !== undefined ? { value } : { defaultValue })}
    onChange={event => onChangeText(event.target.value)} />
);
export const defineRpc = contract => contract;
export const defineSubscription = contract => contract;
export const PluginAttachmentSearchPayloadSchema = { safeParse: value => ({ success: true, data: value }) };

// ---- host storage double: models the daemon's MobileStorage + watch contract ----
// The plugin client itself never touches localStorage. This double keeps its
// "disk" there so drafts survive page.reload() exactly like the real daemon's
// plugin-data folder survives an app reload; each host owns an isolated server
// instance (epoch, per-scope seq, watchers), mirroring one daemon per host.
const EMPTY_RAW = JSON.stringify({ version: 2, notes: [], batchIds: {}, attachmentRevisions: {} });
const diskKey = hostId => `paseo.chat-annotations.test-server-disk.${hostId}`;
const servers = new Map();
function serverFor(hostId) {
  let server = servers.get(hostId);
  if (!server) {
    let disk = {};
    try { disk = JSON.parse(localStorage.getItem(diskKey(hostId)) ?? '{}'); } catch { disk = {}; }
    server = {
      epoch: `epoch-${hostId}-${Math.random().toString(36).slice(2, 10)}`,
      seqs: new Map(), raws: new Map(Object.entries(disk)), watchers: new Map(),
      queue: Promise.resolve(), failure: null,
    };
    servers.set(hostId, server);
  }
  return server;
}
function snapshotOf(server, id) { return { raw: server.raws.get(id) ?? EMPTY_RAW, epoch: server.epoch, seq: server.seqs.get(id) ?? 0 }; }
async function runOp(server, hostId, request) {
  controls.storageOps.push({ hostId, op: request.op });
  if (server.delayOp === request.op) {
    const wait = server.delayMs ?? 0;
    server.delayOp = undefined; server.delayMs = 0;
    await new Promise(resolve => setTimeout(resolve, wait));
  }
  const id = scopeKey(request.scope);
  let raw = server.raws.get(id) ?? null;
  const previous = raw;
  const store = new AnnotationStore({ read: () => raw, write: value => { raw = value; } });
  if (request.op === 'add') store.add(request.scope, request.anchor, request.question);
  else if (request.op === 'update') store.update(request.scope, request.id, request.revision, request.question);
  else if (request.op === 'remove') store.remove(request.scope, request.id, request.revision);
  else if (request.op === 'clear') store.clear(request.scope);
  if (raw !== previous) {
    // Injected disk failure: nothing is committed, seq stays, watchers stay silent.
    if (server.failure) { const message = server.failure; server.failure = null; throw new Error(message); }
    // Persist the "disk" first: a failed write commits nothing in memory either.
    const nextDisk = Object.fromEntries(server.raws);
    nextDisk[id] = raw;
    localStorage.setItem(diskKey(hostId), JSON.stringify(nextDisk));
    server.raws.set(id, raw);
    const seq = (server.seqs.get(id) ?? 0) + 1;
    server.seqs.set(id, seq);
    const snapshot = { raw, epoch: server.epoch, seq };
    const listeners = server.watchers.get(id);
    if (listeners) for (const listener of [...listeners]) listener(snapshot);
    return snapshot;
  }
  return snapshotOf(server, id);
}
function enqueue(server, work) { const result = server.queue.then(work, work); server.queue = result.catch(() => {}); return result; }
function hostRpc(hostId, contract, request) {
  if (contract.name === 'chat-annotations.search') return Promise.resolve({ items: [] });
  if (contract.name === 'web.annotations.diagnostic') {
    controls.webDiagnostics.push({ hostId, ...request });
    return Promise.resolve({ ok: true });
  }
  if (contract.name === 'mobile.annotations.state') {
    const server = serverFor(hostId);
    return enqueue(server, () => runOp(server, hostId, request));
  }
  return Promise.reject(new Error('unexpected rpc ' + contract.name));
}
function hostSubscribe(hostId, contract, input, onEvent) {
  if (contract.name !== 'annotations.state.watch') throw new Error('unexpected subscription ' + contract.name);
  const server = serverFor(hostId);
  const id = scopeKey(input.scope);
  let cancelled = false;
  // Atomic inside the serial queue: initial snapshot + registration in one turn.
  const work = async () => {
    const snapshot = await runOp(server, hostId, { op: 'read', scope: input.scope });
    if (cancelled) return;
    let listeners = server.watchers.get(id);
    if (!listeners) { listeners = new Set(); server.watchers.set(id, listeners); }
    listeners.add(onEvent);
    onEvent(snapshot);
  };
  const result = enqueue(server, work);
  const handle = () => {
    cancelled = true;
    const listeners = server.watchers.get(id);
    if (listeners) { listeners.delete(onEvent); if (!listeners.size) server.watchers.delete(id); }
  };
  handle.ready = result.then(() => {});
  handle.ready.catch(() => { /* a refused registration surfaces through the load() read RPC */ });
  handle.release = async () => { handle(); };
  return handle;
}
controls.serverSnapshot = (agentId, hostId = 's1') => snapshotOf(serverFor(hostId), scopeKey({ serverId: hostId, workspaceId: 'w1', agentId }));
controls.serverNotes = (agentId, hostId = 's1') => JSON.parse(controls.serverSnapshot(agentId, hostId).raw).notes;
controls.failNextStorageWrite = (hostId = 's1', message) => { serverFor(hostId).failure = message; };
/** Hold the next storage operation of `op` for `ms`, so a save/delete stays in flight. */
controls.delayNextStorageWrite = (op = 'add', ms = 400, hostId = 's1') => {
  const server = serverFor(hostId);
  server.delayOp = op; server.delayMs = ms;
};

// ---- host doubles: per-host registrations + pill rendering ----
const registrations = new Map(); // hostId -> { pillItems, attachmentSources }
function registrationFor(hostId) {
  let reg = registrations.get(hostId);
  if (!reg) { reg = { pillItems: [], attachmentSources: [] }; registrations.set(hostId, reg); }
  return reg;
}
export const theme = { colors: Object.fromEntries(['foreground', 'foregroundMuted', 'border', 'accent', 'accentForeground', 'surface0', 'surface1', 'surface2'].map(key => [key, '#444'])) };
export const layout = { compact: false, platform: 'web' };
export function createClient(hostId = 's1') {
  const reg = registrationFor(hostId);
  return {
    rpc: (contract, request) => hostRpc(hostId, contract, request),
    subscribe: (contract, input, onEvent) => hostSubscribe(hostId, contract, input, onEvent),
    addAttachmentSource(source) { reg.attachmentSources.push(source); return () => { const i = reg.attachmentSources.indexOf(source); if (i >= 0) reg.attachmentSources.splice(i, 1); }; },
    addComposerPillItem(item) { reg.pillItems.push(item); emit(); return () => { const i = reg.pillItems.indexOf(item); if (i >= 0) reg.pillItems.splice(i, 1); emit(); }; },
    addScreen() { return () => {}; },
    addCommandCenterItem() { return () => {}; },
    addAction() { return () => {}; },
    addKeybinding() { return () => {}; },
    composers(selector) { return [composerFor(selector.agentId ?? 'a1', hostId)]; },
  };
}
export const client = createClient('s1');
controls.attachmentSources = registrationFor('s1').attachmentSources;
export function PillHost({ agentId, hostId = 's1' }) {
  useFixtureRevision();
  const [popover, setPopover] = useState(null);
  const reg = registrationFor(hostId);
  const props = { host: { id: hostId, label: `Test host ${hostId}` }, workspaceId: 'w1', agentId, theme, layout, openScreen() {}, openPopover: Content => setPopover(() => Content) };
  const PopoverContent = popover;
  return <HostContext.Provider value={hostId}>
    {reg.pillItems.map(item => <item.Component key={item.id} {...props} />)}
    {PopoverContent && createPortal(<div data-ca-popover="true"><PopoverContent {...props} close={() => setPopover(null)} /></div>, document.body)}
  </HostContext.Provider>;
}
