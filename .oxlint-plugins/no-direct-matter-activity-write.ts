import type { ESTree, Plugin } from "@oxlint/plugins";

import { guardEnforcesLine } from "../scripts/guard-rollouts.ts";
import {
  filenameForContext,
  getPropertyName,
  isTestFile,
  resolveImport,
  unwrapExpression,
} from "./utils.ts";

const RULE_NAME = "no-direct-matter-activity-write";
const TABLE_NAME = "workspaces";
const COLUMN = "lastActivityAt";
const OWNER_PATH = "apps/api/src/lib/workspaces/matter-activity.ts";
const FIXTURE_PATH =
  ".oxlint-plugins/__fixtures__/no-direct-matter-activity-write.fixture.ts";
const SCHEMA_MODULES = new Set([
  "apps/api/src/db/schema",
  "apps/api/src/db/schema/contacts",
]);

const calledMethod = (node: unknown) => {
  const call = unwrapExpression(node);
  if (call?.type !== "CallExpression") {
    return null;
  }
  const callee = unwrapExpression(call.callee);
  return callee?.type === "MemberExpression"
    ? {
        name: getPropertyName(callee.property),
        receiver: callee.object,
        argument: Array.isArray(call.arguments)
          ? unwrapExpression(call.arguments.at(0))
          : null,
      }
    : null;
};

/** The update of the matter table a call makes: what it sets, and where. */
const matterWrite = (node: unknown) => {
  const call = calledMethod(node);
  if (call === null) {
    return null;
  }
  if (call.name === "set") {
    const update = calledMethod(call.receiver);
    return update?.name === "update"
      ? { table: update.argument, values: call.argument }
      : null;
  }
  if (
    call.name !== "onConflictDoUpdate" ||
    call.argument?.type !== "ObjectExpression" ||
    !Array.isArray(call.argument.properties)
  ) {
    return null;
  }
  let insert = calledMethod(call.receiver);
  while (insert !== null && insert.name !== "insert") {
    insert = calledMethod(insert.receiver);
  }
  const set = call.argument.properties.find(
    (property) =>
      property.type === "Property" && getPropertyName(property.key) === "set",
  );
  return insert === null || set?.type !== "Property"
    ? null
    : { table: insert.argument, values: unwrapExpression(set.value) };
};

/** Where an expression of column values names the activity column. */
const activityWrites = (node: unknown): ESTree.Node[] => {
  const values = unwrapExpression(node);
  if (values?.type === "ObjectExpression" && Array.isArray(values.properties)) {
    return values.properties.flatMap((property) => {
      if (property.type === "SpreadElement") {
        return activityWrites(property.argument);
      }
      return getPropertyName(property.key) === COLUMN ? [property] : [];
    });
  }
  if (values?.type === "LogicalExpression") {
    return [values.left, values.right].flatMap(activityWrites);
  }
  return values?.type === "ConditionalExpression"
    ? [values.consequent, values.alternate].flatMap(activityWrites)
    : [];
};

export default {
  meta: { name: RULE_NAME },
  rules: {
    [RULE_NAME]: {
      meta: {
        type: "problem",
        schema: [],
        messages: {
          directWrite:
            "Record a matter's activity through touchMatterActivity, which checks that the transaction took the matter's row before the rows below it.",
        },
      },
      createOnce(context) {
        // First-week rollout: only writes on lines this change touched
        // (scripts/guard-rollouts/no-direct-matter-activity-write.json).
        const reportWrite = (node: ESTree.Node) => {
          if (
            guardEnforcesLine({
              guard: RULE_NAME,
              file: filenameForContext(context),
              line: context.sourceCode.getLocFromIndex(node.range[0]).line,
            })
          ) {
            context.report({ node, messageId: "directWrite" });
          }
        };
        return {
          before() {
            const filename = filenameForContext(context);
            return (
              filename.endsWith(FIXTURE_PATH) ||
              (filename.includes("apps/api/src/") &&
                !isTestFile(filename) &&
                !filename.endsWith(OWNER_PATH))
            );
          },
          CallExpression(node) {
            const write = matterWrite(node);
            if (write === null) {
              return;
            }
            const table = resolveImport(context, write.table);
            if (
              table?.imported !== TABLE_NAME ||
              !SCHEMA_MODULES.has(table.moduleId)
            ) {
              return;
            }
            for (const property of activityWrites(write.values)) {
              reportWrite(property);
            }
          },
        };
      },
    },
  },
} satisfies Plugin;
