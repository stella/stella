// parser-output-unchanged: [case-law-citations] Only the reads of stored versions and edges change. Extraction still uses languageGroupWorkKey.
/**
 * The work a decision row belongs to: one judgment, however many language
 * versions of it the corpus holds.
 *
 * Every language version (manifestation) of a decision is its own
 * `case_law_decisions` row, and every citation row belongs to one of them:
 * the version whose text printed it, and on the cited side the version the
 * resolver chose for the citing language. Counted per row, a judgment cited
 * by one Czech and one German judgment reads "1" in each language, and the
 * references a version's text carries are listed only on that version. A
 * citation read is a read about the judgment, so it anchors on the work and
 * counts each citation of the work once. This module is the one place that
 * says which rows are one work and which citation rows are one citation;
 * `case-law-citation-work-anchor.test.ts` keeps citation reads from anchoring
 * on a single row anywhere else.
 *
 * **Which rows are one work.** Rows sharing `language_group_key` are versions
 * of one judgment, with one exception: the key falls back to the source's
 * docket where a decision has no ECLI, and one docket can hold several
 * decisions. Two rows of one language in one group are therefore distinct
 * decisions, never one work. A row is a version of a multilingual work only
 * when every member has a nonempty language that occurs exactly once among
 * the group's public rows, languages compared as the public routes spell them
 * (lower case, hyphenated); any other row is a work of its own. The relation
 * is an equivalence, so every member computes the same member set and every
 * member reads the same citations. A group holding more published rows than
 * `DECISION_WORK_MANIFESTATIONS_MAX`, whichever sources may redistribute
 * them, is treated as malformed: each of its rows stands alone, which keeps
 * the read bounded without picking a subset. The ceiling counts every
 * published row because the group index answers it alone; a row whose source
 * withholds it is still a member of its group, and a ceiling over public rows
 * would read every withheld row of a key to find the public ones.
 * `isWorkVersionSql` states the rule for one row and `groupWorkVersionsSql`
 * for a whole group: the citation reads here and the language versions a page
 * offers (`language-alternates.ts`) read the group form, the search fold
 * (`workGroupKeySql`) the row form, and `citation-work.db.test.ts` binds both
 * to one oracle.
 *
 * **Which citation rows are one citation.** Each version of the citing
 * judgment carries its own rows for the same references. An edge's identity is
 * its citing work, its kind, and what it names: the cited work when it is
 * resolved, else its printed text. Of the versions holding an identity, the
 * one with the lowest decision id owns it, and all of that version's rows with
 * the identity are canonical (two mentions in one text stay two rows); the
 * other versions' rows are duplicates. The cited work rather than a printed
 * key is the identity for a resolved edge, because the public reader holds no
 * grant on the stored citation keys and because a version that resolved the
 * reference must not lose the edge to one that did not. Rivals are probed
 * through the citing versions' own outgoing rows (`case_law_citations_citing_page_idx`),
 * which are small, never through the cited side.
 */
import { panic } from "better-result";
import { and, asc, eq, gt, sql } from "drizzle-orm";
import type { SQL, SQLWrapper } from "drizzle-orm";

import { compareCodeUnit } from "@stll/collation";

import {
  caseLawCitations,
  caseLawSources,
  publishedCaseLawDecisions,
} from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import type { CaseLawPublicReadTransaction } from "@/api/lib/case-law-public-read-db";
import type { CitationDirection } from "@/api/lib/case-law/citation-vocabulary";
import type { DoctrineTreatment } from "@/api/lib/case-law/doctrine";
import type { RedistributableDecisionSubject } from "@/api/lib/case-law/public-subject";
import { redistributableCaseLawSourceFor } from "@/api/lib/case-law/redistribution";
import { outerColumnReference } from "@/api/lib/db/outer-column-reference";
import { readBounded } from "@/api/lib/db/read-bounded";
import { LIMITS } from "@/api/lib/limits";
import { brandPersistedCaseLawDecisionId } from "@/api/lib/safe-id-boundaries";

/**
 * The judgment a row names by its stored grouping alone: its language group,
 * else the row itself. The resolver keeps one candidate per such key, and
 * moves a link between its rows only where no two share a language
 * (`groupHoldsSeveralRulingsSql`); reads narrow it with the same-language
 * guard in `decisionWorkMembersSql`.
 */
export const languageGroupWorkKey = ({
  decisionId,
  languageGroupKey,
}: {
  decisionId: string;
  languageGroupKey: string | null;
}): string =>
  languageGroupKey === null
    ? `decision:${decisionId}`
    : `group:${languageGroupKey}`;

/** `languageGroupWorkKey` over a row the statement reads. */
export const languageGroupWorkKeySql = ({
  id,
  languageGroupKey,
}: {
  id: SQLWrapper;
  languageGroupKey: SQLWrapper;
}): SQL<string> =>
  sql<string>`CASE
             WHEN ${languageGroupKey} IS NULL
               THEN 'decision:' || ${id}::text
             ELSE 'group:' || ${languageGroupKey}
           END`;

/** Public rows of one group a work may span; more marks the group malformed. */
export const DECISION_WORK_MANIFESTATIONS_MAX =
  LIMITS.caseLawLanguageAlternatesPerGroupMax;

/** A decision language as the public routes spell it: lower case, hyphenated. */
export const normalizedDecisionLanguageSql = (language: SQLWrapper): SQL =>
  sql`replace(lower(${language}), '_', '-')`;

/**
 * The published rows of the group `languageGroupKey` names, whatever their
 * source, under the alias `as`: the FROM and WHERE of a read the group index
 * answers alone.
 */
const publishedGroupRowsSql = (
  as: string,
  languageGroupKey: SQLWrapper,
): SQL => sql`
        FROM ${publishedCaseLawDecisions} ${sql.identifier(as)}
       WHERE ${sql.identifier(as)}.language_group_key = ${languageGroupKey}`;

