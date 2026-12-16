// parser-output-unchanged: [case-law-citations] resolves the ids public reads name, a copy of one document included; citation extraction calls nothing here.
/**
 * The publication gate for public decision reads, by construction.
 *
 * A public endpoint that names a decision must answer "not found" when the
 * decision's country is outside the public list, its source may not be
 * redistributed, or the row is listing-only: its citation texts, graph counts
 * and provision references are as much its content as its full text. A
 * listing-only row is a listed identity whose detail never arrived (guide rule
 * 20); it is durable so a later observation can enrich it, and unpublished
 * until one does, here and on every aggregate surface alike.
 * The gate used to be a check each handler remembered to make, and two
 * handlers shipped without it. Here it is the only way to obtain a
 * `RedistributableDecisionSubject`, and every read handler takes one instead
 * of a bare id, so a handler that skips the gate does not typecheck.
 *
 * The subject carries the transaction that gated it, and that transaction is
 * the only database handle a gated handler receives. Resolving in one
 * transaction and reading in another would leave a window where a source
 * turned restricted in between and the content still went out under a brand
 * that says "gated"; carrying the handle closes it, because the content a
 * handler reads can only come from the state the gate approved. The gated
 * transaction is a repeatable-read snapshot, so every statement under it —
 * the gate's and the handler's — sees that one state.
 */
import { panic } from "better-result";
import type { SQL, SQLWrapper } from "drizzle-orm";
import { and, eq, inArray, isNotNull, isNull, not, sql } from "drizzle-orm";

import {
  DECISION_READ_RESOLUTION,
  type DecisionReadResolution,
} from "@stll/api-contract/case-law-decision-resolution";
import {
  PUBLIC_CASE_LAW_COUNTRIES,
  PUBLIC_CASE_LAW_PAGE_COUNTRIES,
} from "@stll/api-contract/case-law-launch-readiness";
import type { PublicCountrySurface } from "@stll/api-contract/public-country-capability";
import { publicCountriesFor } from "@stll/api-contract/public-country-capability";

import { caseLawSources, unredactedCaseLawDecisions } from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import type {
  CaseLawPublicReadDb,
  CaseLawPublicReadTransaction,
} from "@/api/lib/case-law-public-read-db";
import {
  absorbedAnchorPrefix,
  DECISION_ABSORBED_ROWS_MAX,
  decisionAbsorbedIntoSql,
  decisionAbsorptionSql,
  readDecisionAbsorption,
} from "@/api/lib/case-law/decision-absorption";
import { canonicalDecisionIdSql } from "@/api/lib/case-law/decision-alias";
import { normalizePublicDecisionLanguage } from "@/api/lib/case-law/decision-language";
import { publishedCaseLawDecisionFor } from "@/api/lib/case-law/published-decisions-sql";
import { redistributableCaseLawSource } from "@/api/lib/case-law/redistribution";
import type {
  SavedDecisionAddress,
  SavedDecisionAddresses,
} from "@/api/lib/case-law/saved-decision-addresses";
import { isRedistributable } from "@/api/lib/legal-search/corpus-source";
import { storedObservationIsListingOnly } from "@/api/lib/legal-search/partial-observation-sql";
import { isLocalTestRun } from "@/api/runtime-mode";

/** Module-private, so the subject type is constructible only below. */
const REDISTRIBUTABLE: unique symbol = Symbol("redistributableDecisionSubject");

declare const resolvedDecisionIdBrand: unique symbol;

/**
 * A decision id after the absorption hop: the row a read by the id a
 * request or saved record named reads. Only this module makes one
 * (`resolveDecisionIds`, and the gate's subject), and the per-id read
 * helpers take one, so a read by a bare id does not typecheck.
 *
 * The type is opaque: it is no string and no `SafeId`, so `id as
 * ResolvedDecisionId` does not compile either. Its id, for another table's
 * key or a response, is `decisionIdOf`.
 */
export type ResolvedDecisionId = {
  readonly [resolvedDecisionIdBrand]: "caseLawDecision";
};

