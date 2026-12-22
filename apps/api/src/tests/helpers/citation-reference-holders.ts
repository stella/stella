/**
 * Every decision holding one reference's identity, read the way the
 * resolver's candidate join matches them: the typed identifier (with a
 * source's pre-retype rows, `identifierTypeReadSql`), and the legacy
 * key bridge for a case-number or untyped reference whose holder has no
 * case-number identifier under that key. Only a holder that may answer a
 * citation at all is read (`resolvableHolderSql`); jurisdiction, time, self,
 * language grouping and the cap are `resolveDecisionReference`'s.
 *
 * The sheet and court facts and the folded decision type come from the
 * resolver's own SQL fragments, so a test comparing the two statements of the
 * doctrine compares their rules, not two spellings of a pattern or a fold.
 * Whether the holder's source numbers across kinds comes from the manifests.
 */

import { panic } from "better-result";
import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";

import { ACROSS_KINDS_REFERENCE_NUMBER_ADAPTER_KEYS } from "@stll/case-law-ingestion-core/adapter-manifest";

import {
  caseLawDecisionIdentifiers,
  caseLawDecisions,
  caseLawSources,
} from "@/api/db/schema";
import type {
  ReferenceHolder,
  ResolvableReference,
} from "@/api/handlers/case-law/citations/reference-resolution";
import { courtNameKeySql } from "@/api/lib/case-law/citation-court-hint";
import {
  decisionTypeKeySql,
  groupHoldsSeveralRulingsSql,
  holderAnswersSheetSql,
  publishedHolderSql,
  resolvableHolderSql,
} from "@/api/lib/case-law/citation-resolution";
import { canonicalDecisionIdSql } from "@/api/lib/case-law/decision-alias";
import { identifierTypeReadSql } from "@/api/lib/case-law/identifier-retypes";
import { brandPersistedCaseLawDecisionId } from "@/api/lib/safe-id-boundaries";
import { isRecord } from "@/api/lib/type-guards";

/** A reference in the columns a citation row stores it under. */
export type StoredReference = ResolvableReference & {
  normalizedValue: string | null;
};

type HolderReader = {
  execute: (query: SQL) => Promise<{ rows: unknown[] }>;
};

const textOrNull = (value: unknown): string | null =>
  typeof value === "string" ? value : null;

export const readReferenceHolders = async (
  db: HolderReader,
  { citationKey, identifierType, normalizedValue, hints }: StoredReference,
): Promise<ReferenceHolder[]> => {
  if (citationKey === null) {
    return [];
  }
  const sheet = sql`${hints.sheetNumber}::varchar`;
  const court = sql`${hints.court}::varchar`;
  const type = sql`${identifierType}::varchar`;
  const key = sql`${citationKey}::varchar`;
  const result = await db.execute(sql`
    SELECT d.id::text AS id,
           d.country,
           d.decision_date::text AS decision_date,
           d.court,
           ${decisionTypeKeySql(sql.raw("d"))} AS decision_type_key,
           d.language,
           d.language_group_key,
           ${publishedHolderSql("d")} AS is_published,
           ${groupHoldsSeveralRulingsSql(sql.raw("d.language_group_key"))} AS several_rulings,
           coalesce(
             ${holderAnswersSheetSql({ holder: sql.raw("d"), sheetNumber: sheet, familyKey: key })},
             false
           ) AS answers_sheet,
           coalesce(
             ${court} IS NOT NULL
             AND ${courtNameKeySql(sql.raw("d.court"))} = ${courtNameKeySql(court)},
             false
           ) AS sits_at_court,
           source.adapter_key
      FROM ${caseLawDecisions} d
      LEFT JOIN ${caseLawSources} source ON source.id = d.source_id
     WHERE ${resolvableHolderSql(sql.raw("d"))}
       AND d.id IN (
             SELECT ${canonicalDecisionIdSql(sql.raw("holder.id"))}
               FROM ${caseLawDecisionIdentifiers} identifier
               JOIN ${caseLawDecisions} holder
                 ON holder.id = identifier.decision_id
              WHERE ${identifierTypeReadSql({
                identifier: sql.raw("identifier"),
                holder: sql.raw("holder"),
                citationType: type,
              })}
                AND identifier.normalized_value
                      = coalesce(${normalizedValue}::varchar, ${key})
             UNION
             SELECT ${canonicalDecisionIdSql(sql.raw("bridged.id"))}
               FROM ${caseLawDecisions} bridged
              WHERE (${type} IS NULL OR ${type} = 'case-number')
                AND bridged.citation_key = ${key}
                AND NOT EXISTS (
                  SELECT 1
                    FROM ${caseLawDecisionIdentifiers} existing
                   WHERE existing.decision_id = bridged.id
                     AND existing.type = 'case-number'
                     AND existing.normalized_value = ${key}
                )
           )
  `);
  return result.rows.map((row) => {
    if (!isRecord(row) || typeof row["id"] !== "string") {
      return panic("expected a holder row with an id");
    }
    return {
      decisionId: brandPersistedCaseLawDecisionId(row["id"]),
      jurisdiction: textOrNull(row["country"]),
      decisionDate: textOrNull(row["decision_date"]),
      court: textOrNull(row["court"]),
      decisionTypeKey: textOrNull(row["decision_type_key"]),
      language: String(row["language"]),
      languageGroupKey: textOrNull(row["language_group_key"]),
      isPublished: row["is_published"] === true,
      sharesGroupWithOtherRulings: row["several_rulings"] === true,
      answersPrintedSheet: row["answers_sheet"] === true,
      sitsAtPrintedCourt: row["sits_at_court"] === true,
      // From the manifests, not the resolver's fragment, so the parity test
      // holds that fragment to the declared scope.
      numbersAcrossKinds: ACROSS_KINDS_REFERENCE_NUMBER_ADAPTER_KEYS.some(
        (adapterKey) => adapterKey === row["adapter_key"],
      ),
    };
  });
};