/**
 * The public rows (published, from a redistributable source) of the group
 * `languageGroupKey` names, under the alias `as`: the FROM and WHERE of a
 * read over them.
 */
const publicGroupRowsSql = (as: string, languageGroupKey: SQLWrapper): SQL => {
  const row = sql.identifier(as);
  const source = sql.identifier(`${as}_source`);
  return sql`
        FROM ${publishedCaseLawDecisions} ${row}
        JOIN ${caseLawSources} ${source}
          ON ${source}.id = ${row}.source_id
         AND ${redistributableCaseLawSourceFor(sql`${source}.descriptor`)}
       WHERE ${row}.language_group_key = ${languageGroupKey}`;
};

const hasVersionLanguageSql = (normalized: SQLWrapper) =>
  sql<boolean>`btrim(${normalized}) <> ''`;

type WorkVersionRow = {
  id: SQLWrapper;
  languageGroupKey: SQLWrapper;
  language: SQLWrapper;
};

/**
 * Whether a public row is a version of its group's multilingual work: its
 * group holds at most `DECISION_WORK_MANIFESTATIONS_MAX` published rows and
 * no other public row holds its language. Every language of a work occurring
 * once is what makes the members one equivalence class, so a row reading its
 * own group and a page reading many groups agree on every member.
 *
 * Asked of one row by two bounded probes of the group index, and never by a
 * read that sorts the group, so a search can ask it of every candidate and a
 * facet of every match. The size probe runs first, on the index alone, and
 * fetches one row past the ceiling: a group that fills it is malformed
 * whichever rows came back, so the answer never depends on which subset the
 * scan returned, and the namesake probe after it reads at most the ceiling.
 * Rows a reader may not show (another country, a language no route spells,
 * a source that withholds them) still count toward the ceiling: they are
 * members of the group whether or not a page shows them.
 */
export const isWorkVersionSql = (
  { id, languageGroupKey, language }: WorkVersionRow,
  sibling?: Pick<WorkVersionRow, "id" | "language">,
): SQL<boolean> => {
  // For a pair known to share a key, check the size once and look for
  // either namesake in the same pass over the public group.
  const rows =
    sibling === undefined ? [{ id, language }] : [{ id, language }, sibling];
  return sql<boolean>`CASE
    WHEN ${languageGroupKey} IS NULL THEN false
    WHEN NOT (${sql.join(
      rows.map((row) =>
        hasVersionLanguageSql(normalizedDecisionLanguageSql(row.language)),
      ),
      sql` AND `,
    )}) THEN false
    WHEN ${groupOverflowsSql(languageGroupKey)} THEN false
    ELSE NOT EXISTS (
      SELECT 1 ${publicGroupRowsSql("work_namesake", languageGroupKey)}
         AND (${sql.join(rows.map(namesakeOfSql), sql` OR `)})
    )
  END`;
};

/** Whether the group holds more published rows than one work may span. */
const groupOverflowsSql = (languageGroupKey: SQLWrapper): SQL<boolean> =>
  sql<boolean>`EXISTS (
      SELECT 1 ${publishedGroupRowsSql("work_overflow", languageGroupKey)}
      OFFSET ${DECISION_WORK_MANIFESTATIONS_MAX}
    )`;

const namesakeOfSql = ({
  id,
  language,
}: Pick<WorkVersionRow, "id" | "language">) =>
  sql`(work_namesake.id <> ${id}
    AND ${normalizedDecisionLanguageSql(sql`work_namesake.language`)}
      = ${normalizedDecisionLanguageSql(language)})`;

/**
 * The public rows of the group `languageGroupKey` names (an expression, which
 * may name a column of the enclosing statement), each with `is_version`:
 * `isWorkVersionSql`, read for the whole group at once. The read is bounded
 * without an order, one published row past the ceiling: a group that fills it
 * has overflowed, and otherwise it holds the whole group, so counting a
 * language among its public rows is probing the group for a namesake. Kept a
 * count rather than a probe per row so a read of a group costs one pass over
 * it.
 */
export const groupWorkVersionsSql = (
  languageGroupKey: SQLWrapper,
  columns: readonly string[] = [],
): SQL => {
  // A page can carry its fields through the bounded read instead of looking
  // up every version again by id. Membership alone only needs the id.
  const fields = (alias: string) =>
    sql.join(
      columns.map(
        (column) => sql`, ${sql.identifier(alias)}.${sql.identifier(column)}`,
      ),
    );
  const isPublic = redistributableCaseLawSourceFor(
    sql`group_row_source.descriptor`,
  );
  return sql`
  SELECT counted_group.id, counted_group.is_version${fields("counted_group")}
    FROM (
      SELECT bounded_group.id${fields("bounded_group")},
             ${isPublic} AS is_public,
             count(*) OVER () <= ${DECISION_WORK_MANIFESTATIONS_MAX}
               AND ${hasVersionLanguageSql(sql`bounded_group.normalized_language`)}
               AND count(*) FILTER (WHERE ${isPublic})
                 OVER (PARTITION BY bounded_group.normalized_language) = 1
               AS is_version
        FROM (
          SELECT group_row.id${fields("group_row")},
                 group_row.source_id,
                 ${normalizedDecisionLanguageSql(sql`group_row.language`)} AS normalized_language
            ${publishedGroupRowsSql("group_row", languageGroupKey)}
           LIMIT ${DECISION_WORK_MANIFESTATIONS_MAX + 1}
        ) bounded_group
        JOIN ${caseLawSources} group_row_source
          ON group_row_source.id = bounded_group.source_id
    ) counted_group
   WHERE counted_group.is_public`;
};

/**
 * The key that folds a public row with the other versions of its work: its
 * language group key when it is one of them (`isWorkVersionSql`), else NULL,
 * so the row stands alone. Search folds versions, builds the tokens that keep
 * a judgment off later pages and counts judgments by this, never by the raw
 * key, which also groups distinct decisions of one docket.
 */
