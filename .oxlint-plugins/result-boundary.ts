// The better-result boundary: ban `throw` and `try/catch` outside the boundary
// modules listed in scripts/result-boundary-globs.ts.
//
// AGENTS.md mandates better-result for typed error handling: production code
// returns `Result.err(...)` instead of throwing, reserves `panic()` for
// impossible internal invariants, and wraps a failable call with
// `Result.tryPromise({ try, catch })` or `Result.try(...)` instead of catching
// locally. Both rules share one scope in oxlint.config.ts (the enrolled
// directories minus the boundary carve-out), so they live in one plugin.
//
// `no-throw-outside-boundary` flags every `ThrowStatement` except a re-throw of
// the enclosing `catch` binding and a defensive `throw panic(...)` wrapper
// (`panic()` already never returns and is normally called as a statement).
//
// Flagged:
//   throw new SomeTaggedError("message");
//   throw toAPIError(cause);
//   throw redirect("/login");
//   try {
//     ...
//   } catch (cause) {
//     throw new WrapError(cause); // wraps, so it is not a re-throw
//   }
//
// Allowed:
//   try {
//     ...
//   } catch (err) {
//     throw err; // re-throw of the catch binding
//   }
//   panic("invariant violated");
//   return panic("unreachable");
//   throw panic("defensive throw wrapper");
//
// `no-try-catch-outside-boundary` flags a `try` statement with a `catch`
// clause. `try/finally` without `catch` is unaffected: it is used for cleanup,
// not for swallowing or translating errors.
//
// Flagged:
//   try {
//     return await riskyCall();
//   } catch (cause) {
//     return fallback;
//   }
//
// Allowed:
//   try {
//     return await riskyCall();
//   } finally {
//     cleanup();
//   }
//   await Result.tryPromise({
//     try: () => riskyCall(),
//     catch: (cause) => mapError(cause),
//   });
//
// `no-rejected-result-error` flags `Promise.reject(<value>.error)`: a rejection
// built from a Result's error is a throw by another name. A TanStack query or
// mutation function unwraps the Result with `readQueryResult` (a boundary
// module); other code returns the Result. A rejection built from a call, such
// as `Promise.reject(toClientError(result.error))`, is not matched.
//
// Flagged:
//   await Promise.reject(result.error);
//   return ok ? value : await Promise.reject(result?.error);
//
// Allowed:
//   return readQueryResult(result);
//   return result;
//
// `no-wrapped-rejection-type-test` flags a type test applied directly to the
// error of a `Result.tryPromise(fn)` or `Result.try(fn)` result built without
// a `{ try, catch }` mapper. Such an error is always an `UnhandledException`
// carrying the rejection as its `cause`, so `instanceof SomeError` or
// `SomeError.is(...)` on it never matches; test the unwrapped cause instead.
//
// Flagged:
//   const read = await Result.tryPromise(load);
//   if (read.isErr() && read.error instanceof NotFoundError) { ... }
//   if (Result.isError(read) && NotFoundError.is(read.error)) { ... }
//
// Allowed:
//   read.error instanceof UnhandledException ? read.error.cause : read.error;
//   UnhandledException.is(read.error);
//   const mapped = await Result.tryPromise({ try: load, catch: toLoadError });
//   mapped.error instanceof LoadError;

import { eslintCompatPlugin, type Scope } from "@oxlint/plugins";

import type { AstNode, ImportedFromOptions, ScopeContext } from "./utils.ts";
import {
  getPropertyName,
  isAstNode,
  isIdentifier,
  isIdentifierReference,
  isImportedFrom,
  memberPropertyName,
  resolveVariable,
  unwrapExpression,
} from "./utils.ts";

const PANIC_NAMES: ReadonlySet<string> = new Set(["panic"]);

// `panic(...)` imported from better-result, under any local name.
const isPanicCall = (
  context: ImportedFromOptions["context"],
  node: unknown,
): boolean =>
  isAstNode(node) &&
  node.type === "CallExpression" &&
  isImportedFrom({
    context,
    node: node.callee,
    modules: ["better-result"],
    names: PANIC_NAMES,
  });

