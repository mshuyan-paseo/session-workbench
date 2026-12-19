import { test } from 'node:test';
import assert from 'node:assert/strict';
import { attachSelectionMenu, EMPTY_SYNC_PASSES_BEFORE_REPORT, type SelectionMenuHooks } from '../../client/annotations/native-selection-menu.ts';

// R4 group3 [缺陷-P1] / C3: a late RPC rejection must never release the lock held
// by a NEWER report. These tests use manually-settled deferreds to enumerate the
// interleavings deterministically — no sleep races. The RPC stand-in mirrors
// native.tsx's `client.rpc(mobileDiagnosticRpc)`: an async promise that can reject
// at an arbitrary later moment.
//
// The report lock is module-level (one per plugin load) and shared by the tests in
// this file, so each test releases whatever lock it still holds in `finally`
// (reject its current report, then a hosted pass resets the empty-pass count).
// That makes every test start from a free lock regardless of order.

const select = () => {};
const emptyView = {};
function hostedView() {
  const props = { markdown: '文本', contextMenuItems: [], onContextMenuItemPress: undefined };
  const canonical = {
    publicInstance: { setNativeProps() {} },
    viewConfig: { validAttributes: { contextMenuItems: true, onContextMenuItemPress: true } },
    currentProps: props,
  };
  const hostFiber = { memoizedProps: props, stateNode: { canonical }, child: null, sibling: null };
  const probe = { return: null as unknown, child: hostFiber, stateNode: {} };
  const root: { stateNode: { current?: unknown } } = { stateNode: {} }; root.stateNode.current = root;
  probe.return = root;
  const view: Record<string, unknown> = { childNodes: [], __internalInstanceHandle: probe };
  return view;
}
/** Drains the microtask queue (pass-close + rejection handlers); not a timing gamble. */
const settle = () => new Promise<void>(resolve => setTimeout(resolve, 0));

type Deferred = { resolve: (v: unknown) => void; reject: (e: unknown) => void };
type Report = { reason: string; detail: string };
function controlledHooks() {
  const attempts: Report[] = [];
  const deferreds: Deferred[] = [];
  const hooks: SelectionMenuHooks = {
    onDegraded(report) {
      attempts.push(report as Report);
      let resolve!: (v: unknown) => void, reject!: (e: unknown) => void;
      const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
      deferreds.push({ resolve, reject });
      return promise;
    },
  };
  return { attempts, deferreds, hooks };
}
function captureConsole() {
  const original = console.warn;
  console.warn = () => {};
  return { restore: () => { console.warn = original; } };
}
async function emptyPass(hooks: SelectionMenuHooks) {
  assert.equal(attachSelectionMenu(emptyView, select, hooks), undefined);
  await settle();
}
async function hostedPass(hooks: SelectionMenuHooks) {
  const handle = attachSelectionMenu(hostedView(), select, hooks);
  assert.ok(handle, 'a view with a selection host gets a menu');
  handle.cleanup();
  await settle();
}
async function transientReport(hooks: SelectionMenuHooks) {
  for (let pass = 0; pass < EMPTY_SYNC_PASSES_BEFORE_REPORT; pass++) await emptyPass(hooks);
}
/** Release the lock this test holds so the next test starts clean (shared module state). */
async function releaseLock(hooks: SelectionMenuHooks, deferreds: Deferred[]) {
  deferreds.at(-1)?.reject(new Error('test cleanup'));
  await settle();
  await hostedPass(hooks);
}

