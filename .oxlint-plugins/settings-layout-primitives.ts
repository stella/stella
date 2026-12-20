// Entry point that keeps the
// `settings-layout-primitives/settings-layout-primitives` rule id; the table
// row and the detector live in ./restricted-import.ts.

import type { Plugin } from "@oxlint/plugins";

import {
  restrictedImportMeta,
  restrictedImportVisitors,
} from "./restricted-import.ts";

export default {
  meta: { name: "settings-layout-primitives" },
  rules: {
    "settings-layout-primitives": {
      meta: restrictedImportMeta("settings-layout-primitives"),
      createOnce(context) {
        // First-week rollout: only lines a change touched
        // (scripts/guard-rollouts/settings-layout-primitives.json).
        return restrictedImportVisitors(context, "settings-layout-primitives", {
          rollout: "settings-layout-primitives",
        });
      },
    },
  },
} satisfies Plugin;
