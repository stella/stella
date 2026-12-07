// A library item (template, agent skill, style set, playbook, clause) records
// who last changed it in `updated_by`, beside `updated_at`. A write that moves
// one without the other shows a stale person next to a fresh time, so every
// Drizzle `.insert(<table>)` and `.update(<table>)` on these tables must name
// its editor:
//
//   - `.set({ ...libraryEdit(editorId), ... })`, or both `updatedBy` and
//     `updatedAt` in the `.set()` object; an `updatedBy` in the `.values()`
//     object. Directly, through a `const` holding the object literal, or in
//     each element an array or `.map()` builds. `updatedBy: null` (or
//     `undefined`) names no one;
//   - an `onConflictDoUpdate({ set })` on such an insert names both too, also
//     when the insert builder is held in a variable and continued there;
//   - a write no person makes (a counter, a derived column, storage cleanup)
//     carries `// last-editor: none - <reason>` in the line comments directly
//     above the write, with a reason of at least three words, and leaves
//     `updatedAt` alone: the time a list shows belongs to the editor beside
//     it.
//
// Anything the rule cannot see through (a payload built elsewhere, a table
// held in a local or a parameter, a builder handed elsewhere) is reported:
// fail closed, then write it where the rule can read it.
// `apps/api/src/lib/library/last-editor.ts` owns the write helper and the
// read side.

import type { Context } from "@oxlint/plugins";
import { eslintCompatPlugin } from "@oxlint/plugins";

import {
  type AstNode,
  isAstNode,
  isDatabaseWriteCall,
  isIdentifier,
  isIdentifierReference,
  memberPropertyName,
  resolveImport,
  resolveVariable,
  stableInitializer,
  unwrapExpression,
} from "./utils.ts";

const LIBRARY_TABLES: ReadonlySet<string> = new Set([
  "agentSkills",
  "clauses",
  "playbookDefinitions",
  "styleSets",
  "templates",
]);
const SCHEMA_MODULE = (moduleId: string) =>
  moduleId === "apps/api/src/db/schema" ||
  moduleId.startsWith("apps/api/src/db/schema/");
const STAMP_HELPER = "libraryEdit";
const EDITOR_KEY = "updatedBy";
const TIME_KEY = "updatedAt";
type StampKey = typeof EDITOR_KEY | typeof TIME_KEY;
const NONE_DIRECTIVE = /^\s*last-editor:\s*none\s*-\s*(?<reason>.+)$/u;
const MIN_REASON_WORDS = 3;
const MAX_RESOLVE_DEPTH = 4;

type RuleContext = Context;

type TableTarget = "library" | "other" | "unresolved";

// Which table a write targets, through aliased and namespace imports. A table
// the rule cannot trace to a module export (a local, a parameter, a call
// result) is unresolved.
const tableTarget = (context: RuleContext, node: unknown): TableTarget => {
  const resolved = resolveImport(context, node);
  if (resolved === null) {
    return "unresolved";
  }
  return SCHEMA_MODULE(resolved.moduleId) &&
    LIBRARY_TABLES.has(resolved.imported)
    ? "library"
    : "other";
};

const propertyKeyName = (property: AstNode): string | null => {
  if (property.computed === true) {
    return null;
  }
  const key = unwrapExpression(property.key);
  if (isIdentifier(key)) {
    return key.name;
  }
  return key?.type === "Literal" && typeof key.value === "string"
    ? key.value
    : null;
};

const isStampCall = (node: unknown): boolean => {
  const call = unwrapExpression(node);
  if (call?.type !== "CallExpression") {
    return false;
  }
  const callee = unwrapExpression(call.callee);
  return isIdentifier(callee) && callee.name === STAMP_HELPER;
};

