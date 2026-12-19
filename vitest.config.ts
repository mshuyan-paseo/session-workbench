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
    include: ["tests/requirements/**/*.{test,spec}.?(c|m)[jt]s?(x)"],
    exclude: [...configDefaults.exclude, "tests/ui-structure/**"],
  },
});