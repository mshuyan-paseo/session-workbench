import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAnnotationsServer as contribute } from '../../server/annotations/index.ts';
import { annotationSearchRpc } from '../../shared/attachment.ts';
import { annotationsStateSubscription, mobileDiagnosticRpc, mobileStateRpc, webDiagnosticRpc, type MobileStateSnapshot } from '../../shared/mobile-rpc.ts';
import { MobileStorage } from '../../server/annotations/mobile-storage.ts';
import { scopeKey } from '../../shared/model.ts';
import { createKeysetAgentPager } from '../helpers/keyset-agents.ts';

const scope = { serverId: 's1', workspaceId: 'w1', agentId: 'a1' };
const anchor = { messageId: 'm1', rowId: '', start: 0, end: 2, quote: '原文', prefix: '', suffix: '' };

type Handler = (input: any, context?: any) => any;
function setup(storage?: MobileStorage, paseo: any = { agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null, prevCursor: null } }) } }) {
  const handlers = new Map<string, Handler>(), hooks = new Map<string, Handler>(), warnings: string[] = [];
  contribute({
    paseo,
    handle(contract: { name: string }, handler: Handler) { handlers.set(contract.name, handler); },
    addHook(name: string, handler: Handler) { hooks.set(name, handler); },
  } as unknown as Parameters<typeof contribute>[0],
    { warn: (message: string) => warnings.push(message) }, storage);
  return { handlers, hooks, warnings };
}
async function withFolder(run: (folder: string) => Promise<void>) {
  const folder = await mkdtemp(join(tmpdir(), 'paseo-server-'));
  try { await run(folder); } finally { await rm(folder, { recursive: true, force: true }); }
}
const flush = () => new Promise(resolve => setImmediate(resolve));
const agentScope = (agentId: string) => ({ ...scope, agentId });
const draftName = (agentId: string) => `${createHash('sha256').update(scopeKey(agentScope(agentId))).digest('hex')}.v2.json`;
const seedDraft = (storage: MobileStorage, agentId: string, question = `草稿-${agentId}`) =>
  storage.action({ op: 'add', scope: agentScope(agentId), anchor, question });
