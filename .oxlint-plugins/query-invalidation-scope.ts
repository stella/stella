import type { Plugin } from "@oxlint/plugins";

import { guardEnforcesLine } from "../scripts/guard-rollouts.ts";
import {
  type AstNode,
  type FilenameContext,
  filenameForContext,
  getPropertyName,
  isAstNode,
  isIdentifier,
  isIdentifierReference,
  isImportedFrom,
  memberPropertyName,
  repoRelativeFilename,
  resolveVariable,
  type ScopeContext,
  stableInitializer,
  staticStringValue,
  unwrapExpression,
} from "./utils.ts";

// Entity-root refreshes mark every cached entity detail of the matter stale, so
// one edit refetches details nobody changed. The rule reads the filter's
// `queryKey`, through stable local aliases and conditional branches, and
// requires the owned collection predicate whenever it can be the bare root.
//
// Flags:
//   queryClient.invalidateQueries({ queryKey: entitiesKeys.all(workspaceId) })
//   const queryKey = entitiesKeys.all(workspaceId);
//   queryClient.refetchQueries({ queryKey })
//
// Allows:
//   invalidateQueries({ queryKey: entitiesKeys.detail(workspaceId, entityId) })
//   invalidateQueries({ queryKey: [...entitiesKeys.all(workspaceId), "files"] })
//   invalidateQueries({
//     queryKey: entitiesKeys.all(workspaceId),
//     predicate: ({ queryKey }) => isEntityCollectionQueryKey(queryKey),
//   })
//   invalidateEveryEntity({ queryClient, workspaceId }) // changes all of them
//
// A key received as a parameter or built by another module's helper is not
// traced; the helper's own module is checked when it refreshes there.

// Every module that hands out the entity key factory.
const ENTITY_KEYS_MODULES = [
  "apps/web/src/lib/workspaces/queries/entities.logic",
  "apps/web/src/lib/workspaces/queries/entities",
];
const ROOT_KEY_MODULES = [
  "apps/web/src/lib/workspaces/queries/entity-keys.logic",
];
const ENTITY_KEYS = new Set(["entitiesKeys"]);
const ROOT_KEY = new Set(["entitiesRootKey"]);
const COLLECTION_PREDICATE = new Set(["isEntityCollectionQueryKey"]);
/** The one function that refreshes a whole matter; callers name that intent. */
const EVERY_ENTITY_OWNER = {
  file: "apps/web/src/lib/workspaces/queries/entity-refresh.logic.ts",
  name: "invalidateEveryEntity",
};
const REFRESH_METHODS = new Set([
  "invalidateQueries",
  "refetchQueries",
  "resetQueries",
]);

type RuleContext = ScopeContext & FilenameContext;

const propertyName = (node: AstNode) =>
  node.computed
    ? staticStringValue(node.key ?? node.property)
    : getPropertyName(node.key ?? node.property);

const objectProperty = (node: unknown, name: string): AstNode | undefined => {
  if (
    !isAstNode(node) ||
    node.type !== "ObjectExpression" ||
    !Array.isArray(node.properties)
  ) {
    return undefined;
  }
  // A later spread can replace a proven predicate.
  let found: AstNode | undefined;
  for (const property of node.properties) {
    if (!isAstNode(property)) {
      continue;
    }
    if (property.type === "SpreadElement") {
      found = undefined;
    }
    if (property.type === "Property" && propertyName(property) === name) {
      found = property;
    }
  }
  return found;
};

// The value a stable local alias holds, or the expression itself.
const localValue = (context: RuleContext, node: unknown): AstNode | null => {
  const seen = new Set<unknown>();
  let current = unwrapExpression(node);
  while (isIdentifierReference(current) && !seen.has(current)) {
    seen.add(current);
    const variable = resolveVariable(context, current);
    const definition: unknown = variable?.defs.at(0)?.node;
    const initializer = variable === null ? null : stableInitializer(variable);
    // Destructuring reads a member of the initializer, not the value itself.
    if (
      initializer === null ||
      !isAstNode(definition) ||
      !isIdentifier(definition.id)
    ) {
      return current;
    }
    current = unwrapExpression(initializer);
  }
  return current;
};

