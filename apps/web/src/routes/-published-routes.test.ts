import { createRouter } from "@tanstack/react-router";
import type { AnyRoute } from "@tanstack/react-router";
import { expect, test } from "bun:test";

import {
  APP_FRAME_SCOPE,
  matchedAppFrameScope,
} from "@/routes/-app-frame-scope";
import { routeTree } from "@/routeTree.gen";

const matchedStaticData = (
  route: AnyRoute,
): Parameters<typeof matchedAppFrameScope>[0] => {
  const parent: AnyRoute | undefined = route.parentRoute;
  return [
    ...(parent === undefined ? [] : matchedStaticData(parent)),
    { staticData: route.options.staticData ?? {} },
  ];
};

// The server sends these in full to anyone, so the set is exact: a member's
// page may not join it. The template and playbook lists are not here: they
// read their entries in the browser, so the server has none to send.
test("only pages that show the same to every visitor are published", () => {
  // Building the router gives each route its id.
  const tree: AnyRoute = routeTree;
  const { routesById } = createRouter({ routeTree: tree });
  const published = Object.entries<AnyRoute>(routesById)
    .filter(
      ([, route]) =>
        matchedAppFrameScope(matchedStaticData(route)) ===
        APP_FRAME_SCOPE.published,
    )
    .map(([id]) => id);
  expect(published.toSorted()).toEqual([
    "/knowledge/templates_/catalogue/$packId/$templateId",
    "/knowledge/tools_/$entry",
    "/knowledge/tools_/catalogue",
    "/knowledge/tools_/contribute",
  ]);
});
