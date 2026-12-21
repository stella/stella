/** bun run src/scripts/account-activity-review.ts <organization-id> */
import { panic } from "better-result";

import { runScriptWithErrorOutput } from "@stll/errors/script-error";
import { Temporal } from "@stll/time";

import { readAccountActivity } from "@/api/lib/db/account-activity-review";
import { withAggregateTransaction } from "@/api/lib/db/aggregate-lock";
import { openMaintenanceDb } from "@/api/lib/db/maintenance-db";
import { parseAuthProviderId } from "@/api/lib/safe-id-boundaries";

await runScriptWithErrorOutput(async () => {
  const [id, ...extra] = process.argv.slice(2);
  const organizationId = id && parseAuthProviderId<"organization">(id);
  if (!organizationId || extra.length) {
    return panic("Expected one organization ID");
  }
  const db = openMaintenanceDb({ readOnly: true });
  const until = new Date(Temporal.Now.instant().epochMilliseconds);
  const report = await withAggregateTransaction(
    db,
    async (tx) => await readAccountActivity(tx, organizationId, until),
  );
  console.log(JSON.stringify(report));
  if (report.grantsTruncated || report.usageTruncated) {
    process.exitCode = 1;
  }
});