async function waitUntil(condition: () => boolean | Promise<boolean>, message: string) {
  const deadline = Date.now() + 2000;
  while (!(await condition())) {
    if (Date.now() > deadline) assert.fail(message);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}
/** Real filesystem behavior, with cleanup calls recorded so tests can prove they ran. */
class TrackingStorage extends MobileStorage {
  readonly forgotten: string[] = [];
  sweepRuns = 0;
  override forgetAgent(agentId: string): Promise<number> {
    this.forgotten.push(agentId);
    return super.forgetAgent(agentId);
  }
  override forgetAgents(isGone: (agentId: string) => boolean): Promise<number> {
    this.sweepRuns++;
    return super.forgetAgents(isGone);
  }
}

test('the host registers mobile state, the state watch, attachment search and diagnostics', () => {
  const { handlers } = setup();
  assert.deepEqual([...handlers.keys()].sort(), [annotationSearchRpc.name, annotationsStateSubscription.name, mobileDiagnosticRpc.name, mobileStateRpc.name, webDiagnosticRpc.name].sort());
});

// ---- D-CA-01: a malformed anchor RPC is rejected and never bricks the scope storage ----

test('the anchor schema rejects end <= start at the RPC boundary', () => {
  const base = { op: 'add' as const, scope, anchor, question: '问题' };
  assert.equal(mobileStateRpc.input.safeParse(base).success, true);
  for (const bad of [{ ...anchor, start: 10, end: 5 }, { ...anchor, start: 2, end: 2 }]) {
    assert.equal(mobileStateRpc.input.safeParse({ ...base, anchor: bad }).success, false);
  }
});

test('a malformed anchor reaching the handler is rejected and the scope stays loadable', async () => withFolder(async folder => {
  const storage = new MobileStorage(folder);
  const { handlers } = setup(storage);
  const handler = handlers.get(mobileStateRpc.name)!;
  await handler({ op: 'add', scope, anchor, question: '合法草稿' });
  await assert.rejects(() => handler({ op: 'add', scope, anchor: { ...anchor, start: 10, end: 5 }, question: '畸形' }), /锚点无效/);
  const read = await handler({ op: 'read', scope }) as MobileStateSnapshot;
  assert.ok(read.raw.includes('合法草稿'));
  assert.ok(!read.raw.includes('畸形'));
  // A fresh storage instance (daemon restart) still loads the scope: nothing was bricked.
  const reopened = new MobileStorage(folder);
  const snapshot = await reopened.action({ op: 'read', scope });
  assert.ok(snapshot.raw.includes('合法草稿'));
}));
test('a degradation report from the phone is written to the host log as-is', async () => {
  const { handlers, warnings } = setup();
  assert.deepEqual(await handlers.get(mobileDiagnosticRpc.name)!({ reason: 'selection-menu-unavailable', detail: 'native props rejected' }), { ok: true });
  assert.equal(warnings.length, 1);
  assert.ok(warnings[0].startsWith('[chat-annotations]'), warnings[0]);
  assert.ok(warnings[0].includes('native props rejected'), 'the failure text is what makes the report useful');
  assert.ok(!warnings[0].includes('\n'), 'one log line per report');
});
test('a web anchor degradation report is written to the host log as a structural warning', async () => {
  const { handlers, warnings } = setup();
  for (const reason of ['chat-scroll-missing', 'chat-scroll-ambiguous'] as const) {
    assert.deepEqual(await handlers.get(webDiagnosticRpc.name)!({ reason, selectorCount: reason === 'chat-scroll-missing' ? 0 : 2, detail: 'structural detail only' }), { ok: true });
  }
  assert.equal(warnings.length, 2);
  for (const warning of warnings) {
    assert.ok(warning.startsWith('[chat-annotations]'), warning);
    assert.ok(warning.includes('Web 端诊断'), warning);
    assert.ok(!warning.includes('\n'), 'one log line per report');
  }
  assert.ok(warnings[0].includes('chat-scroll-missing'));
  assert.ok(warnings[0].includes('锚点匹配数 0'));
  assert.ok(warnings[1].includes('chat-scroll-ambiguous'));
  assert.ok(warnings[1].includes('锚点匹配数 2'));
});
test('the state RPC returns raw, epoch and seq', async () => withFolder(async folder => {
  const storage = new MobileStorage(folder);
  const { handlers } = setup(storage);
  const handler = handlers.get(mobileStateRpc.name)!;
  const added = await handler({ op: 'add', scope, anchor, question: '问题' }) as MobileStateSnapshot;
  assert.equal(added.seq, 1);
  assert.equal(added.epoch, storage.epoch);
  assert.ok(added.raw.includes('问题'));
  const read = await handler({ op: 'read', scope }) as MobileStateSnapshot;
  assert.equal(read.seq, 1, 'a read does not advance seq');
  assert.equal(read.raw, added.raw);
}));
test('the state subscription pushes an initial snapshot and every later change until abort', async () => withFolder(async folder => {
  const storage = new MobileStorage(folder);
  await storage.action({ op: 'add', scope, anchor, question: '订阅前草稿' });
  const { handlers } = setup(storage);
  const events: MobileStateSnapshot[] = [];
  const controller = new AbortController();
  const cleanup = await handlers.get(annotationsStateSubscription.name)!({ scope }, {
    push: async (event: MobileStateSnapshot) => { events.push(event); },
    signal: controller.signal,
  });
  assert.equal(typeof cleanup, 'function', 'an async subscription must return its cleanup to stay open');
  assert.equal(events.length, 1, 'exactly one initial push');
  assert.ok(events[0].raw.includes('订阅前草稿'), 'the initial push contains writes from before the subscribe');
  assert.equal(events[0].seq, 1);
  assert.equal(events[0].epoch, storage.epoch);
  await storage.action({ op: 'add', scope, anchor, question: '第二条' });
  await flush();
  assert.equal(events.length, 2);
  assert.equal(events[1].seq, 2);
  assert.ok(events[1].raw.includes('第二条'));
  await storage.action({ op: 'clear', scope });
  await flush();
  assert.equal(events.length, 3);
  assert.deepEqual(JSON.parse(events[2].raw).notes, []);
  controller.abort();
  cleanup(); // idempotent: both the abort listener and the host may invoke it
  cleanup();
  await storage.action({ op: 'add', scope, anchor, question: '退订后' });
  await flush();
  assert.equal(events.length, 3, 'no pushes after abort');
}));
test('a subscription whose signal already aborted closes without pushing', async () => withFolder(async folder => {
  const storage = new MobileStorage(folder);
  const { handlers } = setup(storage);
  const controller = new AbortController();
  controller.abort();
  const events: MobileStateSnapshot[] = [];
  const result = await handlers.get(annotationsStateSubscription.name)!({ scope }, {
    push: async (event: MobileStateSnapshot) => { events.push(event); },
    signal: controller.signal,
  });
  assert.equal(result, undefined, 'resolving to undefined closes the subscription cleanly');
  assert.equal(events.length, 0);
}));
test('abort during async setup delivers nothing and cleanup stays idempotent', async () => withFolder(async folder => {
  const storage = new MobileStorage(folder);
  const { handlers } = setup(storage);
  const controller = new AbortController();
  const events: MobileStateSnapshot[] = [];
  const pending = handlers.get(annotationsStateSubscription.name)!({ scope }, {
    push: async (event: MobileStateSnapshot) => { events.push(event); },
    signal: controller.signal,
  });
  controller.abort();
  const cleanup = await pending;
  assert.equal(events.length, 0, 'the cancelled registration never delivers its initial snapshot');
  assert.equal(typeof cleanup, 'function');
  cleanup(); cleanup();
  await storage.action({ op: 'add', scope, anchor, question: '草稿' });
  await flush();
  assert.equal(events.length, 0);
}));
test('a corrupt draft refuses the subscription with the storage error', async () => withFolder(async folder => {
  const key = createHash('sha256').update(scopeKey(scope)).digest('hex');
  await writeFile(join(folder, `${key}.v2.json`), '{broken', 'utf8');
  const storage = new MobileStorage(folder);
  const { handlers } = setup(storage);
  const events: MobileStateSnapshot[] = [];
  const controller = new AbortController();
  await assert.rejects(handlers.get(annotationsStateSubscription.name)!({ scope }, {
    push: async (event: MobileStateSnapshot) => { events.push(event); },
    signal: controller.signal,
  }), (error: Error) => /恢复|损坏/.test(error.message));
  assert.equal(events.length, 0);
}));
test('agent.archive.after forgets the archived agent draft and leaves other drafts intact', async () => withFolder(async folder => {
  const storage = new TrackingStorage(folder);
  await seedDraft(storage, 'archived');
  await seedDraft(storage, 'kept');
  const { hooks, warnings } = setup(storage);
  const hook = hooks.get('agent.archive.after');
  assert.equal(typeof hook, 'function', 'the archive hook is registered');
  await hook!({ agent: { id: 'archived' }, archivedAt: '2026-01-01T00:00:00.000Z' });
  assert.deepEqual(storage.forgotten, ['archived'], 'the hook forwards the archived agent id');
  assert.deepEqual((await readdir(folder)).sort(), [draftName('kept')], 'only the archived agent file is removed');
  const archived = JSON.parse((await storage.action({ op: 'read', scope: agentScope('archived') })).raw);
  const kept = JSON.parse((await storage.action({ op: 'read', scope: agentScope('kept') })).raw);
  assert.deepEqual(archived.notes, []);
  assert.deepEqual(kept.notes.map((note: { question: string }) => note.question), ['草稿-kept']);
  assert.deepEqual(warnings, []);
}));
// ---- Dispatch 34-S2: workspace.archive.before protects unsent drafts (Paseo 0.22.0) ----
test('workspace.archive.before warns with the unsent draft count and changes nothing', async () => withFolder(async folder => {
  const storage = new TrackingStorage(folder);
  await seedDraft(storage, 'a1');
  await seedDraft(storage, 'a1', '第二问');
  await seedDraft(storage, 'a2');
  await storage.action({ op: 'add', scope: { ...scope, workspaceId: 'w2', agentId: 'other-ws' }, anchor, question: '另一工作区' });
  const before = (await readdir(folder)).sort();
  const { hooks, warnings } = setup(storage);
  const hook = hooks.get('workspace.archive.before');
  assert.equal(typeof hook, 'function', 'the archive-before check is registered');
  const result = await hook!({ workspace: { id: 'w1' } });
  assert.equal(result.warnings.length, 1);
  assert.equal(result.warnings[0].code, 'unsent-annotation-drafts');
  assert.ok(result.warnings[0].message.includes('3 条'), result.warnings[0].message);
  assert.ok(result.warnings[0].message.includes('无法恢复'), 'the warning must name the irreversible loss');
  assert.deepEqual((await readdir(folder)).sort(), before, 'the check is read-only');
  assert.deepEqual(storage.forgotten, [], 'the check never cleans drafts');
  assert.equal(storage.sweepRuns, 0);
  assert.deepEqual(warnings, []);
}));
test('workspace.archive.before returns no warnings without drafts in that workspace', async () => withFolder(async folder => {
  const storage = new TrackingStorage(folder);
  const { hooks } = setup(storage);
  const hook = hooks.get('workspace.archive.before')!;
  assert.deepEqual(await hook({ workspace: { id: 'w1' } }), { warnings: [] }, 'empty storage');
  await storage.action({ op: 'add', scope: { ...scope, workspaceId: 'w2' }, anchor, question: '另一工作区' });
  assert.deepEqual(await hook({ workspace: { id: 'w1' } }), { warnings: [] }, 'drafts of another workspace do not warn');
  assert.equal((await hook({ workspace: { id: 'w2' } })).warnings.length, 1);
}));
test('a confirmed (forced) archive still cleans drafts through agent.archive.after', async () => withFolder(async folder => {
  const storage = new TrackingStorage(folder);
  await seedDraft(storage, 'a1');
  await seedDraft(storage, 'a2');
  const { hooks } = setup(storage);
  const before = hooks.get('workspace.archive.before')!;
  const after = hooks.get('agent.archive.after')!;
  assert.equal((await before({ workspace: { id: 'w1' } })).warnings.length, 1, 'the archive is blocked until confirmed');
  // The user forces the archive; the host then archives each agent and fires the after hook.
  await after({ agent: { id: 'a1' }, archivedAt: '2026-01-01T00:00:00.000Z' });
  await after({ agent: { id: 'a2' }, archivedAt: '2026-01-01T00:00:00.000Z' });
  assert.deepEqual(await readdir(folder), [], 'cleanup ran only after the confirmed archive');
  assert.deepEqual(await before({ workspace: { id: 'w1' } }), { warnings: [] });
}));
test('L-5: a host rejecting workspace.archive.before fails the load instead of degrading (floor >=0.22.0)', async () => withFolder(async folder => {
  // 派单 100-C L-5 契约变更依据（SELF-CHECK 兼容三分法·旧宿主降级清理，同类横扫第二处）：
  // manifest 底线 >=0.22.0、四机统一 0.22.1，workspace.archive.before 必然在位；
  // 宿主拒绝该钩子时加载即失败（fail-fast），绝不静默降级为无警告照常加载。
  const storage = new TrackingStorage(folder);
  await seedDraft(storage, 'a1');
  const handlers = new Map<string, Handler>(), hooks = new Map<string, Handler>();
  assert.throws(() => contribute({
    paseo: { agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false } }) } },
    handle(contract: { name: string }, handler: Handler) { handlers.set(contract.name, handler); },
    addHook(name: string, handler: Handler) {
      if (name === 'workspace.archive.before') throw new Error(`Unknown lifecycle hook: ${name}`);
      hooks.set(name, handler);
    },
  } as unknown as Parameters<typeof contribute>[0], { warn: () => {} }, storage), /Unknown lifecycle hook: workspace.archive.before/);
}));
test('the first state RPC sweeps confirmed-archived drafts across pages, keeps live and invisible drafts, and only runs once', async () => withFolder(async folder => {
  const storage = new TrackingStorage(folder);
  for (const agentId of ['live-1', 'live-2', 'archived-1', 'archived-2', 'invisible-1']) await seedDraft(storage, agentId);
  const pageCalls: any[] = [];
  const list = async (options: any) => {
    pageCalls.push(options);
    if (pageCalls.length === 1) {
      return { entries: [{ agent: { id: 'live-1' } }, { agent: { id: 'archived-1', archivedAt: '2026-01-01T00:00:00.000Z' } }], pageInfo: { hasMore: true, nextCursor: 'page-2', prevCursor: null } };
    }
    return { entries: [{ agent: { id: 'live-2' } }, { agent: { id: 'archived-2', archivedAt: '2026-01-02T00:00:00.000Z' } }], pageInfo: { hasMore: false, nextCursor: null, prevCursor: 'page-1' } };
  };
  const { handlers } = setup(storage, { agents: { list } });
  const handler = handlers.get(mobileStateRpc.name)!;
  await handler({ op: 'read', scope });
  await waitUntil(async () => {
    const names = await readdir(folder);
    return !names.includes(draftName('archived-1')) && !names.includes(draftName('archived-2'));
  }, 'the paginated sweep should remove only confirmed-archived drafts');
  assert.deepEqual((await readdir(folder)).sort(), [draftName('live-1'), draftName('live-2'), draftName('invisible-1')].sort());
  assert.deepEqual(pageCalls.map(call => call.page), [{ limit: 200 }, { limit: 200, cursor: 'page-2' }]);
  assert.deepEqual(pageCalls.map(call => call.filter), [{ includeBackground: true, includeArchived: true }, { includeBackground: true, includeArchived: true }]);
  assert.deepEqual(pageCalls.map(call => call.sort), [
    [{ key: 'created_at', direction: 'asc' }],
    [{ key: 'created_at', direction: 'asc' }],
  ], 'R235-r2: every sweep page must pass immutable created_at ASC sort');
  assert.equal(storage.sweepRuns, 1);
  await handler({ op: 'read', scope });
  await flush();
  assert.equal(pageCalls.length, 2, 'a second RPC must not list agents again');
  assert.equal(storage.sweepRuns, 1, 'the sweep stays single-flight for the plugin run');
}));
// 27B (26A1 P2): from Paseo 0.21.7 on, agents inside projectless workspaces are invisible to
// the plugin connection. Absence from the list is NOT a deletion/archive confirmation.
test('an agent merely absent from the archived-inclusive list keeps its drafts', async () => withFolder(async folder => {
  const storage = new TrackingStorage(folder);
  await seedDraft(storage, 'projectless-invisible');
  await seedDraft(storage, 'hard-deleted-maybe');
  const list = async () => ({ entries: [{ agent: { id: 'someone-else' } }], pageInfo: { hasMore: false, nextCursor: null, prevCursor: null } });
  const { handlers } = setup(storage, { agents: { list } });
  await handlers.get(mobileStateRpc.name)!({ op: 'read', scope });
  await waitUntil(() => storage.sweepRuns === 1, 'the sweep must run');
  await flush();
  assert.deepEqual((await readdir(folder)).sort(), [draftName('hard-deleted-maybe'), draftName('projectless-invisible')].sort(),
    'a complete walk that confirms nothing removes nothing');
}));
test('a complete walk with only live agents removes nothing', async () => withFolder(async folder => {
  const storage = new TrackingStorage(folder);
  await seedDraft(storage, 'live-only');
  const list = async () => ({ entries: [{ agent: { id: 'live-only' } }], pageInfo: { hasMore: false, nextCursor: null, prevCursor: null } });
  const { handlers } = setup(storage, { agents: { list } });
  await handlers.get(mobileStateRpc.name)!({ op: 'read', scope });
  await waitUntil(() => storage.sweepRuns === 1, 'the sweep must run');
  await flush();
  assert.deepEqual(await readdir(folder), [draftName('live-only')]);
}));
test('an archivedAt entry in the walk confirms the archive and removes exactly that draft', async () => withFolder(async folder => {
  const storage = new TrackingStorage(folder);
  await seedDraft(storage, 'confirmed-archived');
  await seedDraft(storage, 'still-live');
  const list = async () => ({ entries: [
    { agent: { id: 'confirmed-archived', archivedAt: '2026-01-01T00:00:00.000Z' } },
    { agent: { id: 'still-live', archivedAt: null } },
  ], pageInfo: { hasMore: false, nextCursor: null, prevCursor: null } });
  const { handlers } = setup(storage, { agents: { list } });
  await handlers.get(mobileStateRpc.name)!({ op: 'read', scope });
  await waitUntil(async () => !(await readdir(folder)).includes(draftName('confirmed-archived')), 'the confirmed archive is removed');
  assert.deepEqual(await readdir(folder), [draftName('still-live')]);
}));
test('a failed sweep warns, keeps drafts and retries on a later state RPC', async () => withFolder(async folder => {
  const storage = new TrackingStorage(folder);
  await seedDraft(storage, 'archived-later');
  let listCalls = 0;
  const list = async () => {
    listCalls++;
    if (listCalls === 1) throw new Error('host offline');
    return { entries: [{ agent: { id: 'archived-later', archivedAt: '2026-01-01T00:00:00.000Z' } }], pageInfo: { hasMore: false, nextCursor: null, prevCursor: null } };
  };
  const { handlers, warnings } = setup(storage, { agents: { list } });
  const handler = handlers.get(mobileStateRpc.name)!;
  await handler({ op: 'read', scope });
  await waitUntil(() => warnings.length === 1, 'the first failure must be logged');
  assert.match(warnings[0], /host offline/);
  assert.deepEqual(await readdir(folder), [draftName('archived-later')], 'a failed walk removes nothing');
  await handler({ op: 'read', scope });
  await waitUntil(async () => !(await readdir(folder)).includes(draftName('archived-later')), 'the later RPC must retry the sweep');
  assert.equal(listCalls, 2);
  assert.equal(storage.sweepRuns, 1);
  // R221 D-C8: first failure logs immediately (with cumulative count) and successful recovery emits one summary.
  assert.equal(warnings.length, 2);
  assert.match(warnings[1]!, /已恢复/);
  assert.match(warnings[1]!, /累计失败 1 次/);
}));
test('an incomplete 50-page agent walk removes no drafts', async () => withFolder(async folder => {
  const storage = new TrackingStorage(folder);
  await seedDraft(storage, 'gone');
  let listCalls = 0;
  const list = async () => {
    listCalls++;
    return { entries: [{ agent: { id: `live-${listCalls}` } }], pageInfo: { hasMore: true, nextCursor: `cursor-${listCalls}`, prevCursor: null } };
  };
  const { handlers } = setup(storage, { agents: { list } });
  await handlers.get(mobileStateRpc.name)!({ op: 'read', scope });
  await waitUntil(() => listCalls === 50, 'the sweep must stop at the page cap');
  await flush();
  assert.equal(listCalls, 50);
  assert.equal(storage.sweepRuns, 0, 'an incomplete walk must not start deleting');
  assert.deepEqual(await readdir(folder), [draftName('gone')]);
}));
test('a page claiming more without a cursor is treated as incomplete', async () => withFolder(async folder => {
  const storage = new TrackingStorage(folder);
  await seedDraft(storage, 'gone');
  let listCalls = 0;
  const list = async () => {
    listCalls++;
    return { entries: [{ agent: { id: 'live-1' } }], pageInfo: { hasMore: true, nextCursor: null, prevCursor: null } };
  };
  const { handlers } = setup(storage, { agents: { list } });
  await handlers.get(mobileStateRpc.name)!({ op: 'read', scope });
  await waitUntil(() => listCalls === 1, 'the first page must be requested');
  await flush();
  assert.equal(storage.sweepRuns, 0);
  assert.deepEqual(await readdir(folder), [draftName('gone')]);
}));

