import React, { createContext, forwardRef, useCallback, useContext, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { AnnotationStore } from './shared/store.ts';
import { scopeKey } from './shared/model.ts';
// 派单 79：需求视图派生复用服务端/客户端共用的权威纯函数（仅类型导入 contracts，无运行时循环）。
import { requirementViewOf } from './shared/requirements.ts';
// 说明：此处不直接 import shared/choices.ts——它 import { defineRpc } from "@getpaseo/plugin"，
// 在本夹具中 @getpaseo/plugin 被别名到本文件，会形成 browser-host → shared/choices → browser-host 循环导致 defineRpc 未初始化。
// 仅在本替身内使用与 shared/choices.ts 一致的键名与卡片形状（由浏览器用例与 schema 实际校验）。
const CHOICES_METADATA_KEY = 'session-workbench-choices';
// 派单 106-A：官方 <Markdown> 块级渲染替身（与原生 E2E 共用同一模块，纯文本逐字保真）。
import { renderMarkdownBlocks } from './tests/shared/markdown-blocks.jsx';
// 派单 135-B R1：真实 Paseo 浅/深主题令牌（出处见 host-theme.mjs PROVENANCE）。
import { lightTheme, darkTheme } from './tests/host-theme.mjs';
// 派单 158：共享 RN-web 样式展开与真实 Lucide SVG 图标（零运行时依赖）。
import { rnStyle, rnTextStyle, Icon } from './tests/shared/rn-test-primitives.jsx';
import { HostComposerPill, HostComposerPillFrameProvider } from './tests/shared/host-composer-pill.jsx';
export { Icon };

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
  // 派单 79：目标/需求面板真实点击链路的 RPC 记录与失败注入。
  goalCalls: [],
  requirementCalls: [],
  // 242-SW 热修：需求面板只读 live RPC 的可编排替身（在途门闩 / 失败注入 / 覆盖度事实）。
  requirementLiveCalls: [],
  requirementLiveQueue: [],
  requirementLivePending: null,
  // R204: main-chat timeline transformer / local image RPC probe.
  chatImageCalls: [],
  richTimelineItems: [],
  showRichTimeline: false,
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
// ---- 派单 79：宿主代理快照缓存替身（useAgent 官方投影 + 写入广播）----
// 真实宿主：RPC 串行事务写 agent.metadata 后原生广播全端，客户端 useAgent 响应式重渲染。
// 替身按同一节奏：写 metadata → emit() → 所有 useFixtureRevision 订阅者重渲染。
const agentSnapshots = new Map(); // agentId -> { id, workspaceId, title, status, backgroundWork, metadata }
function agentSnapshot(agentId) {
  let snap = agentSnapshots.get(agentId);
  if (!snap) {
    snap = { id: agentId, workspaceId: 'w1', title: '会话 ' + agentId, status: 'running', backgroundWork: { count: 0 }, metadata: {} };
    agentSnapshots.set(agentId, snap);
  }
  return snap;
}
controls.setAgentMetadata = (agentId, patch) => {
  const snap = agentSnapshot(agentId);
  snap.metadata = { ...snap.metadata, ...patch };
  emit();
};
controls.removeAgentMetadataKeys = (agentId, keys) => {
  const snap = agentSnapshot(agentId);
  const next = { ...snap.metadata };
  for (const key of keys) delete next[key];
  snap.metadata = next;
  emit();
};
controls.setAgentStatus = (agentId, status) => { agentSnapshot(agentId).status = status; emit(); };
/** R80：种待确认卡片（形状与 shared/choices.ts ChoicesDoc / choiceCardSchema 一致，供四胶囊同屏浏览器用例）。 */
controls.seedChoices = (agentId, defs) => {
  const now = Date.now();
  const cards = {};
  let seq = 1;
  for (const def of defs) {
    const input = def.input;
    const opts = def.opts ?? {};
    const cardId = opts.cardId ?? `c-${seq}`;
    seq += 1;
    const mode = input.mode ?? 'multi';
    const items = input.items ?? [];
    const actions = input.actions && input.actions.length > 0
      ? input.actions
      : (mode === 'text' ? [{ id: 'submit', label: '提交回答', kind: 'primary', submitsSelections: true }] : []);
    cards[cardId] = {
      cardId, inputKey: `r80-input-${cardId}`, title: input.title, hint: input.hint ?? '',
      ...(input.detail !== undefined ? { detail: input.detail } : {}),
      groups: input.groups ?? [], items, actions, mode,
      allowNote: input.allowNote === true || mode === 'text',
      ...(input.notePlaceholder !== undefined ? { notePlaceholder: input.notePlaceholder } : {}),
      ...(input.noteRequired !== undefined ? { noteRequired: input.noteRequired } : {}),
      createdAt: opts.createdAt ?? now, expiresAt: opts.expiresAt ?? now + 72 * 3600_000,
      submission: opts.submission ?? null, resolved: opts.resolved ?? null,
    };
  }
  const doc = { version: 1, agentId, nextSeq: seq, archivedAt: null, updatedAt: now, cards };
  controls.setAgentMetadata(agentId, { [CHOICES_METADATA_KEY]: doc });
  return Object.values(cards);
};
controls.clearChoices = agentId => controls.removeAgentMetadataKeys(agentId, [CHOICES_METADATA_KEY]);
// R145：问答 v3 权威索引（session-workbench-qa）种子。顶栏唯一胶囊现在读该索引；待选橙主题仅用于 R80/R81 槽位/主题回归。
const QA_V3_METADATA_KEY = 'session-workbench-qa';
controls.seedQaV3Pending = (agentId, title = '问答待选主题') => {
  const now = Date.now();
  const expiresAt = now + 3600_000;
  const topic = {
    topicId: 'qa-1', seq: 1, title, createdAt: now - 1000, updatedAt: now, settledAt: null, revision: 1,
    unreadAssistant: true, awaiting: { cardIds: ['c-1'], expiresAt }, turnCount: 1, turnIds: ['t-1'], lastAssistantTurnId: 't-1', cardBindings: [],
  };
  const doc = {
    version: 1, agentId, revision: 1, nextSeq: 1, archivedAt: null, updatedAt: now + 5,
    topics: { 'qa-1': topic },
    review: {
      alertRevision: 1, pendingCount: 1, unreadCount: 0, actionableCount: 1, earliestExpiresAt: expiresAt,
      items: [{ topicId: 'qa-1', unreadAssistant: true, awaitingExpiresAt: expiresAt }],
    },
  };
  controls.setAgentMetadata(agentId, { [QA_V3_METADATA_KEY]: doc });
};
controls.clearQaV3Pending = agentId => controls.removeAgentMetadataKeys(agentId, [QA_V3_METADATA_KEY]);
/** R57 pending：真实 GoalRuntime 还读取投影的等待/权限字段；仅测试替身提供可控实时事实。 */
controls.setAgentLive = (agentId, patch) => {
  Object.assign(agentSnapshot(agentId), patch);
  emit();
  for (const observer of liveObservers.get('s1') ?? []) {
    try { observer.update({ type: 'agent_update', payload: { kind: 'upsert', agent: { id: agentId, ...patch } } }); } catch {}
  }
};
/** 派单 240-R R111：真实浏览器证据可注入首次/后续 list({subscribe}) 失败与已建立订阅断连。 */
controls.failNextLiveList = (count = 1, message = 'live subscription list failed') => {
  liveListFailuresRemaining = count;
  liveListFailureMessage = message;
};
controls.breakLiveSubscription = (message = 'subscription dropped') => {
  for (const observer of [...(liveObservers.get('s1') ?? [])]) {
    try { observer.error?.(new Error(message)); } catch {}
  }
};
controls.liveListCalls = () => liveListCalls;
export const useAgent = (id, selector) => {
  useFixtureRevision();
  const agentId = typeof id === 'string' ? id : (id && id.id) || 'a1';
  return selector(agentSnapshot(agentId));
};
export const useAgents = () => [];
// 统一入口的目标/需求面板经 useRpc 调宿主（派单 79 起夹具真实挂载并驱动这两个面板）。
export function useRpc(contract) {
  const hostId = useContext(HostContext);
  return async input => hostRpc(hostId, contract, input);
}
export const View = forwardRef(function View({ children, style, ...rest }, ref) {
  // RN View 基础样式：display:flex / flexDirection:column / alignItems:stretch / flexShrink:0，
  // box-sizing: border-box；testID 透传为 data-testid 供真实 DOM 定位与测高（派单 79 布局保真）。
  return <div ref={ref} data-testid={rest.testID} style={{ boxSizing: 'border-box', display: 'flex', flexDirection: 'column', alignItems: 'stretch', flexShrink: 0, ...rnStyle(style) }} aria-label={rest.accessibilityLabel} role={rest.accessibilityRole}>{children}</div>;
});
export const Text = ({ children, style, accessibilityRole, accessibilityLabel, testID, numberOfLines }) => (
  <span data-testid={testID} style={{ ...rnTextStyle(style), ...(numberOfLines === 1 ? { whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' } : {}) }} role={accessibilityRole} aria-label={accessibilityLabel}>{children}</span>
);
export const Pressable = ({ children, style, onPress, disabled, accessibilityLabel, accessibilityRole, accessibilityState, testID }) => (
  <div data-testid={testID} role={accessibilityRole ?? 'button'} aria-label={accessibilityLabel} aria-disabled={disabled ? true : undefined} aria-checked={accessibilityState?.checked} aria-expanded={accessibilityState?.expanded} onClick={disabled ? undefined : onPress} style={{ boxSizing: 'border-box', display: 'flex', flexDirection: 'column', alignItems: 'stretch', flexShrink: 0, ...rnStyle(style) }}>{children}</div>
);
export const Image = ({ source, style, resizeMode, accessibilityLabel, testID }) => (
  <img data-testid={testID} alt={accessibilityLabel} src={typeof source === 'string' ? source : source?.uri} style={{ ...rnStyle(style), objectFit: resizeMode === 'contain' ? 'contain' : resizeMode === 'cover' ? 'cover' : undefined }} />
);
// 派单 221（R80）：旧替身是无尺寸裸 button（只有 maxWidth160），把宿主胶囊画错成无图标/无内边距/无圆角的文字按钮，
// 导致旧自绘待确认胶囊（手机 minHeight40、fontSize14、600）在测试里看不出与宿主 Pill 不一致。
// 现统一改用 tests/shared/host-composer-pill.jsx 的真实 0.22.4 规格替身（32 高、12×4 内边距、16 圆角、1px 边框、
// 图标容器16/图标14、fontSize.sm=12、surface1/surface2、图标组件原样接收 size/color）。
export function ComposerPill(props) { return <HostComposerPill {...props} theme={theme} />; }
// 派单 106-A：块级/换行文本忠实渲染（### 小标题 / - 列表项 / **加粗** / 空行分段），
// data-markdown="true" 包装保留；无标记纯文本 textContent 与原文逐字一致。
// 派单 135-B R1：文字色取主题 foreground（官方 Markdown 同语义），随主题切换重渲染。
export const Markdown = ({ children }) => { useFixtureRevision(); return <div data-markdown="true" style={{ color: theme.colors.foreground, minWidth: 0, maxWidth: '100%', overflowWrap: 'anywhere', wordBreak: 'break-word', lineHeight: 1.55 }}>{renderMarkdownBlocks(children)}</div>; };
// RN ScrollView 基础样式 flexGrow:1/flexShrink:1/纵向列；插件显式 style 覆盖（派单 79 真实布局测量）。
// 派单 83：忠实 contentContainerStyle（内容容器包裹，承载 paddingBottom 等），与原生替身一致。
export const ScrollView = ({ children, style, contentContainerStyle, testID }) => (
  <div data-scrollview="true" data-testid={testID} style={{ boxSizing: 'border-box', display: 'flex', flexDirection: 'column', flexGrow: 1, flexShrink: 1, overflowY: 'auto', ...rnStyle(style) }}>
    <div data-scroll-content="true" style={{ boxSizing: 'border-box', display: 'flex', flexDirection: 'column', flexShrink: 0, ...rnStyle(contentContainerStyle) }}>{children}</div>
  </div>
);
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
export const Modal = ({ open, visible, title, children, onRequestClose }) => {
  const shown = open !== undefined ? open : visible === true;
  return shown ? createPortal(<div role="dialog" aria-modal="true" aria-label={title} data-testid="browser-modal" onClick={event => { if (event.target === event.currentTarget && typeof onRequestClose === 'function') onRequestClose(); }}>{children}</div>, document.body) : null;
};
Modal.Content = ({ children }) => <div>{children}</div>;
// R193：生产新增 shared/settings.ts（defineSettings）与 useSettings/Toggle 引用；补齐默认关闭替身，桌面/移动 Web 行为不变。
export function defineSettings(definition) { return definition; }
export function useSettings(definition) {
  const values = definition?.schema ? definition.schema.parse({}) : {};
  return { status: 'ready', values, revision: 'browser-test', saving: false, saveError: null, save: async () => true, reset: async () => true, reload: async () => {} };
}
// R193 返工#1 MF-02：Toggle=作曲家工具栏图标控件（非设置开关）；设置开关用 SettingsSwitch（真实 switch 语义）。
export function Toggle({ value, onValueChange, testID }) {
  return <div data-testid={testID} role="button" aria-pressed={value ? true : false} onClick={() => onValueChange?.({ value: !value })}>{value ? '●' : '○'}</div>;
}
export function SettingsSection({ title, info, children, testID }) {
  return <div data-testid={testID} data-settings-section="true"><strong>{title}</strong>{info ? <div>{info}</div> : null}{children}</div>;
}
export function SettingsSwitch({ label, hint, value, onValueChange, disabled, testID }) {
  return (
    <div data-testid={testID} role="switch" aria-checked={value ? true : false} aria-label={label} aria-disabled={disabled ? true : undefined}
      onClick={disabled ? undefined : () => onValueChange?.(!value)} style={{ cursor: disabled ? 'default' : 'pointer' }}>
      <span>{label}</span>{hint ? <span style={{ opacity: 0.7 }}>{hint}</span> : null}
    </div>
  );
}
export const TextInput = ({ accessibilityLabel, defaultValue, value, onChangeText, placeholder, editable, style }) => (
  <textarea aria-label={accessibilityLabel} placeholder={placeholder} disabled={editable === false} style={{ boxSizing: 'border-box', ...rnStyle(style) }}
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
/** R80：经真实 host storage 写一条批注草稿（与批注面板 add 操作同一路径），让批注胶囊真实出现。 */
controls.seedAnnotationDraft = (agentId, question = 'R80 批注草稿', hostId = 's1') => {
  const scope = { serverId: hostId, workspaceId: 'w1', agentId };
  const anchor = { messageId: 'm1', rowId: 'r1', start: 0, end: 4, quote: '这里是', prefix: '', suffix: '' };
  return runOp(serverFor(hostId), hostId, { op: 'add', scope, anchor, question });
};

// ---- 派单 79：目标/需求控制 RPC 替身（忠实 shared/goal/contracts 与 server/goal/engine 语义）----
// metadata 键与 shared/goal/contracts.ts GOAL_METADATA_KEY、shared/contracts.ts METADATA_KEY 一致
// （不直接 import contracts，避免与 SDK 替身别名形成运行时循环；键名由结构测试与契约单测锁定）。
const GOAL_KEY = 'session-workbench-goal';
const REQ_KEY = 'session-workbench-requirements';
let goalFailure = null;
/** 注入下一次目标 RPC 失败；clearGoal:true 模拟「宿主广播已置空目标但退出指令发送失败」（R2-G5-04）。 */
controls.failNextGoalRpc = (message, { clearGoal = false } = {}) => { goalFailure = { message, clearGoal }; };
function goalDocOf(agentId) { return agentSnapshot(agentId).metadata[GOAL_KEY] ?? null; }
function writeGoal(agentId, doc) { controls.setAgentMetadata(agentId, { [GOAL_KEY]: doc }); }
/** 种一个生效目标文档（形状与 newGoalDoc 一致，continuationCount 2 供「已续跑 2/30」断言）。 */
controls.seedGoal = (agentId, text, patch = {}) => {
  const now = Date.now();
  const doc = {
    version: 1, agentId, active: true, status: 'active', text, revision: 1,
    createdAt: now, updatedAt: now, archivedAt: null,
    lastActiveProvider: 'claude', lastActiveModel: 'qwen4-max', nativeGoalProvider: null,
    continuationCount: 2, lastContinuedTurnId: null, maxContinuations: 30, origin: 'user',
    ...patch,
  };
  writeGoal(agentId, doc);
  return doc;
};
controls.removeGoal = agentId => controls.removeAgentMetadataKeys(agentId, [GOAL_KEY]);
controls.goalDoc = agentId => goalDocOf(agentId);
// 派单 89-B（R3-G4-01）：RPC 直调助手——契约保真回归用例直接驱动替身，
// 与生产 useRpc 走同一个 hostGoalRpc/hostRequirementRpc，不引入第二套语义。
controls.callGoalRpc = input => hostGoalRpc('s1', input);
controls.callRequirementRpc = input => hostRequirementRpc('s1', input);
controls.requirementDoc = agentId => agentSnapshot(agentId).metadata[REQ_KEY] ?? null;
function hostGoalRpc(hostId, input) {
  controls.goalCalls.push({ hostId, ...input });
  if (goalFailure) {
    const { message, clearGoal } = goalFailure;
    goalFailure = null;
    if (clearGoal) {
      // SW-03：忠实模拟真实 closeGoal（engine.ts:441-460）——持久化 active:false/status:"deleted"/loop:undefined，绝不删除 metadata 键。
      const current = goalDocOf(input.agentId);
      if (current) writeGoal(input.agentId, { ...current, active: false, status: 'deleted', loop: undefined, updatedAt: Date.now() });
    }
    return Promise.reject(new Error(message));
  }
  const agentId = input.agentId;
  const existing = goalDocOf(agentId);
  const now = Date.now();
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
    writeGoal(agentId, doc);
    return Promise.resolve({ goal: doc });
  }
  if (input.action === 'update') {
    // SW-03（修订派单 89-B）：对齐 engine.control update——拒绝不存在与非生效/已归档文档（防止旧计数/旧来源复活）；
    // 历史条目写新正文、changeNote trim 后空值回退默认文案、保留最近 20 条。
    if (!existing) return Promise.reject(new Error(`会话 ${agentId} 没有会话目标，无法编辑`));
    if (!existing.active || existing.archivedAt !== null) return Promise.reject(new Error(`会话 ${agentId} 没有生效的会话目标，无法编辑（已删除/已完成/已取消或已归档的目标不能复活）`));
    const history = [...(existing.history ?? []), { text: input.text, changeNote: input.changeNote?.trim() || '用户手动编辑目标', source: 'user', at: now }].slice(-20);
    const doc = { ...existing, text: input.text, revision: existing.revision + 1, active: true, status: 'active', archivedAt: null, updatedAt: now, history };
    writeGoal(agentId, doc);
    return Promise.resolve({ goal: doc });
  }
  if (input.action === 'delete' || input.action === 'complete' || input.action === 'cancel') {
    if (!existing) return Promise.resolve({ goal: null });
    const status = input.action === 'delete' ? 'deleted' : input.action === 'complete' ? 'completed' : 'cancelled';
    const doc = { ...existing, active: false, status, loop: undefined, updatedAt: now };
    writeGoal(agentId, doc);
    return Promise.resolve({ goal: doc });
  }
  if (input.action === 'pause') {
    if (!existing || !existing.active) return Promise.reject(new Error('会话没有生效目标，无法暂停'));
    const doc = { ...existing, updatedAt: now, loop: { state: 'stalled', reason: 'user_paused', since: now, attempts: 0, lastTurnId: existing.loop?.lastTurnId ?? null } };
    writeGoal(agentId, doc);
    return Promise.resolve({ goal: doc });
  }
  if (input.action === 'resume') {
    if (!existing || !existing.active) return Promise.reject(new Error('会话没有生效目标，无法恢复'));
    const doc = {
      ...existing, active: true, status: 'active', archivedAt: null, updatedAt: now,
      continuationCount: existing.loop?.reason === 'max_continuations' ? 0 : existing.continuationCount,
      loop: { state: 'resuming', reason: null, since: now, attempts: 0, lastTurnId: existing.loop?.lastTurnId ?? null },
    };
    writeGoal(agentId, doc);
    return Promise.resolve({ goal: doc });
  }
  return Promise.reject(new Error('unexpected goal action ' + input.action));
}
/** 种需求会话文档（形状与 newRequirementSessionDoc + requirementItemSchema 一致）。 */
controls.seedRequirements = (agentId, items) => {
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
      ...(Array.isArray(item.assignees) && item.assignees.length > 0 ? { assignees: [...item.assignees] } : {}),
      ...(item.waitingCardId !== undefined ? { waitingCardId: item.waitingCardId } : {}),
      ...(item.wakeExempt !== undefined ? { wakeExempt: item.wakeExempt } : {}),
      ...(item.windowWaitReason !== undefined ? { windowWaitReason: item.windowWaitReason } : {}),
      createdAt: now, updatedAt: now,
    })),
  };
  controls.setAgentMetadata(agentId, { [REQ_KEY]: doc });
  return doc;
};
controls.removeRequirements = agentId => controls.removeAgentMetadataKeys(agentId, [REQ_KEY]);
function hostRequirementRpc(hostId, input) {
  controls.requirementCalls.push({ hostId, ...input });
  const agentId = input.agentId;
  const doc = agentSnapshot(agentId).metadata[REQ_KEY] ?? null;
  if (input.action === 'get' || input.action === 'refresh') return Promise.resolve(requirementViewOf(doc));
  const now = Date.now();
  if (input.action === 'clear_closed') {
    // 派单 89-B：对齐 service.clearClosed（service.ts:88-98）——无文档/已归档/空清单幂等返回隐藏视图，无可清理项零写入。
    if (!doc || doc.archivedAt !== null || doc.items.length === 0) return Promise.resolve(requirementViewOf(doc));
    // 派单169 追加一：已并入项（cancelled+mergedInto）是目标可查来源，clear_closed 保留。
    const items = doc.items.filter(item => (item.status !== 'done' && item.status !== 'cancelled') || (typeof item.mergedInto === 'string' && item.mergedInto.trim().length > 0));
    if (items.length === doc.items.length) return Promise.resolve(requirementViewOf(doc));
    const next = { ...doc, items, updatedAt: now };
    controls.setAgentMetadata(agentId, { [REQ_KEY]: next });
    return Promise.resolve(requirementViewOf(next));
  }
  if (input.action === 'set_status') {
    // 派单 89-B（R3-G4-01）：对齐 service.setStatus（service.ts:106-132）——
    // 无文档/已归档拒绝、未知编号列出有效编号、同状态幂等不递增 revision、写入固定 latestNote。
    if (!doc || doc.archivedAt !== null) return Promise.reject(new Error(`会话 ${agentId} 的需求清单不存在或已归档，无法修改需求状态`));
    const target = doc.items.find(item => item.id === input.itemId);
    if (!target) {
      const validIds = doc.items.map(item => item.id);
      return Promise.reject(new Error(`需求编号 ${input.itemId} 不存在，无法修改状态。当前有效编号：${validIds.length ? validIds.join(', ') : '（无）'}`));
    }
    if (target.status === input.status) return Promise.resolve(requirementViewOf(doc));
    if (typeof target.mergedInto === 'string' && target.mergedInto.trim().length > 0) {
      return Promise.reject(new Error(`需求 ${input.itemId} 已并入 ${target.mergedInto}，不可直接修改；如需改动请先拆回（清空 mergedInto 恢复原状态）`));
    }
    // 派单 169（R66）：对齐 service.setStatus——关闭后被等需求从其他条目的 blockedBy 自动移除，
    // 等待者 revision+1 并在 latestNote 记一条自动解除历史（不改等待者 status）。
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
        ? `依赖已解除：${input.itemId}（${closedLabel}）已关闭，已自动移除 blockedBy。${canStart ? '现在可以开工。' : ''}`
        : `依赖部分解除：${input.itemId}（${closedLabel}）已关闭，已自动移除对应 blockedBy，仍等待 ${kept.map(dep => dep.id).join('、')}。`;
      nextItem.revision = item.revision + 1;
      nextItem.updatedAt = now;
      return nextItem;
    });
    const next = { ...doc, items, updatedAt: now };
    controls.setAgentMetadata(agentId, { [REQ_KEY]: next });
    return Promise.resolve(requirementViewOf(next));
  }
  return Promise.reject(new Error('unexpected requirement action ' + input.action));
}
function defaultRequirementLiveFacts() {
  return {
    observedAt: Date.now(),
    controllerRunning: false,
    activeChoiceCardIds: [],
    runningAssignees: {},
    coverage: { complete: true, timedOut: false, unobservedHosts: [] },
  };
}
controls.resetRequirementLive = () => {
  controls.requirementLiveCalls = [];
  controls.requirementLiveQueue = [];
  controls.requirementLivePending = null;
};
controls.releaseRequirementLive = () => {
  const pending = controls.requirementLivePending;
  if (!pending) throw new Error('no pending requirement live request');
  pending.release();
};
function hostRequirementLiveRpc(hostId, input) {
  controls.requirementLiveCalls.push({ hostId, ...input });
  const scripted = controls.requirementLiveQueue.shift();
  if (scripted?.hold) {
    return new Promise((resolve, reject) => {
      controls.requirementLivePending = {
        release() {
          controls.requirementLivePending = null;
          if (scripted.error) reject(new Error(scripted.error));
          else resolve(scripted.facts ?? defaultRequirementLiveFacts());
        },
      };
    });
  }
  if (scripted?.error) return Promise.reject(new Error(scripted.error));
  return Promise.resolve(scripted?.facts ?? defaultRequirementLiveFacts());
}

