import React, { createContext, forwardRef, useContext, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { AnnotationStore } from './shared/store.ts';
import { scopeKey } from './shared/model.ts';
// 派单 79：需求视图派生复用服务端/客户端共用的权威纯函数（仅类型导入 contracts，无运行时循环）。
import { requirementViewOf } from './shared/requirements.ts';
// 派单 106-A：官方 <Markdown> 块级渲染替身（与原生 E2E 共用同一模块，纯文本逐字保真）。
import { renderMarkdownBlocks } from './tests/shared/markdown-blocks.jsx';
// 派单 135-B R1：真实 Paseo 浅/深主题令牌（出处见 host-theme.mjs PROVENANCE）。
import { lightTheme, darkTheme } from './tests/host-theme.mjs';
// 派单 158：共享 RN-web 样式展开与真实 Lucide SVG 图标（零运行时依赖）。
import { rnStyle, rnTextStyle, Icon } from './tests/shared/rn-test-primitives.jsx';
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
/** R57 pending：真实 GoalRuntime 还读取投影的等待/权限字段；仅测试替身提供可控实时事实。 */
controls.setAgentLive = (agentId, patch) => {
  Object.assign(agentSnapshot(agentId), patch);
  emit();
  for (const observer of liveObservers.get('s1') ?? []) {
    try { observer.update({ type: 'agent_update', payload: { kind: 'upsert', agent: { id: agentId, ...patch } } }); } catch {}
  }
};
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
export const Text = ({ children, style, accessibilityRole, accessibilityLabel, testID }) => <span data-testid={testID} style={rnTextStyle(style)} role={accessibilityRole} aria-label={accessibilityLabel}>{children}</span>;
export const Pressable = ({ children, style, onPress, disabled, accessibilityLabel, accessibilityRole, accessibilityState, testID }) => (
  <div data-testid={testID} role={accessibilityRole ?? 'button'} aria-label={accessibilityLabel} aria-disabled={disabled ? true : undefined} aria-checked={accessibilityState?.checked} onClick={disabled ? undefined : onPress} style={{ boxSizing: 'border-box', display: 'flex', flexDirection: 'column', alignItems: 'stretch', flexShrink: 0, ...rnStyle(style) }}>{children}</div>
);
// R57：对齐真实宿主 0.22.3 ComposerPill 布局（保留分支的真实限宽）。
// 安装包 app-dist 中 ComposerPill 给 Pill 传 style:{maxWidth:160}，Pill 的 Text numberOfLines:1 + flexShrink:1，
// 即胶囊最宽 160、单行省略号截断；旧替身裸 button 无 maxWidth 导致 390 宽假超宽。
// Icon 采用主分支共享 rn-test-primitives.jsx 的真实 Lucide 图标（文件头部已 import 并 re-export），不再本地裸 span。
export const ComposerPill = ({ label, title, onPress }) => <button aria-label={title ?? label} onClick={onPress}
  style={{ maxWidth: 160, display: 'inline-flex', alignItems: 'center', minWidth: 0, flexShrink: 1 }}>
  <span data-composer-pill-label="true" style={{ display: 'block', minWidth: 0, flexShrink: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{label}</span>
</button>;
// 派单 106-A：块级/换行文本忠实渲染（### 小标题 / - 列表项 / **加粗** / 空行分段），
// data-markdown="true" 包装保留；无标记纯文本 textContent 与原文逐字一致。
// 派单 135-B R1：文字色取主题 foreground（官方 Markdown 同语义），随主题切换重渲染。
export const Markdown = ({ children }) => { useFixtureRevision(); return <div data-markdown="true" style={{ color: theme.colors.foreground }}>{renderMarkdownBlocks(children)}</div>; };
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
export const Modal = ({ open, title, children }) => open ? createPortal(<div role="dialog" aria-label={title}>{children}</div>, document.body) : null;
Modal.Content = ({ children }) => <div>{children}</div>;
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
    // 派单 89-B（R3-G4-01）：对齐 engine.setGoalTransaction（engine.ts:517-557）——
    // 任意 existing（含 deleted/completed）作 base 继承 createdAt/revision；续跑计数/历史/loop/来源显式重置。
    // 替身快照无 provider/model：lastActiveProvider 回退 existing、lastActiveModel 为 null
    // （与 engine `snapshot?.agent?.provider ?? existing?.lastActiveProvider ?? null` / `snapshot?.agent?.model ?? null` 同形）。
    const doc = {
      version: 1, agentId, maxContinuations: 30,
      ...(existing ?? {}),
      text: input.text, active: true, status: 'active', archivedAt: null,
      revision: (existing?.revision ?? 0) + 1,
      createdAt: existing?.createdAt ?? now, updatedAt: now,
      continuationCount: 0, lastContinuedTurnId: null, nativeGoalProvider: null, loop: undefined,
      origin: 'user', rationale: undefined, triggerMessageId: undefined, history: undefined,
      lastActiveProvider: existing?.lastActiveProvider ?? null, lastActiveModel: null,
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
// 派单 135-B R1：真实 Paseo 0.22.2 主题令牌（tests/host-theme.mjs，出处见该模块 PROVENANCE），
// 删除旧 #444 统一映射（文字色与背景同值致截图不可读的失真替身）。theme 可经 controls.setTheme 浅/深切换。
export const theme = {
  colors: { ...lightTheme.colors },
  fontSize: { ...lightTheme.fontSize },
};
controls.setTheme = (mode) => { const t = mode === 'dark' ? darkTheme : lightTheme; theme.colors = { ...t.colors }; theme.fontSize = { ...t.fontSize }; emit(); };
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
    // L-5（派单 100-C）：底线 >=0.22.0 宿主必然提供 addSlashCommand，替身忠实补齐。
    addSlashCommand() { return () => {}; },
    // R48 多选卡片时间线注册替身（桌面/移动均支持）。
    addTimelineRenderer() { return () => {}; },
    addTimelineTransformer() { return () => {}; },
    composers(selector) { return [composerFor(selector.agentId ?? 'a1', hostId)]; },
    // R57 pending：官方 usePaseo().agents.list({subscribe}) 观察替身，供真实 goalStore 补齐 waiting/permissions 字段。
    paseo: {
      agents: {
        async list() {
          return {
            entries: [], pageInfo: { hasMore: false },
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

// R57 pending：用真实注册的 session-goal 胶囊组件渲染各状态的汇总画廊（仅浏览器证据用，不参与生产入口）。
export function GoalPillGallery() {
  useFixtureRevision();
  const goalItem = registrationFor('s1').pillItems.find(item => item.id === 'session-goal');
  const GoalPill = goalItem?.Component;
  const rows = controls.goalGalleryRows ?? [];
  return <div data-testid="goal-pill-gallery" style={{ position: 'fixed', inset: 0, zIndex: 1000, overflowY: 'auto', background: '#f5f5f6', color: '#252529', font: '14px system-ui', padding: '24px 16px 32px', boxSizing: 'border-box' }}>
    <div style={{ maxWidth: 760, margin: '0 auto' }}>
      <h1 style={{ fontSize: 22, margin: '0 0 4px' }}>R57 目标胶囊 · 宿主 160px 真实限宽</h1>
      <p style={{ margin: '0 0 16px', color: '#666' }}>真实 goal-view 派生 / 真实 ComposerPill 替身：只显示完整短状态或本地时间+续跑，摘要/原因/次数仅在面板与无障碍标签。</p>
      {rows.map(row => <div key={row.key} data-goal-gallery-row={row.key} style={{ display: 'flex', alignItems: 'center', gap: 12, minHeight: 42, padding: '6px 10px', marginBottom: 6, background: 'white', borderRadius: 10, border: '1px solid #e4e4e8' }}>
        <span style={{ width: 150, flexShrink: 0, color: '#555' }}>{row.caption}</span>
        <span data-goal-gallery-pill="true">{GoalPill ? <GoalPill agentId={row.agentId} openPopover={() => {}} /> : null}</span>
      </div>)}
    </div>
  </div>;
}
