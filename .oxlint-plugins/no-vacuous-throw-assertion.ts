import type { Context, ESTree, Plugin, Variable } from "@oxlint/plugins";

import {
  getPropertyName,
  isAstNode,
  isCallTo,
  isIdentifier,
  isIdentifierReference,
  isUnshadowedGlobalIdentifier,
  resolveVariable,
  stableInitializer,
  unwrapExpression,
} from "./utils.ts";
import type { AstNode, ScopeContext } from "./utils.ts";

// Require throw assertions to name the error they expect.
//
// `expect(() => parse(bad)).toThrow()` passes for ANY thrown value. A test
// written to pin "rejects an identifier containing a quote" keeps passing once
// the function starts throwing a NOT NULL violation, a TypeError from a renamed
// field, or an import-time failure: the assertion cannot tell those apart from
// the error it was written for. The test then reports on the presence of a
// throw rather than on the contract, and silently stops guarding the behavior
// it was added for.
//
// Flagged: `.toThrow()` and `.toThrowError()` with no argument, on a chain
// rooted at `expect(...)`, including the `.rejects` and `.resolves` forms, and
// the same matchers given the base class `Error`, which every error is.
//
// Also flagged: an error captured with `rejectionOf` whose only assertion is
// that it exists (`toBeDefined`, `toBeTruthy`, `not.toBeNull`,
// `not.toBeUndefined`, `not.toBeFalsy`, `toBeInstanceOf(Error)`), read directly
// or through one variable that is never reassigned. Beside another use of that
// variable it is a narrowing step and stays valid.
//
// Accepted: any other argument (message substring, regex, error class, error
// instance, object carrying `message`), because each of them discriminates
// between errors. `.not.toThrow()` is accepted and takes no argument by design:
// it asserts the absence of every error, so there is nothing to name.
//
// Boundary: this is a syntax check on the assertion shape. It cannot prove the
// supplied matcher is specific enough (`.toThrow("")` still matches
// everything), only that the call site made a choice. An error taken out of a
// destructured `Promise.all`, put into a variable assigned later, or captured
// with a hand-written `.catch` is not followed.

const THROW_MATCHERS = new Set(["toThrow", "toThrowError"]);
const PRESENCE_MATCHERS = new Set(["toBeDefined", "toBeTruthy"]);
const ABSENCE_MATCHERS = new Set(["toBeNull", "toBeUndefined", "toBeFalsy"]);
const INSTANCE_MATCHER = "toBeInstanceOf";
const NEGATION_PROPERTY = "not";
const EXPECT_CALLEE = "expect";
const REJECTION_CALLEE = "rejectionOf";
const BASE_ERROR = "Error";

const staticPropertyName = (node: unknown): string | null => {
  if (!isAstNode(node) || node.type !== "MemberExpression") {
    return null;
  }
  if (node.computed !== false) {
    return null;
  }
  return getPropertyName(node.property);
};

type ChainShape = {
  negated: boolean;
  rootedAtExpect: boolean;
  asyncCallback: boolean;
  subject: unknown;
};

// Walk the member chain beneath the matcher. `expect(x).rejects.toThrow` has
// `.rejects` under the matcher and the `expect(x)` call at the root.
const describeChain = (start: unknown): ChainShape => {
  let current = start;
  let negated = false;

  while (isAstNode(current) && current.type === "MemberExpression") {
    if (staticPropertyName(current) === NEGATION_PROPERTY) {
      negated = true;
    }
    current = current.object;
  }

  const rootedAtExpect = isCallTo(current, EXPECT_CALLEE);
  const argument =
    isAstNode(current) && Array.isArray(current.arguments)
      ? current.arguments.at(0)
      : undefined;
  const asyncCallback =
    isAstNode(argument) &&
    (argument.type === "ArrowFunctionExpression" ||
      argument.type === "FunctionExpression") &&
    argument.async === true;
  return { negated, rootedAtExpect, asyncCallback, subject: argument };
};

const isBaseErrorClass = (context: Context, node: unknown): boolean => {
  const value = unwrapExpression(node);
  return (
    isIdentifier(value, BASE_ERROR) &&
    isUnshadowedGlobalIdentifier(context, value)
  );
};

type AnyErrorCheck = { matcher: string; negated: boolean; argument: unknown };

// Whether `expect(...).<matcher>` holds for every error there is.
const holdsForAnyError = (
  context: Context,
  { matcher, negated, argument }: AnyErrorCheck,
): boolean => {
  if (negated) {
    return ABSENCE_MATCHERS.has(matcher);
  }
  return (
    PRESENCE_MATCHERS.has(matcher) ||
    (matcher === INSTANCE_MATCHER && isBaseErrorClass(context, argument))
  );
};