export const workGroupKeySql = (row: WorkVersionRow): SQL<string | null> =>
  sql<string | null>`CASE WHEN ${isWorkVersionSql(row)}
    THEN ${row.languageGroupKey} END`;

/**
 * The ids of every version of the work `decisionId` belongs to, the decision
 * itself included, as a subquery with one `id` column. Correlated use is the
 * point: the expression may name a column of the enclosing statement. A
 * decision that is not a version of its group's work is its work alone.
 */
const decisionWorkMembersSql = (decisionId: SQLWrapper): SQL => sql`
  SELECT ${decisionId}::uuid AS id
  UNION
  SELECT work_member.id
    FROM (
      SELECT work_version.id,
             work_version.is_version,
             bool_or(work_version.is_version AND work_version.id = work_subject.id)
               OVER () AS subject_is_version
        FROM (
          SELECT subject_row.id, subject_row.language_group_key
            FROM ${publishedCaseLawDecisions} subject_row
           WHERE subject_row.id = ${decisionId}
           LIMIT 1
        ) work_subject
        CROSS JOIN LATERAL (
          ${groupWorkVersionsSql(sql`work_subject.language_group_key`)}
        ) work_version
    ) work_member
   WHERE work_member.is_version
     AND work_member.subject_is_version`;

/** The versions of one decision's work, read once for a request. */
export type DecisionWork = {
  readonly subjectId: SafeId<"caseLawDecision">;
  /** Ascending by id; always holds the subject. */
  readonly manifestationIds: readonly SafeId<"caseLawDecision">[];
  /** All versions with rows in each direction, before visibility or cursor filtering. */
  readonly citationAnchors?: Readonly<
    Record<CitationDirection, readonly SafeId<"caseLawDecision">[]>
  >;
};

/**
 * The scope of a read about one version's own text rather than about the
 * judgment: the reader locates inline citation links in the text it shows, so
 * it reads exactly the rows that text prints. Every read about the judgment
 * takes the work from `readDecisionWork` instead.
 */
export const ownTextScope = (
  decisionId: SafeId<"caseLawDecision">,
): DecisionWork => ({
  subjectId: decisionId,
  manifestationIds: [decisionId],
});

/** Whether the work is the subject alone, so no other version can hold its edges. */
export const isSingleManifestationWork = (work: DecisionWork): boolean =>
  work.manifestationIds.length === 1;

/**
 * Whether a read in this direction can meet another version's copy of a row.
 * An incoming row always can, from the versions of the citing judgment. The
 * subject's own outgoing rows cannot when no other version of it holds rows:
 * the rule is then true by construction, and the read keeps its single-range
 * shape.
 */
export const canonicalRuleApplies = (
  direction: CitationDirection,
  work: DecisionWork,
): boolean =>
  direction === "incoming" ||
  (work.citationAnchors?.outgoing ?? work.manifestationIds).length > 1;

// A scalar LIMIT keeps each probe on the endpoint index. An EXISTS in a
// projection can instead hash the entire citation table for a handful of ids.
const hasCitation = (direction: CitationDirection) => sql<boolean>`coalesce((
  select true from ${caseLawCitations}
  where ${CITATION_WORK_ENDPOINTS[direction].anchor} = decision_work.id
  limit 1
), false)`;

type WorkProjection = "membership" | "citation-pages";

/** The statement `readDecisionWork` runs, also used by the query-plan registry. */
export const decisionWorkQuery = (
  tx: Pick<CaseLawPublicReadTransaction, "select">,
  subjectId: SafeId<"caseLawDecision">,
  projection: WorkProjection = "membership",
) =>
  tx
    .select({
      id: sql<string>`decision_work.id`,
      ...(projection === "citation-pages"
        ? {
            incoming: hasCitation("incoming"),
            outgoing: hasCitation("outgoing"),
          }
        : {}),
    })
    .from(sql`(${decisionWorkMembersSql(sql`${subjectId}`)}) AS decision_work`);

export const readDecisionWork = async (
  tx: Pick<CaseLawPublicReadTransaction, "select">,
  subjectId: SafeId<"caseLawDecision">,
  projection: WorkProjection = "membership",
): Promise<DecisionWork> => {
  const read = await readBounded(
    decisionWorkQuery(tx, subjectId, projection),
    DECISION_WORK_MANIFESTATIONS_MAX,
  );
  if (read.type === "overflow") {
    return panic("A decision's work exceeded its manifestation ceiling");
  }
  const versions = read.rows
    .map((row) => ({
      ...row,
      id: brandPersistedCaseLawDecisionId(row.id),
    }))
    .toSorted((left, right) => compareCodeUnit(left.id, right.id));
  const ids = versions.map((row) => row.id);
  if (!ids.includes(subjectId)) {
    return panic("A decision's work must hold the decision itself");
  }
  const work = { subjectId, manifestationIds: ids };
  if (projection === "membership") {
    return work;
  }
  return {
    ...work,
    citationAnchors: {
      incoming: versions
        .filter((row) => row.incoming !== false)
        .map((row) => row.id),
      outgoing: versions
        .filter((row) => row.outgoing !== false)
        .map((row) => row.id),
    },
  };
};

// oxlint-disable-next-line no-retained-promise/no-retained-promise -- keyed by one request's subject object, which no other request holds
const workBySubject = new WeakMap<
  RedistributableDecisionSubject,
  Promise<DecisionWork>
>();

/**
 * The gated subject's work, read in its transaction once however many citation
 * reads the request makes. Keyed by the subject object, which lives exactly as
 * long as the request's snapshot, so a later request never sees this answer.
 */
