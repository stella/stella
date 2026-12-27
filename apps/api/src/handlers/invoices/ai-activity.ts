import { Result } from "better-result";
import * as v from "valibot";

import { withBillingRead } from "@stll/permissions";

import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import { readInvoiceAiActivity } from "@/api/lib/billing/invoice-ai-activity";
import { LIMITS } from "@/api/lib/limits";

const month = /^(?!0000)[0-9]{4}-(?:0[1-9]|1[0-2])$/u;
const invoiceAiActivity = createSafeHandler(
  {
    effect: "unverified",
    contract: "patch",
    description:
      "Read your own AI activity on the matter for the months selected in a draft invoice.",
    permissions: withBillingRead({ invoice: ["create"] }),
    accountAccess: ACCOUNT_ACCESS.sandbox,
    featureAccess: { featureId: "time-billing", type: "required" },
    mcp: { type: "internal", reason: "billing_ui" },
    access: "read",
    aggregateMutation: {
      type: "independent",
      reason:
        "Reads the drafter's own activity for selected months without changing the invoice or usage records.",
    },
    body: v.object({
      months: v.pipe(
        v.array(v.pipe(v.string(), v.maxLength(7), v.regex(month))),
        v.minLength(1),
        v.maxLength(2 * LIMITS.invoiceSourceItemsPerKind),
      ),
    }),
  },
  async function* ({ safeDb, session, user, workspaceId, body }) {
    const rows = yield* Result.await(
      safeDb(async (tx) =>
        readInvoiceAiActivity(tx, {
          organizationId: session.activeOrganizationId,
          workspaceId,
          userId: user.id,
          months: body.months,
        }),
      ),
    );
    return Result.ok(rows);
  },
);
export default invoiceAiActivity;
