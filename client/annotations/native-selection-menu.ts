/**
 * Native selection-menu injection — the ONLY file allowed to touch private
 * runtime surfaces (master decision 2026-12-10: keep the “批注” item in the
 * phone's native text-selection menu).
 *
 * Private surfaces depended on:
 * - React internal instance handles on host views (`__internalInstanceHandle`,
 *   `_internalInstanceHandle`, `_internalFiberInstanceHandleDEV`,
 *   `_reactInternals`) and internal tree fields (`return`, `child`, `sibling`,
 *   `stateNode`, `memoizedProps`, `tag`) used to locate the exact message
 *   branch and the Markdown host views inside it.
 * - RN Fabric internals: `globalThis.nativeFabricUIManager.setNativeProps`,
 *   `stateNode.node`, `stateNode.canonical` (`publicInstance`, `currentProps`,
 *   `viewConfig.validAttributes`) used to apply and track injected props.
 * - The host Markdown native view's `contextMenuItems` /
 *   `onContextMenuItemPress` props, which the public plugin SDK does not
 *   expose (official `Markdown` accepts only `children`).
 *
 * Why: there is no public API to add a custom item to the native selection
 * menu; the user chose to keep this capability. Everything else (sending,
 * draft storage, attachment sync) stays on public plugin APIs.
 *
 * Failure behavior: if the private structures are absent, shaped differently,
 * or injection throws, this module gives up without touching message rendering,
 * text selection itself, or sending. Users keep the message-level “批注” button
 * and the manual-quote fallback. The owning component is told once per plugin
 * load (`onDegraded`) so it can surface the reason in the host log: a private
 * surface that is missing or fails is reported at once, while a view that
 * merely shows no selection host yet is reported only after repeated sync
 * passes of all views stay empty; that report is released when a selection
 * host turns up again, so a real failure after it is still reported. It is also told whenever the native selection
 * event cannot be mapped onto the rendered text (`onInvalidSelection`) so the
 * user gets a hint instead of silence.
 * This file contains no send interception, no hook-state mutation, and no
 * polling; re-syncs happen only when the owning component re-renders.
 */

import type { MobileDiagnostic } from '../../shared/mobile-rpc.ts';
import { sanitizeText } from '../../shared/sanitize.ts';

type Props = Record<string, any>;
type NativeFiber = {
  tag?: number;
  return?: NativeFiber;
  child?: NativeFiber;
  sibling?: NativeFiber;
  alternate?: NativeFiber;
  memoizedProps?: Props;
  memoizedState?: any;
  stateNode?: any;
};

export type SelectionQuote = { start: number; end: number; quote: string };
export interface SelectionMenuHooks {
  /** The native selection event could not be mapped onto the rendered text; no editor opens. */
  onInvalidSelection?(): void;
  /**
   * R256 r2 / S-01: when one assistant message renders multiple <Markdown> hosts (split around
   * promoted inline images), map that host's Markdown text to its exact source start offset so
   * local selection offsets become whole-message global offsets. Missing/undefined => 0 (legacy).
   */
  selectionOffsetForMarkdown?(markdown: string): number | undefined;
  /**
   * R256 r3 / S-01 residual: bind offsets by document-order hostIndex among the found selectable
   * Markdown hosts, so repeated identical text blocks never collide on first-seen text. Preferred over
   * the legacy text-keyed hook above. Missing/invalid => 0.
   */
  selectionOffsetForHost?(hostIndex: number, markdown: string): number | undefined;
  /**
   * The private surface is unavailable, at most once per plugin load. A report made because
   * no selection host was found is released when one turns up again. A returned promise that
   * rejects means the report was not delivered: the next failure reports again.
   */
  onDegraded?(report: MobileDiagnostic): unknown;
}
export interface SelectionMenuHandle {
  /** Re-apply after host re-renders; safe to call on every owning render. */
  resync(onSelect?: (selection: SelectionQuote) => void): void;
  cleanup(): void;
}

type Notifier = { degraded(reason: unknown, transient?: boolean): void; noHost(): void; invalidSelection(): void };
/** One report per plugin load (per bundle copy), however many components attach. */
let warned = false;
/**
 * The one report was spent on "no selection host found". That absence can be a transition
 * (a message off screen, a host view not mounted yet), so a host that turns up later
 * releases the report for the failure that follows. A report spent on a deterministic
 * failure stays spent.
 */
