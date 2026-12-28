import type { ScopedDb } from "@/api/db/safe-db";
import type { LoadedExternalMcpTools } from "@/api/handlers/chat/tools/external-mcp-tools";
import type { SafeHandlerLogContext } from "@/api/lib/api-handlers";
import type { CitationGraphTransaction } from "@/api/lib/case-law/citation-graph-transaction";
import type { ChatToolMap } from "@/api/lib/chat/chat-tool-types";
import type { DriverTransaction } from "@/api/tests/helpers/test-transaction";

/**
 * Test-only adapter for TanStack chat tool maps.
 */
export const asTestToolSet = (tools: ChatToolMap): ChatToolMap => tools;

/** Tools a fake connector load supplies; only the real load mints them. */
export const asTestConnectorTools = (
  tools: ChatToolMap,
): LoadedExternalMcpTools["tools"] =>
  asTestRaw<LoadedExternalMcpTools["tools"]>({ toMap: () => tools });

/**
 * Narrow a prepared tool slot to the minimal shape that tests exercise:
 * an optional `execute` callable. The prepared output is produced by
 * helpers like `prepareToolsForThirdParty`, which preserve the runtime
 * shape but intentionally return a generic tool map after wrapping.
 * Tests read back `prepared["name"]` via this helper.
 */
export type TestExecutable<TInput, TOutput> = {
  execute?: ((input: TInput) => Promise<TOutput>) | undefined;
};

export const asTestExecutable = <TInput, TOutput>(
  slot: unknown,
): TestExecutable<TInput, TOutput> | undefined =>
  // SAFETY: callers structurally narrow to the optional execute
  // callable shape, which matches the TanStack tool contract for the
  // fields under test.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  slot as TestExecutable<TInput, TOutput> | undefined;

/**
 * Read a JSON body from a test Response into a caller-declared shape.
 *
 * `Response.json()` is typed `Promise<unknown>` to force tests to
 * acknowledge the parsing boundary. Asserts on error envelopes,
 * status codes, etc. don't need full schema validation, so this
 * helper centralises the boundary cast.
 */
export const readTestJson = async <T>(resp: Response): Promise<T> =>
  // SAFETY: callers spell out the expected shape per-test; the
  // assertions immediately after the parse fail loudly if the body
  // doesn't match.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  (await resp.json()) as T;

type TestFetchMock =
  | (() => Promise<Response>)
  | ((input: string) => Promise<Response>)
  | ((input: string | URL | Request) => Promise<Response>)
  | ((input: string | URL | Request, init?: RequestInit) => Promise<Response>);

// Keep native static methods complete when a test captures another fetch fake.
const FETCH_MOCK_PROPERTIES = {
  preconnect: () => undefined,
} satisfies Pick<typeof fetch, keyof typeof fetch>;

/**
 * Cast a test fetch mock to the global `fetch` signature.
 *
 * `typeof fetch` has an overloaded signature (string | URL |
 * Request, RequestInit) that's awkward to satisfy in tests that
 * only care about the URL string. This helper centralises the
 * widening so the per-test mock can use the input shape it asserts.
 * Preconnect is inert so mocked requests cannot open real connections.
 */
export const asFetchMock = (fn: TestFetchMock): typeof fetch =>
  // SAFETY: production code calls the mock with the URL it would
  // pass to real `fetch`; the test asserts on that exact input.
  // Absent fetch overloads are not exercised at runtime.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  Object.assign(fn, FETCH_MOCK_PROPERTIES) as unknown as typeof fetch;

/** The handles whose callers count on an open transaction, of any driver. */
type TransactionHandle =
  DriverTransaction | CitationGraphTransaction | ScopedDb<DriverTransaction>;

/**
 * Narrow an `unknown` raw value to a caller-declared test shape.
 *
 * Used by ingestion-adapter tests that simulate the production
 * `parseItem(raw: unknown)` callback. The test fixture knows the
 * exact shape, but the abstraction's type is intentionally
 * `unknown` to force production callers to validate explicitly.
 */
// Handler invocations may fake unrelated collaborators, but must carry the
// request and declared route that the safe-handler boundary always reads.
// A transaction or a function that opens one is no target, written out or
// inferred: the cast would stand a bare database in for it. Those come from
// `test-transaction.ts`. One inside an object still passes when inferred.
// oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- the explicit target type is the test cast API
export function asTestRaw<T extends SafeHandlerLogContext>(
  raw: Pick<SafeHandlerLogContext, "request" | "route"> &
    Record<string, unknown>,
): T;
export function asTestRaw<T>(
  raw: T extends SafeHandlerLogContext
    ? never
    : [Extract<T, TransactionHandle>] extends [never]
      ? unknown
      : never,
): T;
export function asTestRaw(raw: unknown): unknown {
  return raw;
}
