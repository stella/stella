// Entry point that keeps the `mutation-writes-type-only/mutation-writes-type-only`
// rule id; the table row and the detector live in ./restricted-import.ts.

import { eslintCompatPlugin } from "@oxlint/plugins";

import {
  restrictedImportMeta,
  restrictedImportVisitors,
} from "./restricted-import.ts";

export default eslintCompatPlugin({
  meta: { name: "mutation-writes-type-only" },
  rules: {
    "mutation-writes-type-only": {
      meta: restrictedImportMeta("mutation-writes-type-only"),
      createOnce(context) {
        return restrictedImportVisitors(context, "mutation-writes-type-only", {
          rollout: "mutation-writes-type-only",
        });
      },
    },
  },
});
