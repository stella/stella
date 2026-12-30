// Entry point that keeps the `mobile-bar-insets-owner` rule id; the table
// row and the detector live in ./restricted-import.ts.

import type { Plugin } from "@oxlint/plugins";

import {
  restrictedImportMeta,
  restrictedImportVisitors,
} from "./restricted-import.ts";

export default {
  meta: { name: "mobile-bar-insets-owner" },
  rules: {
    "mobile-bar-insets-owner": {
      meta: restrictedImportMeta("mobile-bar-insets-owner"),
      createOnce(context) {
        return restrictedImportVisitors(context, "mobile-bar-insets-owner", {
          rollout: "mobile-bar-insets-owner",
        });
      },
    },
  },
} satisfies Plugin;
