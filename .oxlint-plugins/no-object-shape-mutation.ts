// Mutating an existing object's shape at runtime (via Object.assign on an
// existing target, Object.setPrototypeOf, or static `delete obj.prop`) forces
// AOT and JIT compilers to fall back from fixed-offset property loads to slow
// runtime lookups. Build new object literals, assign declared fields, or store
// sideband tags/metadata in a WeakSet or WeakMap instead.

import { eslintCompatPlugin } from "@oxlint/plugins";

import {
  filenameForContext,
  getPropertyName,
  isAstNode,
  isIdentifier,
  isTestFile,
  unwrapExpression,
} from "./utils.ts";

const RULE_NAME = "no-object-shape-mutation";
const FIXTURE_SUFFIX = `/__fixtures__/${RULE_NAME}.fixture.ts`;
const SOURCE_SCOPE = /(?:^|\/)(?:apps|packages)\//u;
const HOST_MAP_PROPERTIES = new Set(["dataset", "style"]);
const HOST_GLOBALS = new Set(["globalThis", "window", "self"]);

const isMemberExpression = (
  node: unknown,
): node is {
  type: "MemberExpression";
  object: unknown;
  property: unknown;
  computed?: boolean;
} => isAstNode(node) && node.type === "MemberExpression";

const isHostMapTarget = (node: unknown): boolean => {
  const target = unwrapExpression(node);
  if (!isAstNode(target)) {
    return false;
  }
  if (isIdentifier(target) && HOST_GLOBALS.has(target.name)) {
    return true;
  }
  if (isMemberExpression(target)) {
    const property = getPropertyName(target.property);
    if (property !== null && HOST_MAP_PROPERTIES.has(property)) {
      return true;
    }
    if (
      property === "env" &&
      isAstNode(target.object) &&
      ((isIdentifier(target.object) && target.object.name === "process") ||
        target.object.type === "MetaProperty")
    ) {
      return true;
    }
  }
  return false;
};

// An object created in the call itself has no readers yet. A function literal
// counts, so a callable with members is written in one expression.
const FRESH_LITERAL_TYPES = new Set([
  "ObjectExpression",
  "ArrowFunctionExpression",
  "FunctionExpression",
]);

const isFreshObjectTarget = (node: unknown): boolean => {
  const target = unwrapExpression(node);
  if (!isAstNode(target)) {
    return false;
  }
  if (FRESH_LITERAL_TYPES.has(target.type)) {
    return true;
  }
  if (
    target.type === "CallExpression" &&
    isMemberExpression(target.callee) &&
    isIdentifier(target.callee.object, "Object") &&
    getPropertyName(target.callee.property) === "create"
  ) {
    return true;
  }
  return false;
};

const isObjectStaticCall = (callee: unknown, method: string): boolean =>
  isMemberExpression(callee) &&
  isIdentifier(callee.object, "Object") &&
  getPropertyName(callee.property) === method;

export default eslintCompatPlugin({
  meta: { name: RULE_NAME },
  rules: {
    [RULE_NAME]: {
      meta: {
        type: "problem",
        messages: {
          assign:
            "Do not mutate an existing object's shape with Object.assign(). Build a new object literal, assign declared fields directly, or track sideband metadata in a WeakSet/WeakMap.",
          setPrototypeOf:
            "Do not call Object.setPrototypeOf(); mutating prototypes deoptimizes object shapes.",
          deleteProperty:
            "Do not delete properties from an object; assign `undefined` to a declared optional field or use a Map instead.",
        },
        schema: [],
      },
      createOnce(context) {
        return {
          before() {
            const filename = filenameForContext(context);
            return (
              filename.endsWith(FIXTURE_SUFFIX) ||
              (SOURCE_SCOPE.test(filename) && !isTestFile(filename))
            );
          },
          CallExpression(node) {
            if (isObjectStaticCall(node.callee, "setPrototypeOf")) {
              context.report({ node, messageId: "setPrototypeOf" });
              return;
            }
            if (isObjectStaticCall(node.callee, "assign")) {
              const firstArg = node.arguments.at(0);
              if (
                firstArg === undefined ||
                firstArg.type === "SpreadElement" ||
                isFreshObjectTarget(firstArg) ||
                isHostMapTarget(firstArg)
              ) {
                return;
              }
              context.report({ node, messageId: "assign" });
            }
          },
          UnaryExpression(node) {
            if (node.operator !== "delete") {
              return;
            }
            const argument = unwrapExpression(node.argument);
            if (!isMemberExpression(argument) || argument.computed === true) {
              return;
            }
            if (isHostMapTarget(argument.object)) {
              return;
            }
            context.report({ node, messageId: "deleteProperty" });
          },
        };
      },
    },
  },
});
