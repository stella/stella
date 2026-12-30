// Only the navigator says whether a screen of the mobile app has a header.
//
// On iOS, react-native-screens lays a sheet out in two different trees, one
// with a header and one without. A screen that sets `headerShown` once it is
// already open swaps the tree, so everything in it mounts again, and what it
// loads as it mounts loads again: a sheet that shows its header when its data
// arrives never stops loading.
//
// Flagged, outside the navigator and the route layouts:
//   <Stack.Screen options={{ headerShown: true }} />
//   const options = { headerShown: ready };
//
// Accepted:
//   <Stack.Screen options={{ title }} />
//   <Stack.Screen name="search" options={{ headerShown: true }} />
//     (in components/protected-screens.tsx or a `_layout.tsx`)
import type { Context, Plugin } from "@oxlint/plugins";

import { guardEnforcesLine } from "../scripts/guard-rollouts.ts";
import {
  filenameForContext,
  getPropertyName,
  repoRelativeFilename,
} from "./utils.ts";

const NAVIGATOR =
  /^apps\/mobile\/src\/(?:components\/protected-screens|app\/(?:.+\/)?_layout)\.tsx$/u;

const RULE_NAME = "mobile-header-shown-owner";

// First week: only lines this change touched
// (scripts/guard-rollouts/mobile-header-shown-owner.json).
const enforced = (context: Context, { range }: { range: [number, number] }) =>
  guardEnforcesLine({
    guard: RULE_NAME,
    file: filenameForContext(context),
    line: context.sourceCode.getLocFromIndex(range[0]).line,
  });

export default {
  meta: { name: "mobile-header-shown-owner" },
  rules: {
    "mobile-header-shown-owner": {
      meta: {
        type: "problem",
        docs: {
          description: "Set headerShown only where a screen is declared",
        },
        messages: {
          owner:
            "Set `headerShown` where the screen is declared (components/protected-screens.tsx or a _layout.tsx). Changed from inside an open sheet, it makes iOS mount the whole screen again, and its loads start over.",
        },
        schema: [],
      },
      createOnce(context) {
        return {
          before() {
            return !NAVIGATOR.test(repoRelativeFilename(context));
          },
          Property(node) {
            if (
              getPropertyName(node.key) === "headerShown" &&
              enforced(context, node.key)
            ) {
              context.report({ messageId: "owner", node: node.key });
            }
          },
        };
      },
    },
  },
} satisfies Plugin;
