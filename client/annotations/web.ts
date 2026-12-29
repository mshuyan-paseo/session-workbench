import { Platform } from 'react-native';
import { copyText } from '@getpaseo/plugin/client/ui';
import { formatDisplayError } from '../../shared/sanitize.ts';
import type { Anchor, Annotation, Scope } from '../../shared/model.ts';
import type { PluginRuntime } from './runtime.ts';
import {
  cancelFrame,
  domGlobals,
  FILTER_ACCEPT,
  FILTER_REJECT,
  isDomElement,
  isDomNode,
  nextFrame,
  SHOW_TEXT,
  type DomDocument,
  type DomElement,
  type DomEvent,
  type DomMutationRecord,
  type DomNode,
  type DomObserver,
  type DomRange,
  type DomRectLike,
  type DomSelection,
  type DomWindow,
} from './dom.ts';

/**
 * Web-only selection surface. All DOM access lives in this platform-guarded
 * file; it is event-driven (context menu, scroll, resize, mutation, host draft
 * pushes) with no polling. Drafts are persisted on the host and arrive through
 * the session registry's subscription; sending is never intercepted: drafts
 * ride the official composer attachment maintained by the shared sync.
 *
 * DOM types come from `./dom.ts` (a minimal structural surface) rather than
 * `lib="dom"`, which Paseo forbids in plugin bundles that also run on native.
 */
const OWN = '[data-ca-owned]';
/**
 * Chat scroll-area anchors as a union: the host renders the scroll container
 * with a data-testid and/or one of two stable ids, and a host upgrade may drop
 * any single marker. Nested matches (an inner id inside an outer testid) are
 * filtered by `chatScrollRegions` so one pane never counts as two.
 */
export const CHAT_SCROLL_SELECTOR = '[data-testid="agent-chat-scroll"], #agent-chat-scroll-web-dom-scroll, #agent-chat-scroll-web-dom-virtualized';
/** Mirrors Paseo 0.21.4's own rendered-text extraction (the 0.20.3 list plus `svg`,
 * which the host added later — D-CA-03): hidden KaTeX MathML, aria-hidden presentation
 * and SVG text never enter quotes; single-line KaTeX spans are tolerated by clamping
 * selection endpoints to the nearest visible text. */
const EXCLUDED = `button,[role="button"],script,style,svg,[aria-hidden="true"],.katex-mathml,annotation,annotation-xml,[data-paseo-markdown-ignore="true"],${OWN}`;

/** The live document/window; only reached on web, where every caller guards. */
function doc(): DomDocument { return domGlobals.document!; }
function win(): DomWindow { return domGlobals.window!; }
function cssOf(element: DomElement) {
  return domGlobals.getComputedStyle?.(element) ?? { overflowY: 'visible', overflowX: 'visible' };
}
function currentSelection(): DomSelection | null { return domGlobals.getSelection?.() ?? null; }

/** CHAT_SCROLL_SELECTOR matches inside `el`, excluding descendants of another match. */
function chatScrollRegions(el: DomElement): DomElement[] {
  const all = Array.from(el.querySelectorAll<DomElement>(CHAT_SCROLL_SELECTOR));
  return all.filter(node => !all.some(other => other !== node && other.contains(node)));
}

/** Whether another instance owns the region itself, an ancestor below the shared one, or a pane inside it. */
function foreignOwner(region: DomElement, ancestor: DomElement, ownerId: string): boolean {
  for (let el: DomElement | null = region; el && el !== ancestor; el = el.parentElement) {
    const owner = el.dataset.caOwner;
    if (owner && owner !== ownerId) return true;
  }
  for (const el of Array.from(region.querySelectorAll<DomElement>('[data-ca-owner]'))) {
    if (el.dataset.caOwner !== ownerId) return true;
  }
  return false;
}

/**
 * Inside a shared ancestor holding several chat scroll areas: the unique
 * independent region that contains both this composer and exactly one chat
 * area and is not occupied by another owner. Zero or several candidates mean
 * the pane cannot be determined safely — never tag another instance's pane.
 */
function independentPane(ancestor: DomElement, composer: DomElement, chats: DomElement[], ownerId: string): DomElement | undefined {
  const candidates = new Set<DomElement>();
  for (const chat of chats) {
    // Lowest common ancestor of the composer and this chat region.
    let walk: DomElement | null = chat;
    while (walk && !walk.contains(composer)) walk = walk.parentElement;
    const region = walk;
    if (!region || region === ancestor) continue;
    if (chats.filter(other => region.contains(other)).length !== 1) continue;
    if (foreignOwner(region, ancestor, ownerId)) continue;
    candidates.add(region);
  }
  return candidates.size === 1 ? [...candidates][0] : undefined;
}

