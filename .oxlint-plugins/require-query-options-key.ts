// Exact cache access must retain the queryOptions data tag. A separate key
// factory plus getQueryData<T>/setQueryData<T> restates the producer's contract
// without checking it. Prefix-based cache filters still use key factories.
//
// This is a syntax guard, not a TypeScript checker: it follows const aliases,
// queryKey destructuring, and conditional branches within the file. Imported
// options/factories and inferred iteration values are trusted at `.queryKey`;
// check:query-cache-types verifies their actual TanStack tags across imports.
// Local factories
// must return options on every explicit return path. Bare objects, key assertions,
// widened key aliases, and mutable aliases are rejected. Generic helpers may
// accept a DataTag parameter from TanStack; that boundary requires a tagged
// key structurally, without rebuilding a query just to access its cache.
// Static getQueryData/setQueryData member calls are covered regardless of the
// receiver name. Dynamic method dispatch and cross-file alias tracing are not.
//
// getQueryState carries the same data next to metadata that has no producer
// type (status, error, isInvalidated). A read that provably stays on that
// metadata may use any key, such as one yielded by a prefix iteration; reading
// `.data`, or handing the whole state on, needs the options-derived key.

import type { Plugin } from "@oxlint/plugins";

import {
  type AstNode,
  getPropertyName,
  isAstNode,
  isIdentifierReference,
  isStringLiteral,
  memberPropertyName,
  patternKeyFor,
  resolveVariable,
  TRANSPARENT_WRAPPERS,
} from "./utils.ts";

const CACHE_METHODS = new Set(["getQueryData", "setQueryData"]);
const STATE_METHOD = "getQueryState";
const TANSTACK_MODULES = new Set([
  "@tanstack/react-query",
  "@tanstack/query-core",
]);

const staticPropertyName = (node) =>
  node.computed && !isStringLiteral(node.property ?? node.key)
    ? null
    : getPropertyName(node.property ?? node.key);

const resolveLocalType = ({
  annotation,
  context,
  seen = new Set<unknown>(),
}) => {
  const type =
    annotation?.type === "TSTypeAnnotation"
      ? annotation.typeAnnotation
      : annotation;
  if (type?.type !== "TSTypeReference" || type.typeName.type !== "Identifier") {
    return type;
  }
  const variable = resolveVariable(context, type.typeName);
  const definition = variable?.defs.at(0);
  if (
    definition?.node.type !== "TSTypeAliasDeclaration" ||
    seen.has(variable)
  ) {
    return type;
  }
  seen.add(variable);
  return resolveLocalType({
    annotation: definition.node.typeAnnotation,
    context,
    seen,
  });
};

const isDataTagType = (annotation, context): boolean => {
  const type = resolveLocalType({ annotation, context });
  if (type?.type !== "TSTypeReference" || type.typeName.type !== "Identifier") {
    return false;
  }
  const definition = resolveVariable(context, type.typeName)?.defs.at(0);
  return (
    definition?.type === "ImportBinding" &&
    definition.node.type === "ImportSpecifier" &&
    getPropertyName(definition.node.imported) === "DataTag" &&
    definition.parent?.type === "ImportDeclaration" &&
    TANSTACK_MODULES.has(definition.parent.source.value)
  );
};

// Parameter bindings may be direct or destructured from an inline contract.
const parameterAnnotation = (identifier, context) => {
  if (identifier.typeAnnotation) {
    return identifier.typeAnnotation;
  }
  const property = identifier.parent;
  const pattern = property?.parent;
  if (property?.type !== "Property" || pattern?.type !== "ObjectPattern") {
    return null;
  }
  const annotation = resolveLocalType({
    annotation: pattern.typeAnnotation,
    context,
  });
  if (annotation?.type !== "TSTypeLiteral") {
    return null;
  }
  return annotation.members.find(
    (member) =>
      member.type === "TSPropertySignature" &&
      staticPropertyName(member) === staticPropertyName(property),
  )?.typeAnnotation;
};

const isReactCallback = (callee, context): boolean => {
  if (callee.type !== "Identifier") {
    return false;
  }
  const definition = resolveVariable(context, callee)?.defs.at(0);
  return (
    definition?.type === "ImportBinding" &&
    definition.node.type === "ImportSpecifier" &&
    getPropertyName(definition.node.imported) === "useCallback" &&
    definition.parent?.type === "ImportDeclaration" &&
    definition.parent.source.value === "react"
  );
};

