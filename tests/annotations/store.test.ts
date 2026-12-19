import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AnnotationStore, type Persistence } from '../../shared/store.ts';
const scope = { serverId: 's1', agentId: 'a1', workspaceId: 'w1' };
const anchor = { messageId: 'm1', rowId: 'r1', start: 0, end: 2, quote: '原文', prefix: '', suffix: '后文' };
function setup() {
  let data: string | null = null, sequence = 0;
  const disk: Persistence = { read: () => data, write: value => { data = value; } };
  return { disk, store: new AnnotationStore(disk, () => `id-${++sequence}`, () => sequence) };
}
test('persists order and isolates the complete host/workspace/agent scope', () => {
  const { store, disk } = setup();
  store.add(scope, anchor, '第一问'); store.add(scope, anchor, '第二问');
  store.add({ ...scope, serverId: 'other' }, anchor, '其他主机');
  assert.deepEqual(new AnnotationStore(disk).list(scope).map(n => n.question), ['第一问', '第二问']);
});
test('one batch id per draft session survives edits and resets after the last removal', () => {
  const { store } = setup();
  const first = store.add(scope, anchor, '第一问');
  const batchId = store.batchId(scope);
  assert.ok(batchId);
  store.update(scope, first.id, first.revision, '新问题');
  const second = store.add(scope, anchor, '第二问');
  assert.equal(store.batchId(scope), batchId);
  store.remove(scope, first.id, 2);
  assert.equal(store.batchId(scope), batchId);
  store.remove(scope, second.id, second.revision);
  assert.equal(store.batchId(scope), undefined);
  store.add(scope, anchor, '重新开始');
  assert.notEqual(store.batchId(scope), batchId);
});
test('clear drops every draft of one scope and keeps other scopes', () => {
  const { store } = setup();
  store.add(scope, anchor, '第一问'); store.add(scope, anchor, '第二问');
  store.add({ ...scope, agentId: 'a2' }, anchor, '其他会话');
  store.clear(scope);
  assert.deepEqual(store.drafts(scope), []);
  assert.equal(store.batchId(scope), undefined);
  assert.equal(store.drafts({ ...scope, agentId: 'a2' }).length, 1);
  store.clear(scope); // idempotent
});
test('submission text tracks drafts and attachment revisions advance on every change', () => {
  const { store } = setup();
  assert.equal(store.submissionText(scope), undefined);
  const first = store.add(scope, anchor, '第一问');
  const revisionAfterAdd = store.attachmentRevision(scope);
  assert.ok(store.submissionText(scope)!.includes('第一问'));
  store.update(scope, first.id, first.revision, '修改后的问题');
  assert.ok(store.attachmentRevision(scope) > revisionAfterAdd);
  assert.ok(store.submissionText(scope)!.includes('修改后的问题'));
  store.clear(scope);
  assert.equal(store.submissionText(scope), undefined);
});
test('persistence failure rolls back; corrupt data is never overwritten', () => {
  const { store, disk } = setup(); store.add(scope, anchor, '问题');
  disk.write = () => { throw new Error('磁盘已满'); };
  assert.throws(() => store.add(scope, anchor, '丢失的修改'), /磁盘已满/);
  assert.equal(store.list(scope).length, 1);
  let written = false;
  assert.throws(() => new AnnotationStore({ read: () => '{broken', write: () => { written = true; } }), /恢复|损坏/);
  assert.equal(written, false);
});
test('a stale window cannot overwrite changes made by another window', () => {
  const { store, disk } = setup();
  const stale = new AnnotationStore(disk);
  store.add(scope, anchor, '另一个窗口的批注');
  assert.throws(() => stale.add(scope, anchor, '旧窗口的修改'), /另一个窗口/);
  assert.equal(new AnnotationStore(disk).list(scope)[0].question, '另一个窗口的批注');
});
test('stale revisions are rejected on update and remove', () => {
  const { store } = setup();
  const note = store.add(scope, anchor, '问题');
  store.update(scope, note.id, note.revision, '新问题');
  assert.throws(() => store.update(scope, note.id, note.revision, '旧修改'), /重新打开/);
  assert.throws(() => store.remove(scope, note.id, note.revision), /重新打开/);
});

// ---- D-CA-01: the write boundary mirrors the loader's anchor invariants ----

test('add rejects malformed anchors before anything is persisted', () => {
  const { store, disk } = setup();
  const bad = [
    { ...anchor, start: 10, end: 5 },
    { ...anchor, start: 2, end: 2 },
    { ...anchor, start: -1, end: 2 },
    { ...anchor, start: 0.5, end: 2 },
    { ...anchor, start: 0, end: 1.5 },
  ];
  for (const malformed of bad) {
    assert.throws(() => store.add(scope, malformed, '畸形锚点'), /锚点无效/);
  }
  assert.equal(store.list(scope).length, 0);
  assert.equal(disk.read(), null, 'nothing was written');
  // The store stays usable and a fresh load sees a clean file.
  store.add(scope, anchor, '合法批注');
  assert.equal(new AnnotationStore(disk).list(scope).length, 1);
});

test('the loader rejects the same malformed anchors the write boundary rejects (symmetry)', () => {
  for (const bad of [{ start: 10, end: 5 }, { start: -1, end: 2 }, { start: 0, end: 1.5 }]) {
    const raw = JSON.stringify({
      version: 2,
      notes: [{ ...scope, id: 'x', order: 1, revision: 1, question: 'q', anchor: { ...anchor, ...bad }, createdAt: 1, updatedAt: 1 }],
      batchIds: {}, attachmentRevisions: {},
    });
    assert.throws(() => new AnnotationStore({ read: () => raw, write: () => {} }), /损坏/);
  }
});