// `null`, `undefined`, `void x`, or a conditional with such a branch: a value
// that can name no one.
const canBeAbsent = (node: unknown): boolean => {
  const value = unwrapExpression(node);
  if (value === null) {
    return true;
  }
  if (value.type === "Literal") {
    return value.value === null;
  }
  if (isIdentifier(value)) {
    return value.name === "undefined";
  }
  if (value.type === "UnaryExpression") {
    return value.operator === "void";
  }
  if (value.type === "ConditionalExpression") {
    return canBeAbsent(value.consequent) || canBeAbsent(value.alternate);
  }
  if (value.type === "LogicalExpression") {
    return canBeAbsent(value.right);
  }
  return false;
};

/** The expression a callback returns, when it is a single one. */
const returnedExpression = (fn: AstNode): unknown => {
  const body = unwrapExpression(fn.body);
  if (body === null) {
    return null;
  }
  if (body.type !== "BlockStatement") {
    return body;
  }
  const statements = Array.isArray(body.body) ? body.body : [];
  const last: unknown = statements.at(-1);
  return isAstNode(last) && last.type === "ReturnStatement"
    ? last.argument
    : null;
};

const mapCallback = (call: AstNode): AstNode | null => {
  const callee = unwrapExpression(call.callee);
  const callback = Array.isArray(call.arguments)
    ? unwrapExpression(call.arguments.at(0))
    : null;
  return callee?.type === "MemberExpression" &&
    memberPropertyName(callee) === "map" &&
    callback !== null &&
    (callback.type === "ArrowFunctionExpression" ||
      callback.type === "FunctionExpression")
    ? callback
    : null;
};

const stableValue = (context: RuleContext, identifier: AstNode): unknown => {
  if (!isIdentifierReference(identifier)) {
    return null;
  }
  const variable = resolveVariable(context, identifier);
  return variable === null ? null : stableInitializer(variable);
};

// Whether a `.set()` / `.values()` payload surely writes `key`, with a value
// that names someone for the editor.
const surelyWrites = (
  context: RuleContext,
  node: unknown,
  key: StampKey,
  depth = 0,
): boolean => {
  const payload = unwrapExpression(node);
  if (payload === null || depth > MAX_RESOLVE_DEPTH) {
    return false;
  }
  switch (payload.type) {
    case "ObjectExpression": {
      const properties = Array.isArray(payload.properties)
        ? payload.properties
        : [];
      // The last write of the key wins, as in the object it builds.
      let named = false;
      for (const property of properties) {
        if (!isAstNode(property)) {
          continue;
        }
        if (property.type === "SpreadElement") {
          if (
            isStampCall(property.argument) ||
            surelyWrites(context, property.argument, key, depth + 1)
          ) {
            named = true;
          }
          continue;
        }
        if (property.type === "Property" && propertyKeyName(property) === key) {
          named = key !== EDITOR_KEY || !canBeAbsent(property.value);
        }
      }
      return named;
    }
    case "ArrayExpression": {
      const elements = Array.isArray(payload.elements) ? payload.elements : [];
      return (
        elements.length > 0 &&
        elements.every((element: unknown) =>
          surelyWrites(context, element, key, depth + 1),
        )
      );
    }
    case "CallExpression": {
      if (isStampCall(payload)) {
        return true;
      }
      const callback = mapCallback(payload);
      return (
        callback !== null &&
        surelyWrites(context, returnedExpression(callback), key, depth + 1)
      );
    }
    case "Identifier":
      return surelyWrites(
        context,
        stableValue(context, payload),
        key,
        depth + 1,
      );
    default:
      return false;
  }
};

