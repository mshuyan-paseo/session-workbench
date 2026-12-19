import type { ToastApi } from '@getpaseo/plugin/client/ui';

/** Tone of a bridge notification, mapped onto the official toast variants. */
export type ToastTone = 'info' | 'success' | 'warning' | 'error';

export interface ToastBridge {
  /**
   * Registers one mounted pill's host toast API; returns an idempotent remover
   * that unregisters only this entry (other tabs keep theirs).
   */
  register(api: ToastApi): () => void;
  /**
   * Shows a message through the official host toast. Safe to call from outside
   * React (the web selection layer): before any pill has mounted the bridge is
   * not ready and the call is a silent no-op instead of an error.
   */
  notify(message: string, tone?: ToastTone): void;
}

/**
 * `useToast` is a React hook, while the web selection layer runs outside React.
 * Each mounted composer pill registers the `useToast()` API it already holds,
 * so the DOM layer can surface failures through the official host toast without
 * drawing any UI of its own (pattern proven by ctrl-click-explorer's bridge).
 *
 * One pill mounts per visible agent tab, and split panes unmount their tab
 * independently: a single `api` variable would be nulled by the first tab that
 * closes while other tabs are still on screen. `useToast()` may also return the
 * same host object for every mount, so each registration is tracked by a unique
 * token instead of by API identity; unmounting a tab removes only its own entry.
 *
 * One bridge per contribute instance (stored on the runtime): parallel host
 * instances in one window never share toast state.
 */
export function createToastBridge(): ToastBridge {
  const entries: Array<{ token: number; api: ToastApi }> = [];
  let tokenSeq = 0;
  return {
    register(api) {
      const token = ++tokenSeq;
      entries.push({ token, api });
      let removed = false;
      return () => {
        if (removed) return;
        removed = true;
        const index = entries.findIndex(entry => entry.token === token);
        if (index >= 0) entries.splice(index, 1);
      };
    },
    notify(message, tone = 'error') {
      // Oldest mounted tab first: stable while panes open and close.
      const [first] = entries;
      if (!first) return;
      try {
        if (tone === 'error') first.api.error(message);
        else first.api.show(message, { variant: tone });
      } catch {
        // A failing host toast must never break the annotation flow.
      }
    },
  };
}
