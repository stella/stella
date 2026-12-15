import { panic } from "better-result";
import {
  and,
  asc,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  lte,
  or,
  sql,
} from "drizzle-orm";
import type { SQL, SQLWrapper } from "drizzle-orm";
import { alias, unionAll } from "drizzle-orm/pg-core";
import * as v from "valibot";

import {
  CASE_LAW_CITATION_SUMMARY_SCAN_LIMIT as CITATION_SUMMARY_SCAN_LIMIT,
  CASE_LAW_CITATION_TIMELINE_MAX_YEARS,
} from "@stll/api-contract";
import type { DecisionPrimaryReferenceType } from "@stll/legal-ast/decision-identifier";
import { Temporal } from "@stll/time";

import {
  caseLawCitationDoctrineReviews,
  caseLawCitations,
  caseLawDecisionCitationStats,
  caseLawDecisionCitationStatsState,
  caseLawSources,
  publishedCaseLawDecisions,
} from "@/api/db/schema";
import { CITATION_KIND } from "@/api/handlers/case-law/citation-kind";
import { status } from "@/api/http/status";
import type { SafeId } from "@/api/lib/branded-types";
import type { CaseLawPublicReadTransaction } from "@/api/lib/case-law-public-read-db";
import { sameStoredCaseNumberKeySql } from "@/api/lib/case-law/case-number-match-key";
import {
  CITATION_DIRECTIONS,
  CITATION_TREATMENTS,
} from "@/api/lib/case-law/citation-vocabulary";
import type {
  CitationDirection,
  CitationTreatment,
} from "@/api/lib/case-law/citation-vocabulary";
import { decisionCourtAbbreviation } from "@/api/lib/case-law/court-presentation";
import {
  publishedDecisionAmong,
  publishedDecisionAt,
  publishedDecisionIs,
} from "@/api/lib/case-law/decision-id-read";
import {
  absorbedFarEndRepeatsSql,
  canonicalRuleApplies,
  citationHostQueuedSql,
  DECISION_WORK_MANIFESTATIONS_MAX,
  decisionWorkOf,
  isSingleManifestationWork,
  readAbsorbedFarEndRepeats,
  workCitationStream,
} from "@/api/lib/case-law/decision-work";
import type { DecisionWork } from "@/api/lib/case-law/decision-work";
import { DOCTRINAL_TREATMENTS } from "@/api/lib/case-law/doctrine";
import type { DoctrineTreatment } from "@/api/lib/case-law/doctrine";
import { readPublicDecisionLanguageAlternatesInTx } from "@/api/lib/case-law/language-alternates";
import type { PublicDecisionLanguageAlternate } from "@/api/lib/case-law/language-alternates";
import { POLARITIES, POLARITY } from "@/api/lib/case-law/polarity/consts";
import {
  absorbedRowLookup,
  decisionIdOf,
  readAbsorbedDecisionTargets,
} from "@/api/lib/case-law/public-subject";
import type { RedistributableDecisionSubject } from "@/api/lib/case-law/public-subject";
import { redistributableCaseLawSourceFor } from "@/api/lib/case-law/redistribution";
import { storedCitationCountOf } from "@/api/lib/case-law/stored-citation-count";
import { paginationCursorSchema } from "@/api/lib/custom-schema";
import { boundedAll } from "@/api/lib/db/bounded-all";
import { LIMITS } from "@/api/lib/limits";
import {
  decodePaginationCursor,
  encodePaginationCursor,
  isUuidPaginationCursorPart,
  type Page,
} from "@/api/lib/pagination";
import { DOCTRINE_COLUMN_GRANTS_BY_RELATION } from "@/api/lib/public-law-relations";
import { normalizeTenantPageLimit } from "@/api/lib/rate-limit/action-size-limits";
import { brandPersistedCaseLawCitationId } from "@/api/lib/safe-id-boundaries";
import { includes } from "@/api/lib/type-guards";

/**
 * The stored polarity as the display reads it. Null (never classified) and
 * `unknown` (classified, no answer) are both the absence of a reading, so
 * both answer `unclassified` rather than posing as a neutral one.
 */
export const treatmentOf = (polarity: string | null): CitationTreatment => {
  if (polarity === null || !includes(POLARITIES, polarity)) {
    return "unclassified";
  }
  return polarity === POLARITY.UNKNOWN ? "unclassified" : polarity;
};

/**
 * False only on a database that has not yet applied the doctrine grant
 * migration, which a rolling deploy and a self-hosted upgrade both pass through.
 */
const canReadCitationDoctrine = async (tx: CaseLawPublicReadTransaction) => {
  const predicates = Object.entries(DOCTRINE_COLUMN_GRANTS_BY_RELATION).flatMap(
    ([relation, columns]) =>
      Object.keys(columns).map(
        (column) =>
          sql`has_column_privilege(current_user, ${`public.${relation}`}, ${column}, 'SELECT')`,
      ),
  );
  const rows = await tx
    .select({ available: sql<boolean>`${sql.join(predicates, sql` AND `)}` })
    .from(sql`(SELECT 1) AS citation_doctrine_permission_probe`);
  return (
    rows.at(0) ?? panic("Citation doctrine permission probe returned no result")
  ).available;
};

const doctrineOf = (
  doctrineAvailable: boolean,
  doctrine: DoctrineTreatment | null,
): DoctrineTreatment | "unread" | null =>
  doctrineAvailable ? (doctrine ?? "unread") : null;

/**
 * The stored doctrine when the reader may see it. Both branches share one
 * SQL type so the subqueries built over it keep their field types.
 */
/** A read that shows no quotes still selects the column, as NULL. */
const NO_EVIDENCE_QUOTE = sql<string | null>`NULL::text`.as("evidence_quote");

const doctrinalTreatmentField = (available: boolean) =>
  (available
    ? sql<DoctrineTreatment | null>`${caseLawCitations.doctrinalTreatment}`
    : sql<DoctrineTreatment | null>`NULL::varchar`
  ).as("doctrinal_treatment");

/**
 * The quote behind the citation's current doctrine. A correlated read rather
 * than a join, so a reader without the review grants never names the table;
 * the unique (citing decision, citation key) index makes it a point lookup.
 */
const doctrineEvidenceQuoteField = (available: boolean) =>
  (available
    ? sql<string | null>`(SELECT ${caseLawCitationDoctrineReviews.evidenceQuote}
        FROM ${caseLawCitationDoctrineReviews}
        WHERE ${caseLawCitationDoctrineReviews.citingDecisionId} = ${caseLawCitations.citingDecisionId}
          AND ${sameStoredCaseNumberKeySql(caseLawCitationDoctrineReviews.citationKey, caseLawCitations.citationKey)}
          AND ${caseLawCitationDoctrineReviews.doctrinalTreatment} = ${caseLawCitations.doctrinalTreatment})`
    : sql<string | null>`NULL::text`
  ).as("evidence_quote");

const [distinguishesDoctrine, limitsDoctrine] = DOCTRINAL_TREATMENTS;
const [
  negativePolarity,
  neutralPolarity,
  positivePolarity,
  supportivePolarity,
  mixedPolarity,
  unclassifiedPolarity,
] = CITATION_TREATMENTS;