// ---- 派单 79：桌面弹层壳体（忠实 Paseo 0.22.1 AnchoredSurface + boundedContent + MenuPage(rawPage)）----
// 宿主模块 1395：MenuSurface max-height 440 / overflow hidden / scrollable:false；
// MenuPage(rawPage)：flex-grow 1 / flex-shrink 1 / min-height 0。RN Yoga 默认 border-box。
export function AnchoredSurface({ testID, children }) {
  // 派单 135-B R1：壳体背景/边框改用主题令牌（旧硬编码 #fff/#d4d4d8 在深色主题下与浅色文字失真）。
  // 真实宿主 MenuSurface 背景随主题；此处保真，布局尺寸（440/maxHeight）不变。
  useFixtureRevision(); // 主题切换（setTheme emit）时壳体重渲染，背景随主题更新。
  return (
    <div data-testid={testID} data-anchored-surface="true" style={{ boxSizing: 'border-box', width: 440, maxWidth: '100%', maxHeight: 440, overflow: 'hidden', display: 'flex', flexDirection: 'column', background: theme.colors.surface1, border: `1px solid ${theme.colors.border}`, borderRadius: 10, boxShadow: '0 8px 30px #0002' }}>
      <div data-bounded-content="true" style={{ boxSizing: 'border-box', display: 'flex', flexDirection: 'column', flexGrow: 1, flexShrink: 1, minHeight: 0, overflow: 'hidden' }}>
        <div data-menu-page="true" style={{ boxSizing: 'border-box', display: 'flex', flexDirection: 'column', flexGrow: 1, flexShrink: 1, minHeight: 0 }}>
          {children}
        </div>
      </div>
    </div>
  );
}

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
  if (contract.name === 'session-workbench.goal.control') return hostGoalRpc(hostId, request);
  if (contract.name === 'requirement-checklist.control') return hostRequirementRpc(hostId, request);
  if (contract.name === 'requirement-checklist.live') return hostRequirementLiveRpc(hostId, request);
  if (contract.name === 'session-workbench.chat.timeline.image.read') {
    const input = { agentId: request?.agentId, messageId: request?.messageId, occurrence: request?.occurrence };
    controls.chatImageCalls.push(input);
    // Real decodable 1x1 PNG keeps the Edge thumbnail/lightbox assertions honest without exposing any path.
    return Promise.resolve({ ok: true, mime: 'image/png', byteLength: 68, base64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=' });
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
  if (!reg) { reg = { pillItems: [], attachmentSources: [], timelineRenderers: [], timelineTransformers: [] }; registrations.set(hostId, reg); }
  return reg;
}
// 派单 135-B R1：真实 Paseo 0.22.2 主题令牌（tests/host-theme.mjs，出处见该模块 PROVENANCE），
// 删除旧 #444 统一映射（文字色与背景同值致截图不可读的失真替身）。theme 可经 controls.setTheme 浅/深切换。
export const theme = {
  colors: { ...lightTheme.colors },
  fontSize: { ...lightTheme.fontSize },
};
controls.setTheme = (mode) => { const t = mode === 'dark' ? darkTheme : lightTheme; theme.colors = { ...t.colors }; theme.fontSize = { ...t.fontSize }; emit(); };
export const layout = { compact: false, platform: 'web' };
controls.setLayout = next => { if (next && typeof next === 'object') Object.assign(layout, next); emit(); };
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
    // L-5（派单 100-C）：底线 >=0.22.0 宿主必然提供 addSlashCommand，替身忠实补齐。
    addSlashCommand() { return () => {}; },
    // R48 多选卡片时间线注册替身（桌面/移动均支持）。
    addTimelineRenderer(renderer) { reg.timelineRenderers.push(renderer); emit(); return () => { const i = reg.timelineRenderers.indexOf(renderer); if (i >= 0) reg.timelineRenderers.splice(i, 1); emit(); }; },
    addTimelineTransformer(transformer) { reg.timelineTransformers.push(transformer); return () => { const i = reg.timelineTransformers.indexOf(transformer); if (i >= 0) reg.timelineTransformers.splice(i, 1); }; },
    composers(selector) { return [composerFor(selector.agentId ?? 'a1', hostId)]; },
    // R57 pending：官方 usePaseo().agents.list({subscribe}) 观察替身，供真实 goalStore 补齐 waiting/permissions 字段。
    paseo: {
      agents: {
        async list() {
          liveListCalls += 1;
          if (liveListFailuresRemaining > 0) {
            liveListFailuresRemaining -= 1;
            throw new Error(liveListFailureMessage);
          }
          // R111：重连/退避重试返回宿主全量快照（含该会话最近一次 setAgentLive 的真实字段）。
          const entries = [];
          for (const snap of agentSnapshots.values()) {
            if (!('waitingOn' in snap) && !('nextTurnPending' in snap) && !('pendingPermissions' in snap)) continue;
            entries.push({
              agent: {
                id: snap.id, workspaceId: snap.workspaceId, title: snap.title, status: snap.status,
                backgroundWork: snap.backgroundWork, metadata: snap.metadata,
                ...('waitingOn' in snap ? { waitingOn: snap.waitingOn } : {}),
                ...('localWaitingOn' in snap ? { localWaitingOn: snap.localWaitingOn } : {}),
                ...('nextTurnPending' in snap ? { nextTurnPending: snap.nextTurnPending } : {}),
                ...('pendingPermissions' in snap ? { pendingPermissions: snap.pendingPermissions } : {}),
              },
            });
          }
          return {
            entries, pageInfo: { hasMore: false },
            subscription: {
              ready: Promise.resolve(),
              subscribe(observer) { const set = liveObservers.get(hostId) ?? new Set(); set.add(observer); liveObservers.set(hostId, set); return () => set.delete(observer); },
              async release() { liveObservers.delete(hostId); },
            },
          };
        },
      },
    },
  };
}
export const client = createClient('s1');
const liveObservers = new Map();
let liveListCalls = 0;
let liveListFailuresRemaining = 0;
let liveListFailureMessage = 'live subscription list failed';
controls.attachmentSources = registrationFor('s1').attachmentSources;
/**
 * R80：对齐宿主 0.22.4 PluginComposerPillItems（模块 3679）的胶囊帧与桌面/移动弹层语义：
 * 宿主为每个已注册胶囊提供稳定 testID `plugin-composer-pill-<pluginId>-<itemId>`、popoverOpen 与
 * anchorTo/isAnchoredTo/offerAnchor/releaseAnchor；ComposerPill 打开且仍锚定到本胶囊时 raised（surface2）。
 * 桌面 PluginPopoverSurface(side:"top", align:"start", offset:12) 固定锚定在胶囊上方 12px；
 * compact（手机）仍为贴底抽屉（data-placement="bottom-sheet"）。
 */
