import { panic } from "better-result";
import { readFileSync } from "node:fs";
import path from "node:path";

/**
 * The modules API test runners preload by flag, relative to `apps/api`;
 * `bunfig.toml` lists the ones every `bun test` loads. Runners name their
 * preloads from here, and `no-direct-test-state` exempts exactly these files
 * and bunfig's from its ban on writing the environment: a preload runs before
 * any module parses it. Commands that cannot import this (package scripts,
 * workflows) are held to it by `scripts/api-test-preloads.test.ts`.
 */
export const API_TEST_PRELOADS = {
  /**
   * Test environment defaults. `bunfig.toml` loads it first too; the flag
   * serves runs started outside the package.
   */
  environment: "./src/tests/setup-env.ts",
  /** Selects the corpus index again for the request-work measurements. */
  requestWorkEnvironment: "./src/tests/query-perf/request-work-env.ts",
  corpusEngineEnvironment: "./scripts/corpus-engine-test-env.ts",
  /** Initializes auth for the Postgres-gated suites after the environment. */
  postgres: "./src/tests/setup-postgres.ts",
  /** Reports the requests of a script under test instead of sending them. */
  recordOutboundFetch: "./src/tests/fixtures/record-outbound-fetch.ts",
  /**
   * Keeps the local test stack's global fetch on this computer; loaded after
   * the Microsoft stand-in.
   */
  localStackFetch: "./src/tests/local-stack-fetch.ts",
} as const;

/** A registered preload, by name: runners pass it on as `API_TEST_PRELOADS[name]`. */
export type ApiTestPreload = keyof typeof API_TEST_PRELOADS;

const API_ROOT = "apps/api";

/**
 * The `[test]` preloads a bunfig lists. It reads an array of plain
 * double-quoted strings and panics on any other TOML form (a literal
 * `'...'` string, an escape, a bare string): skipping an entry would ban
 * writes in a preload the runner loads.
 */
export const bunfigTestPreloads = (source: string): string[] => {
  const lines = source.split("\n").map((line) => {
    const comment = line.indexOf("#");
    return (comment === -1 ? line : line.slice(0, comment)).trim();
  });
  const start = lines.indexOf("[test]");
  if (start === -1) {
    return [];
  }
  const end = lines.findIndex(
    (line, index) => index > start && line.startsWith("["),
  );
  const section = lines.slice(start + 1, end === -1 ? undefined : end);
  const key = section.findIndex((line) => line.startsWith("preload"));
  if (key === -1) {
    return [];
  }
  const value = section.slice(key).join("\n");
  const open = value.indexOf("[");
  const close = value.indexOf("]");
  if (open === -1 || close < open) {
    return panic(
      `${API_ROOT}/bunfig.toml lists [test] preloads this reader cannot parse`,
    );
  }
  return value
    .slice(open + 1, close)
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "")
    .map((entry) => {
      const inner = entry.slice(1, -1);
      return entry.length > 2 &&
        entry.startsWith('"') &&
        entry.endsWith('"') &&
        !inner.includes('"') &&
        !inner.includes("\\")
        ? inner
        : panic(
            `${API_ROOT}/bunfig.toml lists the [test] preload ${entry}, which this reader cannot parse; write it as a plain double-quoted string`,
          );
    });
};

/** Every API test preload, bunfig's and the registry's, repository-relative. */
export const apiTestPreloadFiles = (): ReadonlySet<string> =>
  new Set(
    [
      ...bunfigTestPreloads(
        readFileSync(path.join(import.meta.dirname, "../bunfig.toml"), "utf-8"),
      ),
      ...Object.values(API_TEST_PRELOADS),
    ].map((entry) => path.posix.join(API_ROOT, entry)),
  );
