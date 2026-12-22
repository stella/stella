import type { ESTree } from "@oxlint/plugins";

import { resolveApiClientReceiverRoot } from "./api-client-chain.ts";
import {
  canonicalModuleId,
  type ImportedFromOptions,
  isAstNode,
  isIdentifier,
  isIdentifierReference,
  memberPropertyName,
  repoRelativeFilename,
  resolveChainRootName,
  resolveImportedExpressionForEnforcement,
  resolveVariable,
  unwrapExpression,
} from "./utils.ts";

type RuleContext = ImportedFromOptions["context"];

const FETCH_MODULES = new Set([
  "@stll/fetch",
  "packages/fetch/src",
  "apps/api/src/lib/auth/authorized-outbound-fetch",
  "apps/api/src/lib/observability/operator-endpoint-fetch",
  "apps/api/src/lib/redirect-fetch",
  "apps/api/src/handlers/case-law/ingestion/adapters/retry",
  "packages/case-law-adapters/src/retry",
  "@stll/case-law-adapters/retry",
  "apps/api/src/handlers/case-law/ingestion/adapters/publisher-read",
  "packages/case-law-adapters/src/publisher-read",
  "@stll/case-law-adapters/publisher-read",
]);

const UNDICI_FETCH_EXPORTS = new Set(["fetch", "request", "stream"]);
const NODE_HTTP_MODULES = new Set(["http", "https", "node:http", "node:https"]);
const NODE_HTTP_METHODS = new Set(["get", "request"]);

const REMOTE_IO_MODULES = new Set([
  "apps/api/src/lib/s3",
  "apps/api/src/lib/s3-presign",
  "apps/api/src/lib/tanstack-ai-generate",
]);

const CLIENT_MODULES = new Set([
  "@stll/api-client",
  "@/lib/api",
  "apps/web/src/lib/api",
]);

const CLIENT_MODULE_PREFIX = "@aws-sdk/";
const GLOBAL_FETCH_OBJECTS = new Set(["globalThis", "window", "self"]);

const getType = (node: unknown): string | null =>
  isAstNode(node) ? node.type : null;

const getField = (node: unknown, field: string): unknown => {
  if (typeof node !== "object" || node === null || !(field in node)) {
    return null;
  }
  return Reflect.get(node, field);
};

const chainRootReference = (
  value: unknown,
): ESTree.IdentifierReference | null => {
  const expression = unwrapExpression(value);
  if (isIdentifierReference(expression)) {
    return expression;
  }
  if (expression?.type === "CallExpression") {
    return chainRootReference(expression.callee);
  }
  return expression?.type === "MemberExpression"
    ? chainRootReference(expression.object)
    : null;
};

const isAwsCommandSend = (node: unknown): boolean => {
  const callee = unwrapExpression(getField(node, "callee"));
  if (
    getType(callee) !== "MemberExpression" ||
    memberPropertyName(callee) !== "send"
  ) {
    return false;
  }
  const args = getField(node, "arguments");
  if (!Array.isArray(args) || args.length === 0) {
    return false;
  }
  const first = unwrapExpression(args[0]);
  return (
    getType(first) === "NewExpression" &&
    (resolveChainRootName(getField(first, "callee"))?.endsWith("Command") ??
      false)
  );
};

type NetworkCallDetectorOptions = {
  includeRemoteIoModules?: boolean;
};

/** Build the shared binding-aware network and object-storage call detector. */
export const createNetworkCallDetector = (
  context: RuleContext,
  options: NetworkCallDetectorOptions = {},
) => {
  const includeRemoteIoModules = options.includeRemoteIoModules === true;
  const isUnboundGlobal = (node: unknown): boolean => {
    if (!isIdentifierReference(node)) {
      return false;
    }
    const variable = resolveVariable(context, node);
    return variable === null || variable.defs.length === 0;
  };

  const isGlobalFetchCallee = (value: unknown): boolean => {
    const callee = unwrapExpression(value);
    if (isIdentifier(callee, "fetch")) {
      return isUnboundGlobal(callee);
    }
    if (
      callee?.type !== "MemberExpression" ||
      memberPropertyName(callee) !== "fetch"
    ) {
      return false;
    }
    const receiver = unwrapExpression(callee.object);
    return (
      isIdentifier(receiver) &&
      GLOBAL_FETCH_OBJECTS.has(receiver.name) &&
      isUnboundGlobal(receiver)
    );
  };

  return (node: unknown): boolean => {
    if (getType(node) !== "CallExpression") {
      return false;
    }
    if (
      isGlobalFetchCallee(getField(node, "callee")) ||
      isAwsCommandSend(node)
    ) {
      return true;
    }
    const filename = repoRelativeFilename(context);
    const canonicalSource = (source: string): string =>
      canonicalModuleId(source, filename);
    const matchesClientModule = (source: string): boolean =>
      CLIENT_MODULES.has(source) || CLIENT_MODULES.has(canonicalSource(source));
    const matchesNetworkImport = (
      source: string,
      calleeNode: unknown,
    ): boolean => {
      const canonical = canonicalSource(source);
      if (
        FETCH_MODULES.has(canonical) ||
        matchesClientModule(source) ||
        canonical.startsWith(CLIENT_MODULE_PREFIX) ||
        (includeRemoteIoModules && REMOTE_IO_MODULES.has(canonical))
      ) {
        return true;
      }
      if (canonical === "undici" || NODE_HTTP_MODULES.has(canonical)) {
        const directBinding = resolveImportedExpressionForEnforcement(
          context,
          calleeNode,
        );
        const unwrappedCallee = unwrapExpression(calleeNode);
        const methodName =
          directBinding?.imported && directBinding.imported !== "*"
            ? directBinding.imported
            : unwrappedCallee?.type === "MemberExpression"
              ? memberPropertyName(unwrappedCallee)
              : null;
        if (canonical === "undici") {
          return methodName !== null && UNDICI_FETCH_EXPORTS.has(methodName);
        }
        return methodName !== null && NODE_HTTP_METHODS.has(methodName);
      }
      return false;
    };
    const root = chainRootReference(node);
    const imported =
      root === null
        ? null
        : resolveImportedExpressionForEnforcement(context, root);
    if (
      imported !== null &&
      matchesNetworkImport(imported.source, getField(node, "callee"))
    ) {
      return true;
    }
    const receiverRoot = resolveApiClientReceiverRoot(context, root);
    const receiverImport =
      receiverRoot === null
        ? null
        : resolveImportedExpressionForEnforcement(context, receiverRoot);
    return (
      receiverImport !== null && matchesClientModule(receiverImport.source)
    );
  };
};
