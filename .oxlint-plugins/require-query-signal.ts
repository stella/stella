// Require queryFn to thread TanStack Query's abort `signal` into every
// fetch()/API client api.* call it makes, directly or through same-file helpers.
//
// TanStack Query passes an AbortSignal to every queryFn via the first
// argument (`{ signal, ... }`). A queryFn that ignores it never cancels: a
// superseded call (route navigation, query-key change, a debounced refetch)
// keeps running, and its response can still resolve and land in the cache
// after a fresher call already won — the classic out-of-order-response race.
//
// Detection stays within the file. It resolves an identifier through stable
// same-file function declarations, const function initializers, and const
// aliases, for the queryFn itself and for every helper it calls by name. An
// imported helper and a nested closure (e.g. a `.then(...)` callback) stay
// opaque: give an imported one a `signal` parameter and thread it by hand.
// A same-file factory (`queryFn: load(id)`) is followed to the function it
// returns, and reported when that function is not visible.
// Flags a `queryFn` property when:
//   - It sits inside an object that also has a `queryKey` property (covers
//     `useQuery({...})`, `useInfiniteQuery({...})`, `queryOptions({...})`,
//     `infiniteQueryOptions({...})`, and factory functions that return one
//     of those), and
//   - Its value is an inline function or one statically resolved same-file
//     function that makes, itself or through same-file helpers, a
//     browser-global `fetch(...)` call or an API client `api.*` call chain
//     (`api.foo.bar.get(...)`, rooted at the named `api` import from
//     `@/lib/api`), and
//   - The query's signal does not reach that call. In a helper that was given
//     the signal, only a call whose options are written out without it counts,
//     another signal such as `AbortSignal.timeout(n)` included. A binding built
//     from the signal, such as `AbortSignal.any([signal, timeout])`, carries it.
//
// A read that starts paid work must finish instead, so its answer is kept: it
// says so with `finishPaidRead(read)` from `@/lib/ai-execution/paid-read`, which
// this rule accepts only around a function that sends an API client POST.
//
// Flags:
//   queryFn: async () => { return await fetch(url); }
//   queryFn: async () => { const r = await api.things.get(); return r.data; }
//   queryFn: async ({ pageParam }) => await api.things.get({ query: { pageParam } })
//   const fetchThing = async () => await fetch(url);
//   queryFn: fetchThing
//   queryFn: async () => await fetchThing()
//
// Allows:
//   queryFn: async ({ signal }) => await fetch(url, { signal })
//   queryFn: async ({ signal }) => await api.things.get({ fetch: { signal } })
//   queryFn: async ({ signal }) => await fetchThing(id, signal) // and it is used
//   queryFn: importedFetchThing       // queryFn imports are deliberately opaque
//   queryFn: mutableFetchThing        // mutable/reassigned queryFn bindings are opaque
//   queryFn: async (fetch) => await fetch(url) // local fetch is unrelated
//   queryFn: async (api) => await api.cache.get() // local api is unrelated
//   queryFn: async () => await loadFromWorker() // no direct fetch/api call
//   { queryFn: async () => await fetch(url) }   // no sibling `queryKey` —
//                                                // not a query-options object
//
// Escape hatch: `// SAFETY:` + `// oxlint-disable-next-line
// require-query-signal/require-query-signal` when the call genuinely cannot
// race (e.g. a one-shot dev-only probe).

import type { ESTree, Plugin, Ranged, Variable } from "@oxlint/plugins";

import { resolveApiClientReceiverRoot } from "./api-client-chain.ts";
import {
  FUNCTION_NODE_TYPES,
  getImportedName,
  getPropertyName,
  isAstNode,
  isIdentifier,
  isIdentifierReference,
  isImportedFrom,
  isStringLiteral,
  resolveLocalFunction,
  resolveVariable,
  stableInitializer,
  unwrapExpression,
} from "./utils.ts";
import type { AstNode, ScopeContext } from "./utils.ts";

const PAID_READ_MODULE = "apps/web/src/lib/ai-execution/paid-read";
const PAID_READ_NAMES: ReadonlySet<string> = new Set(["finishPaidRead"]);

type NetworkCall = {
  kind: NetworkKind;
  node: AstNode;
  owner: AstNode;
};

type IdentifierNode = ESTree.IdentifierReference;

type NetworkKind = "eden" | "fetch";

type HelperCall = {
  callee: IdentifierNode;
  node: AstNode;
  owner: AstNode;
};

const API_MODULE = "@/lib/api";
const GLOBAL_FETCH_HOSTS = new Set(["globalThis", "self", "window"]);

