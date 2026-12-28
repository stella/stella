import { panic, Result, TaggedError } from "better-result";

import { grantThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import type { SafeId } from "@/api/lib/branded-types";
import { defineOwedWork } from "@/api/lib/idempotency/owed-work";
import { getCuratedMcpOAuthApproval } from "@/api/lib/mcp-connectors/catalog-metadata";
import { resolveMcpIssuerBinding } from "@/api/lib/mcp-upstream/authorization-review";
import type { TokenRevocation } from "@/api/lib/mcp-upstream/connection-removal";
import {
  type RevocableMcpConnection,
  revokeMcpConnectionTokens,
} from "@/api/lib/mcp-upstream/revocation";

const toBytes = (text: string) => Buffer.from(text, "base64");
const toBytesOrNull = (text: string | null) =>
  text === null ? null : toBytes(text);

const revocableConnection = ({
  authorization,
  ...tokens
}: TokenRevocation): RevocableMcpConnection => ({
  connectorId: tokens.connectorId,
  url: authorization.connectorUrl,
  accessTokenEncrypted: toBytes(tokens.accessTokenEncrypted),
  accessTokenIv: toBytes(tokens.accessTokenIv),
  refreshTokenEncrypted: toBytesOrNull(tokens.refreshTokenEncrypted),
  refreshTokenIv: toBytesOrNull(tokens.refreshTokenIv),
  oauthAuthorizationServerUrl: authorization.authorizationServerUrl,
  oauthIssuerBinding: resolveMcpIssuerBinding({
    curatedApproval: getCuratedMcpOAuthApproval(authorization.connectorUrl),
    connectorIssuer: authorization.connectorIssuer,
    connectorConfirmedEndpointOrigins:
      authorization.connectorConfirmedEndpointOrigins,
    reviewApprovedIssuer: authorization.reviewApprovedIssuer,
    reviewApprovedEndpointOrigins: authorization.reviewApprovedEndpointOrigins,
  }),
  oauthClientId: authorization.clientId,
  oauthClientSecretEncrypted: toBytesOrNull(
    authorization.clientSecretEncrypted,
  ),
  oauthClientSecretIv: toBytesOrNull(authorization.clientSecretIv),
});

class TokenRevocationError extends TaggedError("TokenRevocationError")<{
  message: string;
  cause: unknown;
}> {}

type RecordedTokens = {
  organizationId: SafeId<"organization">;
  payload: TokenRevocation;
};

/**
 * Asks the provider to revoke a removed connection's tokens. Asking again for
 * a token it already revoked is answered as revoked (RFC 7009, 2.2).
 */
export const revokeRecordedTokens = async (
  { organizationId, payload }: RecordedTokens,
  revoke = revokeMcpConnectionTokens,
): Promise<Result<void, TokenRevocationError>> => {
  const outcome = await revoke({
    connection: revocableConnection(payload),
    organizationId,
    permit: grantThirdPartyOutboundPermit(),
    userId: payload.userId,
  });
  switch (outcome.type) {
    case "skipped":
      return Result.ok();
    case "discovery_failed":
      return Result.err(
        new TokenRevocationError({
          message: "The provider's metadata could not be read",
          cause: outcome.error,
        }),
      );
    case "attempted": {
      const [failure] = outcome.failed;
      return failure === undefined
        ? Result.ok()
        : Result.err(
            new TokenRevocationError({
              message: `The provider did not revoke the ${failure.tokenType}`,
              cause: failure.error,
            }),
          );
    }
    default:
      outcome satisfies never;
      return panic("Unhandled token revocation outcome");
  }
};

export const createTokenRevocationWork = (revoke = revokeMcpConnectionTokens) =>
  defineOwedWork(
    "mcp_token_revocation",
    async (owed) => await revokeRecordedTokens(owed, revoke),
  );

export const tokenRevocationWork = createTokenRevocationWork();
