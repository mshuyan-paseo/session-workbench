import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MobileStorage, draftOwnerAgentIds, draftWorkspaceCounts } from '../../server/annotations/mobile-storage.ts';
import { scopeKey } from '../../shared/model.ts';
import type { MobileStateSnapshot } from '../../shared/mobile-rpc.ts';
const scope = { serverId: 's1', workspaceId: 'w1', agentId: 'a1' };
const anchor = { messageId: 'm1', rowId: '', start: 0, end: 2, quote: '原文', prefix: '', suffix: '' };
const key = createHash('sha256').update(scopeKey(scope)).digest('hex');
const v1State = { version: 1, sent: [{ id: 'n1', ...scope, anchor, question: '旧已发送', revision: 1, order: 1, createdAt: 1, updatedAt: 1 }], notes: [{ id: 'n2', ...scope, anchor, question: '旧草稿', revision: 1, order: 2, createdAt: 1, updatedAt: 1 }] };
const v2Draft = { version: 2, notes: [{ id: 'n3', ...scope, anchor, question: '已有草稿', revision: 1, order: 1, createdAt: 1, updatedAt: 1 }], batchIds: { [scopeKey(scope)]: 'b1' }, attachmentRevisions: { [scopeKey(scope)]: 1 } };
const parse = (snapshot: MobileStateSnapshot) => JSON.parse(snapshot.raw);
const keyFor = (agentId: string) => createHash('sha256').update(scopeKey({ ...scope, agentId })).digest('hex');
const ownerNote = (agentId: string, index: number) => ({
  id: `n-${index}`, serverId: scope.serverId, workspaceId: scope.workspaceId, agentId,
  anchor, question: '草稿', revision: 1, order: index + 1, createdAt: 1, updatedAt: 1,
});
const ownersDraft = (agentIds: string[]) => JSON.stringify({
  version: 2, notes: agentIds.map(ownerNote), batchIds: {}, attachmentRevisions: {},
});
const legacyOwnersDraft = (agentIds: string[]) => JSON.stringify({
  version: 1, notes: agentIds.map(ownerNote), batches: [],
});
const sorted = (values: Iterable<string>) => [...values].sort();
test('mobile writes are serialized, persisted, scoped and revisions guard conflicts', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'paseo-mobile-'));
  try {
    const store = new MobileStorage(folder);
    await Promise.all(['第一问', '第二问'].map(question => store.action({ op: 'add', scope, anchor, question })));
    const firstRead = parse(await new MobileStorage(folder).action({ op: 'read', scope }));
    assert.equal(firstRead.notes.length, 2);
    assert.ok(firstRead.batchIds && Object.values(firstRead.batchIds).length === 1);
    assert.equal(parse(await store.action({ op: 'read', scope: { ...scope, serverId: 'other' } })).notes.length, 0);
    await store.action({ op: 'update', scope, id: firstRead.notes[0].id, revision: 1, question: '新问题' });
    const updated = parse(await store.action({ op: 'read', scope }));
    assert.equal(updated.notes[0].question, '新问题');
    await assert.rejects(store.action({ op: 'update', scope, id: firstRead.notes[0].id, revision: 1, question: '冲突' }));
    const cleared = parse(await store.action({ op: 'clear', scope }));
    assert.deepEqual(cleared.notes, []);
    assert.deepEqual(cleared.batchIds, {});
  } finally { await rm(folder, { recursive: true, force: true }); }
});
test('remove keeps the batch id until the last draft and then drops it', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'paseo-mobile-'));
  try {
    const store = new MobileStorage(folder);
    await store.action({ op: 'add', scope, anchor, question: '第一问' });
    const read = parse(await store.action({ op: 'read', scope }));
    await store.action({ op: 'add', scope, anchor, question: '第二问' });
    await store.action({ op: 'remove', scope, id: read.notes[0].id, revision: 1 });
    const partial = parse(await store.action({ op: 'read', scope }));
    assert.equal(partial.notes.length, 1);
    assert.equal(Object.keys(partial.batchIds).length, 1);
    await store.action({ op: 'remove', scope, id: partial.notes[0].id, revision: 1 });
    const empty = parse(await store.action({ op: 'read', scope }));
    assert.deepEqual(empty.batchIds, {});
  } finally { await rm(folder, { recursive: true, force: true }); }
});
async function withFolder(run: (folder: string) => Promise<void>) {
  const folder = await mkdtemp(join(tmpdir(), 'paseo-mobile-'));
  try { await run(folder); } finally { await rm(folder, { recursive: true, force: true }); }
}
test('legacy version 1 file is kept byte-for-byte and a fresh v2 store starts beside it', async () => withFolder(async folder => {
  const legacy = join(folder, `${key}.json`), legacyRaw = JSON.stringify(v1State);
  await writeFile(legacy, legacyRaw, 'utf8');
  const store = new MobileStorage(folder);
  const read = parse(await store.action({ op: 'read', scope }));
  assert.equal(read.version, 2);
  assert.deepEqual(read.notes, []);
  assert.deepEqual(read.batchIds, {});
  assert.deepEqual(await readdir(folder), [`${key}.json`], 'a pure read must not create the v2 file');
  await store.action({ op: 'add', scope, anchor, question: '新问题' });
  const added = JSON.parse(await readFile(join(folder, `${key}.v2.json`), 'utf8'));
  assert.equal(added.version, 2);
  assert.deepEqual(added.notes.map((n: { question: string }) => n.question), ['新问题']);
  assert.equal(await readFile(legacy, 'utf8'), legacyRaw, 'legacy v1 file must stay untouched');
}));
test('a version 2 draft written by v0.2.0 to the legacy path is adopted and then migrates to the v2 file', async () => withFolder(async folder => {
  const legacy = join(folder, `${key}.json`), legacyRaw = JSON.stringify(v2Draft);
  await writeFile(legacy, legacyRaw, 'utf8');
  const store = new MobileStorage(folder);
  const read = parse(await store.action({ op: 'read', scope }));
  assert.deepEqual(read.notes.map((n: { question: string }) => n.question), ['已有草稿']);
  assert.deepEqual(read.batchIds, v2Draft.batchIds);
  assert.deepEqual(read.attachmentRevisions, v2Draft.attachmentRevisions);
  assert.deepEqual(await readdir(folder), [`${key}.json`], 'reading an adopted draft must not write the v2 file');
  await store.action({ op: 'update', scope, id: 'n3', revision: 1, question: '改后问题' });
  const updated = JSON.parse(await readFile(join(folder, `${key}.v2.json`), 'utf8'));
  assert.equal(updated.notes[0].question, '改后问题');
  assert.equal(updated.notes[0].revision, 2);
  assert.equal(await readFile(legacy, 'utf8'), legacyRaw, 'legacy file must stay untouched after the migration');
  await store.action({ op: 'remove', scope, id: 'n3', revision: 2 });
  assert.deepEqual(JSON.parse(await readFile(join(folder, `${key}.v2.json`), 'utf8')).notes, []);
  const cleared = parse(await store.action({ op: 'clear', scope }));
  assert.deepEqual(cleared.notes, []);
  const reread = parse(await new MobileStorage(folder).action({ op: 'read', scope }));
  assert.deepEqual(reread.notes, [], 'the v2 file wins over the stale legacy draft');
  assert.deepEqual(reread.batchIds, {});
  assert.equal(await readFile(legacy, 'utf8'), legacyRaw);
}));
test('corrupt files are protected: a broken v2 file throws and is never overwritten, a broken legacy file does not block v2', async () => withFolder(async folder => {
  const v2 = join(folder, `${key}.v2.json`), v2Raw = '{broken';
  await writeFile(v2, v2Raw, 'utf8');
  const store = new MobileStorage(folder);
  for (const op of ['read', 'clear'] as const) {
    await assert.rejects(store.action({ op, scope }), (error: Error) => /恢复|损坏/.test(error.message));
    assert.equal(await readFile(v2, 'utf8'), v2Raw, `op ${op} must not overwrite the corrupt v2 file`);
  }
  await assert.rejects(store.action({ op: 'add', scope, anchor, question: 'x' }), (error: Error) => /恢复|损坏/.test(error.message));
  assert.equal(await readFile(v2, 'utf8'), v2Raw);
  assert.deepEqual((await readdir(folder)).filter(name => name !== `${key}.v2.json`), [], 'no temporary files may be left behind');
  const other = { ...scope, agentId: 'a2' };
  const otherKey = createHash('sha256').update(scopeKey(other)).digest('hex');
  const legacy = join(folder, `${otherKey}.json`), legacyRaw = 'not json at all';
  await writeFile(legacy, legacyRaw, 'utf8');
  const otherStore = new MobileStorage(folder);
  const empty = parse(await otherStore.action({ op: 'read', scope: other }));
  assert.equal(empty.version, 2);
  assert.deepEqual(empty.notes, []);
  await otherStore.action({ op: 'add', scope: other, anchor, question: '隔离写入' });
  assert.deepEqual(JSON.parse(await readFile(join(folder, `${otherKey}.v2.json`), 'utf8')).notes.map((n: { question: string }) => n.question), ['隔离写入']);
  assert.equal(await readFile(legacy, 'utf8'), legacyRaw, 'corrupt legacy file must stay untouched');
}));
test('epoch is per instance and seq advances only on actual persisted changes', async () => withFolder(async folder => {
  const store = new MobileStorage(folder);
  const initial = await store.action({ op: 'read', scope });
  assert.equal(initial.seq, 0, 'the first read of a scope is seq 0');
  assert.equal(typeof initial.epoch, 'string');
  assert.ok(initial.epoch.length > 0);
  const added = await store.action({ op: 'add', scope, anchor, question: '第一问' });
  assert.equal(added.seq, 1);
  assert.equal(added.epoch, initial.epoch, 'one instance keeps one epoch');
  const read = await store.action({ op: 'read', scope });
  assert.equal(read.seq, 1, 'a read never advances seq');
  assert.equal(read.raw, added.raw);
  const note = JSON.parse(added.raw).notes[0];
  await assert.rejects(store.action({ op: 'update', scope, id: note.id, revision: 99, question: '冲突' }));
  assert.equal((await store.action({ op: 'read', scope })).seq, 1, 'a rejected change never advances seq');
  const updated = await store.action({ op: 'update', scope, id: note.id, revision: 1, question: '新问题' });
  assert.equal(updated.seq, 2);
  const removed = await store.action({ op: 'remove', scope, id: note.id, revision: 2 });
  assert.equal(removed.seq, 3);
  const clearedEmpty = await store.action({ op: 'clear', scope });
  assert.equal(clearedEmpty.seq, 3, 'clearing an already empty scope is not a change');
  const otherScope = { ...scope, agentId: 'a2' };
  assert.equal((await store.action({ op: 'read', scope: otherScope })).seq, 0, 'seq is per scope');
  await store.action({ op: 'add', scope: otherScope, anchor, question: '另一会话' });
  assert.equal((await store.action({ op: 'read', scope: otherScope })).seq, 1);
  assert.equal((await store.action({ op: 'read', scope })).seq, 3, 'scopes do not share seq');
}));
test('a restarted storage instance rotates the epoch and restarts seq while drafts persist', async () => withFolder(async folder => {
  const before = new MobileStorage(folder);
  await before.action({ op: 'add', scope, anchor, question: '重启前的草稿' });
  await before.action({ op: 'add', scope, anchor, question: '第二条' });
  assert.equal((await before.action({ op: 'read', scope })).seq, 2);
  const after = new MobileStorage(folder);
  assert.notEqual(after.epoch, before.epoch, 'a restart rotates the epoch');
  const snapshot = await after.action({ op: 'read', scope });
  assert.equal(snapshot.seq, 0, 'the in-memory seq restarts at 0');
  assert.deepEqual(JSON.parse(snapshot.raw).notes.map((n: { question: string }) => n.question), ['重启前的草稿', '第二条']);
  const next = await after.action({ op: 'add', scope, anchor, question: '重启后的草稿' });
  assert.equal(next.seq, 1);
  assert.equal(next.epoch, after.epoch);
}));
test('watch delivers the initial snapshot atomically and then every actual change', async () => withFolder(async folder => {
  const store = new MobileStorage(folder);
  await store.action({ op: 'add', scope, anchor, question: '订阅前的草稿' });
  const events: MobileStateSnapshot[] = [];
  const watch = store.watch(scope, snapshot => { events.push(snapshot); });
  await watch.ready;
  assert.equal(events.length, 1, 'exactly one initial snapshot');
  assert.deepEqual(JSON.parse(events[0].raw).notes.map((n: { question: string }) => n.question), ['订阅前的草稿'], 'writes before the subscribe are contained in the initial snapshot');
  assert.equal(events[0].seq, 1);
  await store.action({ op: 'read', scope });
  assert.equal(events.length, 1, 'a read pushes nothing');
  const note = JSON.parse(events[0].raw).notes[0];
  await store.action({ op: 'update', scope, id: note.id, revision: 1, question: '改后问题' });
  assert.equal(events.length, 2);
  assert.equal(events[1].seq, 2);
  assert.ok(events[1].raw.includes('改后问题'));
  await store.action({ op: 'remove', scope, id: note.id, revision: 2 });
  assert.equal(events.length, 3);
  assert.equal(events[2].seq, 3);
  await store.action({ op: 'clear', scope });
  assert.equal(events.length, 3, 'clearing an empty scope pushes nothing');
  await store.action({ op: 'add', scope, anchor, question: '清空后的新草稿' });
  assert.equal(events.length, 4);
  assert.equal(events[3].seq, 4);
  await store.action({ op: 'clear', scope });
  assert.equal(events.length, 5);
  assert.deepEqual(JSON.parse(events[4].raw).notes, []);
  assert.equal(events[4].seq, 5);
  watch.unsubscribe();
  watch.unsubscribe(); // idempotent
  await store.action({ op: 'add', scope, anchor, question: '退订后的草稿' });
  assert.equal(events.length, 5, 'an unsubscribed watcher receives nothing');
}));
test('watch registration queued behind a pending write cannot lose the write', async () => withFolder(async folder => {
  const store = new MobileStorage(folder);
  const events: MobileStateSnapshot[] = [];
  // The add is queued first but not awaited; the watch registration lines up
  // behind it and must see the added draft in its initial snapshot.
  const pendingAdd = store.action({ op: 'add', scope, anchor, question: '排队中的草稿' });
  const watch = store.watch(scope, snapshot => { events.push(snapshot); });
  await Promise.all([pendingAdd, watch.ready]);
  assert.equal(events.length, 1);
  assert.deepEqual(JSON.parse(events[0].raw).notes.map((n: { question: string }) => n.question), ['排队中的草稿']);
  assert.equal(events[0].seq, 1);
  await store.action({ op: 'add', scope, anchor, question: '订阅后的草稿' });
  assert.equal(events.length, 2);
  assert.equal(events[1].seq, 2);
  watch.unsubscribe();
}));
test('watch unsubscribe before the queued registration runs delivers nothing', async () => withFolder(async folder => {
  const store = new MobileStorage(folder);
  const events: MobileStateSnapshot[] = [];
  const pendingAdd = store.action({ op: 'add', scope, anchor, question: '草稿' });
  const watch = store.watch(scope, snapshot => { events.push(snapshot); });
  watch.unsubscribe();
  await Promise.all([pendingAdd, watch.ready]);
  assert.equal(events.length, 0);
  await store.action({ op: 'add', scope, anchor, question: '另一条' });
  assert.equal(events.length, 0);
}));
test('watchers are per scope: parallel watchers all fire, other scopes stay silent', async () => withFolder(async folder => {
  const store = new MobileStorage(folder);
  const first: MobileStateSnapshot[] = [], second: MobileStateSnapshot[] = [], other: MobileStateSnapshot[] = [];
  const otherScope = { ...scope, agentId: 'a2' };
  const watchA = store.watch(scope, snapshot => { first.push(snapshot); });
  const watchB = store.watch(scope, snapshot => { second.push(snapshot); });
  const watchC = store.watch(otherScope, snapshot => { other.push(snapshot); });
  await Promise.all([watchA.ready, watchB.ready, watchC.ready]);
  await store.action({ op: 'add', scope, anchor, question: '本会话草稿' });
  assert.equal(first.length, 2);
  assert.equal(second.length, 2);
  assert.equal(other.length, 1, 'the other scope only keeps its initial snapshot');
  await store.action({ op: 'add', scope: otherScope, anchor, question: '另一会话草稿' });
  assert.equal(first.length, 2);
  assert.equal(other.length, 2);
  watchA.unsubscribe(); watchB.unsubscribe(); watchC.unsubscribe();
}));
test('a failed disk write neither advances seq nor notifies watchers', async () => withFolder(async folder => {
  // Inject a failing atomic rename into a real, writable directory. The previous
  // "regular file as the storage folder" trick was platform-dependent: POSIX
  // readIfExists throws ENOTDIR before the write path, Windows returns ENOENT.
  // With the seam, ready resolves through a real successful read (empty state)
  // and only the atomic replace fails, identically on every platform.
  const injected = Object.assign(new Error('injected rename failure'), { code: 'EIO' });
  const store = new MobileStorage(folder, { rename: async () => { throw injected; } });
  const events: MobileStateSnapshot[] = [];
  const watch = store.watch(scope, snapshot => { events.push(snapshot); });
  await watch.ready;
  await assert.rejects(
    store.action({ op: 'add', scope, anchor, question: '写不进去' }),
    (error: Error) => error === injected,
  );
  const leftovers = (await readdir(folder)).filter(name => name.endsWith('.tmp'));
  assert.deepEqual(leftovers, [], 'the failed write cleans up its .tmp file');
  assert.equal(events.length, 1, 'only the initial snapshot; the failed write pushes nothing');
  assert.equal((await store.action({ op: 'read', scope })).seq, 0, 'the failed write never advanced seq');
  watch.unsubscribe();
}));
test('watch on a corrupt draft rejects ready instead of delivering a broken snapshot', async () => withFolder(async folder => {
  await writeFile(join(folder, `${key}.v2.json`), '{broken', 'utf8');
  const store = new MobileStorage(folder);
  const events: MobileStateSnapshot[] = [];
  const watch = store.watch(scope, snapshot => { events.push(snapshot); });
  await assert.rejects(watch.ready, (error: Error) => /恢复|损坏/.test(error.message));
  assert.equal(events.length, 0);
  watch.unsubscribe();
}));
test('draftOwnerAgentIds reads v2 notes, encoded scope maps and legacy ledgers', () => {
  const encoded = (agentId: string) => [scope.serverId, scope.workspaceId, agentId].map(encodeURIComponent).join(':');
  const v2 = JSON.stringify({
    version: 2,
    notes: [{ agentId: 'plain' }, { agentId: 'with space' }, { agentId: '' }, null, { agentId: 7 }],
    batchIds: { [encoded('batch agent')]: 'b1' },
    attachmentRevisions: { [encoded('revision:agent')]: 1, 's1:w1:%E0%A4%A': 1, 's1:w1:': 1 },
  });
  assert.deepEqual(sorted(draftOwnerAgentIds(v2)), sorted(['plain', 'with space', 'batch agent', 'revision:agent']));
  const legacy = JSON.stringify({ version: 1, notes: [{ agentId: 'legacy-note' }], batches: [{ agentId: 'legacy-batch' }] });
  assert.deepEqual(sorted(draftOwnerAgentIds(legacy)), sorted(['legacy-note', 'legacy-batch']));
  for (const raw of ['{broken', 'null', '[]', '"text"', JSON.stringify({ version: 2, notes: [], batchIds: {}, attachmentRevisions: {} })]) {
    assert.equal(draftOwnerAgentIds(raw).size, 0, raw);
  }
});
test('forgetAgent removes v2 and legacy drafts but preserves co-owned, corrupt, ownerless and non-hash files', async () => withFolder(async folder => {
  const gone = 'gone-agent';
  const coName = `${keyFor('coowner-file')}.v2.json`;
  const corruptName = `${keyFor('corrupt-file')}.v2.json`;
  const ownerlessName = `${keyFor('ownerless-file')}.v2.json`;
  const nonHash = 'not-a-draft.json';
  await writeFile(join(folder, `${keyFor(gone)}.v2.json`), ownersDraft([gone]), 'utf8');
  await writeFile(join(folder, `${keyFor(gone)}.json`), legacyOwnersDraft([gone]), 'utf8');
  await writeFile(join(folder, coName), ownersDraft([gone, 'live-agent']), 'utf8');
  await writeFile(join(folder, corruptName), '{broken', 'utf8');
  await writeFile(join(folder, ownerlessName), JSON.stringify({ version: 2, notes: [], batchIds: {}, attachmentRevisions: {} }), 'utf8');
  await writeFile(join(folder, nonHash), ownersDraft([gone]), 'utf8');
  const store = new MobileStorage(folder);
  assert.equal(await store.forgetAgent(gone), 2);
  assert.deepEqual((await readdir(folder)).sort(), [coName, corruptName, ownerlessName, nonHash].sort());
  assert.equal(await readFile(join(folder, corruptName), 'utf8'), '{broken', 'a corrupt file is never touched');
}));
test('forgetAgents removes a multi-owner draft only when every owner is gone', async () => withFolder(async folder => {
  const allGoneName = `${keyFor('all-gone-file')}.v2.json`;
  const mixedName = `${keyFor('mixed-file')}.v2.json`;
  await writeFile(join(folder, allGoneName), ownersDraft(['gone-a', 'gone-b']), 'utf8');
  await writeFile(join(folder, mixedName), ownersDraft(['gone-a', 'live-agent']), 'utf8');
  const store = new MobileStorage(folder);
  assert.equal(await store.forgetAgents(agentId => agentId.startsWith('gone-')), 1);
  assert.deepEqual(await readdir(folder), [mixedName]);
}));
test('forgetAgent treats a missing storage folder as already clean', async () => withFolder(async folder => {
  const missing = join(folder, 'missing');
  const store = new MobileStorage(missing);
  assert.equal(await store.forgetAgent('gone-agent'), 0);
  assert.equal(await store.forgetAgents(() => true), 0);
  await assert.rejects(readdir(missing), (error: NodeJS.ErrnoException) => error.code === 'ENOENT');
}));
test('forgetAgent serializes with queued draft actions', async () => withFolder(async folder => {
  const store = new MobileStorage(folder);
  const goneScope = { ...scope, agentId: 'queued-gone' };
  const added = store.action({ op: 'add', scope: goneScope, anchor, question: '排队写入' });
  const forgotten = store.forgetAgent('queued-gone');
  const readAfter = store.action({ op: 'read', scope: goneScope });
  assert.equal((await added).seq, 1, 'the queued write runs before the cleanup');
  assert.equal(await forgotten, 1, 'the cleanup sees the queued write');
  assert.deepEqual(parse(await readAfter).notes, [], 'the queued read runs after the cleanup');
  assert.deepEqual(await readdir(folder), []);
}));
test('draftWorkspaceCounts counts unsent notes per workspace across v2 and legacy shapes', () => {
  const note = (workspaceId: string, extra: Record<string, unknown> = {}) => ({ id: 'n', serverId: 's1', workspaceId, agentId: 'a1', anchor, question: '草稿', revision: 1, order: 1, createdAt: 1, updatedAt: 1, ...extra });
  const v2 = JSON.stringify({ version: 2, notes: [note('w1'), note('w1'), note('w2')], batchIds: {}, attachmentRevisions: {} });
  assert.deepEqual([...draftWorkspaceCounts(v2)], [['w1', 2], ['w2', 1]]);
  // v1: only draft notes count; sent notes, the sent ledger and the batch ledger do not.
  const v1 = JSON.stringify({
    version: 1,
    notes: [note('w1', { state: 'draft' }), note('w1', { state: 'sent' }), note('w2')],
    sent: [note('w1', { state: 'sent' })],
    batches: [{ id: 'b', serverId: 's1', workspaceId: 'w1', agentId: 'a1', body: '正文', revisions: [], state: 'sending', createdAt: 1, updatedAt: 1 }],
  });
  assert.deepEqual([...draftWorkspaceCounts(v1)], [['w1', 1], ['w2', 1]]);
  for (const raw of ['{broken', 'null', '[]', '"text"', JSON.stringify({ version: 2, notes: [], batchIds: {}, attachmentRevisions: {} }), JSON.stringify({ version: 2, notes: [null, { workspaceId: 7 }, { workspaceId: '' }] })]) {
    assert.equal(draftWorkspaceCounts(raw).size, 0, raw);
  }
});
test('countWorkspaceDrafts isolates workspaces and prefers the v2 file over a stale legacy twin', async () => withFolder(async folder => {
  const store = new MobileStorage(folder);
  await store.action({ op: 'add', scope, anchor, question: '第一问' });
  await store.action({ op: 'add', scope, anchor, question: '第二问' });
  // A stale legacy twin of the same scope (pre-migration bytes) must not double-count.
  await writeFile(join(folder, `${key}.json`), JSON.stringify(v2Draft), 'utf8');
  // A legacy-only scope in the same workspace still counts its unsent draft.
  const legacyScope = { ...scope, agentId: 'a-legacy' };
  const legacyKey = createHash('sha256').update(scopeKey(legacyScope)).digest('hex');
  await writeFile(join(folder, `${legacyKey}.json`), JSON.stringify({ version: 1, notes: [{ id: 'n2', ...legacyScope, anchor, question: '旧草稿', state: 'draft', revision: 1, order: 1, createdAt: 1, updatedAt: 1 }], batches: [] }), 'utf8');
  // Another workspace is isolated.
  const otherScope = { ...scope, workspaceId: 'w2' };
  await store.action({ op: 'add', scope: otherScope, anchor, question: '另一工作区' });
  assert.equal(await store.countWorkspaceDrafts('w1'), 3);
  assert.equal(await store.countWorkspaceDrafts('w2'), 1);
  assert.equal(await store.countWorkspaceDrafts('unknown-workspace'), 0);
}));
test('countWorkspaceDrafts treats a missing folder as zero and never writes', async () => withFolder(async folder => {
  const missing = join(folder, 'missing');
  const store = new MobileStorage(missing);
  assert.equal(await store.countWorkspaceDrafts('w1'), 0);
  await assert.rejects(readdir(missing), (error: NodeJS.ErrnoException) => error.code === 'ENOENT');
}));
test('countWorkspaceDrafts serializes with queued draft actions', async () => withFolder(async folder => {
  const store = new MobileStorage(folder);
  const added = store.action({ op: 'add', scope, anchor, question: '排队写入' });
  const counted = store.countWorkspaceDrafts('w1');
  assert.equal((await added).seq, 1, 'the queued write runs before the count');
  assert.equal(await counted, 1, 'the count sees the queued write');
}));
