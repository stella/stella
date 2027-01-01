/**
 * Oxlint JS plugin: `no-text-encoder-byte-length/no-text-encoder-byte-length`
 *
 * Flags `new TextEncoder().encode(value).byteLength` in enrolled Bun files,
 * where allocating a `TextEncoder` and a temporary UTF-8 `Uint8Array` just to
 * measure byte length is strictly slower than `Buffer.byteLength(value)`.
 *
 * Autofix is emitted only when the argument is syntactically proven to be a
 * string (string literal, template literal, stable string binding, or
 * required `string` parameter) and the expression has no interior comments.
 */

import type { Context, Plugin } from "@oxlint/plugins";

import {
  isAstNode,
  isIdentifier,
  isIdentifierReference,
  isNameShadowed,
  isSingleAssignment,
  isUnshadowedGlobalIdentifier,
  resolveVariable,
  stableInitializer,
  unwrapExpression,
} from "./utils.ts";
import type { AstNode } from "./utils.ts";

const MESSAGE =
  "Avoid allocating a TextEncoder and Uint8Array solely to measure UTF-8 byte length. Use `Buffer.byteLength(...)` instead.";

// The AST carries the parameter's optional marker on the binding itself.
const hasRequiredStringType = (name: unknown): boolean => {
  if (
    !isIdentifier(name) ||
    name.optional === true ||
    !isAstNode(name.typeAnnotation)
  ) {
    return false;
  }
  const annotation = name.typeAnnotation;
  const inner =
    annotation.type === "TSTypeAnnotation" &&
    isAstNode(annotation.typeAnnotation)
      ? annotation.typeAnnotation
      : annotation;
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

const isSyntacticallyString = (arg: AstNode, context: Context): boolean => {
  const value = unwrapExpression(arg);
  if (isStringLiteralOrTemplate(value)) {
    return true;
  }
  if (!isIdentifierReference(value)) {
    return false;
  }
  const variable = resolveVariable(context, value);
  if (variable?.defs.length !== 1) {
    return false;
  }
  const def = variable.defs.at(0);
  if (def === undefined) {
    return false;
  }
  if (def.type === "Parameter") {
    return hasRequiredStringType(def.name) && isSingleAssignment(variable);
  }
  const init = stableInitializer(variable);
  return (
    init !== null &&
    isAstNode(def.node) &&
    isIdentifier(def.node.id) &&
    (isStringLiteralOrTemplate(init) || hasRequiredStringType(def.name))
  );
};

export default {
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
            if (!isUnshadowedGlobalIdentifier(context, encoderNew.callee)) {
              return;
            }

            if (
              sourceCode.getCommentsInside(node).length === 0 &&
              !isNameShadowed(sourceCode.getScope(node), "Buffer") &&
              isSyntacticallyString(arg, context)
            ) {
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
} satisfies Plugin;
