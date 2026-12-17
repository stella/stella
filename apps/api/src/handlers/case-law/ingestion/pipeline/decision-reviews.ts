import { type SQL, sql } from "drizzle-orm";
import * as v from "valibot";

import { EU_ECLI_COURT_REGISTRY } from "@stll/api-contract/case-law-courts";

import { caseLawDecisionReviews, caseLawDecisions } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import {
  decidingRulingOf,
  docketActSchema,
} from "@/api/handlers/case-law/ingestion/eu-deciding-ruling";
import {
  type planDecisionReviews,
  reviewExtractionVersionOf,
} from "@/api/handlers/case-law/ingestion/review-extractors";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { caseNumberKeysMatchSql } from "@/api/lib/case-law/case-number-match-key";
import type { CitationGraphTransaction } from "@/api/lib/case-law/citation-graph-transaction";
import { replayRawWrite } from "@/api/lib/case-law/replay-write";
import { readsDecisionReviews } from "@/api/lib/case-law/review-coverage";
import { executedRows } from "@/api/lib/db/executed-rows";
import { logger } from "@/api/lib/observability/logger";
import type { SystemAuditCounts } from "@/api/lib/system-audit/actors";
import { recordSystemAudit } from "@/api/lib/system-audit/record";

type WriteDecisionReviewsOptions = {
  decisionId: SafeId<"caseLawDecision">;
  country: string;
  /** The identity locked before an update, or null for an insert/preserved identity. */
  previousIdentity: {
    country: string;
    court: string;
    docketFamilyKey: string | null;
  } | null;
  reviews: ReturnType<typeof planDecisionReviews>;
};

const COURT_OF_JUSTICE = EU_ECLI_COURT_REGISTRY.C.name;

const remedyRowSchema = v.object({
  reviewing_decision_id: v.string(),
  reviewer_celex: v.nullable(v.string()),
  reviewed_case_number: v.string(),
  reviewed_decision_id: v.nullable(v.string()),
  unlinked_reason: v.nullable(v.string()),
  acts: v.array(docketActSchema),
});

/**
 * Every remedy against a Court of Justice ruling whose link this write
 * changes, with its new target or the reason it has none: among those the
 * decision brings, those linked to it, and those on its docket, present or
 * previous. Each settles on the ruling that decided the case, or stays
 * unlinked for a typed reason (`eu-deciding-ruling.ts`).
 *
 * A ruling from before 1989 is stored as its publisher printed it, `120/78`
 * or `C-120/78`, and a remedy always keys its docket with the letter, so a
 * docket is matched under both spellings. The acts of one docket are the
 * first-numbered ones, each in at most every EU language.
 */
const resettledRemedies = async (
  tx: CitationGraphTransaction<Transaction>,
  {
    decisionId,
    previousIdentity,
  }: Pick<WriteDecisionReviewsOptions, "decisionId" | "previousIdentity">,
) => {
  const onDocket = (docketFamilyKey: SQL) => sql`
      SELECT review.reviewing_decision_id, review.reviewed_court, review.reviewed_case_number,
        review.reviewed_docket_family_key, review.reviewed_decision_id, review.unlinked_reason
      FROM ${caseLawDecisionReviews} review
      WHERE review.reviewed_court = ${COURT_OF_JUSTICE}
        AND ${docketFamilyKey}`;
  const rows = executedRows(
    await tx.execute(sql`
    WITH affected AS (
      ${onDocket(sql`review.reviewing_decision_id = ${decisionId}::uuid`)}
      UNION
      ${onDocket(sql`review.reviewed_decision_id = ${decisionId}::uuid`)}
      UNION
      ${onDocket(sql`review.reviewed_docket_family_key IN (
        SELECT spelling FROM ${caseLawDecisions} arrived
        CROSS JOIN LATERAL (VALUES (arrived.docket_family_key), ('c-' || arrived.docket_family_key)) AS spellings(spelling)
        WHERE arrived.id = ${decisionId}::uuid AND arrived.court = ${COURT_OF_JUSTICE})`)}
      UNION
      ${onDocket(sql`${previousIdentity?.court ?? null}::text = ${COURT_OF_JUSTICE}
        AND review.reviewed_docket_family_key IN (
          ${previousIdentity?.docketFamilyKey ?? null}::text,
          'c-' || ${previousIdentity?.docketFamilyKey ?? null}::text)`)}
    )
    SELECT review.reviewing_decision_id, reviewer.metadata->>'celex' AS reviewer_celex,
      review.reviewed_case_number, review.reviewed_decision_id, review.unlinked_reason,
      (SELECT COALESCE(jsonb_agg(jsonb_build_object(
          'id', act.id,
          'celex', act.metadata->>'celex',
          'withheld', act.redacted_at IS NOT NULL
            OR jsonb_extract_path_text(act.metadata, '_stellaPartialObservation', 'isListingOnly') IS NOT DISTINCT FROM 'true',
          'procedureType', act.metadata->'procedureType',
          'caseIdentifier', act.metadata->'caseIdentifier',
          'noticeTitle', act.metadata->'noticeTitle')), '[]'::jsonb)
        FROM ${caseLawDecisions} act
        WHERE act.country = 'EU'
          AND act.court = review.reviewed_court
          AND act.docket_family_key IN (
            review.reviewed_docket_family_key,
            regexp_replace(review.reviewed_docket_family_key, '^c-', ''))
          AND act.metadata->>'celex' ~ '^6[0-9]{4}C[JO][0-9]{4}$'
          AND act.metadata->>'celex' IS DISTINCT FROM reviewer.metadata->>'celex'
          AND act.id <> review.reviewing_decision_id) AS acts
    FROM affected review
    INNER JOIN ${caseLawDecisions} reviewer ON reviewer.id = review.reviewing_decision_id`),
  );
  return v.parse(v.array(remedyRowSchema), rows).flatMap((remedy) => {
    const ruling = decidingRulingOf(remedy.acts);
    if (
      ruling.type === "unlinked" &&
      remedy.reviewing_decision_id === decisionId
    ) {
      logger.warn("case_law.eu_review.remedy_unlinked", {
        celex: remedy.reviewer_celex ?? "unknown",
        reason: ruling.reason,
      });
    }
    const settled =
      ruling.type === "linked"
        ? { target: ruling.decisionId, unlinkedReason: null }
        : { target: null, unlinkedReason: ruling.reason };
    return settled.target === remedy.reviewed_decision_id &&
      settled.unlinkedReason === remedy.unlinked_reason
      ? []
      : [
          {
            reviewingDecisionId: remedy.reviewing_decision_id,
            reviewedCaseNumber: remedy.reviewed_case_number,
            ...settled,
          },
        ];
  });
};