export const decisionWorkOf = async (
  subject: RedistributableDecisionSubject,
  projection: WorkProjection = "membership",
): Promise<DecisionWork> => {
  const cached = workBySubject.get(subject);
  if (cached !== undefined) {
    return await cached;
  }
  const read = readDecisionWork(subject.tx, subject.id, projection);
  workBySubject.set(subject, read);
  return await read;
};

/** The work's version ids as a `uuid[]` expression. */
const decisionWorkIdsSql = (work: DecisionWork): SQL =>
  sql`ARRAY[${sql.join(
    work.manifestationIds.map((id) => sql`${id}`),
    sql`, `,
  )}]::uuid[]`;

/** Which end of a citation row a read anchors on, and which end it shows. */
const CITATION_WORK_ENDPOINTS = {
  incoming: {
    anchor: caseLawCitations.citedDecisionId,
    related: caseLawCitations.citingDecisionId,
  },
  outgoing: {
    anchor: caseLawCitations.citingDecisionId,
    related: caseLawCitations.citedDecisionId,
  },
} as const satisfies Record<
  CitationDirection,
  {
    anchor:
      | typeof caseLawCitations.citedDecisionId
      | typeof caseLawCitations.citingDecisionId;
    related:
      | typeof caseLawCitations.citedDecisionId
      | typeof caseLawCitations.citingDecisionId;
  }
>;

const ANCHOR_COLUMNS = {
  incoming: sql`anchored.cited_decision_id`,
  outgoing: sql`anchored.citing_decision_id`,
} as const satisfies Record<CitationDirection, SQL>;

/**
 * A FROM fragment for a raw statement: the citation rows anchored on the work
 * whose version ids `workIds` (a `uuid[]` expression) holds, under the alias
 * `anchored`, one anchor index range per version.
 */
export const workAnchoredCitationsSql = ({
  direction,
  workIds,
}: {
  direction: CitationDirection;
  workIds: SQL;
}): SQL =>
  sql`unnest(${workIds}) AS work_anchor(id)
      JOIN ${caseLawCitations} anchored
        ON ${ANCHOR_COLUMNS[direction]} = work_anchor.id`;

/** The work of `decisionId` (a SQL expression) as a `uuid[]` expression. */
export const decisionWorkIdArraySql = (decisionId: SQLWrapper): SQL =>
  sql`ARRAY(${decisionWorkMembersSql(decisionId)})`;

/** The columns of one citation row the canonical rule reads. */
type CitationIdentityColumns = {
  citingDecisionId: SQLWrapper;
  citedDecisionId: SQLWrapper;
  kind: SQLWrapper;
  citationText: SQLWrapper;
};

type CanonicalWorkCitationOptions = {
  /** The work the read anchors on, and so which end the row shares with it. */
  direction: CitationDirection;
  /** The anchored work's version ids as a `uuid[]` expression. */
  workIds: SQL;
  row: CitationIdentityColumns;
};

/**
 * Whether a row anchored on the work is the canonical copy of its citation:
 * no version of its citing judgment with a lower decision id holds a row of
 * the same kind naming the same thing.
 *
 * Incoming, the row names the anchored work itself, so a rival is any row of
 * an earlier version of the citing judgment into the work. Outgoing, the
 * citing judgment is the anchored work, and a rival names the same cited work
 * (or, unresolved, prints the same text). Either way the probe walks the
 * earlier citing versions' outgoing rows, at most the work ceiling of them.
 */
export const canonicalWorkCitationSql = ({
  direction,
  workIds,
  row: inputRow,
}: CanonicalWorkCitationOptions): SQL<boolean> => {
  const row = {
    citingDecisionId: outerColumnReference(inputRow.citingDecisionId),
    citedDecisionId: outerColumnReference(inputRow.citedDecisionId),
    kind: outerColumnReference(inputRow.kind),
    citationText: outerColumnReference(inputRow.citationText),
  } satisfies CitationIdentityColumns;
  switch (direction) {
    case "incoming":
      return sql<boolean>`NOT EXISTS (
        SELECT 1
          FROM (${decisionWorkMembersSql(row.citingDecisionId)}) citing_version
          JOIN ${caseLawCitations} canonical_rival
            ON canonical_rival.citing_decision_id = citing_version.id
         WHERE citing_version.id < ${row.citingDecisionId}
           AND canonical_rival.kind = ${row.kind}
           AND canonical_rival.cited_decision_id = ANY (${workIds})
      )`;
    case "outgoing":
      return sql<boolean>`NOT EXISTS (
        SELECT 1
          FROM (
            SELECT coalesce(array_agg(cited_version.id), ARRAY[]::uuid[]) AS ids
              FROM (${decisionWorkMembersSql(row.citedDecisionId)}) cited_version
             WHERE ${row.citedDecisionId} IS NOT NULL
          ) cited_work
          JOIN ${caseLawCitations} canonical_rival
            ON canonical_rival.citing_decision_id = ANY (${workIds})
         WHERE canonical_rival.citing_decision_id < ${row.citingDecisionId}
           AND canonical_rival.kind = ${row.kind}
           AND (
                 (${row.citedDecisionId} IS NULL
                   AND canonical_rival.cited_decision_id IS NULL
                   AND canonical_rival.citation_text = ${row.citationText})
              OR canonical_rival.cited_decision_id = ANY (cited_work.ids)
               )
      )`;
    default: {
      direction satisfies never;
      return panic(`Unhandled citation direction: ${String(direction)}`);
    }
  }
};

/**
 * What a work-anchored read selects from each citation row besides its id and
 * identity columns. The doctrine fields are computed by the caller, which
 * alone knows whether its reader holds the doctrine grants.
 */
type WorkCitationFields = {
  doctrinalTreatment: SQL.Aliased<DoctrineTreatment | null>;
  evidenceQuote: SQL.Aliased<string | null>;
};

/** For a read that shows no doctrine: both columns NULL. */
const NO_DOCTRINE_FIELDS: WorkCitationFields = {
  doctrinalTreatment: sql<DoctrineTreatment | null>`NULL::varchar`.as(
    "doctrinal_treatment",
  ),
  evidenceQuote: sql<string | null>`NULL::text`.as("evidence_quote"),
};

