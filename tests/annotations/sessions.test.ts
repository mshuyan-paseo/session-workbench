import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PluginAttachmentItem } from '@getpaseo/plugin';
import { MobileStorage } from '../../server/annotations/mobile-storage.ts';
import { SessionRegistry, type StateCall, type StateSubscribe } from '../../client/annotations/sessions.ts';
import { ANNOTATION_SOURCE_ID, AttachmentSync, type ComposerAttachmentPort } from '../../shared/attachment.ts';
import type { MobileRequest, MobileStateSnapshot } from '../../shared/mobile-rpc.ts';

const scope = { serverId: 's1', workspaceId: 'w1', agentId: 'a1' };
const anchor = { messageId: 'm1', rowId: '', start: 0, end: 2, quote: '原文', prefix: '', suffix: '' };
const emptyRaw = JSON.stringify({ version: 2, notes: [], batchIds: {}, attachmentRevisions: {} });
const flush = () => new Promise(resolve => setImmediate(resolve));
/** Real disk I/O may span several macrotasks: wait for the condition instead of one flush. */
async function until(predicate: () => boolean, what: string, timeoutMs = 3000) {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for: ${what}`);
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

async function withFolder(run: (folder: string) => Promise<void>) {
  const folder = await mkdtemp(join(tmpdir(), 'paseo-sessions-'));
  try { await run(folder); } finally { await rm(folder, { recursive: true, force: true }); }
}

/** Two independent clients (e.g. PC web and phone) sharing one host storage. */
function connect(storage: MobileStorage, hooks: {
  onCall?: (request: MobileRequest) => void;
  delayResponse?: (request: MobileRequest) => Promise<void>;
  capture?: (onEvent: (snapshot: MobileStateSnapshot) => void) => void;
  captureClosed?: (onClosed: (error?: Error) => void) => void;
  onSubscribe?: () => void;
  onUnsubscribe?: () => void;
  idleLeaseMs?: number;
} = {}) {
  const call: StateCall = async request => {
    hooks.onCall?.(request);
    const snapshot = await storage.action(request);
    await hooks.delayResponse?.(request);
    return snapshot;
  };
  const subscribe: StateSubscribe = (target, onEvent, onClosed) => {
    hooks.onSubscribe?.();
    hooks.capture?.(onEvent);
    hooks.captureClosed?.(error => onClosed?.(error));
    const watch = storage.watch(target, onEvent);
    watch.ready.catch(() => { /* load()'s read RPC surfaces a corrupt draft */ });
    return () => { hooks.onUnsubscribe?.(); watch.unsubscribe(); };
  };
  return new SessionRegistry(call, subscribe, hooks.idleLeaseMs !== undefined ? { idleLeaseMs: hooks.idleLeaseMs } : {});
}

/** Faithful synchronous double of the official composer attachment semantics. */
function fakeComposer() {
  let attachments: { sourceId: string; item: PluginAttachmentItem }[] = [];
  const port: ComposerAttachmentPort & { count(): number } = {
    get attachments() { return attachments; },
    addAttachment({ sourceId, item }) {
      if (!attachments.some(a => a.sourceId === sourceId && a.item.id === item.id)) attachments = [...attachments, { sourceId, item }];
    },
    removeAttachment({ sourceId, itemId }) {
      attachments = attachments.filter(a => !(a.sourceId === sourceId && a.item.id === itemId));
    },
    count() { return attachments.length; },
  };
  return port;
}

test('a phone add/update/remove/clear reaches the loaded PC session through the subscription', async () => withFolder(async folder => {
  const storage = new MobileStorage(folder);
  const pc = connect(storage), phone = connect(storage);
  const pcSession = pc.get(scope), phoneSession = phone.get(scope);
  await pcSession.load(); await phoneSession.load();
  assert.equal(pcSession.ready, true);
  assert.deepEqual(pcSession.store.drafts(scope), []);
  const pcRevision = pcSession.revision;

  await phoneSession.add(anchor, '手机上的问题');
  await flush();
  assert.equal(pcSession.store.drafts(scope).length, 1, 'the PC mirror received the push without any local action');
  assert.equal(pcSession.store.drafts(scope)[0].question, '手机上的问题');
  assert.ok(pcSession.revision > pcRevision, 'the push emitted a new revision for the UI');
  assert.equal(phoneSession.store.drafts(scope).length, 1, 'the writer also converges (echo push + RPC response)');

  const note = pcSession.store.drafts(scope)[0];
  await phoneSession.update(note.id, note.revision, '改后问题');
  await flush();
  assert.equal(pcSession.store.drafts(scope)[0].question, '改后问题');
  await phoneSession.remove(note.id, note.revision + 1);
  await flush();
  assert.deepEqual(pcSession.store.drafts(scope), []);
  await phoneSession.add(anchor, '再来一条');
  await flush();
  await phoneSession.clear();
  await flush();
  assert.deepEqual(pcSession.store.drafts(scope), [], 'clear broadcasts the empty draft');
  assert.equal(pcSession.store.batchId(scope), undefined);
  pc.dispose(); phone.dispose();
}));

test('registry global listeners fire on remote pushes; knownScopes and load stay idempotent', async () => withFolder(async folder => {
  const storage = new MobileStorage(folder);
  let reads = 0, subscribes = 0;
  const pc = connect(storage, { onCall: request => { if (request.op === 'read') reads++; }, onSubscribe: () => { subscribes++; } });
  const phone = connect(storage);
  let globalFires = 0;
  pc.subscribe(() => { globalFires++; });
  const session = pc.get(scope);
  assert.deepEqual(pc.knownScopes(), [scope]);
  await session.load(); await session.load();
  assert.equal(reads, 1, 'load() issues one read RPC');
  assert.equal(subscribes, 1, 'load() subscribes exactly once');
  const before = globalFires;
  await phone.get(scope).load();
  await phone.get(scope).add(anchor, '远端草稿');
  await flush();
  assert.ok(globalFires > before, 'a remote push re-schedules the web selection layer');
  assert.equal(pc.get(scope), session, 'one session per scope per registry');
  pc.dispose(); phone.dispose();
}));

test('stale pushes within one epoch are dropped; a new epoch accepts the seq reset', async () => withFolder(async folder => {
  const storage = new MobileStorage(folder);
  let deliver: ((snapshot: MobileStateSnapshot) => void) | undefined;
  const registry = connect(storage, { capture: onEvent => { deliver = onEvent; } });
  const session = registry.get(scope);
  await session.load();
  await session.add(anchor, '第一条');
  const current = await storage.action({ op: 'read', scope });
  assert.equal(current.seq, 1);
  // A stale push (older seq) must not roll the mirror back.
  deliver!({ raw: emptyRaw, epoch: current.epoch, seq: 0 });
  assert.equal(session.store.drafts(scope).length, 1, 'stale seq dropped');
  // An equal-seq echo with different content is equally stale.
  deliver!({ raw: emptyRaw, epoch: current.epoch, seq: 1 });
  assert.equal(session.store.drafts(scope).length, 1, 'equal seq dropped');
  // A newer seq applies.
  await session.add(anchor, '第二条');
  const newer = await storage.action({ op: 'read', scope });
  assert.equal(newer.seq, 2);
  assert.equal(session.store.drafts(scope).length, 2);
  // The host restarted: a new epoch with a reset seq must be accepted.
  deliver!({ raw: emptyRaw, epoch: 'restarted-epoch', seq: 0 });
  assert.deepEqual(session.store.drafts(scope), [], 'epoch switch accepts the seq reset');
  deliver!({ raw: newer.raw, epoch: 'restarted-epoch', seq: 1 });
  assert.equal(session.store.drafts(scope).length, 2, 'the new epoch advances normally');
  registry.dispose();
}));

test('a delayed RPC response never rolls back a newer push', async () => withFolder(async folder => {
  const storage = new MobileStorage(folder);
  let release: (() => void) | undefined;
  const pc = connect(storage, {
    delayResponse: async request => {
      if (request.op === 'add' && !release) await new Promise<void>(resolve => { release = resolve; });
    },
  });
  const phone = connect(storage);
  const pcSession = pc.get(scope), phoneSession = phone.get(scope);
  await pcSession.load(); await phoneSession.load();
  // The PC add lands on the host (seq 1) and its push applies, but the RPC
  // response is held back; meanwhile the phone adds again (seq 2).
  const pendingAdd = pcSession.add(anchor, 'PC 的第一条');
  await until(() => pcSession.store.drafts(scope).length === 1, 'the push applies the PC write while its response is held');
  await phoneSession.add(anchor, '手机的第二条');
  await until(() => pcSession.store.drafts(scope).length === 2, 'the phone write reaches the PC mirror');
  release!();
  await pendingAdd;
  await flush();
  assert.equal(pcSession.store.drafts(scope).length, 2, 'the stale response (seq 1) was dropped, no rollback');
  assert.deepEqual(pcSession.store.drafts(scope).map(n => n.question), ['PC 的第一条', '手机的第二条']);
  pc.dispose(); phone.dispose();
}));

test('ready stays false until the first snapshot so AttachmentSync never mis-clears', async () => withFolder(async folder => {
  const storage = new MobileStorage(folder);
  await storage.action({ op: 'add', scope, anchor, question: '宿主已有草稿' });
  const registry = connect(storage);
  const session = registry.get(scope);
  assert.equal(session.ready, false, 'before load the session is not ready');
  assert.deepEqual(session.store.drafts(scope), [], 'the unready mirror is empty, not authoritative');
  await session.load();
  assert.equal(session.ready, true);
  assert.equal(session.store.drafts(scope).length, 1, 'the first snapshot restores the host draft');
  registry.dispose();
}));

test('dispose releases the subscription: later remote writes never emit', async () => withFolder(async folder => {
  const storage = new MobileStorage(folder);
  const pc = connect(storage), phone = connect(storage);
  const pcSession = pc.get(scope), phoneSession = phone.get(scope);
  await pcSession.load(); await phoneSession.load();
  let fires = 0;
  pcSession.subscribe(() => { fires++; });
  pc.dispose();
  const revision = pcSession.revision;
  await phoneSession.add(anchor, '退订后的草稿');
  await flush();
  assert.equal(fires, 0);
  assert.equal(pcSession.revision, revision);
  assert.deepEqual(pcSession.store.drafts(scope), [], 'the disposed mirror is frozen');
  phone.dispose();
}));

test('a daemon-closed subscription is rebuilt by the next load() and keeps mirroring', async () => withFolder(async folder => {
  const storage = new MobileStorage(folder);
  let subscribes = 0;
  let close: ((error?: Error) => void) | undefined;
  const pc = connect(storage, {
    onSubscribe: () => { subscribes++; },
    captureClosed: onClosed => { close = onClosed; },
  });
  const phone = connect(storage);
  const pcSession = pc.get(scope), phoneSession = phone.get(scope);
  await pcSession.load(); await phoneSession.load();
  assert.equal(subscribes, 1);

  close!(new Error('宿主关闭了订阅'));
  assert.equal(pcSession.error, '宿主关闭了订阅', 'the close reason is surfaced once');
  // load() must really recreate the subscription, not return the dead handle.
  await pcSession.load();
  assert.equal(subscribes, 2, 'the next load() rebuilds the closed subscription');
  await flush();
  await phoneSession.add(anchor, '重连后的草稿');
  await flush();
  assert.equal(pcSession.store.drafts(scope).length, 1, 'the rebuilt subscription receives pushes again');
  assert.equal(pcSession.error, '', 'a fresh snapshot clears the close reason');
  pc.dispose(); phone.dispose();
}));

test('subscription close and load failures surface sanitized errors (R2-G5-03)', async () => withFolder(async folder => {
  const storage = new MobileStorage(folder);
  let close: ((error?: Error) => void) | undefined;
  const pc = connect(storage, { captureClosed: onClosed => { close = onClosed; } });
  const session = pc.get(scope);
  await session.load();
  close!(new Error('宿主关闭了订阅 Bearer secret-xyz token=abc123 password=p4ss'));
  assert.ok(session.error.includes('[REDACTED]'), 'close reason is redacted');
  assert.ok(session.error.includes('宿主关闭了订阅'), 'readable hint preserved');
  assert.ok(!session.error.includes('secret-xyz'));
  assert.ok(!session.error.includes('abc123'));
  assert.ok(!session.error.includes('p4ss'));
  pc.dispose();

  // load() 失败路径同样脱敏。
  const failingStorage = { action: async () => { throw new Error('读取失败 Bearer secret-xyz token=abc123 password=p4ss'); }, watch: () => ({ ready: Promise.resolve(), unsubscribe() {} }) } as any;
  const failing = connect(failingStorage);
  const failSession = failing.get(scope);
  // load() 按设计向调用方拒绝（调用方各自经脱敏展示）；会话错误态必须已脱敏。
  await failSession.load().catch(() => {});
  assert.ok(failSession.error.includes('[REDACTED]'), 'load error is redacted');
  assert.ok(failSession.error.includes('读取失败'));
  assert.ok(!failSession.error.includes('secret-xyz'));
  assert.ok(!failSession.error.includes('abc123'));
  assert.ok(!failSession.error.includes('p4ss'));
  failing.dispose();
}));

test('scopes stay isolated across hosts and agents', async () => withFolder(async folder => {
  const storage = new MobileStorage(folder);
  const registry = connect(storage);
  const otherHost = { ...scope, serverId: 's2' };
  const otherAgent = { ...scope, agentId: 'a2' };
  const session = registry.get(scope), hostSession = registry.get(otherHost), agentSession = registry.get(otherAgent);
  await session.load(); await hostSession.load(); await agentSession.load();
  await session.add(anchor, '本会话草稿');
  await flush();
  assert.deepEqual(hostSession.store.drafts(otherHost), [], 'another host never receives the push');
  assert.deepEqual(agentSession.store.drafts(otherAgent), [], 'another agent never receives the push');
  assert.equal(registry.knownScopes().length, 3);
  registry.dispose();
}));

test('cross-end AttachmentSync: phone add pushes the PC attachment, phone send-clear removes it and resets observation', async () => withFolder(async folder => {
  const storage = new MobileStorage(folder);
  const pc = connect(storage), phone = connect(storage);
  const pcSession = pc.get(scope), phoneSession = phone.get(scope);
  await pcSession.load(); await phoneSession.load();
  const sync = new AttachmentSync();
  const composer = fakeComposer();
  // PC opened an empty draft session: nothing to push, nothing observed.
  assert.equal(sync.reconcile(composer, pcSession.store, scope), 'noop');
  // The phone adds a draft; the push bumps the PC revision and the pill effect reconciles.
  await phoneSession.add(anchor, '手机上的问题');
  await flush();
  assert.equal(sync.reconcile(composer, pcSession.store, scope), 'pushed');
  assert.equal(composer.count(), 1);
  assert.equal(composer.attachments[0].sourceId, ANNOTATION_SOURCE_ID);
  assert.ok(composer.attachments[0].item.text.includes('手机上的问题'));
  assert.equal(sync.reconcile(composer, pcSession.store, scope), 'noop', 'the host snapshot confirms the observation');
  // The phone sends: Paseo clears its composer and the phone session clears the
  // host drafts; the empty broadcast removes the PC's leftover attachment.
  await phoneSession.clear();
  await flush();
  assert.deepEqual(pcSession.store.drafts(scope), []);
  assert.equal(sync.reconcile(composer, pcSession.store, scope), 'removed-stale');
  assert.equal(composer.count(), 0);
  // observedScopes was reset: a later phone add re-pushes instead of mis-clearing.
  await phoneSession.add(anchor, '发送后的新问题');
  await flush();
  assert.equal(sync.reconcile(composer, pcSession.store, scope), 'pushed');
  assert.equal(composer.count(), 1);
  pc.dispose(); phone.dispose();
}));

test('cross-end AttachmentSync: PC × removal clears the host drafts and the phone attachment', async () => withFolder(async folder => {
  const storage = new MobileStorage(folder);
  const pc = connect(storage), phone = connect(storage);
  const pcSession = pc.get(scope), phoneSession = phone.get(scope);
  await pcSession.load(); await phoneSession.load();
  const pcSync = new AttachmentSync(), phoneSync = new AttachmentSync();
  const pcComposer = fakeComposer(), phoneComposer = fakeComposer();
  await pcSession.add(anchor, 'PC 上的问题');
  await flush();
  assert.equal(pcSync.reconcile(pcComposer, pcSession.store, scope), 'pushed');
  assert.equal(phoneSync.reconcile(phoneComposer, phoneSession.store, scope), 'pushed');
  assert.equal(pcSync.reconcile(pcComposer, pcSession.store, scope), 'noop');
  assert.equal(phoneSync.reconcile(phoneComposer, phoneSession.store, scope), 'noop');
  // The user removes the aggregate attachment on the PC (×): the reconciler
  // decides to clear, the caller applies it through the session, and the phone
  // receives the empty broadcast and drops its own leftover attachment.
  pcComposer.removeAttachment({ sourceId: ANNOTATION_SOURCE_ID, itemId: pcComposer.attachments[0].item.id });
  assert.equal(pcSync.reconcile(pcComposer, pcSession.store, scope), 'cleared-drafts');
  await pcSession.clear();
  await flush();
  assert.deepEqual(phoneSession.store.drafts(scope), []);
  assert.equal(phoneSync.reconcile(phoneComposer, phoneSession.store, scope), 'removed-stale');
  assert.equal(phoneComposer.count(), 0);
  assert.equal(pcComposer.count(), 0);
  pc.dispose(); phone.dispose();
}));

test('retain/release keeps one host subscription per scope and disposes an idle session', async () => withFolder(async folder => {
  const storage = new MobileStorage(folder);
  let subscribes = 0, unsubscribes = 0;
  const registry = connect(storage, {
    idleLeaseMs: 25,
    onSubscribe: () => { subscribes++; },
    onUnsubscribe: () => { unsubscribes++; },
  });
  const session = registry.get(scope);
  const releaseA = session.retain();
  const releaseB = session.retain();
  await session.load();
  await flush();
  assert.equal(subscribes, 1, 'two owners share the one subscription');
  releaseA();
  releaseA(); // idempotent: a double release never over-decrements
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(unsubscribes, 0, 'the second owner keeps the session alive past the lease');
  releaseB();
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(unsubscribes, 1, 'the last release frees the host subscription');
  assert.deepEqual(registry.knownScopes(), [], 'the idle session leaves the registry');
}));

test('an idle session with unsent drafts keeps mirroring until they clear', async () => withFolder(async folder => {
  const storage = new MobileStorage(folder);
  let unsubscribes = 0;
  const registry = connect(storage, { idleLeaseMs: 25, onUnsubscribe: () => { unsubscribes++; } });
  const session = registry.get(scope);
  await session.load();
  await session.add(anchor, '还没发送的草稿');
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(unsubscribes, 0, 'drafts keep the session alive so later pushes still arrive');
  assert.deepEqual(registry.knownScopes(), [scope]);
  await session.clear();
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(unsubscribes, 1, 'clearing the drafts lets the idle lease release the subscription');
  assert.deepEqual(registry.knownScopes(), []);
}));

test('a retained session ignores the idle lease and a fresh get recreates it after disposal', async () => withFolder(async folder => {
  const storage = new MobileStorage(folder);
  let subscribes = 0;
  const registry = connect(storage, { idleLeaseMs: 20, onSubscribe: () => { subscribes++; } });
  const session = registry.get(scope);
  const release = session.retain();
  await session.load();
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(registry.get(scope), session, 'a referenced session is never disposed');
  assert.equal(subscribes, 1);
  release();
  await new Promise(resolve => setTimeout(resolve, 60));
  const recreated = registry.get(scope);
  assert.notEqual(recreated, session, 'after disposal a new session is created on demand');
  await recreated.load();
  assert.equal(subscribes, 2, 'the recreated session establishes its own subscription');
  registry.dispose();
}));