/**
 * The reviews this write affects, and the one ruling each resolves to. A
 * two-row candidate cap makes ambiguity explicit instead of picking a row.
 */
const resolvedTargetCtes = ({
  decisionId,
  country,
  previousIdentity,
}: Omit<WriteDecisionReviewsOptions, "reviews">) => [
  {
    name: "affected",
    query: sql`
      SELECT review.*
      FROM ${caseLawDecisionReviews} review
      WHERE review.reviewing_decision_id = ${decisionId}::uuid
      UNION
      SELECT review.*
      FROM ${caseLawDecisionReviews} review
      WHERE review.reviewed_decision_id = ${decisionId}::uuid
      UNION
      SELECT review.*
      FROM ${caseLawDecisionReviews} review
      INNER JOIN ${caseLawDecisions} arrived
        ON review.reviewed_court = arrived.court
        AND review.reviewed_docket_family_key = arrived.docket_family_key
      WHERE arrived.id = ${decisionId}::uuid AND arrived.country = ${country} AND ${readsDecisionReviews(country)}
      UNION
      SELECT review.*
      FROM ${caseLawDecisionReviews} review
      WHERE ${readsDecisionReviews(previousIdentity?.country ?? "")}::boolean
        AND review.reviewed_court = ${previousIdentity?.court ?? null}
        AND review.reviewed_docket_family_key = ${previousIdentity?.docketFamilyKey ?? null}`,
  },
  {
    name: "resolved",
    // sql-perf-allow: index case_law_decisions_republished_ruling_idx, bounded by one country, court and docket family per review
    query: sql`
      SELECT review.reviewing_decision_id, review.reviewed_court,
        review.reviewed_case_number, review.reviewed_decision_date,
        CASE WHEN count(candidate.id) = 1 THEN min(candidate.id::text)::uuid END AS target
      FROM affected review
      LEFT JOIN LATERAL (
        SELECT min(decision.id::text)::uuid AS id
        FROM ${caseLawDecisions} decision
        WHERE decision.country = (SELECT country FROM ${caseLawDecisions} reviewer
          WHERE reviewer.id = review.reviewing_decision_id)
          AND decision.court = review.reviewed_court
          AND decision.docket_family_key = review.reviewed_docket_family_key
          -- An unpinned docket names a judgment. It must not settle on an
          -- order (interim relief, costs) while the judgment is absent.
          AND (decision.country <> 'EU'
            OR decision.metadata->>'celex' = review.reviewed_citation_key
            OR decision.ecli = review.reviewed_citation_key
            OR (${caseNumberKeysMatchSql(sql`decision.citation_key`, sql`review.reviewed_citation_key`)}
              AND decision.metadata->>'celex' ~ '^6[0-9]{4}[CTF]J'))
          AND decision.id <> review.reviewing_decision_id
          AND decision.redacted_at IS NULL
          AND jsonb_extract_path_text(decision.metadata, '_stellaPartialObservation', 'isListingOnly') IS DISTINCT FROM 'true'
          AND (review.reviewed_decision_date IS NULL OR decision.decision_date = review.reviewed_decision_date)
          AND (review.reviewed_sheet_number IS NULL
            OR decision.sheet_number = review.reviewed_sheet_number
            OR decision.case_number ~ ('[-‐‑‒–—−] *' || review.reviewed_sheet_number || '$')
            OR split_part(decision.ecli, '.', array_length(string_to_array(decision.ecli, '.'), 1)) = review.reviewed_sheet_number)
        -- Translations of the same EU act count once, keyed by the work's
        -- CELEX, which every language version carries even where one lacks
        -- the ECLI. Distinct acts on an unpinned docket stay ambiguous.
        GROUP BY COALESCE(CASE WHEN decision.country = 'EU' THEN
          COALESCE(decision.metadata->>'celex', decision.ecli) END, decision.id::text)
        LIMIT 2
      ) candidate ON true
      -- A remedy against a Court of Justice ruling is settled apart
      -- (resettledRemedies).
      WHERE review.reviewed_court <> ${COURT_OF_JUSTICE}
      GROUP BY review.reviewing_decision_id, review.reviewed_court, review.reviewed_case_number, review.reviewed_decision_date`,
  },
];