// Called only where this module followed the hop; the brand records that.
const markResolved: (
  id: SafeId<"caseLawDecision"> | ResolvedDecisionId,
) => asserts id is ResolvedDecisionId = () => {
  // The hop is the caller's; nothing remains to check at runtime.
};

const resolvedIdOf = (id: SafeId<"caseLawDecision">): ResolvedDecisionId => {
  markResolved(id);
  return id;
};

// Every resolved id was made from one above, so its value is an id.
const markDecisionId: (
  id: SafeId<"caseLawDecision"> | ResolvedDecisionId,
) => asserts id is SafeId<"caseLawDecision"> = () => {
  // Nothing to check at runtime: the brand has no representation.
};

/**
 * The id itself, for a key of another table, a response or a comparison. It
 * is a plain id again: a read by it states no condition on a decision table.
 */
export const decisionIdOf = (
  id: ResolvedDecisionId,
): SafeId<"caseLawDecision"> => {
  markDecisionId(id);
  return id;
};

/**
 * Ids a read of the corpus returned (a search candidate, a citing decision,
 * the version that printed a citation, the row an index entry is written
 * for), as against an address a request, a saved record or a tool call named.
 * Each names a row that was
 * published when it was read, so nothing is followed: should the row have
 * been absorbed since, a published read of it returns nothing and the result
 * drops out, rather than showing a second time as the decision it went into.
 * `scripts/decision-id-read-guard.ts` names the modules that hold such ids.
 */
export const publishedRowIds = (
  ids: readonly SafeId<"caseLawDecision">[],
): ResolvedDecisionId[] => ids.map(resolvedIdOf);

/**
 * The brand for a stubbed gate result in a test that reads no corpus.
 * Outside a local test run it panics, so only the resolver hands out the
 * brand to running code.
 */
export const resolvedDecisionIdForTesting = (
  id: SafeId<"caseLawDecision">,
): ResolvedDecisionId => {
  if (!isLocalTestRun()) {
    panic("resolvedDecisionIdForTesting is only available to local test runs.");
  }
  return resolvedIdOf(id);
};

/** How the requested address reached the subject. */
type DecisionSubjectResolution = DecisionReadResolution<
  SafeId<"caseLawDecision">
>;

/**
 * A decision the public may read: resolved and gated in one place.
 *
 * `tx` is the transaction the gate ran in. A handler reads through it and
 * receives no other handle, so its rows and the gate's verdict come from one
 * snapshot; see the module comment.
 */
export type RedistributableDecisionSubject = {
  readonly id: ResolvedDecisionId;
  readonly resolution: DecisionSubjectResolution;
  readonly tx: CaseLawPublicReadTransaction;
  /**
   * The countries the gate admitted the subject under: its surface's list.
   * Every decision a gated read reaches from the subject (citations, citing
   * decisions, leaders) is filtered against this same list, so a far end is
   * never more public than the subject's own surface allows.
   */
  readonly countries: readonly string[];
  readonly [REDISTRIBUTABLE]: true;
};

type SubjectOfOptions = {
  id: SafeId<"caseLawDecision">;
  resolution: DecisionSubjectResolution;
  tx: CaseLawPublicReadTransaction;
  countries: readonly string[];
};

const subjectOf = ({
  id,
  resolution,
  tx,
  countries,
}: SubjectOfOptions): RedistributableDecisionSubject => ({
  id: resolvedIdOf(id),
  resolution,
  tx,
  countries,
  [REDISTRIBUTABLE]: true,
});

/** How a request names its subject. */
export type DecisionSubjectLocator =
  | { kind: "id"; id: SafeId<"caseLawDecision"> }
  | {
      kind: "slug";
      country: string;
      slug: string;
      language: string | undefined;
    };

/** The case-law country list each public surface answers to. */
export type CaseLawSurfaceCountries = Readonly<
  Record<PublicCountrySurface, readonly string[]>
>;

/**
 * Which country list a read answers to: `identity` resolves decisions and IDs,
 * `pages` serves public pages and sitemaps, and `search` serves search and listing.
 * An identity-public country is on the identity list only. The
 * gate resolves its surface here once and hands the list to every read it
 * admits; tests pass their own table (see `GateSurface`) to exercise a state
 * no country holds.
 */
