import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Every `AsyncLocalStorage` in the API, by what its value belongs to. A store
 * is made only here (`contextStore`), under an id listed below, so work that
 * several requests share can start outside every one of them
 * (`runOutsideRequestContext`).
 *
 * - `request`: what governs one request's work: who it is for, its budget,
 *   cancellation, admission and fairness, its transaction, policy and
 *   locale. Shared work never inherits it; it starts outside, and sets what
 *   it needs to its own values.
 * - `report`: where one request records what its work did (call records,
 *   counters, phase timings). Shared work keeps reporting to the request
 *   that started it: nothing in it limits, cancels or shapes the answer.
 * - `process`: belongs to no request (background pipelines, a fixture's
 *   dependencies).
 */
const CONTEXT_STORE_SCOPES = {
  request: "request",
  report: "report",
  process: "process",
} as const;

type ContextStoreScope =
  (typeof CONTEXT_STORE_SCOPES)[keyof typeof CONTEXT_STORE_SCOPES];

const {
  request: REQUEST,
  report: REPORT,
  process: PROCESS,
} = CONTEXT_STORE_SCOPES;

const CONTEXT_STORES = {
  "auth.adapter-transaction": REQUEST,
  "auth.organization-creation-transaction": REQUEST,
  "case-law.held-publisher-part-source": PROCESS,
  "case-law.search-call": REPORT,
  "case-law.search-caller-slot-wait": REPORT,
  "case-law.search-phrasing": REPORT,
  "case-law.search-stage": REPORT,
  "chat.step-call": REPORT,
  "corpus.admission-entry-sink": REQUEST,
  "corpus.admission-wait-sink": REPORT,
  "corpus.engine-request-kind": REPORT,
  "corpus.engine-tally": REPORT,
  "corpus.patient-reads": REQUEST,
  "corpus.search-caller": REQUEST,
  "corpus.search-lane": REQUEST,
  "db.organization-slug-update": REQUEST,
  "db.query-counter": REPORT,
  "db.query-origin": REPORT,
  "db.statement-ceiling": REPORT,
  "files.content-delivery": REQUEST,
  "idempotency.commit-effects": REQUEST,
  "load.request-latency": REQUEST,
  "mcp.active-call": REPORT,
  "mcp.factory-state": REQUEST,
  "mcp.request-metrics": REPORT,
  "mcp.response-disposition": REQUEST,
  "mcp.tool-call-phases": REPORT,
  "observability.request-context": REQUEST,
  "observability.request-work": REPORT,
  "public-read.slot-wait-sink": REPORT,
  "public-read.timeout": REQUEST,
  "rate-limit.action-admission": REQUEST,
  "rate-limit.action-size-policy": REQUEST,
  "rate-limit.demo-action": REQUEST,
  "rate-limit.publisher-gate-fixture": PROCESS,
  "tests.agent-auth-transaction": REQUEST,
  "tests.chat-harness-span": REPORT,
  "tests.ingest-transaction-trace": REPORT,
  "tests.pool-caller-context": REPORT,
  "tests.root-pool-caller-context": REPORT,
  "tests.search-timing-call": REPORT,
  "usage.action-cost": REQUEST,
} as const satisfies Record<string, ContextStoreScope>;

type ContextStoreId = keyof typeof CONTEXT_STORES;

// Only exited, so a store of any value type fits.
const requestStores = new Set<Pick<AsyncLocalStorage<unknown>, "exit">>();

/** A new store under its listed id; the one way the API makes one. */
export const contextStore = <T>(id: ContextStoreId): AsyncLocalStorage<T> => {
  const store = new AsyncLocalStorage<T>();
  if (CONTEXT_STORES[id] === CONTEXT_STORE_SCOPES.request) {
    requestStores.add(store);
  }
  return store;
};

/**
 * Run `fn` outside every request's context: no `request` store has a value
 * in it, whatever the caller had set. `report` and `process` stores keep
 * theirs.
 */
export const runOutsideRequestContext = <T>(fn: () => T): T => {
  let run = fn;
  for (const store of requestStores) {
    const inner = run;
    run = () => store.exit(inner);
  }
  return run();
};
