import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { and, eq, inArray, sql } from "drizzle-orm";
import * as fc from "fast-check";
import * as v from "valibot";

import { DECISION_SUPPLEMENT_KIND } from "@stll/case-law-ingestion-core/decision-supplement-kind";
import {
  absentDecisionTextFields,
  TEXT_ABSENCE_REASON,
} from "@stll/case-law-ingestion-core/decision-text";
import { EMPTY_AST } from "@stll/case-law-ingestion-core/ingestion-types";
import type { DecisionSupplement } from "@stll/case-law-ingestion-core/ingestion-types";
import { plainTextIngestionResult } from "@stll/case-law-ingestion-core/plain-text-assembly";
import { assertProperty } from "@stll/property-testing";
import { rejectionOf } from "@stll/property-testing/rejection";

import {
  caseLawCitations,
  caseLawCorpusPackRefs,
  caseLawDecisionJudges,
  caseLawDecisions,
  caseLawDecisionSupplements,
  caseLawSources,
  euCompletionControls,
  SOURCE_TOTAL_ORIGIN,
} from "@/api/db/schema";
import { createEuCompletionStore } from "@/api/handlers/case-law/ingestion/eu-completion-store";
import {
  LISTING_CENSUS_CONFIG_KEY,
  LISTING_CENSUS_STATUS,
  recordSlice,
} from "@/api/handlers/case-law/ingestion/listing-census";
import { allocateSourceObservationOrder } from "@/api/handlers/case-law/ingestion/pipeline/source-observation";
import {
  placeSupplementTx,
  supplementContent,
} from "@/api/handlers/case-law/ingestion/pipeline/supplement-placement";
import { writeOrderedDocumentHold } from "@/api/handlers/case-law/ingestion/pipeline/unread-items";
import { setSourceReportedTotal } from "@/api/handlers/case-law/ingestion/source-totals";
import { replaceDecisionJudges } from "@/api/handlers/case-law/judges/decision-judges";
import { createSafeId } from "@/api/lib/branded-types";
import { runCitationGraphTransaction } from "@/api/lib/case-law/citation-graph-transaction";
import {
  CITATION_ARRIVAL_SETTLE_CAP,
  reopenCitationsResolvedTo,
  withdrawCitationsResolvedTo,
} from "@/api/lib/case-law/citation-resolution-transitions";
import {
  replayRawWrite,
  replayWrite,
  replayWriteOutcome,
} from "@/api/lib/case-law/replay-write";
import { executedRows } from "@/api/lib/db/executed-rows";
import { recordCorpusPackRefsTx } from "@/api/lib/legal-search/case-law-corpus-upload-intents";
import { acquireCaseLawSourceIngestionLease } from "@/api/lib/legal-search/case-law-source-ingestion-lease";
import { isPgConstraintError, PG_ERROR } from "@/api/lib/pg-error";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import type { GatedTestDb } from "@/api/tests/gated-test-database";

const databaseUrl = process.env["DATABASE_URL"];
const enabled = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";
const fixture = async (
  run: (
    db: GatedTestDb,
    sourceId: ReturnType<typeof createSafeId<"caseLawSource">>,
    decisionId: ReturnType<typeof createSafeId<"caseLawDecision">>,
  ) => Promise<void>,
  syncCursor?: string,
) => {
  const url =
    databaseUrl !== undefined && databaseUrl !== "" && enabled
      ? databaseUrl
      : panic("Postgres fixture not enabled");
  await withGatedTestClients(url, async ({ openClient }) => {
    const { db } = openClient({ max: 1 });
    const sourceId = createSafeId<"caseLawSource">();
    const decisionId = createSafeId<"caseLawDecision">();
    await db.insert(caseLawSources).values({
      id: sourceId,
      adapterKey: sourceId,
      name: "Replay contract fixture",
      syncCursor,
    });
    await db.insert(caseLawDecisions).values({
      id: decisionId,
      sourceId,
      caseNumber: "1 As 1/2026",
      country: "CZE",
      language: "cs",
      court: "Test court",
    });
    try {
      await run(db, sourceId, decisionId);
    } finally {
      await db
        .delete(euCompletionControls)
        .where(eq(euCompletionControls.sourceId, sourceId));
      await db
        .delete(caseLawCorpusPackRefs)
        .where(eq(caseLawCorpusPackRefs.decisionId, decisionId));
      await db.delete(caseLawSources).where(eq(caseLawSources.id, sourceId));
    }
  });
};
const bench = fc
  .uniqueArray(
    fc.constantFrom(
      "Ludmila Nováková",
      "Petr Černý",
      "Vojtěch Šimáček",
      "Radomír Čapek",
    ),
    { maxLength: 4 },
  )
  .map((names) =>
    names.map(
      (nameAsPrinted) =>
        ({ role: "panel-member", nameAsPrinted }) satisfies Parameters<
          typeof replaceDecisionJudges
        >[1]["judges"][number],
    ),
  );
const packed = (index: number) => `pack:fixture-${index}@0+1#${"a".repeat(64)}`;
const packedPointers = (keys: readonly number[]) => {
  const [text, sections, ast, raw] = keys;
  return {
    textS3Key: text === undefined ? "fixture/text" : packed(text),
    normalizedS3Key:
      sections === undefined ? "fixture/sections" : packed(sections),
    astS3Key: ast === undefined ? "fixture/ast" : packed(ast),
    sourceRawS3Key: raw === undefined ? "fixture/raw" : packed(raw),
  };
};

