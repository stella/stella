// Mutating an existing object's shape at runtime (via Object.assign on an
// existing target, Object.setPrototypeOf, or static `delete obj.prop`) forces
// AOT and JIT compilers to fall back from fixed-offset property loads to slow
// runtime lookups. Build new object literals, assign declared fields, or store
// sideband tags/metadata in a WeakSet or WeakMap instead.

import { eslintCompatPlugin } from "@oxlint/plugins";
import type { Ranged } from "@oxlint/plugins";

import { guardEnforcesLine } from "../scripts/guard-rollouts.ts";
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

const isFreshObjectTarget = (node: unknown): boolean => {
  const target = unwrapExpression(node);
  if (!isAstNode(target)) {
    return false;
  }
  if (target.type === "ObjectExpression") {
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
        const report = (
          node: Ranged,
          messageId: "assign" | "setPrototypeOf" | "deleteProperty",
        ) => {
          const filename = filenameForContext(context);
          if (filename.endsWith(FIXTURE_SUFFIX)) {
            context.report({ node, messageId });
            return;
          }
          const start = context.sourceCode.getLocFromIndex(node.range[0]).line;
          const end = context.sourceCode.getLocFromIndex(
            node.range[1] - 1,
          ).line;
          for (let line = start; line <= end; line++) {
            if (
              guardEnforcesLine({
                guard: RULE_NAME,
                file: filename,
                line,
              })
            ) {
              context.report({ node, messageId });
              return;
            }
          }
        };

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
              report(node, "setPrototypeOf");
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
              report(node, "assign");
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
            report(node, "deleteProperty");
          },
        };
      },
    },
  },
});
