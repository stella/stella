// Buffer.from(Uint8Array) copies the visible bytes before encoding.
// Fresh native producers and Yjs updates can encode directly.
// Typed bindings are report-only because their methods may be overridden.
// Strings, ArrayBuffers, encoding arguments and optional calls stay valid.

import { type Context, eslintCompatPlugin, type ESTree } from "@oxlint/plugins";

import { guardEnforcesLine } from "../scripts/guard-rollouts.ts";
import {
  type AstNode,
  filenameForContext,
  isAstNode,
  isIdentifier,
  isIdentifierReference,
  isSingleAssignment,
  isStringLiteral,
  isUnshadowedGlobalIdentifier,
  resolveImportedExpressionForEnforcement,
  resolveVariable,
  stableInitializer,
} from "./utils.ts";

const RULE_NAME = "no-redundant-base64-copy";

const BUFFER_PRODUCERS = new Set([
  "from",
  "alloc",
  "allocUnsafe",
  "allocUnsafeSlow",
  "concat",
]);

const isBufferConstructor = (context: Context, node: unknown): boolean => {
  if (
    isIdentifier(node, "Buffer") &&
    isUnshadowedGlobalIdentifier(context, node)
  ) {
    return true;
  }

  if (!isIdentifierReference(node)) {
    return false;
  }

  const binding = resolveImportedExpressionForEnforcement(context, node);
  return (
    binding?.imported === "Buffer" &&
    (binding.source === "node:buffer" || binding.source === "buffer")
  );
};

const directMethod = (node: unknown) => {
  if (
    !isAstNode(node) ||
    node.type !== "MemberExpression" ||
    node.computed === true ||
    node.optional === true ||
    !isIdentifier(node.property)
  ) {
    return null;
  }

  return { receiver: node.object, name: node.property.name };
};

const isFreshBytes = (context: Context, node: AstNode): boolean => {
  if (node.type === "NewExpression") {
    return (
      isIdentifier(node.callee, "Uint8Array") &&
      isUnshadowedGlobalIdentifier(context, node.callee)
    );
  }

  if (
    node.type !== "CallExpression" ||
    node.optional === true ||
    !isAstNode(node.callee)
  ) {
    return false;
  }

  const method = directMethod(node.callee);
  if (
    method !== null &&
    BUFFER_PRODUCERS.has(method.name) &&
    isBufferConstructor(context, method.receiver)
  ) {
    return true;
  }

  if (
    !isIdentifierReference(node.callee) &&
    !(
      method?.name === "encodeStateAsUpdate" &&
      isIdentifierReference(method.receiver)
    )
  ) {
    return false;
  }

  const binding = resolveImportedExpressionForEnforcement(context, node.callee);

  return (
    binding?.source === "yjs" && binding.imported === "encodeStateAsUpdate"
  );
};

const hasByteAnnotation = (node: unknown): boolean => {
  if (!isIdentifier(node) || !isAstNode(node.typeAnnotation)) {
    return false;
  }

  const annotation = node.typeAnnotation.typeAnnotation;
  return (
    isAstNode(annotation) &&
    annotation.type === "TSTypeReference" &&
    (isIdentifier(annotation.typeName, "Uint8Array") ||
      isIdentifier(annotation.typeName, "Buffer"))
  );
};

type ByteEvidence = "fresh" | "binding";

const byteEvidence = (context: Context, node: AstNode): ByteEvidence | null => {
  if (isFreshBytes(context, node)) {
    return "fresh";
  }

  if (!isIdentifierReference(node)) {
    return null;
  }

  const variable = resolveVariable(context, node);
  if (variable?.defs.length !== 1 || !isSingleAssignment(variable)) {
    return null;
  }

  const definition = variable.defs.at(0);
  if (definition === undefined) {
    return null;
  }

  if (definition.type === "Parameter") {
    return hasByteAnnotation(definition.name) ? "binding" : null;
  }

  if (
    definition.type !== "Variable" ||
    definition.node.type !== "VariableDeclarator" ||
    definition.node.id.type !== "Identifier" ||
    definition.parent?.type !== "VariableDeclaration" ||
    definition.parent.kind !== "const"
  ) {
    return null;
  }

  const initializer = stableInitializer(variable);
  if (initializer !== null && isFreshBytes(context, initializer)) {
    return "binding";
  }

  return hasByteAnnotation(definition.node.id) ? "binding" : null;
};