type WorkCitationStreamOptions = {
  tx: Pick<CaseLawPublicReadTransaction, "select">;
  work: DecisionWork;
  direction: CitationDirection;
  /** Defaults to no doctrine. */
  fields?: WorkCitationFields;
  /** Row filters the read applies before the window counts a row. */
  where?: SQL | undefined;
  /** Keyset position: rows after this citation id. */
  after?: SafeId<"caseLawCitation"> | undefined;
  /**
   * Rows the window holds: the bound on what one read examines. Omitted only
   * by a read of a single version's whole range, which its index bounds.
   */
  limit: number | undefined;
  /**
   * Canonical rows the caller keeps in id order (for paginated reads). When
   * set on an outgoing multi-version read, every version's range stops at the
   * `canonicalLimit`-th row of the lowest populated version, because every row
   * of that version is canonical and nothing after it can reach the page.
   */
  canonicalLimit?: number | undefined;
};

/**
 * Whether the drain is still deciding a decision's incoming citations again
 * (`case_law_citation_host_reopens`). Readers hold no privilege on the queue:
 * the owner's definer answers for one decision id by one unique-index probe.
 */
const hostQueuedSql = (decisionId: SQLWrapper | string) =>
  sql<boolean>`public.case_law_citation_host_queued(${decisionId})`;

/**
 * Whether the drain is deciding this decision's incoming citations again.
 * For a read that counts them from a projection rather than from this
 * stream, so it can fall back to the stream, which shows none meanwhile.
 */
export const citationHostQueuedSql = (decisionId: SafeId<"caseLawDecision">) =>
  hostQueuedSql(decisionId);

/**
 * The work's citation rows in citation-id order: the first `limit` rows
 * anchored on any of its versions, each with its 1-based `ordinal` in the
 * window, the far end as `relatedId`, and `canonical`: whether the row is the
 * copy of its citation the work counts (`canonicalWorkCitationSql`).
 *
 * One version reads its own anchor index range. Several are one index range
 * each under a merge on citation id, so the window reads `limit` rows however
 * many edges the work holds; `= ANY` over the versions would read them all
 * before it could order them.
 *
 * While the drain decides a version's incoming citations again, that version
 * reads none: each incoming range is gated once on its own anchor, a check
 * the plan evaluates before the scan rather than per row, so the cap still
 * bounds the read. Outgoing, a row whose cited decision is queued keeps its
 * text and loses its link (`relatedId` NULL), decided only for the rows the
 * window yields; `farEndId` keeps the stored far end, which a reader checks
 * visibility against, so the row stays shown or hidden as it was.
 */
type CanonicalWindowSqlOptions = {
  capped: SQLWrapper;
  workIds: SQL;
  canonicalAnchorId: SafeId<"caseLawDecision">;
};

/**
 * Evaluates the incoming canonical rule over a capped window: resolves each
 * citing work once per distinct `language_group_key`, collapses in-window
 * duplicates via `min(citing_decision_id)`, and probes out-of-window rivals at
 * most once per distinct `(citing_work, kind)`.
 */
const incomingCanonicalWindowSql = ({
  capped,
  workIds,
}: Omit<CanonicalWindowSqlOptions, "canonicalAnchorId">): SQL =>
  // sql-perf-allow: bounded by capped citation window and DECISION_WORK_MANIFESTATIONS_MAX per group
  sql`WITH
    capped AS MATERIALIZED (
      SELECT capped_rows.*,
             row_number() OVER (ORDER BY capped_rows.id)::int AS ordinal
        FROM (${capped}) capped_rows
    ),
    distinct_far_decisions AS (
      SELECT DISTINCT capped.edge_citing_decision_id AS decision_id
        FROM capped
       WHERE capped.edge_citing_decision_id IS NOT NULL
    ),
    far_decision_groups AS (
      SELECT d.decision_id, p.language_group_key
        FROM distinct_far_decisions d
        LEFT JOIN ${publishedCaseLawDecisions} p
          ON p.id = d.decision_id
    ),
    distinct_far_groups AS (
      SELECT DISTINCT language_group_key
        FROM far_decision_groups
       WHERE language_group_key IS NOT NULL
    ),
    far_group_versions AS (
      SELECT g.language_group_key,
             array_agg(v.id ORDER BY v.id) AS members,
             (array_agg(v.id ORDER BY v.id))[1] AS min_member_id
        FROM distinct_far_groups g
        CROSS JOIN LATERAL (${groupWorkVersionsSql(sql`g.language_group_key`)}) v
       WHERE v.is_version
       GROUP BY g.language_group_key
    ),
    far_end_work AS (
      SELECT fg.decision_id,
             CASE
               WHEN gv.members IS NOT NULL AND fg.decision_id = ANY (gv.members)
                 THEN 'g:' || fg.language_group_key
               ELSE 'd:' || fg.decision_id::text
             END AS work_key,
             CASE
               WHEN gv.members IS NOT NULL AND fg.decision_id = ANY (gv.members)
                 THEN gv.members
               ELSE ARRAY[fg.decision_id]::uuid[]
             END AS work_members,
             CASE
               WHEN gv.members IS NOT NULL AND fg.decision_id = ANY (gv.members)
                 THEN gv.min_member_id
               ELSE fg.decision_id
             END AS min_work_id
        FROM far_decision_groups fg
        LEFT JOIN far_group_versions gv
          ON gv.language_group_key = fg.language_group_key
    ),
    window_identities AS (
      SELECT c.*,
             fw.work_key AS citing_work_key,
             fw.work_members AS citing_work_members,
             fw.min_work_id AS min_citing_work_id,
             first_value(c.edge_citing_decision_id) OVER (
               PARTITION BY fw.work_key, c.kind
               ORDER BY c.edge_citing_decision_id
             ) AS min_in_window_citing_id
        FROM capped c
        JOIN far_end_work fw
          ON fw.decision_id = c.edge_citing_decision_id
    ),
    distinct_probes AS (
      SELECT DISTINCT
             citing_work_key,
             kind,
             min_in_window_citing_id,
             citing_work_members
        FROM window_identities
       WHERE min_in_window_citing_id > min_citing_work_id
    ),
    probe_results AS (
      SELECT dp.citing_work_key,
             dp.kind,
             NOT EXISTS (
               SELECT 1
                 FROM unnest(dp.citing_work_members) AS citing_version(id)
                 JOIN ${caseLawCitations} canonical_rival
                   ON canonical_rival.citing_decision_id = citing_version.id
                WHERE citing_version.id < dp.min_in_window_citing_id
                  AND canonical_rival.kind = dp.kind
                  AND canonical_rival.cited_decision_id = ANY (${workIds})
             ) AS is_canonical
        FROM distinct_probes dp
    )
    SELECT wi.id,
           wi.citation_text,
           wi.section_index,
           wi.polarity,
           wi.doctrinal_treatment,
           wi.evidence_quote,
           wi.related_id,
           wi.edge_citing_decision_id,
           wi.edge_cited_decision_id,
           wi.kind,
           wi.ordinal,
           CASE
             WHEN wi.edge_citing_decision_id > wi.min_in_window_citing_id THEN false
             WHEN wi.min_in_window_citing_id <= wi.min_citing_work_id THEN true
             ELSE pr.is_canonical
           END AS canonical
      FROM window_identities wi
      LEFT JOIN probe_results pr
        ON pr.citing_work_key = wi.citing_work_key
       AND pr.kind = wi.kind`;

