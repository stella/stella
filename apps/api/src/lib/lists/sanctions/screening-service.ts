import { panic, Result, TaggedError } from "better-result";
import type { TaggedErrorClass } from "better-result";

import type { CountryCode } from "@stll/country-codes";
import {
  buildScreeningIndex,
  DEFAULT_CUTOFF,
  MAX_QUERY_CHARACTERS,
  MAX_QUERY_TOKENS,
  SANCTIONS_SOURCES,
  screen,
} from "@stll/sanctions";
import type {
  EntityType,
  FieldComparison,
  IdentityField,
  PossibleMatch,
  QueryBirthDate,
  SanctionsIssuer,
  SanctionsSource,
  ScreeningQuery,
  ScreeningQueryError,
  ScreeningResult,
  ScreeningWorkUsage,
} from "@stll/sanctions";

import { classifySanctionsIssuer } from "@/api/lib/lists/sanctions/classification";
import { readSanctionsFreshness } from "@/api/lib/lists/sanctions/freshness";
import type { SanctionsSourceFreshness } from "@/api/lib/lists/sanctions/freshness";
import type { SanctionsReadDb } from "@/api/lib/lists/sanctions/read-db";
import { sharedSanctionsIndexCache } from "@/api/lib/lists/sanctions/screening-index";
import type {
  SanctionsActiveEdition,
  SanctionsIndexCache,
} from "@/api/lib/lists/sanctions/screening-index";
import { aggregateSanctionsScreeningStatus } from "@/api/lib/lists/sanctions/screening-vocabulary";
import type {
  SanctionsClassification,
  SanctionsPendingUpdateCode,
  SanctionsScreeningStatus,
  SanctionsUnavailableReason,
} from "@/api/lib/lists/sanctions/screening-vocabulary";
import { sanctionsSourceIds } from "@/api/lib/lists/sanctions/source-config";
import { emitSanctionsScreeningCompletionMetric } from "@/api/lib/observability/request-metrics";

import {
  reportSanctionsScreeningFailure,
  reportSanctionsScreeningWork,
} from "./screening-failure";
import type { SanctionsScreeningFailureCause } from "./screening-failure";

// One screening service for every surface that screens a name: the
// counterparty check now and the public search later. Both read the same
// active editions through the same index, cutoff and freshness rules, so a
// query answers the same everywhere. Nothing tenant-specific is read here:
// the firm's practice jurisdictions, which only label each list, are an
// input.
//
// Names, birth dates and nationalities are personal data. Nothing in this
// module logs identity fields, and callers must not log the subject either.

/** Possible matches returned per list; `totalMatches` counts the rest. */
export const SANCTIONS_MATCH_LIMIT = 10;

/** Who is screened. Identity fields are optional; each one narrows matches. */
export type SanctionsScreeningSubject =
  | {
      type: "organization";
      name: string;
      /** Registration or tax numbers, in any formatting. */
      identifiers: readonly string[];
    }
  | {
      type: "person";
      name: string;
      /** At the precision known; a missing month or day is never invented. */
      birthDate: QueryBirthDate | null;
      nationalityCodes: readonly CountryCode[];
    };

export type SanctionsPossibleMatch = {
  sourceEntryId: string;
  editionId: string;
  /** 0..1, at or above the cutoff. A possible match needs human review. */
  score: number;
  /** The publisher's page or file for the entry. */
  sourceUrl: string;
  /** The entry's primary listed name. */
  name: string | null;
  referenceNumber: string | null;
  entityType: EntityType;
  programme: string | null;
  listedOn: string | null;
  evidence: {
    nameScore: number;
    matchedName: string | null;
    birthDate: FieldComparison;
    nationality: FieldComparison;
    entityType: FieldComparison;
    identifier: FieldComparison;
    /** Identity fields that contradict the listing; the match is still reported. */
    conflicts: IdentityField[];
  };
};

/**
 * A newer edition the refresh fetched but held back for review; the list
 * still screens against the edition it had. Null when nothing is held.
 */
type SanctionsPendingUpdate = {
  code: SanctionsPendingUpdateCode;
  /** When the edition was held. */
  heldAt: string;
  /** Entries in the edition in use, and in the held one, when known. */
  previousCount: number | null;
  nextCount: number | null;
};

// The screening's `checkedAt` is every list's; the issuer code names the
// issuer.
type ListOutcomeBase = {
  source: SanctionsSource;
  issuer: SanctionsIssuer;
  classification: SanctionsClassification;
  pendingUpdate: SanctionsPendingUpdate | null;
};

