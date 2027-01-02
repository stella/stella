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
            const set = calledMethod(node);
            if (
              set?.name !== "set" ||
              set.argument?.type !== "ObjectExpression"
            ) {
              return;
            }
            const update = calledMethod(set.receiver);
            if (update?.name !== "update") {
              return;
            }
            const table = resolveImport(context, update.argument);
            if (
              table?.imported !== TABLE_NAME ||
              !SCHEMA_MODULES.has(table.moduleId) ||
              !Array.isArray(set.argument.properties)
            ) {
              return;
            }
            for (const property of set.argument.properties) {
              if (
                property.type === "Property" &&
                getPropertyName(property.key) === COLUMN
              ) {
                reportWrite(property);
              }
            }
          },
        };
      },
    },
  },
} satisfies Plugin;
