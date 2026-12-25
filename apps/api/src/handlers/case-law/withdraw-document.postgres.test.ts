/**
 * Withdrawal and redaction against the schema the migrations build, where the
 * redaction fence trigger is installed; schema push leaves it out. A withdrawal
 * keeps the row, a redaction tombstones it, and a historically redacted payload
 * still cannot be written back.
 *
 * Runs in the Postgres job; skipped elsewhere.
 */
import { Result } from "better-result";
import { describe, expect, test } from "bun:test";
import { eq, inArray, sql } from "drizzle-orm";

import { plainTextIngestionResult } from "@stll/case-law-ingestion-core/plain-text-assembly";
import { rejectionOf } from "@stll/property-testing/rejection";
import { sha256Hex } from "@stll/sha256/bun";

import {
  caseLawCorpusTombstones,
  caseLawCorpusUploadIntents,
  caseLawDecisions,
  caseLawDroppedCopies,
  caseLawIndexJobs,
  caseLawSources,
  caseLawWithdrawalHolds,
  corpusAddressHolds,
} from "@/api/db/schema";
import { redactCaseLawDecision } from "@/api/handlers/case-law/erasure";
import { processDecision } from "@/api/handlers/case-law/ingestion/pipeline/decision";
import type { CaseLawCorpusDependencies } from "@/api/handlers/case-law/ingestion/pipeline/dependencies";
import { DECISION_REFRESH } from "@/api/handlers/case-law/ingestion/pipeline/types";
import { absorptionWithdrawalEnd } from "@/api/handlers/case-law/ingestion/supplement-absorption";
import {
  DOCUMENT_REMOVAL,
  withdrawCaseLawDecisionDocument,
} from "@/api/handlers/case-law/withdraw-document";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import {
  absentDecisionTextFields,
  TEXT_ABSENCE_REASON,
} from "@/api/lib/case-law/decision-text";
import { executedRows } from "@/api/lib/db/executed-rows";
import { timestampCasToken } from "@/api/lib/db/timestamp-cas";
import { DatabaseError } from "@/api/lib/errors/tagged-errors";
import { corpusKeys } from "@/api/lib/legal-search/corpus-storage";
import { RawDocumentErasureIncompleteError } from "@/api/lib/legal-search/raw-source-storage";
import {
  WITHDRAWAL_HOLD_OWNER,
  WITHDRAWAL_HOLD_STATE,
} from "@/api/lib/legal-search/withdrawal-hold-state";
import { recordWithdrawalHoldTx } from "@/api/lib/legal-search/withdrawal-hold-store";
import { openGatedTestDatabase } from "@/api/tests/gated-test-database";
import {
  guardPostgresSuiteSeeding,
  insertProjectedFixtureDecisions,
} from "@/api/tests/helpers/corpus-projection-seeding-guard-postgres";
import { refuseObjectWrites } from "@/api/tests/helpers/corpus-transfer";
import {
  interruptedScopedDb,
  transactionScopedDb,
} from "@/api/tests/helpers/test-transaction";

const databaseUrl = process.env["DATABASE_URL"];
const runPostgresTests = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