type ScreenedEdition = {
  /** The exact edition screened against. */
  editionId: string;
  /** When the publisher issued the edition. */
  publishedAt: string;
  /** When the edition was last confirmed current at the publisher. */
  verifiedAt: string;
};

/** One list's answer. Every list is reported, including the unavailable ones. */
export type SanctionsListOutcome =
  | (ListOutcomeBase &
      ScreenedEdition & {
        status: "clear";
        reason: null;
        totalMatches: 0;
        truncated: false;
        possibleMatches: [];
      })
  | (ListOutcomeBase &
      ScreenedEdition & {
        /** A bounded scan found no match in the part it screened. */
        status: "incomplete";
        reason: null;
        totalMatches: 0;
        truncated: true;
        possibleMatches: [];
      })
  | (ListOutcomeBase &
      ScreenedEdition & {
        status: "possible-match";
        reason: null;
        totalMatches: number;
        truncated: boolean;
        possibleMatches: [SanctionsPossibleMatch, ...SanctionsPossibleMatch[]];
      })
  | (ListOutcomeBase & {
      status: "unavailable";
      reason: SanctionsUnavailableReason;
      /** The latest edition on file, if any; nothing was screened against it. */
      editionId: string | null;
      publishedAt: string | null;
      verifiedAt: string | null;
      totalMatches: 0;
      truncated: false;
      possibleMatches: [];
    });

export type SanctionsScreening = {
  /**
   * `possible-match` when any list has one; otherwise `unavailable` when any
   * list could not answer; otherwise `incomplete` when any list was only
   * partly screened; `clear` only when every list was fully screened clear.
   */
  status: SanctionsScreeningStatus;
  checkedAt: string;
  cutoff: number;
  lists: SanctionsListOutcome[];
};

const SanctionsSubjectErrorBase: TaggedErrorClass<"SanctionsSubjectError"> =
  TaggedError("SanctionsSubjectError");

export const SANCTIONS_SUBJECT_ERROR_MESSAGES = {
  "excess-query-characters": `The name to screen must contain at most ${MAX_QUERY_CHARACTERS} characters`,
  "empty-query": "The name to screen has no letters",
  "invalid-birth-date": "The date of birth is not a valid calendar date",
  "excess-query-tokens": `The name to screen must contain at most ${MAX_QUERY_TOKENS} normalized tokens`,
} as const satisfies Record<ScreeningQueryError["code"], string>;

/** The subject cannot be screened as given; the caller corrects it. */
export class SanctionsSubjectError extends SanctionsSubjectErrorBase<{
  code: ScreeningQueryError["code"];
  message: string;
}> {}

const EMPTY_INDEX = buildScreeningIndex([]);

const toScreeningQuery = (
  subject: SanctionsScreeningSubject,
  nameSource: NonNullable<ScreeningQuery["nameSource"]>,
): ScreeningQuery => {
  switch (subject.type) {
    case "organization": {
      return {
        name: subject.name,
        nameSource,
        entityType: "organisation",
        identifiers: subject.identifiers,
      };
    }
    case "person": {
      return {
        name: subject.name,
        nameSource,
        entityType: "person",
        ...(subject.birthDate !== null && { birthDate: subject.birthDate }),
        nationality: subject.nationalityCodes,
      };
    }
    default: {
      subject satisfies never;
      return panic("Unhandled sanctions subject");
    }
  }
};

const aggregateSanctionsStatus = (
  lists: readonly SanctionsListOutcome[],
): SanctionsScreeningStatus =>
  aggregateSanctionsScreeningStatus(lists.map((list) => list.status));

const toPendingUpdate = (
  heldUpdate: SanctionsSourceFreshness["heldUpdate"],
): SanctionsPendingUpdate | null =>
  heldUpdate === null
    ? null
    : {
        code: heldUpdate.code,
        heldAt: heldUpdate.at.toISOString(),
        previousCount: heldUpdate.previousCount,
        nextCount: heldUpdate.nextCount,
      };

const listBase = ({
  source,
  practiceJurisdictions,
  heldUpdate,
}: {
  source: SanctionsSource;
  practiceJurisdictions: readonly CountryCode[];
  heldUpdate: SanctionsSourceFreshness["heldUpdate"];
}): ListOutcomeBase => {
  const { issuer } = SANCTIONS_SOURCES[source];
  return {
    source,
    issuer,
    classification: classifySanctionsIssuer(issuer, practiceJurisdictions),
    pendingUpdate: toPendingUpdate(heldUpdate),
  };
};

