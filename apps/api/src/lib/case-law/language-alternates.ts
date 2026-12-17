import { and, asc, eq, inArray, lte, sql } from "drizzle-orm";

import { PUBLIC_CASE_LAW_PAGE_COUNTRIES } from "@stll/api-contract/case-law-launch-readiness";
import { pickCaseLawLanguageVersion } from "@stll/api-contract/case-law-reading-languages";
import {
  readUnbatched,
  type TurnBatchedRead,
} from "@stll/concurrency/turn-batched-read";
import type { DecisionPrimaryReferenceType } from "@stll/legal-ast/decision-identifier";

import { caseLawSources, publishedCaseLawDecisions } from "@/api/db/schema";
import type {
  CaseLawPublicReadDb,
  CaseLawPublicReadTransaction,
} from "@/api/lib/case-law-public-read-db";
import { normalizePublicDecisionLanguage } from "@/api/lib/case-law/decision-language";
import { redistributableCaseLawSource } from "@/api/lib/case-law/redistribution";
import { publicRowHoldsDocumentFor } from "@/api/lib/case-law/stored-payload";
import { LIMITS } from "@/api/lib/limits";
import {
  definePublicLawSharedQuery,
  PUBLIC_LAW_SHARED_QUERY,
} from "@/api/lib/public-law-shared-query";
import { brandPersistedCaseLawDecisionId } from "@/api/lib/safe-id-boundaries";

/**
 * One language version of a decision, with everything its own public route
 * needs. Court and slug are per version: a judgment's court name is stored in
 * each language, and each version carries its own slug.
 */
export type PublicDecisionLanguageAlternate = {
  caseNumber: string;
  caseNumberType: DecisionPrimaryReferenceType;
  country: string;
  court: string;
  decisionDate: string | null;
  id: string;
  language: string;
  slug: string | null;
};

type PublicDecisionLanguageAlternateRow = PublicDecisionLanguageAlternate & {
  languageGroupKey: string | null;
};

/**
 * The versions of a page of decisions, by language group. A decision with one
 * language, or none in the corpus, offers nothing to choose from: that is the
 * domain's empty state, not a missing invariant. Neither does a decision its
 * group's versions do not list: it shares its language with another decision
 * of the group, so it is a judgment of its own (`decision-work.ts`).
 */
export type PublicDecisionLanguageAlternatesByGroup = {
  alternatesFor: (decision: {
    id: string;
    languageGroupKey: string | null;
  }) => readonly PublicDecisionLanguageAlternate[];
};

const NO_ALTERNATES: readonly PublicDecisionLanguageAlternate[] = [];

/** The same lower-case, hyphenated form the public routes use for a language. */
const normalizedLanguageSql = sql<string>`replace(lower(${publishedCaseLawDecisions.language}), '_', '-')`;
const ROUTE_LANGUAGE_PATTERN = "^[a-z]{2,3}(-[a-z0-9]{2,8})*$";

/**
 * Every redistributable language version in the given groups: the rows whose
 * route-safe normalized language no other row of the group holds, at most
 * `caseLawLanguageAlternatesPerGroupMax` per group. Two rows of one language
 * in one group are two decisions (one docket key can hold several), so
 * neither is a version of the others (`decision-work.ts`). Both bounds are applied
 * per group in the database, so a malformed or over-merged key can neither
 * make this public read unbounded nor starve the other groups on the page.
 */
export const readPublicDecisionLanguageAlternatesQuery =
  definePublicLawSharedQuery(
    PUBLIC_LAW_SHARED_QUERY.caseLawLanguageAlternates,
    async (
      tx: Pick<CaseLawPublicReadTransaction, "select">,
      languageGroupKeys: readonly string[],
      countries: readonly string[] = PUBLIC_CASE_LAW_PAGE_COUNTRIES,
    ): Promise<PublicDecisionLanguageAlternateRow[]> => {
      const versions = tx
        .select({
          id: publishedCaseLawDecisions.id,
          caseNumber: publishedCaseLawDecisions.caseNumber,
          caseNumberType: publishedCaseLawDecisions.caseNumberType,
          slug: publishedCaseLawDecisions.slug,
          country: publishedCaseLawDecisions.country,
          court: publishedCaseLawDecisions.court,
          decisionDate: publishedCaseLawDecisions.decisionDate,
          language: publishedCaseLawDecisions.language,
          languageGroupKey: publishedCaseLawDecisions.languageGroupKey,
          languageVersions: sql<number>`count(*) over (
            partition by ${publishedCaseLawDecisions.languageGroupKey}, ${normalizedLanguageSql}
          )`.as("language_versions"),
        })
        .from(publishedCaseLawDecisions)
        .innerJoin(
          caseLawSources,
          eq(caseLawSources.id, publishedCaseLawDecisions.sourceId),
        )
        .where(
          and(
            inArray(publishedCaseLawDecisions.languageGroupKey, [
              ...languageGroupKeys,
            ]),
            inArray(publishedCaseLawDecisions.country, [...countries]),
            redistributableCaseLawSource,
            sql`${normalizedLanguageSql} ~ ${ROUTE_LANGUAGE_PATTERN}`,
          ),
        )
        .as("versions");
      const capped = tx
        .select({
          id: versions.id,
          caseNumber: versions.caseNumber,
          caseNumberType: versions.caseNumberType,
          slug: versions.slug,
          country: versions.country,
          court: versions.court,
          decisionDate: versions.decisionDate,
          language: versions.language,
          languageGroupKey: versions.languageGroupKey,
          groupRank: sql<number>`row_number() over (
            partition by ${versions.languageGroupKey}
            order by ${versions.language}, ${versions.id}
          )`.as("group_rank"),
        })
        .from(versions)
        .where(eq(versions.languageVersions, 1))
        .as("capped");
      return await tx
        .select({
          id: capped.id,
          caseNumber: capped.caseNumber,
          caseNumberType: capped.caseNumberType,
          slug: capped.slug,
          country: capped.country,
          court: capped.court,
          decisionDate: capped.decisionDate,
          language: capped.language,
          languageGroupKey: capped.languageGroupKey,
        })
        .from(capped)
        .where(
          lte(capped.groupRank, LIMITS.caseLawLanguageAlternatesPerGroupMax),
        )
        .orderBy(
          asc(capped.languageGroupKey),
          asc(capped.language),
          asc(capped.id),
        )
        // Exactly the per-group ceilings summed; states the bound the window
        // filter above already guarantees.
        .limit(
          languageGroupKeys.length *
            LIMITS.caseLawLanguageAlternatesPerGroupMax,
        );
    },
  );

