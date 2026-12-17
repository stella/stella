import { panic } from "better-result";
import { sql } from "drizzle-orm";
import type { PgliteDatabase } from "drizzle-orm/pglite";

import { DECISION_SUPPLEMENT_KIND } from "@stll/case-law-ingestion-core/decision-supplement-kind";
import { DECISION_IDENTIFIER_TYPES } from "@stll/legal-ast/decision-identifier";
import type { DecisionPrimaryReferenceType } from "@stll/legal-ast/decision-identifier";
import { corpusMorphologyLanguage } from "@stll/legal-morphology/corpus-language";

import {
  CASE_LAW_CORPUS_TOMBSTONE_REASON,
  caseLawCitations,
  caseLawCorpusTombstones,
  caseLawDecisionCitationStats,
  caseLawDecisionCitationStatsState,
  caseLawDecisionIdentifiers,
  caseLawDecisions,
  caseLawIndexJobs,
  caseLawPopulationDeltas,
  caseLawProvisionCitations,
  caseLawProvisionExtractions,
  caseLawSearchDocumentPreviewPassages,
  caseLawSearchDocuments,
  caseLawSources,
  caseLawStatuteCitationMemberships,
  corpusAddressHolds,
  corpusChangeLog,
  corpusIndexGenerations,
  corpusIndexProjectionDeleteTasks,
  corpusIndexProjectionIntents,
  corpusIndexProjectionRevisions,
  corpusIndexProjectionStates,
  legislationDocuments,
  legislationIndexJobs,
  legislationSearchDocuments,
  legislationSources,
  statuteSitemapShards,
  systemAuditRuns,
} from "@/api/db/schema";
import { decisionDocketColumns } from "@/api/handlers/case-law/ingestion/pipeline/decision-docket-columns";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import { CITATION_RESOLUTION_STATUS } from "@/api/lib/case-law/citation-resolution-status";
import { metadataWithDecisionAbsorption } from "@/api/lib/case-law/decision-absorption";
import { EMPTY_CORPUS_CONTENT_HASHES } from "@/api/lib/legal-search/corpus-content-hash";
import {
  CORPUS_INDEX_MANIFESTS,
  corpusIndexManifestDigest,
} from "@/api/lib/legal-search/corpus-index-manifest";
import { metadataMarkedListingOnly } from "@/api/lib/legal-search/partial-observation-sql";
import { caseLawSourceRow } from "@/api/tests/helpers/case-law-source-row";

import { PLAN_GUARD_TABLES } from "../../db/plan-guard-tables";

export const QUERY_PLAN_ROW_COUNT = 3000;
/**
 * Link rows under the sample provision, out of the seed's
 * `QUERY_PLAN_ROW_COUNT`: two mentions from each of 1,000 Czech decisions.
 */
export const QUERY_PLAN_PROVISION_SUBTREE_ROWS = 2000;
const DECISION_ID_PREFIX = "00000000-0000-7000-8000-";
const LEGISLATION_DOCUMENT_ID_PREFIX = "00000000-0000-7000-9000-";
const SAMPLE_DECISION_NUMBER = 12;
const CASE_LAW_GENERATION = "case_law_v5";
const emptyContentHash =
  EMPTY_CORPUS_CONTENT_HASHES.at(0) ??
  panic("The empty corpus hash fixture must exist");

/** In seed order: decision `n` is in `SEEDED_COUNTRIES[n % 3]`. */
const SEEDED_COUNTRIES = ["CZE", "SVK", "POL"] as const;

/**
 * One decision row in this many is absorbed into another decision, as
 * supplement absorption writes it: absorbed rows are a sparse share of the
 * table, and the absorbed-row index covers that share rather than nothing.
 */
const ABSORBED_ROW_SHARE = 500;
/**
 * Absorbed row `n` goes into decision `n - ABSORBED_HOLDER_OFFSET`. A row is
 * absorbed only into a decision of the same country, so the offset is a
 * whole number of turns through `SEEDED_COUNTRIES`.
 */
const ABSORBED_HOLDER_OFFSET = 29 * SEEDED_COUNTRIES.length;
/**
 * The first absorbed row goes into the sample decision; the seeded
 * citations name it. Each later one is `ABSORBED_ROW_SHARE` rows on.
 */
const ABSORBED_ROW_NUMBERS = Array.from(
  { length: Math.floor(QUERY_PLAN_ROW_COUNT / ABSORBED_ROW_SHARE) },
  (_, index) =>
    SAMPLE_DECISION_NUMBER +
    ABSORBED_HOLDER_OFFSET +
    index * ABSORBED_ROW_SHARE,
);

/** Two Czech decisions published under one docket, so under one match key. */
const SHARED_DOCKET = { first: 42, second: 57 } as const;

