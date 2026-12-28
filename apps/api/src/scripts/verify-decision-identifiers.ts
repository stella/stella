import { parseArgs } from "node:util";

import { runScriptWithErrorOutput } from "@stll/errors/script-error";

import {
  DECISION_IDENTIFIER_BACKFILL_VERSION,
  verifyDecisionIdentifierBackfill,
} from "@/api/handlers/case-law/ingestion/decision-identifier-backfill";
import { openCaseLawReadOnlySession } from "@/api/lib/case-law/maintenance-lane";

/** Read-only cutover receipt after the scheduled identifier pass and resolver drain. */
await runScriptWithErrorOutput(async () => {
  const { values } = parseArgs({
    options: { us: { type: "boolean" } },
  });
  const { rootDb } = await openCaseLawReadOnlySession({
    reads: { listedFor: "src/scripts/verify-decision-identifiers.ts" },
  });
  const verification = await verifyDecisionIdentifierBackfill(
    rootDb,
    undefined,
    values.us ? DECISION_IDENTIFIER_BACKFILL_VERSION : undefined,
  );
  await Bun.write(Bun.stdout, `${JSON.stringify(verification, null, 2)}\n`);
  // The read-only handle borrows global Bun SQL pools; this one-shot command
  // exits after its receipt rather than leaving idle pool connections alive.
  process.exit(verification.status === "ready-for-cutover" ? 0 : 2);
});
