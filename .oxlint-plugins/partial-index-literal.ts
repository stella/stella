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
// configured `<table>.<column>` as its first argument, the table named
// directly or through a `const x = <table>` alias. The configured columns
// compare through their owner's literal helpers instead (`lifecycleIs`,
// `lifecycleIsNot`, `lifecycleIn`, `lifecycleNotIn` in
// apps/api/src/lib/legal-search/corpus-index-projection-sql.ts). A
// comparison built from a column held in a variable, or written in a `sql`
// template, is out of reach.
//
// Flags:
//   eq(corpusIndexProjectionIntents.status, "settled")
//   inArray(corpusIndexProjectionStates.workStatus, ["eligible"])
//   const states = corpusIndexProjectionStates; eq(states.desiredAction, "upsert")
//
// Allows:
//   lifecycleIs(corpusIndexProjectionIntents.status, "settled")
//   eq(corpusIndexProjectionIntents.indexId, indexId)

import { eslintCompatPlugin } from "@oxlint/plugins";

import { getCalleeName, isAstNode, isIdentifier } from "./utils.ts";

const BINDING_COMPARISONS = new Set(["eq", "ne", "inArray", "notInArray"]);

const columnsFrom = (
  value: unknown,
): ReadonlyMap<string, ReadonlySet<string>> => {
  const columns = new Map<string, ReadonlySet<string>>();
  if (typeof value !== "object" || value === null) {
    return columns;
  }
  for (const [table, keys] of Object.entries(value)) {
    if (Array.isArray(keys) && keys.every((key) => typeof key === "string")) {
      columns.set(table, new Set(keys));
    }
  }
  return columns;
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
              owner: { type: "string" },
              columns: { type: "object" },
            },
            required: ["owner", "columns"],
            additionalProperties: false,
          },
        ],
      },
      createOnce(context) {
        let configured: ReadonlyMap<string, ReadonlySet<string>> = new Map();
        // The configured tables plus each file's `const x = <table>` aliases.
        let columns = new Map<string, ReadonlySet<string>>();
        let owner = "";
        return {
          before() {
            const options: unknown = context.options[0];
            if (typeof options !== "object" || options === null) {
              return false;
            }
            configured = columnsFrom(Reflect.get(options, "columns"));
            columns = new Map(configured);
            const named: unknown = Reflect.get(options, "owner");
            owner = typeof named === "string" ? named : "";
            return configured.size > 0;
          },
          VariableDeclarator(node) {
            if (!isIdentifier(node.id) || configured.has(node.id.name)) {
              return;
            }
            const aliased = isIdentifier(node.init)
              ? configured.get(node.init.name)
              : undefined;
            // A later binding of the same name to anything else ends the alias.
            if (aliased === undefined) {
              columns.delete(node.id.name);
            } else {
              columns.set(node.id.name, aliased);
            }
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
              !isIdentifier(first.object) ||
              !isIdentifier(first.property)
            ) {
              return;
            }
            const table = first.object.name;
            const column = first.property.name;
            if (columns.get(table)?.has(column) !== true) {
              return;
            }
            context.report({
              node,
              messageId: "bound",
              data: { column: `${table}.${column}`, helper, owner },
            });
          },
        };
      },
    },
  },
});
