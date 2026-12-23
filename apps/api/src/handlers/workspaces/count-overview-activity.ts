import { Result } from "better-result";
import * as v from "valibot";

import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";

import {
  matterActivityFilterQueryProperties,
  toMatterActivityFilters,
} from "./matter-activity-query";
import { readOverviewActivityExportStart } from "./read-overview-activity.query";

const config = {
  effect: "unverified",
  contract: "patch",
  accountAccess: ACCOUNT_ACCESS.sandbox,
  permissions: { workspace: ["read"] },
  mcp: { type: "internal", reason: "ui_navigation_state" },
  access: "read",
  query: v.object(matterActivityFilterQueryProperties),
} satisfies WorkspaceHandlerConfig;

/** How many entries an export with these filters holds, and where it starts. */
const countOverviewActivityExport = createSafeHandler(
  config,
  async function* ({
    query,
    safeDb,
    session,
    workspaceId,
    user,
    featureAccessSnapshot,
  }) {
    const start = yield* Result.await(
      readOverviewActivityExportStart({
        featureAccessSnapshot,
        filters: toMatterActivityFilters(query),
        organizationId: session.activeOrganizationId,
        safeDb,
        userId: user.id,
        workspaceId,
      }),
    );
    return Result.ok(start);
  },
);

export default countOverviewActivityExport;