const listDecisionCitationsQueryEntries = v.object({
  direction: v.picklist(CITATION_DIRECTIONS),
  /**
   * `all` lists every citation the decision's text makes, the case's own
   * history included, for a reader that links the text. It reads the citing
   * side only: nothing that counts authority passes it.
   */
  kinds: v.optional(v.literal("all")),
  doctrine: v.optional(
    v.union([v.literal(distinguishesDoctrine), v.literal(limitsDoctrine)]),
  ),
  polarity: v.optional(
    v.union([
      v.literal(negativePolarity),
      v.literal(neutralPolarity),
      v.literal(positivePolarity),
      v.literal(supportivePolarity),
      v.literal(mixedPolarity),
      v.literal(unclassifiedPolarity),
    ]),
  ),
  cursor: v.optional(paginationCursorSchema()),
});

type ListDecisionCitationsQuery = v.InferOutput<
  typeof listDecisionCitationsQueryEntries
>;

/** A cursor belongs to one direction and filter; any other is refused as input. */
export const listDecisionCitationsQuerySchema = v.pipe(
  listDecisionCitationsQueryEntries,
  v.forward(
    v.check(
      (query) => decodeCitationCursor(query.cursor, query) !== null,
      "Invalid cursor",
    ),
    ["cursor"],
  ),
  v.forward(
    v.check(
      (query) => query.kinds === undefined || query.direction === "outgoing",
      "Every kind is listed only for the citations a decision makes",
    ),
    ["kinds"],
  ),
);

/** The decision at the far end of a citation, enough to address its page. */
type RelatedDecision = {
  id: SafeId<"caseLawDecision">;
  caseNumber: string;
  /** What kind of reference `caseNumber` is. */
  caseNumberType: DecisionPrimaryReferenceType;
  country: string;
  court: string;
  courtAbbreviation: string | null;
  sourceUrl: string | null;
  decisionDate: string | null;
  /**
   * Type and ECLI distinguish the documents that share one docket number
   * (a nález and the orders in its file); without them two rows read alike.
   */
  decisionType: string | null;
  ecli: string | null;
  language: string;
  /** Every language version, which decides whether its route names one. */
  languageAlternates: readonly PublicDecisionLanguageAlternate[];
  slug: string | null;
};

/**
 * The same decision with the materialized `ln(1 + weighted citations)` score
 * the query read for it. Search ranks by that score too, so a reader weighing
 * "who cites this" sees the weight the result list gave those courts. Kept
 * beside `RelatedDecision` rather than inside it: addressing a decision's page
 * needs none of it, and the reader surfaces that only address one would have
 * to invent a number.
 */
export type RankedRelatedDecision = RelatedDecision & {
  citationAuthority: number;
};

/** The far decision as a graph query selects it, before its versions are read. */
type RankedRelatedDecisionRow = Omit<
  RankedRelatedDecision,
  "languageAlternates" | "courtAbbreviation"
> & { languageGroupKey: string | null; courtId: string | null };

/**
 * The far decisions' language versions, one read for the whole page, so a
 * row's route carries the language segment the decision's own page uses.
 */
const withLanguageAlternates = async (
  tx: CaseLawPublicReadTransaction,
  decisions: readonly (RankedRelatedDecisionRow | null)[],
): Promise<(row: RankedRelatedDecisionRow) => RankedRelatedDecision> => {
  const alternates = await readPublicDecisionLanguageAlternatesInTx(
    tx,
    decisions.map((decision) => decision?.languageGroupKey ?? null),
  );
  return ({ languageGroupKey, courtId, ...decision }) => ({
    ...decision,
    courtAbbreviation: decisionCourtAbbreviation({ ...decision, courtId }),
    languageAlternates: alternates.alternatesFor(languageGroupKey),
  });
};

export type DecisionCitationRow = {
  id: SafeId<"caseLawCitation">;
  /**
   * The language version whose text prints the citation: the subject's work
   * lists each citation once, as the version that holds its canonical rows,
   * so an outgoing row may come from another version than the one read. Not
   * part of any response; a passage is looked up in this version's text.
   */
  printedBy: SafeId<"caseLawDecision">;
  citationText: string;
  sectionIndex: number | null;
  treatment: CitationTreatment;
  doctrine: DoctrineTreatment | "unread" | null;
  evidenceQuote: string | null;
  /**
   * Null only for an outgoing citation the corpus could not resolve to a
   * held decision; such a row is text and nothing more. An incoming citation
   * is by construction resolved, so its decision is always present.
   */
  decision: RankedRelatedDecision | null;
};

/** What a citation row shows of the decision at its far end. */
const relatedDecisionColumns = {
  id: publishedCaseLawDecisions.id,
  caseNumber: publishedCaseLawDecisions.caseNumber,
  caseNumberType: publishedCaseLawDecisions.caseNumberType,
  country: publishedCaseLawDecisions.country,
  court: publishedCaseLawDecisions.court,
  courtId: publishedCaseLawDecisions.courtId,
  sourceUrl: publishedCaseLawDecisions.sourceUrl,
  decisionDate: publishedCaseLawDecisions.decisionDate,
  decisionType: publishedCaseLawDecisions.decisionType,
  ecli: publishedCaseLawDecisions.ecli,
  language: publishedCaseLawDecisions.language,
  languageGroupKey: publishedCaseLawDecisions.languageGroupKey,
  slug: publishedCaseLawDecisions.slug,
  citationAuthority: publishedCaseLawDecisions.citationAuthority,
};

/** Each capped citation probes one published decision through the view boundary. */
const relatedDecisionLookup = (
  tx: CaseLawPublicReadTransaction,
  relatedId: SQLWrapper,
) =>
  tx
    .select({
      ...relatedDecisionColumns,
      sourceId: publishedCaseLawDecisions.sourceId,
    })
    .from(publishedCaseLawDecisions)
    .where(publishedDecisionAt(relatedId))
    .limit(1)
    .as("graph_related_decision");
const relatedSource = alias(caseLawSources, "graph_related_source");

export const decodeCitationCursor = (
  cursor: string | undefined,
  query: Omit<ListDecisionCitationsQuery, "cursor">,
): SafeId<"caseLawCitation"> | null | undefined => {
  if (cursor === undefined) {
    return undefined;
  }

  const parts = decodePaginationCursor(cursor);
  const id = parts?.at(0);
  if (
    parts?.length !== 5 ||
    !isUuidPaginationCursorPart(id) ||
    parts.at(1) !== query.direction ||
    parts.at(2) !== (query.doctrine ?? null) ||
    parts.at(3) !== (query.polarity ?? null) ||
    parts.at(4) !== (query.kinds ?? null)
  ) {
    return null;
  }

  return brandPersistedCaseLawCitationId(id);
};

export const encodeCitationCursor = (id: SafeId<"caseLawCitation">): string =>
  encodePaginationCursor([id]);

/** The citation page cursor `decodeCitationCursor` accepts: bound to its filter. */
export const encodeCitationPageCursor = ({
  id,
  query,
}: {
  id: SafeId<"caseLawCitation">;
  query: Omit<ListDecisionCitationsQuery, "cursor">;
}): string =>
  encodePaginationCursor([
    id,
    query.direction,
    query.doctrine ?? null,
    query.polarity ?? null,
    query.kinds ?? null,
  ]);

type ScannedRow = {
  id: SafeId<"caseLawCitation">;
  citationText: string;
  sectionIndex: number | null;
  polarity: string | null;
  doctrinalTreatment: DoctrineTreatment | null;
  evidenceQuote: string | null;
  printedBy: SafeId<"caseLawDecision">;
  visible: boolean;
  /**
   * Whether the reader may follow the far end; false while it is queued, and
   * while its country is not public.
   */
  linked: boolean;
  /** Not a duplicate of another language version's row. */
  canonical: boolean;
  /** 1-based position in the page's raw window. */
  ordinal: number;
  decision: RankedRelatedDecisionRow | null;
};