export const CASE_LAW_SURFACE_COUNTRIES: CaseLawSurfaceCountries = {
  identity: publicCountriesFor("caseLaw", "identity"),
  pages: PUBLIC_CASE_LAW_PAGE_COUNTRIES,
  search: PUBLIC_CASE_LAW_COUNTRIES,
};

/**
 * The surface a gate reads for: a surface name, answered from the table
 * above, or (in tests) a surface with its own table.
 */
export type GateSurface =
  | PublicCountrySurface
  | {
      surface: PublicCountrySurface;
      surfaceCountries: CaseLawSurfaceCountries;
    };

const gateCountries = (surface: GateSurface): readonly string[] =>
  typeof surface === "string"
    ? CASE_LAW_SURFACE_COUNTRIES[surface]
    : surface.surfaceCountries[surface.surface];

const isListed = (countries: readonly string[], country: string): boolean =>
  countries.some((candidate) => candidate === country);

const locatorCondition = (
  locator: DecisionSubjectLocator,
  countries: readonly string[],
) => {
  switch (locator.kind) {
    case "id":
      return eq(unredactedCaseLawDecisions.id, locator.id);
    case "slug": {
      const country = locator.country.toUpperCase();
      const language = normalizePublicDecisionLanguage(locator.language);
      if (
        !isListed(countries, country) ||
        (locator.language !== undefined && language === null)
      ) {
        return null;
      }
      return language === null
        ? and(
            eq(unredactedCaseLawDecisions.country, country),
            eq(unredactedCaseLawDecisions.slug, locator.slug),
          )
        : and(
            eq(unredactedCaseLawDecisions.country, country),
            eq(unredactedCaseLawDecisions.slug, locator.slug),
            sql`replace(lower(${unredactedCaseLawDecisions.language}), '_', '-') = ${language}`,
          );
    }
    default: {
      locator satisfies never;
      return panic(`Unhandled locator: ${String(locator)}`);
    }
  }
};

/** The rows a condition names, whether or not they are published. */
const selectLocatedRows = (
  tx: CaseLawPublicReadTransaction,
  condition: SQL | undefined,
) =>
  tx
    .select({
      id: unredactedCaseLawDecisions.id,
      country: unredactedCaseLawDecisions.country,
      descriptor: caseLawSources.descriptor,
      published: sql<boolean>`${publishedCaseLawDecisionFor(unredactedCaseLawDecisions)}`,
      absorption: decisionAbsorptionSql(unredactedCaseLawDecisions.metadata),
      // The row's own id, unless an alias retired it into another copy.
      canonicalId: canonicalDecisionIdSql(unredactedCaseLawDecisions.id),
    })
    .from(unredactedCaseLawDecisions)
    .innerJoin(
      caseLawSources,
      eq(caseLawSources.id, unredactedCaseLawDecisions.sourceId),
    )
    .where(condition);

/** The row a condition names, whether or not it is published. */
const selectLocatedRow = async (
  tx: CaseLawPublicReadTransaction,
  condition: SQL | undefined,
) => (await selectLocatedRows(tx, condition).limit(1)).at(0);

type LocatedRow = NonNullable<Awaited<ReturnType<typeof selectLocatedRow>>>;

const isRetired = (row: LocatedRow): boolean => row.canonicalId !== row.id;

/** One absorbed row and the decision its address opens. */
export type AbsorbedDecisionHop = {
  /** The absorbed row a saved record names. */
  absorbedId: SafeId<"caseLawDecision">;
  /** The decision it went into, as the record names it. */
  decisionId: SafeId<"caseLawDecision">;
  /**
   * The prefix an anchor into the absorbed row takes in that decision; empty
   * where the two are one document.
   */
  anchorPrefix: string;
};

/** The columns the hop is decided on. */
type AbsorbedRow = Pick<LocatedRow, "id" | "published" | "absorption">;

/**
 * The one hop rule: a row is absorbed only while unpublished and carrying a
 * valid record, and its id then reads the decision the record names. One
 * hop is always the last: the absorption moves the records that named a row
 * it absorbs, and a trigger refuses a record that names an absorbed row
 * (`supplement-absorption.ts`).
 */
