import type { ESTree, Plugin } from "@oxlint/plugins";

import { guardEnforcesLine } from "../scripts/guard-rollouts.ts";
import {
  filenameForContext,
  getPropertyName,
  isTestFile,
  memberPropertyName,
} from "./utils.ts";

const RULE_NAME = "no-direct-ai-config-write";
const OWNER_PATH =
  "apps/api/src/handlers/organization-settings/ai-config-revision.ts";
const CONFIG_COLUMNS = new Set(["aiConfigEncrypted", "aiConfigIv"]);

export default {
  meta: { name: RULE_NAME },
  rules: {
    [RULE_NAME]: {
      meta: {
        type: "problem",
        schema: [],
        messages: {
          directWrite:
            "Write the stored AI configuration through storeAIConfig, which takes the revision the change was made from.",
        },
      },
      createOnce(context) {
        // First-week rollout: only writes on lines this change touched
        // (scripts/guard-rollouts/no-direct-ai-config-write.json).
        const reportWrite = (
          node: ESTree.AssignmentExpression | ESTree.Property,
        ) => {
          if (
            guardEnforcesLine({
              guard: "no-direct-ai-config-write",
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
              filename.endsWith(
                ".oxlint-plugins/__fixtures__/no-direct-ai-config-write.fixture.ts",
              ) ||
              (filename.includes("apps/api/src/") &&
                !isTestFile(filename) &&
                !filename.endsWith(OWNER_PATH) &&
                !filename.endsWith("apps/api/src/db/schema/workspace-admin.ts"))
            );
          },
          Property(node) {
            if (
              node.parent.type !== "ObjectExpression" ||
              !CONFIG_COLUMNS.has(getPropertyName(node.key) ?? "")
            ) {
              return;
            }
            // A read projection selects with a boolean or the column itself.
            if (
              (node.value.type === "Literal" &&
                typeof node.value.value === "boolean") ||
              (node.value.type === "MemberExpression" &&
                node.value.object.type === "Identifier" &&
                node.value.object.name === "organizationSettings") ||
              node.value.type === "TaggedTemplateExpression"
            ) {
              return;
            }
            reportWrite(node);
          },
          AssignmentExpression(node) {
            if (
              node.left.type === "MemberExpression" &&
              CONFIG_COLUMNS.has(memberPropertyName(node.left) ?? "")
            ) {
              reportWrite(node);
            }
          },
        };
      },
    },
  },
} satisfies Plugin;