type CreateScannedPageOptions = {
  doctrineAvailable: boolean;
  rows: readonly ScannedRow[];
  limit: number;
  /** Raw rows the query's window examined at most. */
  windowSize: number;
  toRelatedDecision: (row: RankedRelatedDecisionRow) => RankedRelatedDecision;
  query: Omit<ListDecisionCitationsQuery, "cursor">;
};

/**
 * The page keeps the scan's own boundary: the cursor advances over every
 * examined row, visible or not, so a run of hidden rows can never stall it,
 * and a page may legitimately hold fewer than `limit` items.
 *
 * Duplicates of another version's rows are skipped inside a raw window of
 * `windowSize` rows; when the window fills before the page does, the page
 * ends at the window's last row (`ordinal === windowSize`), which the query
 * returns whether or not it is canonical, so the next page resumes after it.
 */
const createScannedPage = ({
  doctrineAvailable,
  rows,
  limit,
  windowSize,
  toRelatedDecision,
  query,
}: CreateScannedPageOptions): Page<DecisionCitationRow> => {
  const canonical = rows.filter((row) => row.canonical);
  const scanned = canonical.slice(0, limit);
  const items: DecisionCitationRow[] = [];
  for (const row of scanned) {
    if (!row.visible) {
      continue;
    }
    items.push({
      id: row.id,
      printedBy: row.printedBy,
      citationText: row.citationText,
      sectionIndex: row.sectionIndex,
      treatment: treatmentOf(row.polarity),
      doctrine: doctrineOf(doctrineAvailable, row.doctrinalTreatment),
      evidenceQuote: row.evidenceQuote,
      decision:
        row.linked && row.decision !== null
          ? toRelatedDecision(row.decision)
          : null,
    });
  }
  const lastScanned = scanned.at(-1);
  const windowEnd = rows.find((row) => row.ordinal === windowSize);
  let boundary: SafeId<"caseLawCitation"> | null = null;
  if (canonical.length > limit && lastScanned !== undefined) {
    boundary = lastScanned.id;
  } else if (windowEnd !== undefined) {
    boundary = windowEnd.id;
  }

  return {
    items,
    limit,
    nextCursor:
      boundary === null
        ? null
        : encodeCitationPageCursor({ id: boundary, query }),
  };
};

/**
 * Which end of a row a read anchors on, and which it shows as `relatedId`,
 * belongs to `decision-work.ts`: every read here anchors on the subject's
 * work, never on the subject row alone.
 */
type DirectionSpec = {
  /** Whether an unresolved row (no far end) still belongs to the reader. */
  keepsUnresolved: boolean;
};

const DIRECTION_SPECS = {
  incoming: { keepsUnresolved: false },
  outgoing: { keepsUnresolved: true },
} as const satisfies Record<CitationDirection, DirectionSpec>;

/**
 * Whether a far end's country is on the subject's own list: the far end is
 * handed to the reader only then. Null (no far end) reads as false.
 */
const inReadableCountry = (
  country: SQLWrapper,
  countries: readonly string[],
): SQL<boolean> => sql<boolean>`(${inArray(country, [...countries])}) IS TRUE`;

/**
 * A row the reader may see: its far end is a held decision from a source that
 * allows redistribution, published rather than listing-only, and (incoming)
 * in a public country; or (outgoing only) there is no far end to protect.
 *
 * An outgoing row whose far end is in a country not public yet is seen as its
 * text alone: the subject prints it, and it read the same before the far end
 * was held. `linked` keeps that far end from the reader. An incoming
 * row is the far end's own text, so it is seen only where that decision is.
 *
 * The one gate for every related-decision read in this module: the list, the
 * exact and bounded summaries and the leading rows all filter through it, so
 * a new disposition reaches them together. It decides from the row's
 * direction, never from what a caller says the direction keeps.
 * `case-law-public-route-invariants.test.ts` holds the module to it.
 */
const visibleFor = ({
  direction,
  showsFarEnd = false,
  related,
  country,
  countries,
}: {
  /** A column where one read holds both directions. */
  direction: CitationDirection | SQLWrapper;
  /** The read shows the far end itself, so a row kept as text has no place. */
  showsFarEnd?: boolean;
  /**
   * The far end's country. Its row comes from the published-decision view or
   * from the citation projection, which holds only published far ends, so
   * publication needs no second check here.
   */
  country: SQLWrapper;
  /** The subject's own country list; the far end answers to the same list. */
  countries: readonly string[];
  /** The far-end id as the enclosing query can see it. */
  related: SQLWrapper;
}): SQL<boolean> => {
  const fromOpenSource = sql`(
    ${relatedSource.id} IS NOT NULL
    AND ${redistributableCaseLawSourceFor(relatedSource.descriptor)}
  )`;
  const keptAsText = sql<boolean>`(${related} IS NULL OR ${fromOpenSource})`;
  const open = sql<boolean>`(${fromOpenSource} AND ${inReadableCountry(country, countries)})`;
  const seen = (of: CitationDirection): SQL<boolean> =>
    DIRECTION_SPECS[of].keepsUnresolved && !showsFarEnd ? keptAsText : open;
  return typeof direction === "string"
    ? seen(direction)
    : sql<boolean>`(
        (${direction} = 'incoming' AND ${seen("incoming")})
        OR (${direction} = 'outgoing' AND ${seen("outgoing")})
      )`;
};

/**
 * Only precedent citations draw the graph: a reference to the judgment under
 * review names the case's own history, not an authority it relies on.
 */
const precedentOnly = eq(caseLawCitations.kind, CITATION_KIND.PRECEDENT);

type CitationPageRow = Awaited<
  ReturnType<typeof decisionCitationPageQuery>
>[number];

/**
 * A far end absorbed into another decision opens that decision
 * (`readAbsorbedDecisionTargets`), so its row shows and links that decision,
 * visible as the decision is. An outgoing row that repeats a citation the
 * work states already is hidden rather than dropped, so the cursor still
 * advances over it. Only far ends the published lookup missed are followed,
 * so a page with none reads nothing more.
 */
const followAbsorbedFarEnds = async ({
  tx,
  countries,
  direction,
  work,
  rows,
}: {
  tx: CaseLawPublicReadTransaction;
  countries: readonly string[];
  direction: CitationDirection;
  work: DecisionWork;
  rows: readonly CitationPageRow[];
}): Promise<readonly CitationPageRow[]> => {
  const missed = rows.flatMap(({ farEndId, decision }) =>
    farEndId !== null && decision === null ? [farEndId] : [],
  );
  if (missed.length === 0) {
    return rows;
  }
  const targets = await readAbsorbedDecisionTargets(tx, missed);
  if (targets.size === 0) {
    return rows;
  }
  const holderIds = [...new Set(targets.values())];
  const holders = await tx
    .select({
      decision: relatedDecisionColumns,
      visible: visibleFor({
        countries,
        direction,
        related: publishedCaseLawDecisions.id,
        country: publishedCaseLawDecisions.country,
      }),
      readable: inReadableCountry(publishedCaseLawDecisions.country, countries),
    })
    .from(publishedCaseLawDecisions)
    .leftJoin(
      relatedSource,
      eq(relatedSource.id, publishedCaseLawDecisions.sourceId),
    )
    .where(publishedDecisionAmong(holderIds))
    .limit(holderIds.length);
  const holderById = new Map(
    holders.map((holder) => [holder.decision.id, holder]),
  );
  const repeats = await readAbsorbedFarEndRepeats(tx, {
    work,
    citationIds:
      direction === "incoming"
        ? []
        : rows.flatMap(({ id, farEndId }) =>
            farEndId !== null && targets.has(farEndId) ? [id] : [],
          ),
  });
  return rows.map((row) => {
    const target =
      row.farEndId === null ? undefined : targets.get(row.farEndId);
    const holder =
      target === undefined ? undefined : holderById.get(decisionIdOf(target));
    return holder === undefined
      ? row
      : {
          ...row,
          decision: holder.decision,
          linked: row.relatedId !== null && holder.readable,
          visible: holder.visible && !repeats.has(row.id),
        };
  });
};

