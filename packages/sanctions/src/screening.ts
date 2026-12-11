import { panic, Result, TaggedError } from "better-result";

import type { CountryCode } from "@stll/country-codes";

import { ObjectColumn } from "./compact-storage";
import type {
  BirthDate,
  EntityType,
  Identifier,
  ListVersion,
  ParsedList,
  SanctionsEntry,
} from "./entry";
import {
  matchNames,
  nameIndexSteps,
  runSteps,
  spendScreeningWork,
} from "./name-match";
import type {
  IndexBuildSteps,
  NameIndex,
  NameMatch,
  NameMatches,
  ScreeningWorkBudget,
} from "./name-match";
import {
  hasExcessQueryTokens,
  MAX_QUERY_CHARACTERS,
  MAX_QUERY_TOKENS,
  nameReadings,
} from "./normalise";
import type { NameReading } from "./normalise";
import { IdentifierPostings, ScreeningEntries } from "./screening-entries";
import type { ScreeningEntry } from "./screening-entries";
import {
  screeningWorkBound,
  type ScreeningWorkStats,
  screeningWorkStatsSteps,
} from "./screening-work-bound";
import { isCalendarDate } from "./values";

/**
 * Recommended cutoff, chosen with the evaluation in `src/evaluation`: recall
 * on perturbed listed names stays near its ceiling while clean names and
 * listed names with another birth date rarely reach it. Callers still pass a
 * cutoff explicitly.
 */
export const DEFAULT_CUTOFF = 0.8;

const DEFAULT_LIMIT = 20;
// Identifiers shorter than this collide by chance across unrelated entries.
const MIN_IDENTIFIER_LENGTH = 5;

// Identity fields move the name score toward 1 (by a share of the remaining
// distance) or scale it down.
const BIRTH_DATE_EXACT_BOOST = 0.5;
const BIRTH_DATE_APPROXIMATE_BOOST = 0.25;
const BIRTH_DATE_MISMATCH_FACTOR = 0.7;
const NATIONALITY_MATCH_BOOST = 0.15;
const NATIONALITY_MISMATCH_FACTOR = 0.9;
const ENTITY_TYPE_MISMATCH_FACTOR = 0.6;
// A wrong or stale client field must not hide a name that matches this well:
// such an entry stays reported at the cutoff, below every agreeing match, with
// the conflicting fields named in its evidence.
const STRONG_NAME_SCORE = 0.95;
// A date the list marks "circa" is trusted to within this many years.
const CIRCA_YEARS = 1;

/** Built once per set of list editions and reused for every screening. */
export type ScreeningIndex = {
  readonly entries: Readonly<
    Pick<ObjectColumn<ScreeningEntry>, "get" | "length">
  >;
  readonly entryStorage: Pick<ScreeningEntries, "hydrate">;
  readonly versions: readonly ListVersion[];
  readonly names: NameIndex;
  readonly workStats: ScreeningWorkStats;
  readonly identifierEntries: Pick<IdentifierPostings, "get">;
};

const identifierKey = (value: string): string =>
  value.toUpperCase().replaceAll(/[^\p{L}\p{N}]/gu, "");

type IdentifierPostingsInput = {
  postings: IdentifierPostings;
  entryIndex: number;
  identifiers: readonly Identifier[];
};

/** Files a record under each usable identifier it carries, once per key. */
export const addIdentifierPostings = ({
  postings,
  entryIndex,
  identifiers,
}: IdentifierPostingsInput): void => {
  const entryKeys = new Set<string>();
  for (const { number, status, kind } of identifiers) {
    // A document the list itself marks as false is no proof of identity.
    if (status === "known-false" || kind === "unknown") {
      continue;
    }
    const key = identifierKey(number);
    if (key.length < MIN_IDENTIFIER_LENGTH || entryKeys.has(key)) {
      continue;
    }
    entryKeys.add(key);
    postings.add(key, entryIndex);
  }
};

