/**
 * Publisher removal crosses Postgres, derived projections, and object storage.
 * Run only against the migrated Postgres test database; skipped elsewhere.
 */
import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { and, eq, inArray, sql } from "drizzle-orm";

import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import {
  MAX_REFUSED_DOCUMENTS,
  PUBLISHER_REFUSAL_BASE_HOLD_MS,
  PUBLISHER_REFUSAL_UNTIL,
} from "@stll/case-law-ingestion-core/publisher-refusal-hold";
import { getPublisherRequestGate } from "@stll/case-law-ingestion-core/publisher-request-gate-hook";
import { CZ_ISIR_METADATA_KEY } from "@stll/legal-ast/cz-isir-decision";
import { DECISION_IDENTIFIER_TYPES } from "@stll/legal-ast/decision-identifier";
import type { DocumentAst } from "@stll/legal-ast/document-ast";
import { rejectionOf } from "@stll/property-testing/rejection";

import type { ScopedDb } from "@/api/db/safe-db";
import {
  CASE_LAW_DECISION_ALIAS_PAIR_KIND,
  caseLawCitationDoctrineReviews,
  caseLawCitationReviews,
  caseLawCitations,
  caseLawCorpusPackRefs,
  caseLawCorpusTombstones,
  caseLawCorpusUploadIntents,
  caseLawCoverageSummaries,
  caseLawDecisionAliases,
  caseLawDecisionAliasMovedIdentities,
  caseLawDecisionCitationStats,
  caseLawDecisionCitationStatsState,
  caseLawDecisionIdentifiers,
  caseLawDecisionJudges,
  caseLawDecisions,
  caseLawDecisionSourceIdentities,
  caseLawDecisionSupplements,
  caseLawHeldDecisionAttachments,
  caseLawIndexJobs,
  caseLawIngestionFailureEvidence,
  caseLawIsirAttachmentRaw,
  caseLawIsirStruckOffProceedings,
  caseLawJudges,
  caseLawPopulationCountsLive,
  caseLawProvisionCitations,
  caseLawProvisionExtractions,
  caseLawProvisionExtractionScopes,
  caseLawRawSweeps,
  caseLawReconciliationItems,
  caseLawRemovalReconciliationItems,
  caseLawSearchDocumentPreviewPassages,
  caseLawSearchDocuments,
  caseLawSitemapShardCounts,
  caseLawSitemapShards,
  caseLawSourceArrivals,
  caseLawSources,
  caseLawStatuteCitationCounts,
  publishedCaseLawDecisions,
} from "@/api/db/schema";
import { createIngestionDb, markRlsDatabase } from "@/api/db/scoped";
import { redactCaseLawDecision } from "@/api/handlers/case-law/erasure";
import {
  czIsirAdapter,
  czIsirListingOnlyDecision,
} from "@/api/handlers/case-law/ingestion/adapters/cz-isir";
import { readCzIsirActionPage } from "@/api/handlers/case-law/ingestion/adapters/cz-isir-feed";
import { czIsirProceedingRemoval } from "@/api/handlers/case-law/ingestion/cz-isir-proceeding-removal";
import { parkIngestionFailureTx } from "@/api/handlers/case-law/ingestion/pipeline/failure-evidence-persistence";
import { extendPublisherRefusalHold } from "@/api/handlers/case-law/ingestion/publisher-refusal-hold";
import {
  reconcilePublisherRemovals,
  REMOVAL_SWEEP_INTERVAL_MS,
} from "@/api/handlers/case-law/ingestion/removal-reconciliation";
import { REMOVAL_RECONCILIATION_CONFIG_KEY } from "@/api/handlers/case-law/ingestion/source-controls";
import { redactCaseLawDecisionWithSupplementHolders } from "@/api/handlers/case-law/ingestion/supplement-erasure";
import { removePublisherDecision } from "@/api/handlers/case-law/publisher-removal";
import { createSafeId } from "@/api/lib/branded-types";
import { CITATION_RESOLUTION_STATUS } from "@/api/lib/case-law/citation-resolution-status";
import { INGESTION_PARK_KIND } from "@/api/lib/case-law/ingestion-failure-identity";
import { CITATION_REVIEW_ORIGIN } from "@/api/lib/case-law/polarity/consts";
import { executedRows } from "@/api/lib/db/executed-rows";
import { withCaseLawSourceIngestionLease } from "@/api/lib/legal-search/case-law-source-ingestion-lease";
import { formatCorpusLocation } from "@/api/lib/legal-search/corpus-location";
import {
  corpusKeys,
  deleteCorpusDocument,
} from "@/api/lib/legal-search/corpus-storage";
import { sweepIsirAttachmentRaw } from "@/api/lib/legal-search/cz-isir-attachment-raw-sweep";
import {
  RAW_SOURCE_FAMILY,
  rawDocumentPayloadKey,
} from "@/api/lib/legal-search/raw-source-storage";
import { REMOVAL_RETRY_KIND } from "@/api/lib/legal-search/removal-reconciliation-state";
import type { RemovalCheckpoint } from "@/api/lib/legal-search/removal-reconciliation-state";
import { openGatedTestDatabase } from "@/api/tests/gated-test-database";
import { caseLawSourceRow } from "@/api/tests/helpers/case-law-source-row";
import { czIsirTransport } from "@/api/tests/helpers/cz-isir-fixture";
import {
  elapsePublisherHold,
  readDatabaseNowMs,
  readStoredPublisherHold,
} from "@/api/tests/helpers/publisher-hold";
import { readPublisherFixture } from "@/api/tests/helpers/publisher-read";
import { publisherRemovalProbe } from "@/api/tests/helpers/publisher-removal-probe";
import { withTestFetch } from "@/api/tests/helpers/test-fetch";

const databaseUrl = process.env["DATABASE_URL"];
const runPostgresTests = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

