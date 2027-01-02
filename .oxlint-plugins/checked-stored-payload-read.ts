// Bytes of a stored source payload are handed out by one reader, after they
// were compared with the digest their key names.
//
// `checkedPayloadReader` (`apps/api/src/lib/case-law/checked-payload-reader.ts`)
// takes the transport that reads a stored object and answers a reader that
// refuses a copy whose bytes are not the ones its key names. Every transport
// is named `read…StoredRaw…` or `create…StoredRaw…`; this rule keeps such a
// name from being used anywhere but inside that call.
//
// A tracked name may appear only
//   - inside the argument of `checkedPayloadReader(...)`, imported from its
//     owner;
//   - where it is bound to, or passed on under, another tracked name: an
//     option `readStoredRaw: readStoredRawFromS3`, a function
//     `readBackgroundStoredRaw` that calls one. Whoever calls that name is
//     held to the same rule;
//   - inside `Parameters<typeof …>` or a comparison, which read nothing.
//
// Everything else is reported, so an alias, a rename at import, a renamed
// option and a direct call all fail closed:
//   const bytes = await readStoredRawFromS3(key);        // reported
//   const { readStoredRawFromS3: load } = readers;       // reported
//   type Io = { read: typeof readAdmittedCaseLawStoredRaw };  // reported
//   checkedPayloadReader(async (key) => await readStoredRaw(key));  // fine
//
// Detection boundary: names only. A reader handed on inside a whole object
// (`{ ...readers }`) or reached through a computed key is not seen, and a
// helper's own parameter is the helper's business: what it returns must be
// bound to a tracked name again.

import type { Context, ESTree, Plugin } from "@oxlint/plugins";

import { guardEnforcesLine } from "../scripts/guard-rollouts.ts";
import {
  type AstNode,
  canonicalModuleId,
  directValueImport,
  filenameForContext,
  getPropertyName,
  isAstNode,
  isIdentifier,
  isIdentifierReference,
  repoRelativeFilename,
  staticStringValue,
  TRANSPARENT_WRAPPERS,
} from "./utils.ts";

const RULE_NAME = "checked-stored-payload-read";
const OWNER_MODULE = "apps/api/src/lib/case-law/checked-payload-reader";
const OWNER_CALL = "checkedPayloadReader";

const TRANSPORT = /^(?:read|create)[A-Za-z0-9]*StoredRaw/u;

/** Named alike, but they take bytes or answer a hash: none reads an object. */
const NOT_A_TRANSPORT: ReadonlySet<string> = new Set([
  "readStoredRawListing",
  "readStoredRawReparseResult",
  "readSourceFingerprintFromStoredRaw",
]);

const isTransportName = (name: string | null): boolean =>
  name !== null && TRANSPORT.test(name) && !NOT_A_TRANSPORT.has(name);

/** Static property key of a `Property` node, or null when dynamic. */
const propertyKey = (property: AstNode): string | null =>
  property.computed === true
    ? staticStringValue(property.key)
    : getPropertyName(property.key);

/** Whether a single binding target (`x`, `x = d`) binds a tracked name. */
const bindsTrackedIdentifier = (target: unknown): boolean => {
  if (!isAstNode(target)) {
    return false;
  }
  if (isIdentifier(target)) {
    return isTransportName(target.name);
  }
  return target.type === "AssignmentPattern"
    ? bindsTrackedIdentifier(target.left)
    : false;
};

/** Whether every binding a pattern introduces has a tracked name. */
const bindsOnlyTransports = (target: unknown): boolean => {
  if (!isAstNode(target)) {
    return false;
  }
  if (isIdentifier(target)) {
    return isTransportName(target.name);
  }
  if (target.type === "AssignmentPattern") {
    return bindsOnlyTransports(target.left);
  }
  return (
    target.type === "ObjectPattern" &&
    Array.isArray(target.properties) &&
    target.properties.length > 0 &&
    target.properties.every(
      (property: unknown) =>
        isAstNode(property) &&
        property.type === "Property" &&
        bindsOnlyTransports(property.value),
    )
  );
};