// Imported factories and inferred iteration values are module boundaries.
// Local aliases and object members must resolve to their actual definitions.
const resolveOptionsValue = ({ node, context, seen }) => {
  if (!node) {
    return null;
  }
  if (
    node.type === "TSSatisfiesExpression" ||
    node.type === "TSNonNullExpression"
  ) {
    return resolveOptionsValue({ node: node.expression, context, seen });
  }
  if (node.type === "CallExpression" && isReactCallback(node.callee, context)) {
    return resolveOptionsValue({ node: node.arguments.at(0), context, seen });
  }
  if (node.type === "Identifier") {
    const variable = resolveVariable(context, node);
    if (!variable || seen.has(variable) || variable.defs.length !== 1) {
      return null;
    }
    seen.add(variable);
    const definition = variable.defs.at(0);
    if (definition === undefined) {
      return null;
    }
    if (definition.type === "ImportBinding") {
      return { type: "boundary" } as const;
    }
    if (definition.node.type === "FunctionDeclaration") {
      return { type: "local", node: definition.node } as const;
    }
    if (
      definition.node.type !== "VariableDeclarator" ||
      definition.parent?.type !== "VariableDeclaration" ||
      definition.parent.kind !== "const" ||
      definition.node.id.typeAnnotation
    ) {
      return null;
    }
    if (definition.parent.parent.type === "ForOfStatement") {
      return { type: "boundary" } as const;
    }
    if (definition.node.id.type !== "Identifier") {
      return null;
    }
    return resolveOptionsValue({ node: definition.node.init, context, seen });
  }
  if (node.type === "MemberExpression") {
    const object = resolveOptionsValue({ node: node.object, context, seen });
    if (object?.type === "boundary") {
      return object;
    }
    if (object?.node.type !== "ObjectExpression") {
      return null;
    }
    const name = staticPropertyName(node);
    if (name === null) {
      return null;
    }
    const property = object.node.properties.find(
      (candidate) =>
        candidate.type === "Property" && staticPropertyName(candidate) === name,
    );
    return resolveOptionsValue({ node: property?.value, context, seen });
  }
  return { type: "local", node } as const;
};

const FUNCTION_NODES = new Set([
  "ArrowFunctionExpression",
  "FunctionExpression",
  "FunctionDeclaration",
]);

// Only statement children can contain returns belonging to this function.
// Nested callbacks' returns must never certify their enclosing factory.
const outerReturns = (node): unknown[] => {
  if (!node || FUNCTION_NODES.has(node.type)) {
    return [];
  }
  if (node.type === "ReturnStatement") {
    return [node.argument];
  }
  const returns: unknown[] = [];
  for (const key of [
    "body",
    "consequent",
    "alternate",
    "cases",
    "block",
    "handler",
    "finalizer",
  ]) {
    const child = node[key];
    for (const statement of Array.isArray(child) ? child : [child]) {
      for (const item of outerReturns(statement)) {
        returns.push(item);
      }
    }
  }
  return returns;
};

const isOptionsSource = ({ node, context, seen }): boolean => {
  const source = resolveOptionsValue({ node, context, seen });
  if (!source) {
    return false;
  }
  if (source.type === "boundary") {
    return true;
  }
  if (source.node.type === "ConditionalExpression") {
    return (
      isOptionsSource({
        node: source.node.consequent,
        context,
        seen: new Set(seen),
      }) &&
      isOptionsSource({
        node: source.node.alternate,
        context,
        seen: new Set(seen),
      })
    );
  }
  if (source.node.type !== "CallExpression") {
    return false;
  }
  const factory = resolveOptionsValue({
    node: source.node.callee,
    context,
    seen,
  });
  if (!factory) {
    return false;
  }
  if (factory.type === "boundary") {
    return true;
  }
  if (!FUNCTION_NODES.has(factory.node.type) || factory.node.returnType) {
    return false;
  }
  const body = factory.node.body;
  const returns = body.type === "BlockStatement" ? outerReturns(body) : [body];
  return (
    returns.length > 0 &&
    returns.every((value) =>
      isOptionsSource({ node: value, context, seen: new Set(seen) }),
    )
  );
};