/**
 * Decision `n`'s primary reference as a publisher prints it. Its docket
 * columns come from the ingestion writer (`decisionDocketColumns`), never a
 * format of the seed's own. The mix: dockets with a four-digit year, whose
 * match key folds the year; sheets that share one case file; dockets with a
 * two-digit year and references without one, whose keys the match key keeps;
 * and neutral citations, which are no docket and get no key.
 */
const seededPrimaryReference = (
  n: number,
): { caseNumber: string; caseNumberType: DecisionPrimaryReferenceType } => {
  if (n === SHARED_DOCKET.first || n === SHARED_DOCKET.second) {
    return {
      caseNumber: "2 Tdo 1/2001",
      caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
    };
  }
  // Within each run of 30, two decisions of one country share a case file.
  const file = Math.floor(n / 30);
  switch (n % 5) {
    case 0:
      return {
        caseNumber: `QPG ${String(n)}/2024`,
        caseNumberType: DECISION_IDENTIFIER_TYPES.NEUTRAL_CITATION,
      };
    case 1:
      return {
        caseNumber: `${String(1 + (n % 30))} Cdo ${String(n)}/${String(2000 + (n % 20))}`,
        caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
      };
    case 2:
      return {
        caseNumber: `${String(1 + (file % 30))} Tdo ${String(file)}/${String(2000 + (file % 20))}-${String(n)}`,
        caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
      };
    case 3:
      return {
        caseNumber: `${String(1 + (n % 30))} Odo ${String(n)}/${String(n % 20).padStart(2, "0")}`,
        caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
      };
    default:
      return {
        caseNumber: `qpg-case-${String(n)}`,
        caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
      };
  }
};

const makeUuid = (prefix: string, number: number): string =>
  `${prefix}${String(number).padStart(12, "0")}`;

/** Citation `n` names decision `1 + n % 250`. */
const CITED_DECISIONS = 250;
const citationId = (n: number) =>
  toSafeId<"caseLawCitation">(makeUuid("00000000-0000-7000-a000-", n));
/** The first citation of the shared docket's first holder; one per stride. */
const SHARED_DOCKET_INCOMING_CITATION = SHARED_DOCKET.first - 1;
/** The stride beside it names the shared docket but resolved to nothing. */
const SHARED_DOCKET_UNMATCHED_CITATION = SHARED_DOCKET_INCOMING_CITATION - 1;
const SHARED_DOCKET_KEY =
  decisionDocketColumns({
    ...seededPrimaryReference(SHARED_DOCKET.first),
    country: "CZE",
  }).citationKey ?? panic("The shared docket must have a citation key");

export const QUERY_PLAN_SAMPLE = {
  caseLaw: {
    sourceId: toSafeId<"caseLawSource">("00000000-0000-7000-8000-000000000001"),
    country: "CZE",
    decisionId: toSafeId<"caseLawDecision">(
      makeUuid(DECISION_ID_PREFIX, SAMPLE_DECISION_NUMBER),
    ),
    sharedEcli: "ECLI:EU:C:2024:12",
    /** Positions a key reopen resumes from, with seeded rows on both sides. */
    keyReopen: {
      citationKey: SHARED_DOCKET_KEY,
      holderId: toSafeId<"caseLawDecision">(
        makeUuid(DECISION_ID_PREFIX, SHARED_DOCKET.first),
      ),
      holderDate: new Date(Date.UTC(2010, 0, 1 + SHARED_DOCKET.first))
        .toISOString()
        .slice(0, 10),
      incomingCursor: citationId(
        SHARED_DOCKET_INCOMING_CITATION + CITED_DECISIONS,
      ),
      unmatchedCursor: citationId(
        SHARED_DOCKET_UNMATCHED_CITATION + CITED_DECISIONS,
      ),
    },
    /** The work and provision the seed's link rows concentrate on. */
    provisionWork: "/eli/cz/sb/2024/1",
    provisionAnchor: "section-1",
    generation: CASE_LAW_GENERATION,
    candidateIds: Array.from({ length: 10 }, (_, index) =>
      toSafeId<"caseLawDecision">(
        makeUuid(DECISION_ID_PREFIX, SAMPLE_DECISION_NUMBER + index),
      ),
    ),
  },
  legislation: {
    country: "cze",
    bucket: "00",
  },
  systemAudit: {
    now: "2026-10-04T00:00:00Z",
  },
} as const;

export type QueryPlanSeedResult = {
  caseLawSourceId: ReturnType<typeof createSafeId<"caseLawSource">>;
  sample: typeof QUERY_PLAN_SAMPLE;
};

type QueryPlanSeedDb = Pick<PgliteDatabase, "execute" | "insert">;

