import { Result } from "better-result";

import { mapWithConcurrency } from "@stll/concurrency";

import type { SafeId } from "@/api/lib/branded-types";
import type { TokenRevocation } from "@/api/lib/mcp-upstream/connection-removal";
import { revokeRecordedTokens } from "@/api/lib/mcp-upstream/token-revocation-work";
import { logger } from "@/api/lib/observability/logger";

const CONNECTIONS_MAX = 200;
const CONCURRENCY = 10;
/** No connection is started later; one takes 15 seconds at most. */
const START_WITHIN_MS = 30_000;

type RevokeOrganizationTokensOptions = {
  organizationId: SafeId<"organization">;
  revocations: readonly TokenRevocation[];
  revoke?: typeof revokeRecordedTokens;
  /** Once aborted, no further connection is started. */
  stopStarting?: AbortSignal;
};

/**
 * Asks each provider once to revoke the tokens of a deleted organization. The
 * tokens live only in this process, so there is no second attempt; what was
 * not asked or not revoked is counted.
 */
export const revokeOrganizationTokens = async ({
  organizationId,
  revocations,
  revoke = revokeRecordedTokens,
  stopStarting = AbortSignal.timeout(START_WITHIN_MS),
}: RevokeOrganizationTokensOptions): Promise<void> => {
  let notAsked = Math.max(revocations.length - CONNECTIONS_MAX, 0);
  let notRevoked = 0;
  await mapWithConcurrency({
    items: revocations.slice(0, CONNECTIONS_MAX),
    limit: CONCURRENCY,
    operation: async (payload) => {
      if (stopStarting.aborted) {
        notAsked += 1;
        return;
      }
      const attempt = await Result.tryPromise(
        async () => await revoke({ organizationId, payload }),
      );
      if (attempt.isErr() || attempt.value.isErr()) {
        notRevoked += 1;
      }
    },
  });
  if (notAsked > 0 || notRevoked > 0) {
    logger.warn("mcp.organization_revocation_incomplete", {
      notAsked,
      notRevoked,
    });
  }
};