function PillItemFrameHost({ item, agentId, hostId }) {
  useFixtureRevision();
  const [popover, setPopover] = useState(null);
  const anchorRef = useRef(null);
  const anchorTo = useCallback(element => { if (element) anchorRef.current = element; }, []);
  const offerAnchor = useCallback(element => { if (element) anchorRef.current = element; }, []);
  const releaseAnchor = useCallback(element => { if (anchorRef.current === element) anchorRef.current = null; }, []);
  const isAnchoredTo = useCallback(element => anchorRef.current !== null && anchorRef.current === element, []);
  const showPopover = useCallback(Content => {
    if (typeof Content !== 'function') { setPopover(null); return; }
    setPopover(() => Content);
  }, []);
  const close = useCallback(() => setPopover(null), []);
  const open = popover !== null;
  useEffect(() => {
    if (!open) return undefined;
    const onKeyDown = event => { if (event.key === 'Escape') setPopover(null); };
    const onPointerDown = event => {
      const target = event.target;
      if (target && typeof target.closest === 'function' && (target.closest('[data-ca-popover="true"]') || target.closest('[data-host-composer-pill="true"]'))) return;
      setPopover(null);
    };
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('pointerdown', onPointerDown);
    return () => { document.removeEventListener('keydown', onKeyDown); document.removeEventListener('pointerdown', onPointerDown); };
  }, [open]);
  const hostProps = { host: { id: hostId, label: `Test host ${hostId}` }, workspaceId: 'w1', agentId, theme, layout, openScreen() {}, openPopover: showPopover };
  const frame = {
    title: item.title,
    testID: `plugin-composer-pill-session-workbench-${item.id}`,
    popoverOpen: open,
    isAnchoredTo,
    anchorTo,
    offerAnchor,
    releaseAnchor,
  };
  const Content = popover;
  let portal = null;
  if (Content) {
    const contentProps = { ...hostProps, close };
    if (layout.compact) {
      portal = createPortal(
        <div data-ca-popover="true" data-host-pill-popover="true" data-host-pill-id={item.id} data-placement="bottom-sheet" style={{ position: 'fixed', inset: 0, zIndex: 2000, display: 'flex', flexDirection: 'column', justifyContent: 'flex-end', alignItems: 'stretch', boxSizing: 'border-box' }}>
          <div data-host-bottom-sheet="true" style={{ width: '100%', maxWidth: '100%', maxHeight: '85vh', minHeight: 0, display: 'flex', flexDirection: 'column', boxSizing: 'border-box', background: theme.colors.surface0, borderTopLeftRadius: 16, borderTopRightRadius: 16, boxShadow: '0 -8px 32px rgba(0,0,0,0.24)', overflow: 'hidden' }}>
            <Content {...contentProps} />
          </div>
        </div>,
        document.body,
      );
    } else {
      const rect = anchorRef.current?.getBoundingClientRect?.();
      const viewportWidth = typeof window === 'undefined' ? 1280 : window.innerWidth;
      const viewportHeight = typeof window === 'undefined' ? 900 : window.innerHeight;
      const left = rect ? Math.max(8, Math.min(rect.left, viewportWidth - 8 - 440)) : 24;
      const bottom = rect ? viewportHeight - rect.top + 12 : 96;
      portal = createPortal(
        <div data-ca-popover="true" data-host-pill-popover="true" data-host-pill-id={item.id} data-placement="anchored" data-anchor-testid={frame.testID} style={{ position: 'fixed', left, bottom, zIndex: 2000, maxWidth: 'calc(100vw - 16px)' }}>
          <Content {...contentProps} />
        </div>,
        document.body,
      );
    }
  }
  return <>
    <HostComposerPillFrameProvider frame={frame}>
      <item.Component {...hostProps} />
    </HostComposerPillFrameProvider>
    {portal}
  </>;
}
export function PillHost({ agentId, hostId = 's1' }) {
  useFixtureRevision();
  const reg = registrationFor(hostId);
  return <HostContext.Provider value={hostId}>
    {reg.pillItems.map(item => <PillItemFrameHost key={item.id} item={item} agentId={agentId} hostId={hostId} />)}
  </HostContext.Provider>;
}

