import { sql } from "drizzle-orm";

import { parseIntegerToken } from "@stll/agent-input/numeric-token";
import type { CaseLawJurisdiction } from "@stll/api-contract/case-law-jurisdictions";
import {
  DECISION_IDENTIFIER_TYPES,
  type DecisionIdentifierType,
} from "@stll/legal-ast/decision-identifier";

import {
  caseLawDecisionIdentifiers,
  caseLawSources,
  publishedCaseLawDecisions,
} from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import type { CaseLawPublicReadTransaction } from "@/api/lib/case-law-public-read-db";
import { caseNumberKeysMatchSql } from "@/api/lib/case-law/case-number-match-key";
import { courtNameKeySql } from "@/api/lib/case-law/citation-court-hint";
import {
  CITATION_DECISION_TYPE_HINT_FAMILIES,
  CITATION_DECISION_TYPE_HINTS,
} from "@/api/lib/case-law/citation-decision-type-hint";
import {
  decisionTypeArray,
  decisionTypeKeySql,
  holderAnswersSheetSql,
  holderSheetColumnsSql,
} from "@/api/lib/case-law/citation-resolution-sql";
import {
  CITATION_CANDIDATE_SCAN_CAP,
  MERITS_DECISION_TYPES,
  PROCEDURAL_DECISION_TYPES,
} from "@/api/lib/case-law/citation-resolution-status";
import { canonicalDecisionIdSql } from "@/api/lib/case-law/decision-alias";
import { CASE_LAW_SURFACE_COUNTRIES } from "@/api/lib/case-law/public-subject";
import { redistributableCaseLawSourceFor } from "@/api/lib/case-law/redistribution-sql";
import { executedRows } from "@/api/lib/db/executed-rows";
import { brandPersistedCaseLawDecisionId } from "@/api/lib/safe-id-boundaries";
import { isRecord } from "@/api/lib/type-guards";

export type PublishedDecisionReferenceProbe = {
  position: number;
  type: DecisionIdentifierType;
  key: string;
  country: CaseLawJurisdiction;
  before: string | null;
  date: string | null;
  court: string | null;
  typeHint: string | null;
  sheet: string | null;
};

export type PublishedDecisionReferenceOutcome =
  | {
      position: number;
      status: "resolved";
      decisionId: SafeId<"caseLawDecision">;
    }
  | { position: number; status: "ambiguous" }
  | { position: number; status: "unresolved" };

const toCount = (value: unknown): number => {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : 0;
  }
  if (typeof value === "string") {
    return parseIntegerToken(value, { sign: "unsigned" }).unwrapOr(0);
  }
  return 0;
};

const parsePublishedDecisionOutcomes = (
  result: unknown,
): PublishedDecisionReferenceOutcome[] => {
  const outcomes: PublishedDecisionReferenceOutcome[] = [];
  for (const row of executedRows(result)) {
    if (!isRecord(row)) {
      continue;
    }
    const position = toCount(row["position"]);
    const decisionId = row["decision_id"];
    const n = toCount(row["n"]);
    if (typeof decisionId === "string" && decisionId.length > 0) {
      outcomes.push({
        position,
        status: "resolved",
        decisionId: brandPersistedCaseLawDecisionId(decisionId),
      });
    } else if (n > 1) {
      outcomes.push({ position, status: "ambiguous" });
    } else {
      outcomes.push({ position, status: "unresolved" });
    }
  }
  return outcomes;
};

const HINT_FAMILY_JSON = JSON.stringify(
  CITATION_DECISION_TYPE_HINTS.map((hint) => ({
    hint,
    decision_types: CITATION_DECISION_TYPE_HINT_FAMILIES[hint],
  })),
);

/**
 * The decisions that state the reference `b`. As in `citation-resolution.ts`,
 * a case number is read from the identifier rows and from the key of a
 * decision that has no such row yet. The two are UNION branches so that each
 * keeps its own index, and they meet before anything is judged: one decision
 * stated by both is one candidate, and every condition on what may answer
 * holds for either.
 */