type ListDecisionCitationsOptions = {
  /**
   * Gated upstream, and the only database handle this read gets: its rows
   * come from the transaction that approved it.
   */
  subject: RedistributableDecisionSubject;
  query: ListDecisionCitationsQuery;
  /**
   * Rows to scan for this page. Capped at the shared page size, which is what
   * the reader surface asks for and what the indexes are sized against; an
   * agent asking for fewer pays for fewer.
   */
  limit?: number;
};

export const listDecisionCitationsHandler = async ({
  subject,
  query,
  limit = LIMITS.caseLawDecisionCitationPageSize,
}: ListDecisionCitationsOptions) => {
  const { countries, tx } = subject;
  const { cursor: _cursor, ...cursorQuery } = query;
  const cursorId = decodeCitationCursor(query.cursor, cursorQuery);
  if (cursorId === null) {
    return status(400, { message: "Invalid cursor" });
  }
  const pageSize = normalizeTenantPageLimit(
    Math.min(limit, LIMITS.caseLawDecisionCitationPageSize),
  );
  const doctrineAvailable = await canReadCitationDoctrine(tx);
  if (query.doctrine !== undefined && !doctrineAvailable) {
    return status(422, { message: "Doctrine filtering is unavailable" });
  }
  const work = await decisionWorkOf(subject);
  const rows = await followAbsorbedFarEnds({
    tx,
    countries,
    direction: query.direction,
    work,
    rows: await decisionCitationPageQuery({
      doctrineAvailable,
      cursorId,
      work,
      direction: query.direction,
      ...(query.doctrine === undefined ? {} : { doctrine: query.doctrine }),
      ...(query.polarity === undefined ? {} : { polarity: query.polarity }),
      ...(query.kinds === undefined ? {} : { kinds: query.kinds }),
      limit: pageSize,
      countries,
      tx,
    }),
  });
  const toRelatedDecision = await withLanguageAlternates(
    tx,
    rows.map((row) =>
      row.visible && row.linked && row.canonical ? row.decision : null,
    ),
  );

  return {
    ...createScannedPage({
      doctrineAvailable,
      rows,
      limit: pageSize,
      windowSize: citationPageWindowSize({
        direction: query.direction,
        limit: pageSize,
        work,
      }),
      toRelatedDecision,
      query: cursorQuery,
    }),
    doctrineAvailability: doctrineAvailable
      ? ("available" as const)
      : ("unavailable" as const),
  };
};

type DecisionCitationPageQueryOptions = {
  /** Whether this reader holds the doctrine grants. */
  doctrineAvailable: boolean;
  cursorId: SafeId<"caseLawCitation"> | undefined;
  /** The subject's work: the page lists the citations of every version. */
  work: DecisionWork;
  direction: CitationDirection;
  doctrine?: Exclude<DoctrineTreatment, "not_stated">;
  polarity?: CitationTreatment;
  /** `all` keeps the case's own history; see the query's `kinds`. */
  kinds?: "all";
  limit: number;
  countries: readonly string[];
  tx: CaseLawPublicReadTransaction;
};

/**
 * Raw rows one page examines at most. A row the canonical rule drops belongs
 * to a citing judgment with at most the work ceiling of versions, so this
 * window holds a full page unless the rows of other versions crowd it, and a
 * page that must skip more ends at the window instead of reading on.
 */
const citationPageWindowSize = ({
  direction,
  limit,
  work,
}: {
  direction: CitationDirection;
  limit: number;
  work: DecisionWork;
}): number =>
  canonicalRuleApplies(direction, work)
    ? (limit + 1) * DECISION_WORK_MANIFESTATIONS_MAX
    : limit + 1;

export const decisionCitationPageQuery = ({
  doctrineAvailable,
  cursorId,
  work,
  direction,
  doctrine,
  polarity,
  kinds,
  limit,
  countries,
  tx,
}: DecisionCitationPageQueryOptions) => {
  let doctrineFilter: SQL | undefined;
  if (doctrine !== undefined) {
    doctrineFilter = doctrineAvailable
      ? eq(caseLawCitations.doctrinalTreatment, doctrine)
      : sql`false`;
  }
  let polarityFilter: SQL | undefined;
  if (polarity === "unclassified") {
    polarityFilter = sql`(${caseLawCitations.polarity} IS NULL OR ${caseLawCitations.polarity} = ${POLARITY.UNKNOWN})`;
  } else if (polarity !== undefined) {
    polarityFilter = eq(caseLawCitations.polarity, polarity);
  }

  const windowSize = citationPageWindowSize({ direction, limit, work });
  const window = workCitationStream({
    tx,
    work,
    direction,
    fields: {
      doctrinalTreatment: doctrinalTreatmentField(doctrineAvailable),
      evidenceQuote: doctrineEvidenceQuoteField(doctrineAvailable),
    },
    where: and(
      kinds === "all" ? undefined : precedentOnly,
      doctrineFilter,
      polarityFilter,
    ),
    after: cursorId,
    limit: windowSize,
  });
  const candidates = tx
    .select({
      id: window.id,
      citationText: window.citationText,
      relatedId: window.relatedId,
      farEndId: window.farEndId,
      sectionIndex: window.sectionIndex,
      polarity: window.polarity,
      doctrinalTreatment: window.doctrinalTreatment,
      evidenceQuote: window.evidenceQuote,
      printedBy: window.citingDecisionId,
      ordinal: window.ordinal,
      canonical: window.canonical,
    })
    .from(window)
    .where(sql`(${window.ordinal} = ${windowSize} OR ${window.canonical})`)
    .orderBy(asc(window.id))
    .limit(limit + 1)
    .as("citation_graph_candidates");
  // Looked up by the stored far end, so visibility does not move while the
  // far end is queued; `linked` says whether the reader may follow it.
  const relatedDecision = relatedDecisionLookup(tx, candidates.farEndId);
  // Every lookup row carries its id, so joining on it matches the same rows
  // as `true` and proves `decision` matched whenever its id is not NULL.
  return tx
    .select({
      id: candidates.id,
      citationText: candidates.citationText,
      sectionIndex: candidates.sectionIndex,
      polarity: candidates.polarity,
      doctrinalTreatment: candidates.doctrinalTreatment,
      evidenceQuote: candidates.evidenceQuote,
      printedBy: candidates.printedBy,
      ordinal: candidates.ordinal,
      canonical: candidates.canonical,
      farEndId: candidates.farEndId,
      relatedId: candidates.relatedId,
      linked: sql<boolean>`(${candidates.relatedId} IS NOT NULL AND ${inReadableCountry(relatedDecision.country, countries)})`,
      visible: visibleFor({
        countries,
        direction,
        related: candidates.farEndId,
        country: relatedDecision.country,
      }),
      decision: {
        id: relatedDecision.id,
        caseNumber: relatedDecision.caseNumber,
        caseNumberType: relatedDecision.caseNumberType,
        country: relatedDecision.country,
        court: relatedDecision.court,
        courtId: relatedDecision.courtId,
        sourceUrl: relatedDecision.sourceUrl,
        decisionDate: relatedDecision.decisionDate,
        decisionType: relatedDecision.decisionType,
        ecli: relatedDecision.ecli,
        language: relatedDecision.language,
        languageGroupKey: relatedDecision.languageGroupKey,
        slug: relatedDecision.slug,
        citationAuthority: relatedDecision.citationAuthority,
      },
    })
    .from(candidates)
    .leftJoinLateral(relatedDecision, isNotNull(relatedDecision.id))
    .leftJoin(relatedSource, eq(relatedSource.id, relatedDecision.sourceId))
    .orderBy(asc(candidates.id))
    .limit(limit + 1);
};

