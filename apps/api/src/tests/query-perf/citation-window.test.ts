import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";

import { DECISION_IDENTIFIER_TYPES } from "@stll/legal-ast/decision-identifier";

import {
  caseLawCitations,
  caseLawDecisions,
  caseLawSources,
} from "@/api/db/schema";
import { CITATION_KIND } from "@/api/handlers/case-law/citation-kind";
import { listCaseFileDocuments } from "@/api/handlers/case-law/decisions/case-file";
import { decisionCitationSummaryQuery } from "@/api/handlers/case-law/decisions/citation-graph";
import { type SafeId, toSafeId } from "@/api/lib/branded-types";
import {
  listIncomingDecisionCitations,
  listOutgoingDecisionCitations,
} from "@/api/lib/case-law/decision-citations";
import { readDecisionReviewsWithin } from "@/api/lib/case-law/decision-reviews";
import {
  ownTextScope,
  readDecisionWork,
} from "@/api/lib/case-law/decision-work";
import { CASE_LAW_SURFACE_COUNTRIES } from "@/api/lib/case-law/public-subject";
import type { GatedTestDb } from "@/api/tests/gated-test-database";
import { caseLawSourceRow } from "@/api/tests/helpers/case-law-source-row";

import { withQueryPerfFixture } from "./fixture";
import { measureRequestWork } from "./request-work";

/**
 * Shared-buffer measurement for the decision citation window on a 24-version
 * multilingual work with dense outgoing and incoming citations.
 *
 * Outgoing: 24 versions of one work each citing 200 multi-version works plus
 * 50 unresolved references (6,000 rows), with citation ids interleaved across
 * versions so non-canonical duplicates appear ahead of the canonical version.
 *
 * Incoming: 120 citing works of 8 versions each, every version citing the
 * subject work twice (1,920 incoming rows, interleaved) alongside 25 other
 * outgoing citations per citing version (24,000 background rows) so rival
 * probes traverse realistic per-version outgoing ranges.
 */

const enabled = process.env["STELLA_RUN_QUERY_PERF_TESTS"] === "true";
const CITATION_WINDOW_TIMEOUT_MS = 300_000;

const SUBJECT_LANGUAGES = [
  "bg",
  "cs",
  "da",
  "de",
  "el",
  "en",
  "es",
  "et",
  "fi",
  "fr",
  "ga",
  "hr",
  "hu",
  "it",
  "lt",
  "lv",
  "mt",
  "nl",
  "pl",
  "pt",
  "ro",
  "sk",
  "sl",
  "sv",
] as const;

const CITED_WORK_COUNT = 200;
const CITED_VERSIONS_PER_WORK = 6;
const UNRESOLVED_OUTGOING_PER_VERSION = 50;

const CITING_WORK_COUNT = 120;
const CITING_VERSIONS_PER_WORK = 8;
const INCOMING_CITATIONS_PER_VERSION = 2;
const BACKGROUND_OUTGOING_PER_CITING_VERSION = 25;
const ONE_VERSION_INCOMING_CITATIONS = 50;

const INSERT_BATCH_SIZE = 1000;

/**
 * Shared-buffer ceilings (`readDecisionWork` plus the citation-page statement):
 * - 24-version outgoing: measured 1,480 blocks plus ~20% headroom.
 * - 24-version incoming: `origin/main` baseline 5,020 statement + 129
 *   `readDecisionWork` = 5,149 blocks plus ~25% headroom (`canonicalWorkCitationSql`).
 * - Single-version incoming (50 citations, `ownTextScope`): `origin/main`
 *   baseline 357 blocks plus ~25% headroom (`canonicalWorkCitationSql`).
 */
const OUTGOING_SHARED_BLOCK_BUDGET = 1750;
const INCOMING_SHARED_BLOCK_BUDGET = 6450;
const ONE_VERSION_INCOMING_SHARED_BLOCK_BUDGET = 450;
/**
 * Widest `workCitationStream` reader (`decisionCitationSummaryQuery`, limit
 * 2,049 in both directions): estimated 33,000-36,000 blocks with incoming on
 * `canonicalWorkCitationSql` vs 134,175 blocks on `origin/main`.
 */
