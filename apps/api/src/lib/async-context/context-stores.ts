import { AsyncLocalStorage } from "node:async_hooks";

import { withoutExceptionScopes } from "@stll/errors/exception-scope-context";

/**
 * Every `AsyncLocalStorage` the API runs, in its own code and in the
 * workspace packages it runs in-process, by what its value belongs to. The
 * API makes a store only here (`contextStore`), under an id listed below; a
 * package marks its store's declaration with `// context-store: <id>` and,
 * for a request store, exports how to leave it for
 * `PACKAGE_REQUEST_STORE_EXITS`. The check in
 * `packages/scripts/src/context-stores.test.ts` fails on a store made any
 * other way, unmarked, unlisted, or a package request store left out there.
 *
 * - `request`: one request's own: who it is for, its budget, cancellation,
 *   admission, transaction, policy, and what its work records. Work that
 *   outlives the request or serves another one must not read it.
 * - `process`: belongs to no request (background pipelines, a fixture's
 *   dependencies).
 */
const CONTEXT_STORE_SCOPES = {
  request: "request",
  process: "process",
} as const;

type ContextStoreScope =
  (typeof CONTEXT_STORE_SCOPES)[keyof typeof CONTEXT_STORE_SCOPES];

const { request: REQUEST, process: PROCESS } = CONTEXT_STORE_SCOPES;

const CONTEXT_STORES = {
  "auth.adapter-transaction": REQUEST,
  "auth.invitation-acceptance": REQUEST,
  "auth.organization-creation-transaction": REQUEST,
  "case-law-ingestion.document-window": PROCESS,
  "case-law-ingestion.publisher-limit": PROCESS,
  "case-law-ingestion.publisher-read": PROCESS,
  "case-law.held-publisher-part-source": PROCESS,
  "case-law.reconciliation-docx-brake-scope": PROCESS,
  "case-law.read-transaction": REQUEST,
  "case-law.search-call": REQUEST,
  "case-law.search-caller-slot-wait": REQUEST,
  "case-law.search-phrasing": REQUEST,
  "case-law.search-stage": REQUEST,
  "chat.step-call": REQUEST,
  "corpus.admission-entry-sink": REQUEST,
  "corpus.admission-wait-sink": REQUEST,
  "corpus.engine-request-kind": REQUEST,
  "corpus.engine-tally": REQUEST,
  "corpus.patient-reads": REQUEST,
  "corpus.payload-deadline": REQUEST,
  "corpus.search-caller": REQUEST,
  "corpus.search-lane": REQUEST,
  "db.organization-slug-update": REQUEST,
  "db.query-counter": REQUEST,
  "db.query-origin": REQUEST,
  "db.statement-ceiling": REQUEST,
  "errors.capture-scope": REQUEST,
  "files.content-delivery": REQUEST,
  "idempotency.commit-effects": REQUEST,
  "load.request-latency": REQUEST,
  "mcp.active-call": REQUEST,
  "mcp.factory-state": REQUEST,
  "mcp.request-metrics": REQUEST,
  "mcp.response-disposition": REQUEST,
  "mcp.tool-call-capability": REQUEST,
  "mcp.tool-call-phases": REQUEST,
  "observability.request-context": REQUEST,
  "observability.request-work": REQUEST,
  "public-read.slot-wait-sink": REQUEST,
  "public-read.timeout": REQUEST,
  "rate-limit.action-admission": REQUEST,
  "rate-limit.action-size-policy": REQUEST,
  "rate-limit.demo-action": REQUEST,
  "rate-limit.publisher-gate-fixture": PROCESS,
  "tests.agent-auth-transaction": REQUEST,
  "tests.chat-harness-span": REQUEST,
  "tests.ingest-transaction-trace": PROCESS,
  "tests.pool-caller-context": REQUEST,
  "tests.root-pool-caller-context": REQUEST,
  "tests.search-timing-call": REQUEST,
  "usage.action-cost": REQUEST,
} as const satisfies Record<string, ContextStoreScope>;

type ContextStoreId = keyof typeof CONTEXT_STORES;

type ScopeExit = <R>(fn: () => R) => R;

type RequestStoreId = {
  [Id in ContextStoreId]: (typeof CONTEXT_STORES)[Id] extends typeof REQUEST
    ? Id
    : never;
}[ContextStoreId];

/** How to leave each request store a package makes, which `contextStore` never sees. */
// oxlint-disable-next-line no-partial-record-satisfies/no-partial-record-satisfies -- keyed by the request stores packages make; the API's own are absent because contextStore() records their exits, and the context-stores guard binds the key set
const PACKAGE_REQUEST_STORE_EXITS = {
  "errors.capture-scope": withoutExceptionScopes,
} as const satisfies Partial<Record<RequestStoreId, ScopeExit>>;

/** How to leave each request store made so far: the packages', then the API's in creation order. */
const requestStoreExits: ScopeExit[] = Object.values(
  PACKAGE_REQUEST_STORE_EXITS,
);

/** A new store under its listed id; the one way the API makes one. */
export const contextStore = <T>(id: ContextStoreId): AsyncLocalStorage<T> => {
  const store = new AsyncLocalStorage<T>();
  if (CONTEXT_STORES[id] === REQUEST) {
    requestStoreExits.push((fn) => store.exit(fn));
  }
  return store;
};

/**
 * Run `fn` in the process scope: outside every request store the API runs,
 * so work the process owns (a refresh a request happened to make due) reads
 * no request's budget, cancellation or admission, and no request's scope
 * waits for it.
 */
export const runInProcessScope = <R>(fn: () => R): R => {
  let run = fn;
  for (const exit of requestStoreExits) {
    const inner = run;
    run = () => exit(inner);
  }
  return run();
};
