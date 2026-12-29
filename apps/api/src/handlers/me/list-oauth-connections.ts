import { Result } from "better-result";

import { classifyFailure, readFailureBrand } from "@stll/errors";

import {
  ACCOUNT_ACCESS,
  createSafeSessionHandler,
} from "@/api/lib/api-handlers";
import type { SessionHandlerConfig } from "@/api/lib/api-handlers";
import { declaredOrganizationScope } from "@/api/lib/auth";
import { getDeploymentVerifiedOAuthOrigins } from "@/api/lib/auth/ai-client-connection";
import {
  getOAuthConsentInfo,
  sessionAiClientAccess,
} from "@/api/lib/auth/oauth-consent-info";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { listOAuthConnectionsForUser } from "@/api/lib/oauth-connections";

const config = {
  effect: "read",
  contract: "patch",
  accountAccess: ACCOUNT_ACCESS.sandbox,
  sessionScope: "active-organization",
  mcp: { type: "internal", reason: "auth_plumbing" },
} satisfies SessionHandlerConfig;

const listOAuthConnections = createSafeSessionHandler(
  config,
  async function* (ctx) {
    const aiClientAccess = yield* Result.await(
      Result.tryPromise({
        try: async () =>
          await sessionAiClientAccess({
            userId: ctx.user.id,
            activeOrganizationId: declaredOrganizationScope(ctx.sessionScope)
              .organizationId,
          }),
        catch: (cause) =>
          classifyFailure(
            new HandlerError({
              status: 500,
              message: "Could not read access to AI assistants. Try again.",
              cause,
            }),
            readFailureBrand(cause)?.reason ?? "organization_state_unreadable",
          ),
      }),
    );
    const rows = yield* Result.await(listOAuthConnectionsForUser(ctx.user.id));

    const origins = getDeploymentVerifiedOAuthOrigins();
    const connections = rows.map(
      ({ redirectUris, clientDiscoveryId, ...connection }) => {
        const { client, redirectTargets } = getOAuthConsentInfo(
          {
            clientId: connection.clientId,
            ...(connection.clientName === null
              ? {}
              : { name: connection.clientName }),
            redirectUris,
            clientDiscoveryId,
          },
          origins,
        );
        // Consent also displays the authority of private app links. Here
        // only their scheme belongs in the list, once per destination.
        const returnTargets = [
          ...new Set(
            redirectTargets.map((target) => {
              const authority = target.indexOf("://");
              return authority === -1 ? target : target.slice(0, authority + 1);
            }),
          ),
        ];
        const verification: "verified" | "unverified" =
          client.type === "verified" || client.type === "verified_unbranded"
            ? "verified"
            : "unverified";
        return {
          ...connection,
          verification,
          returnTargets,
          brand: client.type === "verified" ? client.brand : null,
        };
      },
    );
    return Result.ok({ connections, aiClientAccess });
  },
);

export default listOAuthConnections;