const isEntityRootCall = (context: RuleContext, call: AstNode): boolean => {
  const callee = unwrapExpression(call.callee);
  if (
    isImportedFrom({
      context,
      node: callee,
      modules: ROOT_KEY_MODULES,
      names: ROOT_KEY,
    })
  ) {
    return true;
  }
  return (
    callee?.type === "MemberExpression" &&
    memberPropertyName(callee) === "all" &&
    isImportedFrom({
      context,
      node: callee.object,
      modules: ENTITY_KEYS_MODULES,
      names: ENTITY_KEYS,
    })
  );
};

/** Whether a key can be the bare entity root, with no narrowing segment. */
const canBeEntityRoot = (context: RuleContext, node: unknown): boolean => {
  const value = localValue(context, node);
  if (value === null) {
    return false;
  }
  switch (value.type) {
    case "CallExpression":
      return isEntityRootCall(context, value);
    case "ConditionalExpression":
      return (
        canBeEntityRoot(context, value.consequent) ||
        canBeEntityRoot(context, value.alternate)
      );
    case "LogicalExpression":
      return (
        canBeEntityRoot(context, value.left) ||
        canBeEntityRoot(context, value.right)
      );
    case "ArrayExpression": {
      const elements: unknown[] = Array.isArray(value.elements)
        ? value.elements
        : [];
      const only = elements.at(0);
      return (
        elements.length === 1 &&
        isAstNode(only) &&
        only.type === "SpreadElement" &&
        canBeEntityRoot(context, only.argument)
      );
    }
    default:
      return false;
  }
};

const hasCollectionPredicate = (
  context: RuleContext,
  options: unknown,
): boolean => {
  const predicate = unwrapExpression(
    objectProperty(options, "predicate")?.value,
  );
  if (
    !isAstNode(predicate) ||
    predicate.type !== "ArrowFunctionExpression" ||
    !Array.isArray(predicate.params)
  ) {
    return false;
  }
  const parameter = predicate.params.at(0);
  if (
    !isAstNode(parameter) ||
    parameter.type !== "ObjectPattern" ||
    !Array.isArray(parameter.properties)
  ) {
    return false;
  }
  const queryKey = parameter.properties.find(
    (property) =>
      isAstNode(property) &&
      property.type === "Property" &&
      propertyName(property) === "queryKey",
  );
  if (!isAstNode(queryKey) || !isIdentifier(queryKey.value)) {
    return false;
  }
  const body = unwrapExpression(predicate.body);
  return (
    isAstNode(body) &&
    body.type === "CallExpression" &&
    isImportedFrom({
      context,
      node: body.callee,
      modules: ENTITY_KEYS_MODULES,
      names: COLLECTION_PREDICATE,
    }) &&
    Array.isArray(body.arguments) &&
    body.arguments.length === 1 &&
    isIdentifier(body.arguments.at(0), queryKey.value.name)
  );
};

/** Whether a refresh is the body of the exported `invalidateEveryEntity`. */
const isInEveryEntityOwner = (context: RuleContext, node: unknown): boolean => {
  if (repoRelativeFilename(context) !== EVERY_ENTITY_OWNER.file) {
    return false;
  }
  let current = isAstNode(node) ? node.parent : null;
  while (isAstNode(current)) {
    if (
      current.type === "VariableDeclarator" &&
      isIdentifier(current.id, EVERY_ENTITY_OWNER.name)
    ) {
      return (
        isAstNode(current.parent) &&
        isAstNode(current.parent.parent) &&
        current.parent.parent.type === "ExportNamedDeclaration"
      );
    }
    current = current.parent;
  }
  return false;
};

