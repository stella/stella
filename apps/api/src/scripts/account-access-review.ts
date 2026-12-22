/** bun run src/scripts/account-access-review.ts <review-reference> */
import { panic } from "better-result";

import { runScriptWithErrorOutput } from "@stll/errors/script-error";

import { createAccessObservations } from "@/api/lib/auth/access-observation";
import { readAccessReview } from "@/api/lib/db/account-access-review";
import { withAggregateTransaction } from "@/api/lib/db/aggregate-lock";
import { openMaintenanceDb } from "@/api/lib/db/maintenance-db";

await runScriptWithErrorOutput(async () => {
  const [reference, ...extra] = process.argv.slice(2);
  if (!reference || extra.length) {
    panic("Expected one review reference");
  }
  const observations = createAccessObservations();
  try {
    const review = await observations.read(reference);
    if (!review) {
      console.log(JSON.stringify({ status: "unavailable" }));
      process.exitCode = 1;
      return;
    }
    const db = openMaintenanceDb({ readOnly: true });
    const result = await withAggregateTransaction(
      db,
      async (tx) => await readAccessReview(tx, review),
    );
    console.log(
      JSON.stringify({
        observedAt: new Date(review.observedAt).toISOString(),
        surface: review.surface,
        ...result,
      }),
    );
    if (result.status === "missing") {
      process.exitCode = 1;
    }
  } finally {
    observations.close();
  }
});