const SUMMARY_SHARED_BLOCK_BUDGET = 45_000;

const SOURCE_ID = toSafeId<"caseLawSource">(
  "01990000-00f1-7000-8000-000000000001",
);

const decisionId = (bucket: number, seq: number): SafeId<"caseLawDecision"> =>
  toSafeId<"caseLawDecision">(
    `01990000-${String(bucket).padStart(4, "0")}-7000-8000-${String(seq).padStart(12, "0")}`,
  );

const citationId = (bucket: number, seq: number): SafeId<"caseLawCitation"> =>
  toSafeId<"caseLawCitation">(
    `01990001-${String(bucket).padStart(4, "0")}-7000-8000-${String(seq).padStart(12, "0")}`,
  );

const log = (record: Record<string, unknown>) => {
  console.info(
    JSON.stringify({ event: "citation_window_measurement", ...record }),
  );
};

const insertInBatches = async <T>(
  rows: readonly T[],
  insert: (batch: readonly T[]) => Promise<unknown>,
) => {
  for (let offset = 0; offset < rows.length; offset += INSERT_BATCH_SIZE) {
    // db-await-in-loop: bounded fixture seed batches stay inside parameter limits.
    await insert(rows.slice(offset, offset + INSERT_BATCH_SIZE));
  }
};

type SeededCitationWindow = {
  subjectId: SafeId<"caseLawDecision">;
  singleVersionSubjectId: SafeId<"caseLawDecision">;
  subjectDecision: {
    caseNumber: string;
    caseNumberType: typeof DECISION_IDENTIFIER_TYPES.CASE_NUMBER;
    country: string;
    court: string;
    courtId: null;
    sourceId: SafeId<"caseLawSource">;
    language: string;
    languageGroupKey: string;
  };
};