/**
 * Replay replaces the source decision's extracted edges, then settles both
 * its targets and references affected by this arrival/identity change.
 * Existing graph serialization orders concurrent target arrivals and reviews.
 */
export const writeDecisionReviews = async (
  tx: CitationGraphTransaction<Transaction>,
  {
    decisionId,
    country,
    previousIdentity,
    reviews,
  }: WriteDecisionReviewsOptions,
) => {
  if (
    !readsDecisionReviews(country) &&
    !readsDecisionReviews(previousIdentity?.country ?? "")
  ) {
    return;
  }
  // This invocation is one tenantless reconciliation operation, including lazy reparses.
  const auditSubject = createSafeId<"systemScriptRun">();
  const counts = {
    removedReviews: 0,
    writtenReviews: 0,
    resolvedReviews: 0,
    extractionVersions: 0,
  } satisfies SystemAuditCounts<"system:case-law-review-reconcile">;
  if (!readsDecisionReviews(country)) {
    counts.removedReviews += executedRows(
      await tx.execute(sql`DELETE FROM ${caseLawDecisionReviews}
      WHERE reviewing_decision_id = ${decisionId}::uuid
      RETURNING 1`),
    ).length;

    counts.extractionVersions += executedRows(
      await replayRawWrite({
        table: caseLawDecisions,
        values: { reviewExtractionVersion: null },
        predicate: sql`${caseLawDecisions.id} = ${decisionId}::uuid`,
        operation: { kind: "update" },
        result: { kind: "rows", columns: sql`1` },
      }).execute({ kind: "drizzle", connection: tx }),
    ).length;
  }
  if (readsDecisionReviews(country) && reviews !== null) {
    counts.removedReviews += executedRows(
      await tx.execute(sql`DELETE FROM ${caseLawDecisionReviews} stored
      WHERE reviewing_decision_id = ${decisionId}::uuid
        AND NOT EXISTS (
          SELECT 1 FROM jsonb_to_recordset(${JSON.stringify(reviews)}::text::jsonb)
            AS incoming("reviewedCourt" text, "reviewedCaseNumber" text, "reviewedDecisionDate" date)
          WHERE incoming."reviewedCourt" = stored.reviewed_court
            AND incoming."reviewedCaseNumber" = stored.reviewed_case_number
            AND incoming."reviewedDecisionDate" IS NOT DISTINCT FROM stored.reviewed_decision_date
        )
      RETURNING 1`),
    ).length;
    if (reviews.length > 0) {
      const incoming = sql`SELECT * FROM jsonb_to_recordset(${JSON.stringify(reviews)}::text::jsonb) AS incoming(
          "reviewedCaseNumber" varchar(256), "reviewedCitationKey" varchar(128),
          "reviewedDocketFamilyKey" text, "reviewedCourt" varchar(512),
          "reviewedDecisionDate" date, "reviewedSheetNumber" varchar(32),
          outcome text, source text, "evidenceStatus" text, "openingEvidence" jsonb, "parserVersion" smallint
        )`;
      // An edge already held under the same identity is rewritten only where
      // its evidence changed; a new identity is inserted below.
      counts.writtenReviews += executedRows(
        await replayRawWrite({
          table: caseLawDecisionReviews,
          alias: "stored",
          values: {
            reviewedCitationKey: sql`incoming."reviewedCitationKey"`,
            reviewedDocketFamilyKey: sql`incoming."reviewedDocketFamilyKey"`,
            reviewedDecisionDate: sql`incoming."reviewedDecisionDate"`,
            reviewedSheetNumber: sql`incoming."reviewedSheetNumber"`,
            outcome: sql`incoming.outcome`,
            source: sql`incoming.source`,
            evidenceClassification: sql`incoming."evidenceStatus"`,
            openingEvidence: sql`incoming."openingEvidence"`,
            parserVersion: sql`incoming."parserVersion"`,
          },
          ctes: [{ name: "incoming", query: incoming }],
          operation: { kind: "update", from: sql`incoming` },
          predicate: sql`stored.reviewing_decision_id = ${decisionId}::uuid
            AND stored.reviewed_court = incoming."reviewedCourt"
            AND stored.reviewed_case_number = incoming."reviewedCaseNumber"
            AND COALESCE(stored.reviewed_decision_date, '-infinity'::date)
              = COALESCE(incoming."reviewedDecisionDate", '-infinity'::date)`,
          result: { kind: "rows", columns: sql`1` },
        }).execute({ kind: "drizzle", connection: tx }),
      ).length;
      counts.writtenReviews += executedRows(
        await tx.execute(sql`
        INSERT INTO ${caseLawDecisionReviews} (
          reviewing_decision_id, reviewed_case_number, reviewed_citation_key,
          reviewed_docket_family_key, reviewed_court, reviewed_decision_date,
          reviewed_sheet_number, outcome, source, evidence_classification, opening_evidence, parser_version
        ) SELECT ${decisionId}::uuid, "reviewedCaseNumber", "reviewedCitationKey",
          "reviewedDocketFamilyKey", "reviewedCourt", "reviewedDecisionDate",
          "reviewedSheetNumber", outcome, source, "evidenceStatus", "openingEvidence", "parserVersion"
        FROM (${incoming}) AS incoming
        ON CONFLICT (reviewing_decision_id, reviewed_court, reviewed_case_number, (COALESCE(reviewed_decision_date, '-infinity'::date)))
        DO NOTHING
        RETURNING 1`),
      ).length;
    }

    counts.extractionVersions += executedRows(
      await replayRawWrite({
        table: caseLawDecisions,
        values: { reviewExtractionVersion: reviewExtractionVersionOf(country) },
        predicate: sql`${caseLawDecisions.id} = ${decisionId}::uuid AND ${caseLawDecisions.country} = ${country}`,
        operation: { kind: "update" },
        result: { kind: "rows", columns: sql`1` },
      }).execute({ kind: "drizzle", connection: tx }),
    ).length;
  }

  counts.resolvedReviews += executedRows(
    await replayRawWrite({
      table: caseLawDecisionReviews,
      alias: "review",
      values: { reviewedDecisionId: sql`resolved.target` },
      ctes: resolvedTargetCtes({ decisionId, country, previousIdentity }),
      operation: { kind: "update", from: sql`resolved` },
      predicate: sql`review.reviewing_decision_id = resolved.reviewing_decision_id
        AND review.reviewed_court = resolved.reviewed_court
        AND review.reviewed_case_number = resolved.reviewed_case_number
        AND review.reviewed_decision_date IS NOT DISTINCT FROM resolved.reviewed_decision_date`,
      result: { kind: "rows", columns: sql`1` },
    }).execute({ kind: "drizzle", connection: tx }),
  ).length;
  if (country === "EU" || previousIdentity?.country === "EU") {
    const resettled = await resettledRemedies(tx, {
      decisionId,
      previousIdentity,
    });
    if (resettled.length > 0) {
      counts.resolvedReviews += executedRows(
        await replayRawWrite({
          table: caseLawDecisionReviews,
          alias: "review",
          values: {
            reviewedDecisionId: sql`settled.target`,
            unlinkedReason: sql`settled."unlinkedReason"`,
          },
          operation: {
            kind: "update",
            from: sql`jsonb_to_recordset(${JSON.stringify(resettled)}::text::jsonb)
              AS settled("reviewingDecisionId" uuid, "reviewedCaseNumber" text, target uuid, "unlinkedReason" text)`,
          },
          predicate: sql`review.reviewing_decision_id = settled."reviewingDecisionId"
            AND review.reviewed_court = ${COURT_OF_JUSTICE}
            AND review.reviewed_case_number = settled."reviewedCaseNumber"`,
          result: { kind: "rows", columns: sql`1` },
        }).execute({ kind: "drizzle", connection: tx }),
      ).length;
    }
  }
  await recordSystemAudit(tx, "system:case-law-review-reconcile", {
    subject: auditSubject,
    counts,
  });
};
