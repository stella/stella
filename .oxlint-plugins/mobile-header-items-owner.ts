// A sheet's Close and its action come from linked-screen-header.
//
// The navigator's `unstable_headerLeftItems` and `unstable_headerRightItems`
// exist on iOS alone: a sheet that sets them itself has no way to close or
// finish on Android. `useLinkedScreen` and `linkedFormAction` draw the same
// buttons on both systems.
//
// Flagged, outside components/linked-screen-header.tsx:
//   options={{ unstable_headerRightItems: () => [save] }}
//
// Accepted:
//   options={{ ...screen.options, ...linkedFormAction(save) }}
import type { Context, Plugin } from "@oxlint/plugins";

import { guardEnforcesLine } from "../scripts/guard-rollouts.ts";
import {
  filenameForContext,
  getPropertyName,
  repoRelativeFilename,
} from "./utils.ts";

const OWNER = "apps/mobile/src/components/linked-screen-header.tsx";

const IOS_ONLY = new Set([
  "unstable_headerLeftItems",
  "unstable_headerRightItems",
]);

const RULE_NAME = "mobile-header-items-owner";

// First week: only lines this change touched
// (scripts/guard-rollouts/mobile-header-items-owner.json).
const enforced = (context: Context, { range }: { range: [number, number] }) =>
  guardEnforcesLine({
    guard: RULE_NAME,
    file: filenameForContext(context),
    line: context.sourceCode.getLocFromIndex(range[0]).line,
  });

export default {
  meta: { name: "mobile-header-items-owner" },
  rules: {
    "mobile-header-items-owner": {
      meta: {
        type: "problem",
        docs: {
          description: "A sheet's buttons come from linked-screen-header",
        },
        messages: {
          iosOnly:
            "{{name}} draws nothing on Android. Use useLinkedScreen for Close and linkedFormAction for the sheet's action, from @/components/linked-screen-header.",
        },
        schema: [],
      },
      createOnce(context) {
        return {
          before() {
            return repoRelativeFilename(context) !== OWNER;
          },
          Property(node) {
            const name = node.computed ? null : getPropertyName(node.key);
            if (
              name !== null &&
              IOS_ONLY.has(name) &&
              enforced(context, node)
            ) {
              context.report({ data: { name }, messageId: "iosOnly", node });
            }
          },
        };
      },
    },
  },
} satisfies Plugin;
