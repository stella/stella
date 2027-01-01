import type { Plugin } from "@oxlint/plugins";

import { createVisitors, ruleMeta } from "@stll/oxlint-plugin/heading-owner";

import { guardEnforcesLine } from "../scripts/guard-rollouts.ts";
import { filenameForContext } from "./utils.ts";

const RULE_NAME = "heading-owner";

export default {
  meta: { name: RULE_NAME },
  rules: {
    [RULE_NAME]: {
      meta: ruleMeta,
      createOnce(context) {
        return createVisitors(context, (node) =>
          guardEnforcesLine({
            guard: RULE_NAME,
            file: filenameForContext(context),
            line: context.sourceCode.getLocFromIndex(node.range[0]).line,
          }),
        );
      },
    },
  },
} satisfies Plugin;
