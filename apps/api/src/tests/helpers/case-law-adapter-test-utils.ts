import type {
  SourceAdapter,
  SourceReconciliation,
} from "@stll/case-law-ingestion-core/ingestion-types";

/**
 * Shared test utilities for case-law adapter tests.
 *
 * Provides fixture loading and fetch mocking so adapter
 * tests run against saved responses instead of hitting
 * live APIs. This makes tests fast, deterministic, and
 * resilient to source-site downtime.
 *
 * ## Recording fixtures
 *
 * Run the smoke test for an adapter to record fresh
 * fixture files from the live API:
 *
 * ```bash
 * cd apps/api && bun run test:smoke src/handlers/case-law/ingestion/adapters/xx.smoke.test.ts
 * ```
 *
 * ## Using fixtures in unit tests
 *
 * ```ts
 * const restore = mockFetchWithFixtures({
 *   "api.example.com/search": "xx-search.json",
 *   "api.example.com/detail": "xx-detail.html",
 * });
 * afterEach(restore);
 * ```
 */
import { installTestFetch } from "@/api/tests/helpers/test-fetch";

const FIXTURES_DIR = new URL(
  "../../handlers/case-law/ingestion/adapters/__fixtures__/",
  import.meta.url,
);

/** Load a fixture file as a string. */
const loadFixture = async (filename: string): Promise<string> => {
  const path = new URL(filename, FIXTURES_DIR);
  return await Bun.file(path).text();
};

/** Save response data as a fixture file. */
export const saveFixture = async (
  filename: string,
  content: string,
): Promise<void> => {
  const path = new URL(filename, FIXTURES_DIR);
  await Bun.write(path, content);
};

type FixtureRoute = {
  /** URL substring to match against. */
  pattern: string;
  /** Fixture filename in __fixtures__/. */
  fixture: string;
  /** Content-Type header (default: inferred from ext). */
  contentType?: string | undefined;
  /** HTTP status (default: 200). */
  status?: number | undefined;
};

const inferContentType = (filename: string): string => {
  if (filename.endsWith(".json")) {
    return "application/json; charset=utf-8";
  }
  if (filename.endsWith(".html")) {
    return "text/html; charset=utf-8";
  }
  if (filename.endsWith(".xml")) {
    return "application/xml; charset=utf-8";
  }
  return "text/plain; charset=utf-8";
};

/**
 * Mock globalThis.fetch to serve fixture files based
 * on URL pattern matching.
 *
 * Returns a restore function that resets fetch to the
 * original implementation. Call it in `afterEach`.
 *
 * Unmatched URLs return 404.
 *
 * @example
 * ```ts
 * const restore = await mockFetchWithFixtures([
 *   { pattern: "/search", fixture: "sk-search.json" },
 *   { pattern: "/detail", fixture: "sk-detail.json" },
 * ]);
 * // ... run adapter ...
 * restore();
 * ```
 */
export const mockFetchWithFixtures = async (
  routes: FixtureRoute[],
): Promise<() => void> => {
  const originalFetch = globalThis.fetch;

  // Pre-load all fixtures
  const loaded = await Promise.all(
    routes.map(async (route) => ({
      ...route,
      body: await loadFixture(route.fixture),
    })),
  );

  const mockedFetch: typeof fetch = Object.assign(
    async (input: string | URL | Request): Promise<Response> => {
      const url = (() => {
        if (typeof input === "string") {
          return input;
        }
        if (input instanceof URL) {
          return input.href;
        }
        return input.url;
      })();

      // Longest-match: prefer more specific patterns
      const match = loaded
        .filter((r) => url.includes(r.pattern))
        .toSorted((a, b) => b.pattern.length - a.pattern.length)
        .at(0);

      if (match) {
        return await Promise.resolve(
          new Response(match.body, {
            status: match.status ?? 200,
            headers: {
              "Content-Type":
                match.contentType ?? inferContentType(match.fixture),
            },
          }),
        );
      }

      return new Response("Not found", { status: 404 });
    },
    {
      preconnect: originalFetch.preconnect.bind(originalFetch),
    },
  );
  return installTestFetch(mockedFetch).restore;
};

/**
 * The reconciliation capability an adapter's own tests exist to exercise.
 *
 * Every case-law adapter implements the capability; this helper preserves the
 * narrower return type for tests whose factory is contextualized as the shared
 * adapter contract.
 */
export const requireReconciliation = (
  adapter: SourceAdapter,
): SourceReconciliation => adapter.reconciliation;

/**
 * Bun declares `.rejects.toThrow` as void. Capture a rejection explicitly so
 * async assertions remain observable without violating type-aware lint.
 */
export const rejectionOf = async (
  promise: Promise<unknown>,
): Promise<unknown> =>
  await promise.then(
    () => null,
    (error: unknown) => error,
  );