test('R235-r2 D-C3 mutable updated_at keyset walk must not skip archived row 201 moved ahead of cursor', async () => withFolder(async folder => {
  const storage = new TrackingStorage(folder);
  const target = 'archived-201';
  await seedDraft(storage, target);
  const rows = Array.from({ length: 201 }, (_, index) => {
    const n = index + 1;
    const id = n === 201 ? target : `live-${String(n).padStart(3, '0')}`;
    return {
      id,
      createdAt: n,
      updatedAt: 10_000 - n,
      payload: { id, archivedAt: n === 201 ? '2026-12-30T00:00:00.000Z' : null },
    };
  });
  const pager = createKeysetAgentPager({
    rows,
    afterPage: pageNumber => {
      if (pageNumber === 1) rows.find(row => row.id === target)!.updatedAt = 99_999;
    },
  });
  const { handlers } = setup(storage, { agents: { list: pager.list } });
  await handlers.get(mobileStateRpc.name)!({ op: 'read', scope });
  await waitUntil(async () => !(await readdir(folder)).includes(draftName(target)), 'row 201 moved ahead of the mutable cursor must still be swept via created_at ASC');
  assert.equal(storage.sweepRuns, 1);
  assert.ok(pager.calls.length >= 2, '201 rows must span at least two pages');
  for (const call of pager.calls) {
    assert.deepEqual(call.sort, [{ key: 'created_at', direction: 'asc' }], 'sweep must request immutable created_at ASC ordering');
  }
}));

