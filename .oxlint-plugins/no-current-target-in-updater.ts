// No `event.currentTarget` read inside a state updater.
//
// The browser and React clear `currentTarget` once the handler returned. React
// may run a functional updater later, during the next render, so
// `setForm((prev) => ({ ...prev, name: event.currentTarget.value }))` throws
// there. React runs the updater at once while nothing else is queued, so the
// first keystroke still reads a value.
//
// Flagged: `<parameter>.currentTarget` inside a function passed to a call
// named `set…` (a `useState` setter, one received as a prop, a timer), where
// the parameter belongs to a function around that call.
// Allowed: the value read before the call; an event the inner function
// receives itself.
import type { ESTree, Plugin } from "@oxlint/plugins";

import { guardEnforcesLine } from "../scripts/guard-rollouts.ts";
import {
  filenameForContext,
  isIdentifier,
  isIdentifierReference,
  memberPropertyName,
  resolveVariable,
} from "./utils.ts";

const FUNCTION_VALUES = new Set([
  "ArrowFunctionExpression",
  "FunctionExpression",
]);
const SETTER_NAME = /^set[A-Z]/u;

const isDeferredFunction = (node) =>
  FUNCTION_VALUES.has(node.type) &&
  node.parent?.type === "CallExpression" &&
  node.parent.arguments.includes(node) &&
  isIdentifier(node.parent.callee) &&
  SETTER_NAME.test(node.parent.callee.name);

const contains = (outer, inner) =>
  outer.range[0] <= inner.range[0] && inner.range[1] <= outer.range[1];

export default {
  meta: { name: "no-current-target-in-updater" },
  rules: {
    "no-current-target-in-updater": {
      meta: {
        type: "problem",
        messages: {
          clearedTarget:
            "`currentTarget` is cleared before this function runs. Read the value in the handler and pass it in.",
        },
        schema: [],
      },
      createOnce(context) {
        return {
          MemberExpression(node) {
            if (
              memberPropertyName(node) !== "currentTarget" ||
              !isIdentifierReference(node.object)
            ) {
              return;
            }
            const event = resolveVariable(context, node.object)?.defs.at(0);
            if (event?.type !== "Parameter") {
              return;
            }
            let current: ESTree.Node | null = node.parent;
            while (current !== null) {
              if (
                isDeferredFunction(current) &&
                !contains(current, event.name)
              ) {
                if (
                  guardEnforcesLine({
                    guard: "no-current-target-in-updater",
                    file: filenameForContext(context),
                    line: context.sourceCode.getLocFromIndex(node.range[0])
                      .line,
                  })
                ) {
                  context.report({ node, messageId: "clearedTarget" });
                }
                return;
              }
              current = current.parent;
            }
          },
        };
      },
    },
  },
} satisfies Plugin;
