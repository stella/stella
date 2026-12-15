import runMatterVisibility from "../agent/matter-visibility.flow";
import { test } from "../helpers/test";

test("matter visibility requires confirmation to widen and persists across tabs", async ({
  page,
  browserErrors,
}) => {
  await runMatterVisibility({ page, browserErrors });
});