const unavailableList = (
  base: ListOutcomeBase,
  reason: SanctionsUnavailableReason,
  freshness: SanctionsSourceFreshness | null,
): SanctionsListOutcome => ({
  ...base,
  status: "unavailable",
  reason,
  editionId: freshness?.edition?.id ?? null,
  publishedAt: freshness?.edition?.publishedAt ?? null,
  verifiedAt: freshness?.lastSuccessfulVerifiedAt?.toISOString() ?? null,
  totalMatches: 0,
  truncated: false,
  possibleMatches: [],
});

/** A bounded scan of a fresh edition that found nothing in what it read. */
const incompleteList = (
  base: ListOutcomeBase,
  edition: ScreenedEdition,
): SanctionsListOutcome => ({
  ...base,
  ...edition,
  status: "incomplete",
  reason: null,
  totalMatches: 0,
  truncated: true,
  possibleMatches: [],
});

const toPossibleMatch = (
  match: PossibleMatch,
  editionId: string,
): SanctionsPossibleMatch => ({
  sourceEntryId: match.entry.sourceId,
  editionId,
  score: match.score,
  sourceUrl: match.entry.sourceUrl,
  name: match.entry.names.at(0)?.name ?? null,
  referenceNumber: match.entry.referenceNumber,
  entityType: match.entry.entityType,
  programme: match.entry.programme,
  listedOn: match.entry.listedOn,
  evidence: {
    nameScore: match.evidence.nameScore,
    matchedName: match.evidence.matchedName,
    birthDate: match.evidence.birthDate,
    nationality: match.evidence.nationality,
    entityType: match.evidence.entityType,
    identifier: match.evidence.identifier,
    conflicts: [...match.evidence.conflicts],
  },
});

type SanctionsListMatchFailure =
  // The matcher stopped at its work bound before exhausting its candidates.
  | { code: "work-limit" }
  | {
      code: "load-failed";
      stage: "public-matcher" | "list-screening";
      reason: SanctionsScreeningFailureCause;
      cause?: unknown;
    }
  // Expected while an edition loads, or already reported by the warmup that
  // owns the failure: answered without a report per request.
  | {
      code: "warming" | "load-failed";
      stage: "public-warmup";
      reason: null;
    }
  // The index cache reports its own load failure, with its cause, and
  // remembers it, so screenings that meet it answer without a report of their
  // own; a source with no index built yet is warming.
  | {
      code: "warming" | "load-failed";
      stage: "index-cache";
      reason: null;
    };

type SanctionsListMatcher = (props: {
  db: SanctionsReadDb;
  source: SanctionsSource;
  edition: SanctionsActiveEdition;
  query: ScreeningQuery;
  limit: number;
  onWork: (usage: ScreeningWorkUsage) => void;
}) =>
  | Result<ScreeningResult, SanctionsListMatchFailure>
  | Promise<Result<ScreeningResult, SanctionsListMatchFailure>>;

type ScreenListProps = {
  db: SanctionsReadDb;
  freshness: SanctionsSourceFreshness;
  query: ScreeningQuery;
  base: ListOutcomeBase;
  indexCache: SanctionsIndexCache;
  indexEdition: SanctionsIndexEdition;
  matcher: SanctionsListMatcher | undefined;
  resultMode: "bounded" | "complete";
  reportFailure: typeof reportSanctionsScreeningFailure;
};

/**
 * Which index a screening uses: a request takes the last one the process
 * built and never waits for a build; process work that must screen the
 * active edition itself waits for the process's build of it.
 */
type SanctionsIndexEdition = "last-built" | "active";

