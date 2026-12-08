import path from "node:path";

import { API_TEST_PRELOADS } from "../apps/api/scripts/test-preloads";

/** The API test environment, repository-relative. */
export const API_ENVIRONMENT = path.posix.join(
  "apps/api",
  API_TEST_PRELOADS.environment,
);

/**
 * The API resolves its runtime mode once, when `runtime-mode.ts` loads, from
 * the environment of that moment, and its test environment sets process-wide
 * defaults. A script test that loads either runs in a process that preloads
 * the API test environment, apart from tests that load neither: sharing a
 * process, the mode would follow whichever earlier file happened to load the
 * API graph, and the test defaults would leak into later files.
 */
export const API_GRAPH_MODULES = [
  "apps/api/src/runtime-mode.ts",
  API_ENVIRONMENT,
] as const;
