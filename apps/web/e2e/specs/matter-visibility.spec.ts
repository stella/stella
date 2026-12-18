import runMatterVisibility from "../agent/matter-visibility.flow";
import { CORE_WORKFLOW } from "../core/workflows";
import { test } from "../helpers/test";

test(
  "matter visibility requires confirmation to widen and persists across tabs",
  { tag: CORE_WORKFLOW.visibility },
  async ({ page, browserErrors }) => {
    await runMatterVisibility({ page, browserErrors });
  },
);