const screenList = async ({
  db,
  freshness,
  query,
  base,
  indexCache,
  indexEdition,
  matcher,
  resultMode,
  reportFailure,
}: ScreenListProps): Promise<SanctionsListOutcome> => {
  const { edition, lastSuccessfulVerifiedAt } = freshness;
  // Stale or missing data never answers: only a fresh edition can be clear.
  if (
    freshness.status === "unavailable" ||
    edition === null ||
    lastSuccessfulVerifiedAt === null
  ) {
    return unavailableList(base, freshness.reason ?? "not-loaded", freshness);
  }
  const limit =
    resultMode === "complete"
      ? Math.max(1, edition.entryCount)
      : SANCTIONS_MATCH_LIMIT;
  const onWork = (usage: ScreeningWorkUsage) => {
    reportSanctionsScreeningWork({ source: freshness.source, ...usage });
  };
  const activeEdition: ScreenedEdition = {
    editionId: edition.id,
    publishedAt: edition.publishedAt,
    verifiedAt: lastSuccessfulVerifiedAt.toISOString(),
  };
  const matched = await Result.tryPromise(async () => {
    if (matcher !== undefined) {
      const answered = await matcher({
        db,
        source: freshness.source,
        edition,
        query,
        limit,
        onWork,
      });
      return answered
        .map((screened) => ({ screened, edition: activeEdition }))
        .mapError((failure) =>
          failure.code === "work-limit"
            ? { code: "work-limit" as const, edition: activeEdition }
            : failure,
        );
    }
    const cacheProps = {
      db,
      source: freshness.source,
      edition,
      verifiedAt: activeEdition.verifiedAt,
    };
    let index;
    switch (indexEdition) {
      case "last-built":
        index = indexCache.get(cacheProps);
        break;
      case "active":
        index = await indexCache.getEdition(cacheProps);
        break;
      default:
        indexEdition satisfies never;
        return panic("Unknown sanctions index edition");
    }
    if (index.isErr()) {
      return Result.err({
        code: index.error.code,
        stage: "index-cache" as const,
        reason: null,
      });
    }
    const screened = screen(index.value.index, query, {
      cutoff: DEFAULT_CUTOFF,
      limit,
      onWork,
    });
    if (screened.isErr()) {
      if (screened.error.code === "work-limit") {
        return Result.err({
          code: "work-limit" as const,
          edition: index.value.edition,
        });
      }
      return panic("A validated sanctions query was rejected");
    }
    return Result.ok({
      screened: screened.value,
      edition: index.value.edition,
    });
  });
  if (matched.isErr()) {
    reportFailure({
      stage: "list-screening",
      reason: "operation",
      source: freshness.source,
      error: matched.error,
    });
    return unavailableList(base, "load-failed", freshness);
  }
  if (matched.value.isErr()) {
    const failure = matched.value.error;
    if (failure.code === "work-limit") {
      reportFailure({
        stage: "list-screening",
        reason: "work-limit",
        source: freshness.source,
      });
      return incompleteList(base, failure.edition);
    }
    if (failure.reason !== null) {
      reportFailure({
        stage: failure.stage,
        reason: failure.reason,
        error: "cause" in failure ? failure.cause : undefined,
        source: freshness.source,
      });
    }
    return unavailableList(base, failure.code, freshness);
  }
  const { screened, edition: screenedEdition } = matched.value.value;
  const [first, ...rest] = screened.possibleMatches.map((match) =>
    toPossibleMatch(match, screenedEdition.editionId),
  );
  if (first === undefined) {
    if (screened.truncated) {
      return incompleteList(base, screenedEdition);
    }
    return {
      ...base,
      ...screenedEdition,
      status: "clear",
      reason: null,
      totalMatches: 0,
      truncated: false,
      possibleMatches: [],
    };
  }
  return {
    ...base,
    ...screenedEdition,
    status: "possible-match",
    reason: null,
    totalMatches: screened.totalMatches,
    truncated: screened.truncated,
    possibleMatches: [first, ...rest],
  };
};

type ScreenSanctionsSubjectProps = {
  /** Any handle that may read the global sanctions tables. */
  db: SanctionsReadDb;
  subject: SanctionsScreeningSubject;
  nameSource?: ScreeningQuery["nameSource"];
  /** The firm's practice jurisdictions; empty labels every list informational. */
  practiceJurisdictions: readonly CountryCode[];
  /** Internal monitoring must diff the complete hit set. */
  resultMode?: "bounded" | "complete";
  indexEdition?: SanctionsIndexEdition;
  now?: Date | undefined;
  indexCache?: SanctionsIndexCache | undefined;
  matcher?: SanctionsListMatcher;
  reportFailure?: typeof reportSanctionsScreeningFailure;
};

export const SANCTIONS_SCREENING_BATCH_SIZE = 100;

export type SanctionsSourceSelection =
  | { type: "all" }
  | {
      type: "selected";
      sources: readonly [SanctionsSource, ...SanctionsSource[]];
    };

type ScreenSanctionsSubjectsOptions = Omit<
  ScreenSanctionsSubjectProps,
  "subject"
> & {
  subjects: readonly SanctionsScreeningSubject[];
  sourceSelection: SanctionsSourceSelection;
};

/** Load freshness and full indices once for one bounded subject batch. */
export const screenSanctionsSubjects = async ({
  db,
  subjects,
  sourceSelection,
  nameSource = "free-text",
  practiceJurisdictions,
  now = new Date(),
  resultMode = "bounded",
  indexCache = sharedSanctionsIndexCache,
  indexEdition = "last-built",
  matcher,
  reportFailure = reportSanctionsScreeningFailure,
}: ScreenSanctionsSubjectsOptions): Promise<
  Result<SanctionsScreening, SanctionsSubjectError>[]