// R204: real host-shaped wrapper for registered assistant_message timeline transformers/renderers.
// Mirrors Paseo 0.22.4: transformTimelineItem returns the first non-undefined transformer result,
// then the row is wrapped in [data-history-row-id] + [data-message-id] (source.id preserved), and
// the plugin renderer receives the public PluginTimelineItemProps shape.
export function RichTimelineRows({ hostId = 's1', agentId = 'a1' }) {
  useFixtureRevision();
  const reg = registrationFor(hostId);
  const host = { id: hostId, label: `Test host ${hostId}` };
  return <div data-testid="rich-timeline-rows">
    {controls.richTimelineItems.map(entry => {
      const item = entry.item;
      const phase = entry.phase ?? 'complete';
      let result;
      for (const transformer of reg.timelineTransformers) {
        if (transformer.query?.itemType !== item.type) continue;
        try {
          const candidate = transformer.transform({ item, phase });
          if (candidate !== undefined) { result = candidate; break; }
        } catch { /* real host logs and keeps trying */ }
      }
      if (!result) {
        return <div key={item.messageId} data-history-row-id={`rich-${item.messageId}`} data-message-id={item.messageId}>
          <article data-testid="assistant-message"><p>{item.text}</p></article>
        </div>;
      }
      const out = result.items[0];
      const renderer = reg.timelineRenderers.find(candidate => candidate.kind === out.kind && candidate.version === out.version);
      const Component = renderer?.Component;
      return <div key={item.messageId} data-history-row-id={`rich-${item.messageId}`} data-message-id={item.messageId} data-plugin-row="true" data-plugin-kind={out.kind}>
        {Component
          ? <Component agentId={agentId} host={host} theme={theme} layout={layout} timestamp={new Date()} item={{ type: 'plugin', kind: out.kind, version: out.version, data: out.data }} />
          : <div data-testid="rich-timeline-missing-renderer">未注册 renderer {out.kind}</div>}
      </div>;
    })}
  </div>;
}
controls.mountRichTimeline = items => {
  controls.richTimelineItems = Array.isArray(items) ? items : [];
  controls.showRichTimeline = true;
  emit();
};
controls.clearRichTimeline = () => {
  controls.richTimelineItems = [];
  controls.showRichTimeline = false;
  emit();
};

