// Entry point that keeps the `no-eager-message-catalog/no-eager-message-catalog`
// rule id; the table row and the detector live in ./restricted-import.ts.

import { eslintCompatPlugin } from "@oxlint/plugins";

import {
  restrictedImportMeta,
  restrictedImportVisitors,
} from "./restricted-import.ts";

export default eslintCompatPlugin({
  meta: { name: "no-eager-message-catalog" },
  rules: {
    "no-eager-message-catalog": {
      meta: restrictedImportMeta("no-eager-message-catalog"),
      createOnce(context) {
        return restrictedImportVisitors(context, "no-eager-message-catalog", {
          rollout: "no-eager-message-catalog",
        });
      },
    },
  },
});
