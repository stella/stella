// Ban direct crypto.randomUUID() use in application code.
//
// UUID generation belongs behind the runtime's UUIDv7 owner so generated
// identifiers are time ordered and callers do not choose their own primitive.

import type { Context, ESTree, Plugin } from "@oxlint/plugins";

import {
  directValueImport,
  type FilenameContext,
  getImportedName,
  getPropertyName,
  isIdentifier,
  isNameShadowed,
  isUnshadowedGlobalIdentifier,
  memberPropertyName,
  NAMESPACE_IMPORT,
  objectPatternSource,
  repoRelativeFilename,
  resolveImportedExpressionForEnforcement,
  staticStringValue,
  TRANSPARENT_WRAPPERS,
  unwrapExpression,
} from "./utils.ts";

const CRYPTO_MODULES = new Set(["crypto", "node:crypto"]);
const DIRECT_UUID_GENERATORS = new Set(["v4", "v7"]);

const isBunApiRuntimeFile = (context: FilenameContext): boolean => {
  const filename = repoRelativeFilename(context);
  return (
    /(?:^|\/)apps\/api\//u.test(filename) &&
    !/(?:^|\/)apps\/api\/src\/handlers\/visual-sandbox\/browser\//u.test(
      filename,
    )
  );
};

const isAmbientCrypto = (context: Context, receiver: unknown): boolean => {
  const value = unwrapExpression(receiver);
  if (isIdentifier(value, "crypto")) {
    return isUnshadowedGlobalIdentifier(context, value);
  }
  return (
    value?.type === "MemberExpression" &&
    value.optional !== true &&
    memberPropertyName(value) === "crypto" &&
    isIdentifier(value.object, "globalThis") &&
    isUnshadowedGlobalIdentifier(context, value.object)
  );
};

// A detached method read is evidence only on a known crypto receiver.
// Report the extraction once, even when the alias is called many times.
const isCryptoReceiver = (context: Context, receiver: unknown): boolean => {
  if (isAmbientCrypto(context, receiver)) {
    return true;
  }
  const binding = resolveImportedExpressionForEnforcement(context, receiver);
  return (
    binding !== null &&
    CRYPTO_MODULES.has(binding.source) &&
    (binding.imported === NAMESPACE_IMPORT || binding.imported === "default")
  );
};

// A logical expression can pass the method itself to its consumer. Only
// discard a read when the enclosing expression tests it without taking it.
const isFeatureProbe = (context: Context, node: ESTree.Node): boolean => {
  let current = node;
  while (current.parent) {
    const { parent } = current;
    if (
      parent.type === "LogicalExpression" &&
      parent.operator === "&&" &&
      parent.left === current
    ) {
      return true;
    }
    if (
      TRANSPARENT_WRAPPERS.has(parent.type) ||
      parent.type === "LogicalExpression"
    ) {
      current = parent;
      continue;
    }
    if (parent.type === "CallExpression") {
      const matcher = resolveImportedExpressionForEnforcement(
        context,
        parent.callee,
      );
      return matcher?.source === "bun:test" && matcher.imported === "expect";
    }
    return (
      parent.type === "UnaryExpression" ||
      parent.type === "BinaryExpression" ||
      ((parent.type === "IfStatement" ||
        parent.type === "ConditionalExpression" ||
        parent.type === "WhileStatement" ||
        parent.type === "DoWhileStatement" ||
        parent.type === "ForStatement") &&
        parent.test === current)
    );
  }
  return false;
};