let warnedByNoHost = false;
/**
 * Generation of the report that currently holds the one lock. Every actual send
 * captures `++reportEpoch`, and a host recovery that releases a transient report
 * bumps it too. A late rejection only releases the lock when its captured epoch is
 * still current, so a stale RPC failure can never free a newer report's lock (C3).
 */
let reportEpoch = 0;
/** The degradation is announced in the console once, whether or not its report is delivered. */
let announced = false;
/** The no-host line is written once per continuous absence; a host appearing resets it. */
let noHostWarned = false;
function failureText(reason: unknown): string {
  const text = reason instanceof Error ? reason.message : typeof reason === 'string' ? reason : '';
  // 派单 67 §5 C2：统一经全插件脱敏限长入口，绝不输出原始凭据/超长文本。
  return sanitizeText(text) || 'unknown';
}

/**
 * Render passes in which no view found a selection host before that counts as a degradation.
 * Every owning component syncs once per render; one pass covers the syncs of all components of
 * one render round. A message that mounts before its Markdown host view is ready syncs twice
 * without any user action (on mounting, then on the re-render after its drafts load), so two
 * empty passes can be a start-up state that the next render clears. A third pass without any
 * host anywhere means the absence outlasted that start-up.
 */
export const EMPTY_SYNC_PASSES_BEFORE_REPORT = 3;
let emptyPasses = 0, passOpen = false, passFoundHost = false, passNotifier: Notifier | undefined;
/** The pass is judged once every component has synced for this render. */
function closePass(): void {
  passOpen = false;
  emptyPasses = passFoundHost ? 0 : emptyPasses + 1;
  if (emptyPasses >= EMPTY_SYNC_PASSES_BEFORE_REPORT) passNotifier?.degraded('no selection host found', true);
}
function openPass(): void { passOpen = true; passFoundHost = false; void Promise.resolve().then(closePass); }
function syncFoundHost(): void {
  if (!passOpen) openPass();
  passFoundHost = true;
  // A host is back, so the absence the one report was spent on was only a transition.
  // Bumping the epoch invalidates any still-in-flight report's late rejection: it
  // no longer owns the lock, so it must not release the next report's lock.
  if (warnedByNoHost) { warned = false; warnedByNoHost = false; emptyPasses = 0; ++reportEpoch; }
  // The next absence is a new episode and therefore worth one console line again.
  noHostWarned = false;
}
function syncFoundNoHost(notify: Notifier): void {
  if (passOpen) return;
  passNotifier = notify;
  // One line per continuous absence, not one per render pass: the console used
  // to be flooded while no host exists. A host appearing later resets the flag.
  if (!noHostWarned) {
    noHostWarned = true;
    console.warn('[chat-annotations] 暂未找到原生选区菜单宿主，重新渲染后会再次尝试。');
  }
  openPass();
}
function createNotifier(hooks: SelectionMenuHooks): Notifier {
  return {
    /**
     * The private surface is unavailable: reported now, once per plugin load. `transient`
     * marks a report spent on an absence that a later render may disprove.
     */
    degraded(reason, transient = false) {
      // The console line is written once; the report is retried while it fails to be delivered.
      // 派单 67 §5 C2：公告只输出脱敏单行文本，绝不直出原始错误对象。
      if (!announced) { announced = true; console.warn(`[chat-annotations] 原生选区菜单注入不可用，已降级为消息批注按钮与手动引用：${failureText(reason)}`); }
      if (warned) return;
      try {
        const reporting = hooks.onDegraded?.({ reason: 'selection-menu-unavailable', detail: failureText(reason) });
        warnedByNoHost = transient;
        if (typeof (reporting as PromiseLike<unknown> | undefined)?.then === 'function') {
          // Hold the one report while it is being sent; one that fails to send releases it.
          // Capture this report's generation so a LATE rejection only frees the lock
          // while this report still owns it (a host recovery or a newer report bumps it).
          const epoch = ++reportEpoch;
          warned = true;
          void Promise.resolve(reporting).then(undefined, () => {
            if (epoch !== reportEpoch) return;
            warned = false; warnedByNoHost = false;
          });
        } else warned = true;
      } catch { /* Not delivered: the next failure reports again. */ }
    },
    /** The view shows no selection host, which a later render may change: counted per pass. */
    noHost() { syncFoundNoHost(this); },
    invalidSelection() {
      try { hooks.onInvalidSelection?.(); }
      catch { /* The hint is best effort. */ }
    },
  };
}

const ownedMenuItems = new WeakSet<object>();
const ownedHandlers = new WeakMap<Function, () => ((event: any) => void) | undefined>();

