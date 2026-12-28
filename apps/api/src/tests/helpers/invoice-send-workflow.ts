import { withTestConfig } from "@stll/test-state";

import type { TransactionOf } from "@/api/db/scoped";
import { env } from "@/api/env";
import type { GatedTestDb } from "@/api/tests/gated-test-database";
import {
  type BillingWorkflow,
  withBillingWorkflow,
} from "@/api/tests/helpers/billing-workflow";

export const withInvoiceSend = async (
  databaseUrl: string,
  run: (
    fixture: BillingWorkflow & { tx: TransactionOf<GatedTestDb> },
  ) => Promise<() => Promise<void>>,
) =>
  await withTestConfig(env, async (testState) => {
    await withBillingWorkflow(databaseUrl, "invoices", async (fixture) => {
      testState.setConfig("FEATURE_INVOICE_LINKS", true);
      testState.setConfig("FEATURE_TIME_BILLING", true);
      testState.setConfig("API_FEATURE_ACCESS_GRANTS", {
        "invoice-links": [
          { type: "organization", organizationId: fixture.organizationId },
        ],
      });
      // PostgreSQL sets the expiry relative to the transaction clock. Keep it
      // stable through preparation, then re-read the committed outcome.
      const committed = await fixture.db.transaction(
        async (tx) => await run({ ...fixture, tx }),
      );
      await committed();
    });
  });