// Whether a payload may write `key`: anything the rule cannot read may.
const mayWrite = (
  context: RuleContext,
  node: unknown,
  key: StampKey,
  depth = 0,
): boolean => {
  const payload = unwrapExpression(node);
  if (payload === null || depth > MAX_RESOLVE_DEPTH) {
    return true;
  }
  switch (payload.type) {
    case "ObjectExpression": {
      const properties = Array.isArray(payload.properties)
        ? payload.properties
        : [];
      return properties.some((property: unknown) => {
        if (!isAstNode(property)) {
          return true;
        }
        if (property.type === "SpreadElement") {
          return (
            isStampCall(property.argument) ||
            mayWrite(context, property.argument, key, depth + 1)
          );
        }
        const name = propertyKeyName(property);
        return name === null || name === key;
      });
    }
    case "ArrayExpression": {
      const elements = Array.isArray(payload.elements) ? payload.elements : [];
      return elements.some((element: unknown) =>
        mayWrite(context, element, key, depth + 1),
      );
    }
    case "CallExpression": {
      if (isStampCall(payload)) {
        return true;
      }
      const callback = mapCallback(payload);
      return (
        callback === null ||
        mayWrite(context, returnedExpression(callback), key, depth + 1)
      );
    }
    case "Identifier":
      return mayWrite(context, stableValue(context, payload), key, depth + 1);
    default:
      return true;
  }
};

type ChainCall = { method: string; args: unknown[] };
type Chain = { calls: ChainCall[]; escapes: boolean };

// The builder calls chained onto `start`: `.set(...)`, `.values(...)`,
// `.onConflictDoUpdate(...)`, `.where(...)`, ... A builder held in a `const`
// is followed through each use of it; one handed anywhere else escapes.
const chainFrom = (context: RuleContext, start: AstNode, depth = 0): Chain => {
  const calls: ChainCall[] = [];
  let current: AstNode = start;
  for (;;) {
    const member = current.parent;
    if (
      isAstNode(member) &&
      member.type === "MemberExpression" &&
      member.object === current
    ) {
      const call = member.parent;
      const method = memberPropertyName(member);
      if (
        !isAstNode(call) ||
        call.type !== "CallExpression" ||
        call.callee !== member ||
        method === null
      ) {
        return { calls, escapes: false };
      }
      calls.push({
        method,
        args: Array.isArray(call.arguments) ? call.arguments : [],
      });
      current = call;
      continue;
    }
    const declarator = current.parent;
    if (
      !isAstNode(declarator) ||
      declarator.type !== "VariableDeclarator" ||
      declarator.init !== current
    ) {
      return { calls, escapes: false };
    }
    if (depth > MAX_RESOLVE_DEPTH || !isIdentifier(declarator.id)) {
      return { calls, escapes: true };
    }
    let escapes = false;
    for (const variable of context.sourceCode.getDeclaredVariables(
      declarator,
    )) {
      for (const reference of variable.references) {
        if (reference.init === true) {
          continue;
        }
        const identifier: unknown = reference.identifier;
        const use = isAstNode(identifier) ? identifier.parent : null;
        if (
          reference.isWrite() ||
          !isAstNode(identifier) ||
          !isAstNode(use) ||
          use.type !== "MemberExpression" ||
          use.object !== identifier
        ) {
          escapes = true;
          continue;
        }
        const continued = chainFrom(context, identifier, depth + 1);
        calls.push(...continued.calls);
        escapes ||= continued.escapes;
      }
    }
    return { calls, escapes };
  }
};

const conflictSet = (args: unknown[]): unknown => {
  const config = unwrapExpression(args.at(0));
  if (
    config?.type !== "ObjectExpression" ||
    !Array.isArray(config.properties)
  ) {
    return null;
  }
  for (const property of config.properties) {
    if (
      isAstNode(property) &&
      property.type === "Property" &&
      propertyKeyName(property) === "set"
    ) {
      return property.value;
    }
  }
  return null;
};

type Payload = { node: unknown; keys: readonly StampKey[] };