/**
 * Group the query's rows by language group. The query already yields only
 * languages one row of the group holds; a group with a single such version
 * is not a multilingual decision and offers no alternates.
 */
const groupPublicDecisionLanguageAlternates = (
  rows: readonly PublicDecisionLanguageAlternateRow[],
): PublicDecisionLanguageAlternatesByGroup => {
  const groups = new Map<string, PublicDecisionLanguageAlternate[]>();

  for (const { languageGroupKey, ...alternate } of rows) {
    if (
      languageGroupKey === null ||
      normalizePublicDecisionLanguage(alternate.language) === null
    ) {
      continue;
    }
    let group = groups.get(languageGroupKey);
    if (group === undefined) {
      group = [];
      groups.set(languageGroupKey, group);
    }
    group.push(alternate);
  }

  return {
    alternatesFor: ({ id, languageGroupKey }) => {
      if (languageGroupKey === null) {
        return NO_ALTERNATES;
      }
      const group = groups.get(languageGroupKey);
      return group === undefined ||
        group.length < 2 ||
        !group.some((alternate) => alternate.id === id)
        ? NO_ALTERNATES
        : group;
    },
  };
};

type ReadPublicDecisionLanguageAlternatesOptions = {
  caseLawDb: CaseLawPublicReadDb;
  languageGroupKeys: readonly string[];
  /**
   * Joins the reads other pages of one call make in the same turn, so they
   * cost one statement together. Absent: this page reads alone.
   */
  readTogether?:
    | TurnBatchedRead<string, PublicDecisionLanguageAlternatesByGroup>
    | undefined;
};

/**
 * The version of a decision to read instead of it, if any: the reading order
 * (`pickCaseLawLanguageVersion`) of a caller who asked for one language and
 * nothing else, so only a version in that language replaces the decision. A
 * decision already in the language stays itself, and one missing from its
 * own group's public list is left for the read gate to answer: it names no
 * alternate.
 */
export const preferredLanguageVersionId = ({
  id,
  language,
  alternates,
  preferred,
}: {
  id: string;
  language: string;
  alternates: readonly PublicDecisionLanguageAlternate[];
  preferred: string;
}): string | undefined => {
  if (!alternates.some((alternate) => alternate.id === id)) {
    return undefined;
  }
  const picked = pickCaseLawLanguageVersion([{ id, language }, ...alternates], {
    // Versions are compared by language, never by region: of two regional
    // versions of one language, the first listed stands.
    readingLanguages: [preferred.split("-")[0] ?? preferred],
  });
  return picked === null || picked.id === id ? undefined : picked.id;
};

/**
 * For each decision that has a version in `language` other than itself, the
 * id of that version. A decision with none is absent from the answer.
 */
export const readPreferredLanguageVersionIds = async ({
  caseLawDb,
  decisionIds,
  language: preferred,
}: {
  caseLawDb: CaseLawPublicReadDb;
  decisionIds: readonly string[];
  language: string;
}): Promise<ReadonlyMap<string, string>> => {
  const decisions = await caseLawDb(
    async (tx) =>
      await tx
        .select({
          id: publishedCaseLawDecisions.id,
          language: publishedCaseLawDecisions.language,
          languageGroupKey: publishedCaseLawDecisions.languageGroupKey,
        })
        .from(publishedCaseLawDecisions)
        .where(
          inArray(
            publishedCaseLawDecisions.id,
            decisionIds.map((id) => brandPersistedCaseLawDecisionId(id)),
          ),
        )
        .limit(decisionIds.length),
  );
  const alternates = await readPublicDecisionLanguageAlternatesByGroup({
    caseLawDb,
    languageGroupKeys: [
      ...new Set(
        decisions.flatMap(({ languageGroupKey }) =>
          languageGroupKey === null ? [] : [languageGroupKey],
        ),
      ),
    ],
  });
  const versions = new Map<string, string>();
  for (const { id, language, languageGroupKey } of decisions) {
    const version = preferredLanguageVersionId({
      id,
      language,
      alternates: alternates.alternatesFor({ id, languageGroupKey }),
      preferred,
    });
    if (version !== undefined) {
      versions.set(id, version);
    }
  }
  return versions;
};

