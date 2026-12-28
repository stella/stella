/**
 * Report the next page of skills without reading the corpus. With --apply,
 * extract missing citations, resuming from the last committed page. Once a
 * pass finishes, the next run starts at the beginning and keeps existing pins.
 *
 *   bun run src/scripts/backfill-skill-citations.ts --apply [--limit 10000]
 */
import { eq } from "drizzle-orm";

import { runBackfillPass } from "@stll/db-load-gate/backfill-pass";
import { runScriptWithErrorOutput } from "@stll/errors/script-error";

import { createScriptBackfillRuntime } from "@/api/db/backfill-runtime";
import { databaseBackfillStates } from "@/api/db/schema";
import {
  backfillSkillCitationsStep,
  readSkillCitationPage,
} from "@/api/lib/agent-skills/citation-backfill";
import { withAggregateTransaction } from "@/api/lib/db/aggregate-lock";
import { openMaintenanceDb } from "@/api/lib/db/maintenance-db";
import { legislationPublicReadDb } from "@/api/lib/legislation-public-read-db";
import { backfillEntrypoints } from "@/api/scripts/backfill-entrypoint";
import { rejectUnknownFlags } from "@/api/scripts/repair-flags";

const USAGE = `Usage: bun run src/scripts/backfill-skill-citations.ts [options]

  --dry-run      Preview the next page only (default).
  --apply        Fill missing citations, resuming the saved pass.
  --limit <n>    Maximum skills examined in this run (default 10000).`;

rejectUnknownFlags({ known: ["limit"], usage: USAGE, positionals: "reject" });

await runScriptWithErrorOutput(async () => {
  const plan = backfillEntrypoints["skill-citations"]({
    args: process.argv.slice(2),
  });
  const db = openMaintenanceDb({ readOnly: !plan.apply });
  if (!plan.apply) {
    const preview = await withAggregateTransaction(db, async (tx) => {
      const [checkpoint] = await tx
        .select({ cursor: databaseBackfillStates.cursor })
        .from(databaseBackfillStates)
        .where(eq(databaseBackfillStates.name, plan.name))
        .limit(1);
      const page = await readSkillCitationPage(
        tx,
        checkpoint?.cursor ?? null,
        Math.min(plan.initialSize, plan.limit),
      );
      const skills = page.type === "complete" ? page.rows : page.shown;
      return {
        mode: "dry-run",
        scanned: skills.length,
        pendingExtraction: skills.filter(({ pinned }) => !pinned).length,
        more: page.type === "partial",
      };
    });
    console.log(JSON.stringify(preview));
    return;
  }

  const runtime = plan.open((options) =>
    createScriptBackfillRuntime({ ...options, db }),
  );
  const totals = { scanned: 0, pinned: 0, inserted: 0, unresolved: 0 };
  try {
    const pass = await runBackfillPass({
      sleep: Bun.sleep,
      step: async () => {
        const batch = await backfillSkillCitationsStep({
          runtime,
          legislationDb: legislationPublicReadDb,
          remaining: plan.limit - totals.scanned,
          pageSize: plan.initialSize,
        });
        totals.scanned += batch.value.scanned;
        totals.pinned += batch.value.pinned;
        totals.inserted += batch.value.inserted;
        totals.unresolved += batch.value.unresolved;
        const done = batch.done || totals.scanned >= plan.limit;
        if (done) {
          console.log(JSON.stringify({ complete: batch.done, ...totals }));
        }
        return { ...batch, done };
      },
    });
    if (pass.isErr()) {
      throw pass.error;
    }
  } finally {
    await runtime.close();
  }
});
