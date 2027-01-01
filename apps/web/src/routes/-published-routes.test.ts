import { createRouter } from "@tanstack/react-router";
import type { AnyRoute } from "@tanstack/react-router";
import { expect, test } from "bun:test";

import { createTestState } from "@stll/test-state";

import { env } from "@/env";
import {
  APP_FRAME_SCOPE,
  matchedAppFrameScope,
} from "@/routes/-app-frame-scope";
import { leavesAppFrame } from "@/routes/-route-pending-view";
import { routeTree } from "@/routeTree.gen";

const deployment = createTestState({ file: import.meta.path, config: env });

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

// What the member's frame holds, an open document in the side panel included,
// has to be settled before each page named here.
test.each([
  { access: "with an account only", isPublic: false },
  { access: "without an account", isPublic: true },
])(
  "a matter's frame ends at every page that draws another: Knowledge $access",
  ({ isPublic }) => {
    deployment.setConfig("VITE_PUBLIC_KNOWLEDGE_ENABLED", isPublic);
    const tree: AnyRoute = routeTree;
    const { routesById } = createRouter({ routeTree: tree });
    const matter = "/_protected/workspaces/$workspaceId/$viewId";
    const ends = (routeId: string) =>
      leavesAppFrame(routesById, {
        current: { pathname: "/workspaces/matter/view", routeId: matter },
        next: { pathname: routeId, routeId },
      });
    expect(ends("/law")).toBe(true);
    expect(ends("/knowledge/tools_/$entry")).toBe(isPublic);
    expect(ends("/knowledge/templates_/catalogue/$packId/$templateId")).toBe(
      isPublic,
    );

    for (const [routeId, route] of Object.entries<AnyRoute>(routesById)) {
      const scope = matchedAppFrameScope(matchedStaticData(route));
      const isKnowledge =
        scope === APP_FRAME_SCOPE.knowledge ||
        scope === APP_FRAME_SCOPE.published;
      expect({ routeId, ends: ends(routeId) }).toEqual({
        routeId,
        ends: isKnowledge ? isPublic : scope !== APP_FRAME_SCOPE.member,
      });
    }
  },
);
