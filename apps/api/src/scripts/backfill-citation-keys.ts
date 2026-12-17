import { panic } from "better-result";
/**
 * Fill a decision's missing citation and docket family keys using the
 * ingestion projection. Citation rows and recanonicalization belong to
 * identifier reconciliation.
 *
 * A row with no canonical key can remain NULL. The keyset cursor advances
 * past it so the pass resumes without revisiting it.
 *
 *   bun apps/api/src/scripts/backfill-citation-keys.ts
 */
import { sql } from "drizzle-orm";

import { runBackfillPass } from "@stll/db-load-gate/backfill-pass";
import { runScriptWithErrorOutput } from "@stll/errors/script-error";

import { createScriptBackfillRuntime } from "@/api/db/backfill-runtime";
import {
  type ExclusiveCitationGraphTransaction,
  runExclusiveCitationGraphTransaction,
} from "@/api/lib/case-law/citation-graph-transaction";
import {
  writeDecisionResolution,
  writtenDecisions,
} from "@/api/lib/case-law/decision-resolution-write";
import type { DecisionResolutionWriteTransaction } from "@/api/lib/case-law/decision-resolution-write";
import { enterCaseLawMaintenanceLane } from "@/api/lib/case-law/maintenance-lane";
import { lockCaseLawDecisionRows } from "@/api/lib/db/aggregate-lock";
import { executedRows } from "@/api/lib/db/executed-rows";
import { brandPersistedCaseLawDecisionId } from "@/api/lib/safe-id-boundaries";
import { isRecord } from "@/api/lib/type-guards";
import {
  decisionKeysToWrite,
  rowKeysChange,
} from "@/api/scripts/backfill-citation-keys-plan";
import { backfillEntrypoints } from "@/api/scripts/backfill-entrypoint";

const plan = backfillEntrypoints["citation-keys"]({
  args: process.argv.slice(2),
});
const storedText = (value: unknown): string | null =>
  typeof value === "string" ? value : null;

const readDecisionId = (row: unknown) =>
  isRecord(row) && typeof row["id"] === "string"
    ? brandPersistedCaseLawDecisionId(row["id"])
    : panic("Decision key page returned an invalid row");

const readKeyedDecision = (row: unknown) => {
  if (
    !isRecord(row) ||
    typeof row["id"] !== "string" ||
    typeof row["case_number"] !== "string" ||
    typeof row["country"] !== "string"
  ) {
    return panic("Decision key batch returned an invalid row");
  }
  const stored = storedText(row["citation_key"]);
  const storedFamily = storedText(row["docket_family_key"]);
  const next = decisionKeysToWrite({
    storedReference: row["case_number"],
    storedReferenceType: row["case_number_type"],
    storedCitationKey: stored,
    country: row["country"],
    storedDocketFamilyKey: storedFamily,
  });
  return {
    id: brandPersistedCaseLawDecisionId(row["id"]),
    key: next.citationKey,
    stored,
    family: next.docketFamilyKey,
    storedFamily,
  };
};

/** Store the batch's new keys, one statement for the batch. */
const writeDecisionKeysTx = async (
  tx: DecisionResolutionWriteTransaction<ExclusiveCitationGraphTransaction>,
  changed: readonly ReturnType<typeof readKeyedDecision>[],
): Promise<void> => {
  const values = sql.join(
    changed.map(
      ({ family, id, key }) =>
        sql`(${id}::uuid, ${key}::varchar, ${family}::text)`,
    ),
    sql`, `,
  );
  // audit: skip — operator backfill of derived public case-law keys
  await tx.execute(sql`
    WITH v(id, key, family) AS (VALUES ${values})
    UPDATE case_law_decisions AS t
       SET citation_key = v.key,
           docket_family_key = v.family
      FROM v
     WHERE t.id = v.id`);
};

// The maintenance lane serializes operator work before its first statement.
await runScriptWithErrorOutput(async () => {
  const { rootDb } = await enterCaseLawMaintenanceLane();
  const runtime = plan.open(
    (options) => createScriptBackfillRuntime({ ...options, db: rootDb }),
    { name: `${plan.name}:${plan.tableName}`, tableName: plan.tableName },
  );
  let seen = 0;
  let keyed = 0;
  try {
    const pass = await runBackfillPass({
      step: async () =>
        await runtime.step(
          async ({ tx: batchTx, size, cursor }) =>
            await runExclusiveCitationGraphTransaction(
              async (run) => await run(batchTx),
              async (tx) => {
                const page = executedRows(
                  await tx.execute(sql`
                    SELECT id
                      FROM case_law_decisions
                     WHERE (citation_key IS NULL OR docket_family_key IS NULL)
                       ${cursor === null ? sql`` : sql`AND id > ${cursor}::uuid`}
                     ORDER BY id
                     LIMIT ${size}`),
                ).map(readDecisionId);
                await lockCaseLawDecisionRows({ tx, decisionIds: page });
                const rows = executedRows(
                  await tx.execute(sql`
                    SELECT id, case_number, case_number_type, country,
                           citation_key, docket_family_key
                      FROM case_law_decisions
                     WHERE id = ANY(string_to_array(${page.join(",")}, ',')::uuid[])
                     ORDER BY id`),
                ).map(readKeyedDecision);
                const changed = rows.filter(rowKeysChange);
                if (changed.length > 0) {
                  // The keys change under the rows' resolution write, which
                  // reopens the citations under their old and new keys.
                  await writeDecisionResolution(
                    tx,
                    changed.map(({ id }) => id),
                    async (keyTx) => {
                      await writeDecisionKeysTx(keyTx, changed);
                      return {
                        value: undefined,
                        written: writtenDecisions(changed),
                      };
                    },
                    { countedInputs: "kept", holderReopen: "keep-links" },
                  );
                }
                return {
                  cursor: page.at(-1) ?? cursor,
                  done: page.length < size,
                  value: { seen: rows.length, keyed: changed.length },
                };
              },
            ),
        ),
      onBatch: ({ value }) => {
        seen += value.seen;
        keyed += value.keyed;
        console.log(`  case_law_decisions: ${seen} scanned, ${keyed} keyed`);
      },
      sleep: Bun.sleep,
    });
    if (pass.isErr()) {
      throw pass.error;
    }
  } finally {
    await runtime.close();
  }
  console.log(`Done. decisions ${keyed}/${seen}.`);
  process.exit(0);
});
