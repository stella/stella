import type { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import {
  DOCUMENT_DELIVERY,
  EMPTY_AST,
} from "@stll/case-law-ingestion-core/ingestion-types";
import { plainTextIngestionResult } from "@stll/case-law-ingestion-core/plain-text-assembly";

import { caseLawDecisions, caseLawSources } from "@/api/db/schema";
import { partialObservationMetadata } from "@/api/handlers/case-law/ingestion/pipeline/decision-existing";
import { createSafeId } from "@/api/lib/branded-types";
import {
  absentDecisionTextFields,
  TEXT_ABSENCE_REASON,
} from "@/api/lib/case-law/decision-text";
import { READ_OUTCOME_METADATA_KEY } from "@/api/lib/errors/read-outcome";
import { sanitizeResult } from "@/api/lib/legal-search/ingestion-normalization";
import { caseLawSourceRow } from "@/api/tests/helpers/case-law-source-row";
import { createTestPglite } from "@/api/tests/pglite-test-db";

// A watermark advance that records the outcome the row already holds must
// leave `metadata` as stored. Every published, listed and activity index
// reads `metadata`; a rebuilt copy of a TOASTed value counts as a change to
// all of them, so the update could not stay on the heap page (no HOT).

const OUTCOME = { kind: "unavailable", cycles: 3 };
let client: PGlite;

// timeout: the first PGlite open in a tree builds the migrated schema snapshot.
beforeAll(
  async () => {
    client = await createTestPglite();
  },
  { timeout: 120_000 },
);

afterAll(async () => {
  await client.close();
});

const unreadObservation = (outcome: typeof OUTCOME) =>
  sanitizeResult(
    plainTextIngestionResult({
      caseNumber: "5C/12/2024",
      sourceDocumentId: "guid-1",
      court: "Okresný súd Bratislava I",
      country: "SVK",
      language: "sk",
      decisionDate: "2024-05-14",
      decisionType: "Rozsudok",
      textFields: absentDecisionTextFields(TEXT_ABSENCE_REASON.NOT_PUBLISHED),
      metadata: { [READ_OUTCOME_METADATA_KEY]: outcome },
      rawHash: "hash",
      documentAst: EMPTY_AST,
      documentDelivery: DOCUMENT_DELIVERY.DEFERRED,
    }),
  ).unwrap();

test("recording the outcome a row already holds is a heap-only update", async () => {
  const db = drizzle({ client });
  const sourceId = createSafeId<"caseLawSource">();
  const decisionId = createSafeId<"caseLawDecision">();
  await db
    .insert(caseLawSources)
    .values(caseLawSourceRow({ adapterKey: "hot", id: sourceId, name: "hot" }));
  // Large and incompressible enough that Postgres stores it out of line
  // (TOAST); a fixed linear congruential sequence keeps it reproducible.
  let state = 1;
  const filler = Array.from({ length: 4000 }, (_, index) => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    return `${index}-${state.toString(36)}`;
  }).join(" ");
  await db.insert(caseLawDecisions).values({
    id: decisionId,
    sourceId,
    caseNumber: "5C/12/2024",
    court: "Okresný súd Bratislava I",
    country: "SVK",
    language: "sk",
    languageGroupKey: "hot",
    metadata: { filler, [READ_OUTCOME_METADATA_KEY]: OUTCOME },
  });

  const advance = async (outcome: typeof OUTCOME, order: bigint) => {
    await client.exec("VACUUM case_law_decisions");
    return await db.transaction(async (tx) => {
      const before = await tx.execute<{ updated: number; hot: number }>(
        sql`SELECT pg_stat_get_xact_tuples_updated('case_law_decisions'::regclass)::integer AS updated, pg_stat_get_xact_tuples_hot_updated('case_law_decisions'::regclass)::integer AS hot`,
      );
      await tx
        .update(caseLawDecisions)
        .set({
          sourceObservationOrder: order,
          metadata: partialObservationMetadata(unreadObservation(outcome)),
          updatedAt: sql`${caseLawDecisions.updatedAt}`,
        })
        .where(eq(caseLawDecisions.id, decisionId));
      const after = await tx.execute<{ updated: number; hot: number }>(
        sql`SELECT pg_stat_get_xact_tuples_updated('case_law_decisions'::regclass)::integer AS updated, pg_stat_get_xact_tuples_hot_updated('case_law_decisions'::regclass)::integer AS hot`,
      );
      const [start, end] = [before.rows.at(0), after.rows.at(0)];
      return {
        updated: (end?.updated ?? 0) - (start?.updated ?? 0),
        hot: (end?.hot ?? 0) - (start?.hot ?? 0),
      };
    });
  };
  const stored = async () =>
    (
      await db
        .select({ metadata: caseLawDecisions.metadata })
        .from(caseLawDecisions)
        .where(eq(caseLawDecisions.id, decisionId))
    ).at(0)?.metadata?.[READ_OUTCOME_METADATA_KEY];

  // A first write settles trigger-derived columns a fresh row leaves unset.
  await advance(OUTCOME, 1n);

  expect(await advance(OUTCOME, 2n)).toEqual({ updated: 1, hot: 1 });
  expect(await stored()).toEqual(OUTCOME);

  // A different outcome is a real change, and it is stored.
  const next = { kind: "unavailable", cycles: 4 };
  // Not heap-only: shows the indexes really read the rebuilt value, so the
  // heap-only update above is the guard's doing.
  expect(await advance(next, 3n)).toEqual({ updated: 1, hot: 0 });
  expect(await stored()).toEqual(next);
});