type OutgoingCanonicalWindowSqlOptions = {
  anchors: readonly SafeId<"caseLawDecision">[];
  workIds: SQL;
  canonicalAnchorId: SafeId<"caseLawDecision">;
  cutoffQuery: SQLWrapper | undefined;
  fields: WorkCitationFields;
  where: SQL | undefined;
  after: SafeId<"caseLawCitation"> | undefined;
  limit: number;
};

/**
 * Evaluates the outgoing canonical rule over a capped window: computes the
 * optional `canonicalLimit` cutoff once in `work_citation_cutoff`, skips all
 * far-end work lookups when every row comes from the lowest populated version,
 * resolves each cited work once per distinct `language_group_key`, collapses
 * in-window duplicates via `first_value(citing_decision_id)`, and probes
 * out-of-window rivals at most once per distinct `(edge_key, kind)`.
 */
const outgoingCanonicalWindowSql = ({
  anchors,
  workIds,
  canonicalAnchorId,
  cutoffQuery,
  fields,
  where,
  after,
  limit,
}: OutgoingCanonicalWindowSqlOptions): SQL => {
  const anchorIdsSql = sql`ARRAY[${sql.join(
    anchors.map((id) => sql`${id}`),
    sql`, `,
  )}]::uuid[]`;
  const cutoffValueSql =
    cutoffQuery === undefined
      ? sql`'ffffffff-ffff-ffff-ffff-ffffffffffff'::uuid`
      : sql`coalesce((${cutoffQuery}), 'ffffffff-ffff-ffff-ffff-ffffffffffff'::uuid)`;
  // sql-perf-allow: bounded by capped citation window and DECISION_WORK_MANIFESTATIONS_MAX per group
  return sql`WITH
    work_citation_cutoff AS MATERIALIZED (
      SELECT ${cutoffValueSql} AS max_id
    ),
    capped AS MATERIALIZED (
      SELECT capped_rows.*,
             row_number() OVER (ORDER BY capped_rows.id)::int AS ordinal
        FROM (
          SELECT branch_row.*
            FROM unnest(${anchorIdsSql}) AS work_anchor(id)
            CROSS JOIN work_citation_cutoff
            CROSS JOIN LATERAL (
              SELECT ${caseLawCitations.id} AS id,
                     ${caseLawCitations.citationText} AS citation_text,
                     ${caseLawCitations.sectionIndex} AS section_index,
                     ${caseLawCitations.polarity} AS polarity,
                     ${fields.doctrinalTreatment.sql} AS doctrinal_treatment,
                     ${fields.evidenceQuote.sql} AS evidence_quote,
                     ${caseLawCitations.citedDecisionId} AS related_id,
                     ${caseLawCitations.citingDecisionId} AS edge_citing_decision_id,
                     ${caseLawCitations.citedDecisionId} AS edge_cited_decision_id,
                     ${caseLawCitations.kind} AS kind
                FROM ${caseLawCitations}
               WHERE ${caseLawCitations.citingDecisionId} = work_anchor.id
                 AND ${caseLawCitations.id} <= work_citation_cutoff.max_id
                 ${where === undefined ? sql`` : sql`AND (${where})`}
                 ${after === undefined ? sql`` : sql`AND ${caseLawCitations.id} > ${after}`}
               ORDER BY ${caseLawCitations.id} ASC
               LIMIT ${limit}
            ) branch_row
           ORDER BY branch_row.id ASC
           LIMIT ${limit}
        ) capped_rows
    ),
    distinct_far_decisions AS (
      SELECT DISTINCT capped.edge_cited_decision_id AS decision_id
        FROM capped
       WHERE capped.edge_cited_decision_id IS NOT NULL
         AND EXISTS (
           SELECT 1
             FROM capped non_lowest
            WHERE non_lowest.edge_citing_decision_id > ${canonicalAnchorId}
         )
    ),
    far_decision_groups AS (
      SELECT d.decision_id, p.language_group_key
        FROM distinct_far_decisions d
        LEFT JOIN ${publishedCaseLawDecisions} p
          ON p.id = d.decision_id
    ),
    distinct_far_groups AS (
      SELECT DISTINCT language_group_key
        FROM far_decision_groups
       WHERE language_group_key IS NOT NULL
    ),
    far_group_versions AS (
      SELECT g.language_group_key,
             array_agg(v.id ORDER BY v.id) AS members
        FROM distinct_far_groups g
        CROSS JOIN LATERAL (${groupWorkVersionsSql(sql`g.language_group_key`)}) v
       WHERE v.is_version
       GROUP BY g.language_group_key
    ),
    far_end_work AS (
      SELECT fg.decision_id,
             CASE
               WHEN gv.members IS NOT NULL AND fg.decision_id = ANY (gv.members)
                 THEN 'g:' || fg.language_group_key
               ELSE 'd:' || fg.decision_id::text
             END AS work_key,
             CASE
               WHEN gv.members IS NOT NULL AND fg.decision_id = ANY (gv.members)
                 THEN gv.members
               ELSE ARRAY[fg.decision_id]::uuid[]
             END AS work_members
        FROM far_decision_groups fg
        LEFT JOIN far_group_versions gv
          ON gv.language_group_key = fg.language_group_key
    ),
    window_identities AS (
      SELECT c.*,
             CASE
               WHEN c.edge_cited_decision_id IS NULL THEN 'u:' || c.citation_text
               ELSE coalesce(fw.work_key, 'd:' || c.edge_cited_decision_id::text)
             END AS edge_key,
             fw.work_members AS cited_work_members,
             first_value(c.edge_citing_decision_id) OVER (
               PARTITION BY
                 CASE
                   WHEN c.edge_cited_decision_id IS NULL THEN 'u:' || c.citation_text
                   ELSE coalesce(fw.work_key, 'd:' || c.edge_cited_decision_id::text)
                 END,
                 c.kind
               ORDER BY c.edge_citing_decision_id
             ) AS min_in_window_citing_id
        FROM capped c
        LEFT JOIN far_end_work fw
          ON fw.decision_id = c.edge_cited_decision_id
    ),
    distinct_probes AS (
      SELECT DISTINCT
             edge_key,
             kind,
             min_in_window_citing_id,
             edge_cited_decision_id IS NULL AS is_unresolved,
             CASE WHEN edge_cited_decision_id IS NULL THEN citation_text ELSE NULL END AS unresolved_text,
             cited_work_members
        FROM window_identities
       WHERE min_in_window_citing_id > ${canonicalAnchorId}
    ),
    probe_results AS (
      SELECT dp.edge_key,
             dp.kind,
             NOT EXISTS (
               SELECT 1
                 FROM ${caseLawCitations} canonical_rival
                WHERE canonical_rival.citing_decision_id = ANY (${workIds})
                  AND canonical_rival.citing_decision_id < dp.min_in_window_citing_id
                  AND canonical_rival.kind = dp.kind
                  AND (
                        (dp.is_unresolved
                          AND canonical_rival.cited_decision_id IS NULL
                          AND canonical_rival.citation_text = dp.unresolved_text)
                     OR (NOT dp.is_unresolved
                          AND canonical_rival.cited_decision_id = ANY (dp.cited_work_members))
                      )
             ) AS is_canonical
        FROM distinct_probes dp
    )
    SELECT wi.id,
           wi.citation_text,
           wi.section_index,
           wi.polarity,
           wi.doctrinal_treatment,
           wi.evidence_quote,
           wi.related_id,
           wi.edge_citing_decision_id,
           wi.edge_cited_decision_id,
           wi.kind,
           wi.ordinal,
           CASE
             WHEN wi.edge_citing_decision_id = ${canonicalAnchorId} THEN true
             WHEN wi.edge_citing_decision_id > wi.min_in_window_citing_id THEN false
             ELSE pr.is_canonical
           END AS canonical
      FROM window_identities wi
      LEFT JOIN probe_results pr
        ON pr.edge_key = wi.edge_key
       AND pr.kind = wi.kind`;
};

