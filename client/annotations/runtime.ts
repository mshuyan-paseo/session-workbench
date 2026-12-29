import type { PluginClientContext } from '@getpaseo/plugin/client';
import type { AttachmentSync } from '../../shared/attachment.ts';
import type { WebDiagnostic } from '../../shared/mobile-rpc.ts';
import type { EditorController } from './editor-state.ts';
import type { SessionRegistry } from './sessions.ts';
import type { ToastBridge } from './toast-bridge.ts';

/**
 * One runtime per contribute(client) instance. The desktop app connects several
 * hosts in the same window/DOM, so no module-global mutable state may exist:
 * every surface (pill, native registrations, web selection layer) receives its
 * own runtime by closure or parameter injection.
 */
export interface PluginRuntime {
  /** Unique id of this instance; doubles as the DOM ownership mark (data-ca-owner). */
  instanceId: string;
  client: PluginClientContext;
  registry: SessionRegistry;
  sync: AttachmentSync;
  editor: EditorController;
  /**
   * Official host toast bridge: each mounted pill registers its `useToast()`
   * API here, so the web selection layer (outside React) surfaces failures
   * through the official toast instead of a self-drawn DOM node.
   */
  toast: ToastBridge;
  /**
   * Web-only hook invoked after a composer pane is (re)tagged, so the selection
   * layer can re-evaluate whether any draft is active. Never set on native.
   */
  onPaneTagged?: () => void;
  /**
   * Web/desktop only: annotate the current DOM selection and open the editor.
   * Returns false when nothing owned by this instance is selected, so the
   * keybinding stays inert instead of opening an empty editor.
   */
  annotateSelection?: () => boolean;
  /**
   * Web-only: report a DOM-anchor degradation to the host plugin log. The
   * implementation reports each reason at most once per instance; reports
   * carry structural facts only, never selected text or message content.
   */
  reportWebDiagnostic?: (
    reason: WebDiagnostic['reason'],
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
  ) => void;
}

let sequence = 0;
/** Counter plus random suffix: unique even if several bundle copies share one DOM. */
export function createInstanceId(): string {
  return `ca-${++sequence}-${Math.random().toString(36).slice(2, 10)}`;
}