if (!databaseUrl || !runPostgresTests) {
  describe.skip("case-law withdrawal and redaction (postgres)", () => {
    test("requires STELLA_RUN_POSTGRES_TESTS=true and DATABASE_URL", () => {
      expect(runPostgresTests && Boolean(databaseUrl)).toBe(false);
    });
  });
} else {
  describe("case-law withdrawal and redaction (postgres)", () => {
    const database = openGatedTestDatabase(databaseUrl);
    // A generation of the suite's own, so the writers below are held to
    // the seeding rule.
    guardPostgresSuiteSeeding(database, { generations: ["case_law_v10"] });
    const { db, cleanUp } = database;
    const sourceId = createSafeId<"caseLawSource">();
    const decisionIds: SafeId<"caseLawDecision">[] = [];
    const heldAddresses: string[] = [];
    const scopedDb = transactionScopedDb(db);

    cleanUp(async () => {
      if (heldAddresses.length > 0) {
        await db
          .delete(corpusAddressHolds)
          .where(inArray(corpusAddressHolds.address, heldAddresses));
      }
      if (decisionIds.length > 0) {
        await db
          .delete(caseLawWithdrawalHolds)
          .where(inArray(caseLawWithdrawalHolds.decisionId, decisionIds));
        await db
          .delete(caseLawCorpusTombstones)
          .where(inArray(caseLawCorpusTombstones.decisionId, decisionIds));
        await db
          .delete(caseLawDroppedCopies)
          .where(inArray(caseLawDroppedCopies.decisionId, decisionIds));
        await db
          .delete(caseLawCorpusUploadIntents)
          .where(inArray(caseLawCorpusUploadIntents.decisionId, decisionIds));
        await db
          .delete(caseLawIndexJobs)
          .where(inArray(caseLawIndexJobs.decisionId, decisionIds));
        await db
          .delete(caseLawDecisions)
          .where(inArray(caseLawDecisions.id, decisionIds));
      }
      await db.delete(caseLawSources).where(eq(caseLawSources.id, sourceId));
    });

    const ensureSource = async () => {
      if (decisionIds.length === 0) {
        await db.insert(caseLawSources).values({
          id: sourceId,
          adapterKey: `withdrawal-fence-${sourceId}`,
          name: "Withdrawal fence fixture",
          enabled: false,
        });
      }
    };

    const seedDecision = async () => {
      await ensureSource();
      const id = createSafeId<"caseLawDecision">();
      decisionIds.push(id);
      await insertProjectedFixtureDecisions(db, [
        {
          id,
          sourceId,
          sourceDocumentId: `withdrawal-fence-${id}`,
          country: "POL",
          court: "Withdrawal fence fixture court",
          language: "pl",
          caseNumber: `withdrawal-fence-${id}`,
          fulltext: "stored payload",
          contentHash: "stored-payload-hash",
        },
      ]);
      return id;
    };

    const seedDecisionWithAddresses = async () => {
      await ensureSource();
      const id = createSafeId<"caseLawDecision">();
      decisionIds.push(id);
      const text = "Rozhodnutí Nejvyššího správního soudu ve věci daňové.";
      const contentHash = sha256Hex(text);
      const keys = corpusKeys({
        documentId: id,
        jurisdiction: "CZE",
        contentHash,
      });
      const sourceRawS3Key = `case-law/raw/CZE/${sourceId}/${id}.html`;
      heldAddresses.push(keys.textKey, keys.sectionsKey, keys.astKey);
      await insertProjectedFixtureDecisions(db, [
        {
          id,
          sourceId,
          sourceDocumentId: `marked-row-${id}`,
          country: "CZE",
          court: "Nejvyšší správní soud",
          language: "cs",
          caseNumber: `7 As ${id.slice(0, 8)}/2026`,
          fulltext: text,
          sections: [
            { index: 0, type: "argumentation", title: "Odůvodnění", text },
          ],
          documentAst: {
            version: 1,
            source: {
              system: "nss",
              documentId: `marked-row-${id}`,
              webUrl: "",
              printUrl: "",
            },
            metadata: {
              caseNumber: null,
              ecli: null,
              court: null,
              decisionDate: null,
              decisionType: null,
              keywords: [],
              statutes: [],
            },
            blocks: [],
          },
          contentHash,
          textS3Key: keys.textKey,
          normalizedS3Key: keys.sectionsKey,
          astS3Key: keys.astKey,
          sourceRawS3Key,
          parsedSourceHash: contentHash,
          parsedSourceHashVersion: 1,
          parsedSourceRawS3Key: sourceRawS3Key,
        },
      ]);
      return { id, keys, sourceRawS3Key, contentHash };
    };

    const readFullRow = async (id: SafeId<"caseLawDecision">) =>
      (
        await db
          .select({
            redactedAt: caseLawDecisions.redactedAt,
            textWithdrawnAt: caseLawDecisions.textWithdrawnAt,
            fulltext: caseLawDecisions.fulltext,
            sections: caseLawDecisions.sections,
            documentAst: caseLawDecisions.documentAst,
            contentHash: caseLawDecisions.contentHash,
            sourceRaw: caseLawDecisions.sourceRaw,
            textS3Key: caseLawDecisions.textS3Key,
            normalizedS3Key: caseLawDecisions.normalizedS3Key,
            astS3Key: caseLawDecisions.astS3Key,
            sourceRawS3Key: caseLawDecisions.sourceRawS3Key,
            parsedSourceRawS3Key: caseLawDecisions.parsedSourceRawS3Key,
          })
          .from(caseLawDecisions)
          .where(eq(caseLawDecisions.id, id))
      ).at(0);

    const readRow = async (id: SafeId<"caseLawDecision">) =>
      (
        await db
          .select({
            redactedAt: caseLawDecisions.redactedAt,
            fulltext: caseLawDecisions.fulltext,
            contentHash: caseLawDecisions.contentHash,
          })
          .from(caseLawDecisions)
          .where(eq(caseLawDecisions.id, id))
      ).at(0);

    test("a withdrawal takes the document back and keeps the row", async () => {
      const id = await seedDecision();

      const outcome = await withdrawCaseLawDecisionDocument({
        decisionId: id,
        removal: DOCUMENT_REMOVAL.PARSE_YIELDED_NO_DOCUMENT,
        reason: "stored payload is not a document",
        scopedDb,
      });

      expect(outcome.isOk() && outcome.value).toEqual({ type: "withdrawn" });
      expect(await readRow(id)).toEqual({
        redactedAt: null,
        fulltext: null,
        contentHash: null,
      });
      const audits = await db
        .select({ operation: caseLawIndexJobs.operation })
        .from(caseLawIndexJobs)
        .where(eq(caseLawIndexJobs.decisionId, id));
      expect(audits.map(({ operation }) => operation)).toEqual(["withdraw"]);
    });

    test("a redaction still tombstones the row", async () => {
      const id = await seedDecision();

      const outcome = await redactCaseLawDecision({
        reason: "takedown",
        decisionId: id,
        scopedDb,
        sweepRaw: async () => ({ type: "swept", legacy: "none" }),
      });

      expect(outcome.isOk()).toBe(true);
      const row = await readRow(id);
      expect(row?.redactedAt).toBeInstanceOf(Date);
      expect(row?.fulltext).toBeNull();
    });

    test("a historically redacted payload cannot be written back", async () => {
      const id = await seedDecision();
      await db.insert(caseLawIndexJobs).values({
        decisionId: id,
        operation: "redact",
        status: "failed",
        contentHash: null,
        errorMessage: "historical redaction audit",
      });

      const refused = await rejectionOf(
        db
          .update(caseLawDecisions)
          .set({ fulltext: "restored payload" })
          .where(eq(caseLawDecisions.id, id)),
      );

      // The driver wraps the server's error; its cause carries the message.
      expect(Bun.inspect(refused)).toContain(
        "cannot restore a historically redacted case-law payload",
      );
      expect((await readRow(id))?.fulltext).toBe("stored payload");
    });

    test("erasure completes across a stop and retry, and refuses clearing redacted_at or writing payload/addresses", async () => {
      const { id, keys, sourceRawS3Key } = await seedDecisionWithAddresses();

      // Step 1 stops before S3 deletion finishes: redacted_at lands and inline
      // payload clears, while object addresses stay as retry targets.
      const stopped = await redactCaseLawDecision({
        reason: "takedown",
        decisionId: id,
        scopedDb,
        deleteCorpus: async () => ({ type: "deleted", keys: [] }),
        sweepRaw: async () => ({
          type: "incomplete",
          error: new RawDocumentErasureIncompleteError({
            message: "simulated raw sweep stop",
            prefix: `case-law/raw/CZE/${sourceId}/${id}`,
          }),
        }),
      });
      expect(stopped.isOk()).toBe(true);

      const betweenSteps = await readFullRow(id);
      expect(betweenSteps?.redactedAt).toBeInstanceOf(Date);
      expect(betweenSteps?.fulltext).toBeNull();
      expect(betweenSteps?.sections).toBeNull();
      expect(betweenSteps?.documentAst).toBeNull();
      expect(betweenSteps?.contentHash).toBeNull();
      expect(betweenSteps?.textS3Key).toBe(keys.textKey);
      expect(betweenSteps?.normalizedS3Key).toBe(keys.sectionsKey);
      expect(betweenSteps?.astS3Key).toBe(keys.astKey);
      expect(betweenSteps?.sourceRawS3Key).toBe(sourceRawS3Key);

      // While stopped between steps: clearing redacted_at or changing any
      // address to a new non-null value is refused.
      const clearWhileStopped = await rejectionOf(
        db
          .update(caseLawDecisions)
          .set({ redactedAt: null })
          .where(eq(caseLawDecisions.id, id)),
      );
      expect(Bun.inspect(clearWhileStopped)).toContain(
        "Cannot clear redacted_at on an erased case-law decision",
      );

      const moveAddressWhileStopped = await rejectionOf(
        db
          .update(caseLawDecisions)
          .set({ textS3Key: `${keys.textKey}-other` })
          .where(eq(caseLawDecisions.id, id)),
      );
      expect(Bun.inspect(moveAddressWhileStopped)).toContain(
        "Cannot write payload or object addresses onto an erased case-law decision",
      );

      // Retry finishes step 2 and clears all retained object addresses to NULL.
      const retried = await redactCaseLawDecision({
        reason: "takedown",
        decisionId: id,
        scopedDb,
        deleteCorpus: async () => ({ type: "deleted", keys: [] }),
        sweepRaw: async () => ({ type: "swept", legacy: "none" }),
      });
      expect(retried.isOk()).toBe(true);

      const afterRetry = await readFullRow(id);
      expect(afterRetry?.redactedAt).toEqual(betweenSteps?.redactedAt);
      expect(afterRetry?.textS3Key).toBeNull();
      expect(afterRetry?.normalizedS3Key).toBeNull();
      expect(afterRetry?.astS3Key).toBeNull();
      expect(afterRetry?.sourceRawS3Key).toBeNull();
      expect(afterRetry?.parsedSourceRawS3Key).toBeNull();

      // Clearing redacted_at (alone or together with restoring payload) is refused.
      const clearAfterRetry = await rejectionOf(
        db
          .update(caseLawDecisions)
          .set({ redactedAt: null, fulltext: "restored text" })
          .where(eq(caseLawDecisions.id, id)),
      );
      expect(Bun.inspect(clearAfterRetry)).toContain(
        "Cannot clear redacted_at on an erased case-law decision",
      );

      // Writing any guarded payload, hash, or object address column onto an
      // erased row is refused.
      const forbiddenErasedWrites: Partial<
        typeof caseLawDecisions.$inferInsert
      >[] = [
        { fulltext: "restored text" },
        {
          sections: [
            {
              index: 0,
              type: "argumentation",
              title: "Odůvodnění",
              text: "restored",
            },
          ],
        },
        {
          documentAst: {
            version: 1,
            source: {
              system: "nss",
              documentId: "restored",
              webUrl: "",
              printUrl: "",
            },
            metadata: {
              caseNumber: null,
              ecli: null,
              court: null,
              decisionDate: null,
              decisionType: null,
              keywords: [],
              statutes: [],
            },
            blocks: [],
          },
        },
        { contentHash: sha256Hex("restored") },
        { sourceRaw: "<html>restored</html>" },
        { textS3Key: keys.textKey },
        { normalizedS3Key: keys.sectionsKey },
        { astS3Key: keys.astKey },
        { sourceRawS3Key },
        { parsedSourceRawS3Key: sourceRawS3Key },
      ];

      for (const patch of forbiddenErasedWrites) {
        const refused = await rejectionOf(
          db
            .update(caseLawDecisions)
            .set(patch)
            .where(eq(caseLawDecisions.id, id)),
        );
        expect(Bun.inspect(refused)).toContain(
          "Cannot write payload or object addresses onto an erased case-law decision",
        );
      }
    });

    test("withdrawal completes across a stop and retry, guards corpus addresses, keeps raw, and ends cleanly", async () => {
      const { id, keys, sourceRawS3Key } = await seedDecisionWithAddresses();

      // Step 1 stops right after marking text_withdrawn_at, before step 2 empties the row.
      const stopError = new DatabaseError({
        message: "simulated stop between withdrawal steps",
      });
      const stopped = await rejectionOf(
        withdrawCaseLawDecisionDocument({
          decisionId: id,
          removal: DOCUMENT_REMOVAL.SUPPLEMENT_ERASED,
          reason: "Supplement erased from publication",
          scopedDb: interruptedScopedDb(scopedDb, {
            nth: 2,
            between: async () => {
              throw stopError;
            },
          }),
          sendDeletes: async () => [],
        }),
      );
      expect(stopped).toBe(stopError);

      const betweenSteps = await readFullRow(id);
      expect(betweenSteps?.textWithdrawnAt).toBeInstanceOf(Date);
      expect(betweenSteps?.textS3Key).toBe(keys.textKey);
      expect(betweenSteps?.normalizedS3Key).toBe(keys.sectionsKey);
      expect(betweenSteps?.astS3Key).toBe(keys.astKey);
      expect(betweenSteps?.sourceRawS3Key).toBe(sourceRawS3Key);

      // While stopped between steps the row still holds its addresses, and
      // packing or compaction may move the objects they name.
      const movedKeys = corpusKeys({
        documentId: id,
        jurisdiction: "CZE",
        contentHash: sha256Hex("moved"),
      });
      heldAddresses.push(
        movedKeys.textKey,
        movedKeys.sectionsKey,
        movedKeys.astKey,
      );
      const moved = {
        textS3Key: movedKeys.textKey,
        normalizedS3Key: movedKeys.sectionsKey,
        astS3Key: movedKeys.astKey,
      };
      await db
        .update(caseLawDecisions)
        .set(moved)
        .where(eq(caseLawDecisions.id, id));
      const afterMove = await readFullRow(id);
      expect(afterMove).toMatchObject(moved);
      expect(afterMove?.textWithdrawnAt).toEqual(betweenSteps?.textWithdrawnAt);

      // Updating the publisher original (source_raw_s3_key) on a withdrawn row
      // remains allowed.
      const relocatedRaw = `${sourceRawS3Key}.v2`;
      await db
        .update(caseLawDecisions)
        .set({ sourceRawS3Key: relocatedRaw })
        .where(eq(caseLawDecisions.id, id));
      expect((await readFullRow(id))?.sourceRawS3Key).toBe(relocatedRaw);

      // Retry completes step 2: corpus addresses and inline payload clear to
      // NULL, while text_withdrawn_at and source_raw_s3_key stay.
      const retried = await withdrawCaseLawDecisionDocument({
        decisionId: id,
        removal: DOCUMENT_REMOVAL.SUPPLEMENT_ERASED,
        reason: "Supplement erased from publication",
        scopedDb,
        sendDeletes: async () => [],
      });
      expect(retried.isOk() && retried.value).toEqual({ type: "withdrawn" });

      const afterRetry = await readFullRow(id);
      expect(afterRetry?.textWithdrawnAt).toEqual(
        betweenSteps?.textWithdrawnAt,
      );
      expect(afterRetry?.fulltext).toBeNull();
      expect(afterRetry?.contentHash).toBeNull();
      expect(afterRetry?.textS3Key).toBeNull();
      expect(afterRetry?.normalizedS3Key).toBeNull();
      expect(afterRetry?.astS3Key).toBeNull();
      expect(afterRetry?.sourceRawS3Key).toBe(relocatedRaw);

      // A restore or script writing corpus addresses onto the withdrawn row
      // without clearing text_withdrawn_at is refused.
      for (const patch of [
        { textS3Key: keys.textKey },
        { normalizedS3Key: keys.sectionsKey },
        { astS3Key: keys.astKey },
      ] as const) {
        const refused = await rejectionOf(
          db
            .update(caseLawDecisions)
            .set(patch)
            .where(eq(caseLawDecisions.id, id)),
        );
        expect(Bun.inspect(refused)).toContain(
          "Cannot write corpus object addresses onto a withdrawn case-law decision",
        );
      }

      // Writing inline text/hash onto a withdrawn row stays allowed (publisher
      // observation keeps text_withdrawn_at set without serving the text).
      await db
        .update(caseLawDecisions)
        .set({
          fulltext: "Nové znění rozhodnutí.",
          contentHash: sha256Hex("Nové znění rozhodnutí."),
        })
        .where(eq(caseLawDecisions.id, id));
      expect((await readFullRow(id))?.fulltext).toBe("Nové znění rozhodnutí.");

      // Ending the withdrawal through its owner clears text_withdrawn_at and
      // settles fresh corpus addresses.
      await scopedDb(async (tx) => {
        const marked = (
          await tx
            .select({
              since: timestampCasToken(caseLawDecisions.textWithdrawnAt),
            })
            .from(caseLawDecisions)
            .where(eq(caseLawDecisions.id, id))
        ).at(0);
        if (!marked?.since) {
          throw new DatabaseError({ message: "Expected withdrawal mark" });
        }
        await recordWithdrawalHoldTx(tx, {
          key: {
            decisionId: id,
            ownerKind: WITHDRAWAL_HOLD_OWNER.ABSORPTION,
            ownerDecisionId: id,
          },
          since: marked.since,
          state: WITHDRAWAL_HOLD_STATE.ABSORBED,
          now: new Date("2026-03-01T00:00:00Z"),
        });
      });
      const end = await absorptionWithdrawalEnd(scopedDb, id);
      expect(end).not.toBeNull();

      const canonicalCorpus = {
        mode: "canonical",
        transfer: {
          layout: "packs",
          writeObjects: refuseObjectWrites,
          putPacks: async () => Result.ok(undefined),
        },
      } satisfies CaseLawCorpusDependencies;

      const ended = await processDecision({
        input: plainTextIngestionResult({
          sourceDocumentId: `marked-row-${id}`,
          caseNumber: `7 As ${id.slice(0, 8)}/2026`,
          court: "Nejvyšší správní soud",
          country: "CZE",
          language: "cs",
          fulltext: "Obnovené znění rozhodnutí po skončení stažení.",
          rawHash: sha256Hex("Obnovené znění rozhodnutí po skončení stažení."),
          documentAst: {
            version: 1,
            source: {
              system: "nss",
              documentId: `marked-row-${id}`,
              webUrl: "",
              printUrl: "",
            },
            metadata: {
              caseNumber: null,
              ecli: null,
              court: null,
              decisionDate: null,
              decisionType: null,
              keywords: [],
              statutes: [],
            },
            blocks: [],
          },
          metadata: {},
          textFields: absentDecisionTextFields(
            TEXT_ABSENCE_REASON.NOT_PUBLISHED,
          ),
        }),
        sourceId,
        scopedDb,
        observedAt: new Date("2026-03-02T00:00:00Z"),
        observationOrder: 10n,
        refresh: DECISION_REFRESH.ALWAYS,
        corpus: canonicalCorpus,
        endsWithdrawal: end ?? undefined,
      });
      ended.unwrap();

      const restored = await readFullRow(id);
      expect(restored?.textWithdrawnAt).toBeNull();
      expect(restored?.textS3Key).not.toBeNull();
      expect(restored?.normalizedS3Key).not.toBeNull();
      expect(restored?.astS3Key).not.toBeNull();
    });

    test("ordinary crawl update passes and triggers do not execute on unmarked rows", async () => {
      const id = await seedDecision();

      const canonicalCorpus = {
        mode: "canonical",
        transfer: {
          layout: "packs",
          writeObjects: refuseObjectWrites,
          putPacks: async () => Result.ok(undefined),
        },
      } satisfies CaseLawCorpusDependencies;

      const crawled = await processDecision({
        input: plainTextIngestionResult({
          sourceDocumentId: `withdrawal-fence-${id}`,
          caseNumber: `withdrawal-fence-${id}`,
          court: "Withdrawal fence fixture court",
          country: "POL",
          language: "pl",
          fulltext: "Aktualizované znění rozhodnutí z běžného sběru.",
          rawHash: sha256Hex("Aktualizované znění rozhodnutí z běžného sběru."),
          documentAst: {
            version: 1,
            source: {
              system: "nss",
              documentId: `withdrawal-fence-${id}`,
              webUrl: "",
              printUrl: "",
            },
            metadata: {
              caseNumber: null,
              ecli: null,
              court: null,
              decisionDate: null,
              decisionType: null,
              keywords: [],
              statutes: [],
            },
            blocks: [],
          },
          metadata: {},
          textFields: absentDecisionTextFields(
            TEXT_ABSENCE_REASON.NOT_PUBLISHED,
          ),
        }),
        sourceId,
        scopedDb,
        observedAt: new Date("2026-03-03T00:00:00Z"),
        observationOrder: 20n,
        refresh: DECISION_REFRESH.ALWAYS,
        corpus: canonicalCorpus,
      });
      crawled.unwrap();

      const afterCrawl = await readFullRow(id);
      expect(afterCrawl?.redactedAt).toBeNull();
      expect(afterCrawl?.textWithdrawnAt).toBeNull();
      expect(afterCrawl?.textS3Key).not.toBeNull();
      expect(afterCrawl?.normalizedS3Key).not.toBeNull();
      expect(afterCrawl?.astS3Key).not.toBeNull();

      // Verify both triggers carry WHEN clauses on the marks and neither
      // executes when updating an ordinary unmarked row.
      const triggerDefs = executedRows(
        await db.execute(sql`
          SELECT tgname, pg_get_triggerdef(oid) AS def
          FROM pg_trigger
          WHERE tgrelid = 'public.case_law_decisions'::regclass
            AND tgname IN (
              'case_law_decisions_erased_row_guard',
              'case_law_decisions_withdrawn_row_guard'
            )
          ORDER BY tgname
        `),
      );
      expect(triggerDefs).toHaveLength(2);
      const planLines = executedRows(
        await db.execute(sql`
          EXPLAIN (ANALYZE, FORMAT TEXT)
          UPDATE public.case_law_decisions
          SET updated_at = updated_at
          WHERE id = ${id}::uuid
        `),
      ).map((row) =>
        typeof row === "object" && row !== null && "QUERY PLAN" in row
          ? String(row["QUERY PLAN"])
          : "",
      );
      const planText = planLines.join("\n");
      expect(planText).not.toContain("case_law_decisions_erased_row_guard");
      expect(planText).not.toContain("case_law_decisions_withdrawn_row_guard");
    });
  });
}