type EncodingTarget = {
  receiver: unknown;
  methodName: "toBase64" | "toHex";
};

const encodingTarget = (node: ESTree.CallExpression): EncodingTarget | null => {
  if (node.optional) {
    return null;
  }

  const method = directMethod(node.callee);
  if (method === null) {
    return null;
  }

  if (
    (method.name === "toBase64" || method.name === "toHex") &&
    node.arguments.length === 0
  ) {
    return { receiver: method.receiver, methodName: method.name };
  }

  const encoding = node.arguments.at(0);
  if (
    method.name === "toString" &&
    node.arguments.length === 1 &&
    isStringLiteral(encoding)
  ) {
    if (encoding.value === "base64") {
      return { receiver: method.receiver, methodName: "toBase64" };
    }
    if (encoding.value === "hex") {
      return { receiver: method.receiver, methodName: "toHex" };
    }
  }

  return null;
};

const copiedBytes = (context: Context, receiver: unknown) => {
  if (
    !isAstNode(receiver) ||
    receiver.type !== "CallExpression" ||
    receiver.optional === true ||
    !Array.isArray(receiver.arguments) ||
    receiver.arguments.length !== 1
  ) {
    return null;
  }

  const method = directMethod(receiver.callee);
  if (
    method?.name !== "from" ||
    !isBufferConstructor(context, method.receiver)
  ) {
    return null;
  }

  const argument: unknown = receiver.arguments.at(0);
  return isAstNode(argument) && argument.type !== "SpreadElement"
    ? argument
    : null;
};

const enforcesCall = (context: Context, node: ESTree.CallExpression) => {
  const file = filenameForContext(context);
  const start = context.sourceCode.getLocFromIndex(node.range[0]).line;
  const end = context.sourceCode.getLocFromIndex(node.range[1] - 1).line;

  for (let line = start; line <= end; line++) {
    if (guardEnforcesLine({ guard: RULE_NAME, file, line })) {
      return true;
    }
  }

  return false;
};

export default eslintCompatPlugin({
  meta: { name: RULE_NAME },
  rules: {
    [RULE_NAME]: {
      meta: {
        type: "suggestion",
        fixable: "code",
        schema: [],
        messages: {
          redundant:
            "Buffer.from() copies these bytes before Base64 encoding. Encode the original bytes directly with .toBase64().",
          redundantHex:
            "Buffer.from() copies these bytes before hex encoding. Encode the original bytes directly with .toHex().",
        },
      },
      createOnce(context) {
        return {
          CallExpression(node) {
            const target = encodingTarget(node);
            if (target === null) {
              return;
            }
            const argument = copiedBytes(context, target.receiver);
            if (argument === null) {
              return;
            }

            const evidence = byteEvidence(context, argument);
            if (evidence === null || !enforcesCall(context, node)) {
              return;
            }

            const report = {
              node,
              messageId:
                target.methodName === "toHex" ? "redundantHex" : "redundant",
            } as const;

            if (
              evidence !== "fresh" ||
              context.sourceCode.getCommentsInside(node).length !== 0
            ) {
              context.report(report);
              return;
            }

            const expression = context.sourceCode.text.slice(
              argument.range[0],
              argument.range[1],
            );

            // `new Uint8Array.toBase64()` would construct the method.
            const receiver =
              argument.type === "NewExpression" &&
              !expression.trimEnd().endsWith(")")
                ? `${expression}()`
                : expression;

            context.report({
              ...report,
              fix: (fixer) =>
                fixer.replaceText(node, `${receiver}.${target.methodName}()`),
            });
          },
        };
      },
    },
  },
});