function probeInternalHandle(instance: any): NativeFiber | undefined {
  return instance?.__internalInstanceHandle ?? instance?._internalInstanceHandle ?? instance?._internalFiberInstanceHandleDEV ?? instance?._reactInternals;
}
function currentRoot(instance: any): NativeFiber | undefined {
  const probe = probeInternalHandle(instance); if (!probe) return;
  let root = probe;
  while (root.return) root = root.return;
  return root.stateNode?.current ?? root;
}
function isHiddenOffscreen(node: NativeFiber): boolean {
  return node.tag === 22 && (node.memoizedState != null || node.memoizedProps?.mode === 'hidden');
}
function walkSubtree(root: NativeFiber): NativeFiber[] {
  const result: NativeFiber[] = [], stack = [root];
  while (stack.length) {
    const node = stack.pop()!;
    result.push(node);
    if (isHiddenOffscreen(node)) continue;
    // R256 r3: push siblings in reverse so they pop in natural document/render order (first child first).
    const children: NativeFiber[] = [];
    for (let child = node.child; child; child = child.sibling) children.push(child);
    for (let i = children.length - 1; i >= 0; i -= 1) stack.push(children[i]!);
  }
  return result;
}
function publicInstance(node: NativeFiber): any {
  return node.stateNode?.canonical?.publicInstance ?? (typeof node.stateNode?.setNativeProps === 'function' ? node.stateNode : undefined);
}
function viewAttributes(instance: any): Record<string, any> | undefined {
  return instance?.__viewConfig?.validAttributes ?? instance?._viewConfig?.validAttributes ?? instance?.viewConfig?.validAttributes;
}
function fabricUiManager(): any {
  const manager = (globalThis as any).nativeFabricUIManager;
  return typeof manager?.setNativeProps === 'function' ? manager : undefined;
}
function applyNativePropsToHost(node: NativeFiber, props: { contextMenuItems: any[]; onContextMenuItemPress?: ((event: any) => void) | undefined }): boolean {
  const pub = publicInstance(node);
  if (typeof pub?.setNativeProps === 'function') { pub.setNativeProps(props); return true; }
  const shadow = node.stateNode?.node;
  const uiManager = fabricUiManager();
  if (shadow != null && uiManager) {
    const nativeItems = props.contextMenuItems.map((item: any) => ({ text: item.text, ...(item.icon !== undefined ? { icon: item.icon } : {}) }));
    uiManager.setNativeProps(shadow, { contextMenuItems: nativeItems, onContextMenuItemPress: typeof props.onContextMenuItemPress === 'function' ? true : null });
    return true;
  }
  return false;
}
/** Touch RN 0.81 childNodes in a bounded BFS so lazy canonical.publicInstance materializes early. */
function warmPublicInstances(view: any, maxNodes = 64): void {
  try {
    if (!view?.childNodes) return;
    const queue: any[] = [view];
    let visited = 0;
    while (queue.length && visited < maxNodes) {
      const current = queue.shift();
      visited++;
      const children = current?.childNodes;
      if (!children) continue;
      for (let i = 0; i < children.length && visited + queue.length < maxNodes; i++) {
        const child = children[i];
        if (child) queue.push(child);
      }
    }
  } catch { /* Non-DOM RN hosts or mock instances may omit childNodes. */ }
}
function selectionMenuHost(node: NativeFiber): { key: object; fiber: NativeFiber } | undefined {
  const canonical = node.stateNode?.canonical;
  const pub = publicInstance(node);
  const attributes = viewAttributes(pub) ?? canonical?.viewConfig?.validAttributes;
  if (!attributes?.contextMenuItems || !attributes?.onContextMenuItemPress) return;
  const hasPublicSetter = typeof pub?.setNativeProps === 'function';
  const hasFabricSetter = node.stateNode?.node != null && !!fabricUiManager();
  if (!hasPublicSetter && !hasFabricSetter) return;
  const key = canonical ?? pub;
  if (!key) return;
  return { key, fiber: node };
}
/** Locate the current branch of our own View so menus never attach to another message. */
function resolveOwnBranch(instance: any, root: NativeFiber): NativeFiber | undefined {
  const direct = probeInternalHandle(instance);
  for (const candidate of [direct, direct?.alternate]) {
    if (!candidate) continue;
    let cursor: NativeFiber | undefined = candidate;
    let hidden = false;
    while (cursor) {
      if (isHiddenOffscreen(cursor)) { hidden = true; break; }
      if (cursor === root) return candidate;
      cursor = cursor.return;
    }
    if (hidden) return undefined;
  }
  return walkSubtree(root).find(node => publicInstance(node) === instance);
}
function selectionHostsInView(view: any): { key: object; fiber: NativeFiber }[] {
  warmPublicInstances(view);
  const root = currentRoot(view); if (!root) return [];
  const own = resolveOwnBranch(view, root); if (!own) return [];
  const seen = new Set<object>(), result: { key: object; fiber: NativeFiber }[] = [];
  for (const node of walkSubtree(own)) {
    const host = selectionMenuHost(node);
    if (!host || seen.has(host.key)) continue;
    seen.add(host.key);
    result.push(host);
  }
  return result;
}
function unwrapContextMenuHandler(handler: any): ((event: any) => void) | undefined {
  let current = handler;
  const seen = new Set<Function>();
  while (typeof current === 'function' && !seen.has(current)) {
    const unwrap = ownedHandlers.get(current);
    if (!unwrap) return current;
    current = unwrap();
  }
  return typeof current === 'function' ? current : undefined;
}

