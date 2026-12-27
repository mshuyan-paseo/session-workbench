import { configDefaults, defineConfig } from "vitest/config";

/**
 * Regular unit/integration tests run against the REAL installed SDK:
 * `shared/contracts.ts` uses the real `defineRpc` / `defineSubscription`, and
 * the lifecycle tests import the real requirements server entry. The canonical-v3
 * G2 ui-structure doubles are scoped to `tests/ui-structure/**` only, via
 * `vitest.ui-structure.config.ts` (`npm run test:ui-structure`).
 *
 * The chat-annotations suites and the new goal/metadata-tx/sanitize suites use
 * `node:test` and run under `npm run test:unit` (node --experimental-strip-types),
 * so they are excluded here.
 */
export default defineConfig({
  test: {
    environment: "node",
    // V14 P1-09: the requirements suite now also drives real Git CAS subprocesses for lease tests;
    // keep the existing static-analysis timeout contract from flaking under that concurrent load.
    testTimeout: 15_000,
    include: ["tests/requirements/**/*.{test,spec}.?(c|m)[jt]s?(x)"],
    exclude: [...configDefaults.exclude, "tests/ui-structure/**"],
  },
});
