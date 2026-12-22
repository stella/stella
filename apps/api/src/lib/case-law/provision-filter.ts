import { and, eq, inArray, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import * as v from "valibot";

// parser-output-unchanged: list operations retain element order, numeric bounds and predicate ordering.
import { allOf } from "@/api/db/predicates";
import {
  caseLawProvisionCitations,
  caseLawSources,
  publishedCaseLawDecisions,
} from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import type {
  CaseLawPublicReadDb,
  CaseLawPublicReadTransaction,
} from "@/api/lib/case-law-public-read-db";
import { extractedSentencesShownSql } from "@/api/lib/case-law/decision-text-availability";
import {
  orderedProvisionAnchorSubtreeSql,
  provisionAnchorSubtreeSql,
} from "@/api/lib/case-law/provision-anchor-lineage";
import { redistributableCaseLawSource } from "@/api/lib/case-law/redistribution";
import { DatabaseError } from "@/api/lib/errors/tagged-errors";
import { runWithPublicReadStatementTimeout } from "@/api/lib/legal-search/public-read-timeout-context";
import { LIMITS } from "@/api/lib/limits";
import { getPgErrorCode, PG_ERROR } from "@/api/lib/pg-error";

const pathValueSchema = v.optional(
  v.pipe(v.string(), v.minLength(1), v.maxLength(8)),
);

/**
 * A provision a search is narrowed to: the decisions whose recorded provision
 * links cite it or anything under it. Each level the caller names narrows,
 * and a level left out matches every value of it: `§ 316` matches a link to
 * `§ 316 odst. 2`, `§ 316 odst. 2` does not match `§ 316 odst. 1`, and
 * `§ 265b písm. g)` matches `§ 265b odst. 1 písm. g)` as well as
 * `§ 265b písm. g)`.
 *
 * Two parts, one per job. `anchor` is the seek: the anchor of the levels
 * named from the section down without a gap (`par_265b` for
 * `§ 265b písm. g)`, `par_316-odst_2` for `§ 316 odst. 2`). Its subtree is one
 * byte-ordered range of the links' work-subtree index
 * ({@link provisionAnchorSubtreeSql}), so every read seeks the provision's
 * own links, never every link of its act; a civil code has millions. The
 * named levels below the section are then compared by column within that
 * range, which is what lets an omitted level stay a wildcard.
 *
 * Built by {@link caseLawProvisionFilterOf} from a resolved citation.
 */
export const caseLawProvisionFilterSchema = v.object({
  jurisdiction: v.optional(v.literal("EU")),
  work: v.pipe(v.string(), v.minLength(1), v.maxLength(64)),
  anchor: v.pipe(v.string(), v.minLength(1), v.maxLength(256)),
  subsection: pathValueSchema,
  letter: pathValueSchema,
  point: pathValueSchema,
});

export type CaseLawProvisionFilter = v.InferOutput<
  typeof caseLawProvisionFilterSchema
>;

type ProvisionScopeOptions = {
  /** The citing decisions' country; EU targets override the link jurisdiction. */
  jurisdiction: string;
  provision: CaseLawProvisionFilter;
};

/** The jurisdiction the provision's links are stored under. */
export const linkJurisdictionOf = ({
  jurisdiction,
  provision,
}: ProvisionScopeOptions): string => provision.jurisdiction ?? jurisdiction;

/**
 * A path value as links store it: lowercase, no leading zeros, the form the
 * citation resolver mints. A caller spelling `G` or `02` reads the same link.
 */
const canonicalPathValue = (value: string) =>
  value.toLowerCase().replace(/^0+(?=\d)/u, "");

const canonicalLevel = (value: string | null) =>
  value === null ? null : canonicalPathValue(value);

/** A cited provision path, outermost level first. */
export type CitedProvisionPath = {
  unit: "article" | "section";
  section: number;
  sectionSuffix: string | null;
  subsection: string | null;
  letter: string | null;
  point: string | null;
};

/**
 * The filter for a resolved citation. The path is canonicalised here, once,
 * before anything is derived from it, so the seek anchor and the compared
 * levels always spell a value the way links store it (`(01)` reads as `1`);
 * no caller can hand over an anchor minted from another spelling.
 *
 * The seek anchor is minted, by the citation grammar's own `anchorOf`, from
 * the levels named from the section down without a gap; a level after the
 * first one the citation leaves out is compared by column instead, so a gap
 * never narrows the range past the links stored with the level filled in.
 */
export const caseLawProvisionFilterOf = ({
  jurisdiction,
  work,
  path,
  anchorOf,
}: {
  jurisdiction?: "EU";
  work: string;
  path: CitedProvisionPath;
  /**
   * The citation grammar's anchor for a canonical path, or null where the
   * grammar's profile cannot spell it: the filter is then refused, never
   * built on an anchor minted from an unchecked path.
   */
  anchorOf: (path: CitedProvisionPath) => string | null;
}): CaseLawProvisionFilter | null => {
  const canonical: CitedProvisionPath = {
    unit: path.unit,
    section: path.section,
    sectionSuffix: canonicalLevel(path.sectionSuffix),
    subsection: canonicalLevel(path.subsection),
    letter: canonicalLevel(path.letter),
    point: canonicalLevel(path.point),
  };
  const { subsection, letter, point } = canonical;
  const seek: CitedProvisionPath = {
    ...canonical,
    letter: subsection === null ? null : letter,
    point: subsection === null || letter === null ? null : point,
  };
  const anchor = anchorOf(seek);
  if (anchor === null) {
    return null;
  }
  return {
    ...(jurisdiction === undefined ? {} : { jurisdiction }),
    work,
    anchor,
    ...(subsection === null ? {} : { subsection }),
    ...(letter === null ? {} : { letter }),
    ...(point === null ? {} : { point }),
  };
};

/**
 * The jurisdiction, the work and the anchor range: the work-subtree index's
 * whole key. `ordered` selects the byte-ordered range form that an index scan
 * in anchor order can stop within.
 */
const provisionBaseConditions = (
  scope: ProvisionScopeOptions,
  access?: "ordered",
): SQL[] => {
  const link = caseLawProvisionCitations;
  const linkJurisdiction = linkJurisdictionOf(scope);
  return [
    sql`${link.jurisdiction} = ${linkJurisdiction}`,
    sql`${link.workIdentifier} = ${scope.provision.work}`,
    (access === "ordered"
      ? orderedProvisionAnchorSubtreeSql
      : provisionAnchorSubtreeSql)(link.anchor, {
      jurisdiction: linkJurisdiction,
      anchor: scope.provision.anchor,
    }),
  ];
};

/**
 * The named levels below the anchor: what a link inside the anchor subtree
 * must also carry to cite the provision, compared by column.
 */
const provisionLevelConditions = ({
  provision,
}: ProvisionScopeOptions): SQL[] => {
  const link = caseLawProvisionCitations;
  const conditions: SQL[] = [];
  if (provision.subsection !== undefined) {
    conditions.push(
      sql`${link.subsection} = ${canonicalPathValue(provision.subsection)}`,
    );
  }
  if (provision.letter !== undefined) {
    conditions.push(
      sql`${link.letter} = ${canonicalPathValue(provision.letter)}`,
    );
  }
  if (provision.point !== undefined) {
    conditions.push(
      sql`${link.point} = ${canonicalPathValue(provision.point)}`,
    );
  }
  return conditions;
};

/**
 * The named levels below the anchor, and for an EU act the citing country:
 * what a link inside the anchor subtree must also carry to cite the
 * provision. The bounded probe classifies its slice by these and the exact
 * predicate filters by them, so both read one membership rule.
 */
const provisionHierarchyConditions = (scope: ProvisionScopeOptions): SQL[] => {
  const link = caseLawProvisionCitations;
  const conditions = provisionLevelConditions(scope);
  if (scope.provision.jurisdiction === "EU") {
    // EU target identity does not name the citing country. Keep an id set and
    // its broad-set warning within the requested country's published corpus.
    conditions.push(sql`EXISTS (
      SELECT 1 FROM ${publishedCaseLawDecisions}
      INNER JOIN ${caseLawSources} ON ${caseLawSources.id} = ${publishedCaseLawDecisions.sourceId}
      WHERE ${publishedCaseLawDecisions.id} = ${link.decisionId}
        AND ${publishedCaseLawDecisions.country} = ${scope.jurisdiction}
        AND ${redistributableCaseLawSource}
    )`);
  }
  return conditions;
};

/**
 * The link rows that cite the provision or one under it. The base conditions
 * are the work-subtree index's whole key, so every read of a provision's
 * citing decisions seeks that provision's own links; the named levels are
 * compared within them.
 */
const provisionLinkConditions = (
  scope: ProvisionScopeOptions,
  access?: "ordered",
): SQL[] => [
  ...provisionBaseConditions(scope, access),
  ...provisionHierarchyConditions(scope),
];

const provisionAnchorConditions = (scope: ProvisionScopeOptions): SQL[] =>
  provisionBaseConditions(scope, "ordered");

/**
 * Whether the corpus records any citation of the provision's act. A filter
 * on an act no link names answers an exact 0 that says only that the act's
 * citations were never extracted, so a caller asks this before reading one.
 * One probe of the work index's leading key.
 */
export const readProvisionWorkLinked = async (
  tx: CaseLawPublicReadTransaction,
  scope: ProvisionScopeOptions,
): Promise<boolean> => {
  const link = caseLawProvisionCitations;
  const rows = await tx
    .select({ decisionId: link.decisionId })
    .from(link)
    .where(
      and(
        eq(link.jurisdiction, linkJurisdictionOf(scope)),
        eq(link.workIdentifier, scope.provision.work),
      ),
    )
    .limit(1);
  return rows.length > 0;
};

/**
 * What one bounded probe of a decision's links proved: a citing link, no
 * citing link at all, or neither within the probe's row budget, with the last
 * link it examined.
 */
export type ProvisionLinkReadOutcome =
  | { type: "match" }
  | { type: "noMatch" }
  | { type: "incomplete"; after: { spanStart: number; anchor: string } };

/**
 * Whether the correlated decision cites the provision, reading at most
 * {@link LIMITS.caseLawProvisionLinkProbeMax} of its links in the provision's
 * subtree. Correlated on the decision id, which leads the decision subtree
 * index, so the probe costs a short index range per candidate rather than a
 * scan of the work's links. OFFSET 0 prevents decorrelation into every citing
 * decision before the ranked page can apply its LIMIT.
 *
 * The walk orders and resumes on `(anchor COLLATE "C", span_start)`. That
 * pair is unique within a decision: the links' unique index is
 * `(decision_id, span_start, anchor)` and the database collation is
 * deterministic, so anchors equal under it are equal byte-wise. A strict
 * continuation therefore never skips a tied link.
 */
export const provisionLinkReadOutcomeSql = ({
  decisionId,
  after,
  ...scope
}: ProvisionScopeOptions & {
  /** The decision id the predicate is correlated with. */
  decisionId: SQL;
  /** The last physical link examined by an earlier request. */
  after?: { anchor: string; spanStart: number };
}): SQL<ProvisionLinkReadOutcome> => {
  const link = caseLawProvisionCitations;
  const rangeConditions: SQL[] = [
    sql`${link.decisionId} = ${decisionId}`,
    ...provisionBaseConditions(scope, "ordered"),
  ];
  const hierarchyConditions = provisionHierarchyConditions(scope);
  const hierarchyPredicate =
    hierarchyConditions.length === 0
      ? sql`TRUE`
      : sql.join(hierarchyConditions, sql` AND `);
  const probeMax = LIMITS.caseLawProvisionLinkProbeMax;

  const afterCondition =
    after === undefined
      ? sql``
      : sql`AND (${link.anchor} COLLATE "C", ${link.spanStart}) >
          (${after.anchor} COLLATE "C", ${after.spanStart})`;

  return sql<ProvisionLinkReadOutcome>`(
    SELECT CASE
      WHEN TRUE = ANY((array_agg(
        slice.matches ORDER BY slice.anchor COLLATE "C", slice.span_start
      ))[1:${probeMax}])
        THEN jsonb_build_object('type', 'match')
      WHEN count(*) <= ${probeMax} THEN jsonb_build_object('type', 'noMatch')
      ELSE jsonb_build_object(
        'type', 'incomplete',
        'after', jsonb_build_object(
          'anchor', (array_agg(
            slice.anchor ORDER BY slice.anchor COLLATE "C", slice.span_start
          ))[${probeMax}],
          'spanStart', (array_agg(
            slice.span_start ORDER BY slice.anchor COLLATE "C", slice.span_start
          ))[${probeMax}]
        )
      )
    END
    FROM (
      SELECT ${link.anchor} AS anchor, ${link.spanStart} AS span_start,
        (${hierarchyPredicate}) AS matches
      FROM ${link}
      WHERE ${sql.join(rangeConditions, sql` AND `)}
        ${afterCondition}
      ORDER BY ${link.anchor} COLLATE "C", ${link.spanStart}
      LIMIT ${probeMax + 1} OFFSET 0
    ) slice
  )`;
};

/**
 * Whether the correlated decision cites the provision: the exact membership
 * rule, with no row budget. With `after`, it reads only the links after the
 * position an incomplete probe stopped at, so a probe's outcome and this
 * continuation together decide what the predicate decides without `after`.
 * One statement resolves every continuation a hydrated page carries, so the
 * statement count does not grow with the rows or with the probe rounds each
 * would need.
 */
export const provisionLinkMatchSql = ({
  decisionId,
  after,
  ...scope
}: ProvisionScopeOptions & {
  /** The decision id the predicate is correlated with. */
  decisionId: SQL;
  /** The last physical link an incomplete probe examined. */
  after?: { anchor: SQL; spanStart: SQL };
}): SQL<boolean> => {
  const link = caseLawProvisionCitations;
  const afterCondition =
    after === undefined
      ? sql``
      : sql`AND (${link.anchor} COLLATE "C", ${link.spanStart}) >
        (${after.anchor} COLLATE "C", ${after.spanStart})`;
  return sql<boolean>`EXISTS (
    SELECT 1 FROM ${link}
    WHERE ${link.decisionId} = ${decisionId}
      AND ${sql.join(provisionLinkConditions(scope, "ordered"), sql` AND `)}
      ${afterCondition}
  )`;
};

/**
 * A complete small set, a scope too wide to hand over as one, or a scope the
 * read could not finish within its budget, which says nothing about how widely
 * the provision is cited. The last two are both read candidate by candidate.
 */
export type CaseLawProvisionScope =
  | { type: "decisions"; decisionIds: readonly SafeId<"caseLawDecision">[] }
  | { type: "broad" }
  | { type: "unread" };

type ProvisionScopeReadOptions = ProvisionScopeOptions & {
  /** Citing decisions of the requested country handed over as an id set. */
  idSetMax?: number;
  /** Physical links of the anchor subtree one scope read may examine. */
  linkScanMax?: number;
};

/**
 * The physical links a scope read examines: the anchor subtree in index
 * order, at most `linkScanMax + 1` of them, each with whether its named
 * levels match. The LIMIT sits on the physical rows, before deduplication,
 * level matching or publication joins, so the subtree index stops at the
 * scan budget however many links the provision has.
 */
export const provisionScopeLinksQuery = (
  tx: CaseLawPublicReadTransaction,
  scope: ProvisionScopeOptions & { linkScanMax?: number },
) => {
  const levels = provisionLevelConditions(scope);
  return tx
    .select({
      decisionId: caseLawProvisionCitations.decisionId,
      matches: sql<boolean>`(${
        levels.length === 0 ? sql`TRUE` : sql.join(levels, sql` AND `)
      })`.as("matches"),
    })
    .from(caseLawProvisionCitations)
    .where(allOf(provisionAnchorConditions(scope)))
    .orderBy(
      caseLawProvisionCitations.jurisdiction,
      caseLawProvisionCitations.workIdentifier,
      sql`${caseLawProvisionCitations.anchor} COLLATE "C"`,
    )
    .limit((scope.linkScanMax ?? LIMITS.caseLawProvisionScopeLinkScanMax) + 1);
};

/**
 * The decisions citing a provision in the requested country, or `broad` when
 * a complete set would not fit. Two budgets, each counting what it bounds:
 *
 * - `linkScanMax` bounds the physical links read, once: an anchor subtree
 *   with more links is broad on that one walk, with no count before it and
 *   no second walk after it.
 * - `idSetMax` counts only citing decisions the request could list: links
 *   whose named levels match, from published, redistributable decisions of
 *   the requested country. Links of other countries (an EU act is cited
 *   everywhere), of other levels under a gapped anchor, repeated links of one
 *   decision and links of unpublished decisions never spend it.
 */
export const readCaseLawProvisionScope = async (
  tx: CaseLawPublicReadTransaction,
  {
    idSetMax = LIMITS.caseLawProvisionIdSetMax,
    linkScanMax = LIMITS.caseLawProvisionScopeLinkScanMax,
    ...scope
  }: ProvisionScopeReadOptions,
): Promise<CaseLawProvisionScope> => {
  const links = await provisionScopeLinksQuery(tx, {
    ...scope,
    linkScanMax,
  });
  if (links.length > linkScanMax) {
    return { type: "broad" };
  }
  const citing = [
    ...new Set(
      links.filter(({ matches }) => matches).map((link) => link.decisionId),
    ),
  ];
  if (citing.length === 0) {
    return { type: "decisions", decisionIds: [] };
  }
  const rows = await tx
    .select({ decisionId: publishedCaseLawDecisions.id })
    .from(publishedCaseLawDecisions)
    .innerJoin(
      caseLawSources,
      eq(caseLawSources.id, publishedCaseLawDecisions.sourceId),
    )
    .where(
      and(
        inArray(publishedCaseLawDecisions.id, citing),
        eq(publishedCaseLawDecisions.country, scope.jurisdiction),
        redistributableCaseLawSource,
      ),
    )
    .limit(idSetMax + 1);
  return rows.length > idSetMax
    ? { type: "broad" }
    : {
        type: "decisions",
        decisionIds: rows.map(({ decisionId }) => decisionId),
      };
};

/**
 * {@link readCaseLawProvisionScope} in a transaction of its own, each
 * statement capped by `LIMITS.caseLawProvisionScopeStatementBudgetMs`. A
 * statement the cap cancels answers `unread`: the candidate path needs no set,
 * answers correctly and says it is not exhaustive, so a slow scope read costs
 * the request its cap and not the budget of the search it was only choosing a
 * path for. Any other failure stays the failure it was.
 *
 * Its own transaction because a cancelled statement ends the transaction it
 * ran in, which must not be the one a page is read from.
 */
export const readCaseLawProvisionScopeWithinBudget = async (
  caseLawDb: CaseLawPublicReadDb,
  options: ProvisionScopeReadOptions,
): Promise<CaseLawProvisionScope> =>
  await runWithPublicReadStatementTimeout(
    { budgetMs: LIMITS.caseLawProvisionScopeStatementBudgetMs },
    async () =>
      await caseLawDb(
        async (tx) => await readCaseLawProvisionScope(tx, options),
      ),
  ).catch(async (error: unknown) =>
    getPgErrorCode(error) === PG_ERROR.QUERY_CANCELED
      ? ({ type: "unread" } as const)
      : await Promise.reject(
          error instanceof Error
            ? error
            : new DatabaseError({
                message: "Provision scope read rejected with a non-Error value",
                cause: error,
              }),
        ),
  );

/**
 * The first sentence of each decision that cites the provision, in text
 * order: what a provision-only list shows as the reason each decision is on
 * it.
 */
export const readProvisionCitingSentences = async (
  tx: CaseLawPublicReadTransaction,
  scope: ProvisionScopeOptions,
  decisionIds: readonly SafeId<"caseLawDecision">[],
): Promise<Map<string, string>> => {
  if (decisionIds.length === 0) {
    return new Map();
  }
  const link = caseLawProvisionCitations;
  const rows = await tx
    .select({
      decisionId: link.decisionId,
      // The earliest citing sentence in text order; the public read
      // transaction exposes only `select`, so DISTINCT ON is a grouped read.
      sentence: sql<string>`(array_agg(${link.sentenceText} ORDER BY ${link.spanStart}, ${link.anchor}))[1]`,
    })
    .from(link)
    // A sentence is read from its decision's text: none while it is not shown
    // or the row no longer holds the document it was cut from.
    .innerJoin(
      publishedCaseLawDecisions,
      and(
        eq(publishedCaseLawDecisions.id, link.decisionId),
        extractedSentencesShownSql(publishedCaseLawDecisions),
      ),
    )
    .where(
      allOf([
        inArray(link.decisionId, decisionIds),
        ...provisionLinkConditions(scope),
      ]),
    )
    .groupBy(link.decisionId)
    // One row per decision, by the grouping.
    .limit(decisionIds.length);
  return new Map(rows.map((row) => [String(row.decisionId), row.sentence]));
};