test('C3-A: a late rejection of an older transient report never releases a newer deterministic report lock', async () => {
  const console = captureConsole();
  const { attempts, deferreds, hooks } = controlledHooks();
  try {
    // R1: transient report in flight (RPC pending).
    await transientReport(hooks);
    assert.equal(attempts.length, 1, 'the persistent absence is reported once');
    // Host recovers: releases R1's lock while R1 is still in flight.
    await hostedPass(hooks);
    // R2: a deterministic failure reports again and holds the lock (still pending).
    assert.equal(attachSelectionMenu(null, select, hooks), undefined);
    assert.equal(attempts.length, 2, 'the deterministic failure is reported once');
    // R1's RPC rejects LATE (e.g. a timeout after the host came back).
    deferreds[0]!.reject(new Error('late rpc timeout'));
    await settle(); await settle();
    // Another deterministic failure: R2 still owns the lock, so no third report.
    assert.equal(attachSelectionMenu(null, select, hooks), undefined);
    assert.equal(attempts.length, 2, 'a stale rejection must not free the newer report lock (one deterministic report per load)');
    assert.deepEqual(attempts.map(a => a.detail), ['no selection host found', 'missing view']);
  } finally { await releaseLock(hooks, deferreds); console.restore(); }
});

test('C3-B: a late rejection of an older transient report never frees a newer in-flight transient report', async () => {
  const console = captureConsole();
  const { attempts, deferreds, hooks } = controlledHooks();
  try {
    await transientReport(hooks);            // R1 transient in flight
    await hostedPass(hooks);                 // host recovers, releases R1
    await transientReport(hooks);            // R2 transient in flight, holds the lock
    assert.equal(attempts.length, 2);
    deferreds[0]!.reject(new Error('late rpc timeout')); // R1 rejects late
    await settle(); await settle();
    // A deterministic failure while R2 is still in flight must be deduplicated.
    assert.equal(attachSelectionMenu(null, select, hooks), undefined);
    assert.equal(attempts.length, 2, 'the in-flight R2 keeps its lock against a stale R1 rejection');
  } finally { await releaseLock(hooks, deferreds); console.restore(); }
});

test('C3 invariant: the current report own rejection still releases the lock (retry contract preserved)', async () => {
  const console = captureConsole();
  const { attempts, deferreds, hooks } = controlledHooks();
  try {
    assert.equal(attachSelectionMenu(null, select, hooks), undefined); // R1 deterministic, in flight
    assert.equal(attempts.length, 1);
    deferreds[0]!.reject(new Error('rpc unavailable')); // R1 is still current
    await settle(); await settle();
    assert.equal(attachSelectionMenu(null, select, hooks), undefined);
    assert.equal(attempts.length, 2, 'a report that failed to send is retried by the next failure');
  } finally { await releaseLock(hooks, deferreds); console.restore(); }
});

test('C3 invariant: host recovery invalidates the in-flight report; a fresh transient cycle reports again', async () => {
  const console = captureConsole();
  const { attempts, deferreds, hooks } = controlledHooks();
  try {
    await transientReport(hooks);            // R1 transient in flight
    await hostedPass(hooks);                 // recovery releases R1 and bumps the epoch
    deferreds[0]!.reject(new Error('late rpc timeout')); // stale R1 rejection: ignored
    await settle(); await settle();
    await transientReport(hooks);            // a fresh absence cycle reports R2
    assert.equal(attempts.length, 2, 'a new transient cycle after recovery reports again');
    deferreds[1]!.reject(new Error('rpc unavailable')); // R2 is current: releases
    await settle(); await settle();
    assert.equal(attachSelectionMenu(null, select, hooks), undefined);
    assert.equal(attempts.length, 3, 'the current report rejection frees the lock for the next failure');
  } finally { await releaseLock(hooks, deferreds); console.restore(); }
});

test('C3 invariant: a late SUCCESS of an older report does not disturb the newer report lock', async () => {
  const console = captureConsole();
  const { attempts, deferreds, hooks } = controlledHooks();
  try {
    await transientReport(hooks);            // R1 transient in flight
    await hostedPass(hooks);                 // recovery releases R1
    assert.equal(attachSelectionMenu(null, select, hooks), undefined); // R2 deterministic in flight
    assert.equal(attempts.length, 2);
    deferreds[0]!.resolve(undefined);        // R1 succeeds late (no-op for the lock)
    await settle(); await settle();
    assert.equal(attachSelectionMenu(null, select, hooks), undefined);
    assert.equal(attempts.length, 2, 'a stale success never frees the newer report lock');
  } finally { await releaseLock(hooks, deferreds); console.restore(); }
});
