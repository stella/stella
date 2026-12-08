import { Result } from "better-result";

import { recordOrgTwoFactorRefusal } from "@/api/db/root";
import type { TwoFactorRefusalAudit } from "@/api/lib/db/two-factor-policy";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";

const TWO_FACTOR_REFUSAL_AUDIT_FAILED = failureSink({
  event: "auth.two_factor_refusal_audit_failed",
  expected: [],
});

/**
 * Records a two-factor refusal in the organization's audit log. The refusal
 * stands whether or not the record could be written; a failed write is
 * reported, never swallowed.
 */
export const recordTwoFactorRefusal = async (
  audit: TwoFactorRefusalAudit,
): Promise<void> => {
  const recorded = await Result.tryPromise(
    async () => await recordOrgTwoFactorRefusal(audit),
  );
  if (Result.isError(recorded)) {
    observeFailure(recorded.error, { sink: TWO_FACTOR_REFUSAL_AUDIT_FAILED });
  }
};
