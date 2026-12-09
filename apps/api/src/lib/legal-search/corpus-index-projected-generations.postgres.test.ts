import { panic } from "better-result";
import { describe, expect, spyOn, test } from "bun:test";
import { and, eq, inArray, sql } from "drizzle-orm";

import { DECISION_IDENTIFIER_TYPES } from "@stll/legal-ast/decision-identifier";

import {
  caseLawDecisions,
  corpusIndexProjectionIntents,
  corpusIndexProjectionStates,
} from "@/api/db/schema";
import { decisionDocketColumns } from "@/api/handlers/case-law/ingestion/pipeline/decision-docket-columns";
import { toSafeId } from "@/api/lib/branded-types";
import { executedRows } from "@/api/lib/db/executed-rows";
import {
  CORPUS_INDEX_MANIFESTS,
  corpusIndexIdFromManifest,
  corpusIndexManifestDigest,
} from "@/api/lib/legal-search/corpus-index-manifest";
import {
  readCorpusIndexStaleHeldCopiesTx,
  setCorpusIndexRouteModeTx,
} from "@/api/lib/legal-search/corpus-index-projected-generations";
import { repairAppliedCorpusProjectionDriftTx } from "@/api/lib/legal-search/corpus-index-projection-census-store";
import {
  lockActiveCorpusProjectionSourceTx,
  synchronizeLockedCorpusProjectionDesiredStateTx,
} from "@/api/lib/legal-search/corpus-index-projection-desired-state";
import { writeProjectedCorpusColumnsTx } from "@/api/lib/legal-search/corpus-projectability-write";
import { logger } from "@/api/lib/observability/logger";
import { isRecord } from "@/api/lib/type-guards";
import {
  type GatedTestDb,
  withGatedTestClients,
} from "@/api/tests/gated-test-database";

/**
 * An erase-only route on the real schema, with the state guard
 * (`guard_corpus_index_projection_state`) installed: a whole generation keeps
 * the upsert copy it holds of a decision of that jurisdiction through a
 * content change, so its state trails the canonical epoch, and the census
 * repair's bookkeeping on that trailing state still runs while a desired
 * change at its stale epoch is refused.
 */

const databaseUrl = process.env["DATABASE_URL"];
const runPostgresTests = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

/** A whole generation (every jurisdiction) and a partial one (USA only). */
const WHOLE = "case_law_v11";
const PARTIAL = "case_law_v13";
const GENERATIONS = [WHOLE, PARTIAL] as const;

/** The columns the census repair writes: work bookkeeping and the named copy. */
const REPAIR_BOOKKEEPING = new Set([
  "work_status",
  "retry_not_before",
  "failure_attempts",
  "no_progress_attempts",
  "last_failure_kind",
  "last_failure_message",
  "updated_at",
  "applied_action",
  "applied_epoch",
  "applied_revision",
  "applied_fingerprint",
  "applied_index_id",
  "applied_at",
  // Derived from the named revision by its own trigger.
  "applied_revision_settled",
]);

type Fixture = { sourceId: string; entityId: string; revision: string };

/** The rows the setup created, so a failed setup removes only them. */
type Seeded = { generations: string[]; source: boolean; decision: boolean };

/** One generation's whole state row of the decision, as PostgreSQL holds it. */
const stateRowOf = async (
  db: GatedTestDb,
  generation: string,
  entityId: string,
): Promise<Record<string, unknown> | undefined> => {
  const row = executedRows(
    await db.execute(sql`
      SELECT to_jsonb(state)::text AS row
      FROM corpus_index_projection_states state
      WHERE family = 'case_law' AND generation = ${generation}
        AND entity_id = ${entityId}
    `),
  ).at(0);
  if (row === undefined) {
    return undefined;
  }
  const parsed: unknown =
    isRecord(row) && typeof row["row"] === "string"
      ? JSON.parse(row["row"])
      : panic("Unexpected projection state row");
  return isRecord(parsed) ? parsed : panic("Unexpected projection state JSON");
};