function* screeningIndexSteps(
  lists: readonly ParsedList[],
): IndexBuildSteps<ScreeningIndex> {
  const sourceEntries = new ObjectColumn<SanctionsEntry>();
  const entries = new ScreeningEntries();
  const identifierEntries = new IdentifierPostings();
  for (const list of lists) {
    for (const entry of list.entries) {
      const entryIndex = entries.push(entry);
      sourceEntries.push(entry);
      addIdentifierPostings({
        postings: identifierEntries,
        entryIndex,
        identifiers: entry.identifiers,
      });
      yield;
    }
  }
  const names = yield* nameIndexSteps(sourceEntries);
  return {
    workStats: yield* screeningWorkStatsSteps(names, entries.entries),
    entries: entries.entries,
    entryStorage: entries,
    versions: lists.map((list) => list.version),
    names,
    identifierEntries,
  };
}

export const buildScreeningIndex = (
  lists: readonly ParsedList[],
): ScreeningIndex => runSteps(screeningIndexSteps(lists));

/**
 * The same index as {@link buildScreeningIndex}, built one entry at a time:
 * `pause` runs after every entry, so a caller on a serving event loop can give
 * way to other work while a large list is indexed.
 */
export const buildScreeningIndexCooperatively = async (
  lists: readonly ParsedList[],
  pause: () => Promise<void>,
): Promise<ScreeningIndex> => {
  const steps = screeningIndexSteps(lists);
  for (;;) {
    const step = steps.next();
    if (step.done === true) {
      return step.value;
    }
    if (step.value !== undefined) {
      step.value.complete(
        await step.value.builder.finishAsync(step.value.weights),
      );
    }
    await pause();
  }
};

/** A birth date as a registry or client record gives it. */
export type QueryBirthDate = {
  year: number;
  month?: number;
  day?: number;
};

export type FieldComparison = "match" | "mismatch" | "not-compared";

type BirthDateComparison =
  "exact" | "approximate" | "mismatch" | "not-compared";

const birthDateMatch = (
  query: QueryBirthDate,
  listed: BirthDate,
): BirthDateComparison => {
  const tolerance = listed.circa ? CIRCA_YEARS : 0;
  const yearWithin = (from: number, to: number) =>
    query.year >= from - tolerance && query.year <= to + tolerance;
  const monthAgrees = (month: number) =>
    query.month === undefined || listed.circa || query.month === month;
  switch (listed.precision) {
    case "day":
      if (
        query.year === listed.year &&
        query.month === listed.month &&
        query.day === listed.day
      ) {
        return "exact";
      }
      // A full date that differs is another date unless the list hedges it.
      if (query.day !== undefined && !listed.circa) {
        return "mismatch";
      }
      return yearWithin(listed.year, listed.year) && monthAgrees(listed.month)
        ? "approximate"
        : "mismatch";
    case "month":
      return yearWithin(listed.year, listed.year) && monthAgrees(listed.month)
        ? "approximate"
        : "mismatch";
    case "month-day":
      if (query.month === undefined || query.day === undefined) {
        return "not-compared";
      }
      if (query.month === listed.month && query.day === listed.day) {
        return "approximate";
      }
      return listed.circa ? "not-compared" : "mismatch";
    case "year":
      return yearWithin(listed.year, listed.year) ? "approximate" : "mismatch";
    case "year-range":
      return yearWithin(
        listed.fromYear ?? Number.NEGATIVE_INFINITY,
        listed.toYear ?? Number.POSITIVE_INFINITY,
      )
        ? "approximate"
        : "mismatch";
    default: {
      listed satisfies never;
      return panic("unhandled birth date precision");
    }
  }
};

const compareBirthDates = (
  query: QueryBirthDate | undefined,
  listed: readonly BirthDate[],
): BirthDateComparison => {
  if (query === undefined || listed.length === 0) {
    return "not-compared";
  }
  let hasApproximate = false;
  let hasNotCompared = false;
  for (const date of listed) {
    const outcome = birthDateMatch(query, date);
    if (outcome === "exact") {
      return "exact";
    }
    if (outcome === "approximate") {
      hasApproximate = true;
    } else if (outcome === "not-compared") {
      hasNotCompared = true;
    }
  }
  if (hasApproximate) {
    return "approximate";
  }
  return hasNotCompared ? "not-compared" : "mismatch";
};

export type ScreeningQuery = {
  name: string;
  nameSource?: "free-text" | "register";
  /** Omit when the kind of party is unknown. */
  entityType?: EntityType;
  birthDate?: QueryBirthDate;
  nationality?: readonly CountryCode[];
  /** Passport, national id, registration or tax numbers, in any formatting. */
  identifiers?: readonly string[];
};