/**
 * Whether `use`, reached from an initializer along `path` (from the
 * initializer root down to `use`), flows into a tracked binding in `target`.
 * Destructured object literals are matched property by property so one tracked
 * binding never admits its neighbours.
 */
const bindsValueToTransport = (
  target: unknown,
  path: readonly AstNode[],
  startIndex = 0,
): boolean => {
  if (!isAstNode(target)) {
    return false;
  }
  if (target.type === "AssignmentPattern") {
    return bindsValueToTransport(target.left, path, startIndex);
  }
  if (isIdentifier(target)) {
    return isTransportName(target.name);
  }
  if (target.type !== "ObjectPattern" || !Array.isArray(target.properties)) {
    return false;
  }
  let index = startIndex;
  while (index + 1 < path.length) {
    const node = path[index];
    if (node === undefined || !TRANSPARENT_WRAPPERS.has(node.type)) {
      break;
    }
    index += 1;
  }
  const value = path[index];
  if (value === undefined) {
    return false;
  }
  if (value.type !== "ObjectExpression") {
    return bindsOnlyTransports(target);
  }
  const entry = path[index + 1];
  if (entry === undefined) {
    return false;
  }
  if (entry.type === "SpreadElement") {
    return bindsOnlyTransports(target);
  }
  if (entry.type !== "Property" || path[index + 2] !== entry.value) {
    return false;
  }
  const key = propertyKey(entry);
  if (key === null) {
    return false;
  }
  for (let i = target.properties.length - 1; i >= 0; i -= 1) {
    const property: unknown = target.properties[i];
    if (
      isAstNode(property) &&
      property.type === "Property" &&
      propertyKey(property) === key
    ) {
      return bindsValueToTransport(property.value, path, index + 2);
    }
  }
  return false;
};

/** Whether `child`, a part of `parent`, is bound to a tracked name there. */
const bindsToTransport = (
  parent: AstNode,
  child: AstNode,
  descending: readonly AstNode[],
): boolean => {
  switch (parent.type) {
    case "VariableDeclarator":
      return child === parent.init
        ? bindsValueToTransport(parent.id, descending.toReversed())
        : bindsTrackedIdentifier(parent.id);
    case "AssignmentPattern":
    case "AssignmentExpression":
      return child === parent.right
        ? bindsValueToTransport(parent.left, descending.toReversed())
        : bindsTrackedIdentifier(parent.left);
    case "FunctionDeclaration":
    case "FunctionExpression":
      return bindsTrackedIdentifier(parent.id);
    case "Property":
      // A pattern renames: `{ readStoredRaw: load }` leaves `load` untracked.
      return isAstNode(parent.parent) && parent.parent.type === "ObjectPattern"
        ? !(
            parent.computed === true &&
            child === parent.key &&
            staticStringValue(parent.key) === null
          ) && bindsTrackedIdentifier(parent.value)
        : parent.computed !== true &&
            isTransportName(getPropertyName(parent.key));
    case "TSPropertySignature":
    case "TSMethodSignature":
      return (
        parent.computed !== true && isTransportName(getPropertyName(parent.key))
      );
    case "ImportSpecifier":
      return isTransportName(getPropertyName(parent.local));
    case "ExportSpecifier":
      return isTransportName(getPropertyName(parent.exported));
    case "Identifier":
      // The type annotation of a tracked parameter or variable.
      return child !== parent && isTransportName(getPropertyName(parent));
    default:
      return false;
  }
};

const isOwnerCall = (context: Context, node: AstNode): boolean => {
  if (
    node.type !== "CallExpression" ||
    !isIdentifierReference(node.callee) ||
    node.callee.name !== OWNER_CALL
  ) {
    return false;
  }
  const imported = directValueImport(context, node.callee);
  return (
    imported?.imported === OWNER_CALL &&
    canonicalModuleId(imported.source, repoRelativeFilename(context)) ===
      OWNER_MODULE
  );
};

