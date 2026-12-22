// Passive regression fixture for `require-query-signal/require-query-signal`.
//
// Each `oxlint-disable-next-line` below intentionally suppresses a case the
// rule MUST flag. If the rule regresses, the matching disable becomes unused
// and `--report-unused-disable-directives-severity=error` fails CI. The
// clean calls at the end carry no disable, so the rule over-firing on them
// also fails CI.

import { queryOptions as importedQueryFn } from "@tanstack/react-query";
import * as api from "node:http";

import { api as aliasedApi } from "@/lib/api";

declare const url: string;
declare const workspaceId: string;
declare const request: { signal: AbortSignal };

const loadFromWorker = async () => {
  await Promise.resolve();
  return "ok";
};

const fetchThing = async ({ signal }: { signal: AbortSignal }) =>
  await fetch(url, { signal });

// --- Cases the rule MUST flag ---

export const noParamsFetchOptions = {
  queryKey: ["thing"],
  queryFn: async () => {
    // oxlint-disable-next-line require-query-signal/require-query-signal
    const response = await fetch(url);
    return await response.json();
  },
};

export const noParamsApiClientOptions = {
  queryKey: ["things"],
  queryFn: async () => {
    // oxlint-disable-next-line require-query-signal/require-query-signal
    const response = await aliasedApi.tasks.get();
    return response.data;
  },
};

export const wrongDestructureOptions = {
  queryKey: ["things", "paged"],
  queryFn: async ({ pageParam: _pageParam }: { pageParam: number }) =>
    // oxlint-disable-next-line require-query-signal/require-query-signal
    await aliasedApi.tasks.get(),
};

export const nestedMemberChainOptions = {
  queryKey: ["workspace-reports", workspaceId],
  queryFn: async () => {
    // oxlint-disable-next-line require-query-signal/require-query-signal
    const response = await aliasedApi
      .workspaces({ workspaceId })
      .overview.activity.get();
    return response.data;
  },
};

export const directCallInsideIfOptions = {
  queryKey: ["thing", "conditional"],
  queryFn: async () => {
    if (workspaceId) {
      // oxlint-disable-next-line require-query-signal/require-query-signal
      return await fetch(url);
    }
    return null;
  },
};

export const globalThisFetchOptions = {
  queryKey: ["thing", "global-this-fetch"],
  queryFn: async () =>
    // oxlint-disable-next-line require-query-signal/require-query-signal -- fixture: the genuine globalThis fetch root must retain detection
    await globalThis.fetch(url),
};

export const signalOnlyReachesFirstCallOptions = {
  queryKey: ["thing", "two-requests"],
  queryFn: async ({ signal }: { signal: AbortSignal }) => {
    await fetch(url, { signal });
    // oxlint-disable-next-line require-query-signal/require-query-signal
    return await aliasedApi.tasks.get();
  },
};

export const assertedApiWithoutSignalOptions = {
  queryKey: ["things", "asserted"],
  queryFn: async ({ signal: _signal }: { signal: AbortSignal }) =>
    // oxlint-disable-next-line require-query-signal/require-query-signal, typescript/no-unnecessary-type-assertion -- Exercise TS-wrapper traversal while preserving the missing-signal finding.
    await (aliasedApi as typeof aliasedApi).tasks.get(),
};

export const unrelatedSignalPropertyOptions = {
  queryKey: ["thing", "unrelated-signal"],
  queryFn: async ({ signal: _signal }: { signal: AbortSignal }) =>
    // oxlint-disable-next-line require-query-signal/require-query-signal
    await fetch(url, { signal: request.signal }),
};

// Factory functions that return a query-options object are still in scope.
export const thingOptions = () => ({
  queryKey: ["thing", "factory"],
  // oxlint-disable-next-line require-query-signal/require-query-signal
  queryFn: async () => await fetch(url),
});

// Same-file function declarations used as queryFn values are inspected.
async function declaredFetchQueryFn() {
  // oxlint-disable-next-line require-query-signal/require-query-signal -- fixture: same-file declaration drops the query signal
  return await fetch(url);
}

export const declaredFetchReferenceOptions = {
  queryKey: ["thing", "declared-helper"],
  queryFn: declaredFetchQueryFn,
};

