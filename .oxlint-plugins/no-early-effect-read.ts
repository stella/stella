// A page shows a state before the passive effects of that render have run. How
// long that lasts depends on the machine, so a DOM test that waits for a text
// and then reads what an effect wrote passes only while effects are quick.
//
// Flagged: a variable that a passive effect of a test's component writes
// (`seen.push(state)`, `latest = state`, `ref.current = state`, `count += 1`),
// declared outside that component, and read outside a `waitFor` callback.
//   useExternalSyncEffect(() => { seen.push(room); }, [room]);
//   await screen.findByText("synced");
//   leave(seen.at(-1));
// Allowed: the read inside the wait, or a recorded state, which only gives out
// what it waited for (`createRecordedState` in apps/web/src/testing).
//   await waitFor(() => expect(seen).toEqual(["one"]));
//   const room = await rooms.after(join, (state) => state.room);
//
// Layout effects run before the page shows, so they are not considered. A
// write the effect makes through a callback prop is outside this syntactic
// guard; the late trial of scripts/flake-gate.ts runs such a test with its
// effects held back.

import type { Plugin } from "@oxlint/plugins";

import { guardEnforcesLine } from "../scripts/guard-rollouts.ts";
import type { AstNode } from "./utils.ts";
import {
  everyNode,
  filenameForContext,
  isAstNode,
  isIdentifier,
  isIdentifierReference,
  memberPropertyName,
  resolveVariable,
} from "./utils.ts";

const RULE_NAME = "no-early-effect-read";
const PASSIVE_EFFECTS = new Set([
  "useEffect",
  "useExternalSyncEffect",
  "useMountEffect",
]);
const WAIT = "waitFor";
const GROWING_METHODS = new Set(["push", "unshift"]);

const calleeName = ({ callee }: AstNode): string | null => {
  if (isIdentifier(callee)) {
    return callee.name;
  }
  return isAstNode(callee) && callee.type === "MemberExpression"
    ? memberPropertyName(callee)
    : null;
};

const isFunction = (node: AstNode) =>
  node.type === "ArrowFunctionExpression" ||
  node.type === "FunctionExpression" ||
  node.type === "FunctionDeclaration";

const contains = (outer: AstNode, inner: AstNode) =>
  outer.range[0] <= inner.range[0] && inner.range[1] <= outer.range[1];

const parentOf = ({ parent }: AstNode): AstNode | null =>
  isAstNode(parent) ? parent : null;

const enclosingFunction = (node: AstNode): AstNode | null => {
  for (let at = parentOf(node); at !== null; at = parentOf(at)) {
    if (isFunction(at)) {
      return at;
    }
  }
  return null;
};

/** The variable a target such as `latest`, `ref.current` or `a.b.c` is in. */
const rootOf = (target: unknown): unknown => {
  let node = target;
  while (isAstNode(node) && node.type === "MemberExpression") {
    node = node.object;
  }
  return node;
};

/** The target `node` writes to, or null when it writes nothing. */
const writtenTarget = (node: AstNode): unknown => {
  switch (node.type) {
    case "AssignmentExpression":
      return node.left;
    case "UpdateExpression":
      return node.argument;
    case "CallExpression":
      return isAstNode(node.callee) &&
        node.callee.type === "MemberExpression" &&
        GROWING_METHODS.has(memberPropertyName(node.callee) ?? "")
        ? node.callee.object
        : null;
    default:
      return null;
  }
};

/** Whether the reference is only written to, as when a test starts it anew. */
const isOnlyWritten = (reference: AstNode): boolean => {
  let target = reference;
  let parent = parentOf(target);
  while (parent?.type === "MemberExpression" && parent.object === target) {
    target = parent;
    parent = parentOf(target);
  }
  return (
    parent?.type === "AssignmentExpression" &&
    parent.left === target &&
    parent.operator === "="
  );
};

const isWaitedFor = (reference: AstNode): boolean => {
  let inner = reference;
  for (let at = parentOf(inner); at !== null; at = parentOf(at)) {
    if (
      at.type === "CallExpression" &&
      calleeName(at) === WAIT &&
      Array.isArray(at.arguments) &&
      at.arguments.at(0) === inner
    ) {
      return true;
    }
    inner = at;
  }
  return false;
};

export default {
  meta: { name: RULE_NAME },
  rules: {
    [RULE_NAME]: {
      meta: {
        type: "problem",
        messages: {
          earlyRead:
            "`{{name}}` is written by an effect, which runs after the page shows its state: this read may come first. Read it inside `waitFor`, or record it with createRecordedState (@/testing/recorded-state).",
        },
        schema: [],
      },
      createOnce(context) {
        const reported = new Set<string>();
        return {
          before() {
            reported.clear();
          },
          CallExpression(node: unknown) {
            if (
              !isAstNode(node) ||
              !PASSIVE_EFFECTS.has(calleeName(node) ?? "") ||
              !Array.isArray(node.arguments)
            ) {
              return;
            }
            const effect: unknown = node.arguments.at(0);
            const component = enclosingFunction(node);
            if (!isAstNode(effect) || component === null) {
              return;
            }
            for (const inner of everyNode(effect)) {
              const root = rootOf(writtenTarget(inner));
              if (!isIdentifierReference(root)) {
                continue;
              }
              const variable = resolveVariable(context, root);
              const declared = variable?.defs.at(0)?.name;
              if (
                variable === null ||
                !isAstNode(declared) ||
                contains(component, declared)
              ) {
                continue;
              }
              for (const { identifier } of variable.references) {
                if (
                  !isAstNode(identifier) ||
                  contains(component, identifier) ||
                  contains(declared, identifier) ||
                  isOnlyWritten(identifier) ||
                  isWaitedFor(identifier)
                ) {
                  continue;
                }
                const at = String(identifier.range[0]);
                // First-week rollout: only reads on lines this change touched
                // (scripts/guard-rollouts/no-early-effect-read.json).
                if (
                  reported.has(at) ||
                  !guardEnforcesLine({
                    guard: RULE_NAME,
                    file: filenameForContext(context),
                    line: context.sourceCode.getLocFromIndex(
                      identifier.range[0],
                    ).line,
                  })
                ) {
                  continue;
                }
                reported.add(at);
                context.report({
                  node: identifier,
                  messageId: "earlyRead",
                  data: { name: variable.name },
                });
              }
            }
          },
        };
      },
    },
  },
} satisfies Plugin;