/**
 * Tags the agent pane that contains both the chat scroll area and this pill's
 * composer, so a selection in a message row can be attributed to the exact
 * host/workspace/agent without reading any host internals. The scope itself
 * comes from public pill props, never from the DOM.
 *
 * Returns an idempotent cleanup that removes the tag only while it still
 * belongs to this owner and scope (a newer pill may have retagged the pane). A
 * pane left tagged after its pill unmounts would keep the selection layer's
 * MutationObserver and capture-phase scroll listener alive for drafts nobody
 * can see any more.
 */
export function tagComposerPane(
  node: unknown,
  scope: Scope,
  ownerId: string,
  onTagged?: () => void,
  onDiagnostic?: (
    reason: 'chat-scroll-missing' | 'chat-scroll-ambiguous',
    selectorCount: number,
    detail: string,
    counts?: {
      composerConnected: boolean;
      ancestorDepth: number;
      scrollRegionCount: number;
      testidHits: number;
      scrollIdHits: number;
      virtualizedIdHits: number;
    },
  ) => void,
): () => void {
  if (Platform.OS !== 'web' || !domGlobals.document || !isDomElement(node)) return () => {};
  const root = node;
  // R221 D-C7 (0.23.0 app-dist evidence): the selector set is unchanged and there is no Portal.
  // AgentTracks (pill) mounts from the plugin registry before the chat scroll area, which only
  // renders when `draft || hasHistory`; an empty new chat may mount it only after the first user
  // message. Observe the nearest `[data-testid^="agent-chat-"]` container (not document.body),
  // keep observing until the scroll area appears or the component unmounts, then tag + disconnect.
  // Diagnostics: ambiguous scroll regions are reported after a short stability check; missing is
  // reported only after sustained absence while conversation content is actually present, so an
  // empty new chat opening does not emit chat-scroll-missing. No polling / setInterval.
  const AMBIGUOUS_DIAGNOSTIC_GRACE_MS = 500;
  const MISSING_DIAGNOSTIC_GRACE_MS = 3_000;
  let finalCleanup: (() => void) | null = null;
  let detached = false;
  let observer: DomObserver | null = null;
  let diagnosticTimer: ReturnType<typeof setTimeout> | null = null;
  let diagnosticScheduledFor: 'chat-scroll-missing' | 'chat-scroll-ambiguous' | null = null;
  const diagnosed = new Set<'chat-scroll-missing' | 'chat-scroll-ambiguous'>();
  let pendingReason: 'chat-scroll-missing' | 'chat-scroll-ambiguous' = 'chat-scroll-missing';
  let lastAmbiguousCount = 0;
  let revealedAncestorDepth = 0;
  const nearestChatContainer = (): DomElement => {
    try {
      const chat = root.closest<DomElement>('[data-testid^="agent-chat-"]');
      if (chat) return chat;
    } catch { /* fall through to a bounded ancestor fallback */ }
    // Fallback: the top-level pane ancestor (direct child of body), never the whole document.body.
    let current: DomElement | null = root;
    let fallback: DomElement | null = null;
    while (current) {
      if (current.parentElement === doc().body) { fallback = current; break; }
      current = current.parentElement;
    }
    return fallback ?? root.parentElement ?? root;
  };
  const observeTarget = nearestChatContainer();
  const diagnosticCounts = () => {
    const documentRef = doc();
    let all: DomElement[] = [];
    try { all = Array.from(observeTarget.querySelectorAll<DomElement>(CHAT_SCROLL_SELECTOR)); } catch { all = []; }
    const testidHits = all.filter(el => el.matches('[data-testid="agent-chat-scroll"]')).length;
    const scrollIdHits = all.filter(el => el.matches('#agent-chat-scroll-web-dom-scroll')).length;
    const virtualizedIdHits = all.filter(el => el.matches('#agent-chat-scroll-web-dom-virtualized')).length;
    return {
      composerConnected: documentRef.body.contains(root),
      ancestorDepth: revealedAncestorDepth,
      scrollRegionCount: lastAmbiguousCount,
      testidHits,
      scrollIdHits,
      virtualizedIdHits,
    };
  };
  /** DOM evidence that this chat actually has message history/draft rows, not merely an empty shell. */
  const hasConversationContent = (): boolean => {
    try {
      return observeTarget.querySelectorAll(
        '[data-message-id], [data-history-row-id], [data-testid="assistant-message"], [data-testid="user-message"], [data-testid*="user-message"], [data-testid*="assistant-message"]',
      ).length > 0;
    } catch {
      return false;
    }
  };
  const tag = (el: DomElement): (() => void) => {
    const serialized = JSON.stringify(scope);
    el.dataset.caScope = serialized;
    el.dataset.caOwner = ownerId;
    onTagged?.();
    let cleaned = false;
    return () => {
      if (cleaned) return;
      cleaned = true;
      if (el?.dataset.caOwner !== ownerId || el.dataset.caScope !== serialized) return;
      delete el.dataset.caScope; delete el.dataset.caOwner;
      onTagged?.();
    };
  };
  const attempt = (): boolean => {
    if (detached || finalCleanup) return true;
    let depth = 0;
    for (let el: DomElement | null = root; el; el = el.parentElement) {
      depth += 1;
      revealedAncestorDepth = depth;
      const chats = chatScrollRegions(el);
      if (chats.length === 1) {
        lastAmbiguousCount = 1;
        finalCleanup = tag(el);
        return true;
      }
      if (chats.length > 1) {
        // A shared ancestor (split panes): tagging it would attribute every pane's
        // selections to this instance. Downgrade only to a unique independent region.
        const candidate = independentPane(el, root, chats, ownerId);
        if (candidate) {
          lastAmbiguousCount = chats.length;
          finalCleanup = tag(candidate);
          return true;
        }
        pendingReason = 'chat-scroll-ambiguous';
        lastAmbiguousCount = chats.length;
        revealedAncestorDepth = depth;
        return false;
      }
    }
    pendingReason = 'chat-scroll-missing';
    lastAmbiguousCount = 0;
    revealedAncestorDepth = depth;
    return false;
  };
  const stopWatching = () => {
    if (observer) { try { observer.disconnect(); } catch { /* best effort */ } observer = null; }
    clearDiagnosticTimer();
  };
  const clearDiagnosticTimer = () => {
    if (diagnosticTimer !== null) { clearTimeout(diagnosticTimer); diagnosticTimer = null; }
    diagnosticScheduledFor = null;
  };
  const diagnose = (reason: 'chat-scroll-missing' | 'chat-scroll-ambiguous') => {
    if (detached || finalCleanup) return;
    const counts = diagnosticCounts();
    diagnosed.add(reason);
    if (reason === 'chat-scroll-ambiguous') {
      const count = Math.max(1, lastAmbiguousCount);
      onDiagnostic?.('chat-scroll-ambiguous', count, `shared ancestor holds ${count} chat scroll regions; no unique independent pane contains this composer`, counts);
    } else {
      onDiagnostic?.('chat-scroll-missing', 0, 'no chat scroll region matches the composer pane selectors after sustained missing with conversation content', counts);
    }
  };
  const scheduleDiagnostic = () => {
    if (detached || finalCleanup) return;
    const reason = pendingReason;
    if (diagnosed.has(reason)) return;
    // Empty new chat: the host intentionally withholds the scroll area until draft/history exists.
    // Keep observing without any timer or false chat-scroll-missing; a later mutation that adds
    // content (or the scroll area itself) re-enters this scheduler.
    if (reason === 'chat-scroll-missing' && !hasConversationContent()) {
      if (diagnosticScheduledFor === 'chat-scroll-missing') clearDiagnosticTimer();
      return;
    }
    if (diagnosticTimer !== null && diagnosticScheduledFor === reason) return;
    clearDiagnosticTimer();
    diagnosticScheduledFor = reason;
    const delay = reason === 'chat-scroll-ambiguous' ? AMBIGUOUS_DIAGNOSTIC_GRACE_MS : MISSING_DIAGNOSTIC_GRACE_MS;
    diagnosticTimer = setTimeout(() => {
      diagnosticTimer = null;
      diagnosticScheduledFor = null;
      if (detached || finalCleanup) return;
      if (attempt()) { stopWatching(); return; }
      const current = pendingReason;
      if (diagnosed.has(current)) return;
      if (current === 'chat-scroll-missing' && !hasConversationContent()) return;
      diagnose(current);
      // Never stop observing because a diagnostic fired: the host may mount the scroll area much
      // later (first user message in an empty chat). Only tag success or unmount disconnects.
    }, delay);
  };
  const cleanup = (): void => {
    if (detached) return;
    detached = true;
    stopWatching();
    const cleanupTag = finalCleanup;
    finalCleanup = null;
    cleanupTag?.();
  };
  if (attempt()) return cleanup;
  scheduleDiagnostic();
  if (domGlobals.MutationObserver) {
    try {
      observer = new domGlobals.MutationObserver(() => {
        if (detached || finalCleanup) return;
        if (attempt()) { stopWatching(); return; }
        scheduleDiagnostic();
      });
      observer.observe(observeTarget, { childList: true, subtree: true });
    } catch { observer = null; }
  }
  return cleanup;
}