export const workCitationStream = ({
  tx,
  work,
  direction,
  fields = NO_DOCTRINE_FIELDS,
  where,
  after,
  limit,
  canonicalLimit,
}: WorkCitationStreamOptions) => {
  const { anchor, related } = CITATION_WORK_ENDPOINTS[direction];
  if (limit === undefined && !isSingleManifestationWork(work)) {
    return panic("A read over several versions needs a window");
  }
  // Other consumers require a SQL relation even for an empty direction.
  // Detail pages short-circuit that case before constructing the stream.
  const populated = work.citationAnchors?.[direction];
  const anchors =
    populated !== undefined && populated.length > 0
      ? populated
      : work.manifestationIds;
  const canonicalAnchorId = anchors.at(0);
  if (canonicalAnchorId === undefined) {
    return panic("A work holds at least its subject");
  }
  const useCanonicalRule = canonicalRuleApplies(direction, work);
  const outgoingCutoffQuery =
    useCanonicalRule &&
    direction === "outgoing" &&
    canonicalLimit !== undefined &&
    canonicalLimit > 0 &&
    limit !== undefined
      ? tx
          .select({ id: caseLawCitations.id })
          .from(caseLawCitations)
          .where(
            and(
              eq(caseLawCitations.citingDecisionId, canonicalAnchorId),
              where,
              after === undefined ? undefined : gt(caseLawCitations.id, after),
            ),
          )
          .orderBy(asc(caseLawCitations.id))
          .offset(canonicalLimit - 1)
          .limit(1)
      : undefined;

  const branch = (manifestationId: SafeId<"caseLawDecision">) =>
    tx
      .select({
        id: caseLawCitations.id,
        citationText: caseLawCitations.citationText,
        sectionIndex: caseLawCitations.sectionIndex,
        polarity: caseLawCitations.polarity,
        doctrinalTreatment: fields.doctrinalTreatment,
        evidenceQuote: fields.evidenceQuote,
        relatedId: sql<SafeId<"caseLawDecision"> | null>`${related}`.as(
          "related_id",
        ),
        citingDecisionId: sql<
          SafeId<"caseLawDecision">
        >`${caseLawCitations.citingDecisionId}`.as("edge_citing_decision_id"),
        citedDecisionId:
          sql<SafeId<"caseLawDecision"> | null>`${caseLawCitations.citedDecisionId}`.as(
            "edge_cited_decision_id",
          ),
        kind: caseLawCitations.kind,
      })
      .from(caseLawCitations)
      .where(
        and(
          eq(anchor, manifestationId),
          direction === "incoming"
            ? sql`NOT ${hostQueuedSql(manifestationId)}`
            : undefined,
          where,
          after === undefined ? undefined : gt(caseLawCitations.id, after),
        ),
      );
  const [first, ...rest] = anchors.map(branch);
  if (first === undefined) {
    return panic("A work holds at least its subject");
  }
  const merged = first.$dynamic();
  for (const next of rest) {
    merged.unionAll(next);
  }
  const anchored = merged.as("work_citation_rows");
  // The cap sits directly over the anchor ranges, so each range reads at most
  // `limit` rows; numbering and the canonical rule read the capped rows.
  const capped = tx
    .select({
      id: anchored.id,
      citationText: anchored.citationText,
      sectionIndex: anchored.sectionIndex,
      polarity: anchored.polarity,
      doctrinalTreatment: anchored.doctrinalTreatment,
      evidenceQuote: anchored.evidenceQuote,
      relatedId: anchored.relatedId,
      citingDecisionId: anchored.citingDecisionId,
      citedDecisionId: anchored.citedDecisionId,
      kind: anchored.kind,
    })
    .from(anchored)
    .$dynamic();
  if (limit !== undefined) {
    capped.orderBy(asc(anchored.id)).limit(limit);
  }

  if (!useCanonicalRule) {
    const rows = capped.as("work_citation_capped");
    return tx
      .select({
        id: rows.id,
        citationText: rows.citationText,
        sectionIndex: rows.sectionIndex,
        polarity: rows.polarity,
        doctrinalTreatment: rows.doctrinalTreatment,
        evidenceQuote: rows.evidenceQuote,
        relatedId: (direction === "outgoing"
          ? sql<SafeId<"caseLawDecision"> | null>`CASE WHEN ${rows.relatedId} IS NOT NULL AND ${hostQueuedSql(rows.relatedId)} THEN NULL ELSE ${rows.relatedId} END`
          : sql<SafeId<"caseLawDecision"> | null>`${rows.relatedId}`
        ).as("related_id"),
        // The far end as stored, queued or not: whether a row may be shown is
        // decided against it, so a queued far end neither hides nor reveals a
        // row. Never printed; `relatedId` is the link a reader may follow.
        farEndId: sql<SafeId<"caseLawDecision"> | null>`${rows.relatedId}`.as(
          "far_end_id",
        ),
        citingDecisionId: rows.citingDecisionId,
        citedDecisionId: rows.citedDecisionId,
        kind: rows.kind,
        ordinal: sql<number>`row_number() OVER (ORDER BY ${rows.id})::int`.as(
          "ordinal",
        ),
        canonical: sql<boolean>`true`.as("canonical"),
      })
      .from(rows)
      .as("work_citation_window");
  }

  const workIds = decisionWorkIdsSql(work);
  const evaluatedWindow =
    direction === "incoming"
      ? incomingCanonicalWindowSql({ capped, workIds })
      : outgoingCanonicalWindowSql({
          anchors,
          workIds,
          canonicalAnchorId,
          cutoffQuery: outgoingCutoffQuery,
          fields,
          where,
          after,
          limit: limit ?? panic("A read over several versions needs a window"),
        });

  return tx
    .select({
      id: sql<SafeId<"caseLawCitation">>`work_citation_evaluated.id`.as("id"),
      citationText: sql<string>`work_citation_evaluated.citation_text`.as(
        "citation_text",
      ),
      sectionIndex: sql<
        number | null
      >`work_citation_evaluated.section_index`.as("section_index"),
      polarity: sql<string | null>`work_citation_evaluated.polarity`.as(
        "polarity",
      ),
      doctrinalTreatment:
        sql<DoctrineTreatment | null>`work_citation_evaluated.doctrinal_treatment`.as(
          "doctrinal_treatment",
        ),
      evidenceQuote: sql<
        string | null
      >`work_citation_evaluated.evidence_quote`.as("evidence_quote"),
      relatedId: (direction === "outgoing"
        ? sql<SafeId<"caseLawDecision"> | null>`CASE WHEN work_citation_evaluated.related_id IS NOT NULL AND ${hostQueuedSql(sql`work_citation_evaluated.related_id`)} THEN NULL ELSE work_citation_evaluated.related_id END`
        : sql<SafeId<"caseLawDecision"> | null>`work_citation_evaluated.related_id`
      ).as("related_id"),
      farEndId:
        sql<SafeId<"caseLawDecision"> | null>`work_citation_evaluated.related_id`.as(
          "far_end_id",
        ),
      citingDecisionId: sql<
        SafeId<"caseLawDecision">
      >`work_citation_evaluated.edge_citing_decision_id`.as(
        "edge_citing_decision_id",
      ),
      citedDecisionId:
        sql<SafeId<"caseLawDecision"> | null>`work_citation_evaluated.edge_cited_decision_id`.as(
          "edge_cited_decision_id",
        ),
      kind: sql<string>`work_citation_evaluated.kind`.as("kind"),
      ordinal: sql<number>`work_citation_evaluated.ordinal`.as("ordinal"),
      canonical: sql<boolean>`work_citation_evaluated.canonical`.as(
        "canonical",
      ),
    })
    .from(sql`(${evaluatedWindow}) AS work_citation_evaluated`)
    .as("work_citation_window");
};