// R57 pending：用真实注册的 session-goal 胶囊组件渲染各状态的汇总画廊（仅浏览器证据用，不参与生产入口）。
export function GoalPillGallery() {
  useFixtureRevision();
  // R81（派单 223）：逻辑上的「会话目标」胶囊由同一工厂注册到两个位置——停下位 session-goal-attention
  // 与末位 session-goal，任一状态恰好一个渲染。汇总画廊与真实宿主一样同时挂载两槽，观察真实投影。
  const goalItems = ['session-goal-attention', 'session-goal']
    .map(id => registrationFor('s1').pillItems.find(item => item.id === id))
    .filter(Boolean);
  const rows = controls.goalGalleryRows ?? [];
  return <div data-testid="goal-pill-gallery" style={{ position: 'fixed', inset: 0, zIndex: 1000, overflowY: 'auto', background: '#f5f5f6', color: '#252529', font: '14px system-ui', padding: '24px 16px 32px', boxSizing: 'border-box' }}>
    <div style={{ maxWidth: 760, margin: '0 auto' }}>
      <h1 style={{ fontSize: 22, margin: '0 0 4px' }}>R57 目标胶囊 · 宿主 160px 真实限宽</h1>
      <p style={{ margin: '0 0 16px', color: '#666' }}>真实 goal-view 派生 / 真实 ComposerPill 替身：只显示完整短状态或本地时间+续跑，摘要/原因/次数仅在面板与无障碍标签。</p>
      {rows.map(row => <div key={row.key} data-goal-gallery-row={row.key} style={{ display: 'flex', alignItems: 'center', gap: 12, minHeight: 42, padding: '6px 10px', marginBottom: 6, background: 'white', borderRadius: 10, border: '1px solid #e4e4e8' }}>
        <span style={{ width: 150, flexShrink: 0, color: '#555' }}>{row.caption}</span>
        <span data-goal-gallery-pill="true">{goalItems.map(item => <item.Component key={item.id} agentId={row.agentId} openPopover={() => {}} />)}</span>
      </div>)}
    </div>
  </div>;
}

// R185 phase 2: production QaImageBar imports HtmlFrame from the official UI kit even on web builds.
// The web test hosts never mount the native picker branch (Platform.OS === web), so this inert export keeps bundling faithful.
export function HtmlFrame() { return null; }
// v0.8.12: named react-native imports used by production keyboard avoidance / image primitives.
export const Dimensions = { get: () => ({ width: 390, height: 844 }), addEventListener: () => ({ remove() {} }) };
export const Keyboard = { addListener: () => ({ remove() {} }), dismiss: () => {} };
export function KeyboardAvoidingView(props) { return null; }
