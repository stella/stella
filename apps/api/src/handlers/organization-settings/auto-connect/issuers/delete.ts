import { Result } from "better-result";

import { autoConnectIssuerParamsSchema } from "@stll/api-contract/auto-connect";

import { removeOrgAutoConnectIssuer } from "@/api/db/root";
import { mapAutoConnectIssuerError } from "@/api/handlers/organization-settings/auto-connect/error-map";
import { organizationRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";

const config = {
  effect: "write",
  contract: "patch",
  description:
    "Stop trusting a Claude organization's issuer. Its members' connections stop within the lifetime of the tokens they hold.",
  permissions: { organizationSettings: ["update"] },
  accountAccess: ACCOUNT_ACCESS.accountControl,
  realtime: organizationRealtimeUpdates,
  mcp: { type: "internal", reason: "auth_plumbing" },
  params: autoConnectIssuerParamsSchema,
  aggregateMutation: {
    type: "independent",
    reason: "Single-row issuer deletion scoped to the active organization.",
  },
} satisfies HandlerConfig;

const deleteAutoConnectIssuerHandler = createSafeRootHandler(
  config,
  async function* ({ session, params, recordAuditEvent }) {
    const removed = yield* Result.await(
      removeOrgAutoConnectIssuer({
        organizationId: session.activeOrganizationId,
        issuerId: params.issuerId,
        recordAuditEvent,
      }).then((result) => Result.mapError(result, mapAutoConnectIssuerError)),
    );
    return Result.ok({ deleted: true as const, id: removed.id });
  },
);

export default deleteAutoConnectIssuerHandler;
