import type { SafeId } from "@/api/lib/branded-types";
import type { TokenRevocation } from "@/api/lib/mcp-upstream/connection-removal";

type TokenRevocationFor = {
  userId: SafeId<"user">;
  connectionId: SafeId<"mcpUserConnection">;
  connectorId: SafeId<"mcpConnector">;
};

/** A recorded revocation, for tests that never ask a provider. */
export const tokenRevocationFixture = (
  owner: TokenRevocationFor,
): TokenRevocation => ({
  ...owner,
  accessTokenEncrypted: "",
  accessTokenIv: "",
  refreshTokenEncrypted: null,
  refreshTokenIv: null,
  authorization: {
    connectorUrl: "https://mcp.example.test",
    authorizationServerUrl: "https://auth.example.test",
    connectorIssuer: null,
    connectorConfirmedEndpointOrigins: null,
    reviewApprovedIssuer: null,
    reviewApprovedEndpointOrigins: null,
    clientId: "client",
    clientSecretEncrypted: null,
    clientSecretIv: null,
  },
});