const requireStateRow = async (
  db: GatedTestDb,
  generation: string,
  entityId: string,
) =>
  (await stateRowOf(db, generation, entityId)) ??
  panic(`No ${generation} state of the decision`);

const desiredOf = (row: Record<string, unknown>) => ({
  action: row["desired_action"],
  epoch: row["desired_epoch"],
  fingerprint: row["desired_fingerprint"],
  indexId: row["desired_index_id"],
  at: row["desired_at"],
});

const canonicalEpochOf = async (db: GatedTestDb, entityId: string) => {
  const row = executedRows(
    await db.execute(sql`
      SELECT projection_epoch::text AS epoch FROM case_law_decisions
      WHERE id = ${entityId}
    `),
  ).at(0);
  return isRecord(row) && typeof row["epoch"] === "string"
    ? Number(row["epoch"])
    : panic("The fixture decision is gone");
};

const revisionStatusOf = async (db: GatedTestDb, revision: string) =>
  (
    await db
      .select({ status: corpusIndexProjectionIntents.status })
      .from(corpusIndexProjectionIntents)
      .where(
        eq(
          corpusIndexProjectionIntents.id,
          toSafeId<"corpusIndexProjectionIntent">(revision),
        ),
      )
  ).at(0)?.status ?? panic("No such revision");

/** Runs one statement alone: whether it committed, or the guard's refusal. */
const attempt = async (
  db: GatedTestDb,
  statement: ReturnType<typeof sql>,
): Promise<{ accepted: boolean; message: string }> => {
  try {
    await db.execute(statement);
    return { accepted: true, message: "" };
  } catch (error) {
    // The message is the guard's RAISE text, which the test checks.
    const messages: string[] = [];
    for (
      let current: unknown = error, depth = 0;
      current instanceof Error && depth < 6;
      current = current.cause, depth += 1
    ) {
      messages.push(current.message);
    }
    return { accepted: false, message: messages.join(" | ") };
  }
};

/**
 * Removes one generation's rows. Nonterminal projection history is deletable
 * only while the generation is retiring under the rebuild fence; its route
 * modes, seedings and proofs cascade with it.
 */