function textNodes(root: DomElement): DomNode[] {
  const walker = doc().createTreeWalker(root, SHOW_TEXT, { acceptNode(node) {
    return node.parentElement?.closest(EXCLUDED) ? FILTER_REJECT : FILTER_ACCEPT;
  } });
  const result: DomNode[] = [];
  for (let n; (n = walker.nextNode());) result.push(n);
  return result;
}
function textOf(root: DomElement): string { return textNodes(root).map(n => n.data ?? '').join(''); }

/**
 * Relaxed offset mapping: an endpoint inside excluded content (e.g. a KaTeX
 * span) clamps to the gap between the surrounding visible text instead of
 * failing the whole selection.
 */
function pointOffset(root: DomElement, node: DomNode, offset: number): number | undefined {
  let total = 0;
  for (const current of textNodes(root)) {
    const range = doc().createRange(); range.selectNodeContents(current);
    let cmp: number;
    try { cmp = range.comparePoint(node, offset); } catch { return undefined; }
    if (cmp < 0) return total;
    if (cmp === 0) {
      const prefix = doc().createRange(); prefix.setStart(current, 0);
      try { prefix.setEnd(node, offset); } catch { return undefined; }
      return total + prefix.toString().length;
    }
    total += current.data?.length ?? 0;
  }
  return total;
}
function rangeAt(root: DomElement, start: number, end: number): DomRange | undefined {
  const range = doc().createRange(); let offset = 0, started = false;
  for (const node of textNodes(root)) {
    const length = node.data?.length ?? 0, next = offset + length;
    if (!started && start >= offset && start < next) { range.setStart(node, start - offset); started = true; }
    if (started && end > offset && end <= next) { range.setEnd(node, end - offset); return range; }
    offset = next;
  }
}
function anchoredRange(root: DomElement, a: Anchor): DomRange | undefined {
  const text = textOf(root);
  const quoteLen = a.quote.length;
  const at = (start: number) => rangeAt(root, start, start + quoteLen);
  const fullContext = (start: number) => text.slice(start, start + quoteLen) === a.quote &&
    text.slice(Math.max(0, start - a.prefix.length), start) === a.prefix &&
    text.slice(start + quoteLen, start + quoteLen + a.suffix.length) === a.suffix;
  // Level 1: the original offset still carries quote + prefix + suffix exactly.
  if (fullContext(a.start)) return at(a.start);
  const occurrences: number[] = [];
  for (let i = text.indexOf(a.quote); i >= 0; i = text.indexOf(a.quote, i + 1)) occurrences.push(i);
  // Level 2: exactly one position in the whole text carries the full context.
  const full = occurrences.filter(fullContext);
  if (full.length === 1) return at(full[0]);
  // Level 3: one-sided context drift. A unique quote+prefix hit tolerates a
  // rewritten suffix; a unique quote+suffix hit tolerates a rewritten prefix.
  // Each side requires its saved context to be non-empty and the hit unique.
  if (a.prefix) {
    const withPrefix = occurrences.filter(i => text.slice(Math.max(0, i - a.prefix.length), i) === a.prefix);
    if (withPrefix.length === 1) return at(withPrefix[0]);
  }
  if (a.suffix) {
    const withSuffix = occurrences.filter(i => text.slice(i + quoteLen, i + quoteLen + a.suffix.length) === a.suffix);
    if (withSuffix.length === 1) return at(withSuffix[0]);
  }
  // Level 4: the quote itself occurs exactly once in the whole text.
  if (occurrences.length === 1) return at(occurrences[0]);
  // A repeated quote whose contexts all drifted: give up rather than mis-mark.
}
/** Scope plus owning instance id read from the pane tag; untagged panes have no owner. */
function taggedScope(el: DomElement): { scope: Scope; owner: string } | undefined {
  const tagged = el.closest<DomElement>('[data-ca-scope]');
  if (!tagged?.dataset.caScope) return undefined;
  try {
    const scope = JSON.parse(tagged.dataset.caScope) as Scope;
    if (scope?.serverId && scope?.agentId && scope?.workspaceId) return { scope, owner: tagged.dataset.caOwner ?? '' };
  } catch { /* malformed tag; treat as unattributed */ }
  return undefined;
}

