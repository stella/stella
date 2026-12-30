// A chevron says what a press does, so one file decides which means what.
//
// The same downward chevron folded a group and opened a menu, side by side on
// one line. components/direction-icons.tsx names the three meanings:
// OnwardIcon opens a screen, DisclosureIcon folds, ChoiceIcon opens choices.
//
// Flagged, outside components/direction-icons.tsx:
//   import { ChevronDownIcon } from "@/icons.gen";
//
// Accepted:
//   import { ChoiceIcon } from "@/components/direction-icons";
import type { Context, Plugin } from "@oxlint/plugins";

import { guardEnforcesLine } from "../scripts/guard-rollouts.ts";
import { filenameForContext, repoRelativeFilename } from "./utils.ts";

const OWNER = "apps/mobile/src/components/direction-icons.tsx";

const CHEVRONS = new Set([
  "ChevronDownIcon",
  "ChevronRightIcon",
  "ChevronsUpDownIcon",
]);

const RULE_NAME = "mobile-chevron-owner";

// First week: only lines this change touched
// (scripts/guard-rollouts/mobile-chevron-owner.json).
const enforced = (context: Context, { range }: { range: [number, number] }) =>
  guardEnforcesLine({
    guard: RULE_NAME,
    file: filenameForContext(context),
    line: context.sourceCode.getLocFromIndex(range[0]).line,
  });

export default {
  meta: { name: "mobile-chevron-owner" },
  rules: {
    "mobile-chevron-owner": {
      meta: {
        type: "problem",
        docs: { description: "Chevrons come from direction-icons" },
        messages: {
          chevron:
            "{{name}} does not say what a press does. Use OnwardIcon (opens a screen), DisclosureIcon (folds) or ChoiceIcon (opens choices) from @/components/direction-icons.",
        },
        schema: [],
      },
      createOnce(context) {
        return {
          before() {
            return repoRelativeFilename(context) !== OWNER;
          },
          ImportSpecifier(node) {
            const name =
              node.imported.type === "Identifier" ? node.imported.name : null;
            if (
              name !== null &&
              CHEVRONS.has(name) &&
              enforced(context, node)
            ) {
              context.report({ data: { name }, messageId: "chevron", node });
            }
          },
        };
      },
    },
  },
} satisfies Plugin;