/** Identity fields that can contradict a name match. */
export type IdentityField = "birth-date" | "nationality" | "entity-type";

export type MatchEvidence = {
  /** Name similarity before identity fields, 0..1. */
  nameScore: number;
  /** The listed name that scored best; null when only an identifier matched. */
  matchedName: string | null;
  birthDate: FieldComparison;
  nationality: FieldComparison;
  entityType: FieldComparison;
  identifier: FieldComparison;
  /** Fields that contradict the listing; non-empty only for mismatches. */
  conflicts: IdentityField[];
};

/**
 * A listed entry that resembles the query closely enough to need a human
 * decision. It is never a confirmed hit, whatever its score.
 */
export type PossibleMatch = {
  entry: SanctionsEntry;
  /** 0..1; at or above the cutoff the result was screened with. */
  score: number;
  evidence: MatchEvidence;
};

export type ScreeningResult = {
  cutoff: number;
  /** The list editions the index was built from. */
  versions: readonly ListVersion[];
  /** The best `limit` of the entries at or above the cutoff. */
  possibleMatches: PossibleMatch[];
  /** Exact count found at or above the cutoff before limiting displayed matches. */
  totalMatches: number;
  truncated: boolean;
};

export class ScreeningQueryError extends TaggedError("ScreeningQueryError")<{
  code:
    | "empty-query"
    | "invalid-birth-date"
    | "excess-query-tokens"
    | "excess-query-characters";
  message: string;
}> {}

export class ScreeningWorkLimitError extends TaggedError(
  "ScreeningWorkLimitError",
)<{
  code: "work-limit";
  message: string;
}> {}

const workLimit = () =>
  Result.err(
    new ScreeningWorkLimitError({
      code: "work-limit",
      message: "screening exceeded its work limit",
    }),
  );

/** Deterministic work a completed screening spent against its budget. */
export type ScreeningWorkUsage = { spent: number; limit: number };

type ScreenOptions = {
  /** Minimum score (0..1) for an entry to be reported as a possible match. */
  cutoff: number;
  limit?: number;
  /** Optional tighter budget; for exercising the defensive invariant. */
  maxWork?: number;
  /** Receives the work a completed screening spent, for headroom monitoring. */
  onWork?: (usage: ScreeningWorkUsage) => void;
};

const validBirthDate = ({ year, month, day }: QueryBirthDate): boolean => {
  if (!Number.isInteger(year) || year < 1000 || year > 9999) {
    return false;
  }
  if (month === undefined) {
    return day === undefined;
  }
  return isCalendarDate({ year, month, day: day ?? 1 });
};

const moveToward = (score: number, share: number) =>
  score + (1 - score) * share;

const nationalityComparison = (
  query: readonly CountryCode[] | undefined,
  entry: Pick<SanctionsEntry, "nationalities">,
): FieldComparison => {
  if (query === undefined || query.length === 0) {
    return "not-compared";
  }
  const known = entry.nationalities.flatMap((country) =>
    country.code === null ? [] : [country.code],
  );
  if (known.length === 0) {
    return "not-compared";
  }
  return query.some((country) => known.includes(country))
    ? "match"
    : "mismatch";
};

const entityTypeComparison = (
  query: EntityType | undefined,
  entry: Pick<SanctionsEntry, "entityType">,
): FieldComparison => {
  if (
    query === undefined ||
    query === "unknown" ||
    entry.entityType === "unknown"
  ) {
    return "not-compared";
  }
  return query === entry.entityType ? "match" : "mismatch";
};

type IdentifierComparisonInput = {
  query: ScreeningQuery;
  entry: Pick<SanctionsEntry, "identifiers">;
  identifierMatch: boolean;
};

const identifierComparison = ({
  query,
  entry,
  identifierMatch,
}: IdentifierComparisonInput): FieldComparison => {
  if (
    query.identifiers === undefined ||
    query.identifiers.length === 0 ||
    !entry.identifiers.some(
      ({ status, kind }) => status === "listed" && kind !== "unknown",
    )
  ) {
    return "not-compared";
  }
  return identifierMatch ? "match" : "mismatch";
};

/** The identity fields screening compares besides the name. */
export type IdentityRecord = Pick<
  SanctionsEntry,
  "entityType" | "birthDates" | "nationalities" | "identifiers"
>;