// --- A read that refreshes itself --------------------------------------------
//
// `invalidateQueries` and `refetchQueries` start every matching read again and
// wait for them. Called inside a query function with a key that covers that
// query, the refresh reaches the read it runs in: the read waits for its own
// end, or cancels and restarts itself together with the answer it asked for.
//
// Flags:
//   queryKey: [...answerKeys.all(id), "poll"],
//   queryFn: async ({ client }) => {
//     await client.invalidateQueries({ queryKey: answerKeys.all(id) });
//   }
//
// Allows a key of its own, a refresh that a `predicate` narrows, that refetches
// nothing or that passes over running reads, and `resetQueries`, which ends the
// running read before it starts the next.
// Keys are compared as written, through local aliases and array spreads; two
// members of one key factory are not resolved against each other.
const SELF_REFRESH_RULE_NAME = "no-self-refresh";
const SELF_REFRESH_METHODS = new Set(["invalidateQueries", "refetchQueries"]);

type SourceTextContext = {
  sourceCode: { getText: (node: AstNode) => string };
};

type KeyElement = { text: string; node: AstNode };

/** The identifiers written in a node, in source order. */
const identifiersIn = (
  node: unknown,
): Parameters<typeof resolveVariable>[1][] => {
  if (Array.isArray(node)) {
    return node.flatMap(identifiersIn);
  }
  if (!isAstNode(node)) {
    return [];
  }
  return isIdentifierReference(node)
    ? [node]
    : Object.entries(node).flatMap(([key, child]) =>
        key === "parent" ? [] : identifiersIn(child),
      );
};

/** Written alike, and every name in them stands for the same variable. */
const isSameElement = (
  context: RuleContext,
  one: KeyElement,
  other: KeyElement | undefined,
): boolean => {
  if (other === undefined || one.text !== other.text) {
    return false;
  }
  const names = identifiersIn(other.node);
  return identifiersIn(one.node).every((identifier, index) => {
    const name = names[index];
    return (
      name !== undefined &&
      resolveVariable(context, identifier) === resolveVariable(context, name)
    );
  });
};

/** A key's elements as source text, with array spreads laid out in place. */
const keyElements = (
  context: RuleContext & SourceTextContext,
  node: unknown,
): KeyElement[] | null => {
  const value = localValue(context, node);
  if (value === null) {
    return null;
  }
  // Layout and trailing commas are not part of a key; text inside quotes is.
  const text = (part: AstNode) =>
    context.sourceCode
      .getText(part)
      .replaceAll(
        /("[^"]*"|'[^']*'|`[^`]*`)|\s+|,(?=\s*[)\]}])/gu,
        (_match, quoted: string | undefined) => quoted ?? "",
      );
  if (value.type !== "ArrayExpression" || !Array.isArray(value.elements)) {
    return [{ text: `...${text(value)}`, node: value }];
  }
  const elements: KeyElement[] = [];
  for (const element of value.elements) {
    if (!isAstNode(element)) {
      return null;
    }
    if (element.type !== "SpreadElement") {
      elements.push({ text: text(element), node: element });
      continue;
    }
    const spread = keyElements(context, element.argument);
    if (spread === null) {
      return null;
    }
    for (const part of spread) {
      elements.push(part);
    }
  }
  return elements;
};

/** The `queryKey` beside the query function a node runs in, if any. */
const enclosingQueryKey = (node: unknown): unknown => {
  let current = isAstNode(node) ? node.parent : null;
  while (isAstNode(current)) {
    if (current.type === "Property" && propertyName(current) === "queryFn") {
      return objectProperty(current.parent, "queryKey")?.value;
    }
    current = current.parent;
  }
  return undefined;
};

