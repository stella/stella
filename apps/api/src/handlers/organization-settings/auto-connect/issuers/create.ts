import { Result } from "better-result";

import { addAutoConnectIssuerBodySchema } from "@stll/api-contract/auto-connect";

import { trustOrgAutoConnectIssuer } from "@/api/db/root";
import { mapAutoConnectIssuerError } from "@/api/handlers/organization-settings/auto-connect/error-map";
import { organizationRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";

const config = {
  effect: "write",
  contract: "patch",
  description:
    "Trust a Claude organization's issuer, so its members connect Claude to stella without signing in and without the organization's SSO and two-factor checks.",
  permissions: { organizationSettings: ["update"] },
  accountAccess: ACCOUNT_ACCESS.accountControl,
  realtime: organizationRealtimeUpdates,
  mcp: { type: "internal", reason: "auth_plumbing" },
  body: addAutoConnectIssuerBodySchema,
  aggregateMutation: {
    type: "independent",
    reason:
      "Serialized inside rootDb via withAggregateTransaction and withAggregateLock on organization; trust is per organization, so no other organization's row is read or decided.",
  },
} satisfies HandlerConfig;

const createAutoConnectIssuerHandler = createSafeRootHandler(
  config,
  async function* ({ session, user, body, recordAuditEvent }) {
    const trusted = yield* Result.await(
      trustOrgAutoConnectIssuer({
        organizationId: session.activeOrganizationId,
        issuer: body.issuer,
        actorUserId: user.id,
        recordAuditEvent,
      }).then((result) => Result.mapError(result, mapAutoConnectIssuerError)),
    );
    return Result.ok(trusted);
  },
);

export default createAutoConnectIssuerHandler;