export const decisionsStatingReferenceSql = () => sql`
  SELECT identifier.decision_id
    FROM ${caseLawDecisionIdentifiers} identifier
   WHERE identifier.type = b.type
     AND ${caseNumberKeysMatchSql(sql.raw("identifier.normalized_value"), sql.raw("b.key"))}
  UNION ALL
  SELECT keyed.id
    FROM ${publishedCaseLawDecisions} keyed
   WHERE b.type = ${DECISION_IDENTIFIER_TYPES.CASE_NUMBER}
     AND ${caseNumberKeysMatchSql(sql.raw("keyed.citation_key"), sql.raw("b.key"))}
`;

/**
 * Resolve a batch of decision references against published, redistributable
 * decisions using the shared SQL building blocks and tiered adjudication
 * doctrine of `citation-resolution.ts`.
 */
export const resolvePublishedDecisionReferences = async (
  tx: CaseLawPublicReadTransaction,
  probes: readonly PublishedDecisionReferenceProbe[],
): Promise<PublishedDecisionReferenceOutcome[]> => {
  if (probes.length === 0) {
    return [];
  }
  const pageCountriesSql = sql`ARRAY[${sql.join(
    CASE_LAW_SURFACE_COUNTRIES.pages.map((country) => sql`${country}`),
    sql`, `,
  )}]::varchar[]`;
  // sql-perf-allow: bounded by language_group_key index on published_case_law_decisions and CITATION_CANDIDATE_SCAN_CAP
  const result: unknown = await tx.execute(sql`
    WITH hint_family(hint, decision_types) AS (
      SELECT h.hint, h.decision_types
        FROM jsonb_to_recordset(${HINT_FAMILY_JSON}::text::jsonb)
          AS h(hint varchar, decision_types varchar[])
    ),
    batch AS (
      SELECT q.position,
             q.type,
             q.key,
             q.country,
             q.before,
             q.date AS cited_decision_date,
             q.court AS cited_court_hint,
             q."typeHint" AS cited_decision_type_hint,
             q.sheet AS cited_sheet_number
        FROM jsonb_to_recordset(${JSON.stringify(probes)}::text::jsonb)
          AS q(
            position integer,
            type text,
            key text,
            country text,
            before date,
            date date,
            court text,
            "typeHint" text,
            sheet text
          )
    ),
    candidates AS (
      SELECT b.position,
             m.n,
             m.sole_id,
             m.merits_id,
             m.hinted_id,
             m.court_id,
             m.sheet_id,
             m.date_id,
             (
                   m.n > 1
               AND m.n < ${CITATION_CANDIDATE_SCAN_CAP}
               AND b.cited_sheet_number IS NOT NULL
               AND m.sheet_n = 1
             ) AS sheet_matched,
             (
                   m.n > 1
               AND m.n < ${CITATION_CANDIDATE_SCAN_CAP}
               AND b.cited_decision_date IS NOT NULL
               AND m.date_n = 1
             ) AS date_matched,
             (m.sheet_n > 1 OR m.date_n > 1) AS identity_contradicted,
             (
                   m.n > 1
               AND m.n < ${CITATION_CANDIDATE_SCAN_CAP}
               AND m.hinted_n = 1
             ) AS hinted,
             (
                   m.n > 1
               AND m.n < ${CITATION_CANDIDATE_SCAN_CAP}
               AND m.hinted_n <> 1
               AND m.court_n = 1
             ) AS court_hinted,
             (
                   m.n > 1
               AND m.n < ${CITATION_CANDIDATE_SCAN_CAP}
               AND m.hinted_n <= 1
               AND m.courts = 1
               AND m.merits_n = 1
               AND m.procedural_n = m.n - 1
             ) AS one_file
        FROM batch b
        LEFT JOIN hint_family hf ON hf.hint = b.cited_decision_type_hint
        LEFT JOIN LATERAL (
          SELECT count(*)::int AS n,
                 (array_agg(k.id))[1] AS sole_id,
                 count(DISTINCT k.court)::int AS courts,
                 count(*) FILTER (
                   WHERE ${decisionTypeKeySql(sql.raw("k"))} = ANY (hf.decision_types)
                 )::int AS hinted_n,
                 (array_agg(k.id) FILTER (
                   WHERE ${decisionTypeKeySql(sql.raw("k"))} = ANY (hf.decision_types)
                 ))[1] AS hinted_id,
                 count(*) FILTER (
                   WHERE b.cited_court_hint IS NOT NULL
                     AND ${courtNameKeySql(sql.raw("k.court"))}
                       = ${courtNameKeySql(sql.raw("b.cited_court_hint"))}
                 )::int AS court_n,
                 (array_agg(k.id) FILTER (
                   WHERE b.cited_court_hint IS NOT NULL
                     AND ${courtNameKeySql(sql.raw("k.court"))}
                       = ${courtNameKeySql(sql.raw("b.cited_court_hint"))}
                 ))[1] AS court_id,
                 count(*) FILTER (WHERE k.answers_sheet)::int AS sheet_n,
                 (array_agg(k.id) FILTER (WHERE k.answers_sheet))[1] AS sheet_id,
                 count(*) FILTER (
                   WHERE b.cited_decision_date IS NOT NULL
                     AND k.decision_date = b.cited_decision_date
                 )::int AS date_n,
                 (array_agg(k.id) FILTER (
                   WHERE b.cited_decision_date IS NOT NULL
                     AND k.decision_date = b.cited_decision_date
                 ))[1] AS date_id,
                 count(*) FILTER (
                   WHERE ${decisionTypeKeySql(sql.raw("k"))} = ANY (${decisionTypeArray(MERITS_DECISION_TYPES)})
                 )::int AS merits_n,
                 (array_agg(k.id) FILTER (
                   WHERE ${decisionTypeKeySql(sql.raw("k"))} = ANY (${decisionTypeArray(MERITS_DECISION_TYPES)})
                 ))[1] AS merits_id,
                 count(*) FILTER (
                   WHERE ${decisionTypeKeySql(sql.raw("k"))} = ANY (${decisionTypeArray(PROCEDURAL_DECISION_TYPES)})
                 )::int AS procedural_n
            FROM (
              SELECT holder.*,
                     ${holderAnswersSheetSql({
                       holder: sql.raw("holder"),
                       sheetNumber: sql.raw("b.cited_sheet_number"),
                       familyKey: sql.raw("b.key"),
                     })} AS answers_sheet
                FROM (
                  SELECT DISTINCT ON (candidate.work_key)
                         candidate.id,
                         candidate.court,
                         candidate.decision_type,
                         candidate.ecli,
                         candidate.decision_date,
                         ${holderSheetColumnsSql(sql.raw("candidate"))}
                    FROM (
                      SELECT cited.id,
                             cited.court,
                             cited.decision_type,
                             cited.ecli,
                             cited.decision_date,
                             cited.language,
                             ${holderSheetColumnsSql(sql.raw("cited"))},
                             CASE
                               WHEN cited.language_group_key IS NULL
                                 THEN 'decision:' || cited.id::text
                               WHEN EXISTS (
                                 SELECT 1
                                   FROM ${publishedCaseLawDecisions} ruling
                                  WHERE ruling.language_group_key = cited.language_group_key
                                  GROUP BY lower(coalesce(ruling.language, ''))
                                 HAVING count(*) > 1
                               )
                                 THEN 'decision:' || cited.id::text
                               ELSE 'group:' || cited.language_group_key
                             END AS work_key
                        FROM (${decisionsStatingReferenceSql()}) stating
                        JOIN ${publishedCaseLawDecisions} cited
                          ON cited.id = ${canonicalDecisionIdSql(sql.raw("stating.decision_id"))}
                        JOIN ${caseLawSources} src
                          ON src.id = cited.source_id
                       WHERE cited.country = b.country
                         AND cited.country = ANY (${pageCountriesSql})
                         AND ${redistributableCaseLawSourceFor(sql.raw("src.descriptor"))}
                         AND (b.before IS NULL OR cited.decision_date < b.before)
                    ) candidate
                   ORDER BY candidate.work_key,
                            candidate.language,
                            candidate.id
                   LIMIT ${CITATION_CANDIDATE_SCAN_CAP}
                ) holder
            ) k
        ) m ON true
    )
    SELECT c.position,
           CASE
             WHEN c.n = 1 THEN c.sole_id
             WHEN c.sheet_matched THEN c.sheet_id
             WHEN c.date_matched THEN c.date_id
             WHEN c.identity_contradicted THEN NULL
             WHEN c.hinted THEN c.hinted_id
             WHEN c.court_hinted THEN c.court_id
             WHEN c.one_file THEN c.merits_id
           END AS decision_id,
           c.n
      FROM candidates c
     ORDER BY c.position
  `);

  return parsePublishedDecisionOutcomes(result);
};
