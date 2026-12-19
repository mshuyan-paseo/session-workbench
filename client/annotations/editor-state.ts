import { scopeKey, type Anchor, type Annotation, type Scope } from '../../shared/model.ts';

/** Which scope's editor modal is open, shared by pill, message rows and manual fallback. */
export type EditingState = { key: string; token: number; anchor: Anchor; note?: Annotation; owner?: string };

/**
 * Per-instance editor modal state. Every contribute(client) creates its own
 * controller, so parallel host instances sharing one window never overwrite
 * each other's open modal.
 *
 * `owner` names the surface that opened the editor (the manual screen uses
 * `"manual"`), so a surface can mount a modal and still render only its own
 * dialog — two mounted modals never show the same edit twice.
 */
export interface EditorController {
  openEditor(scope: Scope, anchor: Anchor, note?: Annotation, owner?: string): void;
  closeEditor(): void;
  getEditing(): EditingState | undefined;
  subscribeEditor(listener: () => void): () => void;
}

export function createEditorController(): EditorController {
  let editing: EditingState | undefined;
  let token = 0;
  const listeners = new Set<() => void>();
  const emit = (): void => { for (const listener of [...listeners]) listener(); };
  return {
    openEditor(scope, anchor, note, owner) { editing = { key: scopeKey(scope), token: ++token, anchor, note, owner }; emit(); },
    closeEditor() { editing = undefined; emit(); },
    getEditing() { return editing; },
    subscribeEditor(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
  };
}