export default {
  meta: { name: "no-crypto-random-uuid" },
  rules: {
    "no-crypto-random-uuid": {
      meta: {
        type: "problem",
        fixable: "code",
        messages: {
          noCryptoRandomUuid:
            "Do not use crypto.randomUUID() directly. Use the runtime's UUIDv7 owner instead.",
          noCryptoRandomUuidImport:
            "Do not import randomUUID from '{{module}}'. " +
            "Use the UUID owner for this runtime instead.",
          noDirectUuidGeneratorImport:
            "Do not import {{generator}} directly from 'uuid'. " +
            "Use the UUID owner for this runtime instead.",
          noDirectUuidGeneratorCall:
            "Do not call {{generator}} from the 'uuid' module directly. " +
            "Use the UUID owner for this runtime instead.",
        },
      },
      createOnce(context) {
        return {
          before() {
            const source = context.sourceCode.text;
            return (
              source.includes("randomUUID") ||
              source.includes("uuid") ||
              source.includes("\\")
            );
          },
          ImportDeclaration(node) {
            if (
              node.importKind === "type" ||
              typeof node.source.value !== "string"
            ) {
              return;
            }

            if (node.source.value === "uuid") {
              for (const specifier of node.specifiers) {
                if (
                  specifier.type !== "ImportSpecifier" ||
                  specifier.importKind === "type"
                ) {
                  continue;
                }
                const importedName = getImportedName(specifier);
                if (
                  importedName !== null &&
                  DIRECT_UUID_GENERATORS.has(importedName)
                ) {
                  context.report({
                    node: specifier,
                    messageId: "noDirectUuidGeneratorImport",
                    data: { generator: importedName },
                  });
                }
              }
              return;
            }

            if (!CRYPTO_MODULES.has(node.source.value)) {
              return;
            }

            for (const specifier of node.specifiers) {
              if (
                specifier.type === "ImportSpecifier" &&
                specifier.importKind !== "type" &&
                getImportedName(specifier) === "randomUUID"
              ) {
                context.report({
                  node: specifier,
                  messageId: "noCryptoRandomUuidImport",
                  data: { module: node.source.value },
                });
              }
            }
          },

          ObjectPattern(node) {
            const source = objectPatternSource(node);
            for (const property of node.properties) {
              if (property.type !== "Property") {
                continue;
              }
              const key = property.computed
                ? staticStringValue(property.key)
                : getPropertyName(property.key);
              if (key === "randomUUID" && isCryptoReceiver(context, source)) {
                context.report({
                  node: property,
                  messageId: "noCryptoRandomUuid",
                });
              }
            }
          },
          MemberExpression(node) {
            const { parent } = node;
            if (
              (parent.type === "CallExpression" && parent.callee === node) ||
              memberPropertyName(node) !== "randomUUID" ||
              (parent.type === "AssignmentExpression" &&
                parent.left === node) ||
              !isCryptoReceiver(context, node.object) ||
              isFeatureProbe(context, node)
            ) {
              return;
            }
            context.report({ node, messageId: "noCryptoRandomUuid" });
          },
          CallExpression(node) {
            const callee = node.callee;
            if (callee.type === "Identifier") {
              const binding = directValueImport(context, callee);
              if (
                binding?.imported === "randomUUID" &&
                CRYPTO_MODULES.has(binding.source)
              ) {
                context.report({ node, messageId: "noCryptoRandomUuid" });
              }
              return;
            }
            if (callee.type !== "MemberExpression") {
              return;
            }
            const method = memberPropertyName(callee);
            if (method !== null && DIRECT_UUID_GENERATORS.has(method)) {
              const binding = resolveImportedExpressionForEnforcement(
                context,
                callee.object,
              );
              if (
                binding?.source === "uuid" &&
                (binding.imported === NAMESPACE_IMPORT ||
                  binding.imported === "default")
              ) {
                context.report({
                  node,
                  messageId: "noDirectUuidGeneratorCall",
                  data: { generator: method },
                });
              }
              return;
            }
            if (method !== "randomUUID") {
              return;
            }

            if (
              !node.optional &&
              node.arguments.length === 0 &&
              !callee.optional &&
              !callee.computed &&
              isBunApiRuntimeFile(context) &&
              isAmbientCrypto(context, callee.object) &&
              !isNameShadowed(context.sourceCode.getScope(node), "Bun") &&
              context.sourceCode.getCommentsInside(node).length === 0
            ) {
              context.report({
                node,
                messageId: "noCryptoRandomUuid",
                fix: (fixer) => fixer.replaceText(node, "Bun.randomUUIDv7()"),
              });
              return;
            }

            context.report({
              node,
              messageId: "noCryptoRandomUuid",
            });
          },
        };
      },
    },
  },
} satisfies Plugin;