const hopOf = (row: AbsorbedRow): AbsorbedDecisionHop | null => {
  if (row.published) {
    return null;
  }
  const absorption = readDecisionAbsorption(row.absorption);
  return absorption === null
    ? null
    : {
        absorbedId: row.id,
        decisionId: absorption.decisionId,
        anchorPrefix: absorbedAnchorPrefix(absorption),
      };
};

const hopsOf = (rows: readonly AbsorbedRow[]): AbsorbedDecisionHop[] =>
  rows.flatMap((row) => {
    const hop = hopOf(row);
    return hop === null ? [] : [hop];
  });

/**
 * A row of the decision's own document resolves as one, without a prefix: an
 * empty prefix would read as a supplement whose blocks are every block. The
 * prefix decides, not the kind the row was absorbed by: a copy of a document
 * that is now a part of the decision is a part of it too.
 */
const absorbedResolution = (
  hop: AbsorbedDecisionHop,
): DecisionSubjectResolution =>
  hop.anchorPrefix === ""
    ? {
        type: DECISION_READ_RESOLUTION.ABSORBED_SAME_DOCUMENT,
        absorbedDecisionId: hop.absorbedId,
      }
    : {
        type: DECISION_READ_RESOLUTION.ABSORBED_SUPPLEMENT,
        absorbedDecisionId: hop.absorbedId,
        anchorPrefix: hop.anchorPrefix,
      };

/** Whether the row is public under its own id; a retired copy never is. */
const isPublic = (row: LocatedRow, countries: readonly string[]): boolean => {
  if (
    !row.published ||
    isRetired(row) ||
    !isListed(countries, row.country) ||
    !isRedistributable(row.descriptor)
  ) {
    return false;
  }
  return true;
};

type ResolveMovedOptions = {
  tx: CaseLawPublicReadTransaction;
  /** The decision the named one moved to; may itself be a retired copy. */
  movedTo: SafeId<"caseLawDecision">;
  resolution: DecisionSubjectResolution;
  countries: readonly string[];
};

/**
 * The subject a moved address reaches: the canonical copy of `movedTo`, when
 * it passes the gate under its own id. Aliases are stored flattened, so one
 * lookup is the end of the chain.
 */
const resolveMoved = async ({
  tx,
  movedTo,
  resolution,
  countries,
}: ResolveMovedOptions): Promise<RedistributableDecisionSubject | null> => {
  const target = await selectLocatedRow(
    tx,
    eq(unredactedCaseLawDecisions.id, canonicalDecisionIdSql(movedTo)),
  );
  return target !== undefined && isPublic(target, countries)
    ? subjectOf({ id: target.id, resolution, tx, countries })
    : null;
};

/**
 * The subject a locator names within `tx`, or null when it is not public.
 * Missing and unavailable subjects deliberately have one answer.
 *
 * An absorbed supplement row resolves to the judgment it went into, and a
 * retired copy to its canonical copy. Either way only when that decision
 * passes the same gate: the old address keeps working without exposing
 * anything the decision's own address would not.
 */
const resolveSubjectIn = async (
  tx: CaseLawPublicReadTransaction,
  locator: DecisionSubjectLocator,
  countries: readonly string[],
): Promise<RedistributableDecisionSubject | null> => {
  const condition = locatorCondition(locator, countries);
  if (condition === null) {
    return null;
  }
  const row = await selectLocatedRow(tx, condition);
  // An erased row is in no view, so its address is not found even where an
  // alias still names it. No other retired row is ever removed.
  if (row === undefined) {
    return null;
  }
  if (isRetired(row)) {
    return await resolveMoved({
      tx,
      movedTo: row.canonicalId,
      resolution: {
        type: DECISION_READ_RESOLUTION.RETIRED_COPY,
        retiredDecisionId: row.id,
      },
      countries,
    });
  }
  if (row.published) {
    return isPublic(row, countries)
      ? subjectOf({
          id: row.id,
          resolution: { type: DECISION_READ_RESOLUTION.DIRECT },
          tx,
          countries,
        })
      : null;
  }
  const hop = hopOf(row);
  if (hop === null) {
    return null;
  }
  return await resolveMoved({
    tx,
    movedTo: hop.decisionId,
    resolution: absorbedResolution(hop),
    countries,
  });
};