export type CitationTreatmentCounts = Record<CitationTreatment, number>;

export type CitationYearCounts = CitationTreatmentCounts & { year: number };

/** How far back the per-year rollup reaches, counted to the current year. */
export const CITATION_TIMELINE_MAX_YEARS = CASE_LAW_CITATION_TIMELINE_MAX_YEARS;

export { CASE_LAW_CITATION_SUMMARY_SCAN_LIMIT as CITATION_SUMMARY_SCAN_LIMIT } from "@stll/api-contract";

const emptyTreatmentCounts = (): CitationTreatmentCounts => ({
  negative: 0,
  neutral: 0,
  positive: 0,
  supportive: 0,
  mixed: 0,
  unclassified: 0,
});

type SummarizeDecisionCitationsOptions = {
  /**
   * Gated upstream, and the only database handle this read gets: its rows
   * come from the transaction that approved it.
   */
  subject: RedistributableDecisionSubject;
  /** The year the timeline ends; injectable so a test can pin it. */
  currentYear?: number;
};

type SummaryRow = {
  direction: CitationDirection;
  /**
   * The citing decision's year for an incoming row inside the timeline span;
   * null for an outgoing row, and for an incoming row whose citing decision
   * is undated or older than the span. Such rows still count toward the
   * direction's totals, so the totals and the list agree even when the
   * timeline cannot place them.
   */
  year: number | null;
  polarity: string | null;
  count: number;
  capped: boolean;
};

type DecisionCitationSummaryQueryOptions = {
  currentYear: number;
  decisionId: SafeId<"caseLawDecision">;
  countries: readonly string[];
  tx: CaseLawPublicReadTransaction;
  doctrineAvailable?: boolean;
};

export const decisionCitationStatsStateQuery = ({
  tx,
  decisionId,
}: Pick<DecisionCitationSummaryQueryOptions, "tx" | "decisionId">) =>
  tx
    .select({
      status: caseLawDecisionCitationStatsState.status,
      hostQueued: citationHostQueuedSql(decisionId),
    })
    .from(caseLawDecisionCitationStatsState)
    .where(eq(caseLawDecisionCitationStatsState.decisionId, decisionId))
    .limit(1);

/** Incoming years plus undated incoming/outgoing, each with a stored polarity. */
export const EXACT_CITATION_SUMMARY_MAX_ROWS =
  (CITATION_TIMELINE_MAX_YEARS + 2) * POLARITIES.length;

/** A SUM over projection buckets, independent of the decision's edge count. */
export const exactDecisionCitationSummaryQuery = ({
  limit,
  currentYear,
  decisionId,
  countries,
  tx,
}: DecisionCitationSummaryQueryOptions & { limit: number }) => {
  const stats = caseLawDecisionCitationStats;
  const firstYear = currentYear - (CITATION_TIMELINE_MAX_YEARS - 1);
  const year = sql<number | null>`CASE WHEN ${stats.direction} = 'incoming'
    AND ${stats.relatedYear} BETWEEN ${firstYear} AND ${currentYear}
    THEN ${stats.relatedYear} END`;
  return tx
    .select({
      direction: stats.direction,
      year: year.as("year"),
      polarity: stats.polarity,
      count: sql<number>`coalesce(sum(${stats.count}), 0)::double precision`.as(
        "count",
      ),
      capped: sql<boolean>`false`.as("capped"),
    })
    .from(stats)
    .leftJoin(relatedSource, eq(relatedSource.id, stats.relatedSourceId))
    .where(
      and(
        eq(stats.decisionId, decisionId),
        visibleFor({
          countries,
          direction: stats.direction,
          related: stats.relatedSourceId,
          country: stats.relatedCountry,
        }),
      ),
    )
    .groupBy(stats.direction, sql`2`, stats.polarity)
    .limit(limit);
};

/**
 * How many precedent citations each direction holds, by treatment, and the
 * incoming ones by year, beside the decision's stored citation count.
 *
 * `incomingCount` is the one count every surface shows
 * (`stored-citation-count.ts`); the split explains it and is no second count.
 * The split counts only what the list would show, so it and the rows agree:
 * a citation whose far end may not be redistributed is absent from both, and
 * so is a language version's copy of a citation another version holds.
 * Exact projections serve totals and the timeline after per-decision backfill,
 * for a decision that is its work's only version: the projection counts one
 * row's edges and cannot tell several versions' copies of one citation apart.
 * A decision whose incoming citations the drain is deciding again reads the
 * edge scan until they settle. The projection holds no citation of an absorbed
 * row, which counts for the decision it went into; those are read beside it
 * (`absorbedOutgoingSummaryQuery`), and the totals are exact while they fit
 * that read's window.
 * Every other read keeps the bounded edge scan over the work and advertises
 * lower bounds.
 */
export const summarizeDecisionCitationsHandler = async ({
  subject,
  currentYear = Temporal.Now.plainDateISO("UTC").year,
}: SummarizeDecisionCitationsOptions) => {
  const { countries, tx } = subject;
  const decisionId = decisionIdOf(subject.id);
  const work = await decisionWorkOf(subject);
  const stored = await tx
    .select({ citationCount: publishedCaseLawDecisions.citationCount })
    .from(publishedCaseLawDecisions)
    .where(publishedDecisionIs(subject.id))
    .limit(1);
  const state = isSingleManifestationWork(work)
    ? await decisionCitationStatsStateQuery({ tx, decisionId })
    : [];
  // The projection still counts a queued decision's incoming citations,
  // which the list hides until the drain settles them; the edge scan agrees
  // with the list meanwhile.
  const isProjected =
    state.at(0)?.status === "exact" && state.at(0)?.hostQueued === false;
  const rows = isProjected
    ? [
        ...(await boundedAll({
          invariant:
            "citation direction/year grouping and stored polarity domain",
          max: EXACT_CITATION_SUMMARY_MAX_ROWS,
          table: "case_law_decision_citation_stats",
          query: (limit) =>
            exactDecisionCitationSummaryQuery({
              currentYear,
              decisionId,
              countries,
              tx,
              limit,
            }),
        })),
        ...(await absorbedOutgoingSummaryQuery({ work, countries, tx })),
      ]
    : await decisionCitationSummaryQuery({
        currentYear,
        work,
        countries,
        tx,
      }).summary;

  const totals: Record<CitationDirection, CitationTreatmentCounts> = {
    incoming: emptyTreatmentCounts(),
    outgoing: emptyTreatmentCounts(),
  };
  const capped: Record<CitationDirection, boolean> = {
    incoming: false,
    outgoing: false,
  };
  const byYear = new Map<number, CitationYearCounts>();
  for (const row of rows satisfies readonly SummaryRow[]) {
    if (row.direction === "incoming") {
      capped.incoming ||= row.capped;
    } else {
      capped.outgoing ||= row.capped;
    }
    if (row.count === 0) {
      continue;
    }
    const treatment = treatmentOf(row.polarity);
    totals[row.direction][treatment] += row.count;
    if (row.year === null) {
      continue;
    }
    const counts = byYear.get(row.year) ?? {
      ...emptyTreatmentCounts(),
      year: row.year,
    };
    counts[treatment] += row.count;
    byYear.set(row.year, counts);
  }

  const summary = {
    incomingCount: storedCitationCountOf(stored.at(0)?.citationCount ?? null),
    incoming: totals.incoming,
    outgoing: totals.outgoing,
    incomingByYear: [...byYear.values()].toSorted((a, b) => a.year - b.year),
  };
  // The projection has no window; the citations of absorbed rows do.
  const precision =
    isProjected && !capped.outgoing
      ? { status: "exact" as const }
      : { status: "bounded" as const, capped };
  return {
    ...summary,
    precision,
  };
};

