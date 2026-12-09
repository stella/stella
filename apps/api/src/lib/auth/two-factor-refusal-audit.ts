import { Result } from "better-result";

import { recordOrgTwoFactorRefusal } from "@/api/db/root";
import { runOutsideRouteEffect } from "@/api/http/route-effect-probe";
import { createAuditRecorder, recordAuditGroups } from "@/api/lib/audit-log";
import type {
  AsyncAuditRecorder,
  AuditExecutionContext,
} from "@/api/lib/audit-log";
import type { TwoFactorRefusal } from "@/api/lib/db/two-factor-policy";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";

const TWO_FACTOR_REFUSAL_AUDIT_FAILED = failureSink({
  event: "auth.two_factor_refusal_audit_failed",
  expected: [],
});

export type TwoFactorRefusalAudit = TwoFactorRefusal & {
  /** The refused request; `null` for work the server started. */
  request: Request | null;
  server: Parameters<typeof createAuditRecorder>[0]["server"];
  /**
   * Who started the refused work when no request did: a flow the server
   * runs on the member's behalf names itself and its trigger, while the
   * member stays the accountable user. Left out, the member acted directly.
   */
  execution?: Pick<AuditExecutionContext, "performer" | "trigger">;
};

const refusalRecorder = ({
  organizationId,
  userId,
  request,
  server,
  execution,
}: TwoFactorRefusalAudit): AsyncAuditRecorder => {
  const bindings = { organizationId, workspaceId: null, userId };
  if (request !== null) {
    return createAuditRecorder({ ...bindings, request, server });
  }
  // A credential presented without a request, or work the server started.
  return async (tx, events) => {
    await recordAuditGroups({
      tx,
      groups: [
        {
          bindings: {
            ...bindings,
            execution: execution ?? {
              performer: { type: "user", id: userId },
              trigger: { type: "direct" },
            },
          },
          events: Array.isArray(events) ? events : [events],
        },
      ],
    });
  };
};

/**
 * Records a two-factor refusal in the organization's audit log. The refusal
 * stands whether or not the record could be written; a failed write is
 * reported, never swallowed.
 */
export const recordTwoFactorRefusal = async (
  audit: TwoFactorRefusalAudit,
): Promise<void> => {
  // The refusal is the credential's own bookkeeping, recorded whatever the
  // refused route declares about its own effect.
  const recorded = await Result.tryPromise(
    async () =>
      await runOutsideRouteEffect(
        async () =>
          await recordOrgTwoFactorRefusal({
            refusal: audit,
            recordAuditEvent: refusalRecorder(audit),
          }),
      ),
  );
  if (Result.isError(recorded)) {
    observeFailure(recorded.error, { sink: TWO_FACTOR_REFUSAL_AUDIT_FAILED });
  }
};