const isFunctionNode = (node) => FUNCTION_NODE_TYPES.has(node?.type);

const unwrapTS = (node) => {
  let current = node;
  while (
    current &&
    (current.type === "TSNonNullExpression" ||
      current.type === "TSAsExpression" ||
      current.type === "TSSatisfiesExpression" ||
      current.type === "TSInstantiationExpression")
  ) {
    current = current.expression;
  }
  return current;
};

// Climb `.parent` links until the nearest enclosing function is found. Used
// both to find the function that "owns" a fetch/api call (so calls inside a
// nested closure are not attributed to the outer queryFn) and to walk from
// that function back up to the `queryFn` property that defines it.
const nearestEnclosingFunction = (node) => {
  let current = node.parent;
  while (current) {
    if (isFunctionNode(current)) {
      return current;
    }
    current = current.parent;
  }
  return null;
};

const isQueryFnProperty = (property) => {
  if (
    property?.type !== "Property" ||
    getPropertyName(property.key) !== "queryFn"
  ) {
    return false;
  }
  const objectExpression = property.parent;
  if (objectExpression?.type !== "ObjectExpression") {
    return false;
  }
  return objectExpression.properties.some(
    (sibling) =>
      sibling?.type === "Property" &&
      getPropertyName(sibling.key) === "queryKey",
  );
};

// TanStack Query always invokes queryFn with one context argument; the
// signal is threaded by destructuring it from that first parameter.
const signalBindingName = (fn) => {
  const firstParam = fn.params?.at(0);
  if (firstParam?.type !== "ObjectPattern") {
    return null;
  }
  const signalProperty = firstParam.properties.find(
    (property) =>
      property?.type === "Property" &&
      getPropertyName(property.key) === "signal",
  );
  const value = unwrapTS(signalProperty?.value);
  if (value?.type === "Identifier") {
    return value.name;
  }
  if (value?.type === "AssignmentPattern") {
    const left = unwrapTS(value.left);
    return left?.type === "Identifier" ? left.name : null;
  }
  return null;
};

const isFetchCallee = (callee, isGlobalReference) => {
  const unwrapped = unwrapTS(callee);
  if (isIdentifier(unwrapped, "fetch")) {
    return isGlobalReference(unwrapped, "fetch");
  }
  if (unwrapped?.type !== "MemberExpression" || unwrapped.computed !== false) {
    return false;
  }
  if (!isIdentifier(unwrapped.property, "fetch")) {
    return false;
  }
  const object = unwrapTS(unwrapped.object);
  return (
    isIdentifier(object) &&
    GLOBAL_FETCH_HOSTS.has(object.name) &&
    isGlobalReference(object, object.name)
  );
};

// Resolve the identifier a member/call chain is rooted at, e.g.
// `api.foo({...}).bar.get` -> the `api` Identifier node.
const rootIdentifier = (node) => {
  const unwrapped = unwrapTS(node);
  if (!unwrapped || typeof unwrapped.type !== "string") {
    return null;
  }
  if (unwrapped.type === "Identifier") {
    return unwrapped;
  }
  if (unwrapped.type === "MemberExpression") {
    return rootIdentifier(unwrapped.object);
  }
  if (unwrapped.type === "CallExpression") {
    return rootIdentifier(unwrapped.callee);
  }
  return null;
};

// API client route chains call intermediate path-parameter segments as functions
// too (`api.workspaces({ workspaceId }).reports(...)`); only the trailing
// HTTP-verb call actually hits the network, so restrict to that to avoid
// double-reporting the same chain once per segment.
const HTTP_VERBS = new Set(["get", "post", "put", "patch", "delete", "head"]);

// The API client is always imported as `api` from `@/lib/api` (see
// AGENTS.md). A call chain rooted at that identifier and ending in an HTTP
// verb hits the network.
const isApiClientCallee = (callee, isApiClientRoot) => {
  const unwrapped = unwrapTS(callee);
  if (unwrapped?.type !== "MemberExpression" || unwrapped.computed !== false) {
    return false;
  }
  const propertyName = getPropertyName(unwrapped.property);
  if (propertyName === null || !HTTP_VERBS.has(propertyName)) {
    return false;
  }
  return isApiClientRoot(rootIdentifier(unwrapped.object));
};