export type DecisionCitationSummary = Awaited<
  ReturnType<typeof summarizeDecisionCitationsHandler>
>;

/**
 * The work's outgoing citations of rows absorbed into another decision,
 * counted for the decision each row went into: visible as that decision is,
 * nothing while it is not published, and a citation the work states already
 * counts no second time (`absorbedFarEndRepeatsSql`). Neither the stored
 * projection nor the edge scan counts these, since both read the far end as
 * it is stored, so the two add this read to theirs. It examines the window
 * the edge scan does, and `capped` says when the work holds more.
 */
export const absorbedOutgoingSummaryQuery = ({
  doctrineAvailable = false,
  work,
  countries,
  tx,
}: Omit<DecisionCitationScanOptions, "currentYear">) => {
  const candidates = workCitationStream({
    tx,
    work,
    direction: "outgoing",
    fields: {
      doctrinalTreatment: doctrinalTreatmentField(doctrineAvailable),
      evidenceQuote: NO_EVIDENCE_QUOTE,
    },
    limit: CITATION_SUMMARY_SCAN_LIMIT + 1,
  });
  const absorbedRow = absorbedRowLookup(tx, candidates.farEndId);
  const openedDecision = relatedDecisionLookup(tx, absorbedRow.decisionId);
  const visible = visibleFor({
    countries,
    direction: "outgoing",
    related: absorbedRow.decisionId,
    country: openedDecision.country,
  });
  const repeats = absorbedFarEndRepeatsSql({
    work,
    row: candidates,
    decisionId: absorbedRow.decisionId,
  });
  return tx
    .select({
      direction: sql<CitationDirection>`'outgoing'`.as("direction"),
      year: sql<number | null>`NULL::int`.as("year"),
      polarity: candidates.polarity,
      doctrinalTreatment: candidates.doctrinalTreatment,
      count:
        sql<number>`count(*) FILTER (WHERE ${candidates.ordinal} <= ${CITATION_SUMMARY_SCAN_LIMIT} AND ${eq(candidates.kind, CITATION_KIND.PRECEDENT)} AND ${visible} AND ${candidates.canonical} AND NOT ${repeats})::int`.as(
          "count",
        ),
      capped:
        sql<boolean>`bool_or(${candidates.ordinal} > ${CITATION_SUMMARY_SCAN_LIMIT})`.as(
          "capped",
        ),
    })
    .from(candidates)
    .leftJoinLateral(absorbedRow, sql`true`)
    .leftJoinLateral(openedDecision, sql`true`)
    .leftJoin(relatedSource, eq(relatedSource.id, openedDecision.sourceId))
    .where(
      or(
        isNotNull(absorbedRow.decisionId),
        gt(candidates.ordinal, CITATION_SUMMARY_SCAN_LIMIT),
      ),
    )
    .groupBy(candidates.polarity, candidates.doctrinalTreatment);
};

type DecisionCitationScanOptions = {
  currentYear: number;
  /** The subject's work: the scan reads the edges of every version. */
  work: DecisionWork;
  countries: readonly string[];
  tx: CaseLawPublicReadTransaction;
  doctrineAvailable?: boolean;
};

/**
 * The bounded summary and top-citer ranking share the raw incoming window.
 * Ranking precision is independent of the summary's projection precision:
 * non-precedent and hidden edges, and other versions' copies of a citation,
 * still occupy places in this window.
 */