type EntryEvidenceInput<TRecord extends IdentityRecord> = {
  cutoff: number;
  entry: TRecord;
  entryIndex: number;
  query: ScreeningQuery;
  nameScore: number;
  matchedName: string | null;
  identifierMatch: boolean;
};

type ScreenedPossibleMatch<TRecord extends IdentityRecord> = Omit<
  PossibleMatch,
  "entry"
> & {
  entry: TRecord;
  entryIndex: number;
};

type NameEvidenceScoreOptions = {
  cutoff: number;
  nameScore: number;
  birth: BirthDateComparison;
  nationality: FieldComparison;
  entityType: FieldComparison;
};

const scoreNameEvidence = ({
  cutoff,
  nameScore,
  birth,
  nationality,
  entityType,
}: NameEvidenceScoreOptions): number => {
  let score = nameScore;
  switch (birth) {
    case "exact":
      score = moveToward(score, BIRTH_DATE_EXACT_BOOST);
      break;
    case "approximate":
      score = moveToward(score, BIRTH_DATE_APPROXIMATE_BOOST);
      break;
    case "mismatch":
      score *= BIRTH_DATE_MISMATCH_FACTOR;
      break;
    case "not-compared":
      break;
    default: {
      birth satisfies never;
      panic("unhandled birth date comparison");
    }
  }
  if (nationality === "match") {
    score = moveToward(score, NATIONALITY_MATCH_BOOST);
  } else if (nationality === "mismatch") {
    score *= NATIONALITY_MISMATCH_FACTOR;
  }
  if (entityType === "mismatch") {
    score *= ENTITY_TYPE_MISMATCH_FACTOR;
  }
  if (
    (birth === "mismatch" ||
      nationality === "mismatch" ||
      entityType === "mismatch") &&
    nameScore >= STRONG_NAME_SCORE
  ) {
    score = Math.max(score, Math.min(cutoff, nameScore));
  }
  return score;
};

const scoreEntry = <TRecord extends IdentityRecord>({
  cutoff,
  entry,
  entryIndex,
  query,
  nameScore,
  matchedName,
  identifierMatch,
}: EntryEvidenceInput<TRecord>): ScreenedPossibleMatch<TRecord> => {
  const birth = compareBirthDates(query.birthDate, entry.birthDates);
  const nationality = nationalityComparison(query.nationality, entry);
  const entityType = entityTypeComparison(query.entityType, entry);
  const identifier = identifierComparison({ query, entry, identifierMatch });

  let score = scoreNameEvidence({
    cutoff,
    nameScore,
    birth,
    nationality,
    entityType,
  });
  const birthDate =
    birth === "exact" || birth === "approximate" ? "match" : birth;
  const conflicts = (
    [
      ["birth-date", birthDate],
      ["nationality", nationality],
      ["entity-type", entityType],
    ] as const
  ).flatMap(([field, comparison]) =>
    comparison === "mismatch" ? [field] : [],
  );
  // A shared document number identifies the entry regardless of the name.
  if (identifier === "match") {
    score = 1;
  }
  return {
    entry,
    entryIndex,
    score,
    evidence: {
      nameScore,
      matchedName,
      birthDate,
      nationality,
      entityType,
      identifier,
      conflicts,
    },
  };
};

type ScreenNameReadingsOptions = {
  index: NameIndex;
  readings: readonly NameReading[];
  ceiling: (queryShare: number) => number;
  cutoff: number;
  work: ScreeningWorkBudget;
};

// Both interpretations of an unknown party share a budget and their best evidence.
const screenNameReadings = ({
  index,
  readings,
  ceiling,
  cutoff,
  work,
}: ScreenNameReadingsOptions): Result<NameMatches, ScreeningWorkLimitError> => {
  const nameMatches = new Map<number, NameMatch>();
  let truncated = false;
  const distinctReadings = new Map<string, (typeof readings)[number]>();
  for (const reading of readings) {
    distinctReadings.set(
      `${reading.tokens.map((token) => token.raw).join(" ")}|${reading.adjacent.join(";")}`,
      reading,
    );
  }
  for (const reading of distinctReadings.values()) {
    if (reading.tokens.length === 0) {
      continue;
    }
    const matched = matchNames({
      index,
      reading,
      ceiling,
      cutoff,
      work,
    });
    if (matched === undefined) {
      return workLimit();
    }
    truncated ||= matched.truncated;
    for (const [entryIndex, match] of matched.matches) {
      const known = nameMatches.get(entryIndex);
      if (known === undefined || match.score > known.score) {
        nameMatches.set(entryIndex, match);
      }
    }
  }
  return Result.ok({ matches: nameMatches, truncated });
};