/** Whether an expression reads an identifier that `matches` accepts. */
const readsIdentifier = (
  node: unknown,
  matches: (identifier: AstNode & { name: string }) => boolean,
): boolean => {
  const unwrapped = unwrapTS(node);
  if (!isAstNode(unwrapped)) {
    return false;
  }
  if (isIdentifier(unwrapped)) {
    return matches(unwrapped);
  }
  if (unwrapped.type === "MemberExpression" && !unwrapped.computed) {
    return readsIdentifier(unwrapped.object, matches);
  }
  if (unwrapped.type === "Property" && !unwrapped.computed) {
    return readsIdentifier(unwrapped.value, matches);
  }
  return Object.entries(unwrapped).some(([key, value]) => {
    if (key === "parent") {
      return false;
    }
    if (Array.isArray(value)) {
      return value.some((item) => readsIdentifier(item, matches));
    }
    return readsIdentifier(value, matches);
  });
};

/** Whether an expression reads the query's signal. */
type CarriesSignal = (node: unknown) => boolean;

/**
 * Reads of the names that hold the signal, directly or through a binding built
 * from one, such as `const bounded = AbortSignal.any([signal, timeout])`.
 */
const carriesAny =
  (context: ScopeContext, names: ReadonlySet<string>): CarriesSignal =>
  (node) => {
    const seen = new Set<Variable>();
    const matches = (identifier: AstNode & { name: string }): boolean => {
      if (names.has(identifier.name)) {
        return true;
      }
      const variable = isIdentifierReference(identifier)
        ? resolveVariable(context, identifier)
        : null;
      if (variable === null || seen.has(variable)) {
        return false;
      }
      seen.add(variable);
      return readsIdentifier(stableInitializer(variable), matches);
    };
    return readsIdentifier(node, matches);
  };

const getObjectPropertyValue = (node, name) => {
  const object = unwrapTS(node);
  if (object?.type !== "ObjectExpression") {
    return null;
  }
  const property = object.properties.find(
    (candidate) =>
      candidate?.type === "Property" && getPropertyName(candidate.key) === name,
  );
  return property?.value ?? null;
};

const callArguments = (node: unknown): unknown[] =>
  isAstNode(node) && Array.isArray(node.arguments) ? node.arguments : [];

/** Whether a request's own options visibly carry the signal. */
const callThreadsSignal = (
  { kind, node }: NetworkCall,
  carries: CarriesSignal,
): boolean => {
  const args = callArguments(node);
  if (kind === "fetch") {
    return carries(getObjectPropertyValue(args.at(1), "signal"));
  }
  return args.some((argument) =>
    carries(
      getObjectPropertyValue(
        getObjectPropertyValue(argument, "fetch"),
        "signal",
      ),
    ),
  );
};

const isInside = (node: AstNode, ancestor: AstNode): boolean => {
  let current: unknown = node.parent;
  while (isAstNode(current)) {
    if (current === ancestor) {
      return true;
    }
    current = current.parent;
  }
  return false;
};

/** Names a function's parameters bind, by parameter. */
const boundNames = (pattern: unknown): string[] => {
  const node = unwrapTS(pattern);
  switch (node?.type) {
    case "Identifier":
      return [node.name];
    case "AssignmentPattern":
      return boundNames(node.left);
    case "RestElement":
      return boundNames(node.argument);
    case "ArrayPattern":
      return node.elements.flatMap(boundNames);
    case "ObjectPattern":
      return node.properties.flatMap((property) =>
        boundNames(property.type === "Property" ? property.value : property),
      );
    default:
      return [];
  }
};

/** The name of a query context taken whole, which hands its signal on. */
const wholeContextNames = (queryFunction: AstNode): string[] => {
  const context: unknown = Array.isArray(queryFunction.params)
    ? unwrapTS(queryFunction.params.at(0))
    : undefined;
  return isIdentifier(context) ? [context.name] : [];
};

/** The names that hold the signal in a query function. */
const signalNames = (queryFunction: AstNode): string[] => {
  const bindingName = signalBindingName(queryFunction);
  return bindingName === null
    ? wholeContextNames(queryFunction)
    : [bindingName];
};

/** The helper's parameter names that carry the signal at this call. */
const signalNamesInHelper = (
  call: AstNode,
  helper,
  carries: CarriesSignal,
): Set<string> => {
  const carried = new Set<string>();
  for (const [index, argument] of callArguments(call).entries()) {
    if (!carries(argument)) {
      continue;
    }
    const last = helper.params.at(-1);
    const parameter =
      helper.params.at(index) ??
      (last?.type === "RestElement" ? last : undefined);
    const pattern = unwrapTS(
      parameter?.type === "AssignmentPattern" ? parameter.left : parameter,
    );
    const value = unwrapTS(argument);
    if (
      pattern?.type === "ObjectPattern" &&
      value?.type === "ObjectExpression" &&
      value.properties.every((property) => property.type === "Property")
    ) {
      // Both sides name their properties, so only the signal's own one counts.
      for (const property of pattern.properties) {
        const passed =
          property.type === "Property"
            ? getObjectPropertyValue(value, getPropertyName(property.key))
            : value;
        if (carries(passed)) {
          for (const name of boundNames(
            property.type === "Property" ? property.value : property,
          )) {
            carried.add(name);
          }
        }
      }
      continue;
    }
    for (const name of boundNames(pattern)) {
      carried.add(name);
    }
  }
  return carried;
};