// The payloads a write stores: its `.values()` or `.set()`, and the `set` of
// each `onConflictDoUpdate`. Null when the builder escapes the rule's view.
const writePayloads = (
  context: RuleContext,
  method: string,
  write: AstNode,
): Payload[] | null => {
  const chain = chainFrom(context, write);
  if (chain.escapes) {
    return null;
  }
  const payloadMethod = method === "insert" ? "values" : "set";
  const payload = chain.calls.find((call) => call.method === payloadMethod);
  if (payload === undefined) {
    return null;
  }
  return [
    {
      node: payload.args.at(0),
      keys: method === "insert" ? [EDITOR_KEY] : [EDITOR_KEY, TIME_KEY],
    },
    ...chain.calls
      .filter((call) => call.method === "onConflictDoUpdate")
      .map((call) => ({
        node: conflictSet(call.args),
        keys: [EDITOR_KEY, TIME_KEY] as const,
      })),
  ];
};

export default eslintCompatPlugin({
  meta: { name: "require-library-last-editor" },
  rules: {
    "require-library-last-editor": {
      meta: {
        type: "problem",
        messages: {
          missingEditor:
            "A write to a library table records who made it: spread " +
            "`libraryEdit(editorId)` (lib/library/last-editor.ts) into the " +
            "`.set()` and any `onConflictDoUpdate` set, or set `updatedBy` " +
            "in the `.values()`. A write no person makes carries " +
            "`// last-editor: none - <reason>` on the line above it.",
          excusedMovesTime:
            "A write no person makes leaves `updatedAt` alone: a list shows " +
            "that time beside the last editor. Drop `updatedAt` from it, or " +
            "name the person with `libraryEdit(editorId)`.",
          unresolvedTable:
            "This write's table is not an imported schema table, so the " +
            "rule cannot tell whether it is a library table that must name " +
            "its editor. Write to the imported table directly.",
        },
      },
      createOnce(context) {
        let noneLines = new Set<number>();
        let commentLines = new Set<number>();
        // The directive sits in the run of line comments directly above the
        // write, beside other annotations such as `// audit: skip`.
        const excused = (line: number) => {
          for (let above = line - 1; commentLines.has(above); above -= 1) {
            if (noneLines.has(above)) {
              return true;
            }
          }
          return false;
        };
        return {
          before() {
            noneLines = new Set();
            commentLines = new Set();
          },
          Program() {
            for (const comment of context.sourceCode.getAllComments()) {
              if (comment.type !== "Line") {
                continue;
              }
              commentLines.add(
                context.sourceCode.getLocFromIndex(comment.range[0]).line,
              );
              const reason = NONE_DIRECTIVE.exec(comment.value)?.groups?.[
                "reason"
              ];
              const words = (reason ?? "")
                .split(/\s+/u)
                .filter((word) => /\p{L}/u.test(word));
              if (words.length >= MIN_REASON_WORDS) {
                noneLines.add(
                  context.sourceCode.getLocFromIndex(comment.range[0]).line,
                );
              }
            }
          },
          CallExpression(node) {
            const callee = unwrapExpression(node.callee);
            const method =
              callee?.type === "MemberExpression"
                ? memberPropertyName(callee)
                : null;
            if (
              (method !== "insert" && method !== "update") ||
              !isAstNode(node) ||
              !isDatabaseWriteCall(context, node)
            ) {
              return;
            }
            const target = tableTarget(context, node.arguments.at(0));
            if (target === "other") {
              return;
            }
            if (target === "unresolved") {
              context.report({ node, messageId: "unresolvedTable" });
              return;
            }
            const payloads = writePayloads(context, method, node);
            const line = context.sourceCode.getLocFromIndex(node.range[0]).line;
            if (excused(line)) {
              if (
                payloads === null ||
                payloads.some((payload) =>
                  mayWrite(context, payload.node, TIME_KEY),
                )
              ) {
                context.report({ node, messageId: "excusedMovesTime" });
              }
              return;
            }
            if (
              payloads === null ||
              !payloads.every((payload) =>
                payload.keys.every((key) =>
                  surelyWrites(context, payload.node, key),
                ),
              )
            ) {
              context.report({ node, messageId: "missingEditor" });
            }
          },
        };
      },
    },
  },
});