type SelectionAnchor = { anchor: Anchor; scope: Scope; owner: string; rect: DomRectLike };
function selection(): SelectionAnchor | undefined {
  const selected = currentSelection(); if (!selected || selected.isCollapsed || selected.rangeCount !== 1) return;
  const r = selected.getRangeAt(0), startEl = r.startContainer.parentElement, endEl = r.endContainer.parentElement;
  if (!startEl || !endEl || startEl.closest(OWN)) return;
  const message = startEl.closest<DomElement>('[data-message-id]');
  if (!message || message !== endEl.closest('[data-message-id]')) return;
  const tagged = taggedScope(message); if (!tagged) return;
  const start = pointOffset(message, r.startContainer, r.startOffset), end = pointOffset(message, r.endContainer, r.endOffset);
  if (start === undefined || end === undefined || end <= start) return;
  const all = textOf(message), quote = all.slice(start, end); if (!quote.trim()) return;
  return { scope: tagged.scope, owner: tagged.owner, rect: r.getBoundingClientRect(), anchor: { messageId: message.dataset.messageId!,
    rowId: message.closest<DomElement>('[data-history-row-id]')?.dataset.historyRowId ?? '', start, end, quote,
    prefix: all.slice(Math.max(0, start - 32), start), suffix: all.slice(end, end + 32) } };
}