/** Whether an options argument is written out, so a missing signal shows. */
const isVisibleObject = (node: unknown): boolean => {
  const object = unwrapTS(node);
  return (
    object?.type === "ObjectExpression" &&
    object.properties.every((property) => property.type === "Property")
  );
};

/** Whether a request in a helper that was given the signal leaves it out. */
const visiblyDropsSignal = (
  request: NetworkCall,
  carries: CarriesSignal,
): boolean => {
  if (callThreadsSignal(request, carries)) {
    return false;
  }
  const args = callArguments(request.node);
  if (request.kind === "fetch") {
    const init = args.at(1);
    // A `Request` built elsewhere may carry the signal itself. Options written
    // out here do not, whatever other signal they name.
    return init === undefined ? !carries(args.at(0)) : isVisibleObject(init);
  }
  return args.every((argument) => {
    if (!isVisibleObject(argument)) {
      // `post(body)` keeps its request options in the next argument.
      return !carries(argument);
    }
    const options = getObjectPropertyValue(argument, "fetch");
    return options === null || isVisibleObject(options);
  });
};

/** What a function returns: its expression body or its closing `return`. */
const returnedValue = (fn: AstNode): unknown => {
  const { body } = fn;
  if (!isAstNode(body) || body.type !== "BlockStatement") {
    return body;
  }
  const last: unknown = Array.isArray(body.body) ? body.body.at(-1) : undefined;
  return isAstNode(last) && last.type === "ReturnStatement"
    ? last.argument
    : null;
};

/** Whether a request can start work the server charges for. */
const isPost = ({ kind, node }: NetworkCall): boolean => {
  const callee =
    kind === "eden" && isAstNode(node) ? unwrapTS(node.callee) : null;
  return (
    callee?.type === "MemberExpression" &&
    getPropertyName(callee.property) === "post"
  );
};