/** Seed physical, repeatable corpus rows for B1 query-plan contracts. */
export const seedQueryPlanData = async (
  db: QueryPlanSeedDb,
): Promise<QueryPlanSeedResult> => {
  const caseLawSourceId = QUERY_PLAN_SAMPLE.caseLaw.sourceId;
  const legislationSourceId = createSafeId<"legislationSource">();

  await db.insert(caseLawSources).values(
    caseLawSourceRow({
      id: caseLawSourceId,
      adapterKey: "query-plan-seed-case-law",
      name: "Query plan seed case law",
    }),
  );

  const decisionReferences = Array.from(
    { length: QUERY_PLAN_ROW_COUNT },
    (_, index) => {
      const n = index + 1;
      const country = SEEDED_COUNTRIES[n % SEEDED_COUNTRIES.length] ?? "CZE";
      const columns = decisionDocketColumns({
        ...seededPrimaryReference(n),
        country,
      });
      // Pairs of decisions alternate between the jurisdiction's own language
      // and the English translation its apex courts publish beside it.
      const language =
        Math.floor((n + 1) / 2) % 2 === 0
          ? (corpusMorphologyLanguage(country) ??
            panic(
              `The seeded jurisdiction has no primary language: ${country}`,
            ))
          : "en";
      return sql`(${n}::integer, ${country}::varchar, ${language}::varchar,
        ${columns.caseNumber}::varchar,
        ${columns.caseNumberType}::varchar, ${columns.citationKey}::varchar,
        ${columns.docketFamilyKey}::varchar)`;
    },
  );
  await db.execute(sql`
    INSERT INTO ${caseLawDecisions}
      (id, source_id, case_number, case_number_type, citation_key,
       docket_family_key, court, country, language, ecli,
       language_group_key, decision_date, metadata, created_at, updated_at)
    SELECT
      (${sql.raw(`'${DECISION_ID_PREFIX}'`)} || lpad(n::text, 12, '0'))::uuid,
      ${caseLawSourceId}::uuid,
      reference.case_number,
      reference.case_number_type,
      reference.citation_key,
      reference.docket_family_key,
      'Query Plan Court ' || (n % 40)::text,
      reference.country,
      reference.language,
      CASE WHEN n % 7 = 0 THEN NULL
        ELSE 'ECLI:EU:C:2024:' || (n % 120)::text END,
      CASE WHEN n % 5 = 0 THEN NULL
        ELSE 'qpg-language-group-' || (n % 180)::text END,
      CASE WHEN n % 20 = 0 THEN NULL
        ELSE DATE '2010-01-01' + (n % 5800) END,
      '{}'::jsonb,
      TIMESTAMPTZ '2024-01-01 00:00:00+00' + n * INTERVAL '1 minute',
      TIMESTAMPTZ '2024-01-01 00:00:00+00' + n * INTERVAL '1 minute'
    FROM (VALUES ${sql.join(decisionReferences, sql`, `)}) AS reference(
      n, country, language, case_number, case_number_type, citation_key,
      docket_family_key
    )
  `);

  await db.execute(sql`
    INSERT INTO ${caseLawDecisionIdentifiers}
      (decision_id, type, value, normalized_value)
    SELECT
      (${sql.raw(`'${DECISION_ID_PREFIX}'`)} || lpad(n::text, 12, '0'))::uuid,
      CASE n % 4
        WHEN 0 THEN ${DECISION_IDENTIFIER_TYPES.ECLI}
        WHEN 1 THEN ${DECISION_IDENTIFIER_TYPES.CASE_NUMBER}
        WHEN 2 THEN ${DECISION_IDENTIFIER_TYPES.NEUTRAL_CITATION}
        ELSE ${DECISION_IDENTIFIER_TYPES.REPORTER_CITATION}
      END,
      CASE n % 4
        WHEN 0 THEN 'ECLI:EU:C:2024:' || (n % 120)::text
        WHEN 1 THEN 'qpg-case-' || n::text
        WHEN 2 THEN 'QPG ' || n::text || '/2024'
        ELSE (1000 + n)::text || ' QPG 1'
      END,
      CASE n % 4
        WHEN 0 THEN 'eclieuc2024' || (n % 120)::text
        WHEN 1 THEN 'qpgcase' || n::text
        WHEN 2 THEN 'qpg' || n::text || '2024'
        ELSE (1000 + n)::text || 'qpg1'
      END
    FROM generate_series(1, ${QUERY_PLAN_ROW_COUNT}) AS generated(n)
  `);

  // Two each stay ready, cool down, sit parked, or follow a failed fetch.
  // The following rows represent terminal exclusions.
  await db.execute(sql`
    UPDATE ${caseLawDecisions}
    SET document_url = 'https://query-plan.invalid/document.pdf',
        document_fetch_attempts = CASE
          WHEN id <= (${sql.raw(`'${DECISION_ID_PREFIX}'`)} || lpad('2', 12, '0'))::uuid
            THEN 1
          WHEN id <= (${sql.raw(`'${DECISION_ID_PREFIX}'`)} || lpad('4', 12, '0'))::uuid
            THEN 5
          WHEN id <= (${sql.raw(`'${DECISION_ID_PREFIX}'`)} || lpad('6', 12, '0'))::uuid
            THEN 1
          ELSE 0
        END,
        document_fetch_attempted_at = CASE
          WHEN id <= (${sql.raw(`'${DECISION_ID_PREFIX}'`)} || lpad('2', 12, '0'))::uuid
            THEN TIMESTAMPTZ '2099-01-01 00:00:00+00'
          WHEN id <= (${sql.raw(`'${DECISION_ID_PREFIX}'`)} || lpad('6', 12, '0'))::uuid
            THEN TIMESTAMPTZ '2024-01-01 00:00:00+00'
          ELSE NULL
        END
    WHERE id BETWEEN
      (${sql.raw(`'${DECISION_ID_PREFIX}'`)} || lpad('1', 12, '0'))::uuid AND
      (${sql.raw(`'${DECISION_ID_PREFIX}'`)} || lpad('8', 12, '0'))::uuid
  `);
  await db.execute(sql`
    UPDATE ${caseLawDecisions}
    SET document_url = 'https://query-plan.invalid/document.pdf',
        content_hash = md5('corpus-served-' || id::text)
    WHERE id BETWEEN
      (${sql.raw(`'${DECISION_ID_PREFIX}'`)} || lpad('9', 12, '0'))::uuid AND
      (${sql.raw(`'${DECISION_ID_PREFIX}'`)} || lpad('14', 12, '0'))::uuid
  `);
  await db.execute(sql`
    UPDATE ${caseLawDecisions}
    SET document_url = 'https://query-plan.invalid/document.pdf',
        fulltext = 'Query plan filled document'
    WHERE id BETWEEN
      (${sql.raw(`'${DECISION_ID_PREFIX}'`)} || lpad('15', 12, '0'))::uuid AND
      (${sql.raw(`'${DECISION_ID_PREFIX}'`)} || lpad('20', 12, '0'))::uuid
  `);
  await db.execute(sql`
    UPDATE ${caseLawDecisions}
    SET content_hash = ${emptyContentHash}
    WHERE id BETWEEN
      (${sql.raw(`'${DECISION_ID_PREFIX}'`)} || lpad('21', 12, '0'))::uuid AND
      (${sql.raw(`'${DECISION_ID_PREFIX}'`)} || lpad('26', 12, '0'))::uuid
  `);
  await db.execute(sql`
    UPDATE ${caseLawDecisions}
    SET document_url = 'https://query-plan.invalid/document.pdf',
        redacted_at = TIMESTAMPTZ '2024-01-01 00:00:00+00'
    WHERE id BETWEEN
      (${sql.raw(`'${DECISION_ID_PREFIX}'`)} || lpad('27', 12, '0'))::uuid AND
      (${sql.raw(`'${DECISION_ID_PREFIX}'`)} || lpad('32', 12, '0'))::uuid
  `);
  await Promise.all(
    ABSORBED_ROW_NUMBERS.map((n) =>
      db.execute(sql`
        UPDATE ${caseLawDecisions}
        SET metadata = ${metadataWithDecisionAbsorption(
          metadataMarkedListingOnly(caseLawDecisions.metadata),
          {
            decisionId: toSafeId<"caseLawDecision">(
              makeUuid(DECISION_ID_PREFIX, n - ABSORBED_HOLDER_OFFSET),
            ),
            kind: DECISION_SUPPLEMENT_KIND.REASONS,
            sourceDocumentId: `qpg-reasons-${String(n)}`,
          },
        )}
        WHERE id = ${makeUuid(DECISION_ID_PREFIX, n)}::uuid
      `),
    ),
  );

  await db.execute(sql`VACUUM (ANALYZE) ${caseLawDecisions}`);
  await db.execute(sql`ANALYZE ${caseLawDecisionIdentifiers}`);
  await db.execute(sql`ANALYZE ${caseLawSources}`);

  await db.execute(sql`
    INSERT INTO ${caseLawCitations}
      (id, citing_decision_id, cited_decision_id, citation_text, kind,
       citation_key, resolution_status)
    SELECT
      ('00000000-0000-7000-a000-' || lpad(n::text, 12, '0'))::uuid,
      (${sql.raw(`'${DECISION_ID_PREFIX}'`)} || lpad((1 + n % ${QUERY_PLAN_ROW_COUNT})::text, 12, '0'))::uuid,
      CASE WHEN n % ${CITED_DECISIONS} <> ${SHARED_DOCKET_UNMATCHED_CITATION} THEN
        (${sql.raw(`'${DECISION_ID_PREFIX}'`)} || lpad((1 + n % ${CITED_DECISIONS})::text, 12, '0'))::uuid
      END,
      'Query plan citation ' || n::text,
      'precedent',
      CASE WHEN n % ${CITED_DECISIONS} = ${SHARED_DOCKET_UNMATCHED_CITATION}
        THEN ${SHARED_DOCKET_KEY}::varchar END,
      CASE WHEN n % ${CITED_DECISIONS} = ${SHARED_DOCKET_UNMATCHED_CITATION}
        THEN ${CITATION_RESOLUTION_STATUS.UNMATCHED}
        WHEN n % ${CITED_DECISIONS} = ${SHARED_DOCKET_INCOMING_CITATION}
        THEN ${CITATION_RESOLUTION_STATUS.RESOLVED}
        ELSE ${CITATION_RESOLUTION_STATUS.PENDING} END
    FROM generate_series(1, ${QUERY_PLAN_ROW_COUNT}) AS generated(n)
  `);
  await db.execute(sql`ANALYZE ${caseLawCitations}`);

  await db.execute(
    sql`TRUNCATE ${caseLawDecisionCitationStats}, ${caseLawDecisionCitationStatsState}`,
  );
  await db.execute(sql`
    INSERT INTO ${caseLawDecisionCitationStats}
      (decision_id, direction, related_year, related_country, related_source_id, polarity, count)
    SELECT
      (${sql.raw(`'${DECISION_ID_PREFIX}'`)} || lpad(n::text, 12, '0'))::uuid,
      'incoming', 2024, 'CZE', ${caseLawSourceId}::uuid, 'positive', 1
    FROM generate_series(1, ${QUERY_PLAN_ROW_COUNT}) AS generated(n)
  `);
  await db.execute(sql`
    INSERT INTO ${caseLawDecisionCitationStatsState} (decision_id, status)
    SELECT
      (${sql.raw(`'${DECISION_ID_PREFIX}'`)} || lpad(n::text, 12, '0'))::uuid,
      'exact'
    FROM generate_series(1, ${QUERY_PLAN_ROW_COUNT}) AS generated(n)
  `);
  await db.execute(sql`VACUUM (ANALYZE) ${caseLawDecisionCitationStats}`);
  await db.execute(sql`VACUUM (ANALYZE) ${caseLawDecisionCitationStatsState}`);

  await db.insert(corpusIndexGenerations).values({
    family: "case_law",
    generation: CASE_LAW_GENERATION,
    cluster: "q09",
    manifestDigest: corpusIndexManifestDigest(
      CORPUS_INDEX_MANIFESTS.case_law_v5,
    ),
    status: "building",
  });
  await db.execute(sql`
    INSERT INTO ${corpusIndexProjectionStates}
      (family, generation, entity_id, desired_action, desired_epoch,
       desired_fingerprint, desired_index_id)
    SELECT
      'case_law', ${CASE_LAW_GENERATION},
      (${sql.raw(`'${DECISION_ID_PREFIX}'`)} || lpad(n::text, 12, '0'))::uuid,
      'upsert', 1, lpad(n::text, 64, '0'),
      ${CASE_LAW_GENERATION} || '_' ||
        lower(CASE n % 3 WHEN 0 THEN 'CZE' WHEN 1 THEN 'SVK' ELSE 'POL' END)
    FROM generate_series(1, ${QUERY_PLAN_ROW_COUNT}) AS generated(n)
  `);
  await db.execute(sql`
    INSERT INTO ${corpusIndexProjectionStates}
      (family, generation, entity_id, desired_action, desired_epoch)
    SELECT
      'case_law', ${CASE_LAW_GENERATION},
      ('00000000-0000-7000-b000-' || lpad(n::text, 12, '0'))::uuid,
      'erase', 1
    FROM generate_series(1, 400) AS generated(n)
  `);
  await db.execute(sql`ANALYZE ${corpusIndexProjectionStates}`);

  await db.insert(legislationSources).values({
    id: legislationSourceId,
    adapterKey: "query-plan-seed-legislation",
    name: "Query plan seed legislation",
  });

  await db.execute(sql`
    INSERT INTO ${legislationDocuments}
      (id, source_id, eli, title, slug, country, language, document_type, updated_at)
    SELECT
      (${sql.raw(`'${LEGISLATION_DOCUMENT_ID_PREFIX}'`)} || lpad(n::text, 12, '0'))::uuid,
      ${legislationSourceId}::uuid,
      '/eli/cz/sb/2024/' || n::text,
      'Query Plan Act ' || n::text,
      'query-plan-act-' || n::text,
      CASE n % 3 WHEN 0 THEN 'CZE' WHEN 1 THEN 'SVK' ELSE 'POL' END,
      CASE n % 3 WHEN 0 THEN 'cs' WHEN 1 THEN 'sk' ELSE 'pl' END,
      CASE n % 3 WHEN 0 THEN 'act' WHEN 1 THEN 'regulation' ELSE 'decree' END,
      TIMESTAMPTZ '2024-01-01 00:00:00+00' + n * INTERVAL '1 minute'
    FROM generate_series(1, ${QUERY_PLAN_ROW_COUNT}) AS generated(n)
  `);
  await db.execute(sql`ANALYZE ${legislationSources}`);

  await db.execute(sql`
    INSERT INTO ${caseLawIndexJobs}
      (id, decision_id, generation, operation, status)
    SELECT
      overlay(overlay(md5('qpg-case-index-' || n::text) placing '4' from 13) placing '8' from 17)::uuid,
      (${sql.raw(`'${DECISION_ID_PREFIX}'`)} || lpad(n::text, 12, '0'))::uuid,
      'case_law_v5', 'index', 'succeeded'
    FROM generate_series(1, ${QUERY_PLAN_ROW_COUNT}) AS generated(n)
  `);

  // One heavily cited provision: two mentions, the section and one of its
  // subsections, from each Czech decision (3, 6, 9, ...; every third decision
  // is Czech). The remaining rows spread over the other works as before.
  const subtreeDecisions = QUERY_PLAN_PROVISION_SUBTREE_ROWS / 2;
  await db.execute(sql`
    INSERT INTO ${caseLawProvisionCitations}
      (id, decision_id, jurisdiction, work_identifier, work_number,
       work_year, work_collection, unit, section, anchor, decision_date,
       sentence_text, span_start, span_end, confidence)
    SELECT
      overlay(overlay(md5('qpg-provision-' || n::text) placing '4' from 13) placing '8' from 17)::uuid,
      (${sql.raw(`'${DECISION_ID_PREFIX}'`)} || lpad(subtree.decision::text, 12, '0'))::uuid,
      ${QUERY_PLAN_SAMPLE.caseLaw.country}::text,
      ${QUERY_PLAN_SAMPLE.caseLaw.provisionWork}::text,
      1, 2024, 'sb', 'section', 1,
      CASE WHEN subtree.mention = 1
        THEN ${QUERY_PLAN_SAMPLE.caseLaw.provisionAnchor}::text
        ELSE ${QUERY_PLAN_SAMPLE.caseLaw.provisionAnchor}::text || '-odst_' || (n % 5 + 1)::text
      END,
      DATE '2024-01-01' + (subtree.decision % 365),
      'Query plan provision citation',
      subtree.mention * 20 - 20,
      subtree.mention * 20 - 10,
      0.9
    FROM generate_series(1, ${QUERY_PLAN_PROVISION_SUBTREE_ROWS}::integer) AS generated(n)
    CROSS JOIN LATERAL (
      SELECT
        3 * ((n - 1) % ${subtreeDecisions}::integer + 1) AS decision,
        (n - 1) / ${subtreeDecisions}::integer + 1 AS mention
    ) subtree
  `);
  await db.execute(sql`
    INSERT INTO ${caseLawProvisionCitations}
      (id, decision_id, jurisdiction, work_identifier, work_number,
       work_year, work_collection, unit, section, anchor, decision_date,
       sentence_text, span_start, span_end, confidence)
    SELECT
      overlay(overlay(md5('qpg-provision-' || n::text) placing '4' from 13) placing '8' from 17)::uuid,
      (${sql.raw(`'${DECISION_ID_PREFIX}'`)} || lpad(n::text, 12, '0'))::uuid,
      'cze', '/eli/cz/sb/2024/' || (n % 100 + 1)::text,
      n % 100 + 1, 2024, 'sb', 'section', n % 20 + 1,
      'section-' || (n % 20 + 1)::text,
      DATE '2024-01-01' + (n % 365),
      'Query plan provision citation', 40, 50, 0.9
    FROM generate_series(
      ${QUERY_PLAN_PROVISION_SUBTREE_ROWS + 1}::integer,
      ${QUERY_PLAN_ROW_COUNT}::integer
    ) AS generated(n)
  `);
  // Vacuumed like the corpus table it stands for, so the subtree range can
  // be read from the index alone.
  await db.execute(sql`VACUUM (ANALYZE) ${caseLawProvisionCitations}`);

  await db.execute(sql`
    INSERT INTO ${caseLawProvisionExtractions}
      (decision_id, jurisdiction, desired_input_digest, lane)
    SELECT
      (${sql.raw(`'${DECISION_ID_PREFIX}'`)} || lpad(n::text, 12, '0'))::uuid,
      'cze', decode(
        md5('qpg-extraction-' || n::text) ||
        md5('qpg-extraction-next-' || n::text), 'hex'
      ), 'backfill'
    FROM generate_series(1, ${QUERY_PLAN_ROW_COUNT}) AS generated(n)
    ON CONFLICT (decision_id) DO NOTHING
  `);

  await db.execute(sql`
    INSERT INTO ${caseLawStatuteCitationMemberships}
      (decision_id, source_id, jurisdiction, work_eli, target_type, anchor)
    SELECT
      (${sql.raw(`'${DECISION_ID_PREFIX}'`)} || lpad(n::text, 12, '0'))::uuid,
      ${caseLawSourceId}::uuid, 'cze',
      '/eli/cz/sb/2024/' || (n % 100 + 1)::text, 'work', ''
    FROM generate_series(1, ${QUERY_PLAN_ROW_COUNT}) AS generated(n)
  `);

  await db.execute(sql`
    INSERT INTO ${caseLawSearchDocuments}
      (decision_id, title, searchable_text, language, tsv)
    SELECT
      (${sql.raw(`'${DECISION_ID_PREFIX}'`)} || lpad(n::text, 12, '0'))::uuid,
      'Query Plan Case ' || n::text,
      'Query plan search text ' || n::text,
      CASE n % 3 WHEN 0 THEN 'cs' WHEN 1 THEN 'sk' ELSE 'pl' END,
      to_tsvector('simple', 'Query plan search text ' || n::text)
    FROM generate_series(1, ${QUERY_PLAN_ROW_COUNT}) AS generated(n)
  `);

  await db.execute(sql`
    INSERT INTO ${caseLawSearchDocumentPreviewPassages}
      (decision_id, generation, ordinal, content, tsv)
    SELECT
      (${sql.raw(`'${DECISION_ID_PREFIX}'`)} || lpad(n::text, 12, '0'))::uuid,
      overlay(overlay(md5('qpg-preview-generation') placing '4' from 13) placing '8' from 17)::uuid, 0,
      'Query plan preview ' || n::text,
      to_tsvector('simple', 'Query plan preview ' || n::text)
    FROM generate_series(1, ${QUERY_PLAN_ROW_COUNT}) AS generated(n)
  `);

  await db.insert(corpusIndexGenerations).values({
    family: "legislation",
    generation: "legislation_v2",
    cluster: "q09",
    manifestDigest: corpusIndexManifestDigest(
      CORPUS_INDEX_MANIFESTS.legislation_v2,
    ),
    status: "building",
  });

  await db.execute(sql`
    INSERT INTO ${corpusIndexProjectionIntents}
      (id, family, generation, entity_id, epoch, fingerprint,
       index_id, status, cancelled_at)
    SELECT
      overlay(overlay(md5('qpg-intent-' || n::text) placing '4' from 13) placing '8' from 17)::uuid,
      CASE WHEN n % 2 = 0 THEN 'case_law' ELSE 'legislation' END,
      CASE WHEN n % 2 = 0 THEN 'case_law_v5' ELSE 'legislation_v2' END,
      CASE WHEN n % 2 = 0 THEN
        (${sql.raw(`'${DECISION_ID_PREFIX}'`)} || lpad(n::text, 12, '0'))::uuid
      ELSE
        (${sql.raw(`'${LEGISLATION_DOCUMENT_ID_PREFIX}'`)} || lpad(n::text, 12, '0'))::uuid
      END,
      1, md5('qpg-fingerprint-' || n::text) || md5('qpg-fingerprint-' || n::text),
      'qpg_index', 'cancelled', TIMESTAMPTZ '2024-01-01 00:00:00+00'
    FROM generate_series(1, ${QUERY_PLAN_ROW_COUNT}) AS generated(n)
  `);

  // A generation's bookkeeping, across three of its indexes.
  await db.execute(sql`
    INSERT INTO ${corpusIndexProjectionDeleteTasks}
      (family, generation, index_id, delete_opstamp, task_created_at,
       cleanup_started_at)
    SELECT
      'case_law', ${CASE_LAW_GENERATION},
      ${CASE_LAW_GENERATION} || '_' ||
        lower(CASE n % 3 WHEN 0 THEN 'CZE' WHEN 1 THEN 'SVK' ELSE 'POL' END),
      n, TIMESTAMPTZ '2024-01-01 00:00:00+00', TIMESTAMPTZ '2024-01-01 00:00:00+00'
    FROM generate_series(1, ${QUERY_PLAN_ROW_COUNT}) AS generated(n)
  `);
  await db.execute(sql`
    INSERT INTO ${corpusIndexProjectionRevisions}
      (family, generation, transaction_id)
    SELECT 'case_law', ${CASE_LAW_GENERATION}, n
    FROM generate_series(1, ${QUERY_PLAN_ROW_COUNT}) AS generated(n)
  `);

  await db.execute(sql`
    INSERT INTO ${legislationIndexJobs}
      (id, document_id, generation, operation, status)
    SELECT
      overlay(overlay(md5('qpg-legislation-index-' || n::text) placing '4' from 13) placing '8' from 17)::uuid,
      (${sql.raw(`'${LEGISLATION_DOCUMENT_ID_PREFIX}'`)} || lpad(n::text, 12, '0'))::uuid,
      'legislation_v2', 'index', 'succeeded'
    FROM generate_series(1, ${QUERY_PLAN_ROW_COUNT}) AS generated(n)
  `);

  await db.execute(sql`
    INSERT INTO ${legislationSearchDocuments}
      (document_id, title, searchable_text, language, tsv)
    SELECT
      (${sql.raw(`'${LEGISLATION_DOCUMENT_ID_PREFIX}'`)} || lpad(n::text, 12, '0'))::uuid,
      'Query Plan Act ' || n::text,
      'Query plan legislation text ' || n::text,
      CASE n % 3 WHEN 0 THEN 'cs' WHEN 1 THEN 'sk' ELSE 'pl' END,
      to_tsvector('simple', 'Query plan legislation text ' || n::text)
    FROM generate_series(1, ${QUERY_PLAN_ROW_COUNT}) AS generated(n)
  `);

  // System audit runs spread over twice the retention window, so the purge
  // cutoff falls mid-table.
  await db.execute(sql`
    INSERT INTO ${systemAuditRuns} (id, actor, subject, counts, created_at)
    SELECT
      gen_random_uuid(),
      'system:file-comparison-sweep',
      'query-plan-run-' || n::text,
      jsonb_build_object('sweptUploads', n),
      ${QUERY_PLAN_SAMPLE.systemAudit.now}::timestamptz
        - make_interval(mins => n * 384)
    FROM generate_series(1, ${QUERY_PLAN_ROW_COUNT}) AS generated(n)
  `);

  // Three refused members for every third decision.
  await db.execute(sql`
    INSERT INTO ${caseLawCorpusTombstones} (location, pack_key, decision_id, reason)
    SELECT
      'pack:qpg-pack-' || (n / 30)::text || '#' || n::text,
      'qpg-pack-' || (n / 30)::text,
      (${sql.raw(`'${DECISION_ID_PREFIX}'`)} || lpad((n - n % 3)::text, 12, '0'))::uuid,
      ${CASE_LAW_CORPUS_TOMBSTONE_REASON.WITHDRAWAL}
    FROM generate_series(1, ${QUERY_PLAN_ROW_COUNT}) AS generated(n)
  `);

  // The decision write triggers leave aggregated population deltas. They fold
  // through the owner, then a self-cancelling backlog of one row per seeded
  // decision gives the queue its corpus-sized shape without moving any count.
  await db.execute(sql`
    DO $seed$
    DECLARE
      fold_done boolean := false;
      attempts integer := 0;
    BEGIN
      WHILE NOT fold_done LOOP
        attempts := attempts + 1;
        IF attempts > 10000 THEN
          RAISE EXCEPTION 'Query-plan population fold did not finish';
        END IF;
        SELECT done INTO STRICT fold_done
        FROM public.fold_case_law_population_counts(2048);
      END LOOP;
    END
    $seed$
  `);
  await db.execute(sql`
    INSERT INTO ${caseLawPopulationDeltas} (kind, country, source_id, value, delta)
    SELECT 'court', 'CZE', ${caseLawSourceId}::uuid, 'Query Plan Court 0',
      CASE WHEN n % 2 = 1 THEN 1 ELSE -1 END
    FROM generate_series(1, ${QUERY_PLAN_ROW_COUNT}) AS generated(n)
    ORDER BY n
  `);

  // A backlog of removals, one begun every second.
  await db.execute(sql`
    INSERT INTO ${corpusAddressHolds} (address, attempted_at, created_at)
    SELECT
      'legal-corpus/packs/jurisdiction=CZE/' || md5('qpg-hold-' || n::text) || md5('qpg-hold-pack-' || n::text) || '.stlpack',
      now(), now() - make_interval(secs => n)
    FROM generate_series(1, ${QUERY_PLAN_ROW_COUNT}) AS generated(n)
  `);

  // Changes from a run of transactions, three per transaction.
  await db.execute(sql`
    INSERT INTO ${corpusChangeLog} (xid, decision_id, family, epoch, op)
    SELECT
      ((1000 + n / 3)::text)::xid8,
      overlay(overlay(md5('qpg-change-' || n::text) placing '4' from 13) placing '8' from 17)::uuid,
      'case_law', n, 'upsert'
    FROM generate_series(1, ${QUERY_PLAN_ROW_COUNT}) AS generated(n)
  `);

  for (const table of PLAN_GUARD_TABLES) {
    await db.execute(sql`ANALYZE ${sql.identifier(table)}`);
  }
  await db.insert(statuteSitemapShards).values([
    { country: "CZE", bucket: "00", total: 1000, lastmod: "2024-01-01" },
    { country: "SVK", bucket: "01", total: 1000, lastmod: "2024-01-01" },
  ]);
  await db.execute(sql`ANALYZE ${statuteSitemapShards}`);

  return { caseLawSourceId, sample: QUERY_PLAN_SAMPLE };
};