const seedCitationWindowFixture = async (
  db: GatedTestDb,
): Promise<SeededCitationWindow> => {
  await db.insert(caseLawSources).values(
    caseLawSourceRow({
      id: SOURCE_ID,
      adapterKey: "citation-window-fixture",
      name: "Citation window fixture",
    }),
  );

  const subjectGroupKey = "ECLI:EU:C:2024:9999";
  const subjectIds = SUBJECT_LANGUAGES.map((_, index) =>
    decisionId(1, index + 1),
  );
  const subjectId = subjectIds.at(0) ?? panic("Expected subject version id");

  const decisions: (typeof caseLawDecisions.$inferInsert)[] = [];

  for (const [index, language] of SUBJECT_LANGUAGES.entries()) {
    const id = subjectIds[index] ?? panic("Missing subject version id");
    decisions.push({
      id,
      sourceId: SOURCE_ID,
      caseNumber: "C-999/24",
      caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
      country: "CZE",
      court: "Court of Justice",
      decisionDate: "2024-06-15",
      language,
      languageGroupKey: subjectGroupKey,
      slug: `cw-subject-${language}`,
      metadata: {},
    });
  }

  const citedWorkVersions: SafeId<"caseLawDecision">[][] = [];
  for (let workIndex = 0; workIndex < CITED_WORK_COUNT; workIndex += 1) {
    const versions: SafeId<"caseLawDecision">[] = [];
    const groupKey = `ECLI:EU:C:2020:${String(workIndex + 1)}`;
    for (
      let versionIndex = 0;
      versionIndex < CITED_VERSIONS_PER_WORK;
      versionIndex += 1
    ) {
      const seq = workIndex * CITED_VERSIONS_PER_WORK + versionIndex + 1;
      const id = decisionId(2, seq);
      const language =
        SUBJECT_LANGUAGES[versionIndex] ?? panic("Missing cited language");
      versions.push(id);
      decisions.push({
        id,
        sourceId: SOURCE_ID,
        caseNumber: `C-${String(workIndex + 1)}/20`,
        caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
        country: "CZE",
        court: "Court of Justice",
        decisionDate: "2020-05-01",
        language,
        languageGroupKey: groupKey,
        slug: `cw-cited-${String(workIndex)}-${language}`,
        metadata: {},
      });
    }
    citedWorkVersions.push(versions);
  }

  const citingWorkVersions: SafeId<"caseLawDecision">[][] = [];
  for (let workIndex = 0; workIndex < CITING_WORK_COUNT; workIndex += 1) {
    const versions: SafeId<"caseLawDecision">[] = [];
    const groupKey = `ECLI:EU:C:2025:${String(workIndex + 1)}`;
    for (
      let versionIndex = 0;
      versionIndex < CITING_VERSIONS_PER_WORK;
      versionIndex += 1
    ) {
      const seq = workIndex * CITING_VERSIONS_PER_WORK + versionIndex + 1;
      const id = decisionId(3, seq);
      const language =
        SUBJECT_LANGUAGES[versionIndex] ?? panic("Missing citing language");
      versions.push(id);
      decisions.push({
        id,
        sourceId: SOURCE_ID,
        caseNumber: `C-${String(workIndex + 1)}/25`,
        caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
        country: "CZE",
        court: "Court of Justice",
        decisionDate: "2025-03-01",
        language,
        languageGroupKey: groupKey,
        slug: `cw-citing-${String(workIndex)}-${language}`,
        metadata: {},
      });
    }
    citingWorkVersions.push(versions);
  }

  const singleVersionSubjectId = decisionId(4, 1);
  decisions.push({
    id: singleVersionSubjectId,
    sourceId: SOURCE_ID,
    caseNumber: "1 Cdo 1/2024",
    caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
    country: "CZE",
    court: "Supreme Court",
    decisionDate: "2024-02-01",
    language: "cs",
    languageGroupKey: null,
    slug: "cw-single-version-subject",
    metadata: {},
  });
  const singleVersionCiterIds: SafeId<"caseLawDecision">[] = [];
  for (let index = 0; index < ONE_VERSION_INCOMING_CITATIONS; index += 1) {
    const id = decisionId(4, index + 2);
    singleVersionCiterIds.push(id);
    decisions.push({
      id,
      sourceId: SOURCE_ID,
      caseNumber: `2 Cdo ${String(index + 1)}/2025`,
      caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
      country: "CZE",
      court: "Supreme Court",
      decisionDate: "2025-02-01",
      language: "cs",
      languageGroupKey: null,
      slug: `cw-single-version-citer-${String(index)}`,
      metadata: {},
    });
  }

  await insertInBatches(decisions, async (batch) => {
    await db.insert(caseLawDecisions).values([...batch]);
  });

  const citations: (typeof caseLawCitations.$inferInsert)[] = [];

  // Outgoing: interleave non-canonical versions ahead of version 0 for each
  // cited work and each unresolved reference so the window spans all 24
  // manifestations before accumulating 51 canonical citations.
  let outgoingSeq = 1;
  for (let targetIndex = 0; targetIndex < CITED_WORK_COUNT; targetIndex += 1) {
    const targetVersions =
      citedWorkVersions[targetIndex] ?? panic("Missing cited work versions");
    for (
      let versionIndex = SUBJECT_LANGUAGES.length - 1;
      versionIndex >= 0;
      versionIndex -= 1
    ) {
      const citingId =
        subjectIds[versionIndex] ?? panic("Missing subject version");
      const citedId =
        targetVersions[versionIndex % CITED_VERSIONS_PER_WORK] ??
        panic("Missing target version");
      citations.push({
        id: citationId(1, outgoingSeq),
        citingDecisionId: citingId,
        citedDecisionId: citedId,
        citationText: `C-${String(targetIndex + 1)}/20`,
        kind: CITATION_KIND.PRECEDENT,
        sectionIndex: targetIndex % 10,
      });
      outgoingSeq += 1;
    }
  }
  for (
    let unresolvedIndex = 0;
    unresolvedIndex < UNRESOLVED_OUTGOING_PER_VERSION;
    unresolvedIndex += 1
  ) {
    for (
      let versionIndex = SUBJECT_LANGUAGES.length - 1;
      versionIndex >= 0;
      versionIndex -= 1
    ) {
      const citingId =
        subjectIds[versionIndex] ?? panic("Missing subject version");
      citations.push({
        id: citationId(1, outgoingSeq),
        citingDecisionId: citingId,
        citedDecisionId: null,
        citationText: `C-UNRESOLVED-${String(unresolvedIndex + 1)}/20`,
        kind: CITATION_KIND.PRECEDENT,
        sectionIndex: unresolvedIndex % 10,
      });
      outgoingSeq += 1;
    }
  }

  // Incoming: interleave non-canonical citing versions ahead of citing version
  // 0, two citations per version into the subject work.
  let incomingSeq = 1;
  for (let citerIndex = 0; citerIndex < CITING_WORK_COUNT; citerIndex += 1) {
    const citerVersions =
      citingWorkVersions[citerIndex] ?? panic("Missing citing work versions");
    for (
      let mention = 0;
      mention < INCOMING_CITATIONS_PER_VERSION;
      mention += 1
    ) {
      for (
        let versionIndex = CITING_VERSIONS_PER_WORK - 1;
        versionIndex >= 0;
        versionIndex -= 1
      ) {
        const citingId =
          citerVersions[versionIndex] ?? panic("Missing citing version");
        const citedId =
          subjectIds[(citerIndex + versionIndex) % SUBJECT_LANGUAGES.length] ??
          panic("Missing subject target");
        citations.push({
          id: citationId(2, incomingSeq),
          citingDecisionId: citingId,
          citedDecisionId: citedId,
          citationText: `C-999/24#${String(mention)}`,
          kind: CITATION_KIND.PRECEDENT,
          sectionIndex: mention,
        });
        incomingSeq += 1;
      }
    }
  }

  // Background outgoing citations on every citing version so rival probes
  // scan realistic outgoing ranges per citing manifestation.
  let backgroundSeq = 1;
  for (let citerIndex = 0; citerIndex < CITING_WORK_COUNT; citerIndex += 1) {
    const citerVersions =
      citingWorkVersions[citerIndex] ?? panic("Missing citing work versions");
    for (
      let versionIndex = 0;
      versionIndex < CITING_VERSIONS_PER_WORK;
      versionIndex += 1
    ) {
      const citingId =
        citerVersions[versionIndex] ?? panic("Missing citing version");
      for (
        let extra = 0;
        extra < BACKGROUND_OUTGOING_PER_CITING_VERSION;
        extra += 1
      ) {
        const targetVersions =
          citedWorkVersions[(citerIndex + extra) % CITED_WORK_COUNT] ??
          panic("Missing background target work");
        const citedId =
          targetVersions[versionIndex % CITED_VERSIONS_PER_WORK] ??
          panic("Missing background target version");
        citations.push({
          id: citationId(3, backgroundSeq),
          citingDecisionId: citingId,
          citedDecisionId: citedId,
          citationText: `BG-${String(extra)}`,
          kind: CITATION_KIND.PRECEDENT,
          sectionIndex: extra % 5,
        });
        backgroundSeq += 1;
      }
    }
  }

  for (const [index, citerId] of singleVersionCiterIds.entries()) {
    citations.push({
      id: citationId(4, index + 1),
      citingDecisionId: citerId,
      citedDecisionId: singleVersionSubjectId,
      citationText: "1 Cdo 1/2024",
      kind: CITATION_KIND.PRECEDENT,
      sectionIndex: 0,
    });
  }

  await insertInBatches(citations, async (batch) => {
    await db.insert(caseLawCitations).values([...batch]);
  });

  await db.execute(
    sql`VACUUM ANALYZE case_law_sources, case_law_decisions, case_law_citations`,
  );

  return {
    subjectId,
    singleVersionSubjectId,
    subjectDecision: {
      caseNumber: "C-999/24",
      caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
      country: "CZE",
      court: "Court of Justice",
      courtId: null,
      sourceId: SOURCE_ID,
      language: SUBJECT_LANGUAGES[0],
      languageGroupKey: subjectGroupKey,
    },
  };
};