export const decisionCitationSummaryQuery = ({
  doctrineAvailable = false,
  currentYear,
  work,
  countries,
  tx,
}: DecisionCitationScanOptions) => {
  const candidatesFor = (direction: CitationDirection) => {
    const window = workCitationStream({
      tx,
      work,
      direction,
      fields: {
        doctrinalTreatment: doctrinalTreatmentField(doctrineAvailable),
        evidenceQuote: NO_EVIDENCE_QUOTE,
      },
      limit: CITATION_SUMMARY_SCAN_LIMIT + 1,
    });
    return { window, canonical: window.canonical };
  };

  const { window: incomingCandidates, canonical: incomingCanonical } =
    candidatesFor("incoming");
  const relatedDecision = relatedDecisionLookup(
    tx,
    incomingCandidates.relatedId,
  );
  const firstYear = currentYear - (CITATION_TIMELINE_MAX_YEARS - 1);
  const citingYearInSpan = sql<number | null>`CASE
    WHEN ${relatedDecision.decisionDate} >= make_date(${firstYear}::int, 1, 1)
     AND ${relatedDecision.decisionDate} < make_date(${currentYear + 1}::int, 1, 1)
    THEN extract(year from ${relatedDecision.decisionDate})::int
  END`;
  const incomingVisible = visibleFor({
    countries,
    direction: "incoming",
    related: incomingCandidates.relatedId,
    country: relatedDecision.country,
  });

  const incoming = tx
    .select({
      direction: sql<CitationDirection>`'incoming'`.as("direction"),
      year: citingYearInSpan.as("year"),
      polarity: incomingCandidates.polarity,
      doctrinalTreatment: incomingCandidates.doctrinalTreatment,
      count:
        sql<number>`count(*) FILTER (WHERE ${incomingCandidates.ordinal} <= ${CITATION_SUMMARY_SCAN_LIMIT} AND ${eq(incomingCandidates.kind, CITATION_KIND.PRECEDENT)} AND ${incomingVisible} AND ${incomingCanonical})::int`.as(
          "count",
        ),
      capped:
        sql<boolean>`bool_or(${incomingCandidates.ordinal} > ${CITATION_SUMMARY_SCAN_LIMIT})`.as(
          "capped",
        ),
    })
    .from(incomingCandidates)
    .leftJoinLateral(relatedDecision, sql`true`)
    .leftJoin(relatedSource, eq(relatedSource.id, relatedDecision.sourceId))
    // By ordinal: the year expression binds its bounds as parameters, and
    // a second rendering would bind fresh ones the planner cannot match.
    .groupBy(
      sql`2`,
      incomingCandidates.polarity,
      incomingCandidates.doctrinalTreatment,
    );

  const { window: outgoingCandidates, canonical: outgoingCanonical } =
    candidatesFor("outgoing");
  // Counted against the stored far end, as the list shows it.
  const outgoingDecision = relatedDecisionLookup(
    tx,
    outgoingCandidates.farEndId,
  );
  const outgoingVisible = visibleFor({
    countries,
    direction: "outgoing",
    related: outgoingCandidates.farEndId,
    country: outgoingDecision.country,
  });

  const outgoing = tx
    .select({
      direction: sql<CitationDirection>`'outgoing'`.as("direction"),
      year: sql<number | null>`NULL::int`.as("year"),
      polarity: outgoingCandidates.polarity,
      doctrinalTreatment: outgoingCandidates.doctrinalTreatment,
      count:
        sql<number>`count(*) FILTER (WHERE ${outgoingCandidates.ordinal} <= ${CITATION_SUMMARY_SCAN_LIMIT} AND ${eq(outgoingCandidates.kind, CITATION_KIND.PRECEDENT)} AND ${outgoingVisible} AND ${outgoingCanonical})::int`.as(
          "count",
        ),
      capped:
        sql<boolean>`bool_or(${outgoingCandidates.ordinal} > ${CITATION_SUMMARY_SCAN_LIMIT})`.as(
          "capped",
        ),
    })
    .from(outgoingCandidates)
    .leftJoinLateral(outgoingDecision, sql`true`)
    .leftJoin(relatedSource, eq(relatedSource.id, outgoingDecision.sourceId))
    .groupBy(
      outgoingCandidates.polarity,
      outgoingCandidates.doctrinalTreatment,
    );

  /**
   * The few decisions citing this one a reader should see first, one row per
   * decision however often it cites the case: the most authoritative by the
   * materialized citation authority search ranks by, the most recent among
   * equals. Only citations the counts above count take part, so a citing
   * judgment appears once, as the version that holds its canonical rows.
   */
  const topCiting = (limit: number) => {
    const { window: candidates, canonical } = candidatesFor("incoming");
    const citingDecision = relatedDecisionLookup(tx, candidates.relatedId);
    const publishedBy = eq(relatedSource.id, citingDecision.sourceId);
    const columns = {
      id: citingDecision.id,
      caseNumber: citingDecision.caseNumber,
      caseNumberType: citingDecision.caseNumberType,
      country: citingDecision.country,
      court: citingDecision.court,
      courtId: citingDecision.courtId,
      sourceUrl: citingDecision.sourceUrl,
      decisionDate: citingDecision.decisionDate,
      decisionType: citingDecision.decisionType,
      ecli: citingDecision.ecli,
      language: citingDecision.language,
      languageGroupKey: citingDecision.languageGroupKey,
      slug: citingDecision.slug,
      citationAuthority: citingDecision.citationAuthority,
    };
    return tx
      .select(columns)
      .from(candidates)
      .innerJoinLateral(citingDecision, sql`true`)
      .innerJoin(relatedSource, publishedBy)
      .where(
        and(
          lte(candidates.ordinal, CITATION_SUMMARY_SCAN_LIMIT),
          eq(candidates.kind, CITATION_KIND.PRECEDENT),
          visibleFor({
            countries,
            direction: "incoming",
            showsFarEnd: true,
            related: candidates.relatedId,
            country: citingDecision.country,
          }),
          canonical,
        ),
      )
      .groupBy(...Object.values(columns))
      .orderBy(
        desc(citingDecision.citationAuthority),
        sql`${citingDecision.decisionDate} DESC NULLS LAST`,
        asc(citingDecision.id),
      )
      .limit(limit);
  };

  return {
    // One row per (direction, year-or-null, stored polarity), and the outgoing
    // ones once more for absorbed far ends: the span and the polarity check
    // constraint already cap it, this states the cap.
    summary: unionAll(
      incoming,
      outgoing,
      absorbedOutgoingSummaryQuery({ doctrineAvailable, work, countries, tx }),
    ).limit(
      (CITATION_TIMELINE_MAX_YEARS + 3) *
        (POLARITIES.length + 1) *
        (DOCTRINAL_TREATMENTS.length + 1),
    ),
    topCiting,
    incomingWindowOverflow: tx
      .select({ ordinal: incomingCandidates.ordinal })
      .from(incomingCandidates)
      .where(gt(incomingCandidates.ordinal, CITATION_SUMMARY_SCAN_LIMIT))
      .limit(1),
  };
};

type DoctrineCounts = Record<DoctrineTreatment | "unread", number>;

export type DecisionDoctrineSummary =
  | { status: "unavailable" }
  | {
      status: "available";
      counts: Record<CitationDirection, DoctrineCounts>;
      capped: Record<CitationDirection, boolean>;
      candidateWindow: typeof CITATION_SUMMARY_SCAN_LIMIT;
    };

export const summarizeDecisionDoctrineHandler = async ({
  subject,
}: SummarizeDecisionCitationsOptions): Promise<DecisionDoctrineSummary> => {
  const { countries, tx } = subject;
  if (!(await canReadCitationDoctrine(tx))) {
    return { status: "unavailable" };
  }
  const rows = await decisionCitationSummaryQuery({
    currentYear: 0,
    work: await decisionWorkOf(subject),
    countries,
    tx,
    doctrineAvailable: true,
  }).summary;
  const countOf = (
    direction: CitationDirection,
    treatment: DoctrineTreatment | "unread",
  ) => {
    let total = 0;
    for (const row of rows) {
      if (
        row.direction === direction &&
        (row.doctrinalTreatment ?? "unread") === treatment
      ) {
        total += row.count;
      }
    }
    return total;
  };
  const countsFor = (direction: CitationDirection): DoctrineCounts => ({
    distinguishes: countOf(direction, "distinguishes"),
    limits: countOf(direction, "limits"),
    not_stated: countOf(direction, "not_stated"),
    unread: countOf(direction, "unread"),
  });
  const cappedFor = (direction: CitationDirection) =>
    rows.some((row) => row.direction === direction && row.capped);
  return {
    status: "available",
    counts: {
      incoming: countsFor("incoming"),
      outgoing: countsFor("outgoing"),
    },
    capped: {
      incoming: cappedFor("incoming"),
      outgoing: cappedFor("outgoing"),
    },
    candidateWindow: CITATION_SUMMARY_SCAN_LIMIT,
  };
};

type TopCitingDecisionsOptions = {
  subject: RedistributableDecisionSubject;
  /** Read in the subject's transaction; reused by the digest. */
  summary: DecisionCitationSummary;
  /** Distinct citing decisions to return. */
  limit: number;
};

/**
 * The year the summary statement's timeline would end on. The top citers
 * read none of the timeline, so any year builds the same ranking; a fixed
 * one keeps this read free of a clock it has no use for.
 */
const TOP_CITING_TIMELINE_YEAR = 0;

export type TopCitingDecisionsResult = { items: RankedRelatedDecision[] } & (
  | { precision: "exact" }
  | {
      precision: "bounded";
      candidateWindow: typeof CITATION_SUMMARY_SCAN_LIMIT;
    }
);

/**
 * The top citing decisions, ranked within the raw incoming candidate window.
 * Unlike `listLeadingCitationsHandler` it is not split by treatment, so a
 * decision cited mostly one way still names `limit` citing decisions.
 */