/**
 * The absorbed row whose address opened a subject, and how an anchor into
 * the row reads in the subject; null for a subject read at its own address.
 * What is saved through that address is stored under the row
 * (`storedMarkAddress`).
 */
export const openedThroughOf = ({
  resolution,
}: Pick<
  RedistributableDecisionSubject,
  "resolution"
>): SavedDecisionAddress | null => {
  switch (resolution.type) {
    // A retired copy's document is its own: its anchors name nothing here.
    case DECISION_READ_RESOLUTION.DIRECT:
    case DECISION_READ_RESOLUTION.RETIRED_COPY:
      return null;
    case DECISION_READ_RESOLUTION.ABSORBED_SUPPLEMENT:
      return {
        id: resolution.absorbedDecisionId,
        anchorPrefix: resolution.anchorPrefix,
      };
    // The same document numbers its blocks as the decision does.
    case DECISION_READ_RESOLUTION.ABSORBED_SAME_DOCUMENT:
      return { id: resolution.absorbedDecisionId, anchorPrefix: "" };
    default: {
      resolution satisfies never;
      return panic(`Unhandled decision resolution: ${String(resolution)}`);
    }
  }
};

/** The id a request named for a subject: the absorbed row's, after a hop. */
export const requestedIdOf = (
  subject: RedistributableDecisionSubject,
): SafeId<"caseLawDecision"> =>
  openedThroughOf(subject)?.id ?? decisionIdOf(subject.id);

/**
 * Gate many decisions, named by id, and read them in the same snapshot.
 *
 * A decision published under its own id passes as itself. An absorbed row's
 * id follows its record one hop to the canonical copy of the decision it went
 * into, as `withRedistributableSubject` does, and passes only when that copy
 * passes the gate: its subject is that copy, with the resolution naming the
 * requested id (`requestedIdOf`). Several requested ids can share one subject
 * decision. A retired copy's own id resolves one at a time, which is
 * `withRedistributableSubject`'s job; a batch caller that names one gets no
 * subject for it, the same answer as a missing or restricted decision.
 */
export const withRedistributableDecisions = async <T>(
  caseLawDb: CaseLawPublicReadDb,
  surface: GateSurface,
  ids: readonly SafeId<"caseLawDecision">[],
  read: (subjects: readonly RedistributableDecisionSubject[]) => Promise<T>,
): Promise<T> => {
  const countries = gateCountries(surface);
  return await caseLawDb(
    async (tx) => {
      const rows =
        ids.length === 0
          ? []
          : await selectLocatedRows(
              tx,
              inArray(unredactedCaseLawDecisions.id, [...ids]),
            );
      const direct = rows
        .filter((row) => isPublic(row, countries))
        .map((row) =>
          subjectOf({
            id: row.id,
            resolution: { type: DECISION_READ_RESOLUTION.DIRECT },
            tx,
            countries,
          }),
        );
      // A retired row answers through its canonical copy only one at a time.
      const absorbed = hopsOf(rows.filter((row) => !isRetired(row)));
      const targetIds = [...new Set(absorbed.map((hop) => hop.decisionId))];
      // A hop's decision may itself be a retired copy; its canonical copy is
      // the one gated, as in `resolveMoved`. Aliases are stored flattened, so
      // one lookup is the end of the chain.
      const canonicalOf = new Map(
        (targetIds.length === 0
          ? []
          : await selectLocatedRows(
              tx,
              inArray(unredactedCaseLawDecisions.id, targetIds),
            )
        ).map((target) => [target.id, target.canonicalId]),
      );
      const canonicalIds = [...new Set(canonicalOf.values())];
      const publicTargets = new Set<string>(
        (canonicalIds.length === 0
          ? []
          : await selectLocatedRows(
              tx,
              inArray(unredactedCaseLawDecisions.id, canonicalIds),
            )
        )
          .filter((target) => isPublic(target, countries))
          .map((target) => target.id),
      );
      const followed = absorbed.flatMap((hop) => {
        const canonicalId = canonicalOf.get(hop.decisionId);
        return canonicalId !== undefined && publicTargets.has(canonicalId)
          ? [
              subjectOf({
                id: canonicalId,
                resolution: absorbedResolution(hop),
                tx,
                countries,
              }),
            ]
          : [];
      });
      return await read([...direct, ...followed]);
    },
    { isolation: "repeatable-read" },
  );
};