test('R235-r2 S-C2 incomplete missing-cursor walk does not latch swept: a later state RPC retries and completes cleanup', async () => withFolder(async folder => {
  const storage = new TrackingStorage(folder);
  const target = 'archived-retry';
  await seedDraft(storage, target);
  let listCalls = 0;
  const seenOptions: any[] = [];
  const list = async (options: any) => {
    listCalls++;
    seenOptions.push(options);
    if (listCalls === 1) {
      return { entries: [{ agent: { id: 'live-1' } }], pageInfo: { hasMore: true, nextCursor: null, prevCursor: null } };
    }
    return { entries: [{ agent: { id: target, archivedAt: '2026-12-30T00:00:00.000Z' } }], pageInfo: { hasMore: false, nextCursor: null, prevCursor: null } };
  };
  const { handlers } = setup(storage, { agents: { list } });
  const handler = handlers.get(mobileStateRpc.name)!;
  await handler({ op: 'read', scope });
  await waitUntil(() => listCalls === 1, 'first incomplete sweep must issue its page request');
  await flush();
  assert.equal(storage.sweepRuns, 0, 'incomplete walk must not delete on first attempt');
  assert.deepEqual(await readdir(folder), [draftName(target)]);
  await handler({ op: 'read', scope });
  await waitUntil(async () => !(await readdir(folder)).includes(draftName(target)), 'incomplete walk must not set swept=true permanently; later RPC must retry');
  assert.equal(storage.sweepRuns, 1);
  assert.equal(listCalls, 2);
  assert.deepEqual(seenOptions.map(options => options.sort), [
    [{ key: 'created_at', direction: 'asc' }],
    [{ key: 'created_at', direction: 'asc' }],
  ]);
}));
