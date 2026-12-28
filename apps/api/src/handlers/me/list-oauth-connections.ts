import { Result } from "better-result";

import {
  ACCOUNT_ACCESS,
  createSafeSessionHandler,
} from "@/api/lib/api-handlers";
import type { SessionHandlerConfig } from "@/api/lib/api-handlers";
import { getDeploymentVerifiedOAuthOrigins } from "@/api/lib/auth/ai-client-connection";
import { getOAuthConsentInfo } from "@/api/lib/auth/oauth-consent-info";
import { listOAuthConnectionsForUser } from "@/api/lib/oauth-connections";

const config = {
  effect: "read",
  contract: "patch",
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: { type: "internal", reason: "auth_plumbing" },
} satisfies SessionHandlerConfig;

const listOAuthConnections = createSafeSessionHandler(
  config,
  async function* (ctx) {
    const rows = yield* Result.await(listOAuthConnectionsForUser(ctx.user.id));

    const origins = getDeploymentVerifiedOAuthOrigins();
    const connections = rows.map(
      ({ redirectUris, clientDiscoveryId, ...connection }) => {
        const { client } = getOAuthConsentInfo(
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
        return {
          ...connection,
          brand: client.type === "verified" ? client.brand : null,
        };
      },
    );
    return Result.ok({ connections });
  },
);

export default listOAuthConnections;