const withoutAwait = (node: unknown): AstNode | null => {
  const value = unwrapExpression(node);
  return value?.type === "AwaitExpression"
    ? unwrapExpression(value.argument)
    : value;
};

type RejectionSubject =
  { type: "direct" } | { type: "bound"; variable: Variable };

const rejectionSubject = (
  context: ScopeContext,
  node: unknown,
): RejectionSubject | null => {
  const value = withoutAwait(node);
  if (isCallTo(value, REJECTION_CALLEE)) {
    return { type: "direct" };
  }
  if (!isIdentifierReference(value)) {
    return null;
  }
  const variable = resolveVariable(context, value);
  const declaration = variable?.defs.at(0)?.node;
  if (
    variable === null ||
    // `const { code } = await rejectionOf(...)` holds a part of the error.
    !isAstNode(declaration) ||
    !isIdentifier(declaration.id) ||
    !isCallTo(withoutAwait(stableInitializer(variable)), REJECTION_CALLEE)
  ) {
    return null;
  }
  return { type: "bound", variable };
};

type PresenceCheck = { node: ESTree.CallExpression; matcher: string };

export default {
  meta: { name: "no-vacuous-throw-assertion" },
  rules: {
    "no-vacuous-throw-assertion": {
      meta: {
        type: "problem",
        messages: {
          vacuousThrow:
            "`{{matcher}}()` with no argument passes for any thrown value, " +
            "so it stops guarding the failure it was written for. Name the " +
            "expected error: a message substring, a regex, an error class, " +
            "or an object with `message`.",
          baseErrorThrow:
            "`{{matcher}}(Error)` passes for any error, so it stops guarding " +
            "the failure it was written for. Name the expected error: a " +
            "message substring, a regex, a specific error class, or an " +
            "object with `message`.",
          vacuousRejection:
            "`{{matcher}}` passes for any rejection, so it stops guarding " +
            "the refusal it was written for. Name the reason: " +
            '`toMatchObject({ message: "..." })`, a status, a code, a ' +
            "specific error class, or `toBe(error)` for a planted one.",
          asyncThrow:
            "An async callback turns a synchronous throw into a rejected " +
            "promise. Use a synchronous callback for `{{matcher}}`, or " +
            "capture the rejection with `rejectionOf`.",
        },
      },
      createOnce(context) {
        // Presence checks on one captured rejection, by its variable. Reported
        // at the end of the file unless something else reads the variable.
        const presenceChecks = new Map<Variable, PresenceCheck[]>();
        return {
          before() {
            presenceChecks.clear();
          },
          "Program:exit"() {
            for (const [variable, checks] of presenceChecks) {
              const reads = variable.references.filter(
                (reference) => !reference.isWrite(),
              );
              if (reads.length > checks.length) {
                continue;
              }
              for (const { node, matcher } of checks) {
                context.report({
                  node,
                  messageId: "vacuousRejection",
                  data: { matcher },
                });
              }
            }
          },
          CallExpression(node) {
            const matcher = staticPropertyName(node.callee);
            if (matcher === null || !isAstNode(node.callee)) {
              return;
            }
            const { negated, rootedAtExpect, asyncCallback, subject } =
              describeChain(node.callee.object);
            if (!rootedAtExpect) {
              return;
            }
            const argument = node.arguments.at(0);
            if (holdsForAnyError(context, { matcher, negated, argument })) {
              const rejection = rejectionSubject(context, subject);
              const written = negated
                ? `${NEGATION_PROPERTY}.${matcher}`
                : matcher;
              if (rejection?.type === "direct") {
                context.report({
                  node,
                  messageId: "vacuousRejection",
                  data: { matcher: written },
                });
              }
              if (rejection?.type === "bound") {
                const checks = presenceChecks.get(rejection.variable) ?? [];
                checks.push({ node, matcher: written });
                presenceChecks.set(rejection.variable, checks);
              }
              return;
            }
            if (!THROW_MATCHERS.has(matcher)) {
              return;
            }
            if (asyncCallback) {
              context.report({
                node,
                messageId: "asyncThrow",
                data: { matcher },
              });
              return;
            }
            if (negated) {
              return;
            }
            if (node.arguments.length > 0) {
              if (isBaseErrorClass(context, argument)) {
                context.report({
                  node,
                  messageId: "baseErrorThrow",
                  data: { matcher },
                });
              }
              return;
            }
            context.report({
              node,
              messageId: "vacuousThrow",
              data: { matcher },
            });
          },
        };
      },
    },
  },
} satisfies Plugin;
