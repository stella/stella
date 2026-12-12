/**
 * Oxlint JS plugin: `no-text-encoder-byte-length/no-text-encoder-byte-length`
 *
 * Flags `new TextEncoder().encode(value).byteLength` in enrolled Bun files,
 * where allocating a `TextEncoder` and a temporary UTF-8 `Uint8Array` just to
 * measure byte length is strictly slower than `Buffer.byteLength(value)`.
 *
 * Autofix is emitted only when the argument is syntactically proven to be a
 * string (string literal, template literal, or identifier with an explicit
 * `string` type annotation) and the expression has no interior comments.
 */

import { eslintCompatPlugin } from "@oxlint/plugins";
import type { Scope } from "@oxlint/plugins";

import { isAstNode, isIdentifier, unwrapExpression } from "./utils.ts";
import type { AstNode } from "./utils.ts";

const MESSAGE =
  "Avoid allocating a TextEncoder and Uint8Array solely to measure UTF-8 byte length. Use `Buffer.byteLength(...)` instead.";

const isShadowed = (scope: Scope, name: string): boolean => {
  let current: Scope | null = scope;
  while (current !== null) {
    if (current.type === "global") {
      break;
    }
    for (const variable of current.variables) {
      if (variable.name === name && variable.defs.length > 0) {
        return true;
      }
    }
    current = current.upper;
  }
  return false;
};

const isStringTypeAnnotation = (node: unknown): boolean => {
  if (!isAstNode(node)) {
    return false;
  }
  const inner =
    node.type === "TSTypeAnnotation" && isAstNode(node.typeAnnotation)
      ? node.typeAnnotation
      : node;
  return inner.type === "TSStringKeyword";
};

const isStringLiteralOrTemplate = (node: unknown): boolean => {
  if (!isAstNode(node)) {
    return false;
  }
  if (node.type === "TemplateLiteral") {
    return true;
  }
  return node.type === "Literal" && typeof node.value === "string";
};

const isSyntacticallyString = (arg: AstNode, scope: Scope): boolean => {
  const unwrapped = unwrapExpression(arg);
  if (!isAstNode(unwrapped)) {
    return false;
  }
  if (isStringLiteralOrTemplate(unwrapped)) {
    return true;
  }
  if (isIdentifier(unwrapped)) {
    let current: Scope | null = scope;
    while (current !== null) {
      if (current.type === "global") {
        break;
      }
      for (const variable of current.variables) {
        if (variable.name !== unwrapped.name) {
          continue;
        }
        for (const def of variable.defs) {
          if (
            isAstNode(def.name) &&
            isStringTypeAnnotation(def.name.typeAnnotation)
          ) {
            return true;
          }
          if (
            isAstNode(def.node) &&
            def.node.type === "VariableDeclarator" &&
            isStringLiteralOrTemplate(def.node.init)
          ) {
            return true;
          }
        }
        return false;
      }
      current = current.upper;
    }
  }
  return false;
};

export default eslintCompatPlugin({
  meta: { name: "no-text-encoder-byte-length" },
  rules: {
    "no-text-encoder-byte-length": {
      meta: {
        type: "suggestion",
        fixable: "code",
        docs: {
          description:
            "Prefer Buffer.byteLength(...) over new TextEncoder().encode(...).byteLength in Bun-owned files.",
        },
      },
      createOnce(context) {
        return {
          MemberExpression(node) {
            if (
              !isAstNode(node) ||
              node.computed ||
              node.optional ||
              !isIdentifier(node.property, "byteLength")
            ) {
              return;
            }
            const encodeCall = unwrapExpression(node.object);
            if (
              !isAstNode(encodeCall) ||
              encodeCall.type !== "CallExpression" ||
              encodeCall.optional === true
            ) {
              return;
            }
            const encodeCallee = unwrapExpression(encodeCall.callee);
            if (
              !isAstNode(encodeCallee) ||
              encodeCallee.type !== "MemberExpression" ||
              encodeCallee.computed === true ||
              encodeCallee.optional === true ||
              !isIdentifier(encodeCallee.property, "encode")
            ) {
              return;
            }
            const encoderNew = unwrapExpression(encodeCallee.object);
            if (
              !isAstNode(encoderNew) ||
              encoderNew.type !== "NewExpression" ||
              !isIdentifier(encoderNew.callee, "TextEncoder") ||
              (Array.isArray(encoderNew.arguments) &&
                encoderNew.arguments.length !== 0)
            ) {
              return;
            }
            const args = Array.isArray(encodeCall.arguments)
              ? encodeCall.arguments
              : [];
            if (args.length !== 1) {
              return;
            }
            const arg = args.at(0);
            if (!isAstNode(arg) || arg.type === "SpreadElement") {
              return;
            }
            const sourceCode = context.sourceCode;
            const scope = sourceCode.getScope(node);
            if (
              isShadowed(scope, "TextEncoder") ||
              isShadowed(scope, "Buffer")
            ) {
              return;
            }

            const hasComments = sourceCode.getCommentsInside(node).length > 0;
            if (!hasComments && isSyntacticallyString(arg, scope)) {
              const argText = sourceCode.getText(arg);
              context.report({
                node,
                message: MESSAGE,
                fix(fixer) {
                  return fixer.replaceText(
                    node,
                    `Buffer.byteLength(${argText})`,
                  );
                },
              });
              return;
            }

            context.report({
              node,
              message: MESSAGE,
            });
          },
        };
      },
    },
  },
});
