import { test } from 'node:test';
import assert from 'node:assert/strict';
import { attachSelectionMenu, EMPTY_SYNC_PASSES_BEFORE_REPORT, type SelectionMenuHooks } from '../../client/annotations/native-selection-menu.ts';

// The notifier keeps state for the whole plugin load (one report, the count of empty
// sync passes), so these tests run in order and share it deliberately.
const select = () => {};
/** A view of a host that exposes no private surface, or none yet. */
const emptyView = {};
/** A view whose Markdown host exposes the private selection surface. */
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
/** Lets the microtask that closes a sync pass run. */
const settle = () => new Promise<void>(resolve => setTimeout(resolve, 0));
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
function captureConsole() {
  const lines: unknown[][] = [], original = console.warn;
  console.warn = (...args: unknown[]) => { lines.push(args); };
  return { lines, restore: () => { console.warn = original; } };
}

test('a degradation is reported again while the report keeps failing', async () => {
  const attempts: unknown[] = [];
  const console = captureConsole();
  try {
    const throwing: SelectionMenuHooks = { onDegraded: report => { attempts.push(report); throw new Error('rpc unavailable'); } };
    // A deterministic degradation: reported at once.
    assert.equal(attachSelectionMenu(null, select, throwing), undefined);
    assert.deepEqual(attempts, [{ reason: 'selection-menu-unavailable', detail: 'missing view' }]);
    // The report threw: the next failure reports again instead of being swallowed as "already warned".
    await emptyPass(throwing);
    assert.equal(attempts.length, 1, 'one empty pass is below the threshold');
    for (let pass = 1; pass < EMPTY_SYNC_PASSES_BEFORE_REPORT; pass++) await emptyPass(throwing);
    assert.equal(attempts.length, 2, 'the persistent absence is reported once the threshold is reached');
    assert.equal(attempts[1]?.detail, 'no selection host found');
    // The same pass count is already past the threshold, so the failed report is retried on the next sync.
    await emptyPass(throwing);
    assert.equal(attempts.length, 3, 'a report that failed is retried by the next failing sync');
    assert.equal(console.lines.filter(line => String(line[0]).includes('已降级')).length, 1, 'the console still announces the degradation only once');

    const rejecting: SelectionMenuHooks = { onDegraded: report => { attempts.push(report); return Promise.reject(new Error('rpc unavailable')); } };
    await emptyPass(rejecting);
    assert.equal(attempts.length, 4);
    await settle();
    await emptyPass(rejecting);
    assert.equal(attempts.length, 5, 'a rejected report promise frees the one report for the next failure');
    await settle();
    // The pending report is not duplicated while it is in flight.
    const failing = attachSelectionMenu(null, select, rejecting);
    assert.equal(failing, undefined);
    assert.equal(attempts.length, 6, 'a deterministic failure after a failed report is reported again');
  } finally { console.restore(); }
});

test('an empty sync pass is reported only after repeated passes with no host in any of them', async () => {
  const attempts: unknown[] = [];
  const console = captureConsole();
  try {
    const reporting: SelectionMenuHooks = { onDegraded: report => { attempts.push(report); } };
    // The previous test left the count past the threshold; a pass with a host starts it over.
    await hostedPass(reporting);
    for (let pass = 1; pass < EMPTY_SYNC_PASSES_BEFORE_REPORT; pass++) await emptyPass(reporting);
    assert.deepEqual(attempts, [], 'below the threshold the absence stays in the console');
    const noHostLines = () => console.lines.filter(line => String(line[0]).includes('暂未找到')).length;
    assert.equal(noHostLines(), 1, 'a continuous absence is written to the console once');
    // Another view finds a host in a later pass: the absence was not persistent.
    await hostedPass(reporting);
    for (let pass = 1; pass < EMPTY_SYNC_PASSES_BEFORE_REPORT; pass++) await emptyPass(reporting);
    assert.deepEqual(attempts, [], 'a pass with a host resets the count');
    assert.equal(noHostLines(), 2, 'a new absence after a host appeared gets its own single line');
    for (let pass = 0; pass < EMPTY_SYNC_PASSES_BEFORE_REPORT; pass++) await emptyPass(reporting);
    assert.deepEqual(attempts, [{ reason: 'selection-menu-unavailable', detail: 'no selection host found' }]);
    // The console line is written once per plugin load; the previous test already wrote it.
    assert.equal(console.lines.filter(line => String(line[0]).includes('已降级')).length, 0, 'the console is not told twice');
    await emptyPass(reporting);
    assert.equal(attempts.length, 1, 'one report per plugin load');
  } finally { console.restore(); }
});

test('after a successful report no further failure is reported', async () => {
  const attempts: unknown[] = [];
  const console = captureConsole();
  try {
    const reporting: SelectionMenuHooks = { onDegraded: report => { attempts.push(report); } };
    // The previous test ended with a successful report of the persistent absence.
    assert.equal(attachSelectionMenu(null, select, reporting), undefined);
    await emptyPass(reporting);
    assert.deepEqual(attempts, []);
    assert.equal(console.lines.filter(line => String(line[0]).includes('已降级')).length, 0);
  } finally { console.restore(); }
});

test('a host that comes back releases a report that was spent on a transient absence', async () => {
  const attempts: unknown[] = [];
  const console = captureConsole();
  try {
    const reporting: SelectionMenuHooks = { onDegraded: report => { attempts.push(report); } };
    // A pass that finds a host starts the empty-pass count over, whatever came before.
    await hostedPass(reporting);
    // Three passes with no host anywhere: the absence is reported once.
    for (let pass = 0; pass < EMPTY_SYNC_PASSES_BEFORE_REPORT; pass++) await emptyPass(reporting);
    assert.deepEqual(attempts, [{ reason: 'selection-menu-unavailable', detail: 'no selection host found' }]);
    const announcements = () => console.lines.filter(line => String(line[0]).includes('已降级')).length;
    const announcedSoFar = announcements();
    // The absence was a transition: a host is back, for example a message scrolled into view.
    await hostedPass(reporting);
    // A real degradation follows: it must reach the host log, not be swallowed as "already reported".
    assert.equal(attachSelectionMenu(null, select, reporting), undefined);
    assert.deepEqual(attempts, [
      { reason: 'selection-menu-unavailable', detail: 'no selection host found' },
      { reason: 'selection-menu-unavailable', detail: 'missing view' },
    ]);
    // The deterministic failure keeps its own rule: one report per plugin load.
    assert.equal(attachSelectionMenu(null, select, reporting), undefined);
    assert.equal(attempts.length, 2, 'a deterministic failure is reported once');
    await hostedPass(reporting);
    assert.equal(attachSelectionMenu(null, select, reporting), undefined);
    assert.equal(attempts.length, 2, 'a host coming back does not release a deterministic report');
    // Releasing the report does not announce the degradation in the console a second time.
    assert.equal(announcements(), announcedSoFar, 'the console is not told twice');
  } finally { console.restore(); }
});
