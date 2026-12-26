import { scopeKey, type Anchor, type Annotation, type Scope } from '../../shared/model.ts';

/** Which scope's editor modal is open, shared by pill, message rows and manual fallback. */
export type EditingState = { key: string; token: number; anchor: Anchor; note?: Annotation; owner?: string };

/** Bottom of the host stack: the regular composer pill / manual surface. */
export const DEFAULT_EDITOR_HOST = 'default';

/**
 * Per-instance editor modal state. Every contribute(client) creates its own
 * controller, so parallel host instances sharing one window never overwrite
 * each other's open modal.
 *
 * `owner` names the surface that opened the editor (the manual screen uses
 * `"manual"`), so a surface can mount a modal and still render only its own
 * dialog — two mounted modals never show the same edit twice.
 *
 * R170: `activateHost(token)` claims the one visible top-level modal host (a
 * route-level screen such as QA focus). The most recently activated token wins
 * until it is released; underlying default-host modals observe the same editor
 * controller and stop rendering while a full-screen host is active.
 */
export interface EditorController {
  openEditor(scope: Scope, anchor: Anchor, note?: Annotation, owner?: string): void;
  closeEditor(): void;
  getEditing(): EditingState | undefined;
  subscribeEditor(listener: () => void): () => void;
  /** Claim top-level modal ownership; returns an idempotent release function. */
  activateHost(token: string): () => void;
  /** Current top-level host token (or DEFAULT_EDITOR_HOST when none is active). */
  getActiveHost(): string;
}

export function createEditorController(): EditorController {
  let editing: EditingState | undefined;
  let token = 0;
  let hostTokenSeq = 0;
  const hostStack: Array<{ id: number; token: string }> = [];
  const listeners = new Set<() => void>();
  const emit = (): void => { for (const listener of [...listeners]) listener(); };
  return {
    openEditor(scope, anchor, note, owner) { editing = { key: scopeKey(scope), token: ++token, anchor, note, owner }; emit(); },
    closeEditor() { editing = undefined; emit(); },
    getEditing() { return editing; },
    subscribeEditor(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    activateHost(host) {
      const entry = { id: ++hostTokenSeq, token: host || DEFAULT_EDITOR_HOST };
      hostStack.push(entry);
      emit();
      let released = false;
      return () => {
        if (released) return;
        released = true;
        const index = hostStack.findIndex(item => item.id === entry.id);
        if (index === -1) return;
        hostStack.splice(index, 1);
        emit();
      };
    },
    getActiveHost() {
      return hostStack.length > 0 ? hostStack[hostStack.length - 1]!.token : DEFAULT_EDITOR_HOST;
    },
  };
}
