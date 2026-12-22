/**
 * Maintenance only. Use an opaque case UUID referencing the operator decision.
 * Inspect the account before changing it. A resume names the pause it reviewed.
 *   bun run src/scripts/account-access.ts status <user-id>
 *   bun run src/scripts/account-access.ts pause <user-id> <case-uuid>
 *   bun run src/scripts/account-access.ts resume <user-id> <case-uuid> <pause-uuid>
 */
import { panic } from "better-result";
import * as v from "valibot";

import { runScriptWithErrorOutput } from "@stll/errors/script-error";

import {
  changeAccountAccess,
  readAccountAccess,
} from "@/api/lib/db/account-row";
import { withAggregateTransaction } from "@/api/lib/db/aggregate-lock";
import { openMaintenanceDb } from "@/api/lib/db/maintenance-db";
import { parseAuthProviderId } from "@/api/lib/safe-id-boundaries";

const id = v.pipe(v.string(), v.uuid(), v.toLowerCase());
const user = v.string();
const command = v.safeParse(
  v.union([
    v.strictTuple([v.literal("status"), user]),
    v.strictTuple([v.literal("pause"), user, id]),
    v.strictTuple([v.literal("resume"), user, id, id]),
  ]),
  process.argv.slice(2),
);
if (!command.success) {
  panic(
    "Expected status <user-id>, pause <user-id> <case-uuid> or resume <user-id> <case-uuid> <pause-uuid>",
  );
}
const [action, rawUserId, caseId, pauseId] = command.output;
const userId =
  parseAuthProviderId<"user">(rawUserId) ?? panic("Invalid account identifier");
const db = openMaintenanceDb({ readOnly: action === "status" });
await runScriptWithErrorOutput(async () => {
  const result = await withAggregateTransaction(db, async (tx) => {
    switch (action) {
      case "status": {
        const row = await readAccountAccess(tx, userId);
        if (!row) {
          return { status: "missing" } as const;
        }
        return {
          status: row.pauseId === null ? "active" : "paused",
          pauseId: row.pauseId,
        } as const;
      }
      case "pause":
        return await changeAccountAccess(tx, { userId, action, caseId });
      case "resume":
        return await changeAccountAccess(tx, {
          userId,
          action,
          caseId,
          pauseId,
        });
      default:
        action satisfies never;
        return panic("Unknown account action");
    }
  });
  console.log(JSON.stringify(result));
  if (result.status === "missing" || result.status === "stale") {
    process.exitCode = 1;
  }
});
