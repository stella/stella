import { panic, Result } from "better-result";

import { rootDb } from "@/api/db/root";
import {
  BetterAuthOAuthPolicyCensusError,
  BetterAuthOAuthPolicySeedError,
  ensureBetterAuthOAuthPolicy,
} from "@/api/lib/db/better-auth-oauth-policy-census";
import { getBetterAuthOAuthResources } from "@/api/lib/oauth-resource-policy";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import { isPgStatementTimeout } from "@/api/lib/pg-error";

const OAUTH_POLICY_CENSUS_FAILED_SINK = failureSink({
  event: "startup.oauth_policy_census_failed",
  expected: [],
});

const OAUTH_POLICY_CENSUS_TIMED_OUT_SINK = failureSink({
  event: "startup.oauth_policy_census_timed_out",
  expected: [],
});

/**
 * Seed a pristine auth database, then census the stored OAuth policy.
 *
 * A failing census never refuses boot. The policy is shared data: every task
 * already running serves under the same rows, so refusing a new task protects
 * no request, it only removes capacity until something else repairs the
 * policy. Better Auth already fails each affected request closed (an unlinked
 * client or an unknown audience is `invalid_target`), and the migrate run's
 * repair refuses to finish a deploy while the census fails. So the census is
 * reported as an error for an operator, and the rest of the API keeps serving.
 */
const ensureConfiguredBetterAuthOAuthPolicy = async (): Promise<void> => {
  await ensureBetterAuthOAuthPolicy(rootDb, getBetterAuthOAuthResources());
};

export const assertConfiguredBetterAuthOAuthPolicy = async (
  ensure: () => Promise<void> = ensureConfiguredBetterAuthOAuthPolicy,
): Promise<void> => {
  const census = await Result.tryPromise({
    try: ensure,
    catch: (cause) => cause,
  });
  if (Result.isOk(census)) {
    return;
  }
  // A seed that rolled back leaves a new installation without its policy,
  // and nothing seeds it later, whatever stopped the seed.
  if (census.error instanceof BetterAuthOAuthPolicySeedError) {
    return panic(
      "Better Auth OAuth policy seed failed; boot again to retry it",
      census.error,
    );
  }
  // A census that ran out of its statement budget read a loaded database,
  // not a broken deployment. Its verdict could only have been reported, so
  // it is reported as unknown and boot goes on: refusing would take
  // capacity away exactly while the database is busiest.
  if (isPgStatementTimeout(census.error)) {
    observeFailure(census.error, {
      sink: OAUTH_POLICY_CENSUS_TIMED_OUT_SINK,
    });
    return;
  }
  // A census that could not run at all (no connection, a broken query) is
  // not shared state a running task already serves: it still stops boot.
  if (!(census.error instanceof BetterAuthOAuthPolicyCensusError)) {
    return panic("Better Auth OAuth policy census could not run", census.error);
  }
  observeFailure(census.error, { sink: OAUTH_POLICY_CENSUS_FAILED_SINK });
};