export default {
  meta: { name: "require-query-signal" },
  rules: {
    "require-query-signal": {
      meta: {
        type: "problem",
        messages: {
          missingQuerySignal:
            "This request runs in a queryFn without TanStack Query's abort " +
            "signal: destructure `signal` from the queryFn argument, hand it " +
            "to any helper in between, and pass it to the request " +
            "(`fetch(url, { signal })` or the API client's " +
            "`{ fetch: { signal } }`), or a superseded call can still resolve " +
            "and apply stale data after a newer one wins. A read that starts " +
            "paid work and must finish uses `finishPaidRead` from " +
            "`@/lib/ai-execution/paid-read` as its queryFn.",
          unpaidRead:
            "`finishPaidRead` is only for a read that starts paid work on the " +
            "server, and no API client `post` runs in this one. Pass the " +
            "query's signal to the request instead, or declare the function " +
            "that sends the POST in this file.",
          opaqueFactory:
            "This call builds the queryFn, and the function it returns is not " +
            "visible here, so nothing shows that its requests take the " +
            "query's signal. Return the function directly from the factory, " +
            "or write the queryFn inline and hand the signal on.",
        },
      },
      createOnce(context) {
        const networkCalls = new Array<NetworkCall>();
        const helperCalls = new Array<HelperCall>();
        const queryFnValues = new Array<unknown>();

        const isGlobalReference = (node: unknown, name: string): boolean => {
          if (!isIdentifierReference(node) || node.name !== name) {
            return false;
          }
          const variable = resolveVariable(context, node);
          return variable === null || variable.defs.length === 0;
        };

        const isApiClientRoot = (node: unknown): boolean => {
          const root = resolveApiClientReceiverRoot(context, node);
          if (root === null) {
            return false;
          }
          const variable = resolveVariable(context, root);
          if (variable?.defs.length !== 1) {
            return false;
          }
          const definition = variable.defs.at(0);
          return (
            definition?.type === "ImportBinding" &&
            isAstNode(definition.node) &&
            getImportedName(definition.node) === "api" &&
            isAstNode(definition.parent) &&
            definition.parent.type === "ImportDeclaration" &&
            isStringLiteral(definition.parent.source) &&
            definition.parent.source.value === API_MODULE
          );
        };

        const networkKind = (callee: unknown): NetworkKind | null => {
          if (isFetchCallee(callee, isGlobalReference)) {
            return "fetch";
          }
          return isApiClientCallee(callee, isApiClientRoot) ? "eden" : null;
        };

        /** What `finishPaidRead(read)` wraps, or null for any other value. */
        const paidRead = (value: AstNode): unknown =>
          value.type === "CallExpression" &&
          isImportedFrom({
            context,
            node: value.callee,
            modules: [PAID_READ_MODULE],
            names: PAID_READ_NAMES,
          })
            ? callArguments(value).at(0)
            : null;

        /** Whether a function, or a same-file helper it runs, sends a POST. */
        const sendsPost = (
          owner: AstNode,
          path: ReadonlySet<AstNode> = new Set([owner]),
        ): boolean =>
          networkCalls.some(
            (request) =>
              isPost(request) &&
              (request.owner === owner || isInside(request.node, owner)),
          ) ||
          helperCalls.some((call) => {
            if (call.owner !== owner && !isInside(call.node, owner)) {
              return false;
            }
            const helper = resolveLocalFunction(context, call.callee);
            return (
              helper !== null &&
              !path.has(helper) &&
              sendsPost(helper, new Set([...path, helper]))
            );
          });

        return {
          before() {
            networkCalls.length = 0;
            helperCalls.length = 0;
            queryFnValues.length = 0;
            return context.sourceCode.text.includes("queryFn");
          },
          Property(node) {
            if (isQueryFnProperty(node)) {
              queryFnValues.push(node.value);
            }
          },
          CallExpression(node) {
            const kind = networkKind(node.callee);
            const callee = unwrapTS(node.callee);
            if (kind === null && !isIdentifierReference(callee)) {
              return;
            }
            const owner = nearestEnclosingFunction(node);
            if (!isAstNode(owner) || !isAstNode(node)) {
              return;
            }
            if (kind !== null) {
              networkCalls.push({ kind, node, owner });
            } else if (isIdentifierReference(callee)) {
              helperCalls.push({ callee, node, owner });
            }
          },
          "Program:exit"() {
            const reported = new Set<Ranged>();
            const report = (node: Ranged) => {
              if (!reported.has(node)) {
                reported.add(node);
                context.report({ node, messageId: "missingQuerySignal" });
              }
            };

            const checkHelpers = (
              owner: AstNode,
              names: ReadonlySet<string>,
              path: ReadonlySet<AstNode>,
            ) => {
              for (const call of helperCalls) {
                if (call.owner !== owner) {
                  continue;
                }
                const helper = resolveLocalFunction(context, call.callee);
                if (helper === null || path.has(helper)) {
                  continue;
                }
                // A helper declared inside its caller also reads the signal
                // from the enclosing scope.
                const carried = signalNamesInHelper(
                  call.node,
                  helper,
                  carriesAny(context, names),
                );
                if (isInside(helper, owner)) {
                  for (const name of names) {
                    carried.add(name);
                  }
                }
                for (const request of networkCalls) {
                  if (
                    request.owner === helper &&
                    (carried.size === 0 ||
                      visiblyDropsSignal(request, carriesAny(context, carried)))
                  ) {
                    report(request.node);
                  }
                }
                checkHelpers(helper, carried, new Set([...path, helper]));
              }
            };

            const checkQueryFunction = (value: unknown) => {
              const node = unwrapExpression(value);
              if (node === null) {
                return;
              }
              if (node.type === "ConditionalExpression") {
                checkQueryFunction(node.consequent);
                checkQueryFunction(node.alternate);
                return;
              }
              const paid = paidRead(node);
              if (paid !== null) {
                const read = resolveLocalFunction(context, paid);
                if (read === null || !sendsPost(read)) {
                  context.report({ node, messageId: "unpaidRead" });
                }
                return;
              }
              const factory =
                node.type === "CallExpression"
                  ? resolveLocalFunction(context, node.callee)
                  : null;
              const queryFunction = resolveLocalFunction(
                context,
                factory === null ? node : returnedValue(factory),
              );
              if (queryFunction === null) {
                if (factory !== null) {
                  context.report({ node, messageId: "opaqueFactory" });
                }
                return;
              }
              const names = new Set(signalNames(queryFunction));
              const carries = carriesAny(context, names);
              for (const request of networkCalls) {
                if (
                  request.owner === queryFunction &&
                  !callThreadsSignal(request, carries)
                ) {
                  report(request.node);
                }
              }
              checkHelpers(queryFunction, names, new Set([queryFunction]));
            };

            for (const value of queryFnValues) {
              checkQueryFunction(value);
            }
          },
        };
      },
    },
  },
} satisfies Plugin;