export const listTopCitingDecisionsHandler = async ({
  subject,
  summary,
  limit,
}: TopCitingDecisionsOptions): Promise<TopCitingDecisionsResult> => {
  const { countries, tx } = subject;
  const query = decisionCitationSummaryQuery({
    currentYear: TOP_CITING_TIMELINE_YEAR,
    work: await decisionWorkOf(subject),
    countries,
    tx,
  });
  const rows = await query.topCiting(limit);
  const toRelatedDecision = await withLanguageAlternates(tx, rows);
  const items = rows.map((row) => toRelatedDecision(row));
  const incomingTotal = Object.values(summary.incoming).reduce(
    (total, count) => total + count,
    0,
  );
  if (
    summary.precision.status !== "exact" ||
    incomingTotal > CITATION_SUMMARY_SCAN_LIMIT
  ) {
    return {
      items,
      precision: "bounded",
      candidateWindow: CITATION_SUMMARY_SCAN_LIMIT,
    };
  }
  // A filtered projection total cannot account for hidden or procedural edges
  // occupying the raw window. A sentinel keeps those cases bounded too.
  const overflow = await query.incomingWindowOverflow;
  if (overflow.length > 0) {
    return {
      items,
      precision: "bounded",
      candidateWindow: CITATION_SUMMARY_SCAN_LIMIT,
    };
  }
  return { items, precision: "exact" };
};

/** How many decisions each treatment shows before the reader asks for all. */
export const LEADING_CITATIONS_PER_TREATMENT = 3;

export const listLeadingCitationsQuerySchema = v.object({
  direction: v.picklist(CITATION_DIRECTIONS),
});

type ListLeadingCitationsQuery = v.InferOutput<
  typeof listLeadingCitationsQuerySchema
>;

export type LeadingCitationRow = {
  id: SafeId<"caseLawCitation">;
  citationText: string;
  sectionIndex: number | null;
  treatment: CitationTreatment;
  /** Resolved by construction: only a held decision can lead. */
  decision: RankedRelatedDecision;
};

type ListLeadingCitationsOptions = {
  subject: RedistributableDecisionSubject;
  query: ListLeadingCitationsQuery;
};

/**
 * The treatment a row counts under, as SQL, grouping in the database the
 * way `treatmentOf` groups in code. The literal is a constant of this
 * module and is rendered inline rather than bound: the expression appears
 * twice in one statement and the planner must see the same text.
 */
const treatmentSqlFor = (polarity: SQLWrapper) => sql<string>`CASE
  WHEN ${polarity} IS NULL
    OR ${polarity} = ${sql.raw(`'${POLARITY.UNKNOWN}'`)}
  THEN 'unclassified'
  ELSE ${polarity}
END`;

/**
 * The few decisions per treatment a reader should see first: the most
 * authoritative decisions citing this one (or cited by it), one row per
 * decision even where it cites the case several times. Ranked by the far
 * decision's materialized citation authority, which search ranks by too,
 * so the two surfaces agree on what "leading" means.
 *
 * A decision that is its work's only version ranks every edge it holds. A
 * work of several versions holds each citation once per version that prints
 * it, so its leaders are ranked within the same bounded window the summary
 * counts; a far decision appears once, as the version holding the canonical
 * rows.
 */
export const listLeadingCitationsHandler = async ({
  subject,
  query,
}: ListLeadingCitationsOptions): Promise<{ items: LeadingCitationRow[] }> => {
  const { countries, tx } = subject;
  const work = await decisionWorkOf(subject);
  const window = workCitationStream({
    tx,
    work,
    direction: query.direction,
    fields: {
      doctrinalTreatment: doctrinalTreatmentField(false),
      evidenceQuote: NO_EVIDENCE_QUOTE,
    },
    where: precedentOnly,
    limit: isSingleManifestationWork(work)
      ? undefined
      : CITATION_SUMMARY_SCAN_LIMIT,
  });
  // A citation of an absorbed row leads as one of the decision it went into.
  const absorbedRow = absorbedRowLookup(tx, window.relatedId);
  const relatedId = sql`coalesce(${absorbedRow.decisionId}, ${window.relatedId})`;
  const relatedDecision = relatedDecisionLookup(tx, relatedId);
  const treatment = treatmentSqlFor(window.polarity);

  // One row per (treatment, far decision): its first citation in the text.
  const mentions = tx
    .select({
      id: window.id,
      citationText: window.citationText,
      sectionIndex: window.sectionIndex,
      polarity: window.polarity,
      treatment: treatment.as("treatment"),
      relatedId: sql<string>`${relatedId}`.as("leading_related_id"),
      authority: relatedDecision.citationAuthority,
      mentionRank: sql<number>`row_number() OVER (
        PARTITION BY ${treatment}, ${relatedId}
        ORDER BY ${window.id}
      )`.as("mention_rank"),
    })
    .from(window)
    .leftJoinLateral(absorbedRow, sql`true`)
    .innerJoinLateral(relatedDecision, sql`true`)
    .innerJoin(relatedSource, eq(relatedSource.id, relatedDecision.sourceId))
    .where(
      and(
        // Before ranking, so a hidden decision cannot take a leader's place.
        // Only a held decision can lead, whatever the direction keeps.
        visibleFor({
          countries,
          direction: query.direction,
          showsFarEnd: true,
          related: relatedId,
          country: relatedDecision.country,
        }),
        window.canonical,
      ),
    )
    .as("leading_mentions");

  const ranked = tx
    .select({
      id: mentions.id,
      citationText: mentions.citationText,
      sectionIndex: mentions.sectionIndex,
      polarity: mentions.polarity,
      relatedId: mentions.relatedId,
      rank: sql<number>`row_number() OVER (
        PARTITION BY ${mentions.treatment}
        ORDER BY ${mentions.authority} DESC, ${mentions.id}
      )`.as("authority_rank"),
    })
    .from(mentions)
    .where(eq(mentions.mentionRank, 1))
    .as("leading_ranked");
  const rankedDecision = relatedDecisionLookup(
    tx,
    sql`${ranked.relatedId}::uuid`,
  );

  const rows = await tx
    .select({
      id: ranked.id,
      citationText: ranked.citationText,
      sectionIndex: ranked.sectionIndex,
      polarity: ranked.polarity,
      decision: {
        id: rankedDecision.id,
        caseNumber: rankedDecision.caseNumber,
        caseNumberType: rankedDecision.caseNumberType,
        country: rankedDecision.country,
        court: rankedDecision.court,
        courtId: rankedDecision.courtId,
        sourceUrl: rankedDecision.sourceUrl,
        decisionDate: rankedDecision.decisionDate,
        decisionType: rankedDecision.decisionType,
        ecli: rankedDecision.ecli,
        language: rankedDecision.language,
        languageGroupKey: rankedDecision.languageGroupKey,
        slug: rankedDecision.slug,
        citationAuthority: rankedDecision.citationAuthority,
      },
    })
    .from(ranked)
    .innerJoinLateral(rankedDecision, sql`true`)
    .where(and(sql`${ranked.rank} <= ${LEADING_CITATIONS_PER_TREATMENT}`))
    .orderBy(asc(ranked.rank), asc(ranked.id))
    .limit(CITATION_TREATMENTS.length * LEADING_CITATIONS_PER_TREATMENT);
  const toRelatedDecision = await withLanguageAlternates(
    tx,
    rows.map((row) => row.decision),
  );

  return {
    items: rows.map((row) => ({
      id: row.id,
      citationText: row.citationText,
      sectionIndex: row.sectionIndex,
      treatment: treatmentOf(row.polarity),
      decision: toRelatedDecision(row.decision),
    })),
  };
};
