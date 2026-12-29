/**
 * R225 test-only minimal Paseo 0.23.0 service handle for tests that only assert registration/open
 * behavior through contribute(server). It models the long-lived server.paseo surface with empty
 * observation/list results and zero side effects on real hosts.
 */
export function createBareServicePaseo() {
  const subscription = { ready: Promise.resolve(), subscribe: () => () => {}, release: async () => {} };
  return {
    async dispose() {},
    agents: {
      async list(options: { subscribe?: unknown } = {}) {
        return { entries: [], pageInfo: { hasMore: false, nextCursor: null }, ...(options.subscribe ? { subscription } : {}) };
      },
      ref(agentId: string) {
        return {
          id: agentId,
          async refresh() { return null; },
          async setMetadata() {},
          async send() {},
          queue: { async list() { return { items: [] }; }, async withdraw() { return { withdrawn: false }; } },
          timeline: {
            async *pages() { yield { entries: [], hasOlder: false, startCursor: null }; },
            subscribe() { const stop = (() => {}) as (() => void) & { ready: Promise<void> }; stop.ready = Promise.resolve(); return stop; },
          },
        };
      },
    },
    hosts: { async list() { return { self: { serverId: "self" }, hosts: [] }; } },
    providers: { async listUsage() { return {}; } },
  };
}