type PreparedScreeningQuery = {
  readings: NameReading[];
  identifierKeys: Set<string>;
};
type PreparedScreeningQueryResult = Result<
  PreparedScreeningQuery,
  ScreeningQueryError
>;

const prepareScreeningQuery = (
  query: ScreeningQuery,
): PreparedScreeningQueryResult => {
  if (query.birthDate !== undefined && !validBirthDate(query.birthDate)) {
    return Result.err(
      new ScreeningQueryError({
        code: "invalid-birth-date",
        message: "the birth date is not a valid calendar date",
      }),
    );
  }
  if (query.name.length > MAX_QUERY_CHARACTERS) {
    return Result.err(
      new ScreeningQueryError({
        code: "excess-query-characters",
        message: `the name must contain at most ${MAX_QUERY_CHARACTERS} characters`,
      }),
    );
  }
  // An unknown party is read both ways: as an organisation, with legal forms
  // stripped, and as a person, whose "Ag" or "Sa" may be part of the name.
  const kinds =
    query.entityType === undefined
      ? (["organisation", "person"] as const)
      : [query.entityType];
  if (
    query.nameSource !== "register" &&
    kinds.some((kind) => hasExcessQueryTokens(query.name, kind))
  ) {
    return Result.err(
      new ScreeningQueryError({
        code: "excess-query-tokens",
        message: `the name must contain at most ${MAX_QUERY_TOKENS} normalized tokens`,
      }),
    );
  }
  // Each reading of the name, its own first, in each interpretation.
  const readings = kinds.flatMap((kind) => nameReadings(query.name, kind));
  const tokens = readings.at(0)?.tokens ?? [];
  const identifierKeys = new Set(
    (query.identifiers ?? [])
      .map(identifierKey)
      .filter((key) => key.length >= MIN_IDENTIFIER_LENGTH),
  );
  if (tokens.length === 0 && identifierKeys.size === 0) {
    return Result.err(
      new ScreeningQueryError({
        code: "empty-query",
        message: "the query has no name letters and no usable identifier",
      }),
    );
  }

  return Result.ok({ readings, identifierKeys });
};

/**
 * The records one screening reads. Sanctions editions supply one through
 * {@link buildScreeningIndex}; any other set of named parties can supply its
 * own, so every caller shares one matcher and one evidence model.
 */
export type ScreenedRecords<TRecord extends IdentityRecord, THydrated> = {
  readonly entries: {
    readonly length: number;
    get: (id: number) => TRecord;
  };
  readonly names: NameIndex;
  readonly workStats: ScreeningWorkStats;
  readonly identifierEntries: Pick<IdentifierPostings, "get">;
  /** The full record reported for a possible match. */
  hydrate: (id: number) => THydrated;
  /** Orders equally scored records, so the result does not depend on build order. */
  compare: (left: TRecord, right: TRecord) => number;
};

export type RecordMatch<THydrated> = {
  entry: THydrated;
  /** 0..1; at or above the cutoff the result was screened with. */
  score: number;
  evidence: MatchEvidence;
};

export type RecordScreeningResult<THydrated> = {
  /** The best `limit` of the records at or above the cutoff. */
  possibleMatches: RecordMatch<THydrated>[];
  /** Exact count found at or above the cutoff before limiting displayed matches. */
  totalMatches: number;
  truncated: boolean;
};

/**
 * Screens one party against the index and returns every entry scoring at or
 * above `cutoff`, best first. Each result is a possible match for review.
 */
export const screen = (
  index: ScreeningIndex,
  query: ScreeningQuery,
  options: ScreenOptions,
): Result<ScreeningResult, ScreeningQueryError | ScreeningWorkLimitError> => {
  const screened = screenRecords(
    {
      entries: index.entries,
      names: index.names,
      workStats: index.workStats,
      identifierEntries: index.identifierEntries,
      hydrate: (id) => index.entryStorage.hydrate(id),
      compare: (left, right) =>
        left.source.localeCompare(right.source) ||
        left.sourceId.localeCompare(right.sourceId),
    },
    query,
    options,
  );
  if (screened.isErr()) {
    return screened;
  }
  return Result.ok({
    cutoff: options.cutoff,
    versions: index.versions,
    ...screened.value,
  });
};