// A synchronous re-throw of the binding declared by the enclosing `catch`
// clause. A captured catch value thrown by a callback is a new async failure,
// and a shadowing local is a different value, so neither counts.
const isRethrowOfCatchBinding = (
  context: ScopeContext,
  argument: unknown,
): boolean => {
  if (!isIdentifierReference(argument)) {
    return false;
  }
  const variable = resolveVariable(context, argument);
  if (
    variable?.defs.length !== 1 ||
    variable.defs.at(0)?.type !== "CatchClause"
  ) {
    return false;
  }
  let current: Scope | null = context.sourceCode.getScope(argument);
  while (current !== null && current !== variable.scope) {
    if (current.type === "function" || current.type === "catch") {
      return false;
    }
    current = current.upper;
  }
  return current === variable.scope;
};

const isMemberNamed = (node: unknown, name: string): node is AstNode =>
  isAstNode(node) &&
  node.type === "MemberExpression" &&
  memberPropertyName(node) === name;

const isPromiseReject = (callee: unknown): boolean =>
  isMemberNamed(callee, "reject") && isIdentifier(callee.object, "Promise");

// `result.error`, `result?.error` or `result["error"]`.
const isErrorRead = (node: unknown): boolean =>
  isMemberNamed(
    isAstNode(node) && node.type === "ChainExpression" ? node.expression : node,
    "error",
  );

const RESULT_NAMES: ReadonlySet<string> = new Set(["Result"]);
const WRAPPING_TRY_METHODS: ReadonlySet<string> = new Set([
  "try",
  "tryPromise",
]);
const WRAPPER_NAME = "UnhandledException";

const hasCatchMapper = (argument: unknown): boolean =>
  isAstNode(argument) &&
  argument.type === "ObjectExpression" &&
  Array.isArray(argument.properties) &&
  argument.properties.some(
    (property: unknown) =>
      isAstNode(property) &&
      property.type === "Property" &&
      property.computed !== true &&
      getPropertyName(property.key) === "catch",
  );

// `Result.tryPromise(fn)` / `Result.try(fn)` from better-result, awaited or
// not, whose failure is an `UnhandledException` because no `catch` maps it.
const isUnmappedTryCall = (
  context: ImportedFromOptions["context"],
  node: unknown,
): boolean => {
  let call = unwrapExpression(node);
  if (call?.type === "AwaitExpression") {
    call = unwrapExpression(call.argument);
  }
  if (call?.type !== "CallExpression" || !Array.isArray(call.arguments)) {
    return false;
  }
  const callee = unwrapExpression(call.callee);
  const method = memberPropertyName(callee);
  return (
    callee?.type === "MemberExpression" &&
    method !== null &&
    WRAPPING_TRY_METHODS.has(method) &&
    isImportedFrom({
      context,
      node: callee.object,
      modules: ["better-result"],
      names: RESULT_NAMES,
    }) &&
    !hasCatchMapper(call.arguments.at(0))
  );
};

// Whether `node` reads `.error` from a binding whose only value is an
// unmapped try result: `read.error`, `read?.error`, `read["error"]`.
const isWrappedRejectionRead = (
  context: ImportedFromOptions["context"] & ScopeContext,
  node: unknown,
): boolean => {
  const member = unwrapExpression(node);
  if (
    member?.type !== "MemberExpression" ||
    memberPropertyName(member) !== "error"
  ) {
    return false;
  }
  const object = unwrapExpression(member.object);
  if (!isIdentifierReference(object)) {
    return false;
  }
  const variable = resolveVariable(context, object);
  const definition = variable?.defs.length === 1 ? variable.defs.at(0) : null;
  if (
    variable === null ||
    variable === undefined ||
    definition?.type !== "Variable" ||
    !isAstNode(definition.node) ||
    definition.node.type !== "VariableDeclarator"
  ) {
    return false;
  }
  const writes = variable.references.filter((reference) => reference.isWrite());
  return writes.length <= 1 && isUnmappedTryCall(context, definition.node.init);
};