> => {
  if (subjects.length > SANCTIONS_SCREENING_BATCH_SIZE) {
    panic("Sanctions screening batch exceeds its bound");
  }
  const includesSource = (source: SanctionsSource) => {
    switch (sourceSelection.type) {
      case "all":
        return true;
      case "selected":
        return sourceSelection.sources.includes(source);
      default:
        sourceSelection satisfies never;
        return panic("Unknown sanctions source selection");
    }
  };
  const unavailable = () => {
    const screening = unavailableSanctionsScreening({
      reason: "load-failed",
      practiceJurisdictions,
      now,
    });
    return Result.ok({
      ...screening,
      lists: screening.lists.filter(({ source }) => includesSource(source)),
    });
  };
  const validated = subjects.map((subject) => {
    const query = toScreeningQuery(subject, nameSource);
    const result = screen(EMPTY_INDEX, query, { cutoff: DEFAULT_CUTOFF });
    if (result.isOk()) {
      return { status: "ready", query } as const;
    }
    if (result.error.code === "work-limit") {
      reportFailure({ stage: "whole-screening", reason: "work-limit" });
      return { status: "answered", result: unavailable() } as const;
    }
    return {
      status: "answered",
      result: Result.err(
        new SanctionsSubjectError({
          code: result.error.code,
          message: result.error.message,
        }),
      ),
    } as const;
  });
  if (validated.every((query) => query.status === "answered")) {
    return validated.map((query) => query.result);
  }
  const freshness = await Result.tryPromise(
    async () => await readSanctionsFreshness({ db, now }),
  );
  if (freshness.isErr()) {
    reportFailure({
      stage: "whole-screening",
      reason: "freshness-read",
      error: freshness.error,
    });
    return validated.map((query) =>
      query.status === "answered" ? query.result : unavailable(),
    );
  }
  const selectedFreshness = freshness.value.filter(({ source }) =>
    includesSource(source),
  );
  const results: Result<SanctionsScreening, SanctionsSubjectError>[] = [];
  for (const query of validated) {
    if (query.status === "answered") {
      results.push(query.result);
      continue;
    }
    const lists: SanctionsListOutcome[] = [];
    for (const sourceFreshness of selectedFreshness) {
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      // db-await-in-loop: bounded sources and subjects; sequential macrotask yields keep warm matching responsive
      const list = await screenList({
        db,
        freshness: sourceFreshness,
        query: query.query,
        base: listBase({
          source: sourceFreshness.source,
          practiceJurisdictions,
          heldUpdate: sourceFreshness.heldUpdate,
        }),
        indexCache,
        indexEdition,
        matcher,
        resultMode,
        reportFailure,
      });
      if (list.status !== "unavailable") {
        emitSanctionsScreeningCompletionMetric({
          source: list.source,
          outcome: list.status === "incomplete" ? "incomplete" : "complete",
        });
      }
      lists.push(list);
    }
    results.push(
      Result.ok({
        status: aggregateSanctionsStatus(lists),
        checkedAt: now.toISOString(),
        cutoff: DEFAULT_CUTOFF,
        lists,
      }),
    );
  }
  return results;
};

export const screenSanctionsSubject = async ({
  subject,
  ...options
}: ScreenSanctionsSubjectProps) =>
  (
    await screenSanctionsSubjects({
      ...options,
      subjects: [subject],
      sourceSelection: { type: "all" },
    })
  ).at(0) ?? panic("Single screening outcome missing");

/**
 * Every list unavailable for one reason, for a subject that could not be
 * screened at all (a company ID whose name could not be resolved).
 */
export const unavailableSanctionsScreening = ({
  reason,
  practiceJurisdictions,
  now = new Date(),
}: {
  reason: SanctionsUnavailableReason;
  practiceJurisdictions: readonly CountryCode[];
  now?: Date | undefined;
}): SanctionsScreening => {
  const checkedAt = now.toISOString();
  const lists = sanctionsSourceIds().map((source) =>
    unavailableList(
      listBase({
        source,
        practiceJurisdictions,
        // Nothing was read about the lists: no subject reached them.
        heldUpdate: null,
      }),
      reason,
      null,
    ),
  );
  return {
    status: aggregateSanctionsStatus(lists),
    checkedAt,
    cutoff: DEFAULT_CUTOFF,
    lists,
  };
};
