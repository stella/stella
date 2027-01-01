import type { Plugin } from "@oxlint/plugins";

import {
  restrictedImportMeta,
  restrictedImportVisitors,
} from "./restricted-import.ts";
import { filenameForContext, isTestFile } from "./utils.ts";

const rule = "no-strict-stored-ast";

export default {
  meta: { name: "no-strict-stored-ast" },
  rules: {
    [rule]: {
      meta: restrictedImportMeta(rule),
      createOnce(context) {
        const visitors = restrictedImportVisitors(context, rule, {
          rollout: rule,
        });
        return {
          ...visitors,
          before() {
            return (
              !isTestFile(filenameForContext(context)) && visitors.before?.()
            );
          },
        };
      },
    },
  },
} satisfies Plugin;
