import { Result } from "better-result";
import { and, eq } from "drizzle-orm";

import { MICROSOFT365_CAPABILITIES } from "@stll/api-contract/microsoft365";
import { DEFAULT_SHAREPOINT_ACCESS_POLICY } from "@stll/api-contract/sharepoint-access";

import { sharepointConnections } from "@/api/db/schema";
import {
  assertSharepointConnectionEnabled,
  sharepointSyncAvailability,
} from "@/api/handlers/sharepoint/enablement";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import {
  capabilityEnabled,
  grantedCapabilities,
  NO_SHAREPOINT_POLICY,
  SHAREPOINT_POLICY_COLUMNS,
} from "@/api/lib/auth/microsoft365/capabilities";

const config = {
  effect: "unverified",
  contract: "patch",
  permissions: { workspace: ["read"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: { type: "internal", reason: "provider_secret" },
  access: "read",
} satisfies HandlerConfig;

// Read the current user's connection state for the active org, and whether
// this deployment keeps linked files up to date. Never returns
// token material — only status, granted scope, and display metadata.
const sharepointConnectionStatus = createSafeRootHandler(
  config,
  async function* ({ safeDb, session, user }) {
    // 404 while the deployment does not offer SharePoint, 403 while the
    // organization has not turned file reads on: clients read the gate from
    // these answers.
    yield* Result.await(
      assertSharepointConnectionEnabled({
        organizationId: session.activeOrganizationId,
        safeDb,
      }),
    );

    const settings = yield* Result.await(
      safeDb((tx) =>
        tx.query.organizationSettings.findFirst({
          where: { organizationId: { eq: session.activeOrganizationId } },
          columns: {
            ...SHAREPOINT_POLICY_COLUMNS,
            sharepointAccessPolicy: true,
          },
        }),
      ),
    );

    const rows = yield* Result.await(
      safeDb((tx) =>
        tx
          .select({
            id: sharepointConnections.id,
            status: sharepointConnections.status,
            scope: sharepointConnections.scope,
            accountLabel: sharepointConnections.accountLabel,
            expiresAt: sharepointConnections.expiresAt,
            lastUsedAt: sharepointConnections.lastUsedAt,
            createdAt: sharepointConnections.createdAt,
          })
          .from(sharepointConnections)
          .where(
            and(
              eq(
                sharepointConnections.organizationId,
                session.activeOrganizationId,
              ),
              eq(sharepointConnections.userId, user.id),
            ),
          )
          .limit(1),
      ),
    );

    const connection = rows.at(0);
    const { sharepointAccessPolicy: accessPolicy, ...currentPolicy } =
      settings ?? {
        ...NO_SHAREPOINT_POLICY,
        sharepointAccessPolicy: DEFAULT_SHAREPOINT_ACCESS_POLICY,
      };
    return Result.ok({
      policy: currentPolicy,
      accessPolicy,
      enabledCapabilities: MICROSOFT365_CAPABILITIES.filter((capability) =>
        capabilityEnabled(currentPolicy, capability),
      ),
      sync: sharepointSyncAvailability(),
      connection: connection
        ? {
            ...connection,
            // A legacy row without stored provider scopes cannot prove any
            // capability, even if its pre-migration status was connected.
            status:
              connection.scope === null
                ? ("reconnect_required" as const)
                : connection.status,
            capabilities: grantedCapabilities(connection.scope),
          }
        : null,
    });
  },
);

export default sharepointConnectionStatus;