/** Desktop/browser selection annotations; native clients receive a no-op. */
export function startWebAnnotations(runtime: PluginRuntime): () => void {
  if (Platform.OS !== 'web' || !domGlobals.window || !domGlobals.document) return () => {};
  const document = doc(), window = win();
  let disposed = false;

  const layer = document.createElement('div'); layer.dataset.caOwned = ''; layer.className = 'ca-layer';
  const marks = document.createElement('div'); layer.append(marks);
  const style = document.createElement('style'); style.dataset.caOwned = '';
  style.textContent = `
  .ca-layer{--ca-bg:var(--colors-popover,#fff);--ca-fg:var(--colors-foreground,#252529);--ca-muted:var(--colors-foreground-muted,#71717a);--ca-line:var(--colors-border,#8884);--ca-accent:var(--colors-accent,#7562ef);font:13px/1.5 system-ui,sans-serif;color:var(--ca-fg);position:fixed;inset:0;z-index:10000;pointer-events:none}
  .ca-layer button,.ca-layer textarea{font:inherit}
  .ca-layer button{cursor:pointer;border:0;color:inherit}
  .ca-highlight{position:fixed;background:color-mix(in srgb,var(--ca-accent) 20%,transparent);border-bottom:2px solid color-mix(in srgb,var(--ca-accent) 65%,transparent);pointer-events:none;border-radius:2px}
  .ca-marker{position:fixed;pointer-events:auto;display:flex;align-items:center;justify-content:center;box-sizing:border-box;width:24px;height:24px;border-radius:6px;background:var(--ca-bg);box-shadow:0 1px 5px #0003;padding:3px;color:var(--ca-accent)!important}
  .ca-popup{position:fixed;box-sizing:border-box;pointer-events:auto;background:var(--ca-bg);color:var(--ca-fg);border:1px solid var(--ca-line);border-radius:12px;box-shadow:0 12px 40px #0003;padding:14px;width:min(350px,calc(100vw - 24px))}
  .ca-popup textarea{box-sizing:border-box;width:100%;min-height:86px;max-height:220px;resize:vertical;background:transparent;color:inherit;border:1px solid var(--ca-line);border-radius:8px;padding:9px;margin:10px 0;outline-color:var(--ca-accent)}
  .ca-quote{font-size:12px;color:var(--ca-muted);border-left:2px solid var(--ca-accent);padding-left:9px;margin:9px 0;max-height:70px;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere}
  .ca-actions{display:flex;gap:8px;align-items:center;justify-content:flex-end}
  .ca-actions button,.ca-menu button{padding:6px 10px;border-radius:7px;background:transparent}
  .ca-actions .ca-primary{background:var(--ca-accent)!important;color:white!important;border-radius:8px;padding:7px 13px}
  .ca-menu{padding:5px;width:150px}.ca-menu button{width:100%;text-align:left}.ca-menu button:hover{background:#8882}
  .ca-error{color:#d26655;font-size:12px;margin-top:6px;white-space:pre-wrap}
  .ca-marker:focus-visible{outline:2px solid var(--ca-accent);outline-offset:2px}
  `;
  document.head.append(style); document.body.append(layer);
  let popup: DomElement | undefined;
  /** The note whose editor popup is open; a remote push only closes it when this exact note was removed. */
  let editingNote: { scope: Scope; note: Annotation } | undefined;
  let frame = 0, marksSignature = '';
  /** Whether the draft-gated DOM observation and scroll capture are connected. */
  let observingDrafts = false;

  function owned(tag: string, className: string): DomElement {
    const el = document.createElement(tag); el.className = className; el.dataset.caOwned = ''; return el;
  }
  function button(label: string, action: () => void, className = ''): DomElement {
    const el = document.createElement('button'); el.type = 'button'; el.className = className; el.textContent = label;
    el.addEventListener('click', () => { try { action(); } catch (e) { notify(e); } }); return el;
  }
  function annotationIcon(): DomElement {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    for (const [key, value] of Object.entries({ viewBox: '0 0 24 24', width: '16', height: '16', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.7', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true', focusable: 'false' })) svg.setAttribute(key, value);
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', 'M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z M8 7h8 M8 11h6');
    svg.append(path); return svg;
  }
  function notify(error: unknown): void {
    if (disposed) return;
    // Official host toast through the pill-registered bridge; position, style
    // and duration are owned by the host. Before any pill mounts the bridge is
    // not ready and the call stays a silent no-op.
    runtime.toast.notify(formatDisplayError(error), 'error');
  }
  function push(scope: Scope): void {
    const session = runtime.registry.get(scope);
    const composer = runtime.client.composers({ agentId: scope.agentId })[0];
    if (composer) runtime.sync.push(composer, session.store, scope);
  }
  function closePopup(): void { popup?.remove(); popup = undefined; editingNote = undefined; }
  function place(el: DomElement, rect: { left: number; bottom: number }): void {
    el.style.left = `${Math.max(12, Math.min(rect.left, window.innerWidth - el.offsetWidth - 12))}px`;
    el.style.top = `${Math.max(12, Math.min(rect.bottom + 8, window.innerHeight - el.offsetHeight - 12))}px`;
  }
  function editor(scope: Scope, anchor: Anchor, rect: { left: number; bottom: number }, note?: Annotation): void {
    closePopup(); editingNote = note ? { scope, note } : undefined;
    const box = popup = owned('div', 'ca-popup'); box.setAttribute('role', 'dialog'); box.setAttribute('aria-label', '聊天批注');
    const title = document.createElement('strong'); title.textContent = '批注';
    const quote = document.createElement('div'); quote.className = 'ca-quote'; quote.textContent = anchor.quote;
    const input = document.createElement('textarea'); input.setAttribute('aria-label', '批注问题'); input.placeholder = '针对这段内容，你想问什么？'; input.value = note?.question ?? '';
    const actions = document.createElement('div'); actions.className = 'ca-actions';
    const error = document.createElement('div'); error.className = 'ca-error'; error.setAttribute('role', 'alert');
    // One write at a time, and never close a newer popup when this one's late
    // answer lands: a double click must not store two drafts, and opening
    // another annotation while the first save is in flight must survive it.
    let saving = false;
    let saveButton: DomElement;
    let deleteButton: DomElement | undefined;
    const stale = () => disposed || popup !== box;
    const setLocked = (locked: boolean) => {
      (saveButton as unknown as { disabled: boolean }).disabled = locked;
      if (deleteButton) (deleteButton as unknown as { disabled: boolean }).disabled = locked;
    };
    const fail = (cause: unknown) => {
      if (stale()) return;
      saving = false;
      error.textContent = formatDisplayError(cause);
      setLocked(false);
    };
    const save = () => {
      if (saving) return;
      saving = true; error.textContent = ''; setLocked(true);
      const session = runtime.registry.get(scope);
      const work = note ? session.update(note.id, note.revision, input.value) : session.add(anchor, input.value);
      void work.then(() => {
        if (disposed) return;
        push(scope);
        // A newer editor replaced this one: only refresh, never close it.
        if (popup !== box) { refresh(); return; }
        closePopup(); currentSelection()?.removeAllRanges(); refresh();
      }, fail);
    };
    const remove = () => {
      if (saving || !note) return;
      saving = true; error.textContent = ''; setLocked(true);
      const session = runtime.registry.get(scope);
      void session.remove(note.id, note.revision).then(() => {
        if (disposed) return;
        push(scope);
        if (popup !== box) { refresh(); return; }
        closePopup(); refresh();
      }, fail);
    };
    if (note) { deleteButton = button('删除', remove); actions.append(deleteButton); }
    actions.append(button('取消', closePopup), saveButton = button('保存批注', save, 'ca-primary'));
    box.append(title, quote, input, actions, error); layer.append(box); place(box, rect); input.focus();
    input.addEventListener('keydown', e => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.isComposing) { e.preventDefault(); save(); } });
  }
  function contextMenu(e: DomEvent): void {
    if (isDomElement(e.target) && e.target.closest(OWN)) return;
    const current = selection();
    // Only own selections: another host's pane (or an untagged one) must reach
    // its own instance / the host menu untouched — never intercept globally.
    if (!current || current.owner !== runtime.instanceId) return;
    e.preventDefault(); e.stopImmediatePropagation(); closePopup();
    const menu = popup = owned('div', 'ca-popup ca-menu'); menu.setAttribute('role', 'menu');
    const item = button('批注', () => editor(current.scope, current.anchor, current.rect)); item.setAttribute('role', 'menuitem');
    const copy = button('复制', () => { void copyText(current.anchor.quote).then(closePopup, notify); }); copy.setAttribute('role', 'menuitem');
    menu.append(copy, item); layer.append(menu); place(menu, { left: e.clientX ?? 0, bottom: e.clientY ?? 0 }); item.focus();
  }
  function visibleRects(message: DomElement, range: DomRange): { left: number; top: number; right: number; bottom: number }[] {
    let left = 0, top = 0, right = window.innerWidth, bottom = window.innerHeight;
    for (let el: DomElement | null = message; el; el = el.parentElement) {
      const css = cssOf(el), rect = el.getBoundingClientRect();
      if (/(auto|scroll|hidden|clip)/.test(css.overflowY)) { top = Math.max(top, rect.top); bottom = Math.min(bottom, rect.bottom); }
      if (/(auto|scroll|hidden|clip)/.test(css.overflowX)) { left = Math.max(left, rect.left); right = Math.min(right, rect.right); }
    }
    return Array.from(range.getClientRects()).map(r => ({ left: Math.max(left, r.left), top: Math.max(top, r.top), right: Math.min(right, r.right), bottom: Math.min(bottom, r.bottom) })).filter(r => r.right > r.left && r.bottom > r.top);
  }
  type MarkPlan = { note: Annotation; message: DomElement; range: DomRange; rects: ReturnType<typeof visibleRects> };
  /** Anchors of the last pass, reused while their message keeps the same text. */
  let plans: MarkPlan[] = [];
  /**
   * Messages mutated since the last pass. Their text may have changed, so only
   * they are re-anchored (two full text walks each); every other draft keeps its
   * Range. `null` forces a complete pass (drafts or storage changed). Rectangle
   * positions are always measured again, so a message moved by surrounding
   * changes still gets correct highlights without the text walk.
   */
  let touched: Set<DomElement> | null = null;
  function touch(mutations: DomMutationRecord[]): void {
    if (!touched) return;
    for (const m of mutations) {
      // A re-inserted element keeps its identity but was unobservable while detached.
      for (const node of [...Array.from(m.addedNodes), ...Array.from(m.removedNodes)]) {
        if (isDomElement(node)) {
          if (node.matches('[data-message-id]')) touched.add(node);
          for (const el of Array.from(node.querySelectorAll<DomElement>('[data-message-id]'))) touched.add(el);
        }
      }
      const target = isDomElement(m.target) ? m.target : m.target.parentElement;
      const message = target?.closest<DomElement>('[data-message-id]');
      if (message) touched.add(message);
    }
  }
  function renderMarks(): void {
    const affected = touched ?? undefined; touched = new Set();
    const previous = new Map(plans.map(plan => [plan.note.id, plan]));
    const next: MarkPlan[] = [];
    // Only panes owned by this instance: never draw into (or clear) another
    // host's selection surface.
    for (const pane of Array.from(document.querySelectorAll<DomElement>('[data-ca-scope]'))) {
      if (pane.dataset.caOwner !== runtime.instanceId) continue;
      const tagged = taggedScope(pane); if (!tagged) continue;
      const scope = tagged.scope, notes = runtime.registry.get(scope).store.drafts(scope);
      if (!notes.length) continue;
      const messages = pane.querySelectorAll<DomElement>('[data-message-id]');
      // 派单 100-C SW-2（audit-98-g2 可选优化）：每帧每 pane 只构建一次 messageId→元素索引
      // （O(消息数)），批注循环改 O(1) 查表，消除原 O(批注数×消息数) 的逐条全量过滤；
      // 锚点/rowId/排除列表语义不变（rowId 过滤仍逐候选执行，唯一命中判定不变）。
      const byMessageId = new Map<string, DomElement[]>();
      for (const el of Array.from(messages)) {
        const id = el.dataset.messageId;
        if (!id) continue;
        const bucket = byMessageId.get(id);
        if (bucket) bucket.push(el); else byMessageId.set(id, [el]);
      }
      for (const note of notes) {
        const candidates = (byMessageId.get(note.anchor.messageId) ?? []).filter(el =>
          !note.anchor.rowId || el.closest<DomElement>('[data-history-row-id]')?.dataset.historyRowId === note.anchor.rowId);
        if (candidates.length !== 1) continue;
        const message = candidates[0];
        const kept = affected && !affected.has(message) ? previous.get(note.id) : undefined;
        let plan = kept?.message === message ? kept : undefined;
        if (!plan) {
          const range = anchoredRange(message, note.anchor); if (!range) continue;
          plan = { note, message, range, rects: [] };
        }
        plan.note = note; plan.rects = visibleRects(message, plan.range);
        if (!plan.rects.length) continue;
        next.push(plan);
      }
    }
    plans = next;
    // A draft tab can disappear (closed pane, unmounted pill, missing tag) while
    // its drafts still exist in the registry. Decide from the DOM every pass,
    // before the signature short-circuit, so the tree-wide observer and scroll
    // capture stop as soon as no owned pane shows a draft any more.
    syncDraftListeners();
    const signature = JSON.stringify(next.map(({ note, rects }) => ({ note, rects })));
    if (signature === marksSignature) return; marksSignature = signature; marks.replaceChildren();
    const placed: { x: number; y: number }[] = [];
    for (const { note, rects } of next) {
      for (const r of rects) { const h = document.createElement('span'); h.className = 'ca-highlight'; Object.assign(h.style, { left: `${r.left}px`, top: `${r.top}px`, width: `${r.right - r.left}px`, height: `${r.bottom - r.top}px` }); marks.append(h); }
      const last = rects.at(-1)!;
      const marker = button('', () => editor(note, note.anchor, { left: last.left, bottom: last.bottom }, note), 'ca-marker'); marker.append(annotationIcon());
      marker.dataset.caMarker = note.id; marker.setAttribute('aria-label', `打开批注：${note.question}`); marker.title = note.question;
      let x = Math.min(window.innerWidth - 28, last.right + 4), y = last.top;
      while (placed.some(p => Math.abs(x - p.x) < 28 && Math.abs(y - p.y) < 26)) {
        if (x + 56 < window.innerWidth) x += 28; else y += 26;
      }
      placed.push({ x, y }); marker.style.left = `${x}px`; marker.style.top = `${y}px`; marks.append(marker);
    }
  }
  function refresh(): void { if (!disposed) renderMarks(); }
  function schedule(): void { if (!frame && !disposed) frame = nextFrame(() => { frame = 0; refresh(); }); }
  /** Drafts changed locally or through a host push: rebuild every anchor on the
   * next frame. A remote push never closes a popup the user may be editing;
   * only the remote removal of the very note being edited closes its editor
   * (a normal save already closes it through the save flow). */
  function rescheduleAll(): void {
    if (disposed) return;
    const editing = editingNote;
    if (popup && editing) {
      const store = runtime.registry.get(editing.scope).store;
      if (!store.drafts(editing.scope).some(note => note.id === editing.note.id)) closePopup();
    }
    touched = null; syncDraftListeners(); schedule();
  }
  function outside(e: DomEvent): void { if (popup && isDomNode(e.target) && !popup.contains(e.target)) closePopup(); }
  function escape(e: DomEvent): void { if (e.key === 'Escape' && popup) { e.stopPropagation(); closePopup(); } }
  const observer = new (domGlobals.MutationObserver!)(mutations => {
    if (mutations.every(m => isDomElement(m.target) && m.target.closest(OWN))) return;
    touch(mutations);
    schedule();
  });
  // characterData: a text node rewritten in place (instead of nodes being added or removed)
  // changes the text of its message. `touch` attributes such a mutation to the message of the
  // text node's parent, so only that message is anchored again.
  const observerOptions = { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['data-ca-scope', 'data-ca-owner'] };
  /** True while a pane owned by this instance holds at least one draft. */
  function hasActiveDrafts(): boolean {
    for (const pane of Array.from(document.querySelectorAll<DomElement>('[data-ca-scope]'))) {
      if (pane.dataset.caOwner !== runtime.instanceId) continue;
      const tagged = taggedScope(pane); if (!tagged) continue;
      if (runtime.registry.get(tagged.scope).store.drafts(tagged.scope).length > 0) return true;
    }
    return false;
  }
  /**
   * DOM observation and scroll capture only matter while a highlight exists.
   * With zero drafts both are disconnected, so an idle plugin adds no observer
   * callbacks and no scroll work; draft pushes and pane tagging start them.
   */
  function syncDraftListeners(): void {
    if (disposed) return;
    const active = hasActiveDrafts();
    if (active === observingDrafts) return;
    observingDrafts = active;
    if (active) {
      observer.observe(document.body, observerOptions);
      document.addEventListener('scroll', schedule, true);
    } else {
      observer.disconnect();
      document.removeEventListener('scroll', schedule, true);
    }
  }
  function paneTagged(): void { touched = null; syncDraftListeners(); schedule(); }
  runtime.onPaneTagged = paneTagged;
  /**
   * Keyboard path for the same action the context menu offers: annotate the
   * current selection without relying on the overridden native context menu.
   */
  function annotateSelection(): boolean {
    const current = selection();
    if (!current || current.owner !== runtime.instanceId) return false;
    editor(current.scope, current.anchor, current.rect);
    return true;
  }
  runtime.annotateSelection = annotateSelection;
  const unsubscribe = runtime.registry.subscribe(rescheduleAll);
  document.addEventListener('contextmenu', contextMenu, true);
  document.addEventListener('keydown', escape, true);
  document.addEventListener('pointerdown', outside, true);
  window.addEventListener('resize', schedule);
  refresh(); syncDraftListeners();
  return () => {
    if (disposed) return; disposed = true;
    observer.disconnect(); unsubscribe();
    if (runtime.onPaneTagged === paneTagged) delete runtime.onPaneTagged;
    if (runtime.annotateSelection === annotateSelection) delete runtime.annotateSelection;
    cancelFrame(frame);
    document.removeEventListener('contextmenu', contextMenu, true);
    document.removeEventListener('keydown', escape, true);
    document.removeEventListener('pointerdown', outside, true);
    document.removeEventListener('scroll', schedule, true);
    window.removeEventListener('resize', schedule);
    // Only untag this instance's panes; other hosts keep their own tags.
    for (const el of Array.from(document.querySelectorAll<DomElement>('[data-ca-scope]'))) {
      if (el.dataset.caOwner !== runtime.instanceId) continue;
      delete el.dataset.caScope; delete el.dataset.caOwner;
    }
    layer.remove(); style.remove();
  };
}