const isWrapperName = (node: unknown): boolean =>
  isIdentifier(unwrapExpression(node), WRAPPER_NAME);

export default eslintCompatPlugin({
  meta: { name: "result-boundary" },
  rules: {
    "no-throw-outside-boundary": {
      meta: {
        type: "problem",
        messages: {
          noThrowOutsideBoundary:
            "Return `Result.err(new SomeTaggedError(...))` (better-result) " +
            "instead of throwing; `panic()` for impossible states; " +
            "re-throw only inside `catch`. Throwing is reserved for " +
            "boundary modules listed in scripts/result-boundary-globs.ts.",
        },
      },
      createOnce(context) {
        return {
          ThrowStatement(node: unknown) {
            if (!isAstNode(node)) {
              return;
            }
            const argument = node.argument;
            if (
              isPanicCall(context, argument) ||
              isRethrowOfCatchBinding(context, argument)
            ) {
              return;
            }
            context.report({ node, messageId: "noThrowOutsideBoundary" });
          },
        };
      },
    },
    "no-rejected-result-error": {
      meta: {
        type: "problem",
        messages: {
          noRejectedResultError:
            "Unwrap the Result with `readQueryResult(result)` " +
            "(apps/web/src/lib/errors/query-result.ts) in a TanStack query " +
            "or mutation function, or return the Result; rejecting with " +
            "`result.error` throws outside the better-result boundary.",
        },
      },
      createOnce(context) {
        return {
          CallExpression(node: unknown) {
            if (
              !isAstNode(node) ||
              !isPromiseReject(node.callee) ||
              !Array.isArray(node.arguments) ||
              !isErrorRead(node.arguments.at(0))
            ) {
              return;
            }
            context.report({ node, messageId: "noRejectedResultError" });
          },
        };
      },
    },
    "no-wrapped-rejection-type-test": {
      meta: {
        type: "problem",
        messages: {
          noWrappedRejectionTypeTest:
            "This error is the `UnhandledException` that " +
            "`Result.tryPromise(fn)` / `Result.try(fn)` wraps every " +
            "rejection in, so a type test on it never matches. Test " +
            "`rejectionCause(error)` from `@stll/errors/rejection-cause`, " +
            "or map the failure with `{ try, catch }`.",
        },
      },
      createOnce(context) {
        return {
          BinaryExpression(node: unknown) {
            if (
              !isAstNode(node) ||
              node.operator !== "instanceof" ||
              isWrapperName(node.right) ||
              !isWrappedRejectionRead(context, node.left)
            ) {
              return;
            }
            context.report({ node, messageId: "noWrappedRejectionTypeTest" });
          },
          CallExpression(node: unknown) {
            if (!isAstNode(node) || !Array.isArray(node.arguments)) {
              return;
            }
            const callee = unwrapExpression(node.callee);
            if (
              callee?.type !== "MemberExpression" ||
              memberPropertyName(callee) !== "is" ||
              isWrapperName(callee.object) ||
              !isWrappedRejectionRead(context, node.arguments.at(0))
            ) {
              return;
            }
            context.report({ node, messageId: "noWrappedRejectionTypeTest" });
          },
        };
      },
    },
    "no-try-catch-outside-boundary": {
      meta: {
        type: "problem",
        messages: {
          noTryCatchOutsideBoundary:
            "Wrap the failable call with `Result.tryPromise({ try, catch })` " +
            "or `Result.try(...)` and propagate the `Result`; `try/catch` " +
            "is reserved for boundary modules listed in " +
            "scripts/result-boundary-globs.ts.",
        },
      },
      createOnce(context) {
        return {
          TryStatement(node: unknown) {
            if (
              !isAstNode(node) ||
              node.handler === null ||
              node.handler === undefined
            ) {
              return;
            }
            context.report({ node, messageId: "noTryCatchOutsideBoundary" });
          },
        };
      },
    },
  },
});
