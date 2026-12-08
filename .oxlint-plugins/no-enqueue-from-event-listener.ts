// Ban writing into a web stream from a Node event listener.
//
// A listener such as `encoder.on("data", (chunk) => controller.enqueue(chunk))`
// runs whenever the Node stream emits, including after the web stream it
// feeds has closed. `enqueue` then throws, and a throw from an event listener
// is an uncaught exception that ends the process. A `TransformStream` makes it
// worse: once its input has ended it never runs its `cancel` hook, so the
// Node stream cannot even be told to stop. The listener also ignores the web
// stream's `desiredSize`, so a slow reader buffers without bound.
//
// The runtime's adapters own both halves: `Readable.toWeb`, `Writable.toWeb`
// and `Duplex.toWeb` end the web stream only with the Node stream, destroy the
// Node stream on cancel, and pause it while the reader is behind. A source
// whose `pull` reads the Node stream's async iterator does the same.

import { eslintCompatPlugin } from "@oxlint/plugins";

import { isAstNode, isIdentifier } from "./utils.ts";
import type { AstNode } from "./utils.ts";

const LISTENER_METHODS: ReadonlySet<string> = new Set([
  "addListener",
  "on",
  "once",
  "prependListener",
  "prependOnceListener",
]);
const FUNCTION_TYPES: ReadonlySet<string> = new Set([
  "ArrowFunctionExpression",
  "FunctionExpression",
]);

const calledMethod = (call: AstNode): string | null => {
  const callee = call.callee;
  if (
    !isAstNode(callee) ||
    callee.type !== "MemberExpression" ||
    callee.computed === true ||
    !isIdentifier(callee.property)
  ) {
    return null;
  }
  return callee.property.name;
};

/** The innermost function around `node`, or null at module level. */
const enclosingFunction = (node: AstNode): AstNode | null => {
  let current = isAstNode(node.parent) ? node.parent : null;
  while (current !== null && !FUNCTION_TYPES.has(current.type)) {
    if (current.type === "FunctionDeclaration") {
      return null;
    }
    current = isAstNode(current.parent) ? current.parent : null;
  }
  return current;
};

/** Whether `fn` is passed as the listener of `emitter.on(name, fn)`. */
const isEventListener = (fn: AstNode): boolean => {
  const call = fn.parent;
  if (!isAstNode(call) || call.type !== "CallExpression") {
    return false;
  }
  const method = calledMethod(call);
  const args = Array.isArray(call.arguments) ? call.arguments : [];
  return (
    method !== null && LISTENER_METHODS.has(method) && args.indexOf(fn) >= 1
  );
};

export default eslintCompatPlugin({
  meta: { name: "no-enqueue-from-event-listener" },
  rules: {
    "no-enqueue-from-event-listener": {
      meta: {
        type: "problem",
        messages: {
          enqueue:
            "Do not enqueue into a web stream from an event listener: it " +
            "throws once the stream has closed, which ends the process, and " +
            "it ignores backpressure. Bridge the Node stream with " +
            "Readable.toWeb or Duplex.toWeb from node:stream, or read it " +
            "from a pull-based source, instead.",
        },
      },
      createOnce(context) {
        return {
          CallExpression(node) {
            if (!isAstNode(node) || calledMethod(node) !== "enqueue") {
              return;
            }
            const fn = enclosingFunction(node);
            if (fn !== null && isEventListener(fn)) {
              context.report({ node, messageId: "enqueue" });
            }
          },
        };
      },
    },
  },
});