// Const arrow initializers are inspected too, including direct API client calls.
const constApiClientQueryFn = async () =>
  // oxlint-disable-next-line require-query-signal/require-query-signal -- fixture: const arrow drops the query signal
  await aliasedApi.tasks.get();

export const constApiClientReferenceOptions = {
  queryKey: ["things", "const-helper"],
  queryFn: constApiClientQueryFn,
};

const selfFetchQueryFn = async () =>
  // oxlint-disable-next-line require-query-signal/require-query-signal -- fixture: the genuine self fetch root remains a direct network call
  await self.fetch(url);

export const selfFetchReferenceOptions = {
  queryKey: ["thing", "self-fetch-helper"],
  queryFn: selfFetchQueryFn,
};

// Destructuring signal is insufficient when the direct call receives another
// signal instead.
async function declaredWrongSignalQueryFn({
  signal: _signal,
}: {
  signal: AbortSignal;
}) {
  // oxlint-disable-next-line require-query-signal/require-query-signal -- fixture: the TanStack signal is present but not threaded
  return await fetch(url, { signal: request.signal });
}

export const declaredWrongSignalReferenceOptions = {
  queryKey: ["thing", "declared-wrong-signal"],
  queryFn: declaredWrongSignalQueryFn,
};

// Stable const aliases and TS wrappers preserve same-file provenance.
const aliasedMissingSignalTarget = async () =>
  // oxlint-disable-next-line require-query-signal/require-query-signal -- fixture: aliases cannot hide a direct network call
  await aliasedApi.tasks.get();
const firstMissingSignalAlias = aliasedMissingSignalTarget;
const secondMissingSignalAlias =
  firstMissingSignalAlias satisfies typeof firstMissingSignalAlias;

export const aliasedMissingSignalReferenceOptions = {
  queryKey: ["things", "aliased-helper"],
  queryFn: secondMissingSignalAlias,
};

// A same-file factory is followed to the function it returns.
const createMissingSignalQueryFn = () => async () =>
  // oxlint-disable-next-line require-query-signal/require-query-signal -- fixture: the function the factory returns drops the query signal
  await fetch(url);
export const callResultReferenceOptions = {
  queryKey: ["thing", "call-result-helper"],
  queryFn: createMissingSignalQueryFn(),
};

// A request in a same-file helper the queryFn calls belongs to the query.
const nestedNetworkHelper = async () =>
  // oxlint-disable-next-line require-query-signal/require-query-signal -- fixture: the called helper never receives the query signal
  await fetch(url);
const transitiveQueryFn = async () => await nestedNetworkHelper();
export const transitiveReferenceOptions = {
  queryKey: ["thing", "transitive-helper"],
  queryFn: transitiveQueryFn,
};

// So does a request in a closure defined inside the queryFn.
export const nestedClosureOptions = {
  queryKey: ["thing", "nested-closure"],
  queryFn: async () => {
    const run = async () =>
      // oxlint-disable-next-line require-query-signal/require-query-signal -- fixture: a closure inside the queryFn drops the query signal
      await fetch(url);
    return await run().then((response) => response.headers.get("etag"));
  },
};

// --- Cases the rule MUST NOT flag ---

export const signalDestructuredFetchOptions = {
  queryKey: ["thing", "safe"],
  queryFn: async ({ signal }: { signal: AbortSignal }) =>
    // expect-clean: require-query-signal/require-query-signal
    await fetch(url, { signal }),
};

export const aliasedSignalOptions = {
  queryKey: ["thing", "aliased-signal"],
  queryFn: async ({ signal: querySignal }: { signal: AbortSignal }) =>
    await fetch(url, { signal: querySignal }),
};

export const signalDestructuredApiClientOptions = {
  queryKey: ["things", "safe"],
  queryFn: async ({ signal }: { signal: AbortSignal }) =>
    await aliasedApi.tasks.get({ fetch: { signal } }),
};

export const signalInSecondApiClientArgumentOptions = {
  queryKey: ["things", "post", "safe"],
  queryFn: async ({ signal }: { signal: AbortSignal }) =>
    await aliasedApi.tasks.post({ value: "ok" }, { fetch: { signal } }),
};