type HostPatch = {
  key: object;
  sync: (fiber: NativeFiber, select: (selection: SelectionQuote) => void, hostIndex: number) => boolean;
  cleanup: () => void;
};

function createSelectionHostPatch(fiber: NativeFiber, select: (selection: SelectionQuote) => void, notify: Notifier, hooks: SelectionMenuHooks, hostIndex: number): HostPatch | undefined {
  const initialHost = selectionMenuHost(fiber);
  if (!initialHost) return;
  const key = initialHost.key;
  let currentFiber = fiber;
  let currentHostIndex = hostIndex;
  let latestSelect = select;
  let baseProps: Props = {};
  let baseItems: any[] = [];
  let baseHandler: ((event: any) => void) | undefined;
  let patchedCanonical: Props | undefined;
  let lastFiberProps: Props | undefined;
  let lastMarkdown: unknown;

  const press = (event: any) => {
    const e = event?.nativeEvent ?? event;
    if (typeof e?.itemText === 'string' && e.itemText !== '批注') { baseHandler?.(event); return; }
    const start = e?.selection?.start ?? e?.selectionStart;
    const end = e?.selection?.end ?? e?.selectionEnd;
    const quote = e?.text ?? e?.selectedText;
    // Rendered-text offsets from the native selection event are authoritative;
    // an event that fails this check cannot be anchored, so tell the user
    // instead of leaving the tap without any effect.
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start || typeof quote !== 'string' || !quote.trim() || quote.length !== end - start) { notify.invalidSelection(); return; }
    const rawOffset = typeof hooks.selectionOffsetForHost === 'function'
      ? hooks.selectionOffsetForHost(currentHostIndex, String(baseProps.markdown ?? ''))
      : (typeof hooks.selectionOffsetForMarkdown === 'function' ? hooks.selectionOffsetForMarkdown(String(baseProps.markdown ?? '')) : undefined);
    const offset = typeof rawOffset === 'number' && Number.isInteger(rawOffset) && rawOffset >= 0 ? rawOffset : 0;
    latestSelect({ start: start + offset, end: end + offset, quote });
  };
  const item = { text: '批注', icon: 'text.bubble', visible: true, onPress: press };
  ownedMenuItems.add(item);
  const handler = (event: any) => {
    const e = event?.nativeEvent ?? event;
    if (e?.itemText === '批注' || !e?.itemText) press(event);
    else baseHandler?.(event);
  };
  ownedHandlers.set(handler, () => baseHandler);

  function applyOn(targetFiber: NativeFiber, sourceProps: Props): boolean {
    const rawItems = sourceProps.contextMenuItems ?? [];
    if (!Array.isArray(rawItems)) return false;
    const cleanItems = rawItems.filter((entry: any) => !entry || typeof entry !== 'object' || !ownedMenuItems.has(entry));
    if (cleanItems.some((entry: any) => entry?.text === '批注')) return false;
    const cleanHandler = unwrapContextMenuHandler(sourceProps.onContextMenuItemPress);
    const canonical = targetFiber.stateNode?.canonical;
    const previousCanonical = canonical?.currentProps;
    const nextItems = [...cleanItems, item];
    const nextProps = { ...sourceProps, contextMenuItems: nextItems, onContextMenuItemPress: handler };
    baseProps = sourceProps;
    baseItems = cleanItems;
    baseHandler = cleanHandler;
    patchedCanonical = canonical ? nextProps : undefined;
    lastFiberProps = targetFiber.memoizedProps;
    lastMarkdown = targetFiber.memoizedProps?.markdown;
    // Never mutate memoizedProps: Fabric diffs React props against it, so
    // mutating it would make React wipe contextMenuItems on the next update.
    if (canonical) canonical.currentProps = nextProps;
    try {
      if (!applyNativePropsToHost(targetFiber, { contextMenuItems: nextItems, onContextMenuItemPress: handler })) {
        if (canonical) canonical.currentProps = previousCanonical;
        patchedCanonical = undefined;
        return false;
      }
      return true;
    } catch (error) {
      if (canonical) canonical.currentProps = previousCanonical;
      patchedCanonical = undefined;
      notify.degraded(error);
      return false;
    }
  }

  const initialSource = initialHost.fiber.stateNode?.canonical?.currentProps ?? fiber.memoizedProps;
  if (!initialSource || !applyOn(fiber, initialSource)) return;

  return {
    key,
    sync(nextFiber, nextSelect, nextHostIndex) {
      latestSelect = nextSelect;
      currentFiber = nextFiber;
      currentHostIndex = nextHostIndex;
      const liveCanonical = nextFiber.stateNode?.canonical;
      const propsChanged = liveCanonical ? liveCanonical.currentProps !== patchedCanonical : nextFiber.memoizedProps !== lastFiberProps;
      const markdownChanged = typeof nextFiber.memoizedProps?.markdown === 'string' && nextFiber.memoizedProps.markdown !== lastMarkdown;
      if (!propsChanged && !markdownChanged) return true;
      const freshSource = (liveCanonical && liveCanonical.currentProps !== patchedCanonical ? liveCanonical.currentProps : undefined) ?? nextFiber.memoizedProps;
      if (!freshSource) return false;
      return applyOn(nextFiber, freshSource);
    },
    cleanup() {
      const liveCanonical = currentFiber.stateNode?.canonical;
      const stillOwned = liveCanonical ? liveCanonical.currentProps === patchedCanonical : true;
      if (liveCanonical && liveCanonical.currentProps === patchedCanonical) liveCanonical.currentProps = baseProps;
      if (stillOwned) {
        try { applyNativePropsToHost(currentFiber, { contextMenuItems: baseItems, onContextMenuItemPress: baseHandler }); }
        catch { /* View may already be unmounted. */ }
      }
    },
  };
}

