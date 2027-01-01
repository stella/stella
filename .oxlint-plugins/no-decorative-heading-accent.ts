import type { Plugin } from "@oxlint/plugins";

import {
  createVisitors,
  ruleMeta,
} from "@stll/oxlint-plugin/no-decorative-heading-accent";

const RULE_NAME = "no-decorative-heading-accent";

export default {
  meta: { name: RULE_NAME },
  rules: {
    [RULE_NAME]: {
      meta: ruleMeta,
      createOnce(context) {
        return createVisitors(context);
      },
    },
  },
} satisfies Plugin;