export const signalAlongsideOtherParamsOptions = {
  queryKey: ["things", "paged", "safe"],
  queryFn: async ({
    signal,
    pageParam,
  }: {
    signal: AbortSignal;
    pageParam: number;
  }) => {
    const response = await aliasedApi.tasks.get({ fetch: { signal } });
    return { ...response, pageParam };
  },
};

export const composedSignalOptions = {
  queryKey: ["thing", "timeout"],
  queryFn: async ({ signal }: { signal: AbortSignal }) =>
    await window.fetch(url, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(1000)]),
    }),
};

// A stable same-file identifier is inspected and stays valid when it threads
// the query signal.
export const helperReferenceOptions = {
  queryKey: ["thing", "helper"],
  queryFn: fetchThing,
};

async function declaredSafeApiClientQueryFn({
  signal,
}: {
  signal: AbortSignal;
}) {
  return await aliasedApi.tasks.get({ fetch: { signal } });
}

export const declaredSafeApiClientReferenceOptions = {
  queryKey: ["things", "declared-safe-helper"],
  queryFn: declaredSafeApiClientQueryFn,
};

const safeAliasedTarget = async ({ signal }: { signal: AbortSignal }) =>
  await fetch(url, { signal });
const safeAliasedQueryFn = safeAliasedTarget;

export const safeAliasedReferenceOptions = {
  queryKey: ["thing", "safe-aliased-helper"],
  queryFn: safeAliasedQueryFn satisfies typeof safeAliasedQueryFn,
};

// Imports are cross-file and deliberately opaque.
export const importedReferenceOptions = {
  queryKey: ["thing", "imported-helper"],
  queryFn: importedQueryFn,
};

// Inline browser-global lookalikes are unrelated local bindings.
export const makeInlineLocalFetchOptions = (
  fetch: (input: string) => Promise<unknown>,
) => ({
  queryKey: ["thing", "inline-local-fetch"],
  queryFn: async () => await fetch(url),
});

export const makeInlineLocalWindowOptions = (window: {
  fetch: (input: string) => Promise<unknown>;
}) => ({
  queryKey: ["thing", "inline-local-window-fetch"],
  queryFn: async () => await window.fetch(url),
});

export const makeInlineLocalApiOptions = (
  // oxlint-disable-next-line no-shadow -- fixture: local API-shaped parameters must not inherit API client import provenance
  api: { things: { get: () => Promise<unknown> } },
) => ({
  queryKey: ["thing", "inline-local-api"],
  queryFn: async () => await api.things.get(),
});

// An unrelated imported namespace named api is not the API client.
export const inlineUnrelatedImportedApiOptions = {
  queryKey: ["thing", "inline-imported-api"],
  queryFn: () => api.get(url),
};

// Identifier-valued queryFns retain the binding identities of local fetch,
// browser-host, and API-shaped parameters.
const localFetchQueryFn = async (fetch: (input: string) => Promise<unknown>) =>
  await fetch(url);
export const localFetchReferenceOptions = {
  queryKey: ["thing", "local-fetch-helper"],
  queryFn: localFetchQueryFn,
};

const localSelfFetchQueryFn = async (self: {
  fetch: (input: string) => Promise<unknown>;
}) => await self.fetch(url);
export const localSelfFetchReferenceOptions = {
  queryKey: ["thing", "local-self-fetch-helper"],
  queryFn: localSelfFetchQueryFn,
};

const localApiQueryFn = async (
  // oxlint-disable-next-line no-shadow -- fixture: identifier queryFns retain their local API parameter binding
  api: { things: { get: () => Promise<unknown> } },
) => await api.things.get();
export const localApiReferenceOptions = {
  queryKey: ["thing", "local-api-helper"],
  queryFn: localApiQueryFn,
};

const importedApiQueryFn = () => api.get(url);
export const unrelatedImportedApiReferenceOptions = {
  queryKey: ["thing", "imported-api-helper"],
  queryFn: importedApiQueryFn,
};

// Mutable and reassigned bindings are deliberately opaque, even if one
// possible initializer contains a direct network call.
let mutableQueryFn = async () => await fetch(url);
export const replaceMutableQueryFn = (replacement: () => Promise<Response>) => {
  mutableQueryFn = replacement;
};