/**
 * Attach the “批注” selection-menu item to every selectable host inside the
 * plugin-owned message view. Event-driven: the owning component calls
 * `resync` on its renders and `cleanup` on unmount. Returns undefined when
 * no host could be patched. A private surface that is missing or fails is
 * reported at once through `hooks`; a view that merely shows no host yet is
 * only reported once repeated sync passes of all views stay empty.
 */
export function attachSelectionMenu(view: unknown, onSelect: (selection: SelectionQuote) => void, hooks: SelectionMenuHooks = {}): SelectionMenuHandle | undefined {
  const notify = createNotifier(hooks);
  try {
    if (!view || typeof view !== 'object') { notify.degraded('missing view'); return; }
    const patches = new Map<object, HostPatch>();
    let latestSelect = onSelect;
    const reconcile = () => {
      const desired = selectionHostsInView(view);
      if (!desired.length) {
        notify.noHost();
        for (const patch of patches.values()) patch.cleanup();
        patches.clear();
        return;
      }
      syncFoundHost();
      const desiredKeys = new Set(desired.map(host => host.key));
      for (const [key, patch] of patches) if (!desiredKeys.has(key)) { patch.cleanup(); patches.delete(key); }
      for (const [hostIndex, { key, fiber }] of desired.entries()) {
        const existing = patches.get(key);
        if (existing) {
          if (!existing.sync(fiber, latestSelect, hostIndex)) {
            existing.cleanup(); patches.delete(key);
            const replacement = createSelectionHostPatch(fiber, latestSelect, notify, hooks, hostIndex);
            if (replacement) patches.set(key, replacement);
            else notify.degraded('injection failed');
          }
        } else {
          const created = createSelectionHostPatch(fiber, latestSelect, notify, hooks, hostIndex);
          if (created) patches.set(key, created);
          else notify.degraded('injection failed');
        }
      }
    };
    reconcile();
    if (!patches.size) return;
    return {
      resync(nextSelect) {
        try { if (nextSelect) latestSelect = nextSelect; reconcile(); }
        catch (error) { notify.degraded(error); }
      },
      cleanup() {
        try { for (const patch of patches.values()) patch.cleanup(); }
        catch { /* Views may already be unmounted. */ }
        patches.clear();
      },
    };
  } catch (error) {
    notify.degraded(error);
    return;
  }
}
