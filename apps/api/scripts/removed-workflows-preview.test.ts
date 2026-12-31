import { expect, test } from "bun:test";

import { apiRoutes } from "@/api/api-routes";

// The tables stay, so a route that reads or starts them again would find rows.
test("no route serves the removed workflows preview", () => {
  const paths = apiRoutes.map(({ path }) => path);
  // Property extraction is another engine and keeps its route.
  expect(paths).toContain("/v1/workspaces/:workspaceId/workflow/start");
  expect(paths.filter((path) => path.split("/").includes("flows"))).toEqual([]);
});