const isParametersType = (node: AstNode): boolean =>
  node.type === "TSTypeReference" && isIdentifier(node.typeName, "Parameters");

const isAdmitted = (context: Context, use: AstNode): boolean => {
  const descending: AstNode[] = [use];
  let child = use;
  while (isAstNode(child.parent)) {
    const { parent } = child;
    if (
      bindsToTransport(parent, child, descending) ||
      isParametersType(parent) ||
      (isOwnerCall(context, parent) && child !== parent.callee)
    ) {
      return true;
    }
    descending.push(parent);
    child = parent;
  }
  return false;
};

/** A plain parameter of that name, or a comparison that reads nothing. */
const isNoUse = (node: AstNode): boolean => {
  const member = isAstNode(node.parent) ? node.parent : null;
  // `options.readStoredRaw === undefined` compares the member.
  const parent =
    member?.type === "MemberExpression" && isAstNode(member.parent)
      ? member.parent
      : member;
  if (parent === null) {
    return false;
  }
  return (
    ((parent.type === "ArrowFunctionExpression" ||
      parent.type === "FunctionDeclaration" ||
      parent.type === "FunctionExpression") &&
      Array.isArray(parent.params) &&
      parent.params.includes(node)) ||
    parent.type === "TSFunctionType" ||
    parent.type === "BinaryExpression"
  );
};

/**
 * A string that reaches a reader: `readers["readStoredRaw"]`, a pattern's
 * quoted key, or the type `Readers["readStoredRaw"]`. Any other string, such
 * as the keys of a `Pick`, only names one.
 */
const isKeyString = (node: AstNode): boolean => {
  const { parent } = node;
  if (!isAstNode(parent)) {
    return false;
  }
  return (
    (parent.type === "MemberExpression" && parent.property === node) ||
    (parent.type === "Property" && parent.key === node) ||
    (parent.type === "TSLiteralType" &&
      isAstNode(parent.parent) &&
      parent.parent.type === "TSIndexedAccessType")
  );
};

/**
 * Changed lines during the dated rollout. A line under this rule's own
 * directive is judged at any time, or its directive would count as unused
 * as soon as the line is no longer part of a change.
 */
const isEnforced = (context: Context, node: ESTree.Node): boolean => {
  const { line } = context.sourceCode.getLocFromIndex(node.range[0]);
  return (
    context.sourceCode.lines
      .at(line - 2)
      ?.includes(`${RULE_NAME}/${RULE_NAME}`) === true ||
    guardEnforcesLine({
      guard: RULE_NAME,
      file: filenameForContext(context),
      line,
    })
  );
};

export default {
  meta: { name: RULE_NAME },
  rules: {
    "checked-stored-payload-read": {
      meta: {
        type: "problem",
        messages: {
          unchecked:
            "`{{name}}` hands out stored payload bytes nothing has compared with their key. Read through checkedPayloadReader(...) (@/api/lib/case-law/checked-payload-reader), or pass the reader on under a read…StoredRaw name.",
        },
      },
      createOnce(context) {
        const check = (node: ESTree.Node, name: string | null) => {
          if (
            !isAstNode(node) ||
            name === null ||
            !isTransportName(name) ||
            isNoUse(node) ||
            isAdmitted(context, node) ||
            !isEnforced(context, node)
          ) {
            return;
          }
          context.report({
            node,
            messageId: "unchecked",
            data: { name },
          });
        };
        const checkKey = (node: ESTree.Node) => {
          if (isAstNode(node) && isKeyString(node)) {
            check(node, staticStringValue(node));
          }
        };
        return {
          Identifier(node) {
            check(node, node.name);
          },
          Literal(node) {
            checkKey(node);
          },
          TemplateLiteral(node) {
            checkKey(node);
          },
        };
      },
    },
  },
} satisfies Plugin;
