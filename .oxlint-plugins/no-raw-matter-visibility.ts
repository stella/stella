// Flag row.visibility === "assigned_only" (also reversed and named constants).
// effectiveMatterVisibility(row) === "assigned_only" and unrelated visibility
// domains pass. This syntax check does not follow aliases or destructuring.
import type { Plugin } from "@oxlint/plugins";

import { MATTER_VISIBILITIES } from "../packages/api-contract/src/matter-visibility.ts";
import { guardEnforcesLine } from "../scripts/guard-rollouts.ts";
import {
  filenameForContext,
  isIdentifier,
  memberPropertyName,
  staticStringValue,
  unwrapExpression,
} from "./utils.ts";

const RULE_NAME = "no-raw-matter-visibility";
const VALUES = new Set<string>([...MATTER_VISIBILITIES, "organization"]);
const EQUALITY = new Set(["==", "===", "!=", "!=="]);

const rawComparison = (field: unknown, value: unknown) => {
  const member = unwrapExpression(field);
  if (
    member?.type !== "MemberExpression" ||
    memberPropertyName(member) !== "visibility"
  ) {
    return false;
  }
  const other = unwrapExpression(value);
  return (
    VALUES.has(staticStringValue(other) ?? "") ||
    (other?.type === "MemberExpression" &&
      isIdentifier(other.object, "MATTER_VISIBILITY"))
  );
};

export default {
  meta: { name: RULE_NAME },
  rules: {
    [RULE_NAME]: {
      meta: {
        type: "problem",
        messages: {
          raw: "Compare effectiveMatterVisibility(matter) so matters without stored visibility use the client default.",
        },
      },
      createOnce(context) {
        return {
          before() {
            return !filenameForContext(context).endsWith(
              "/lib/workspaces/matter-visibility.ts",
            );
          },
          BinaryExpression(node) {
            if (
              EQUALITY.has(node.operator) &&
              (rawComparison(node.left, node.right) ||
                rawComparison(node.right, node.left)) &&
              guardEnforcesLine({
                guard: RULE_NAME,
                file: filenameForContext(context),
                line: context.sourceCode.getLocFromIndex(node.range[0]).line,
              })
            ) {
              context.report({ node, messageId: "raw" });
            }
          },
        };
      },
    },
  },
} satisfies Plugin;