/** Every page's groups are read the same way: one scope for the whole call. */
const ALTERNATES_BATCH_SCOPE = "language-alternates";

/** Alternates for a page of hits, keyed by language group. */
export const readPublicDecisionLanguageAlternatesByGroup = async ({
  caseLawDb,
  languageGroupKeys,
  readTogether = readUnbatched,
}: ReadPublicDecisionLanguageAlternatesOptions): Promise<PublicDecisionLanguageAlternatesByGroup> => {
  if (languageGroupKeys.length === 0) {
    return groupPublicDecisionLanguageAlternates([]);
  }
  // A batch's answer holds other pages' groups too; a page asks only for its own.
  return await readTogether({
    scope: ALTERNATES_BATCH_SCOPE,
    items: new Map(languageGroupKeys.map((key) => [key, key])),
    read: async (keys) =>
      groupPublicDecisionLanguageAlternates(
        await caseLawDb(
          async (tx) =>
            await readPublicDecisionLanguageAlternatesQuery(tx, [
              ...keys.values(),
            ]),
        ),
      ),
  });
};

/**
 * Alternates for rows read inside an open transaction: the group keys of a
 * page as selected (nulls and repeats included), one read for all of them.
 */
export const readPublicDecisionLanguageAlternatesInTx = async (
  tx: Pick<CaseLawPublicReadTransaction, "select">,
  languageGroupKeys: readonly (string | null)[],
  countries: readonly string[] = PUBLIC_CASE_LAW_PAGE_COUNTRIES,
): Promise<PublicDecisionLanguageAlternatesByGroup> => {
  const keys = [
    ...new Set(languageGroupKeys.filter((key): key is string => key !== null)),
  ];
  return groupPublicDecisionLanguageAlternates(
    keys.length === 0
      ? []
      : await readPublicDecisionLanguageAlternatesQuery(tx, keys, countries),
  );
};

/** The language versions of one decision; empty unless there is a choice. */
export const listPublicDecisionLanguageAlternates = async ({
  tx,
  languageGroupKey,
  countries,
}: {
  tx: CaseLawPublicReadTransaction;
  languageGroupKey: string | null;
  countries: readonly string[];
}): Promise<
  readonly (PublicDecisionLanguageAlternate & { hasDocument: boolean })[]
> => {
  if (languageGroupKey === null) {
    return [];
  }
  // Only this single-group detail query inspects payload presence. Rank it
  // before language deduplication so a textless duplicate cannot hide text.
  const versions = tx
    .select({
      id: publishedCaseLawDecisions.id,
      caseNumber: publishedCaseLawDecisions.caseNumber,
      caseNumberType: publishedCaseLawDecisions.caseNumberType,
      slug: publishedCaseLawDecisions.slug,
      country: publishedCaseLawDecisions.country,
      court: publishedCaseLawDecisions.court,
      decisionDate: publishedCaseLawDecisions.decisionDate,
      language: publishedCaseLawDecisions.language,
      hasDocument: publicRowHoldsDocumentFor(publishedCaseLawDecisions).as(
        "has_document",
      ),
      languageRank: sql<number>`row_number() over (
        partition by ${normalizedLanguageSql}
        order by ${publicRowHoldsDocumentFor(publishedCaseLawDecisions)} desc, ${publishedCaseLawDecisions.id}
      )`.as("language_rank"),
    })
    .from(publishedCaseLawDecisions)
    .innerJoin(
      caseLawSources,
      eq(caseLawSources.id, publishedCaseLawDecisions.sourceId),
    )
    .where(
      and(
        eq(publishedCaseLawDecisions.languageGroupKey, languageGroupKey),
        inArray(publishedCaseLawDecisions.country, [...countries]),
        redistributableCaseLawSource,
        sql`${normalizedLanguageSql} ~ ${ROUTE_LANGUAGE_PATTERN}`,
      ),
    )
    .as("detail_versions");
  const rows = await tx
    .select({
      id: versions.id,
      caseNumber: versions.caseNumber,
      caseNumberType: versions.caseNumberType,
      slug: versions.slug,
      country: versions.country,
      court: versions.court,
      decisionDate: versions.decisionDate,
      language: versions.language,
      hasDocument: versions.hasDocument,
    })
    .from(versions)
    .where(eq(versions.languageRank, 1))
    .orderBy(asc(versions.language), asc(versions.id))
    .limit(LIMITS.caseLawLanguageAlternatesPerGroupMax);
  return rows.length < 2 ? [] : rows;
};
