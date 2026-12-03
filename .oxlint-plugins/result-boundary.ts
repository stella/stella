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
//   const failure = read.error; failure instanceof NotFoundError;
//   const { error } = read; NotFoundError.is(error);
//   (await Result.tryPromise(load)).error instanceof NotFoundError;
//
// Allowed:
//   read.error instanceof UnhandledException ? read.error.cause : read.error;
//   UnhandledException.is(read.error); // under any local import name
//   Object.is(read.error, expected); // identity, not a type test
//   const mapped = await Result.tryPromise({ try: load, catch: toLoadError });
//   mapped.error instanceof LoadError;
//   const options = { try: load, ["catch"]: toLoadError };
//   (await Result.tryPromise(options)).error ... // options resolve to a mapper
//
// Not covered: a type test performed inside a helper the error is passed to,
// a switch or comparison on the error's `name` or `_tag`, a `catch` mapper
// that returns the wrapper itself, and a result or options binding written
// more than once or reached through a parameter.

import { type Context, eslintCompatPlugin, type Scope } from "@oxlint/plugins";

import type { AstNode, ImportedFromOptions, ScopeContext } from "./utils.ts";
import {
  getPropertyName,
  isAstNode,
  isIdentifier,
  isIdentifierReference,
  isImportedFrom,
  isStringLiteral,
  isUnshadowedGlobalIdentifier,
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
const WRAPPER_NAMES: ReadonlySet<string> = new Set(["UnhandledException"]);

// `catch` and `"catch"`, plain or computed (`["catch"]`); a computed key whose
// value is not a literal is not known to be the mapper.
const isCatchKey = (property: AstNode): boolean =>
  (property.computed === true
    ? isStringLiteral(property.key) && property.key.value
    : getPropertyName(property.key)) === "catch";

const isCatchMapperObject = (node: unknown): boolean =>
  isAstNode(node) &&
  node.type === "ObjectExpression" &&
  Array.isArray(node.properties) &&
  node.properties.some(
    (property: unknown) =>
      isAstNode(property) &&
      property.type === "Property" &&
      isCatchKey(property),
  );

// The single declarator that gives `identifier` its only value, or null when
// the binding is a parameter, an import, or written more than once.
const singleDeclarator = (
  context: ScopeContext,
  identifier: unknown,
): { node: AstNode; name: unknown } | null => {
  if (!isIdentifierReference(identifier)) {
    return null;
  }
  const variable = resolveVariable(context, identifier);
  const definition = variable?.defs.length === 1 ? variable.defs.at(0) : null;
  if (
    variable === null ||
    definition?.type !== "Variable" ||
    !isAstNode(definition.node) ||
    definition.node.type !== "VariableDeclarator" ||
    variable.references.filter((reference) => reference.isWrite()).length > 1
  ) {
    return null;
  }
  return { node: definition.node, name: definition.name };
};

// `{ try, catch }` written inline, or an options binding whose only value is
// such an object literal.
const hasCatchMapper = (context: ScopeContext, argument: unknown): boolean => {
  const node = unwrapExpression(argument);
  if (isCatchMapperObject(node)) {
    return true;
  }
  const declarator = singleDeclarator(context, node);
  return (
    declarator !== null &&
    isAstNode(declarator.node.id) &&
    declarator.node.id.type === "Identifier" &&
    isCatchMapperObject(unwrapExpression(declarator.node.init))
  );
};

// `Result.tryPromise(fn)` / `Result.try(fn)` from better-result, awaited or
// not, whose failure is an `UnhandledException` because no `catch` maps it.
const isUnmappedTryCall = (
  context: ImportedFromOptions["context"] & ScopeContext,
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
    !hasCatchMapper(context, call.arguments.at(0))
  );
};

// Whether a binding holds an unmapped try result: `const read = await
// Result.tryPromise(load)`.
const isUnmappedTryBinding = (
  context: ImportedFromOptions["context"] & ScopeContext,
  identifier: unknown,
): boolean => {
  const declarator = singleDeclarator(context, identifier);
  return (
    declarator !== null &&
    isAstNode(declarator.node.id) &&
    declarator.node.id.type === "Identifier" &&
    isUnmappedTryCall(context, declarator.node.init)
  );
};

// `read.error`, `read?.error`, `read["error"]` on an unmapped try binding,
// or `(await Result.tryPromise(load)).error` on the call itself.
const isWrappedErrorMember = (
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
  const source = unwrapExpression(member.object);
  return (
    isUnmappedTryCall(context, source) || isUnmappedTryBinding(context, source)
  );
};

// `const { error } = read` or `const { error: failure } = await
// Result.tryPromise(load)`: the binding is the `error` property of an
// unmapped try result.
const isDestructuredWrappedError = (
  context: ImportedFromOptions["context"] & ScopeContext,
  declarator: { node: AstNode; name: unknown },
): boolean => {
  const pattern = declarator.node.id;
  if (
    !isAstNode(pattern) ||
    pattern.type !== "ObjectPattern" ||
    !Array.isArray(pattern.properties)
  ) {
    return false;
  }
  const property = pattern.properties.find(
    (candidate: unknown) =>
      isAstNode(candidate) &&
      candidate.type === "Property" &&
      candidate.computed !== true &&
      unwrapExpression(candidate.value) === declarator.name,
  );
  if (!isAstNode(property) || getPropertyName(property.key) !== "error") {
    return false;
  }
  const source = unwrapExpression(declarator.node.init);
  return (
    isUnmappedTryCall(context, source) || isUnmappedTryBinding(context, source)
  );
};

// Whether `node` is the error of an unmapped try result: read directly from
// the result, through a `const` alias of that read, or destructured from it,
// in the same scope chain.
const isWrappedRejectionRead = (
  context: ImportedFromOptions["context"] & ScopeContext,
  node: unknown,
): boolean => {
  const expression = unwrapExpression(node);
  if (isWrappedErrorMember(context, expression)) {
    return true;
  }
  const declarator = singleDeclarator(context, expression);
  if (declarator === null) {
    return false;
  }
  if (
    isAstNode(declarator.node.id) &&
    declarator.node.id.type === "Identifier"
  ) {
    return isWrappedErrorMember(context, declarator.node.init);
  }
  return isDestructuredWrappedError(context, declarator);
};

// `UnhandledException` imported from better-result, under any local name.
const isWrapperClass = (
  context: ImportedFromOptions["context"],
  node: unknown,
): boolean =>
  isImportedFrom({
    context,
    node: unwrapExpression(node),
    modules: ["better-result"],
    names: WRAPPER_NAMES,
  });

// `Object.is(a, b)` compares identity; it is not a type test.
const isGlobalObjectIs = (context: Context, callee: AstNode): boolean =>
  isIdentifier(unwrapExpression(callee.object), "Object") &&
  isUnshadowedGlobalIdentifier(context, unwrapExpression(callee.object));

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
              isWrapperClass(context, node.right) ||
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
              isWrapperClass(context, callee.object) ||
              isGlobalObjectIs(context, callee) ||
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