if (!databaseUrl || !runPostgresTests) {
  describe.skip("publisher removal reconciliation (postgres)", () => {
    test("requires STELLA_RUN_POSTGRES_TESTS=true and DATABASE_URL", () => {
      expect(runPostgresTests && Boolean(databaseUrl)).toBe(false);
    });
  });
} else {
  describe("publisher removal reconciliation (postgres)", () => {
    const { db, cleanUp } = openGatedTestDatabase(databaseUrl);
    const ingestionDb = createIngestionDb(markRlsDatabase(db));
    const scopedDb: ScopedDb = async (callback) => await ingestionDb(callback);
    const sourceId = createSafeId<"caseLawSource">();
    const siblingSourceId = createSafeId<"caseLawSource">();
    const decisionId = createSafeId<"caseLawDecision">();
    const retiredAliasId = createSafeId<"caseLawDecision">();
    const siblingId = createSafeId<"caseLawDecision">();
    const judgeId = createSafeId<"caseLawJudge">();
    const previewGeneration = Bun.randomUUIDv7();
    const packKey = `legal-corpus/packs/jurisdiction=GBR/${decisionId}.stlpack`;
    const packedAst = formatCorpusLocation({
      type: "packed",
      packKey,
      offset: 0,
      length: 16,
      sha256: "d".repeat(64),
    });
    const corpusKeysForDecision = {
      ...corpusKeys({
        documentId: decisionId,
        jurisdiction: "GBR",
        contentHash: "b".repeat(64),
      }),
      astKey: packedAst,
    };
    const reservedKeys = corpusKeys({
      documentId: decisionId,
      jurisdiction: "GBR",
      contentHash: "c".repeat(64),
    });
    const corpusObjects = new Set([
      corpusKeysForDecision.textKey,
      corpusKeysForDecision.sectionsKey,
      ...Object.values(reservedKeys),
    ]);
    const failedCorpusKey = corpusKeysForDecision.sectionsKey;
    let failCorpusDeleteOnce = true;
    const deleteCorpusWithLocalObjects: typeof deleteCorpusDocument = async (
      keys,
      options,
    ) =>
      await deleteCorpusDocument(keys, {
        ...options,
        deleteObject: async (key) => {
          if (key === failedCorpusKey && failCorpusDeleteOnce) {
            failCorpusDeleteOnce = false;
            throw new Error("simulated corpus delete failure");
          }
          corpusObjects.delete(key);
        },
      });
    const sourceKey = `removal-test-${sourceId}`;
    const cycleNow = new Date("2026-10-27T12:00:00.000Z");
    let currentNow = cycleNow;
    let rawSweeps = 0;

    let originalSitemapCounts: (typeof caseLawSitemapShardCounts.$inferSelect)[] =
      [];
    let originalSitemapShards: (typeof caseLawSitemapShards.$inferSelect)[] =
      [];
    let originalCoverageSummary:
      typeof caseLawCoverageSummaries.$inferSelect | undefined;
    let snapshotsCaptured = false;

    const enabledRemovalConfig = {
      [REMOVAL_RECONCILIATION_CONFIG_KEY]: { status: "enabled" },
    };

    const setCheckpoint = async (state: RemovalCheckpoint) => {
      await db
        .update(caseLawSources)
        .set({ removalCheckpoint: state })
        .where(eq(caseLawSources.id, sourceId));
    };

    const startCycle = async () =>
      await setCheckpoint({
        status: "running",
        cursor: null,
        ceiling: decisionId,
      });

    let scopeRestore:
      | Pick<typeof caseLawProvisionExtractionScopes.$inferSelect, "status">
      | undefined;
    const redactWithLocalRawSweep = async (
      options: Parameters<typeof redactCaseLawDecisionWithSupplementHolders>[0],
    ) =>
      await redactCaseLawDecisionWithSupplementHolders({
        ...options,
        redactDecision: async (redactOptions) =>
          await redactCaseLawDecision({
            ...redactOptions,
            deleteCorpus: deleteCorpusWithLocalObjects,
            sweepRaw: async () => {
              rawSweeps++;
              return { type: "swept", legacy: "none" };
            },
          }),
      });

    const removeWithLocalRawSweep = async (
      options: Parameters<typeof removePublisherDecision>[0],
    ) =>
      await removePublisherDecision({
        ...options,
        redact: redactWithLocalRawSweep,
      });

    const reconcile = async ({
      now,
      ...options
    }: {
      probe: ReturnType<typeof publisherRemovalProbe>;
      remove?: typeof removeWithLocalRawSweep;
      now?: Date;
    }) =>
      await reconcilePublisherRemovals({
        publisherGate: getPublisherRequestGate(),
        scopedDb,
        sourceId,
        signal: AbortSignal.timeout(10_000),
        now: () => now ?? currentNow,
        ...options,
      });

    cleanUp(async () => {
      if (scopeRestore !== undefined) {
        await db
          .update(caseLawProvisionExtractionScopes)
          .set({
            status: scopeRestore.status,
            generation: sql`${caseLawProvisionExtractionScopes.generation} + 1`,
          })
          .where(
            and(
              eq(caseLawProvisionExtractionScopes.country, "GBR"),
              eq(caseLawProvisionExtractionScopes.language, "en"),
            ),
          );
      }
      await db
        .delete(caseLawDecisionAliases)
        .where(eq(caseLawDecisionAliases.retiredDecisionId, retiredAliasId));
      await db.delete(caseLawSources).where(eq(caseLawSources.id, sourceId));
      await db
        .delete(caseLawSources)
        .where(eq(caseLawSources.id, siblingSourceId));
      await db.delete(caseLawJudges).where(eq(caseLawJudges.id, judgeId));
      if (snapshotsCaptured) {
        await db
          .delete(caseLawSitemapShardCounts)
          .where(eq(caseLawSitemapShardCounts.country, "GBR"));
        await db
          .delete(caseLawSitemapShards)
          .where(eq(caseLawSitemapShards.country, "GBR"));
        await db
          .delete(caseLawCoverageSummaries)
          .where(eq(caseLawCoverageSummaries.key, "current"));
        if (originalSitemapCounts.length > 0) {
          await db
            .insert(caseLawSitemapShardCounts)
            .values(originalSitemapCounts);
        }
        if (originalSitemapShards.length > 0) {
          await db.insert(caseLawSitemapShards).values(originalSitemapShards);
        }
        if (originalCoverageSummary !== undefined) {
          await db
            .insert(caseLawCoverageSummaries)
            .values(originalCoverageSummary);
        }
      }
    });

    test("an absent UK decision is erased from public stores and keeps its citation sibling", async () => {
      originalSitemapCounts = await db
        .select()
        .from(caseLawSitemapShardCounts)
        .where(eq(caseLawSitemapShardCounts.country, "GBR"));
      originalSitemapShards = await db
        .select()
        .from(caseLawSitemapShards)
        .where(eq(caseLawSitemapShards.country, "GBR"));
      originalCoverageSummary = (
        await db
          .select()
          .from(caseLawCoverageSummaries)
          .where(eq(caseLawCoverageSummaries.key, "current"))
          .limit(1)
      ).at(0);
      snapshotsCaptured = true;
      await db
        .delete(caseLawSitemapShardCounts)
        .where(eq(caseLawSitemapShardCounts.country, "GBR"));
      await db
        .delete(caseLawSitemapShards)
        .where(eq(caseLawSitemapShards.country, "GBR"));
      await db
        .delete(caseLawCoverageSummaries)
        .where(eq(caseLawCoverageSummaries.key, "current"));

      await db.insert(caseLawSources).values([
        caseLawSourceRow({
          id: sourceId,
          adapterKey: sourceKey,
          name: "Publisher removal source",
          config: enabledRemovalConfig,
          storedTotal: 1,
          storedTotalAsOf: cycleNow,
          storedTotalAttemptedAt: cycleNow,
          storedTotalNextRefreshAt: new Date(cycleNow.getTime() + 60_000),
        }),
        caseLawSourceRow({
          id: siblingSourceId,
          adapterKey: `removal-sibling-${siblingSourceId}`,
          name: "Publisher removal sibling source",
        }),
      ]);
      await db.insert(caseLawDecisions).values([
        {
          id: decisionId,
          sourceId,
          sourceDocumentId: "uksc/2024/900001",
          caseNumber: "[2024] UKSC 900001",
          country: "GBR",
          court: "UKSC",
          language: "en",
          fulltext: "publisher decision text",
          sourceRaw: "publisher raw response",
          sourceRawS3Key: `case-law/raw/${sourceId}/documents/${decisionId}/raw.xml`,
          sourceRawContentType: "application/xml",
          analysis: {
            version: 2,
            generatedAt: cycleNow.toISOString(),
            model: "test-model",
            inputFingerprint: "decision-input-fingerprint",
            tree: [],
          },
          metadata: { publisher: "National Archives" },
          sourceHash: "a".repeat(64),
          contentHash: "b".repeat(64),
          textS3Key: corpusKeysForDecision.textKey,
          normalizedS3Key: corpusKeysForDecision.sectionsKey,
          astS3Key: corpusKeysForDecision.astKey,
        },
        {
          id: siblingId,
          sourceId: siblingSourceId,
          sourceDocumentId: "uksc/2024/900002",
          caseNumber: "[2024] UKSC 900002",
          country: "GBR",
          court: "UKSC",
          language: "en",
          fulltext: "sibling decision text",
        },
        {
          id: retiredAliasId,
          sourceId,
          sourceDocumentId: "uksc/2024/900001-retired",
          caseNumber: "[2024] UKSC 900001-R",
          country: "GBR",
          court: "UKSC",
          language: "en",
          fulltext: "retired alias source row",
        },
      ]);
      await db.insert(caseLawDecisionAliases).values({
        retiredDecisionId: retiredAliasId,
        canonicalDecisionId: decisionId,
        pairKind: CASE_LAW_DECISION_ALIAS_PAIR_KIND.republished,
      });
      await db.insert(caseLawDecisionAliasMovedIdentities).values({
        retiredDecisionId: retiredAliasId,
        sourceId,
        sourceDocumentId: "uksc/2024/retired-alias-identity",
      });
      await db
        .delete(caseLawDecisions)
        .where(eq(caseLawDecisions.id, retiredAliasId));
      await db.insert(caseLawDecisionIdentifiers).values({
        decisionId,
        type: "neutral-citation",
        value: "[2024] UKSC 900001",
        normalizedValue: "2024uksc900001",
      });
      await db.insert(caseLawJudges).values({
        id: judgeId,
        country: "GBR",
        court: "UKSC",
        fullName: `Alex Example ${judgeId}`,
        nameKey: `alex example ${judgeId}`,
      });
      await db.insert(caseLawDecisionJudges).values({
        decisionId,
        judgeId,
        nameAsPrinted: "Lady Example",
        nameKey: "lady example",
        role: "rapporteur",
        position: 0,
      });
      await db.insert(caseLawDecisionSourceIdentities).values({
        sourceId,
        sourceDocumentId: "uksc/2024/900001",
        decisionId,
        sourceRawS3Key: `case-law/raw/${sourceId}/documents/${decisionId}/identity.xml`,
        sourceRawContentType: "application/xml",
      });
      await db.insert(caseLawDecisionSourceIdentities).values({
        sourceId: siblingSourceId,
        sourceDocumentId: "uksc/2024/secondary-identity",
        decisionId,
      });
      await db
        .insert(caseLawCorpusPackRefs)
        .values({ decisionId, kind: "ast", packKey, location: packedAst })
        .onConflictDoNothing();
      await db.insert(caseLawCorpusUploadIntents).values({
        decisionId,
        textS3Key: reservedKeys.textKey,
        normalizedS3Key: reservedKeys.sectionsKey,
        astS3Key: reservedKeys.astKey,
        // A writer that stopped: its lease ended, so nothing it started can
        // still land and the removal may finish its cleanup at once. A live
        // one is kept until its lease ends (corpus-pack-batch.db.test.ts).
        leaseExpiresAt: new Date("2020-01-01T00:00:00Z"),
      });
      await db.insert(caseLawReconciliationItems).values({
        sourceId,
        slice: "2024",
        identityKey: "document:uksc/2024/900001",
        payload: { document: "publisher decision text" },
        nextAttemptAt: cycleNow,
      });
      await db.insert(caseLawReconciliationItems).values([
        {
          sourceId: siblingSourceId,
          slice: "2024",
          identityKey: "document:uksc/2024/secondary-identity",
          payload: { document: "secondary publisher text" },
          nextAttemptAt: cycleNow,
        },
        {
          sourceId,
          slice: "2024",
          identityKey: "document:uksc/2024/secondary-identity",
          payload: { document: "unrelated source identity" },
          nextAttemptAt: cycleNow,
        },
        {
          sourceId: siblingSourceId,
          slice: "2024",
          identityKey: "document:uksc/2024/900001",
          payload: { document: "unrelated sibling identity" },
          nextAttemptAt: cycleNow,
        },
      ]);
      await db.insert(caseLawRawSweeps).values({
        decisionId,
        sourceId,
        settleAfter: cycleNow,
        nextAttemptAt: cycleNow,
      });
      await db.insert(caseLawDecisionCitationStatsState).values([
        { decisionId, status: "exact" },
        { decisionId: siblingId, status: "exact" },
      ]);
      await db.insert(caseLawCitations).values([
        {
          id: createSafeId<"caseLawCitation">(),
          citingDecisionId: decisionId,
          citedDecisionId: siblingId,
          citationText: "[2024] UKSC 900002",
        },
        {
          id: createSafeId<"caseLawCitation">(),
          citingDecisionId: siblingId,
          citedDecisionId: decisionId,
          citationText: "[2024] UKSC 900001",
        },
      ]);
      await db.insert(caseLawCitationReviews).values({
        id: createSafeId<"caseLawCitationReview">(),
        citingDecisionId: decisionId,
        citationKey: "reviewed-citation-key",
        polarity: "negative",
        reviewRef: "publisher-removal-review",
        origin: CITATION_REVIEW_ORIGIN.HUMAN_REVIEW,
      });
      await db.insert(caseLawCitationDoctrineReviews).values({
        id: createSafeId<"caseLawCitationDoctrineReview">(),
        citingDecisionId: decisionId,
        citationKey: "reviewed-citation-key",
        doctrinalTreatment: "distinguishes",
        evidenceQuote: "The facts materially differ.",
        reviewRef: "publisher-removal-doctrine-review",
        origin: CITATION_REVIEW_ORIGIN.HUMAN_REVIEW,
      });
      await db.execute(
        sql`SELECT refresh_decision_citation_stats(${decisionId}::uuid)`,
      );
      await db.execute(
        sql`SELECT refresh_decision_citation_stats(${siblingId}::uuid)`,
      );
      expect(
        await db
          .select({ decisionId: caseLawDecisionCitationStats.decisionId })
          .from(caseLawDecisionCitationStats)
          .where(eq(caseLawDecisionCitationStats.decisionId, siblingId)),
      ).not.toEqual([]);
      await db.insert(caseLawSearchDocuments).values({
        decisionId,
        title: "[2024] UKSC 900001",
        searchableText: "publisher decision text",
        language: "en",
        regconfig: "english",
      });
      await db.insert(caseLawSearchDocumentPreviewPassages).values({
        decisionId,
        generation: previewGeneration,
        ordinal: 0,
        content: "publisher decision text",
        tsv: sql`to_tsvector('simple', 'publisher decision text')`,
      });
      await db.insert(caseLawProvisionCitations).values({
        id: createSafeId<"caseLawProvisionCitation">(),
        decisionId,
        jurisdiction: "GBR",
        workIdentifier: "ukpga/2010/1",
        workNumber: 1,
        workYear: 2010,
        workCollection: "ukpga",
        workEli: "/ukpga/2010/1",
        unit: "section",
        section: 1,
        anchor: "section/1",
        sentenceText: "section 1",
        spanStart: 0,
        spanEnd: 9,
        confidence: 1,
      });
      await db
        .insert(caseLawProvisionExtractions)
        .values({
          decisionId,
          jurisdiction: "GBR",
          desiredInputDigest: Buffer.alloc(32),
          lane: "repair",
          dueAt: cycleNow,
          enqueueReason: "input",
        })
        .onConflictDoNothing();
      scopeRestore = {
        status:
          (
            await db
              .select({ status: caseLawProvisionExtractionScopes.status })
              .from(caseLawProvisionExtractionScopes)
              .where(
                and(
                  eq(caseLawProvisionExtractionScopes.country, "GBR"),
                  eq(caseLawProvisionExtractionScopes.language, "en"),
                ),
              )
              .limit(1)
          ).at(0)?.status ?? "retired",
      };
      await db
        .insert(caseLawProvisionExtractionScopes)
        .values({
          country: "GBR",
          language: "en",
          status: "active",
          generation: 1,
        })
        .onConflictDoUpdate({
          target: [
            caseLawProvisionExtractionScopes.country,
            caseLawProvisionExtractionScopes.language,
          ],
          set: {
            status: "active",
            generation: sql`${caseLawProvisionExtractionScopes.generation} + 1`,
          },
        });
      const ast = {
        version: 1,
        source: {
          system: "test",
          documentId: "uksc/2024/900001",
          webUrl: "https://example.test/decision",
          printUrl: "https://example.test/decision.xml",
        },
        metadata: {
          caseNumber: "[2024] UKSC 900001",
          ecli: null,
          court: "UKSC",
          decisionDate: null,
          decisionType: null,
          keywords: [],
          statutes: [],
        },
        blocks: [],
      } satisfies DocumentAst;
      await db.insert(caseLawDecisionSupplements).values({
        sourceId,
        sourceDocumentId: "uksc/2024/900001-reasons",
        kind: "reasons",
        caseNumber: "[2024] UKSC 900001",
        court: "UKSC",
        language: "en",
        judgmentDecisionTypes: [],
        documentAst: ast,
        sourceHash: "c".repeat(64),
        metadata: {},
        decisionId,
        mergedSourceHash: "merged-hash",
        observedAt: cycleNow,
      });
      expect(
        await db
          .select({ workEli: caseLawStatuteCitationCounts.workEli })
          .from(caseLawStatuteCitationCounts)
          .where(
            and(
              eq(caseLawStatuteCitationCounts.sourceId, sourceId),
              eq(caseLawStatuteCitationCounts.workEli, "/ukpga/2010/1"),
            ),
          ),
      ).not.toEqual([]);
      expect(
        await db
          .select()
          .from(caseLawPopulationCountsLive)
          .where(eq(caseLawPopulationCountsLive.sourceId, sourceId)),
      ).not.toEqual([]);
      await db.insert(caseLawSourceArrivals).values({
        sourceId,
        addedLastWeek: 1,
        countedAt: cycleNow,
      });
      await db.insert(caseLawSitemapShardCounts).values({
        country: "GBR",
        months: {},
        pages: 1,
        countedAt: cycleNow,
      });
      await db.insert(caseLawSitemapShards).values({
        country: "GBR",
        year: "2024",
        month: "01",
        bucket: "all",
        total: 1,
        lastModifiedAt: cycleNow,
      });
      await db.insert(caseLawCoverageSummaries).values({
        key: "current",
        sourcePolicy: "[]",
        answer: { sources: [sourceId] },
        generatedAt: cycleNow,
      });
      await startCycle();

      rawSweeps = 0;
      const failedCorpusDelete = await reconcile({
        probe: publisherRemovalProbe(async () => ({
          type: "absent",
          evidence: "publisher-typed-absence",
        })),
        remove: removeWithLocalRawSweep,
      });
      expect(failedCorpusDelete.unwrap()).toMatchObject({
        type: "complete",
        checked: 1,
        retried: 1,
      });
      expect(corpusObjects).toEqual(new Set([failedCorpusKey]));
      expect(
        (
          await db
            .select({
              textS3Key: caseLawDecisions.textS3Key,
              normalizedS3Key: caseLawDecisions.normalizedS3Key,
              astS3Key: caseLawDecisions.astS3Key,
            })
            .from(caseLawDecisions)
            .where(eq(caseLawDecisions.id, decisionId))
        ).at(0),
      ).toEqual({
        textS3Key: corpusKeysForDecision.textKey,
        normalizedS3Key: corpusKeysForDecision.sectionsKey,
        astS3Key: corpusKeysForDecision.astKey,
      });
      expect(
        await db
          .select({
            status: caseLawIndexJobs.status,
            errorMessage: caseLawIndexJobs.errorMessage,
          })
          .from(caseLawIndexJobs)
          .where(
            and(
              eq(caseLawIndexJobs.decisionId, decisionId),
              eq(caseLawIndexJobs.operation, "redact"),
            ),
          ),
      ).toMatchObject([
        { status: "failed", errorMessage: "simulated corpus delete failure" },
      ]);
      expect(
        await db
          .select({
            kind: caseLawRemovalReconciliationItems.kind,
            payload: caseLawRemovalReconciliationItems.payload,
          })
          .from(caseLawRemovalReconciliationItems)
          .where(
            and(
              eq(caseLawRemovalReconciliationItems.sourceId, sourceId),
              eq(caseLawRemovalReconciliationItems.decisionId, decisionId),
            ),
          ),
      ).toMatchObject([
        {
          kind: "removal-erasure",
          payload: {
            type: "pending",
            operation: "erase",
            decisionId,
            reason: "stores-pending",
          },
        },
      ]);

      currentNow = new Date(cycleNow.getTime() + 2 * 60_000);
      const crashedAfterRemoval = await reconcile({
        probe: publisherRemovalProbe(async (identity) => {
          throw new Error(`redacted retry must not probe ${identity}`);
        }),
        remove: async (options) =>
          await removeWithLocalRawSweep(options).then((outcome) => {
            if (outcome.isOk() && outcome.value.type === "removed") {
              throw new Error("simulated crash before removal checkpoint");
            }
            return outcome;
          }),
      });

      expect(crashedAfterRemoval.unwrap()).toMatchObject({
        type: "not-due",
        checked: 0,
        retried: 1,
      });
      expect(
        (
          await db
            .select({ removalCheckpoint: caseLawSources.removalCheckpoint })
            .from(caseLawSources)
            .where(eq(caseLawSources.id, sourceId))
        ).at(0)?.removalCheckpoint,
      ).toMatchObject({ status: "waiting" });

      let replayProbes = 0;
      currentNow = new Date(cycleNow.getTime() + 10 * 60_000);
      const removed = await reconcile({
        probe: publisherRemovalProbe(async () => {
          replayProbes++;
          return { type: "present", value: null };
        }),
        remove: removeWithLocalRawSweep,
      });

      expect(removed.unwrap()).toMatchObject({
        type: "not-due",
        checked: 0,
        retried: 1,
      });
      expect(replayProbes).toBe(0);
      expect(rawSweeps).toBe(3);
      expect(corpusObjects).toEqual(new Set());
      expect(
        await db
          .select({ location: caseLawCorpusTombstones.location })
          .from(caseLawCorpusTombstones)
          .where(eq(caseLawCorpusTombstones.decisionId, decisionId)),
      ).toEqual([{ location: packedAst }]);
      expect(
        await db
          .select({ location: caseLawCorpusPackRefs.location })
          .from(caseLawCorpusPackRefs)
          .where(eq(caseLawCorpusPackRefs.decisionId, decisionId)),
      ).toEqual([]);
      expect(
        await db
          .select({ id: caseLawCorpusUploadIntents.id })
          .from(caseLawCorpusUploadIntents)
          .where(eq(caseLawCorpusUploadIntents.decisionId, decisionId)),
      ).toEqual([]);
      expect(
        await db
          .select({ identityKey: caseLawReconciliationItems.identityKey })
          .from(caseLawReconciliationItems)
          .where(eq(caseLawReconciliationItems.sourceId, sourceId)),
      ).toEqual([{ identityKey: "document:uksc/2024/secondary-identity" }]);
      expect(
        await db
          .select({ identityKey: caseLawReconciliationItems.identityKey })
          .from(caseLawReconciliationItems)
          .where(eq(caseLawReconciliationItems.sourceId, siblingSourceId)),
      ).toEqual([{ identityKey: "document:uksc/2024/900001" }]);
      const fixedPoint = await reconcile({
        probe: publisherRemovalProbe(async () => {
          replayProbes++;
          return { type: "present", value: null };
        }),
        remove: removeWithLocalRawSweep,
      });
      expect(fixedPoint.unwrap()).toMatchObject({
        type: "not-due",
        checked: 0,
        retried: 0,
      });
      expect(replayProbes).toBe(0);
      expect(rawSweeps).toBe(3);
      expect(
        await db
          .select({ status: caseLawIndexJobs.status })
          .from(caseLawIndexJobs)
          .where(
            and(
              eq(caseLawIndexJobs.decisionId, decisionId),
              eq(caseLawIndexJobs.operation, "redact"),
            ),
          ),
      ).toContainEqual({ status: "succeeded" });
      expect(
        await db
          .select({ id: publishedCaseLawDecisions.id })
          .from(publishedCaseLawDecisions)
          .where(eq(publishedCaseLawDecisions.id, decisionId)),
      ).toEqual([]);
      expect(
        await db
          .select({ id: publishedCaseLawDecisions.id })
          .from(publishedCaseLawDecisions)
          .where(eq(publishedCaseLawDecisions.id, siblingId)),
      ).toHaveLength(1);
      // The sibling's citation of the removed decision is the sibling's own
      // reference: it stays, unlinked from the tombstone and pending, since
      // it carries no key the resolver could answer it by.
      expect(
        await db
          .select({
            citationText: caseLawCitations.citationText,
            citedDecisionId: caseLawCitations.citedDecisionId,
            resolutionStatus: caseLawCitations.resolutionStatus,
          })
          .from(caseLawCitations)
          .where(eq(caseLawCitations.citingDecisionId, siblingId)),
      ).toEqual([
        {
          citationText: "[2024] UKSC 900001",
          citedDecisionId: null,
          resolutionStatus: CITATION_RESOLUTION_STATUS.PENDING,
        },
      ]);
      expect(
        await db
          .select({ id: caseLawCitations.id })
          .from(caseLawCitations)
          .where(eq(caseLawCitations.citingDecisionId, decisionId)),
      ).toEqual([]);
      expect(
        await db
          .select({ decisionId: caseLawDecisionIdentifiers.decisionId })
          .from(caseLawDecisionIdentifiers)
          .where(eq(caseLawDecisionIdentifiers.decisionId, decisionId)),
      ).toEqual([]);
      expect(
        await db
          .select({
            retiredDecisionId: caseLawDecisionAliases.retiredDecisionId,
            canonicalDecisionId: caseLawDecisionAliases.canonicalDecisionId,
          })
          .from(caseLawDecisionAliases)
          .where(eq(caseLawDecisionAliases.retiredDecisionId, retiredAliasId)),
      ).toEqual([
        { retiredDecisionId: retiredAliasId, canonicalDecisionId: decisionId },
      ]);
      expect(
        await db
          .select({
            retiredDecisionId:
              caseLawDecisionAliasMovedIdentities.retiredDecisionId,
            sourceDocumentId:
              caseLawDecisionAliasMovedIdentities.sourceDocumentId,
          })
          .from(caseLawDecisionAliasMovedIdentities)
          .where(
            eq(
              caseLawDecisionAliasMovedIdentities.retiredDecisionId,
              retiredAliasId,
            ),
          ),
      ).toEqual([
        {
          retiredDecisionId: retiredAliasId,
          sourceDocumentId: "uksc/2024/retired-alias-identity",
        },
      ]);
      expect(
        await db
          .select({ decisionId: caseLawRawSweeps.decisionId })
          .from(caseLawRawSweeps)
          .where(eq(caseLawRawSweeps.decisionId, decisionId)),
      ).toEqual([{ decisionId }]);
      expect(
        await db
          .select({ decisionId: caseLawDecisionJudges.decisionId })
          .from(caseLawDecisionJudges)
          .where(eq(caseLawDecisionJudges.decisionId, decisionId)),
      ).toEqual([]);
      expect(
        await db
          .select({ decisionId: caseLawProvisionCitations.decisionId })
          .from(caseLawProvisionCitations)
          .where(eq(caseLawProvisionCitations.decisionId, decisionId)),
      ).toEqual([]);
      expect(
        await db
          .select({ decisionId: caseLawProvisionExtractions.decisionId })
          .from(caseLawProvisionExtractions)
          .where(eq(caseLawProvisionExtractions.decisionId, decisionId)),
      ).toHaveLength(1);
      expect(
        await db
          .select({
            lane: caseLawProvisionExtractions.lane,
            workStatus: caseLawProvisionExtractions.workStatus,
            dueAt: caseLawProvisionExtractions.dueAt,
            enqueueReason: caseLawProvisionExtractions.enqueueReason,
          })
          .from(caseLawProvisionExtractions)
          .where(eq(caseLawProvisionExtractions.decisionId, decisionId)),
      ).toMatchObject([
        {
          lane: "repair",
          workStatus: "eligible",
          enqueueReason: "scope_retired",
          dueAt: expect.any(Date),
        },
      ]);
      expect(
        await db
          .select({ decisionId: caseLawCitationReviews.citingDecisionId })
          .from(caseLawCitationReviews)
          .where(eq(caseLawCitationReviews.citingDecisionId, decisionId)),
      ).toEqual([]);
      expect(
        await db
          .select({
            decisionId: caseLawCitationDoctrineReviews.citingDecisionId,
          })
          .from(caseLawCitationDoctrineReviews)
          .where(
            eq(caseLawCitationDoctrineReviews.citingDecisionId, decisionId),
          ),
      ).toEqual([]);
      // The sibling's totals count that citation as unresolved and credit
      // nothing to or from the removed decision: its incoming citation went
      // with the removed decision's own citations.
      expect(
        await db
          .select({
            direction: caseLawDecisionCitationStats.direction,
            relatedYear: caseLawDecisionCitationStats.relatedYear,
            relatedCountry: caseLawDecisionCitationStats.relatedCountry,
            relatedSourceId: caseLawDecisionCitationStats.relatedSourceId,
            polarity: caseLawDecisionCitationStats.polarity,
            count: caseLawDecisionCitationStats.count,
          })
          .from(caseLawDecisionCitationStats)
          .where(eq(caseLawDecisionCitationStats.decisionId, siblingId)),
      ).toEqual([
        {
          direction: "outgoing",
          relatedYear: 0,
          relatedCountry: null,
          relatedSourceId: null,
          polarity: "unknown",
          count: 1,
        },
      ]);
      expect(
        await db
          .select({ decisionId: caseLawDecisionCitationStatsState.decisionId })
          .from(caseLawDecisionCitationStatsState)
          .where(eq(caseLawDecisionCitationStatsState.decisionId, decisionId)),
      ).toEqual([]);
      expect(
        await db
          .select({ workEli: caseLawStatuteCitationCounts.workEli })
          .from(caseLawStatuteCitationCounts)
          .where(
            and(
              eq(caseLawStatuteCitationCounts.sourceId, sourceId),
              eq(caseLawStatuteCitationCounts.workEli, "/ukpga/2010/1"),
            ),
          ),
      ).toEqual([]);
      const removedDecision = (
        await db
          .select({
            analysis: caseLawDecisions.analysis,
            metadata: caseLawDecisions.metadata,
            sourceHash: caseLawDecisions.sourceHash,
            sourceRaw: caseLawDecisions.sourceRaw,
            sourceRawS3Key: caseLawDecisions.sourceRawS3Key,
          })
          .from(caseLawDecisions)
          .where(eq(caseLawDecisions.id, decisionId))
      ).at(0);
      expect(removedDecision).toEqual({
        analysis: null,
        metadata: {},
        sourceHash: "a".repeat(64),
        sourceRaw: null,
        sourceRawS3Key: null,
      });
      expect(
        (
          await db
            .select({
              textS3Key: caseLawDecisions.textS3Key,
              normalizedS3Key: caseLawDecisions.normalizedS3Key,
              astS3Key: caseLawDecisions.astS3Key,
            })
            .from(caseLawDecisions)
            .where(eq(caseLawDecisions.id, decisionId))
        ).at(0),
      ).toEqual({ textS3Key: null, normalizedS3Key: null, astS3Key: null });
      expect(
        await db
          .select({
            decisionId: caseLawDecisionSourceIdentities.decisionId,
            key: caseLawDecisionSourceIdentities.sourceRawS3Key,
          })
          .from(caseLawDecisionSourceIdentities)
          .where(eq(caseLawDecisionSourceIdentities.decisionId, decisionId)),
      ).toEqual([
        { decisionId, key: null },
        { decisionId, key: null },
      ]);
      expect(
        await db
          .select({ decisionId: caseLawDecisionSupplements.decisionId })
          .from(caseLawDecisionSupplements)
          .where(eq(caseLawDecisionSupplements.decisionId, decisionId)),
      ).toEqual([]);
      expect(
        await db
          .select({ decisionId: caseLawSearchDocuments.decisionId })
          .from(caseLawSearchDocuments)
          .where(eq(caseLawSearchDocuments.decisionId, decisionId)),
      ).toEqual([]);
      expect(
        await db
          .select({
            decisionId: caseLawSearchDocumentPreviewPassages.decisionId,
          })
          .from(caseLawSearchDocumentPreviewPassages)
          .where(
            eq(caseLawSearchDocumentPreviewPassages.decisionId, decisionId),
          ),
      ).toEqual([]);
      expect(
        await db
          .select({ sourceId: caseLawPopulationCountsLive.sourceId })
          .from(caseLawPopulationCountsLive)
          .where(eq(caseLawPopulationCountsLive.sourceId, sourceId)),
      ).toEqual([]);
      expect(
        await db
          .select({ sourceId: caseLawSourceArrivals.sourceId })
          .from(caseLawSourceArrivals)
          .where(eq(caseLawSourceArrivals.sourceId, sourceId)),
      ).toEqual([]);
      expect(
        await db
          .select({ country: caseLawSitemapShardCounts.country })
          .from(caseLawSitemapShardCounts)
          .where(eq(caseLawSitemapShardCounts.country, "GBR")),
      ).toEqual([]);
      expect(
        await db
          .select({ country: caseLawSitemapShards.country })
          .from(caseLawSitemapShards)
          .where(eq(caseLawSitemapShards.country, "GBR")),
      ).toEqual([]);
      expect(await db.select().from(caseLawCoverageSummaries)).toEqual([]);
      expect(
        await db
          .select({
            storedTotal: caseLawSources.storedTotal,
            storedTotalAsOf: caseLawSources.storedTotalAsOf,
            storedTotalNextRefreshAt: caseLawSources.storedTotalNextRefreshAt,
          })
          .from(caseLawSources)
          .where(eq(caseLawSources.id, sourceId)),
      ).toMatchObject([{ storedTotal: null, storedTotalAsOf: null }]);
      expect(
        await db
          .select({ removalCheckpoint: caseLawSources.removalCheckpoint })
          .from(caseLawSources)
          .where(eq(caseLawSources.id, sourceId)),
      ).toMatchObject([{ removalCheckpoint: { status: "waiting" } }]);
    });

    test("a refused probe advances discovery and parks a retryable observation", async () => {
      const id = createSafeId<"caseLawDecision">();
      const isolatedSourceId = createSafeId<"caseLawSource">();
      await db.insert(caseLawSources).values(
        caseLawSourceRow({
          id: isolatedSourceId,
          adapterKey: `removal-refused-${isolatedSourceId}`,
          name: "Refused removal source",
          config: enabledRemovalConfig,
          removalCheckpoint: { status: "running", cursor: null, ceiling: id },
        }),
      );
      await db.insert(caseLawDecisions).values({
        id,
        sourceId: isolatedSourceId,
        sourceDocumentId: "uksc/2024/900003",
        caseNumber: "[2024] UKSC 900003",
        country: "GBR",
        court: "UKSC",
        language: "en",
        fulltext: "still present",
      });

      const outcome = await reconcilePublisherRemovals({
        publisherGate: getPublisherRequestGate(),
        scopedDb,
        sourceId: isolatedSourceId,
        signal: AbortSignal.timeout(10_000),
        now: () => cycleNow,
        probe: publisherRemovalProbe(async () => ({
          type: "refused",
          status: 403,
          scope: "document",
          cause: { kind: "http-status", retryAfter: null },
        })),
      });

      expect(outcome.unwrap()).toMatchObject({
        type: "complete",
        checked: 1,
        retried: 0,
      });
      const retryAt = new Date(cycleNow.getTime() + 60_000);
      const transient = await reconcilePublisherRemovals({
        publisherGate: getPublisherRequestGate(),
        scopedDb,
        sourceId: isolatedSourceId,
        signal: AbortSignal.timeout(10_000),
        now: () => retryAt,
        probe: publisherRemovalProbe(async () => ({
          type: "unavailable",
          cause: { kind: "thrown", error: "publisher timed out" },
        })),
      });
      expect(transient.unwrap()).toMatchObject({
        type: "not-due",
        checked: 0,
        retried: 1,
      });
      expect(
        (
          await db
            .select({
              redactedAt: caseLawDecisions.redactedAt,
              fulltext: caseLawDecisions.fulltext,
            })
            .from(caseLawDecisions)
            .where(eq(caseLawDecisions.id, id))
        ).at(0),
      ).toEqual({ redactedAt: null, fulltext: "still present" });
      expect(
        (
          await db
            .select({ removalCheckpoint: caseLawSources.removalCheckpoint })
            .from(caseLawSources)
            .where(eq(caseLawSources.id, isolatedSourceId))
        ).at(0)?.removalCheckpoint,
      ).toMatchObject({ status: "waiting" });
      expect(
        await db
          .select({
            kind: caseLawRemovalReconciliationItems.kind,
            payload: caseLawRemovalReconciliationItems.payload,
          })
          .from(caseLawRemovalReconciliationItems)
          .where(
            and(
              eq(caseLawRemovalReconciliationItems.sourceId, isolatedSourceId),
              eq(caseLawRemovalReconciliationItems.decisionId, id),
            ),
          ),
      ).toMatchObject([
        {
          kind: "removal-pending",
          payload: {
            type: "pending",
            operation: "probe",
            decisionId: id,
            reason: "publisher-unavailable",
          },
        },
      ]);
      await db
        .delete(caseLawSources)
        .where(eq(caseLawSources.id, isolatedSourceId));
    });

    test("a source its publisher refused is not probed until the stored hold ends", async () => {
      const id = createSafeId<"caseLawDecision">();
      const heldSourceId = createSafeId<"caseLawSource">();
      const removalCheckpoint = {
        status: "running",
        cursor: null,
        ceiling: id,
      } as const;
      await db.insert(caseLawSources).values(
        caseLawSourceRow({
          id: heldSourceId,
          adapterKey: `removal-held-${heldSourceId}`,
          name: "Held removal source",
          config: enabledRemovalConfig,
          removalCheckpoint,
        }),
      );
      const resumeAt = new Date(
        (await readDatabaseNowMs({ db, sourceId: heldSourceId })) + 3_600_000,
      );
      await db
        .update(caseLawSources)
        .set({
          config: {
            ...enabledRemovalConfig,
            [PUBLISHER_REFUSAL_UNTIL]: resumeAt.getTime(),
          },
        })
        .where(eq(caseLawSources.id, heldSourceId));
      await db.insert(caseLawDecisions).values({
        id,
        sourceId: heldSourceId,
        sourceDocumentId: "uksc/2024/900004",
        caseNumber: "[2024] UKSC 900004",
        country: "GBR",
        court: "UKSC",
        language: "en",
        fulltext: "still present",
      });
      let probes = 0;
      const sweep = async (at: Date) =>
        (
          await reconcilePublisherRemovals({
            publisherGate: getPublisherRequestGate(),
            scopedDb,
            sourceId: heldSourceId,
            signal: AbortSignal.timeout(10_000),
            now: () => at,
            probe: publisherRemovalProbe(async () => {
              probes += 1;
              return { type: "present", value: null };
            }),
          })
        ).unwrap();

      // The database ends the hold, whatever this worker's clock says.
      for (const at of [cycleNow, new Date(resumeAt.getTime() + 60_000)]) {
        expect(await sweep(at)).toEqual({
          type: "paused",
          checked: 0,
          retried: 0,
          resumeAt,
          nextRetryAt: resumeAt,
        });
      }
      expect(probes).toBe(0);
      expect(
        (
          await db
            .select({ removalCheckpoint: caseLawSources.removalCheckpoint })
            .from(caseLawSources)
            .where(eq(caseLawSources.id, heldSourceId))
        ).at(0)?.removalCheckpoint,
      ).toEqual(removalCheckpoint);

      await elapsePublisherHold({ db, sourceId: heldSourceId });
      expect(await sweep(cycleNow)).toMatchObject({
        type: "complete",
        checked: 1,
      });
      expect(probes).toBe(1);
      await db
        .delete(caseLawSources)
        .where(eq(caseLawSources.id, heldSourceId));
    });

    test.each(["discovery", "retry"] as const)(
      "a refusal met by the %s lane holds the source for every loop",
      async (lane) => {
        const refusedSourceId = createSafeId<"caseLawSource">();
        const ids = [
          createSafeId<"caseLawDecision">(),
          createSafeId<"caseLawDecision">(),
        ].toSorted();
        const [first, second] = ids;
        if (first === undefined || second === undefined) {
          panic("Refusal fixture needs two decisions");
        }
        await db.insert(caseLawSources).values(
          caseLawSourceRow({
            id: refusedSourceId,
            adapterKey: `removal-refused-${refusedSourceId}`,
            name: "Refused removal source",
            config: enabledRemovalConfig,
            removalCheckpoint: {
              status: "running",
              cursor: null,
              ceiling: second,
            },
          }),
        );
        await db.insert(caseLawDecisions).values(
          ids.map((id, index) => ({
            id,
            sourceId: refusedSourceId,
            sourceDocumentId: `uksc/2024/90001${index}`,
            caseNumber: `[2024] UKSC 90001${index}`,
            country: "GBR",
            court: "UKSC",
            language: "en",
            fulltext: "still present",
          })),
        );
        if (lane === "retry") {
          await db.insert(caseLawRemovalReconciliationItems).values({
            sourceId: refusedSourceId,
            decisionId: first,
            kind: REMOVAL_RETRY_KIND.PENDING,
            payload: {
              type: "pending",
              operation: "probe",
              decisionId: first,
              reason: "publisher-unavailable",
            },
            attempts: 1,
            nextAttemptAt: cycleNow,
            lastAttemptAt: cycleNow,
            lastError: "publisher-unavailable",
          });
        }
        let probes = 0;
        let refusing = true;
        const sweep = async (at: Date) =>
          (
            await reconcilePublisherRemovals({
              publisherGate: getPublisherRequestGate(),
              scopedDb,
              sourceId: refusedSourceId,
              signal: AbortSignal.timeout(10_000),
              now: () => at,
              probe: publisherRemovalProbe(async () => {
                probes += 1;
                if (!refusing) {
                  return { type: "present", value: null };
                }
                const refused = await readPublisherFixture({
                  adapterKey: ADAPTER_KEYS.UK_FCL,
                  status: 403,
                });
                return refused.type === "refused"
                  ? refused
                  : panic("Expected a refused probe");
              }),
            })
          ).unwrap();
        const held = { db, sourceId: refusedSourceId };
        const refusedFrom = await readDatabaseNowMs(held);
        const refused = await sweep(cycleNow);
        const refusedTo = await readDatabaseNowMs(held);
        const untilMs =
          (await readStoredPublisherHold(held)) ?? panic("Expected a hold");
        expect(untilMs).toBeGreaterThanOrEqual(
          refusedFrom + PUBLISHER_REFUSAL_BASE_HOLD_MS,
        );
        expect(untilMs).toBeLessThanOrEqual(
          refusedTo + PUBLISHER_REFUSAL_BASE_HOLD_MS,
        );
        const resumeAt = new Date(untilMs);
        expect(refused).toEqual(
          expect.objectContaining({ type: "paused", resumeAt }),
        );
        expect(probes).toBe(1);

        refusing = false;
        for (const at of [cycleNow, new Date(untilMs + 60_000)]) {
          expect(await sweep(at)).toEqual(
            expect.objectContaining({
              type: "paused",
              checked: 0,
              retried: 0,
              resumeAt,
            }),
          );
        }
        expect(probes).toBe(1);

        await elapsePublisherHold(held);
        await sweep(new Date(cycleNow.getTime() + 3_600_000));
        expect(probes).toBeGreaterThan(1);
        await db
          .delete(caseLawSources)
          .where(eq(caseLawSources.id, refusedSourceId));
      },
    );

    test("removal reads a permanent pause and its sibling's shared deadline", async () => {
      const priorOwner = (
        await db
          .select()
          .from(caseLawSources)
          .where(eq(caseLawSources.adapterKey, ADAPTER_KEYS.AT_COURTS))
          .limit(1)
      ).at(0);
      const priorSibling = (
        await db
          .select()
          .from(caseLawSources)
          .where(eq(caseLawSources.adapterKey, ADAPTER_KEYS.AT_VWGH))
          .limit(1)
      ).at(0);
      const owner = priorOwner?.id ?? createSafeId<"caseLawSource">();
      const sibling = priorSibling?.id ?? createSafeId<"caseLawSource">();
      const id = createSafeId<"caseLawDecision">();
      if (priorOwner === undefined) {
        await db.insert(caseLawSources).values(
          caseLawSourceRow({
            id: owner,
            adapterKey: ADAPTER_KEYS.AT_COURTS,
            name: "Rulings",
            config: enabledRemovalConfig,
            removalCheckpoint: { status: "running", cursor: null, ceiling: id },
          }),
        );
      } else {
        await db
          .update(caseLawSources)
          .set({
            config: enabledRemovalConfig,
            removalCheckpoint: { status: "running", cursor: null, ceiling: id },
          })
          .where(eq(caseLawSources.id, owner));
      }
      if (priorSibling === undefined) {
        await db.insert(caseLawSources).values(
          caseLawSourceRow({
            id: sibling,
            adapterKey: ADAPTER_KEYS.AT_VWGH,
            name: "Administrative rulings",
            config: enabledRemovalConfig,
          }),
        );
      } else {
        await db
          .update(caseLawSources)
          .set({
            config: enabledRemovalConfig,
            removalCheckpoint: null,
          })
          .where(eq(caseLawSources.id, sibling));
      }
      await db.insert(caseLawDecisions).values({
        id,
        sourceId: owner,
        sourceDocumentId: "JWR_2024000024",
        caseNumber: "Ra 2024/01/0024",
        country: "AUT",
        court: "VwGH",
        language: "deu",
        fulltext: "Der Antrag wird abgewiesen.",
      });
      const refusal = await readPublisherFixture({
        adapterKey: ADAPTER_KEYS.AT_COURTS,
        status: 403,
      });
      if (refusal.type !== "refused") {
        panic("Expected a refused probe");
      }
      let probes = 0;
      const sweep = async (target: typeof owner) =>
        (
          await reconcilePublisherRemovals({
            publisherGate: getPublisherRequestGate(),
            scopedDb,
            sourceId: target,
            signal: AbortSignal.timeout(10_000),
            now: () => cycleNow,
            probe: publisherRemovalProbe(async () => {
              probes++;
              // The crawl reaches capacity while the removal request is in flight.
              await extendPublisherRefusalHold({
                error: refusal,
                source: { id: owner, adapterKey: ADAPTER_KEYS.AT_COURTS },
                documents: Object.fromEntries(
                  Array.from({ length: MAX_REFUSED_DOCUMENTS }, (_, i) => [
                    String(i).padStart(32, "0"),
                    403,
                  ]),
                ),
                minimumHoldMs: undefined,
                scopedDb,
              });
              return refusal;
            }),
          })
        ).unwrap();
      try {
        expect((await sweep(owner)).type).toBe("paused");
        for (const target of [owner, sibling]) {
          // db-await-in-loop: the second sweep reads the pause of the first
          const outcome = await sweep(target);
          if (outcome.type !== "paused") {
            panic(`Expected a paused sweep, got ${outcome.type}`);
          }
          expect(outcome.resumeAt.toISOString()).toBe(
            "9999-12-31T23:59:59.999Z",
          );
        }
        expect(probes).toBe(1);
      } finally {
        await db.delete(caseLawDecisions).where(eq(caseLawDecisions.id, id));
        if (priorOwner === undefined) {
          await db.delete(caseLawSources).where(eq(caseLawSources.id, owner));
        } else {
          await db
            .update(caseLawSources)
            .set({
              config: priorOwner.config,
              removalCheckpoint: priorOwner.removalCheckpoint,
            })
            .where(eq(caseLawSources.id, owner));
        }
        if (priorSibling === undefined) {
          await db.delete(caseLawSources).where(eq(caseLawSources.id, sibling));
        } else {
          await db
            .update(caseLawSources)
            .set({
              config: priorSibling.config,
              removalCheckpoint: priorSibling.removalCheckpoint,
            })
            .where(eq(caseLawSources.id, sibling));
        }
      }
    });

    test("a missing removal configuration disables the probe", async () => {
      const disabledSourceId = createSafeId<"caseLawSource">();
      await db.insert(caseLawSources).values(
        caseLawSourceRow({
          id: disabledSourceId,
          adapterKey: `removal-disabled-${disabledSourceId}`,
          name: "Disabled removal source",
          config: {},
        }),
      );
      let probes = 0;

      const outcome = await reconcilePublisherRemovals({
        publisherGate: getPublisherRequestGate(),
        scopedDb,
        sourceId: disabledSourceId,
        signal: AbortSignal.timeout(10_000),
        probe: publisherRemovalProbe(async () => {
          probes++;
          return { type: "absent", evidence: "publisher-typed-absence" };
        }),
      });

      expect(outcome.unwrap()).toMatchObject({
        type: "disabled",
        checked: 0,
        retried: 0,
      });
      expect(probes).toBe(0);
      await db
        .delete(caseLawSources)
        .where(eq(caseLawSources.id, disabledSourceId));
    });

    test("an ISIR feed strike-off erases past decisions, their mirror, and their packed text", async () => {
      const registerSource = createSafeId<"caseLawSource">();
      const otherSource = createSafeId<"caseLawSource">();
      const older = createSafeId<"caseLawDecision">();
      const later = createSafeId<"caseLawDecision">();
      const mirror = createSafeId<"caseLawDecision">();
      const anotherCourt = createSafeId<"caseLawDecision">();
      const host = createSafeId<"caseLawDecision">();
      const retiredIsir = createSafeId<"caseLawDecision">();
      const currentRawKey = rawDocumentPayloadKey(
        {
          family: RAW_SOURCE_FAMILY.CASE_LAW,
          sourceId: otherSource,
          documentId: host,
        },
        "e".repeat(64),
      );
      const ids = [older, later, mirror, anotherCourt, host, retiredIsir];
      const sources = [registerSource, otherSource];
      const location = formatCorpusLocation({
        type: "packed",
        packKey: `legal-corpus/packs/jurisdiction=CZE/${older}.stlpack`,
        offset: 0,
        length: 16,
        sha256: "e".repeat(64),
      });
      const detachedRawAddress = formatCorpusLocation({
        type: "packed",
        packKey: `legal-corpus/packs/jurisdiction=CZE/${retiredIsir}.stlpack`,
        offset: 0,
        length: 24,
        sha256: "f".repeat(64),
      });
      const proceedingMetadata = (courtCode: string) => ({
        courtCode,
        fileMark: "INS 25896/2020",
      });
      const metadata = (courtCode: string) => ({
        [CZ_ISIR_METADATA_KEY]: proceedingMetadata(courtCode),
      });
      cleanUp(async () => {
        await db
          .delete(caseLawCorpusTombstones)
          .where(eq(caseLawCorpusTombstones.location, detachedRawAddress));
        await scopedDb(async (tx) => {
          await tx
            .delete(caseLawIsirAttachmentRaw)
            .where(eq(caseLawIsirAttachmentRaw.sourceId, registerSource));
        });
        await db
          .delete(caseLawDecisionAliases)
          .where(
            inArray(caseLawDecisionAliases.retiredDecisionId, [
              mirror,
              retiredIsir,
            ]),
          );
        await db
          .delete(caseLawDecisions)
          .where(inArray(caseLawDecisions.id, ids));
        await db
          .delete(caseLawSources)
          .where(inArray(caseLawSources.id, sources));
      });
      await db.insert(caseLawSources).values([
        caseLawSourceRow({
          id: registerSource,
          adapterKey: ADAPTER_KEYS.CZ_ISIR,
        }),
        caseLawSourceRow({
          id: otherSource,
          adapterKey: `isir-host-fixture-${otherSource}`,
        }),
      ]);
      const row = {
        caseNumber: "74 INS 25896/2020",
        court: "Krajský soud v Ústí nad Labem",
        country: "CZE",
        language: "cs",
        fulltext: "fixture decision",
      };
      await db.insert(caseLawDecisions).values([
        {
          ...row,
          id: older,
          sourceId: registerSource,
          sourceDocumentId: "901",
          metadata: metadata("KSSCEUL"),
          astS3Key: location,
        },
        {
          ...row,
          id: later,
          sourceId: registerSource,
          sourceDocumentId: "902",
          metadata: metadata("KSSCEUL"),
        },
        { ...row, id: mirror, sourceId: otherSource, sourceDocumentId: "903" },
        {
          ...row,
          id: anotherCourt,
          sourceId: registerSource,
          sourceDocumentId: "904",
          metadata: metadata("MSPHAAB"),
        },
        { ...row, id: host, sourceId: otherSource, sourceDocumentId: "905" },
        {
          ...row,
          id: retiredIsir,
          sourceId: registerSource,
          sourceDocumentId: "907",
          metadata: metadata("KSSCEUL"),
        },
      ]);
      // The alias trigger requires the retired publisher's identity to have
      // moved to the canonical row before the alias is registered.
      await db.insert(caseLawDecisionSourceIdentities).values([
        { decisionId: older, sourceId: otherSource, sourceDocumentId: "903" },
        { decisionId: host, sourceId: otherSource, sourceDocumentId: "905" },
        { decisionId: host, sourceId: registerSource, sourceDocumentId: "907" },
        {
          decisionId: host,
          sourceId: registerSource,
          sourceDocumentId: "alternate-907",
          sourceRawS3Key: detachedRawAddress,
        },
      ]);
      await db.insert(caseLawDecisionAliases).values([
        {
          retiredDecisionId: mirror,
          canonicalDecisionId: older,
          pairKind: CASE_LAW_DECISION_ALIAS_PAIR_KIND.republished,
        },
        {
          retiredDecisionId: retiredIsir,
          canonicalDecisionId: host,
          pairKind: CASE_LAW_DECISION_ALIAS_PAIR_KIND.republished,
        },
      ]);
      await db.insert(caseLawDecisionAliasMovedIdentities).values({
        retiredDecisionId: retiredIsir,
        sourceId: registerSource,
        sourceDocumentId: "alternate-907",
      });
      expect(
        executedRows(
          await db.execute(sql`
        SELECT has_table_privilege('stella_ingestion', 'public.case_law_decision_aliases', 'DELETE') AS direct_delete,
          has_function_privilege('stella_ingestion', 'public.withdraw_isir_retired_alias(uuid, uuid)', 'EXECUTE') AS ingestion_execute,
          has_function_privilege('stella', 'public.withdraw_isir_retired_alias(uuid, uuid)', 'EXECUTE') AS request_execute
      `),
        ),
      ).toEqual([
        {
          direct_delete: false,
          ingestion_execute: true,
          request_execute: false,
        },
      ]);
      expect(
        await scopedDb(async (tx) =>
          executedRows(
            await tx.execute(sql`
        SELECT * FROM public.withdraw_isir_retired_alias(${retiredIsir}::uuid, ${host}::uuid)
      `),
          ),
        ),
      ).toEqual([]);
      await db.insert(caseLawHeldDecisionAttachments).values({
        sourceId: registerSource,
        sourceDocumentId: "906",
        matchBasis: "court-docket-date",
        hostDecisionId: host,
        metadata: proceedingMetadata("KSSCEUL"),
        sourceHash: "e".repeat(64),
        sourceRawS3Key: currentRawKey,
        documentPart: { extent: "complete", keywords: [], legalSentence: null },
        matchEvidence: {
          status: "matched",
          basis: "court-docket-date",
          ecliDiscrepancy: null,
        },
        documentBodyS3Key: `case-law/raw/${host}/906-body`,
        documentBodySha256: "f".repeat(64),
        observedAt: cycleNow,
        observationOrder: 1n,
      });
      const deletedAttachmentObjects: string[] = [];
      let attachmentDeleteFailed = false;
      let legacyRawPending = true;
      let rawAddressesAtDetachedSweep: string[] | undefined;
      const removeIsirDecision: typeof removePublisherDecision = async (
        options,
      ) =>
        await removePublisherDecision({
          ...options,
          redact: async (redactOptions) =>
            await redactCaseLawDecisionWithSupplementHolders({
              ...redactOptions,
              redactDecision: async (decisionOptions) =>
                await redactCaseLawDecision({
                  ...decisionOptions,
                  deleteCorpus: async (keys, deleteOptions) =>
                    await deleteCorpusDocument(keys, {
                      ...deleteOptions,
                      deleteObject: async () => await Promise.resolve(),
                    }),
                  sweepRaw: async ({ decisionId: swept }) => {
                    if (swept === retiredIsir) {
                      const denied = await db
                        .select({ location: caseLawCorpusTombstones.location })
                        .from(caseLawCorpusTombstones)
                        .where(
                          eq(caseLawCorpusTombstones.decisionId, retiredIsir),
                        );
                      rawAddressesAtDetachedSweep = denied.map(
                        ({ location: deniedLocation }) => deniedLocation,
                      );
                    }
                    return {
                      type: "swept",
                      legacy:
                        swept === mirror && legacyRawPending
                          ? "pending"
                          : "none",
                    };
                  },
                }),
            }),
        });
      const historicalFeed = (
        await Bun.file(
          new URL(
            "adapters/__fixtures__/cz-isir-feed-page.xml",
            import.meta.url,
          ),
        ).text()
      ).replace(/<data><id>81530365<\/id>.*?<\/data>/su, "");
      const historicalActions =
        readCzIsirActionPage(historicalFeed).unwrap().actions;
      const parkable = historicalActions.find(({ id }) => id === 81_530_300);
      const unrelated = historicalActions.find(({ id }) => id === 65_000_689);
      if (parkable === undefined || unrelated === undefined) {
        throw new Error("Recorded ISIR actions are missing");
      }
      const parkedEvidenceIds = async () =>
        (
          await db
            .select({ id: caseLawIngestionFailureEvidence.sourceDocumentId })
            .from(caseLawIngestionFailureEvidence)
            .where(eq(caseLawIngestionFailureEvidence.sourceId, registerSource))
            .orderBy(caseLawIngestionFailureEvidence.sourceDocumentId)
        ).map(({ id }) => id);
      await scopedDb(async (tx) => {
        const diagnostics = {
          sourceId: registerSource,
          observation: { order: 1n, observedAt: cycleNow },
          errorType: INGESTION_PARK_KIND.UNREAD_DETAIL,
          errorMessage: "Listed decision detail is unread",
        };
        (
          await parkIngestionFailureTx(tx, {
            ...diagnostics,
            input: czIsirListingOnlyDecision(parkable, "81534000"),
          })
        ).unwrap();
        (
          await parkIngestionFailureTx(tx, {
            ...diagnostics,
            input: czIsirListingOnlyDecision(unrelated, "65350048"),
          })
        ).unwrap();
      });
      expect(await parkedEvidenceIds()).toEqual(["65350048", "81534000"]);
      const requests: string[] = [];
      expect(
        await withCaseLawSourceIngestionLease(
          { scopedDb, sourceId: registerSource },
          async (lease) => {
            const checkPublisherProceedings = czIsirProceedingRemoval({
              scopedDb,
              sourceId: registerSource,
              leaseToken: lease.leaseToken,
              beforeRemoval: lease.beforeDatabaseMark,
              removeDecision: removeIsirDecision,
              deleteRaw: async (key) => {
                if (!attachmentDeleteFailed) {
                  attachmentDeleteFailed = true;
                  await Promise.reject(
                    new Error("fixture attachment erasure failure"),
                  );
                }
                deletedAttachmentObjects.push(key);
                await Promise.resolve();
              },
            });
            await withTestFetch(
              await czIsirTransport({}, requests),
              async () => {
                expect(
                  await rejectionOf(
                    czIsirAdapter.reconciliation.listSlicePage({
                      slice: "00815",
                      page: 30,
                      checkPublisherProceedings,
                    }),
                  ),
                ).toMatchObject({
                  message: "fixture attachment erasure failure",
                });
                expect(
                  await scopedDb(
                    async (tx) =>
                      await tx
                        .select({
                          key: caseLawHeldDecisionAttachments.sourceRawS3Key,
                        })
                        .from(caseLawHeldDecisionAttachments)
                        .where(
                          eq(
                            caseLawHeldDecisionAttachments.sourceId,
                            registerSource,
                          ),
                        ),
                  ),
                ).toEqual([{ key: currentRawKey }]);
                await czIsirAdapter.reconciliation.listSlicePage({
                  slice: "00815",
                  page: 30,
                  checkPublisherProceedings,
                });
                await czIsirAdapter.reconciliation.listSlicePage({
                  slice: "00815",
                  page: 30,
                  checkPublisherProceedings,
                });
              },
            );
            await withTestFetch(
              await czIsirTransport({}, requests, historicalFeed),
              async () => {
                const unfiltered =
                  await czIsirAdapter.reconciliation.listSlicePage({
                    slice: "00815",
                    page: 30,
                  });
                expect(
                  unfiltered.items.map(({ identity }) => identity),
                ).toEqual([
                  { type: "document", sourceDocumentId: "65350048" },
                  { type: "document", sourceDocumentId: "81161847" },
                  { type: "document", sourceDocumentId: "81534000" },
                ]);
                const filtered =
                  await czIsirAdapter.reconciliation.listSlicePage({
                    slice: "00815",
                    page: 30,
                    checkPublisherProceedings,
                  });
                expect(filtered.items.map(({ identity }) => identity)).toEqual([
                  { type: "document", sourceDocumentId: "65350048" },
                  { type: "document", sourceDocumentId: "81161847" },
                ]);
              },
            );
            return true;
          },
        ),
      ).toBe(true);
      expect(requests.map((request) => request.split(" ").at(0))).toEqual([
        "POST",
        "POST",
        "POST",
        "POST",
        "POST",
      ]);
      expect(
        await scopedDb(
          async (tx) =>
            await tx
              .select({
                fileMark: caseLawIsirStruckOffProceedings.fileMark,
                courtCode: caseLawIsirStruckOffProceedings.courtCode,
                actionId: caseLawIsirStruckOffProceedings.actionId,
              })
              .from(caseLawIsirStruckOffProceedings)
              .where(
                eq(caseLawIsirStruckOffProceedings.sourceId, registerSource),
              ),
        ),
      ).toEqual([
        {
          fileMark: "INS 25896/2020",
          courtCode: "KSSCEUL",
          actionId: 81_530_365,
        },
      ]);
      const state = await db
        .select({
          id: caseLawDecisions.id,
          fulltext: caseLawDecisions.fulltext,
          redactedAt: caseLawDecisions.redactedAt,
        })
        .from(caseLawDecisions)
        .where(inArray(caseLawDecisions.id, ids));
      expect(
        new Set(
          state
            .filter(({ redactedAt }) => redactedAt !== null)
            .map(({ id }) => id),
        ),
      ).toEqual(new Set([older, later, mirror, retiredIsir]));
      expect(
        new Set(
          state
            .filter(({ fulltext }) => fulltext === "fixture decision")
            .map(({ id }) => id),
        ),
      ).toEqual(new Set([anotherCourt, host]));
      expect(
        await db
          .select()
          .from(caseLawDecisionAliases)
          .where(eq(caseLawDecisionAliases.retiredDecisionId, retiredIsir)),
      ).toEqual([]);
      expect(
        await db
          .select({
            sourceDocumentId: caseLawDecisionSourceIdentities.sourceDocumentId,
          })
          .from(caseLawDecisionSourceIdentities)
          .where(eq(caseLawDecisionSourceIdentities.decisionId, host)),
      ).toEqual([{ sourceDocumentId: "905" }]);
      expect(rawAddressesAtDetachedSweep).toEqual([detachedRawAddress]);
      expect(
        await db
          .select({ location: caseLawCorpusTombstones.location })
          .from(caseLawCorpusTombstones)
          .where(eq(caseLawCorpusTombstones.decisionId, older)),
      ).toEqual([{ location }]);
      expect(
        await db
          .select({
            documentId: caseLawHeldDecisionAttachments.sourceDocumentId,
          })
          .from(caseLawHeldDecisionAttachments)
          .where(eq(caseLawHeldDecisionAttachments.sourceId, registerSource)),
      ).toEqual([]);
      expect(deletedAttachmentObjects).toEqual([
        `case-law/raw/${host}/906-body`,
      ]);
      await scopedDb(async (tx) => {
        await tx
          .update(caseLawIsirAttachmentRaw)
          .set({ settleAfter: cycleNow, nextAttemptAt: cycleNow })
          .where(eq(caseLawIsirAttachmentRaw.rawKey, currentRawKey));
      });
      expect(
        await sweepIsirAttachmentRaw({
          scopedDb,
          signal: new AbortController().signal,
          deleteRaw: async (key) => {
            deletedAttachmentObjects.push(key);
            await Promise.resolve();
          },
        }),
      ).toEqual({ claimed: 1, swept: 1 });
      expect(deletedAttachmentObjects).toEqual([
        `case-law/raw/${host}/906-body`,
        currentRawKey,
      ]);
      expect(await parkedEvidenceIds()).toEqual(["65350048"]);

      const erasureClaims = async () =>
        await db
          .select({ payload: caseLawRemovalReconciliationItems.payload })
          .from(caseLawRemovalReconciliationItems)
          .where(
            eq(caseLawRemovalReconciliationItems.sourceId, registerSource),
          );
      expect(await erasureClaims()).toEqual([
        {
          payload: expect.objectContaining({
            type: "pending",
            operation: "erase",
            claim: "accepted",
            decisionId: older,
          }),
        },
      ]);
      legacyRawPending = false;
      let probes = 0;
      const recovered = await reconcilePublisherRemovals({
        publisherGate: getPublisherRequestGate(),
        scopedDb,
        sourceId: registerSource,
        signal: AbortSignal.timeout(10_000),
        mode: "claimed-erasures",
        remove: removeIsirDecision,
        probe: publisherRemovalProbe(async () => {
          probes++;
          return { type: "absent", evidence: "publisher-typed-absence" };
        }),
      });
      expect(recovered.unwrap()).toMatchObject({
        type: "complete",
        retried: 1,
      });
      expect(probes).toBe(0);
      expect(await erasureClaims()).toEqual([]);
    });

    test("a record attached to another source's decision leaves its host once its publisher removes it", async () => {
      const registerSourceId = createSafeId<"caseLawSource">();
      const hostSourceId = createSafeId<"caseLawSource">();
      const hostId = createSafeId<"caseLawDecision">();
      await db.insert(caseLawSources).values([
        caseLawSourceRow({
          id: registerSourceId,
          adapterKey: `removal-attached-${registerSourceId}`,
          name: "Attached record source",
          config: enabledRemovalConfig,
        }),
        caseLawSourceRow({
          id: hostSourceId,
          adapterKey: `removal-host-${hostSourceId}`,
          name: "Host source",
          config: {},
        }),
      ]);
      await db.insert(caseLawDecisions).values({
        id: hostId,
        sourceId: hostSourceId,
        sourceDocumentId: `host-${hostId}`,
        caseNumber: "3 VSPH 1361/2023",
        country: "CZE",
        court: "Vrchní soud v Praze",
        language: "cs",
        fulltext: "host decision",
      });
      const declared = ["R 12/2024", "R 13/2024"].map((value) => ({
        type: DECISION_IDENTIFIER_TYPES.REPORTER_CITATION,
        value,
        normalizedValue: value.toLocaleLowerCase("cs"),
      }));
      await db.insert(caseLawDecisionIdentifiers).values(
        declared.map((identifier) => ({
          decisionId: hostId,
          ...identifier,
          declaredAt: cycleNow,
          independentClaims: [],
        })),
      );
      const attachment = (
        sourceDocumentId: string,
        identifiers: typeof declared,
      ) => ({
        sourceId: registerSourceId,
        sourceDocumentId,
        matchBasis: "court-docket-date" as const,
        hostDecisionId: hostId,
        metadata: {},
        declaredIdentifiers: identifiers,
        sourceHash: "e".repeat(64),
        sourceRawS3Key: `case-law/raw/${hostId}/${sourceDocumentId}`,
        observedAt: cycleNow,
        observationOrder: 1n,
      });
      await db
        .insert(caseLawHeldDecisionAttachments)
        .values([
          attachment("65350048", declared.slice(0, 1)),
          attachment("65350049", declared.slice(1)),
        ]);
      const outcome = await reconcilePublisherRemovals({
        publisherGate: getPublisherRequestGate(),
        scopedDb,
        sourceId: registerSourceId,
        signal: AbortSignal.timeout(10_000),
        now: () => cycleNow,
        probe: publisherRemovalProbe(async (identity) =>
          identity === "65350048"
            ? { type: "absent", evidence: "http-404" }
            : { type: "present", value: null },
        ),
      });
      expect(outcome.unwrap()).toMatchObject({ type: "complete", checked: 2 });
      const left = await db
        .select({
          sourceDocumentId: caseLawHeldDecisionAttachments.sourceDocumentId,
        })
        .from(caseLawHeldDecisionAttachments)
        .where(eq(caseLawHeldDecisionAttachments.sourceId, registerSourceId));
      expect(left).toEqual([{ sourceDocumentId: "65350049" }]);
      const identifiers = await db
        .select({ value: caseLawDecisionIdentifiers.value })
        .from(caseLawDecisionIdentifiers)
        .where(eq(caseLawDecisionIdentifiers.decisionId, hostId));
      expect(identifiers).toEqual([{ value: "R 13/2024" }]);
      await db
        .delete(caseLawHeldDecisionAttachments)
        .where(eq(caseLawHeldDecisionAttachments.sourceId, registerSourceId));
      await db
        .delete(caseLawDecisionIdentifiers)
        .where(eq(caseLawDecisionIdentifiers.decisionId, hostId));
      await db.delete(caseLawDecisions).where(eq(caseLawDecisions.id, hostId));
      await db
        .delete(caseLawSources)
        .where(
          sql`${caseLawSources.id} IN (${registerSourceId}, ${hostSourceId})`,
        );
    });

    test("a bounded sweep resumes from its durable cursor and waits for the next cycle", async () => {
      const pagedSourceId = createSafeId<"caseLawSource">();
      await db.insert(caseLawSources).values(
        caseLawSourceRow({
          id: pagedSourceId,
          adapterKey: `removal-budget-${pagedSourceId}`,
          name: "Budgeted removal source",
          config: enabledRemovalConfig,
        }),
      );
      const ids = Array.from({ length: 101 }, () =>
        createSafeId<"caseLawDecision">(),
      );
      await db.insert(caseLawDecisions).values(
        ids.map((id, index) => ({
          id,
          sourceId: pagedSourceId,
          sourceDocumentId: `uksc/2024/budget-${index}`,
          caseNumber: `[2024] UKSC budget-${index}`,
          country: "GBR",
          court: "UKSC",
          language: "en",
          fulltext: "still available",
        })),
      );
      const orderedIds = (
        await db
          .select({ id: caseLawDecisions.id })
          .from(caseLawDecisions)
          .where(eq(caseLawDecisions.sourceId, pagedSourceId))
          .orderBy(caseLawDecisions.id)
      ).map(({ id }) => id);
      let probes = 0;
      const run = async (now: Date) =>
        await reconcilePublisherRemovals({
          publisherGate: getPublisherRequestGate(),
          scopedDb,
          sourceId: pagedSourceId,
          // Exercise the request limit across 100 probes. The sweep owns
          // its wall deadline, and this caller never cancels the page.
          signal: new AbortController().signal,
          now: () => now,
          probe: publisherRemovalProbe(async () => {
            probes++;
            return { type: "present", value: null };
          }),
        });

      const firstPage = await run(cycleNow);
      expect(firstPage.unwrap()).toMatchObject({
        type: "budget",
        checked: 100,
      });
      expect(probes).toBe(100);
      expect(
        (
          await db
            .select({ removalCheckpoint: caseLawSources.removalCheckpoint })
            .from(caseLawSources)
            .where(eq(caseLawSources.id, pagedSourceId))
        ).at(0)?.removalCheckpoint,
      ).toMatchObject({
        status: "running",
        cursor: orderedIds.at(99),
        ceiling: orderedIds.at(-1),
      });

      const secondPage = await run(cycleNow);
      expect(secondPage.unwrap()).toMatchObject({
        type: "complete",
        checked: 1,
      });
      expect(probes).toBe(101);
      expect((await run(cycleNow)).unwrap()).toMatchObject({
        type: "not-due",
        checked: 0,
      });
      const nextCycle = await run(
        new Date(cycleNow.getTime() + REMOVAL_SWEEP_INTERVAL_MS + 1),
      );
      expect(nextCycle.unwrap()).toMatchObject({
        type: "budget",
        checked: 100,
      });
      expect(probes).toBe(201);
      await db
        .delete(caseLawSources)
        .where(eq(caseLawSources.id, pagedSourceId));
    });
  });
}