describe.skipIf(!enabled)("decision citation window on PostgreSQL", () => {
  // timeout: seeds 24-version fixture (~32k citations) and runs EXPLAIN ANALYZE on PostgreSQL.
  test(
    "outgoing and incoming citation pages stay within shared-buffer budgets on a 24-version work",
    async () => {
      const databaseUrl =
        process.env["DATABASE_URL"] ??
        panic("DATABASE_URL required for query perf");
      const processDatabase = decodeURIComponent(
        new URL(databaseUrl).pathname.slice(1),
      );
      await withQueryPerfFixture({
        databaseUrl,
        profileId: "citation_window",
        timeoutMs: CITATION_WINDOW_TIMEOUT_MS,
        run: async (db, deadline) => {
          const seeded = await deadline.run(
            "seed",
            async () => await seedCitationWindowFixture(db),
          );

          const outgoing = await measureRequestWork({
            label: "decision-citations.outgoing",
            database: db,
            processDatabase,
            run: async (caseLawDb) =>
              await caseLawDb(async (tx) => {
                const work = await readDecisionWork(
                  tx,
                  seeded.subjectId,
                  "citation-pages",
                );
                return await listOutgoingDecisionCitations({
                  tx,
                  cursor: undefined,
                  work,
                  countries: CASE_LAW_SURFACE_COUNTRIES.pages,
                });
              }),
          });

          const incoming = await measureRequestWork({
            label: "decision-citations.incoming",
            database: db,
            processDatabase,
            run: async (caseLawDb) =>
              await caseLawDb(async (tx) => {
                const work = await readDecisionWork(
                  tx,
                  seeded.subjectId,
                  "citation-pages",
                );
                return await listIncomingDecisionCitations({
                  tx,
                  cursor: undefined,
                  work,
                  countries: CASE_LAW_SURFACE_COUNTRIES.pages,
                });
              }),
          });

          const singleVersionIncoming = await measureRequestWork({
            label: "decision-citations.single-version.incoming",
            database: db,
            processDatabase,
            run: async (caseLawDb) =>
              await caseLawDb(
                async (tx) =>
                  await listIncomingDecisionCitations({
                    tx,
                    cursor: undefined,
                    work: ownTextScope(seeded.singleVersionSubjectId),
                    countries: CASE_LAW_SURFACE_COUNTRIES.pages,
                  }),
              ),
          });

          const summary = await measureRequestWork({
            label: "decision-citations.summary",
            database: db,
            processDatabase,
            run: async (caseLawDb) =>
              await caseLawDb(async (tx) => {
                const work = await readDecisionWork(
                  tx,
                  seeded.subjectId,
                  "citation-pages",
                );
                return await decisionCitationSummaryQuery({
                  doctrineAvailable: false,
                  currentYear: 2026,
                  work,
                  countries: CASE_LAW_SURFACE_COUNTRIES.pages,
                  tx,
                }).summary;
              }),
          });

          const caseFile = await measureRequestWork({
            label: "decision-case-file.standalone",
            database: db,
            processDatabase,
            run: async (caseLawDb) =>
              await caseLawDb(async (tx) =>
                listCaseFileDocuments({
                  tx,
                  decision: seeded.subjectDecision,
                  cursor: null,
                }),
              ),
          });

          const reviews = await measureRequestWork({
            label: "decision-reviews.standalone",
            database: db,
            processDatabase,
            run: async (caseLawDb) =>
              await caseLawDb(async (tx) =>
                readDecisionReviewsWithin({
                  tx,
                  decisionIds: [seeded.subjectId],
                  countries: CASE_LAW_SURFACE_COUNTRIES.pages,
                }),
              ),
          });

          log({
            direction: "outgoing",
            sharedBlocks: outgoing.sharedBlocks,
            budget: OUTGOING_SHARED_BLOCK_BUDGET,
            statements: outgoing.statements.map((statement) => ({
              sharedBlocks: statement.sharedBlocks,
              executionTimeMs: statement.executionTimeMs,
              indexDescents: statement.indexDescents,
              scans: statement.scans,
            })),
          });
          log({
            direction: "incoming",
            sharedBlocks: incoming.sharedBlocks,
            budget: INCOMING_SHARED_BLOCK_BUDGET,
            statements: incoming.statements.map((statement) => ({
              sharedBlocks: statement.sharedBlocks,
              executionTimeMs: statement.executionTimeMs,
              indexDescents: statement.indexDescents,
              scans: statement.scans,
            })),
          });
          log({
            direction: "case-file-standalone",
            sharedBlocks: caseFile.sharedBlocks,
            statements: caseFile.statements.map((statement) => ({
              sharedBlocks: statement.sharedBlocks,
              executionTimeMs: statement.executionTimeMs,
              indexDescents: statement.indexDescents,
            })),
          });
          log({
            direction: "reviews-standalone",
            sharedBlocks: reviews.sharedBlocks,
            statements: reviews.statements.map((statement) => ({
              sharedBlocks: statement.sharedBlocks,
              executionTimeMs: statement.executionTimeMs,
              indexDescents: statement.indexDescents,
            })),
          });

          log({
            direction: "single-version-incoming",
            sharedBlocks: singleVersionIncoming.sharedBlocks,
            budget: ONE_VERSION_INCOMING_SHARED_BLOCK_BUDGET,
            statements: singleVersionIncoming.statements.map((statement) => ({
              sharedBlocks: statement.sharedBlocks,
              executionTimeMs: statement.executionTimeMs,
              indexDescents: statement.indexDescents,
            })),
          });
          log({
            direction: "summary",
            sharedBlocks: summary.sharedBlocks,
            budget: SUMMARY_SHARED_BLOCK_BUDGET,
            statements: summary.statements.map((statement) => ({
              sharedBlocks: statement.sharedBlocks,
              executionTimeMs: statement.executionTimeMs,
              indexDescents: statement.indexDescents,
            })),
          });

          if (
            !("items" in outgoing.value) ||
            !("items" in incoming.value) ||
            !("items" in singleVersionIncoming.value)
          ) {
            return panic("Expected citation pages");
          }
          expect(outgoing.value.items).toHaveLength(50);
          expect(outgoing.value.nextCursor).not.toBeNull();
          expect(incoming.value.items).toHaveLength(50);
          expect(incoming.value.nextCursor).not.toBeNull();
          expect(singleVersionIncoming.value.items).toHaveLength(
            ONE_VERSION_INCOMING_CITATIONS,
          );
          expect(singleVersionIncoming.value.nextCursor).toBeNull();
          expect(summary.value.length).toBeGreaterThan(0);

          expect(outgoing.sharedBlocks).toBeLessThanOrEqual(
            OUTGOING_SHARED_BLOCK_BUDGET,
          );
          expect(incoming.sharedBlocks).toBeLessThanOrEqual(
            INCOMING_SHARED_BLOCK_BUDGET,
          );
          expect(singleVersionIncoming.sharedBlocks).toBeLessThanOrEqual(
            ONE_VERSION_INCOMING_SHARED_BLOCK_BUDGET,
          );
          expect(summary.sharedBlocks).toBeLessThanOrEqual(
            SUMMARY_SHARED_BLOCK_BUDGET,
          );
        },
      });
    },
    { timeout: CITATION_WINDOW_TIMEOUT_MS },
  );
});