const refreshesItself = (
  context: RuleContext & SourceTextContext,
  node: AstNode,
  argument: unknown,
): boolean => {
  const filters = localValue(context, argument);
  const own = enclosingQueryKey(node);
  const refetchType = localValue(
    context,
    objectProperty(filters, "refetchType")?.value,
  );
  const fetchStatus = localValue(
    context,
    objectProperty(filters, "fetchStatus")?.value,
  );
  if (
    own === undefined ||
    objectProperty(filters, "predicate") !== undefined ||
    (refetchType?.type === "Literal" && refetchType.value === "none") ||
    // The read it runs in is fetching, so neither of these reaches it.
    (fetchStatus?.type === "Literal" &&
      (fetchStatus.value === "idle" || fetchStatus.value === "paused"))
  ) {
    return false;
  }
  const ownElements = keyElements(context, own);
  if (ownElements === null) {
    return false;
  }
  const refreshed = objectProperty(filters, "queryKey")?.value;
  if (refreshed === undefined) {
    // Filters without a key reach every read, this one included. Filters
    // built elsewhere are not resolved.
    return (
      argument === undefined ||
      (filters?.type === "ObjectExpression" &&
        Array.isArray(filters.properties) &&
        filters.properties.every(
          (property) => isAstNode(property) && property.type === "Property",
        ))
    );
  }
  const elements = keyElements(context, refreshed);
  if (elements === null) {
    return false;
  }
  const exact = localValue(context, objectProperty(filters, "exact")?.value);
  if (
    exact?.type === "Literal" &&
    exact.value === true &&
    elements.length !== ownElements.length
  ) {
    return false;
  }
  return elements.every((element, index) =>
    isSameElement(context, element, ownElements[index]),
  );
};

export default {
  meta: { name: "query-invalidation-scope" },
  rules: {
    "query-invalidation-scope": {
      meta: {
        type: "problem",
        schema: [],
        messages: {
          broadMutation:
            "This refreshes every cached entity detail of the matter. Call invalidateChangedEntities({ queryClient, workspaceId, entityIds }) with the entities the write changed, or pass isEntityCollectionQueryKey as the predicate and invalidate each changed entitiesKeys.detail separately. A change that reaches every entity of the matter calls invalidateEveryEntity({ queryClient, workspaceId }).",
        },
      },
      createOnce(context) {
        return {
          CallExpression(node) {
            const callee = unwrapExpression(node.callee);
            if (
              callee?.type !== "MemberExpression" ||
              !REFRESH_METHODS.has(memberPropertyName(callee) ?? "")
            ) {
              return;
            }
            const filters = localValue(context, node.arguments.at(0));
            // A later spread may replace the key; the root written here still
            // reaches the call when it does not.
            const key = Array.isArray(filters?.properties)
              ? filters.properties.findLast(
                  (property: unknown) =>
                    isAstNode(property) &&
                    property.type === "Property" &&
                    propertyName(property) === "queryKey",
                )?.value
              : undefined;
            if (
              canBeEntityRoot(context, key) &&
              !hasCollectionPredicate(context, filters) &&
              !isInEveryEntityOwner(context, node)
            ) {
              context.report({ node, messageId: "broadMutation" });
            }
          },
        };
      },
    },
    [SELF_REFRESH_RULE_NAME]: {
      meta: {
        type: "problem",
        schema: [],
        messages: {
          selfRefresh:
            "This refresh covers the query it runs in, so the read waits for itself or cancels itself and never ends. Give the query a key outside the one it refreshes, or narrow the refresh with a predicate.",
        },
      },
      createOnce(context) {
        return {
          CallExpression(node) {
            const callee = unwrapExpression(node.callee);
            if (
              isAstNode(node) &&
              callee?.type === "MemberExpression" &&
              SELF_REFRESH_METHODS.has(memberPropertyName(callee) ?? "") &&
              refreshesItself(context, node, node.arguments.at(0)) &&
              guardEnforcesLine({
                guard: SELF_REFRESH_RULE_NAME,
                file: filenameForContext(context),
                line: context.sourceCode.getLocFromIndex(node.range[0]).line,
              })
            ) {
              context.report({ node, messageId: "selfRefresh" });
            }
          },
        };
      },
    },
  },
} satisfies Plugin;
