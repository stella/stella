import { BILLING_MATTER_READ_PERMISSION } from "@stll/permissions";

import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { holdMemberAccessOnTx } from "@/api/lib/db/member-access-hold";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { writeMetricLine } from "@/api/lib/observability/request-metrics";
import type { AuthorizedMemberRole } from "@/api/lib/permission-authorization";

export type InvoiceExportAccess = {
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  workspaceIds: readonly SafeId<"workspace">[];
  memberRole: AuthorizedMemberRole;
};

/** Rendering and storage happen between the two short transactions. */
export const holdInvoiceExportAccess = async (
  tx: Transaction,
  { organizationId, userId, workspaceIds, memberRole }: InvoiceExportAccess,
  phase: "prepare" | "deliver",
) => {
  const access = await holdMemberAccessOnTx(tx, {
    organizationId,
    userId,
    workspaceIds,
    permission: {
      authority: memberRole,
      required: BILLING_MATTER_READ_PERMISSION,
    },
  });
  if (
    workspaceIds.length > 0 &&
    access.type === "held" &&
    access.workspaceIds.length === workspaceIds.length
  ) {
    return access.workspaceIds;
  }
  if (phase === "deliver") {
    // The exports/ lifecycle owns cleanup of the stored file.
    writeMetricLine({ InvoiceExportUndelivered: 1 });
  }
  return null;
};

export const invoiceExportUnavailable = (kind: "invoice" | "report") =>
  new HandlerError({
    status: 404,
    code: "not_found",
    message: kind === "invoice" ? "Invoice not found" : "Report unavailable",
  });
