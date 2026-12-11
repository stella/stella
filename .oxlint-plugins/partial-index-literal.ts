// Compare a column that keys partial indexes with literals, never bound values.
//
// A partial index whose predicate names a column's value (`status =
// 'settled'`, `status IN ('reserved', …)`) serves a query only when the
// planner can prove the query's own predicate implies the index's. Drizzle's
// `eq`, `ne`, `inArray` and `notInArray` bind the compared value as a
// parameter. A custom plan sees the value; a generic plan, which a prepared
// statement switches to after its first executions, does not, and falls back
// to an index that holds the whole table's history for those keys.
//
// The rule flags one shape: one of those four helpers called with a
// configured `<table>.<column>` as its first argument. The table resolves
// through scope: an import (renamed or not), a `const x = <table>` alias, a
// chain of them, or a drizzle `alias(<table>, …)`; a parameter or any other
// binding of the same name is not the table. The configured columns compare
// through their owner's literal helpers instead (`lifecycleIs`,
// `lifecycleIsNot`, `lifecycleIn`, `lifecycleRawIn`, `lifecycleCountIs` in
// apps/api/src/lib/legal-search/corpus-index-projection-sql.ts). A column
// written as text inside a `sql` template is out of reach.
//
// Flags:
//   eq(corpusIndexProjectionIntents.status, "settled")
//   inArray(corpusIndexProjectionStates.workStatus, ["eligible"])
//   const states = corpusIndexProjectionStates; eq(states.desiredAction, "upsert")
//
// Allows:
//   lifecycleIs(corpusIndexProjectionIntents.status, "settled")
//   eq(corpusIndexProjectionIntents.indexId, indexId)
//   (states) => eq(states.workStatus, "eligible"), `states` a parameter

import {
  eslintCompatPlugin,
  type ESTree,
  type Variable,
} from "@oxlint/plugins";
import { panic } from "better-result";

import { guardEnforcesLine } from "../scripts/guard-rollouts.ts";
import {
  filenameForContext,
  getCalleeName,
  isAstNode,
  isIdentifier,
  isIdentifierReference,
  resolveVariable,
} from "./utils.ts";

const BINDING_COMPARISONS = new Set(["eq", "ne", "inArray", "notInArray"]);

/** The configured columns by table, or null when the options are unusable. */
const columnsFrom = (
  value: unknown,
): ReadonlyMap<string, ReadonlySet<string>> | null => {
  if (typeof value !== "object" || value === null) {
    return null;
  }
  const columns = new Map<string, ReadonlySet<string>>();
  for (const [table, keys] of Object.entries(value)) {
    if (
      !Array.isArray(keys) ||
      keys.length === 0 ||
      !keys.every((key) => typeof key === "string" && key.length > 0)
    ) {
      return null;
    }
    columns.set(table, new Set(keys));
  }
  return columns.size > 0 ? columns : null;
};

export default eslintCompatPlugin({
  meta: { name: "partial-index-literal" },
  rules: {
    "partial-index-literal": {
      meta: {
        type: "problem",
        messages: {
          bound:
            "{{column}} keys partial indexes; {{helper}} binds the value, so a generic plan cannot match them. Compare it through {{owner}}.",
        },
        schema: [
          {
            type: "object",
            properties: {
              owner: { type: "string", minLength: 1 },
              columns: {
                type: "object",
                minProperties: 1,
                additionalProperties: {
                  type: "array",
                  minItems: 1,
                  items: { type: "string", minLength: 1 },
                },
              },
            },
            required: ["owner", "columns"],
            additionalProperties: false,
          },
        ],
      },
      createOnce(context) {
        let configured: ReadonlyMap<string, ReadonlySet<string>> = new Map();
        let owner = "";

        // The configured table an identifier names, followed through imports,
        // const aliases and drizzle `alias()` calls; null for anything else.
        const tableOf = (
          identifier: ESTree.IdentifierReference,
          visited: Set<Variable>,
        ): string | null => {
          const variable = resolveVariable(context, identifier);
          if (variable === null) {
            return configured.has(identifier.name) ? identifier.name : null;
          }
          if (visited.has(variable)) {
            return null;
          }
          visited.add(variable);
          const [definition] = variable.defs;
          if (definition === undefined || variable.defs.length !== 1) {
            return null;
          }
          const node: unknown = definition.node;
          if (!isAstNode(node)) {
            return null;
          }
          if (node.type === "ImportSpecifier") {
            const imported = isIdentifier(node.imported)
              ? node.imported.name
              : null;
            return imported !== null && configured.has(imported)
              ? imported
              : null;
          }
          // Only a const binding stays the table; a let may be reassigned.
          const declaration: unknown = definition.parent;
          if (
            node.type !== "VariableDeclarator" ||
            !isIdentifier(node.id) ||
            !isAstNode(declaration) ||
            declaration.type !== "VariableDeclaration" ||
            declaration.kind !== "const"
          ) {
            return null;
          }
          const init: unknown = node.init;
          if (init === null || init === undefined) {
            // A declared table (`declare const <table>: …`) is the table.
            return configured.has(identifier.name) ? identifier.name : null;
          }
          if (!isAstNode(init)) {
            return null;
          }
          if (isIdentifierReference(init)) {
            return tableOf(init, visited);
          }
          if (
            init.type === "CallExpression" &&
            getCalleeName(init.callee) === "alias"
          ) {
            const args: unknown = Reflect.get(init, "arguments");
            const table: unknown = Array.isArray(args) ? args[0] : undefined;
            return isIdentifierReference(table)
              ? tableOf(table, visited)
              : null;
          }
          return null;
        };

        return {
          before() {
            const options: unknown = context.options[0];
            const columns =
              typeof options === "object" && options !== null
                ? columnsFrom(Reflect.get(options, "columns"))
                : null;
            const named: unknown =
              typeof options === "object" && options !== null
                ? Reflect.get(options, "owner")
                : undefined;
            // An enabled rule without its columns would pass everything.
            if (columns === null || typeof named !== "string" || !named) {
              return panic(
                "partial-index-literal needs { owner, columns: { <table>: [<column>, …] } }",
              );
            }
            configured = columns;
            owner = named;
            return true;
          },
          CallExpression(node) {
            const helper = getCalleeName(node.callee);
            if (helper === null || !BINDING_COMPARISONS.has(helper)) {
              return;
            }
            const [first] = node.arguments;
            if (
              !isAstNode(first) ||
              first.type !== "MemberExpression" ||
              first.computed ||
              !isIdentifierReference(first.object) ||
              !isIdentifier(first.property)
            ) {
              return;
            }
            const table = tableOf(first.object, new Set());
            const column = first.property.name;
            if (table === null || configured.get(table)?.has(column) !== true) {
              return;
            }
            if (
              !guardEnforcesLine({
                guard: "partial-index-literal",
                file: filenameForContext(context),
                line: context.sourceCode.getLocFromIndex(node.range[0]).line,
              })
            ) {
              return;
            }
            context.report({
              node,
              messageId: "bound",
              data: {
                column: `${first.object.name}.${column}`,
                helper,
                owner,
              },
            });
          },
        };
      },
    },
  },
});
