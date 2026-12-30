import { Result } from "better-result";

import {
  INVOICE_REPORT_QUERY,
  INVOICE_REPORT_SCHEMA,
} from "@stll/api-contract/invoice-report";
import { BILLING_MATTER_READ_PERMISSION } from "@stll/permissions";

import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import { loadInvoiceReport } from "@/api/lib/billing/invoice-report";

const getMonthlyInvoiceReport = createSafeRootHandler(
  {
    effect: "unverified",
    contract: "patch",
    moneyResponse: INVOICE_REPORT_SCHEMA,
    description:
      "Preview monthly issued documents and cash movements across accessible matters, grouped by seller and currency. Received and refunded count recorded payments only. Legacy settlements list their record date separately. Amounts are minor units. Outstanding and currentExcess are current balances on the selected documents, not month-end balances. Returns the revision needed by invoice-reports.monthly.export.",
    permissions: BILLING_MATTER_READ_PERMISSION,
    accountAccess: ACCOUNT_ACCESS.sandbox,
    featureAccess: { featureId: "time-billing", type: "required" },
    mcp: {
      type: "capability",
      readClass: "tenant",
      reason: "billing_admin",
      consumesServices: false,
    },
    access: "read",
    query: INVOICE_REPORT_QUERY,
  },
  async function* ({ query, safeDb, session, getActiveWorkspaceIds }) {
    const workspaceIds = await getActiveWorkspaceIds();
    const result = yield* Result.await(
      safeDb(
        async (tx) =>
          await loadInvoiceReport(tx, {
            organizationId: session.activeOrganizationId,
            workspaceIds,
            query,
          }),
      ),
    );
    const { report } = yield* result;
    return Result.ok(report);
  },
);
export default getMonthlyInvoiceReport;