export const mutableReferenceOptions = {
  queryKey: ["thing", "mutable-helper"],
  queryFn: mutableQueryFn,
};

// A function declaration that is later reassigned is also opaque. This reaches
// the FunctionName definition path and pins its reassignment guard.
async function reassignedDeclaredQueryFn() {
  return await fetch(url);
}

export const replaceReassignedDeclaredQueryFn = (
  replacement: () => Promise<Response>,
) => {
  // oxlint-disable-next-line no-func-assign -- fixture: function-binding reassignment is the behavior under test
  reassignedDeclaredQueryFn = replacement;
};

export const reassignedDeclarationReferenceOptions = {
  queryKey: ["thing", "reassigned-declaration-helper"],
  queryFn: reassignedDeclaredQueryFn,
};

// Overload sets have ambiguous definitions and remain unproven.
function overloadedQueryFn(context: {
  kind: "basic";
  signal: AbortSignal;
}): Promise<Response>;
// oxlint-disable-next-line typescript/unified-signatures -- fixture: overload definitions make the queryFn binding deliberately ambiguous
function overloadedQueryFn(context: {
  kind: "paged";
  pageParam: number;
  signal: AbortSignal;
}): Promise<Response>;
async function overloadedQueryFn(
  _context:
    | { kind: "basic"; signal: AbortSignal }
    | { kind: "paged"; pageParam: number; signal: AbortSignal },
) {
  return await fetch(url);
}

export const overloadedReferenceOptions = {
  queryKey: ["thing", "overloaded-helper"],
  queryFn: overloadedQueryFn,
};

// Binding identity prevents a same-named inner declaration from attributing
// its queryFn use to this unrelated outer function.
export async function shadowedQueryFn() {
  return await fetch(url);
}

export const makeShadowedReferenceOptions = () => {
  // oxlint-disable-next-line no-shadow -- fixture: binding identity must select this inner helper
  const shadowedQueryFn = async ({ signal }: { signal: AbortSignal }) =>
    await fetch(url, { signal });
  return {
    queryKey: ["thing", "shadowed-helper"],
    queryFn: shadowedQueryFn,
  };
};

// A parameter shadow is opaque and must not resolve to this same-named outer
// declaration.
export async function parameterShadowTarget() {
  return await fetch(url);
}

export const makeParameterShadowReferenceOptions = (
  // oxlint-disable-next-line no-shadow -- fixture: parameter binding must not resolve to the outer declaration
  parameterShadowTarget: () => Promise<Response>,
) => ({
  queryKey: ["thing", "parameter-shadow-helper"],
  queryFn: parameterShadowTarget,
});

// The function a same-file factory returns passes the query signal on.
const createSafeQueryFn =
  () =>
  async ({ signal }: { signal: AbortSignal }) =>
    await fetch(url, { signal });
export const safeCallResultReferenceOptions = {
  queryKey: ["thing", "safe-call-result-helper"],
  queryFn: createSafeQueryFn(),
};

// A queryFn hands the query signal to the same-file helper that uses it.
const safeNestedNetworkHelper = async (signal: AbortSignal) =>
  await fetch(url, { signal });
const safeTransitiveQueryFn = async ({ signal }: { signal: AbortSignal }) =>
  await safeNestedNetworkHelper(signal);
export const safeTransitiveReferenceOptions = {
  queryKey: ["thing", "safe-transitive-helper"],
  queryFn: safeTransitiveQueryFn,
};

// No direct fetch/api call in the body.
export const noNetworkCallOptions = {
  queryKey: ["thing", "worker"],
  queryFn: async () => await loadFromWorker(),
};

// A closure inside the queryFn passes on the signal the queryFn received.
export const safeNestedClosureOptions = {
  queryKey: ["thing", "safe-nested-closure"],
  queryFn: async ({ signal }: { signal: AbortSignal }) => {
    const run = async () => await fetch(url, { signal });
    return await run().then((response) => response.headers.get("etag"));
  },
};

// No sibling `queryKey` — not a recognized query-options object.
export const notAQueryOptionsObject = {
  queryFn: async () => await fetch(url),
};