/**
 * Gate a decision and read it in one transaction, on the named surface.
 *
 * `read` runs with the subject inside the transaction that approved it, so
 * every row it returns belongs to the snapshot the gate judged. Returns null
 * when the decision does not exist or its source may not be redistributed;
 * every caller turns that into the same "not found" its surface uses.
 *
 * Work that must not hold a database transaction — fetching a document from
 * the publisher, writing through the ingestion path — belongs after this
 * resolves, never inside `read`.
 */
export const withRedistributableSubject = async <T>(
  caseLawDb: CaseLawPublicReadDb,
  surface: GateSurface,
  locator: DecisionSubjectLocator,
  read: (subject: RedistributableDecisionSubject) => Promise<T>,
): Promise<T | null> =>
  await caseLawDb(
    async (tx) => {
      const subject = await resolveSubjectIn(
        tx,
        locator,
        gateCountries(surface),
      );
      return subject === null ? null : await read(subject);
    },
    { isolation: "repeatable-read" },
  );

/*
 * Absorbed rows, both ways. An absorbed row keeps its id, so what users saved
 * on it still names that id; reads follow the record instead of re-pointing
 * the saved rows. Forward: an id to the decision its address opens. Reverse:
 * a decision to the ids absorbed into it. One hop, as the gate above follows
 * it, and only to a decision that is published.
 */

/** These reads only select, so any public-read statement scope may run them. */
type AbsorbedReadTransaction = Pick<CaseLawPublicReadTransaction, "select">;

const absorbedRowColumns = {
  id: unredactedCaseLawDecisions.id,
  published: sql<boolean>`${publishedCaseLawDecisionFor(unredactedCaseLawDecisions)}`,
  absorption: decisionAbsorptionSql(unredactedCaseLawDecisions.metadata),
};

/** How one id a request or saved record named reads. */
export type DecisionIdResolution = {
  /** The id as named. */
  readonly requestedId: SafeId<"caseLawDecision">;
  /** The row a read by it reads: the decision an absorbed row went into, else the id itself. */
  readonly decisionId: ResolvedDecisionId;
  /** The hop, for an absorbed row; null for an id that reads as itself. */
  readonly hop: AbsorbedDecisionHop | null;
};

/**
 * The resolver: every read by a decision id goes through here. Each named id
 * maps to the row its reads read, one hop through `hopOf`, in one statement
 * on the absorbed rows only. Whether that row is published, withdrawn or
 * public is the reader's question, asked of the resolved id: a withdrawal of
 * the decision an absorbed row went into reaches the row's saved copies,
 * and an id whose decision is gone reads as nothing rather than as itself.
 */
export const resolveDecisionIds = async (
  tx: AbsorbedReadTransaction,
  ids: readonly SafeId<"caseLawDecision">[],
): Promise<ReadonlyMap<SafeId<"caseLawDecision">, DecisionIdResolution>> => {
  const unique = [...new Set(ids)];
  if (unique.length === 0) {
    return new Map();
  }
  const hops = new Map(
    hopsOf(
      await tx
        .select(absorbedRowColumns)
        .from(unredactedCaseLawDecisions)
        .where(
          and(
            inArray(unredactedCaseLawDecisions.id, unique),
            isNotNull(
              decisionAbsorbedIntoSql(unredactedCaseLawDecisions.metadata),
            ),
          ),
        )
        .limit(unique.length),
    ).map((hop) => [hop.absorbedId, hop]),
  );
  return new Map(
    unique.map((requestedId) => {
      const hop = hops.get(requestedId) ?? null;
      return [
        requestedId,
        {
          requestedId,
          decisionId: resolvedIdOf(hop?.decisionId ?? requestedId),
          hop,
        },
      ];
    }),
  );
};

