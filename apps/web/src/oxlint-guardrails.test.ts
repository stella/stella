import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";

import { aiConfigOptions } from "@/lib/organization/ai-config-queries";
import { organizationOptions } from "@/lib/organization/queries";
import { ROUTE_QUERY_STALE_TIME_MS } from "@/lib/react-query";
import { workspacesNavigationOptions } from "@/lib/workspaces/queries";
import {
  entitiesWindowOptions,
  filesystemEntitiesOptions,
} from "@/lib/workspaces/queries/entities";

const repoRoot = path.join(import.meta.dir, "../../..");

describe("web route guards", () => {
  // Without it, the component that reads what its route just loaded asks again.
  test("queries a route or the shell loads stay fresh for the route window", () => {
    const list = { workspaceId: "workspace", filters: [], sorts: [] };
    const caller = { organizationId: "organization", userId: "user" };
    expect(
      Object.entries({
        aiConfigOptions: aiConfigOptions({ organizationId: "organization" }),
        entitiesWindowOptions: entitiesWindowOptions(list),
        filesystemEntitiesOptions: filesystemEntitiesOptions(list),
        organizationOptions: organizationOptions("organization"),
        workspacesNavigationOptions: workspacesNavigationOptions(caller),
      }).filter(
        ([, options]) => options.staleTime !== ROUTE_QUERY_STALE_TIME_MS,
      ),
    ).toEqual([]);
  });

  test("deleted legacy entity route stays deleted", () => {
    const routesDirectory = path.join(repoRoot, "apps/web/src/routes");
    const legacyEntityRouteFile =
      /(?:^|\/)_protected\.workspaces(?:\/|\.)\$workspaceId(?:\/|\.)entities_?(?:\/|\.)\$entityId(?:[./]|$)/u;
    const routeSourceFile = /\.[cm]?[jt]sx?$/u;

    const legacyRouteSourceFiles = existsSync(routesDirectory)
      ? readdirSync(routesDirectory, { recursive: true }).filter(
          (entry) =>
            typeof entry === "string" &&
            legacyEntityRouteFile.test(entry) &&
            routeSourceFile.test(entry),
        )
      : [];

    expect(
      [
        "_protected.workspaces/$workspaceId/entities/$entityId.tsx",
        "_protected.workspaces/$workspaceId/entities/$entityId/route.tsx",
        "_protected.workspaces/$workspaceId/entities_.$entityId.tsx",
        "_protected.workspaces.$workspaceId.entities.$entityId.tsx",
        "_protected.workspaces.$workspaceId.entities_.$entityId.tsx",
        "_protected.workspaces.$workspaceId.entities.$entityId.lazy.tsx",
      ].every(
        (candidate) =>
          legacyEntityRouteFile.test(candidate) &&
          routeSourceFile.test(candidate),
      ),
    ).toBe(true);
    expect(legacyRouteSourceFiles).toEqual([]);
  });
});