const isOptionsKey = ({
  node,
  context,
  seen = new Set<unknown>(),
}): boolean => {
  if (!node) {
    return false;
  }
  if (
    node.type === "TSSatisfiesExpression" ||
    node.type === "TSNonNullExpression"
  ) {
    return isOptionsKey({ node: node.expression, context, seen });
  }
  if (node.type === "ConditionalExpression") {
    return (
      isOptionsKey({ node: node.consequent, context, seen: new Set(seen) }) &&
      isOptionsKey({ node: node.alternate, context, seen: new Set(seen) })
    );
  }
  if (node.type === "MemberExpression") {
    return (
      staticPropertyName(node) === "queryKey" &&
      isOptionsSource({ node: node.object, context, seen })
    );
  }
  if (node.type !== "Identifier") {
    return false;
  }
  const variable = resolveVariable(context, node);
  if (!variable || seen.has(variable) || variable.defs.length !== 1) {
    return false;
  }
  seen.add(variable);
  const definition = variable.defs.at(0);
  if (definition === undefined) {
    return false;
  }
  if (definition.type === "Parameter") {
    return isDataTagType(
      parameterAnnotation(definition.name, context),
      context,
    );
  }
  if (
    definition.node.type !== "VariableDeclarator" ||
    definition.parent?.type !== "VariableDeclaration" ||
    definition.parent.kind !== "const"
  ) {
    return false;
  }
  const binding = definition.node.id;
  if (binding.typeAnnotation) {
    return false;
  }
  if (binding.type === "Identifier") {
    return isOptionsKey({ node: definition.node.init, context, seen });
  }
  if (binding.type !== "ObjectPattern") {
    return false;
  }
  return (
    binding.properties.some(
      (property) =>
        property.type === "Property" &&
        staticPropertyName(property) === "queryKey" &&
        property.value.type === "Identifier" &&
        property.value.name === node.name,
    ) && isOptionsSource({ node: definition.node.init, context, seen })
  );
};

const COMPARISONS = new Set(["===", "!==", "==", "!="]);

/** Whether everything read from a query state value is non-data metadata. */
const readsOnlyMetadata = (
  node: AstNode,
  context,
  seen = new Set<unknown>(),
): boolean => {
  let current = node;
  let parent = isAstNode(node.parent) ? node.parent : null;
  while (parent !== null && TRANSPARENT_WRAPPERS.has(parent.type)) {
    current = parent;
    parent = isAstNode(parent.parent) ? parent.parent : null;
  }
  if (parent === null) {
    return false;
  }
  switch (parent.type) {
    case "MemberExpression": {
      const name = memberPropertyName(parent);
      return parent.object === current && name !== null && name !== "data";
    }
    case "BinaryExpression":
      return COMPARISONS.has(String(parent.operator));
    case "UnaryExpression":
      return parent.operator === "!";
    case "ExpressionStatement":
      return true;
    case "IfStatement":
      return parent.test === current;
    case "ConditionalExpression":
      // The test only asks whether an entry exists; a branch is the value.
      return parent.test === current;
    case "VariableDeclarator": {
      const binding = parent.id;
      if (isAstNode(binding) && binding.type === "ObjectPattern") {
        const properties: unknown[] = Array.isArray(binding.properties)
          ? binding.properties
          : [];
        return properties.every((property) => {
          if (!isAstNode(property) || property.type !== "Property") {
            return false;
          }
          const value = isAstNode(property.value) ? property.value : null;
          const name = patternKeyFor(
            binding,
            value?.type === "AssignmentPattern" ? value.left : value,
          );
          return name !== null && name !== "data";
        });
      }
      if (!isIdentifierReference(binding)) {
        return false;
      }
      const variable = resolveVariable(context, binding);
      if (variable === null || seen.has(variable)) {
        return false;
      }
      seen.add(variable);
      return variable.references.every(
        (reference) =>
          reference.init ||
          (reference.isRead() &&
            isAstNode(reference.identifier) &&
            readsOnlyMetadata(reference.identifier, context, seen)),
      );
    }
    default:
      return false;
  }
};

export default {
  meta: { name: "require-query-options-key" },
  rules: {
    "require-query-options-key": {
      meta: {
        type: "problem",
        messages: {
          optionsKey:
            "Use the query options' .queryKey (or an inferred const alias) for exact cache access. Bare keys lose the producer's data type; keep key factories for prefix invalidation.",
          inferredData:
            "Infer cache data from the query options' .queryKey; explicit getQueryData/getQueryState/setQueryData type arguments can drift from the producer.",
        },
      },
      createOnce(context) {
        return {
          CallExpression(node) {
            const callee = node.callee;
            if (callee.type !== "MemberExpression") {
              return;
            }
            const method = staticPropertyName(callee);
            if (
              method === null ||
              (method !== STATE_METHOD && !CACHE_METHODS.has(method))
            ) {
              return;
            }
            if (node.typeArguments?.params.length) {
              context.report({ node, messageId: "inferredData" });
              return;
            }
            if (!isOptionsKey({ node: node.arguments.at(0), context })) {
              if (
                method === STATE_METHOD &&
                isAstNode(node) &&
                readsOnlyMetadata(node, context)
              ) {
                return;
              }
              context.report({ node, messageId: "optionsKey" });
            }
          },
        };
      },
    },
  },
} satisfies Plugin;