/** The distinct rows a set of resolutions reads. */
export const resolvedDecisionIdsOf = (
  resolutions: ReadonlyMap<SafeId<"caseLawDecision">, DecisionIdResolution>,
): ResolvedDecisionId[] => [
  ...new Set([...resolutions.values()].map(({ decisionId }) => decisionId)),
];

/** Which of the resolved rows are published decisions. */
export const readPublishedResolvedIds = async (
  tx: AbsorbedReadTransaction,
  ids: readonly ResolvedDecisionId[],
): Promise<ReadonlySet<ResolvedDecisionId>> => {
  const unique = [...new Set(ids.map(decisionIdOf))];
  if (unique.length === 0) {
    return new Set();
  }
  const rows = await tx
    .select({ id: unredactedCaseLawDecisions.id })
    .from(unredactedCaseLawDecisions)
    .where(
      and(
        inArray(unredactedCaseLawDecisions.id, unique),
        publishedCaseLawDecisionFor(unredactedCaseLawDecisions),
      ),
    )
    .limit(unique.length);
  return new Set(rows.map(({ id }) => resolvedIdOf(id)));
};

/**
 * The rows absorbed into the named decisions, as one statement. It filters
 * and orders on `decisionAbsorbedIntoSql`, the expression of
 * `case_law_decisions_absorbed_into_idx`, so it seeks that index.
 */
export const decisionsAbsorbedIntoQuery = (
  tx: AbsorbedReadTransaction,
  decisionIds: readonly SafeId<"caseLawDecision">[],
): SQLWrapper & PromiseLike<AbsorbedRow[]> => {
  const absorbedInto = decisionAbsorbedIntoSql(
    unredactedCaseLawDecisions.metadata,
  );
  return tx
    .select(absorbedRowColumns)
    .from(unredactedCaseLawDecisions)
    .where(inArray(absorbedInto, [...decisionIds]))
    .orderBy(absorbedInto, unredactedCaseLawDecisions.id)
    .limit(decisionIds.length * DECISION_ABSORBED_ROWS_MAX);
};

/**
 * Forward, inside a statement: the decision the row a column names went into,
 * null for any row that is not absorbed. Joined laterally; whether that
 * decision is published is the statement's question. The condition does not
 * state that the row is absorbed: the absorbed-row index would then serve it,
 * walked whole for one id, in place of the primary key.
 */
export const absorbedRowLookup = (
  tx: AbsorbedReadTransaction,
  decisionId: SQLWrapper,
) =>
  tx
    .select({
      decisionId: sql<
        SafeId<"caseLawDecision">
      >`${decisionAbsorbedIntoSql(unredactedCaseLawDecisions.metadata)}::uuid`.as(
        "absorbed_into",
      ),
    })
    .from(unredactedCaseLawDecisions)
    .where(
      and(
        eq(unredactedCaseLawDecisions.id, decisionId),
        not(publishedCaseLawDecisionFor(unredactedCaseLawDecisions)),
      ),
    )
    .limit(1)
    .as("absorbed_row");

/**
 * Forward: each named id that is an absorbed row, to the decision it went
 * into, keyed by the named id. An id that is not absorbed, or whose decision
 * is not published, is absent.
 */
export const readAbsorbedDecisionTargets = async (
  tx: AbsorbedReadTransaction,
  ids: readonly SafeId<"caseLawDecision">[],
): Promise<ReadonlyMap<SafeId<"caseLawDecision">, ResolvedDecisionId>> => {
  const followed = [...(await resolveDecisionIds(tx, ids)).values()].filter(
    ({ hop }) => hop !== null,
  );
  if (followed.length === 0) {
    return new Map();
  }
  const published = await readPublishedResolvedIds(
    tx,
    followed.map(({ decisionId }) => decisionId),
  );
  return new Map(
    followed.flatMap(({ requestedId, decisionId }) =>
      published.has(decisionId) ? [[requestedId, decisionId] as const] : [],
    ),
  );
};