/**
 * Screens one party against any record set and returns every record scoring
 * at or above `cutoff`, best first. Each result is a possible match for
 * review, never a confirmed hit.
 */
export const screenRecords = <TRecord extends IdentityRecord, THydrated>(
  index: ScreenedRecords<TRecord, THydrated>,
  query: ScreeningQuery,
  { cutoff, limit = DEFAULT_LIMIT, maxWork, onWork }: ScreenOptions,
): Result<
  RecordScreeningResult<THydrated>,
  ScreeningQueryError | ScreeningWorkLimitError
> => {
  if (!(cutoff >= 0 && cutoff <= 1)) {
    panic(`cutoff must be within 0..1, got ${cutoff}`);
  }
  if (!Number.isInteger(limit) || limit < 1) {
    panic(`limit must be a positive integer, got ${limit}`);
  }
  if (
    maxWork !== undefined &&
    (!Number.isSafeInteger(maxWork) || maxWork < 1)
  ) {
    panic(`maxWork must be a positive safe integer, got ${maxWork}`);
  }
  const prepared = prepareScreeningQuery(query);
  if (prepared.isErr()) {
    return prepared;
  }
  const { readings, identifierKeys } = prepared.value;
  const staticBound = screeningWorkBound({
    stats: index.workStats,
    readings,
    identifierCount: identifierKeys.size,
  });
  const workBudgetLimit = Math.min(maxWork ?? staticBound, staticBound);

  // The best final score a name could reach if every identity field matched,
  // given the share of the query it explains; the geometric mean with the
  // listed side's share is at most the square root.
  const ceiling = (queryShare: number) => {
    let score = Math.sqrt(queryShare);
    if (query.birthDate !== undefined) {
      score = moveToward(score, BIRTH_DATE_EXACT_BOOST);
    }
    if (query.nationality !== undefined && query.nationality.length > 0) {
      score = moveToward(score, NATIONALITY_MATCH_BOOST);
    }
    return score;
  };
  const work = {
    remaining: workBudgetLimit,
    exhausted: false,
  };
  const matched = screenNameReadings({
    index: index.names,
    readings,
    ceiling,
    cutoff,
    work,
  });
  if (matched.isErr()) {
    return matched;
  }
  const nameMatches = matched.value.matches;
  const identifierMatches = new Set<number>();
  for (const key of identifierKeys) {
    for (const entryIndex of index.identifierEntries.get(key) ?? []) {
      if (!spendScreeningWork(work)) {
        return workLimit();
      }
      identifierMatches.add(entryIndex);
    }
  }

  const possibleMatches: ScreenedPossibleMatch<TRecord>[] = [];
  for (const entryIndex of new Set([
    ...nameMatches.keys(),
    ...identifierMatches,
  ])) {
    const entry = index.entries.get(entryIndex);
    const cost =
      entry.birthDates.length +
      entry.nationalities.length +
      entry.identifiers.length +
      1;
    if (!spendScreeningWork(work, cost)) {
      return workLimit();
    }
    const best = nameMatches.get(entryIndex);
    const match = scoreEntry({
      cutoff,
      entry,
      entryIndex,
      query,
      nameScore: best?.score ?? 0,
      matchedName: best?.name ?? null,
      identifierMatch: identifierMatches.has(entryIndex),
    });
    if (match.score >= cutoff) {
      possibleMatches.push(match);
    }
  }
  const sortingWork =
    possibleMatches.length * Math.ceil(Math.log2(possibleMatches.length + 1));
  if (!spendScreeningWork(work, sortingWork)) {
    return workLimit();
  }
  possibleMatches.sort(
    (left, right) =>
      right.score - left.score || index.compare(left.entry, right.entry),
  );
  const selectedMatches = possibleMatches.slice(0, limit).map((match) => ({
    score: match.score,
    evidence: match.evidence,
    entry: index.hydrate(match.entryIndex),
  }));
  onWork?.({ spent: workBudgetLimit - work.remaining, limit: workBudgetLimit });
  return Result.ok({
    possibleMatches: selectedMatches,
    totalMatches: possibleMatches.length,
    truncated: matched.value.truncated || possibleMatches.length > limit,
  });
};