const removeGeneration = async (db: GatedTestDb, generation: string) => {
  await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(1937007986, 1)`);
    await tx.execute(sql`
      UPDATE corpus_index_generations SET status = 'retiring'
      WHERE family = 'case_law' AND generation = ${generation}
    `);
    await tx.execute(sql`
      DELETE FROM corpus_index_projection_states
      WHERE family = 'case_law' AND generation = ${generation}
    `);
    await tx.execute(sql`
      DELETE FROM corpus_index_projection_intents
      WHERE family = 'case_law' AND generation = ${generation}
    `);
  });
  await db.execute(sql`
    UPDATE corpus_index_generations SET status = 'retired'
    WHERE family = 'case_law' AND generation = ${generation}
  `);
  await db.execute(sql`
    DELETE FROM corpus_index_generations
    WHERE family = 'case_law' AND generation = ${generation}
  `);
};

/**
 * Both generations building, and one USA decision written and projected by
 * the canonical writer's projection step, so each generation desires its
 * derived upsert.
 */
const seedDecision = async (
  db: GatedTestDb,
  { sourceId, entityId }: Fixture,
  seeded: Seeded,
) => {
  const suffix = entityId.replaceAll("-", "").slice(-12);
  for (const generation of GENERATIONS) {
    // db-await-in-loop: two fixture generations, each recorded as it lands
    await db.execute(sql`
      INSERT INTO corpus_index_generations (
        family, generation, cluster, manifest_digest, status
      ) VALUES (
        'case_law', ${generation}, 'q09',
        ${corpusIndexManifestDigest(CORPUS_INDEX_MANIFESTS[generation])},
        'building'
      )
    `);
    seeded.generations.push(generation);
  }
  await db.execute(sql`
    INSERT INTO case_law_sources (id, adapter_key, name)
    VALUES (${sourceId}, ${`erase-only-held-${suffix}`}, 'Erase-only held copy')
  `);
  seeded.source = true;
  await db.transaction(async (tx) => {
    await tx.insert(caseLawDecisions).values({
      id: toSafeId<"caseLawDecision">(entityId),
      sourceId: toSafeId<"caseLawSource">(sourceId),
      ...decisionDocketColumns({
        caseNumber: `No. 22-${Number.parseInt(suffix.slice(-5), 16)}`,
        caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
        country: "USA",
      }),
      court: "Supreme Court of the United States",
      courtId: "scotus",
      country: "USA",
      language: "en",
      contentHash: "a".repeat(64),
    });
    const subject = {
      family: "case_law",
      entityId: toSafeId<"caseLawDecision">(entityId),
    } as const;
    const lock =
      (await lockActiveCorpusProjectionSourceTx(tx, subject)) ??
      panic("expected an active projection");
    await synchronizeLockedCorpusProjectionDesiredStateTx(tx, {
      lock,
      subject,
    });
  });
  seeded.decision = true;
};

/**
 * The whole generation serves its desired upsert: one revision appended,
 * committed and applied long enough ago that every publish fence has passed,
 * and named by the state.
 */
const serveHeldCopy = async (
  db: GatedTestDb,
  { entityId, revision }: Fixture,
  desired: { epoch: number; fingerprint: string; indexId: string },
) => {
  await db.execute(sql`
    INSERT INTO corpus_index_projection_intents (
      id, family, generation, entity_id, epoch, fingerprint, index_id, status,
      lease_token, lease_expires_at
    ) VALUES (
      ${revision}, 'case_law', ${WHOLE}, ${entityId}, ${desired.epoch},
      ${desired.fingerprint}, ${desired.indexId}, 'reserved',
      ${Bun.randomUUIDv7()}, clock_timestamp() + interval '5 minutes'
    )
  `);
  await db.execute(sql`
    UPDATE corpus_index_projection_intents
    SET status = 'append_started',
        append_started_at = clock_timestamp() - interval '2 hours'
    WHERE id = ${revision}
  `);
  await db.execute(sql`
    UPDATE corpus_index_projection_intents
    SET status = 'append_committed',
        append_committed_at = clock_timestamp() - interval '2 hours',
        expected_document_count = 1
    WHERE id = ${revision}
  `);
  await db.execute(sql`
    UPDATE corpus_index_projection_intents
    SET status = 'applied', lease_token = NULL, lease_expires_at = NULL,
        applied_at = clock_timestamp() - interval '2 hours'
    WHERE id = ${revision}
  `);
  await db.execute(sql`
    UPDATE corpus_index_projection_states
    SET applied_action = 'upsert', applied_epoch = ${desired.epoch},
        applied_revision = ${revision},
        applied_fingerprint = ${desired.fingerprint},
        applied_index_id = ${desired.indexId}, applied_at = clock_timestamp()
    WHERE family = 'case_law' AND generation = ${WHOLE}
      AND entity_id = ${entityId}
  `);
};

/**
 * A canonical content change through the projectability owner, in the
 * desired writers' lock order (the source share lock, then the decision row),
 * re-derived in its transaction by the canonical synchronizer. Returns
 * whether the write held, and the stale-held events it logged.
 */
const changeContent = async (db: GatedTestDb, { entityId }: Fixture) => {
  const info = spyOn(logger, "info");
  try {
    const written = await db.transaction(
      async (tx) =>
        await writeProjectedCorpusColumnsTx(tx, {
          family: "case_law",
          id: toSafeId<"caseLawDecision">(entityId),
          columns: { contentHash: "b".repeat(64) },
          where: undefined,
        }),
    );
    return {
      written,
      staleHeld: info.mock.calls.flatMap(([event, fields]) =>
        event === "corpus_index.stale_held_copy" ? [fields] : [],
      ),
    };
  } finally {
    info.mockRestore();
  }
};

if (!databaseUrl || !runPostgresTests) {
  describe.skip("erase-only routes under the state guard (postgres)", () => {
    test("requires STELLA_RUN_POSTGRES_TESTS=true and DATABASE_URL", () => {
      expect(true).toBe(true);
    });
  });
} else {
  describe("erase-only routes under the state guard (postgres)", () => {
    // timeout: about forty sequential statements on the shared gated database.
    test("a held upsert outlives a content change on its erase-only route, and census repair still runs on the trailing state", async () => {
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const { db } = openClient();
        const fixture: Fixture = {
          sourceId: Bun.randomUUIDv7(),
          entityId: Bun.randomUUIDv7(),
          revision: Bun.randomUUIDv7(),
        };
        const { entityId, revision } = fixture;
        const seeded: Seeded = {
          generations: [],
          source: false,
          decision: false,
        };
        try {
          await seedDecision(db, fixture, seeded);
          const firstEpoch = await canonicalEpochOf(db, entityId);
          const derived = desiredOf(await requireStateRow(db, WHOLE, entityId));
          const partialBefore = desiredOf(
            await requireStateRow(db, PARTIAL, entityId),
          );
          // Both generations upsert the decision at the canonical epoch.
          expect(derived).toMatchObject({
            action: "upsert",
            epoch: firstEpoch,
            indexId: corpusIndexIdFromManifest(
              CORPUS_INDEX_MANIFESTS.case_law_v11,
              "USA",
            ),
          });
          expect(partialBefore).toMatchObject({
            action: "upsert",
            epoch: firstEpoch,
          });
          await serveHeldCopy(db, fixture, {
            epoch: firstEpoch,
            fingerprint:
              typeof derived.fingerprint === "string"
                ? derived.fingerprint
                : panic("The derived upsert has no fingerprint"),
            indexId:
              typeof derived.indexId === "string"
                ? derived.indexId
                : panic("The derived upsert has no index"),
          });
          const held = await requireStateRow(db, WHOLE, entityId);
          const partialHeld = await requireStateRow(db, PARTIAL, entityId);
          expect(held["applied_revision"]).toBe(revision);

          // The mode, through its owner: no projection state is written.
          const set = await db.transaction(
            async (tx) =>
              await setCorpusIndexRouteModeTx(tx, {
                family: "case_law",
                generation: WHOLE,
                jurisdiction: "USA",
                mode: "erase-only",
                actor: "operator:test",
                reason: "route mode under test",
              }),
          );
          expect(set.isOk() ? set.value : set.error.message).toEqual({
            before: "upsert",
            after: "erase-only",
            changed: true,
          });
          expect(await stateRowOf(db, WHOLE, entityId)).toEqual(held);
          expect(await stateRowOf(db, PARTIAL, entityId)).toEqual(partialHeld);
          expect(await canonicalEpochOf(db, entityId)).toBe(firstEpoch);

          // A content change moves the canonical epoch. The partial
          // generation takes the new upsert; the erase-only route is told
          // nothing, so the copy it holds stays as it was, trailing.
          // The synchronizer counts the one copy it left stale.
          expect(await changeContent(db, fixture)).toEqual({
            written: true,
            staleHeld: [{ generation: WHOLE, jurisdiction: "USA", count: 1 }],
          });
          const secondEpoch = await canonicalEpochOf(db, entityId);
          expect(secondEpoch).toBeGreaterThan(firstEpoch);
          const partialAfter = desiredOf(
            await requireStateRow(db, PARTIAL, entityId),
          );
          expect(partialAfter).toMatchObject({
            action: "upsert",
            epoch: secondEpoch,
          });
          expect(partialAfter.fingerprint).not.toBe(partialBefore.fingerprint);
          expect(await stateRowOf(db, WHOLE, entityId)).toEqual(held);
          expect(
            await db.transaction(
              async (tx) =>
                await readCorpusIndexStaleHeldCopiesTx(tx, {
                  generation: WHOLE,
                  jurisdiction: "USA",
                }),
            ),
          ).toEqual({ count: 1, bound: "exact" });

          // The census repair of the held copy: the guard admits its
          // bookkeeping on the trailing state, and it leaves the desired
          // tuple as the route kept it.
          const repaired = await db.transaction(
            async (tx) =>
              await repairAppliedCorpusProjectionDriftTx(tx, {
                family: "case_law",
                generation: WHOLE,
                indexId:
                  typeof derived.indexId === "string"
                    ? derived.indexId
                    : panic("The derived upsert has no index"),
                revisions: [toSafeId<"corpusIndexProjectionIntent">(revision)],
              }),
          );
          expect(repaired).toBe(1);
          const afterRepair = await requireStateRow(db, WHOLE, entityId);
          expect(desiredOf(afterRepair)).toEqual(desiredOf(held));
          expect(afterRepair["desired_epoch"]).toBe(firstEpoch);
          expect(afterRepair).toMatchObject({
            work_status: "repair_scheduled",
            applied_action: null,
            applied_revision: null,
          });
          const changed = Object.keys(afterRepair).filter(
            (column) =>
              JSON.stringify(afterRepair[column]) !==
              JSON.stringify(held[column]),
          );
          expect(changed).toContain("work_status");
          expect(changed).toContain("applied_revision");
          expect(
            changed.filter((column) => !REPAIR_BOOKKEEPING.has(column)),
          ).toEqual([]);
          expect(await revisionStatusOf(db, revision)).toBe("cleanup_pending");
          expect(await canonicalEpochOf(db, entityId)).toBe(secondEpoch);

          // The guard is live on this row: a desired change at the stale
          // epoch, and an epoch ahead of the canonical one, are refused and
          // leave the row as the repair left it.
          const staleErase = await attempt(
            db,
            sql`
              UPDATE corpus_index_projection_states
              SET desired_action = 'erase', desired_fingerprint = NULL,
                  desired_index_id = NULL, desired_at = clock_timestamp()
              WHERE family = 'case_law' AND generation = ${WHOLE}
                AND entity_id = ${entityId}
            `,
          );
          expect(staleErase).toEqual({
            accepted: false,
            message: expect.stringContaining(
              "changed corpus index desired state requires a newer epoch",
            ),
          });
          const leading = await attempt(
            db,
            sql`
              UPDATE corpus_index_projection_states
              SET desired_epoch = ${secondEpoch + 1}
              WHERE family = 'case_law' AND generation = ${WHOLE}
                AND entity_id = ${entityId}
            `,
          );
          expect(leading).toEqual({
            accepted: false,
            message: expect.stringContaining(
              "corpus index desired epoch must match the canonical row",
            ),
          });
          expect(await stateRowOf(db, WHOLE, entityId)).toEqual(afterRepair);
          expect(
            (
              await db
                .select({ epoch: corpusIndexProjectionStates.desiredEpoch })
                .from(corpusIndexProjectionStates)
                .where(
                  and(
                    eq(corpusIndexProjectionStates.family, "case_law"),
                    inArray(corpusIndexProjectionStates.generation, [
                      ...GENERATIONS,
                    ]),
                    eq(corpusIndexProjectionStates.entityId, entityId),
                  ),
                )
                .orderBy(corpusIndexProjectionStates.generation)
            ).map(({ epoch }) => Number(epoch)),
          ).toEqual([firstEpoch, secondEpoch]);
        } finally {
          for (const generation of seeded.generations) {
            // db-await-in-loop: each generation retires under its own fence
            await removeGeneration(db, generation);
          }
          if (seeded.decision) {
            await db.execute(
              sql`DELETE FROM case_law_decisions WHERE id = ${entityId}`,
            );
          }
          if (seeded.source) {
            await db.execute(
              sql`DELETE FROM case_law_sources WHERE id = ${fixture.sourceId}`,
            );
          }
        }
      });
    }, 60_000);
  });
}
