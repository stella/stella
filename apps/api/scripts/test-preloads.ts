/**
 * The modules API test runners preload by flag, relative to `apps/api`;
 * `bunfig.toml` lists the ones every `bun test` loads. Runners name their
 * preloads from here, and `no-direct-test-state` exempts exactly these files
 * and bunfig's from its ban on writing the environment: a preload runs before
 * any module parses it.
 */
export const API_TEST_PRELOADS = {
  /** Test environment defaults; every runner loads it first. */
  environment: "./src/tests/setup-env.ts",
  publisherGate: "./src/tests/publisher-gate-preload.ts",
  fetchGlobalGuard: "./src/tests/fetch-global-guard.ts",
  /** Selects the corpus index again for the request-work measurements. */
  requestWorkEnvironment: "./src/tests/query-perf/request-work-env.ts",
  corpusEngineEnvironment: "./scripts/corpus-engine-test-env.ts",
} as const;