/** Reverse: every row absorbed into the named decisions. */
export const readDecisionsAbsorbedInto = async (
  tx: AbsorbedReadTransaction,
  decisionIds: readonly SafeId<"caseLawDecision">[],
): Promise<readonly AbsorbedDecisionHop[]> => {
  const unique = [...new Set(decisionIds)];
  if (unique.length === 0) {
    return [];
  }
  return hopsOf(await decisionsAbsorbedIntoQuery(tx, unique));
};

/**
 * The addresses shown on `decisionId`, the decision a reader has open: its
 * own id and every row absorbed into it.
 */
const addressesOf = (
  decisionId: ResolvedDecisionId,
  absorbed: readonly AbsorbedDecisionHop[],
): SavedDecisionAddresses => {
  const id = decisionIdOf(decisionId);
  return {
    decisionId,
    addresses: [
      { id, anchorPrefix: "" },
      ...absorbed
        .filter((hop) => hop.decisionId === id && hop.absorbedId !== id)
        .map(({ absorbedId, anchorPrefix }) => ({
          id: absorbedId,
          anchorPrefix,
        })),
    ],
  };
};

export const savedAddressesOfDecision = async (
  tx: AbsorbedReadTransaction,
  decisionId: ResolvedDecisionId,
): Promise<SavedDecisionAddresses> =>
  addressesOf(
    decisionId,
    await readDecisionsAbsorbedInto(tx, [decisionIdOf(decisionId)]),
  );

/**
 * For each named id, the addresses shown on the decision it opens: the id
 * itself when it is not absorbed into a published decision, else that
 * decision. Two reads for the whole set.
 */
export const savedAddressesOpenedByEach = async (
  tx: AbsorbedReadTransaction,
  requestedIds: readonly SafeId<"caseLawDecision">[],
): Promise<ReadonlyMap<SafeId<"caseLawDecision">, SavedDecisionAddresses>> => {
  const unique = [...new Set(requestedIds)];
  const targets = await readAbsorbedDecisionTargets(tx, unique);
  const opened = (id: SafeId<"caseLawDecision">) =>
    targets.get(id) ?? resolvedIdOf(id);
  const absorbed = await readDecisionsAbsorbedInto(
    tx,
    unique.map((id) => decisionIdOf(opened(id))),
  );
  return new Map(
    unique.map((id) => [id, addressesOf(opened(id), absorbed)] as const),
  );
};

/**
 * The addresses shown on the decision `requestedId` opens: the requested id
 * itself when it is not absorbed, else the decision it went into.
 */
export const savedAddressesOpenedBy = async (
  tx: AbsorbedReadTransaction,
  requestedId: SafeId<"caseLawDecision">,
): Promise<SavedDecisionAddresses> =>
  (await savedAddressesOpenedByEach(tx, [requestedId])).get(requestedId) ??
  panic("Every named id opens a decision");

/** Pending-text aggregates expose counts without publishing listing-only rows. */
export const readPendingTextCountsBySource = async (
  tx: CaseLawPublicReadTransaction,
  sourceIds: readonly SafeId<"caseLawSource">[],
) => {
  if (sourceIds.length === 0) {
    return [];
  }
  return await tx
    .select({
      sourceId: caseLawSources.id,
      pendingTextCount: sql<number>`count(${unredactedCaseLawDecisions.id})::integer`,
    })
    .from(caseLawSources)
    .leftJoin(
      unredactedCaseLawDecisions,
      and(
        eq(unredactedCaseLawDecisions.sourceId, caseLawSources.id),
        isNull(unredactedCaseLawDecisions.fulltext),
        storedObservationIsListingOnly(unredactedCaseLawDecisions.metadata),
        // An absorbed row awaits no text: the decision it went into holds it.
        isNull(decisionAbsorbedIntoSql(unredactedCaseLawDecisions.metadata)),
      ),
    )
    .where(
      and(inArray(caseLawSources.id, sourceIds), redistributableCaseLawSource),
    )
    .groupBy(caseLawSources.id);
};
