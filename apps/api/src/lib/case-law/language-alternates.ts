import { panic } from "better-result";
import { and, asc, eq, inArray, type SQL, sql } from "drizzle-orm";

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
import {
  groupWorkVersionsSql,
  normalizedDecisionLanguageSql,
} from "@/api/lib/case-law/decision-work";
import { redistributableCaseLawSource } from "@/api/lib/case-law/redistribution";
import { publicRowHoldsDocumentFor } from "@/api/lib/case-law/stored-payload";
import { workGroupToken } from "@/api/lib/legal-search/language-group-collapse";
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

export type PublicDecisionLanguageAlternateRow =
  PublicDecisionLanguageAlternate & {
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

const ROUTE_LANGUAGE_PATTERN = "^[a-z]{2,3}(-[a-z0-9]{2,8})*$";

/**
 * Where a row stands in the groups `languageGroupKeys` names: true for a
 * version of its group's work (`groupWorkVersionsSql`), the one rule the
 * citation reads follow too. Two rows of one language in one group are two
 * decisions (one docket key can hold several), and a group past the work
 * ceiling is malformed, so neither offers versions.
 */
const workVersionOfGroupsSql = (languageGroupKeys: readonly string[]): SQL =>
  sql`${publishedCaseLawDecisions.id} IN (
    SELECT work_version.id
      FROM unnest(ARRAY[${sql.join(
        languageGroupKeys.map((key) => sql`${key}`),
        sql`, `,
      )}]::text[]) AS work_key(key)
      CROSS JOIN LATERAL (
        ${groupWorkVersionsSql(sql`work_key.key`)}
      ) work_version
     WHERE work_version.is_version
  )`;

/** A version a public route can serve: its language is one a route spells. */
const routeLanguageSql = sql`${normalizedDecisionLanguageSql(
  publishedCaseLawDecisions.language,
)} ~ ${ROUTE_LANGUAGE_PATTERN}`;

/** The page and the fold read the same public versions in one pass. */
const pageVersionFields = {
  caseNumber: publishedCaseLawDecisions.caseNumber,
  caseNumberType: publishedCaseLawDecisions.caseNumberType,
  slug: publishedCaseLawDecisions.slug,
  country: publishedCaseLawDecisions.country,
  court: publishedCaseLawDecisions.court,
  decisionDate: publishedCaseLawDecisions.decisionDate,
  language: publishedCaseLawDecisions.language,
};

export const pageVersionColumns = () => ({
  id: sql<string>`version.id`,
  caseNumber: sql<string>`version.case_number`,
  caseNumberType: sql<DecisionPrimaryReferenceType>`version.case_number_type`,
  slug: sql<string | null>`version.slug`,
  country: sql<string>`version.country`,
  court: sql<string>`version.court`,
  decisionDate: sql<string | null>`version.decision_date::text`,
  language: sql<string>`version.language`,
  languageGroupKey: sql<string>`work_key.key`,
});

export const readPublicDecisionLanguageAlternatesQuery =
  definePublicLawSharedQuery(
    PUBLIC_LAW_SHARED_QUERY.caseLawLanguageAlternates,
    async (
      tx: Pick<CaseLawPublicReadTransaction, "select">,
      languageGroupKeys: readonly string[],
      countries: readonly string[] | null = PUBLIC_CASE_LAW_PAGE_COUNTRIES,
    ): Promise<PublicDecisionLanguageAlternateRow[]> =>
      await tx
        .select(pageVersionColumns())
        .from(
          sql`unnest(ARRAY[${sql.join(
            languageGroupKeys.map((key) => sql`${key}`),
            sql`, `,
          )}]::text[]) AS work_key(key)
        CROSS JOIN LATERAL (
          ${groupWorkVersionsSql(
            sql`work_key.key`,
            Object.values(pageVersionFields).map((column) => column.name),
          )}
        ) version`,
        )
        .where(
          and(
            sql`version.is_version`,
            countries === null
              ? undefined
              : and(
                  inArray(sql`version.country`, [...countries]),
                  sql`${normalizedDecisionLanguageSql(sql`version.language`)} ~ ${ROUTE_LANGUAGE_PATTERN}`,
                ),
          ),
        )
        .orderBy(sql`work_key.key, version.language, version.id`)
        .limit(
          languageGroupKeys.length *
            LIMITS.caseLawLanguageAlternatesPerGroupMax,
        ),
  );

/**
 * The versions offered beside one decision: its work's, when it is one of
 * them and there is more than one to choose from; else none.
 */
const versionsOfferedTo = <Version extends { id: string }>(
  versions: readonly Version[],
  id: string,
): readonly Version[] =>
  versions.length < 2 || !versions.some((version) => version.id === id)
    ? []
    : versions;

/** Group the query's rows by language group. */
const groupPublicDecisionLanguageAlternates = (
  rows: readonly PublicDecisionLanguageAlternateRow[],
): PublicDecisionLanguageAlternatesByGroup => {
  const groups = new Map<string, PublicDecisionLanguageAlternate[]>();

  for (const { languageGroupKey, ...alternate } of rows) {
    if (
      languageGroupKey === null ||
      alternate.language.trim() !== alternate.language ||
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
      const group =
        languageGroupKey === null ? undefined : groups.get(languageGroupKey);
      return group === undefined ? NO_ALTERNATES : versionsOfferedTo(group, id);
    },
  };
};

/** One search's fold and its page share the versions already read, including empty groups. */
export type DecisionWorkGroups = Map<
  string,
  readonly PublicDecisionLanguageAlternateRow[]
>;
export type ReadDecisionWorkGroupsTogether = TurnBatchedRead<
  string,
  PublicDecisionLanguageAlternateRow[]
>;

type ReadPublicDecisionLanguageAlternatesOptions = {
  caseLawDb: CaseLawPublicReadDb;
  languageGroupKeys: readonly string[];
  readTogether?: ReadDecisionWorkGroupsTogether | undefined;
  groups?: DecisionWorkGroups | undefined;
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

const readDecisionWorkGroups = async ({
  caseLawDb,
  languageGroupKeys,
  readTogether = readUnbatched,
  groups = new Map<string, readonly PublicDecisionLanguageAlternateRow[]>(),
}: ReadPublicDecisionLanguageAlternatesOptions) => {
  const missing = languageGroupKeys.filter((key) => !groups.has(key));
  if (missing.length > 0) {
    const rows = await readTogether({
      scope: ALTERNATES_BATCH_SCOPE,
      items: new Map(missing.map((key) => [key, key])),
      read: async (keys) =>
        await caseLawDb(
          async (tx) =>
            await readPublicDecisionLanguageAlternatesQuery(
              tx,
              [...keys.values()],
              null,
            ),
        ),
    });
    // Namesakes and oversized groups can have no versions. Cache that
    // answer too, and take only our own keys from a shared batch.
    const requested = new Map<string, PublicDecisionLanguageAlternateRow[]>();
    for (const key of missing) {
      requested.set(key, []);
    }
    for (const row of rows) {
      if (row.languageGroupKey !== null) {
        requested.get(row.languageGroupKey)?.push(row);
      }
    }
    for (const [key, versions] of requested) {
      groups.set(key, versions);
    }
  }
  return groups;
};

type RankingWorkGroupsOptions = {
  caseLawDb: CaseLawPublicReadDb;
  hydrated: ReadonlyMap<
    string,
    { languageGroupKey: string | null; canRecur: boolean } | null
  >;
  groups: DecisionWorkGroups;
  excludedGroups: ReadonlySet<string>;
  carry: "published" | "indexed" | "none";
  readGroupsTogether: ReadDecisionWorkGroupsTogether | undefined;
  timeGroupsRead: <T>(run: () => Promise<T>) => Promise<T>;
};

/** Resolve collisions and keys a ranking can carry across windows. */
export const resolveRankingWorkGroups = async ({
  caseLawDb,
  hydrated,
  groups,
  excludedGroups,
  carry,
  readGroupsTogether,
  timeGroupsRead,
}: RankingWorkGroupsOptions) => {
  const seen = new Set<string>();
  const needed = new Set<string>();
  for (const [id, row] of hydrated) {
    const key = row?.languageGroupKey;
    if (row === null || key === null || key === undefined || groups.has(key)) {
      continue;
    }
    const carried =
      excludedGroups.size > 0 &&
      (excludedGroups.has(workGroupToken(id, key)) ||
        excludedGroups.has(workGroupToken(id, null)));
    // A later passage must use the same token even if the index still
    // reports an unshared key. Pins travel even without another passage.
    if (
      seen.has(key) ||
      carried ||
      carry === "published" ||
      (carry === "indexed" && row.canRecur)
    ) {
      needed.add(key);
    }
    seen.add(key);
  }
  if (needed.size > 0) {
    await timeGroupsRead(
      async () =>
        await readDecisionWorkGroups({
          caseLawDb,
          languageGroupKeys: [...needed],
          groups,
          readTogether: readGroupsTogether,
        }),
    );
  }
};

/** A work can contain versions outside the countries the page may offer. */
export const readPublicDecisionLanguageAlternatesByGroup = async (
  options: ReadPublicDecisionLanguageAlternatesOptions,
): Promise<PublicDecisionLanguageAlternatesByGroup> => {
  const groups = await readDecisionWorkGroups(options);
  return publicDecisionPageAlternates(
    [...new Set(options.languageGroupKeys)].flatMap(
      (key) => groups.get(key) ?? panic("Missing requested decision group"),
    ),
  );
};

export const publicDecisionPageAlternates = (
  rows: readonly PublicDecisionLanguageAlternateRow[],
) =>
  groupPublicDecisionLanguageAlternates(
    rows
      .filter((row) =>
        PUBLIC_CASE_LAW_PAGE_COUNTRIES.some(
          (country) => country === row.country,
        ),
      )
      .map(
        ({
          id,
          caseNumber,
          caseNumberType,
          country,
          court,
          slug,
          decisionDate,
          language,
          languageGroupKey,
        }) => ({
          id,
          caseNumber,
          caseNumberType,
          country,
          court,
          slug,
          decisionDate,
          language,
          languageGroupKey,
        }),
      ),
  );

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

/**
 * The language versions offered beside one decision, read with whether each
 * holds its document; empty unless there is a choice. The same versions a
 * page offers for it (`readPublicDecisionLanguageAlternatesQuery`).
 */
export const listPublicDecisionLanguageAlternates = async ({
  tx,
  decisionId,
  languageGroupKey,
  countries,
}: {
  tx: CaseLawPublicReadTransaction;
  decisionId: string;
  languageGroupKey: string | null;
  countries: readonly string[];
}): Promise<
  readonly (PublicDecisionLanguageAlternate & { hasDocument: boolean })[]
> => {
  if (languageGroupKey === null) {
    return [];
  }
  const versions = await tx
    .select({
      id: publishedCaseLawDecisions.id,
      caseNumber: publishedCaseLawDecisions.caseNumber,
      caseNumberType: publishedCaseLawDecisions.caseNumberType,
      slug: publishedCaseLawDecisions.slug,
      country: publishedCaseLawDecisions.country,
      court: publishedCaseLawDecisions.court,
      decisionDate: publishedCaseLawDecisions.decisionDate,
      language: publishedCaseLawDecisions.language,
      hasDocument: publicRowHoldsDocumentFor(publishedCaseLawDecisions),
    })
    .from(publishedCaseLawDecisions)
    .innerJoin(
      caseLawSources,
      eq(caseLawSources.id, publishedCaseLawDecisions.sourceId),
    )
    .where(
      and(
        redistributableCaseLawSource,
        workVersionOfGroupsSql([languageGroupKey]),
        inArray(publishedCaseLawDecisions.country, [...countries]),
        routeLanguageSql,
      ),
    )
    .orderBy(
      asc(publishedCaseLawDecisions.language),
      asc(publishedCaseLawDecisions.id),
    )
    .limit(LIMITS.caseLawLanguageAlternatesPerGroupMax);
  return versionsOfferedTo(versions, decisionId);
};
