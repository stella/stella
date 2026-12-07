// A library item (template, agent skill, style set, playbook, clause) records
// who last changed it in `updated_by`, beside `updated_at`. A write that moves
// one without the other shows a stale person next to a fresh time, so every
// Drizzle `.insert(<table>)` and `.update(<table>)` on these tables must name
// its editor:
//
//   - `.set({ ...libraryEdit(editorId), ... })` or an `updatedBy` property in
//     the `.set()` / `.values()` object (directly, through a `const` holding
//     the object literal, or in each element an array or `.map()` builds);
//   - an `onConflictDoUpdate({ set })` on such an insert names it too;
//   - a write no person makes (a counter, a derived column, storage cleanup)
//     carries `// last-editor: none - <reason>` in the line comments directly
//     above the write, with a reason of at least three words.
//
// Anything the rule cannot see through (a payload built elsewhere, a builder
// stored in a variable) is reported: fail closed, then name the editor where
// the rule can read it. `apps/api/src/lib/library/last-editor.ts` owns the
// write helper and the read side.

import type { Context } from "@oxlint/plugins";
import { eslintCompatPlugin } from "@oxlint/plugins";

import {
  type AstNode,
  isAstNode,
  isDatabaseWriteCall,
  isIdentifier,
  isIdentifierReference,
  isImportedFrom,
  memberPropertyName,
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
const NONE_DIRECTIVE = /^\s*last-editor:\s*none\s*-\s*(?<reason>.+)$/u;
const MIN_REASON_WORDS = 3;
const MAX_RESOLVE_DEPTH = 4;

type RuleContext = Context;

const isLibraryTable = (context: RuleContext, node: unknown): boolean => {
  const table = unwrapExpression(node);
  const name = isIdentifier(table)
    ? table.name
    : table?.type === "MemberExpression"
      ? memberPropertyName(table)
      : null;
  return (
    name !== null &&
    LIBRARY_TABLES.has(name) &&
    isImportedFrom({
      context,
      node: table,
      modules: [SCHEMA_MODULE],
      names: new Set([name]),
    })
  );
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

// Whether a `.set()` / `.values()` payload names the editor.
const namesEditor = (
  context: RuleContext,
  node: unknown,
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
      return properties.some((property: unknown) => {
        if (!isAstNode(property)) {
          return false;
        }
        if (property.type === "SpreadElement") {
          return (
            isStampCall(property.argument) ||
            namesEditor(context, property.argument, depth + 1)
          );
        }
        return (
          property.type === "Property" &&
          propertyKeyName(property) === EDITOR_KEY
        );
      });
    }
    case "ArrayExpression": {
      const elements = Array.isArray(payload.elements) ? payload.elements : [];
      return (
        elements.length > 0 &&
        elements.every((element: unknown) =>
          namesEditor(context, element, depth + 1),
        )
      );
    }
    case "CallExpression": {
      if (isStampCall(payload)) {
        return true;
      }
      const callee = unwrapExpression(payload.callee);
      const callback = Array.isArray(payload.arguments)
        ? unwrapExpression(payload.arguments.at(0))
        : null;
      return (
        callee?.type === "MemberExpression" &&
        memberPropertyName(callee) === "map" &&
        callback !== null &&
        (callback.type === "ArrowFunctionExpression" ||
          callback.type === "FunctionExpression") &&
        namesEditor(context, returnedExpression(callback), depth + 1)
      );
    }
    case "Identifier": {
      if (!isIdentifierReference(payload)) {
        return false;
      }
      const variable = resolveVariable(context, payload);
      const initializer =
        variable === null ? null : stableInitializer(variable);
      return namesEditor(context, initializer, depth + 1);
    }
    default:
      return false;
  }
};

type ChainCall = { method: string; args: unknown[] };

// The builder calls chained onto the write: `.set(...)`, `.values(...)`,
// `.onConflictDoUpdate(...)`, `.where(...)`, ...
const chainedCalls = (write: AstNode): ChainCall[] => {
  const calls: ChainCall[] = [];
  let current: AstNode = write;
  for (;;) {
    const member = current.parent;
    if (
      !isAstNode(member) ||
      member.type !== "MemberExpression" ||
      member.object !== current
    ) {
      return calls;
    }
    const call = member.parent;
    const method = memberPropertyName(member);
    if (
      !isAstNode(call) ||
      call.type !== "CallExpression" ||
      call.callee !== member ||
      method === null
    ) {
      return calls;
    }
    calls.push({
      method,
      args: Array.isArray(call.arguments) ? call.arguments : [],
    });
    current = call;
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

const writeNamesEditor = (
  context: RuleContext,
  method: string,
  write: AstNode,
): boolean => {
  const calls = chainedCalls(write);
  const payloadMethod = method === "insert" ? "values" : "set";
  const payload = calls.find((call) => call.method === payloadMethod);
  if (payload === undefined || !namesEditor(context, payload.args.at(0))) {
    return false;
  }
  return calls
    .filter((call) => call.method === "onConflictDoUpdate")
    .every((call) => namesEditor(context, conflictSet(call.args)));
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
            "`.set()`, or set `updatedBy` in the `.values()`. A write no " +
            "person makes carries `// last-editor: none - <reason>` on the " +
            "line above it.",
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
              !isLibraryTable(context, node.arguments.at(0)) ||
              !isDatabaseWriteCall(context, node)
            ) {
              return;
            }
            const line = context.sourceCode.getLocFromIndex(node.range[0]).line;
            if (excused(line)) {
              return;
            }
            if (!isAstNode(node) || !writeNamesEditor(context, method, node)) {
              context.report({ node, messageId: "missingEditor" });
            }
          },
        };
      },
    },
  },
});