if (!databaseUrl || !enabled) {
  describe.skip("replay write contracts (postgres)", () =>
    test("requires Postgres", () => expect(enabled).toBe(false)));
} else {
  test("case-law child diffs match replacement and retain equal physical rows", async () => {
    await fixture(async (db, _sourceId, decisionId) => {
      const judges = async () =>
        await db
          .select()
          .from(caseLawDecisionJudges)
          .where(eq(caseLawDecisionJudges.decisionId, decisionId))
          .orderBy(caseLawDecisionJudges.nameKey);
      const refs = async () =>
        await db
          // Creation provenance is retained by a diff, like stable row ids.
          // Compare the source-derived relation against replacement separately.
          .select({
            decisionId: caseLawCorpusPackRefs.decisionId,
            kind: caseLawCorpusPackRefs.kind,
            packKey: caseLawCorpusPackRefs.packKey,
            location: caseLawCorpusPackRefs.location,
          })
          .from(caseLawCorpusPackRefs)
          .where(eq(caseLawCorpusPackRefs.decisionId, decisionId))
          .orderBy(caseLawCorpusPackRefs.kind);
      const versions = async () =>
        executedRows(
          await db.execute(
            sql`SELECT role || name_key AS key, xmin::text FROM case_law_decision_judges WHERE decision_id=${decisionId} UNION ALL SELECT kind, xmin::text FROM case_law_corpus_pack_refs WHERE decision_id=${decisionId} ORDER BY key`,
          ),
        );
      await assertProperty(
        "case-law child diffs match replacement and retain equal physical rows",
        fc.asyncProperty(
          bench,
          bench,
          fc.array(fc.integer({ min: 0, max: 3 }), { maxLength: 4 }),
          fc.array(fc.integer({ min: 0, max: 3 }), { maxLength: 4 }),
          async (oldJudges, newJudges, oldPacks, newPacks) => {
            await db.transaction(async (tx) => {
              await replaceDecisionJudges(tx, {
                decisionId,
                judges: oldJudges,
              });
              await tx
                .update(caseLawDecisions)
                .set(packedPointers(oldPacks))
                .where(eq(caseLawDecisions.id, decisionId));
              await recordCorpusPackRefsTx(tx, [decisionId]);
            });
            await db.transaction(async (tx) => {
              await replaceDecisionJudges(tx, {
                decisionId,
                judges: newJudges,
              });
              await tx
                .update(caseLawDecisions)
                .set(packedPointers(newPacks))
                .where(eq(caseLawDecisions.id, decisionId));
              await recordCorpusPackRefsTx(tx, [decisionId]);
            });
            const differential = { judges: await judges(), refs: await refs() };
            const unchanged = await versions();
            await db.transaction(async (tx) => {
              await replaceDecisionJudges(tx, {
                decisionId,
                judges: newJudges,
              });
              await tx
                .update(caseLawDecisions)
                .set(packedPointers(newPacks))
                .where(eq(caseLawDecisions.id, decisionId));
              await recordCorpusPackRefsTx(tx, [decisionId]);
            });
            expect(await versions()).toEqual(unchanged);
            await db
              .delete(caseLawDecisionJudges)
              .where(eq(caseLawDecisionJudges.decisionId, decisionId));
            await db
              .delete(caseLawCorpusPackRefs)
              .where(eq(caseLawCorpusPackRefs.decisionId, decisionId));
            await db.transaction(async (tx) => {
              await replaceDecisionJudges(tx, {
                decisionId,
                judges: newJudges,
              });
              await tx
                .update(caseLawDecisions)
                .set(packedPointers(newPacks))
                .where(eq(caseLawDecisions.id, decisionId));
              await recordCorpusPackRefsTx(tx, [decisionId]);
            });
            expect({ judges: await judges(), refs: await refs() }).toEqual(
              differential,
            );
          },
        ),
        { numRuns: 30 },
      );
    });
  });

  test("a skipped source, listing, supplement and held tick retains its accepted result", async () => {
    await fixture(async (db, sourceId) => {
      const asOf = new Date("2026-01-01T00:00:00Z");
      const scopedDb = async <T>(
        run: (
          tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
        ) => Promise<T>,
      ) => await db.transaction(run);
      const source = {
        scopedDb,
        adapterKey: sourceId,
        total: 7,
        asOf,
        origin: SOURCE_TOTAL_ORIGIN.LISTING_CENSUS,
        readAt: asOf,
      };
      expect(await setSourceReportedTotal(source)).toBe(true);
      const beforeSource = executedRows(
        await db.execute(
          sql`SELECT xmin::text FROM case_law_sources WHERE id=${sourceId}`,
        ),
      );
      expect(await setSourceReportedTotal(source)).toBe(true);
      expect(
        executedRows(
          await db.execute(
            sql`SELECT xmin::text FROM case_law_sources WHERE id=${sourceId}`,
          ),
        ),
      ).toEqual(beforeSource);
      const checkpoint = {
        status: LISTING_CENSUS_STATUS.COUNTING,
        fromSlice: "2026-01",
        toSlice: "2026-02",
        asOf: asOf.toISOString(),
        slicesCounted: 0,
        nextSlice: "2026-01",
        counted: 0,
      };
      await db
        .update(caseLawSources)
        .set({ config: { [LISTING_CENSUS_CONFIG_KEY]: checkpoint } })
        .where(eq(caseLawSources.id, sourceId));
      const beforeListing = executedRows(
        await db.execute(
          sql`SELECT xmin::text FROM case_law_sources WHERE id=${sourceId}`,
        ),
      );
      expect(
        await db.transaction(
          async (tx) =>
            await recordSlice({
              tx,
              sourceId,
              adapterKey: sourceId,
              asOf,
              readAt: asOf,
              observed: checkpoint,
              next: checkpoint,
            }),
        ),
      ).toBe("advanced");
      expect(
        executedRows(
          await db.execute(
            sql`SELECT xmin::text FROM case_law_sources WHERE id=${sourceId}`,
          ),
        ),
      ).toEqual(beforeListing);
      const document = {
        ...plainTextIngestionResult({
          caseNumber: "1 As 1/2026",
          sourceDocumentId: "supplement",
          court: "Test court",
          country: "CZE",
          language: "cs",
          decisionDate: "2026-01-01",
          decisionType: "judgment",
          fulltext: "Odůvodnění",
          metadata: {},
          textFields: absentDecisionTextFields(
            TEXT_ABSENCE_REASON.NOT_PUBLISHED,
          ),
          rawHash: "a".repeat(64),
          documentAst: EMPTY_AST,
        }),
        sourceDocumentId: "supplement",
      };
      const supplement = {
        kind: DECISION_SUPPLEMENT_KIND.REASONS,
        target: { decisionTypes: ["judgment"] },
        document,
      } satisfies DecisionSupplement;
      const content = supplementContent(supplement, document);
      const placement = {
        key: {
          sourceId,
          court: "Test court",
          caseNumber: "1 As 1/2026",
          language: "cs",
        },
        sourceId,
        sourceDocumentId: "supplement",
        supplement,
        observedAt: asOf,
        content,
      };
      const placed = await db.transaction(
        async (tx) => await placeSupplementTx(tx, placement),
      );
      const beforeSupplement = executedRows(
        await db.execute(
          sql`SELECT xmin::text FROM case_law_decision_supplements WHERE source_id=${sourceId}`,
        ),
      );
      expect(
        await db.transaction(
          async (tx) => await placeSupplementTx(tx, placement),
        ),
      ).toEqual(placed);
      expect(
        executedRows(
          await db.execute(
            sql`SELECT xmin::text FROM case_law_decision_supplements WHERE source_id=${sourceId}`,
          ),
        ),
      ).toEqual(beforeSupplement);
      const store = createEuCompletionStore({ db, now: () => asOf.getTime() });
      const tick = {
        sourceId,
        mode: "dry-run",
        healthyCompleted: 0,
        intentionallyHeld: true,
        counts: {
          attempted: 0,
          applied: 0,
          unchanged: 0,
          reviewRequired: 0,
          failed: 0,
        },
      } satisfies Parameters<typeof store.recordTick>[0];
      const progress = await store.recordTick(tick);
      const beforeTick = executedRows(
        await db.execute(
          sql`SELECT xmin::text FROM eu_completion_controls WHERE source_id=${sourceId}`,
        ),
      );
      expect(await store.recordTick(tick)).toEqual(progress);
      expect(
        executedRows(
          await db.execute(
            sql`SELECT xmin::text FROM eu_completion_controls WHERE source_id=${sourceId}`,
          ),
        ),
      ).toEqual(beforeTick);
      expect(replayWriteOutcome([], [])).toEqual({ status: "ownership-lost" });
    });
  });

  test("converted child triggers retain update and foreign-key enforcement", async () => {
    await fixture(async (db, _sourceId, decisionId) => {
      const triggers = executedRows(
        await db.execute(sql`
        SELECT relation.relname AS relation, procedure.proname AS function, trigger.tgisinternal AS internal
        FROM pg_trigger trigger JOIN pg_class relation ON relation.oid=trigger.tgrelid
        JOIN pg_proc procedure ON procedure.oid=trigger.tgfoid
        WHERE relation.relname IN ('case_law_decision_judges','case_law_corpus_pack_refs')
        ORDER BY relation.relname, procedure.proname
      `),
      );
      expect(triggers).toEqual([
        {
          relation: "case_law_decision_judges",
          function: "RI_FKey_check_ins",
          internal: true,
        },
        {
          relation: "case_law_decision_judges",
          function: "RI_FKey_check_ins",
          internal: true,
        },
        {
          relation: "case_law_decision_judges",
          function: "RI_FKey_check_upd",
          internal: true,
        },
        {
          relation: "case_law_decision_judges",
          function: "RI_FKey_check_upd",
          internal: true,
        },
        {
          relation: "case_law_decision_judges",
          function: "case_law_decision_judges_plain_text_guard",
          internal: false,
        },
      ]);
      const original = [
        { role: "panel-member", nameAsPrinted: "Ludmila Nováková" },
        { role: "panel-member", nameAsPrinted: "Petr Černý" },
      ] satisfies Parameters<typeof replaceDecisionJudges>[1]["judges"];
      await db.transaction(
        async (tx) =>
          await replaceDecisionJudges(tx, { decisionId, judges: original }),
      );
      const before = await db
        .select()
        .from(caseLawDecisionJudges)
        .where(eq(caseLawDecisionJudges.decisionId, decisionId))
        .orderBy(caseLawDecisionJudges.nameKey);
      await db.transaction(
        async (tx) =>
          await replaceDecisionJudges(tx, {
            decisionId,
            judges: original.toReversed(),
          }),
      );
      const after = await db
        .select()
        .from(caseLawDecisionJudges)
        .where(eq(caseLawDecisionJudges.decisionId, decisionId))
        .orderBy(caseLawDecisionJudges.nameKey);
      expect(after.map(({ position }) => position)).toEqual(
        before.map(({ position }) => 1 - position),
      );
      const markup = replayWrite(caseLawDecisionJudges, {
        nameAsPrinted: "<b>Ludmila</b>",
      });
      const failed = await rejectionOf(
        db
          .update(caseLawDecisionJudges)
          .set(markup.set)
          .where(
            and(
              eq(caseLawDecisionJudges.decisionId, decisionId),
              markup.setWhere,
            ),
          ),
      );
      expect(
        isPgConstraintError(
          failed,
          PG_ERROR.CHECK_VIOLATION,
          "plain_text_no_markup",
        ),
      ).toBe(true);
      const foreign = replayWrite(caseLawDecisionJudges, {
        judgeId: createSafeId<"caseLawJudge">(),
      });
      const foreignFailure = await rejectionOf(
        db
          .update(caseLawDecisionJudges)
          .set(foreign.set)
          .where(
            and(
              eq(caseLawDecisionJudges.decisionId, decisionId),
              foreign.setWhere,
            ),
          ),
      );
      expect(
        isPgConstraintError(
          foreignFailure,
          PG_ERROR.FOREIGN_KEY_VIOLATION,
          "case_law_decision_judges_judge_id_fk",
        ),
      ).toBe(true);
      expect(
        await db
          .select()
          .from(caseLawDecisionJudges)
          .where(eq(caseLawDecisionJudges.decisionId, decisionId))
          .orderBy(caseLawDecisionJudges.nameKey),
      ).toEqual(after);
    });
  });

  test("equal replay values keep xmin and differing written values match unconditional SET", async () => {
    await fixture(async (db, sourceId) => {
      const where = and(
        eq(caseLawDecisionSupplements.sourceId, sourceId),
        eq(caseLawDecisionSupplements.sourceDocumentId, "generated-set"),
      );
      await db.insert(caseLawDecisionSupplements).values({
        sourceId,
        sourceDocumentId: "generated-set",
        kind: DECISION_SUPPLEMENT_KIND.REASONS,
        caseNumber: "1 As 1/2026",
        court: "Test court",
        language: "cs",
        judgmentDecisionTypes: ["judgment"],
        documentAst: EMPTY_AST,
        sourceHash: "a".repeat(64),
        metadata: {},
        observedAt: new Date("2026-01-01T00:00:00Z"),
      });
      const values = fc.record({
        fulltext: fc.option(
          fc.constantFrom("Ludmila Nováková", "Petr Černý", ""),
          { nil: null },
        ),
        metadata: fc.record({
          label: fc.constantFrom("žluťoučký", "nový", '"citace"'),
          count: fc.integer({ min: 0, max: 10 }),
        }),
        latestDecisionDate: fc.option(
          fc.constantFrom("2026-01-01", "2026-02-03"),
          { nil: null },
        ),
        sourceUrl: fc.option(
          fc.constantFrom("https://example.org/a", "https://example.org/b"),
          { nil: null },
        ),
        judgmentDecisionTypes: fc.array(fc.constantFrom("judgment", "order"), {
          maxLength: 3,
        }),
        observedAt: fc.constantFrom(
          new Date("2026-01-01T00:00:00Z"),
          new Date("2026-02-01T00:00:00Z"),
        ),
      });
      const read = async () =>
        (
          await db
            .select({
              row: caseLawDecisionSupplements,
              version: sql<string>`xmin::text`,
            })
            .from(caseLawDecisionSupplements)
            .where(where)
        ).at(0) ?? panic("Generated replay row missing");
      await assertProperty(
        "equal replay values keep xmin and differing written values match unconditional SET",
        fc.asyncProperty(values, values, async (oldValues, newValues) => {
          await db
            .update(caseLawDecisionSupplements)
            .set(oldValues)
            .where(where);
          const expected =
            (
              await db
                .update(caseLawDecisionSupplements)
                .set(newValues)
                .where(where)
                .returning()
            ).at(0) ?? panic("Unconditional SET returned no row");
          await db
            .update(caseLawDecisionSupplements)
            .set(oldValues)
            .where(where);
          const before = await read();
          const different =
            JSON.stringify(before.row) !== JSON.stringify(expected);
          const write = replayWrite(caseLawDecisionSupplements, newValues);
          const written = await db
            .update(caseLawDecisionSupplements)
            .set(write.set)
            .where(and(where, write.setWhere))
            .returning();
          expect(written.length).toBe(Number(different));
          const after = await read();
          expect(after.row).toEqual(expected);
          if (different) {
            expect(after.version).not.toBe(before.version);
          } else {
            expect(after.version).toBe(before.version);
          }
          expect(
            await db
              .update(caseLawDecisionSupplements)
              .set(write.set)
              .where(and(where, write.setWhere))
              .returning(),
          ).toEqual([]);
          expect((await read()).version).toBe(after.version);
        }),
        { numRuns: 40 },
      );
      const unchangedExpression = replayWrite(caseLawDecisionSupplements, {
        fulltext: sql`${caseLawDecisionSupplements.fulltext}`,
      });
      expect(
        await db
          .update(caseLawDecisionSupplements)
          .set(unchangedExpression.set)
          .where(and(where, unchangedExpression.setWhere))
          .returning(),
      ).toEqual([]);
    });
  });

  test("source observation allocation always advances a stored counter", async () => {
    await fixture(async (db, sourceId) => {
      const leaseToken = createSafeId<"caseLawSourceIngestionLease">();
      await db
        .update(caseLawSources)
        .set({
          ingestionLeaseToken: leaseToken,
          ingestionLeaseExpiresAt: new Date("2100-01-01T00:00:00Z"),
        })
        .where(eq(caseLawSources.id, sourceId));
      await assertProperty(
        "source observation allocation always advances a stored counter",
        fc.asyncProperty(
          fc.bigInt({ min: 0n, max: 10_000n }),
          async (before) => {
            await db
              .update(caseLawSources)
              .set({ observationOrder: before })
              .where(eq(caseLawSources.id, sourceId));
            const next = await allocateSourceObservationOrder({
              sourceId,
              leaseToken,
              scopedDb: async (run) => await db.transaction(run),
            });
            const stored =
              (
                await db
                  .select({ order: caseLawSources.observationOrder })
                  .from(caseLawSources)
                  .where(eq(caseLawSources.id, sourceId))
              ).at(0) ?? panic("Observation source missing");
            expect(next).toBe(before + 1n);
            expect(stored.order).toBe(next);
          },
        ),
        { numRuns: 20 },
      );
    });
  });
  test("a sampled scoped transition writes only rows that change state", async () => {
    await fixture(async (db, _sourceId, decisionId) => {
      const statuses = [
        "pending",
        "resolved",
        "unmatched",
        "ambiguous",
      ] as const;
      await assertProperty(
        "a sampled scoped transition writes only rows that change state",
        fc.asyncProperty(
          fc.array(fc.constantFrom(...statuses), { maxLength: 12 }),
          async (states) => {
            await db
              .delete(caseLawCitations)
              .where(eq(caseLawCitations.citingDecisionId, decisionId));
            const rows = states.map((status, index) => ({
              id: createSafeId<"caseLawCitation">(),
              citingDecisionId: decisionId,
              citedDecisionId: decisionId,
              citationText: `sp. zn. ${index + 1} As 1/2026`,
              resolutionStatus: status,
              resolutionRuleId: status === "resolved" ? "unique-key" : null,
            }));
            if (rows.length > 0) {
              await db.insert(caseLawCitations).values(rows);
            }
            const versions = async () =>
              new Map(
                (
                  await db
                    .select({
                      id: caseLawCitations.id,
                      status: caseLawCitations.resolutionStatus,
                      rule: caseLawCitations.resolutionRuleId,
                      cited: caseLawCitations.citedDecisionId,
                      xmin: sql<string>`xmin::text`,
                    })
                    .from(caseLawCitations)
                    .where(eq(caseLawCitations.citingDecisionId, decisionId))
                ).map((row) => [row.id, row]),
              );
            const before = await versions();
            const recorded: number[] = [];
            const reopened = await runCitationGraphTransaction(
              db.transaction.bind(db),
              async (tx) =>
                await reopenCitationsResolvedTo(tx, [decisionId], {
                  reason: "identity-moved",
                  recordReopened: (_tx, count) => {
                    recorded.push(count);
                  },
                }),
            );
            const after = await versions();
            const moved = rows.filter(
              (row) => row.resolutionStatus === "resolved",
            );
            expect(reopened.reopened).toBe(moved.length);
            expect(recorded).toEqual(moved.length === 0 ? [] : [moved.length]);
            expect(reopened.citationIds).toHaveLength(
              Math.min(moved.length, CITATION_ARRIVAL_SETTLE_CAP),
            );
            const movedIds = new Set(moved.map(({ id }) => id));
            expect(reopened.citationIds.every((id) => movedIds.has(id))).toBe(
              true,
            );
            for (const row of rows) {
              const was = before.get(row.id) ?? panic("Citation missing");
              const now = after.get(row.id) ?? panic("Citation missing");
              if (movedIds.has(row.id)) {
                expect(now).toMatchObject({
                  status: "pending",
                  rule: null,
                  cited: decisionId,
                });
              } else {
                // A row outside the source state is never written.
                expect(now).toEqual(was);
              }
            }
          },
        ),
        { numRuns: 20 },
      );
      await db
        .delete(caseLawCitations)
        .where(eq(caseLawCitations.citingDecisionId, decisionId));
    });
  });
  test("a withdrawal unlinks every row drawn to the decision and writes no other", async () => {
    await fixture(async (db, _sourceId, decisionId) => {
      const statuses = [
        "pending",
        "resolved",
        "unmatched",
        "ambiguous",
      ] as const;
      await assertProperty(
        "a withdrawal unlinks every row drawn to the decision and writes no other",
        fc.asyncProperty(
          fc.array(fc.tuple(fc.constantFrom(...statuses), fc.boolean()), {
            maxLength: 12,
          }),
          async (states) => {
            await db
              .delete(caseLawCitations)
              .where(eq(caseLawCitations.citingDecisionId, decisionId));
            const rows = states.map(([status, linked], index) => ({
              id: createSafeId<"caseLawCitation">(),
              citingDecisionId: decisionId,
              // A resolved row always carries its link.
              citedDecisionId:
                linked || status === "resolved" ? decisionId : null,
              citationText: `sp. zn. ${index + 1} As 1/2026`,
              resolutionStatus: status,
              resolutionRuleId: status === "resolved" ? "unique-key" : null,
            }));
            if (rows.length > 0) {
              await db.insert(caseLawCitations).values(rows);
            }
            const versions = async () =>
              new Map(
                (
                  await db
                    .select({
                      id: caseLawCitations.id,
                      status: caseLawCitations.resolutionStatus,
                      rule: caseLawCitations.resolutionRuleId,
                      cited: caseLawCitations.citedDecisionId,
                      xmin: sql<string>`xmin::text`,
                    })
                    .from(caseLawCitations)
                    .where(eq(caseLawCitations.citingDecisionId, decisionId))
                ).map((row) => [row.id, row]),
              );
            const before = await versions();
            const recorded: number[] = [];
            const withdrawn = await runCitationGraphTransaction(
              db.transaction.bind(db),
              async (tx) =>
                await withdrawCitationsResolvedTo(
                  tx,
                  [decisionId],
                  (_tx, count) => {
                    recorded.push(count);
                  },
                ),
            );
            const after = await versions();
            const moved = rows.filter(
              (row) => row.resolutionStatus === "resolved",
            );
            const linked = rows.filter((row) => row.citedDecisionId !== null);
            expect(withdrawn.reopened).toBe(moved.length);
            expect(withdrawn.queuedHosts).toBe(0);
            expect(recorded).toEqual(moved.length === 0 ? [] : [moved.length]);
            // Every row it took back, resolved or left linked: fewer than
            // the cap here, so the write settles all of them.
            expect([...withdrawn.citationIds].toSorted()).toEqual(
              linked.map(({ id }) => id).toSorted(),
            );
            for (const row of rows) {
              const was = before.get(row.id) ?? panic("Citation missing");
              const now = after.get(row.id) ?? panic("Citation missing");
              if (row.resolutionStatus === "resolved") {
                expect(now).toMatchObject({
                  status: "pending",
                  rule: null,
                  cited: null,
                });
              } else if (row.citedDecisionId === null) {
                // A row with no link to take is never written.
                expect(now).toEqual(was);
              } else {
                expect(now).toMatchObject({
                  status: row.resolutionStatus,
                  rule: null,
                  cited: null,
                });
              }
            }
          },
        ),
        { numRuns: 20 },
      );
      await db
        .delete(caseLawCitations)
        .where(eq(caseLawCitations.citingDecisionId, decisionId));
    });
  });
  test("a reopen across many hosts decides its budget and queues every host past it", async () => {
    await fixture(async (db, sourceId, decisionId) => {
      const sizes = [1, 100, 1000] as const;
      const perHost = 20;
      const hosts = (
        await db
          .insert(caseLawDecisions)
          .values(
            Array.from({ length: 1101 }, (_, index) => ({
              id: createSafeId<"caseLawDecision">(),
              sourceId,
              caseNumber: `${index + 1} Cdo 1/2026`,
              country: "CZE",
              language: "cs",
              court: "Test court",
            })),
          )
          .returning({ id: caseLawDecisions.id })
      ).map(({ id }) => id);
      await db.execute(sql`INSERT INTO ${caseLawCitations}
        (id, citing_decision_id, cited_decision_id, citation_text, resolution_status, resolution_rule_id)
        SELECT gen_random_uuid(), ${decisionId}::uuid, host, 'sp. zn. 1 Cdo 1/2026', 'resolved', 'unique-key'
        FROM unnest(string_to_array(${hosts.join(",")}, ',')::uuid[]) AS host,
             generate_series(1, ${perHost})`);
      await db.execute(sql`ANALYZE ${caseLawCitations}`);
      let offset = 0;
      for (const size of sizes) {
        const batch = hosts.slice(offset, offset + size);
        offset += size;
        const recorded: number[] = [];
        const param = batch.join(",");
        // The selection the reopen's UPDATE makes, measured before it runs.
        const explained = executedRows(
          await db.execute(sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
            SELECT ${caseLawCitations.id} FROM ${caseLawCitations}
            WHERE (${caseLawCitations.citedDecisionId} IS NOT NULL
              AND ${caseLawCitations.citedDecisionId} = ANY(string_to_array(${param}, ',')::uuid[]))
              AND ${caseLawCitations.resolutionStatus} IN ('resolved')`),
        );
        const { reopened, elapsedMs } = await runCitationGraphTransaction(
          db.transaction.bind(db),
          async (tx) => {
            // Database time, so the measurement needs no ambient clock.
            const { at: started } = v.parse(
              v.object({ at: v.string() }),
              executedRows(
                await tx.execute(sql`SELECT clock_timestamp()::text AS at`),
              ).at(0),
            );
            const result = await reopenCitationsResolvedTo(tx, batch, {
              reason: "identity-moved",
              recordReopened: (_tx, count) => {
                recorded.push(count);
              },
            });
            const { ms } = v.parse(
              v.object({ ms: v.number() }),
              executedRows(
                await tx.execute(
                  sql`SELECT round(extract(epoch FROM clock_timestamp() - ${started}::timestamptz) * 1000)::double precision AS ms`,
                ),
              ).at(0),
            );
            return { reopened: result, elapsedMs: ms };
          },
        );
        // The write decides its budget, hosts in order, each from its first
        // citation; every host with citations past it waits for the drain.
        const inline = Math.min(size * perHost, CITATION_ARRIVAL_SETTLE_CAP);
        expect(reopened.reopened).toBe(inline);
        expect(recorded).toEqual([inline]);
        expect(reopened.citationIds).toHaveLength(inline);
        expect(reopened.queuedHosts).toBe(size - Math.floor(inline / perHost));
        // Times and the plan are logged for diagnosis only: timings on shared
        // runners are noise. The counts above gate.
        console.info(
          JSON.stringify({
            event: "citation_reopen_hosts",
            hosts: size,
            reopened: reopened.reopened,
            elapsedMs,
            selectionPlan: explained.at(0),
          }),
        );
      }
      await db
        .delete(caseLawCitations)
        .where(eq(caseLawCitations.citingDecisionId, decisionId));
      // Their queue entries go with them, before another test's drain runs.
      await db
        .delete(caseLawDecisions)
        .where(inArray(caseLawDecisions.id, hosts));
    });
  });
  test("ordered hold transitions preserve the publication cursor under the source lease", async () => {
    const cursor = "2026-10-02";
    await fixture(async (db, sourceId) => {
      const leaseToken = createSafeId<"caseLawSourceIngestionLease">();
      await db
        .update(caseLawSources)
        .set({
          config: { existing: true },
          ingestionLeaseToken: leaseToken,
          ingestionLeaseExpiresAt: new Date("2100-01-01T00:00:00Z"),
        })
        .where(eq(caseLawSources.id, sourceId));
      const scope: Omit<
        Parameters<typeof writeOrderedDocumentHold>[0],
        "state"
      > = {
        sourceId,
        leaseToken,
        scopedDb: async (run) => await db.transaction(run),
      };
      const state = {
        documentId: "held-document",
        origin: "reconciliation",
        canaryPart: "notice",
        nextCanaryAt: "2026-10-02T18:00:00Z",
        marker: {
          type: "document-held",
          scope: "document",
          stopKind: "source_unreachable",
          consecutiveCycles: 1,
          reason: "Notice unread",
        },
      } satisfies NonNullable<
        Parameters<typeof writeOrderedDocumentHold>[0]["state"]
      >;
      const read = async () =>
        (
          await db
            .select({
              config: caseLawSources.config,
              cursor: caseLawSources.syncCursor,
            })
            .from(caseLawSources)
            .where(eq(caseLawSources.id, sourceId))
        ).at(0);
      expect(await writeOrderedDocumentHold({ ...scope, state })).toBe(true);
      expect(await writeOrderedDocumentHold({ ...scope, state })).toBe(true);
      expect(
        await writeOrderedDocumentHold({
          ...scope,
          leaseToken: createSafeId<"caseLawSourceIngestionLease">(),
          state: null,
        }),
      ).toBe(false);
      expect(await read()).toEqual({
        config: { existing: true, orderedDocumentHold: state },
        cursor,
      });
      expect(await writeOrderedDocumentHold({ ...scope, state: null })).toBe(
        true,
      );
      expect(await read()).toEqual({ config: { existing: true }, cursor });
    }, cursor);
  });
  test("lease acquisition and release change selected ownership", async () => {
    await fixture(async (db, sourceId) => {
      const before =
        (
          await db
            .select()
            .from(caseLawSources)
            .where(eq(caseLawSources.id, sourceId))
        ).at(0) ?? panic("Lease source missing");
      const scopedDb = async <T>(
        run: (
          tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
        ) => Promise<T>,
      ) => await db.transaction(run);
      const lease =
        (await acquireCaseLawSourceIngestionLease({
          scopedDb,
          sourceId,
        })) ?? panic("Available lease was not acquired");
      expect(before.ingestionLeaseToken).toBeNull();
      expect(lease.source.ingestionLeaseToken).toBe(lease.leaseToken);
      expect(lease.source.ingestionLeaseExpiresAt?.getTime()).toBeGreaterThan(
        before.ingestionLeaseExpiresAt?.getTime() ?? 0,
      );
      expect(
        await acquireCaseLawSourceIngestionLease({ scopedDb, sourceId }),
      ).toBeNull();
      await lease.release();
      const released =
        (
          await db
            .select()
            .from(caseLawSources)
            .where(eq(caseLawSources.id, sourceId))
        ).at(0) ?? panic("Released source missing");
      expect(released.ingestionLeaseToken).toBeNull();
      expect(released.ingestionLeaseExpiresAt).toBeNull();
      const version = executedRows(
        await db.execute(
          sql`SELECT xmin::text AS version FROM case_law_sources WHERE id=${sourceId}`,
        ),
      );
      await lease.release();
      expect(
        executedRows(
          await db.execute(
            sql`SELECT xmin::text AS version FROM case_law_sources WHERE id=${sourceId}`,
          ),
        ),
      ).toEqual(version);
      const expiredToken = createSafeId<"caseLawSourceIngestionLease">();
      const expiredAt = new Date("2020-01-01T00:00:00Z");
      await db
        .update(caseLawSources)
        .set({
          ingestionLeaseToken: expiredToken,
          ingestionLeaseExpiresAt: expiredAt,
        })
        .where(eq(caseLawSources.id, sourceId));
      const replacement =
        (await acquireCaseLawSourceIngestionLease({
          scopedDb,
          sourceId,
        })) ?? panic("Expired ownership was not replaced");
      expect(
        replacement.source.ingestionLeaseExpiresAt?.getTime(),
      ).toBeGreaterThan(expiredAt.getTime());
      expect(replacement.source.ingestionLeaseToken).not.toBe(expiredToken);
      await lease.release();
      const stillOwned =
        (
          await db
            .select({ token: caseLawSources.ingestionLeaseToken })
            .from(caseLawSources)
            .where(eq(caseLawSources.id, sourceId))
        ).at(0) ?? panic("Replacement source missing");
      expect(stillOwned.token).toBe(replacement.leaseToken);
      await replacement.release();
    });
  });

  test("complete raw replay statements skip equal rows and retain caller predicates", async () => {
    await fixture(async (db, sourceId, decisionId) => {
      const read = async () =>
        v.parse(
          v.tuple([v.object({ metadata: v.unknown(), version: v.string() })]),
          executedRows(
            await db.execute(
              sql`SELECT metadata, xmin::text AS version FROM ${caseLawDecisions} WHERE id=${decisionId}`,
            ),
          ),
        )[0];
      const initial = await read();
      const equal = replayRawWrite({
        table: caseLawDecisions,
        values: { metadata: {} },
        predicate: eq(caseLawDecisions.id, decisionId),
        operation: { kind: "update" },
        result: { kind: "rows", columns: sql`metadata` },
      });
      expect("getSQL" in equal).toBe(false);
      expect("setWhere" in equal).toBe(false);
      expect(
        executedRows(await equal.execute({ kind: "drizzle", connection: db })),
      ).toEqual([]);
      expect(await read()).toEqual(initial);
      await assertProperty(
        "complete raw replay statements skip equal rows and retain caller predicates",
        fc.asyncProperty(
          fc.record({ label: fc.string(), count: fc.integer() }),
          async (metadata) => {
            const before = await read();
            const statement = replayRawWrite({
              table: caseLawDecisions,
              values: { metadata },
              predicate: eq(caseLawDecisions.id, decisionId),
              operation: { kind: "update" },
              result: { kind: "rows", columns: sql`metadata` },
            });
            const changed = executedRows(
              await statement.execute({ kind: "drizzle", connection: db }),
            );
            expect(changed).toEqual([{ metadata }]);
            const after = await read();
            expect(after.version).not.toBe(before.version);
            expect(
              executedRows(
                await statement.execute({ kind: "drizzle", connection: db }),
              ),
            ).toEqual([]);
            expect(await read()).toEqual(after);
            // Reset to a different shape so every generated case exercises a write.
            await db
              .update(caseLawDecisions)
              .set({ metadata: {} })
              .where(eq(caseLawDecisions.id, decisionId));
          },
        ),
        { numRuns: 20 },
      );
      const blocked = replayRawWrite({
        table: caseLawDecisions,
        values: { metadata: { changed: true } },
        predicate: sql`false OR false`,
        operation: { kind: "update" },
        result: { kind: "rows", columns: sql`id` },
      });
      expect(
        executedRows(
          await blocked.execute({ kind: "drizzle", connection: db }),
        ),
      ).toEqual([]);
      const upsert = replayRawWrite({
        table: caseLawSources,
        values: { name: sql`EXCLUDED.name` },
        operation: {
          kind: "upsert",
          columns: [
            caseLawSources.id,
            caseLawSources.adapterKey,
            caseLawSources.name,
          ],
          source: sql`VALUES (${sourceId},${sourceId},'Raw replay source')`,
          target: [caseLawSources.id],
        },
        predicate: sql`true`,
        result: { kind: "rows", columns: sql`name` },
      });
      expect(
        executedRows(await upsert.execute({ kind: "drizzle", connection: db })),
      ).toEqual([{ name: "Raw replay source" }]);
      expect(
        executedRows(await upsert.execute({ kind: "drizzle", connection: db })),
      ).toEqual([]);
      const composed = replayRawWrite({
        table: caseLawDecisions,
        alias: "d",
        values: { metadata: sql`input.metadata` },
        predicate: sql`d.id = input.id`,
        operation: { kind: "update", from: sql`input` },
        ctes: [
          {
            name: "input",
            query: sql`SELECT ${decisionId}::uuid AS id, '{"raw":true}'::jsonb AS metadata`,
          },
        ],
        result: {
          kind: "query",
          name: "changed",
          columns: sql`d.id`,
          query: sql`SELECT count(*)::int AS changed FROM changed`,
        },
      });
      expect(
        executedRows(
          await composed.execute({ kind: "drizzle", connection: db }),
        ),
      ).toEqual([{ changed: 1 }]);
      expect(
        executedRows(
          await composed.execute({ kind: "drizzle", connection: db }),
        ),
      ).toEqual([{ changed: 0 }]);
    });
  });

  test("the effective SET has a physical fixed point for every written column", async () => {
    await fixture(async (db, sourceId) => {
      const baseline = {
        kind: DECISION_SUPPLEMENT_KIND.REASONS,
        caseNumber: "1 As 1/2026",
        court: "Test court",
        language: "cs",
        judgmentDecisionTypes: ["judgment"],
        fulltext: "Původní",
        documentAst: EMPTY_AST,
        sourceHash: "a".repeat(64),
        metadata: { label: "žluťoučký", nested: [1, null] },
        observedAt: new Date("2026-01-01T00:00:00Z"),
      };
      const changes = {
        caseNumber: "2 As 2/2026",
        court: "Changed court",
        language: "en",
        judgmentDecisionTypes: ["order"],
        fulltext: "Změněný",
        sourceHash: "b".repeat(64),
        metadata: { label: "nový", nested: [2, null] },
        observedAt: new Date("2026-02-01T00:00:00Z"),
      };
      await db
        .insert(caseLawDecisionSupplements)
        .values({ sourceId, sourceDocumentId: "effective-set", ...baseline });
      for (const [key, value] of Object.entries(changes)) {
        const where = and(
          eq(caseLawDecisionSupplements.sourceId, sourceId),
          eq(caseLawDecisionSupplements.sourceDocumentId, "effective-set"),
        );
        await db.update(caseLawDecisionSupplements).set(baseline).where(where);
        const write = replayWrite(caseLawDecisionSupplements, {
          ...baseline,
          [key]: value,
        });
        const result = await db
          .update(caseLawDecisionSupplements)
          .set(write.set)
          .where(and(where, write.setWhere))
          .returning();
        expect(result.length).toBe(1);
        const row = result.at(0) ?? panic("Changed replay returned no row");
        expect(Reflect.get(row, key)).toEqual(value);
        expect(
          await db
            .update(caseLawDecisionSupplements)
            .set(write.set)
            .where(and(where, write.setWhere))
            .returning(),
        ).toEqual([]);
      }
      const where = and(
        eq(caseLawDecisionSupplements.sourceId, sourceId),
        eq(caseLawDecisionSupplements.sourceDocumentId, "effective-set"),
      );
      await db.update(caseLawDecisionSupplements).set(baseline).where(where);
      const fixedTimestamp = new Date("2027-01-01T00:00:00Z");
      const noChange = replayWrite(
        caseLawDecisionSupplements,
        { metadata: { nested: [1, null], label: "žluťoučký" } },
        {
          modifiedAt: {
            column: caseLawDecisionSupplements.updatedAt,
            value: fixedTimestamp,
          },
        },
      );
      expect(
        await db
          .update(caseLawDecisionSupplements)
          .set(noChange.set)
          .where(and(where, noChange.setWhere))
          .returning(),
      ).toEqual([]);
      const changed = replayWrite(
        caseLawDecisionSupplements,
        { fulltext: null, latestDecisionDate: "2026-03-01" },
        {
          modifiedAt: {
            column: caseLawDecisionSupplements.updatedAt,
            value: fixedTimestamp,
          },
        },
      );
      const updated =
        (
          await db
            .update(caseLawDecisionSupplements)
            .set(changed.set)
            .where(and(where, changed.setWhere))
            .returning()
        ).at(0) ?? panic("Changed payload missing");
      expect(updated.updatedAt).toEqual(fixedTimestamp);
      expect(updated.fulltext).toBeNull();
      expect(updated.latestDecisionDate).toBe("2026-03-01");
      expect(
        await db
          .update(caseLawDecisionSupplements)
          .set(changed.set)
          .where(and(where, changed.setWhere))
          .returning(),
      ).toEqual([]);
      const unknownKey = "UNKNOWN_COLUMN".toLowerCase();
      expect(() =>
        replayWrite(caseLawDecisionSupplements, {
          ...baseline,
          [unknownKey]: "value",
        }),
      ).toThrow("Replay cannot write unknown column");
      expect(() => replayWriteOutcome([{ id: 1 }, { id: 2 }], [])).toThrow(
        "single-row ownership predicate",
      );
    });
  });
}
