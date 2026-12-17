import { panic, Result } from "better-result";

import {
  FACET_COUNT_TYPE,
  SEARCH_PAGE_END,
  searchPageEnd,
  type SearchPageReach,
} from "@stll/api-contract/search";
import type { RegistryRequestObservation } from "@stll/business-registries/shared/request-observer";
import { corpusTokens } from "@stll/legal-morphology/corpus-tokens";
import { queryStems } from "@stll/legal-morphology/stem";
import { sha256Hex } from "@stll/sha256/bun";

import type { HandlerError } from "@/api/lib/errors/tagged-errors";
import type {
  CorpusIndexClient,
  CorpusIndexQueryDsl,
} from "@/api/lib/legal-search/corpus-index-client";
import type { CorpusIndexDecisionTerms } from "@/api/lib/legal-search/corpus-index-manifest";
import type { CorpusIndexScanStop } from "@/api/lib/legal-search/corpus-index-pagination";
import type { CaseLawCorpusQueryFields } from "@/api/lib/legal-search/corpus-index-read-contract";
import type {
  CorpusProjectionRevision,
  CorpusProjectionRevisionField,
} from "@/api/lib/legal-search/corpus-index-revision-clause";
import {
  type CorpusQueryToken,
  type CorpusTermExpander,
  partitionCorpusQueryTokens,
  quoteCorpusValue,
  tokenizeCorpusFreeText,
} from "@/api/lib/legal-search/corpus-query";
import type { CorpusIndexQueryVariant } from "@/api/lib/legal-search/corpus-query-variant-policy";
import {
  type DecisionRankingArm,
  rankedDecisionQuery,
  type RankedDecisionWord,
} from "@/api/lib/legal-search/corpus-ranked-decision-query";
import {
  PUBLIC_READ_TIMEOUT_CODE,
  publicReadTimeoutError,
  publicReadTimeoutResponse,
} from "@/api/lib/legal-search/public-read-timeout";
import { searchIndexUnavailableResponse } from "@/api/lib/legal-search/search-index-unavailable";
import { LIMITS } from "@/api/lib/limits";
import { failureSink } from "@/api/lib/observability/failure";

import {
  distinctRequiredTerms,
  type HitTerms,
  NO_HIT_TERMS,
  readTermDecisionCounts,
  readWordsAtCopies,
  spelledTerm,
  type TermDecisionCounts,
  wordsHeldAt,
  type WordsRead,
} from "./search-relaxed";

/**
 * The decision-level search: on a generation that writes each decision's terms
 * on its opening passage, one ranked request orders decisions by how many of
 * the words their whole text holds and how rare those words are, instead of
 * requiring every word inside one passage and topping a short page up with a
 * second, bounded pass.
 *
 * What it asks of the engine (`corpus-ranked-decision-query.ts`): scope and
 * the opening passage in `filter`, one `should` clause per word, and
 * `minimum_should_match` from the arm. The authority and court blend then
 * reads that order as it reads any other.
 *
 * Its order is the one `orderCaseLawHits` states, read in two phases under
 * one cursor. The first scan asks for every word anywhere in the decision
 * (the `all` arm): the full matches, the only set the total and facets
 * count. Where that scan ends with room on the page, a second scan fills it
 * and pages on: the partial arm, with every decision the first holds left out
 * in its filter, so the two never share a decision and no decision missing a
 * word ranks above one holding them all, however its rarer words score. It
 * also leaves out every language group the first showed, so a judgment shows
 * once, by a version holding every word. A one-word request has no second
 * phase: some of one word is all of it.
 *
 * Which words a full match holds depends on `strict` (`RANKED_FULL_MATCH`),
 * so the two modes read different sets under different cursors:
 * - by default, every subject word: function words are not among the words,
 *   so they neither select nor demote, and a word also matches by any legal
 *   alternative the request passes for it;
 * - under `strict`, every word as typed, function words included, with no
 *   alternatives; the search ends with these, no partial phase follows, and
 *   its total and facets count this set.
 * Where the phases can disagree with a hit's words is stated once, on
 * `orderCaseLawHits`.
 *
 * Not every query takes this path on such a generation, each for a stated
 * reason, and those keep the passage scan (without its partial pass):
 * - a quoted phrase: the decision field records no positions, so adjacency
 *   can only be read on the passages;
 * - a provision mention: it is matched through provision keys, not words;
 * - a date order: a ranking by date over optional words would rank by date
 *   decisions holding one common word;
 * - more distinct words than one search checks one by one.
 */

/** The arm the partial phase ranks with; the evaluation may move it. */
const CASE_LAW_RANKED_DEFAULT_ARM: DecisionRankingArm = "half";

/** Weight of a word in the publisher's keywords or headnote over the text. */
const CASE_LAW_RANKED_PUBLISHER_BOOST = 2;

type RankedSearchWord = {
  /** The word as `queryUsed` spells it. */
  term: string;
  leaves: RankedDecisionWord;
  /**
   * The word on any passage, typed and stemmed: what a decision whose
   * decision field is a cut prefix is read from instead.
   */
  passageLeaves: readonly string[];
};

/** The phases of a ranked search, in the order its pages walk them. */
export const RANKED_SEARCH_PHASE = {
  /** Decisions holding every word. */
  allWords: "all_words",
  /** Decisions the partial arm admits that do not hold every word. */
  partials: "partials",
} as const;

export type RankedSearchPhase =
  (typeof RANKED_SEARCH_PHASE)[keyof typeof RANKED_SEARCH_PHASE];

/** Whether a ranked search continues past its all-words phase, and how. */
export type RankedPartials =
  { type: "none" } | { type: "ranked"; arm: DecisionRankingArm };

export type RankedSearchPlan = {
  words: readonly RankedSearchWord[];
  /** The all-words phase's scored scan. */
  allWordsScan: CorpusIndexQueryDsl;
  /** The partial phase's scored scan, when the request has one. */
  partials:
    | { type: "none" }
    | { type: "ranked"; arm: DecisionRankingArm; scan: CorpusIndexQueryDsl };
  /** Decisions holding every word, as a query string: total and facets. */
  allWordsQuery: (scope: string) => string;
  /** Decisions holding one word, as a query string: coverage and counts. */
  wordQuery: (index: number, scope: string) => string;
  /** Opening passages whose decision field holds only a prefix of the terms. */
  partialQuery: string;
  /** Passages holding one word, for decisions whose decision field is cut. */
  passageWordQuery: (index: number) => string;
  /** The scope the scan filtered by: opening passage plus the request's filters. */
  scope: string;
};

export type RankedSearchIneligible =
  | "not_a_decision_generation"
  | "date_order"
  | "phrase"
  | "provision_mention"
  | "too_many_words"
  | "no_words";

type RankedSearchShapeOptions = {
  decisionTerms: CorpusIndexDecisionTerms | null;
  text: string;
  sort: string;
  strict: boolean;
  functionWords: ReadonlySet<string> | null;
  queryVariant: CorpusIndexQueryVariant;
  jurisdiction: string | undefined;
  /**
   * The arm the partial phase ranks with, when a caller measuring the arms
   * sets it; the public routes leave it to the default.
   */
  unstrictArm?: DecisionRankingArm | undefined;
};

/** Which words a full match holds; see the module doc. */
export const RANKED_FULL_MATCH = {
  subjectWords: "subject_words",
  typedWords: "typed_words",
} as const;

type RankedFullMatch =
  (typeof RANKED_FULL_MATCH)[keyof typeof RANKED_FULL_MATCH];

/** A request the decision-level ranking answers, before its leaves are built. */
export type RankedSearchShape = {
  type: "ranked";
  fullMatch: RankedFullMatch;
  partials: RankedPartials;
  decisionTerms: CorpusIndexDecisionTerms;
  tokens: readonly CorpusQueryToken[];
};

/**
 * Whether a request takes the decision-level ranking, and which partial
 * phase follows its all-words one, or why it keeps the passage scan. Read
 * before any engine work: the phases are part of the cursor's identity. Pure,
 * so a test pins each reason.
 */
export const rankedSearchShape = ({
  decisionTerms,
  text,
  sort,
  strict,
  functionWords,
  queryVariant,
  jurisdiction,
  unstrictArm = CASE_LAW_RANKED_DEFAULT_ARM,
}: RankedSearchShapeOptions):
  RankedSearchShape | { type: "passages"; reason: RankedSearchIneligible } => {
  if (decisionTerms === null) {
    return { type: "passages", reason: "not_a_decision_generation" };
  }
  if (sort !== "relevance") {
    return { type: "passages", reason: "date_order" };
  }
  const { baseline, mentions } = partitionCorpusQueryTokens({
    tokens: tokenizeCorpusFreeText(text),
    functionWords,
    queryVariant,
    jurisdiction,
  });
  if (mentions.length > 0) {
    return { type: "passages", reason: "provision_mention" };
  }
  const tokens = distinctRequiredTerms(baseline.required);
  if (tokens.some((token) => token.type === "phrase")) {
    return { type: "passages", reason: "phrase" };
  }
  if (tokens.length === 0) {
    return { type: "passages", reason: "no_words" };
  }
  if (tokens.length > LIMITS.caseLawSearchTermCountsMax) {
    return { type: "passages", reason: "too_many_words" };
  }
  return {
    type: "ranked",
    fullMatch: strict
      ? RANKED_FULL_MATCH.typedWords
      : RANKED_FULL_MATCH.subjectWords,
    // A decision holding some of one word holds it: the partial phase of a
    // one-word request is empty, so it has none to read or to page into.
    partials:
      strict || tokens.length < 2
        ? { type: "none" }
        : { type: "ranked", arm: unstrictArm },
    decisionTerms,
    tokens,
  };
};

/**
 * The read targets a request's cursors may pin. A partial phase has two: one
 * continues it, the other starts it, for the page after an all-words page
 * that ended full.
 */
export type RankedCursorTargets =
  | { type: "passages"; target: string | null }
  | {
      type: "ranked";
      allWords: string;
      partials: { continued: string; start: string } | null;
    };

const decisionRankingTarget = (parts: readonly unknown[]): string =>
  sha256Hex(
    JSON.stringify([
      ...parts,
      "decision-ranking",
      CASE_LAW_RANKED_PUBLISHER_BOOST,
    ]),
  ).slice(0, 32);

/**
 * The read targets a ranked request's cursors pin, one per phase: the passage
 * scan's target plus the phase, the partial arm and the boost. A cursor names
 * the phase it continues by its target, and one from another arm, or from
 * before a boost changed, is stale rather than a boundary in a different
 * order. The all-words phase also names which words its full matches hold:
 * `strict` reads another set, which a default cursor does not continue.
 */
export const rankedCursorTargets = (
  target: string | null,
  shape: RankedSearchShape | { type: "passages" },
): RankedCursorTargets => {
  if (shape.type === "passages") {
    return { type: "passages", target };
  }
  const { partials } = shape;
  return {
    type: "ranked",
    allWords: decisionRankingTarget([
      target,
      RANKED_SEARCH_PHASE.allWords,
      shape.fullMatch,
    ]),
    partials:
      partials.type === "none"
        ? null
        : {
            continued: decisionRankingTarget([
              target,
              RANKED_SEARCH_PHASE.partials,
              partials.arm,
            ]),
            start: decisionRankingTarget([
              target,
              RANKED_SEARCH_PHASE.partials,
              partials.arm,
              "start",
            ]),
          },
  };
};

/**
 * What a page reads: the passage scan, or a ranked phase, from its start or
 * from the cursor, and the target its own cursor pins.
 */
export type RankedPageRead =
  | { type: "passages"; target: string | null }
  | {
      type: "ranked";
      phase: RankedSearchPhase;
      from: "start" | "cursor";
      target: string;
    };

/**
 * The read a page continues, named by its cursor's target: no cursor starts
 * the all-words phase, and the partial phase's start target starts that one.
 * Null for a cursor no phase of this request issued, which is stale.
 */
export const rankedPageRead = (
  cursor: { target: string | null } | null,
  targets: RankedCursorTargets,
): RankedPageRead | null => {
  switch (targets.type) {
    case "passages":
      return cursor === null || cursor.target === targets.target
        ? targets
        : null;
    case "ranked": {
      if (cursor === null || cursor.target === targets.allWords) {
        return {
          type: "ranked",
          phase: RANKED_SEARCH_PHASE.allWords,
          from: cursor === null ? "start" : "cursor",
          target: targets.allWords,
        };
      }
      const { partials } = targets;
      if (
        partials === null ||
        (cursor.target !== partials.continued &&
          cursor.target !== partials.start)
      ) {
        return null;
      }
      return {
        type: "ranked",
        phase: RANKED_SEARCH_PHASE.partials,
        from: cursor.target === partials.start ? "start" : "cursor",
        target: partials.continued,
      };
    }
    default:
      targets satisfies never;
      return panic("Unhandled ranked cursor targets");
  }
};

/** The scan a page of a ranked phase sends. */
export const phaseScanOf = (
  plan: RankedSearchPlan,
  read: RankedPageRead,
): CorpusIndexQueryDsl => {
  if (read.type === "passages") {
    return panic("A ranked plan reads a ranked phase");
  }
  switch (read.phase) {
    case RANKED_SEARCH_PHASE.allWords:
      return plan.allWordsScan;
    case RANKED_SEARCH_PHASE.partials:
      return plan.partials.type === "ranked"
        ? plan.partials.scan
        : panic("A partial-phase cursor names a request with no partial phase");
    default:
      read.phase satisfies never;
      return panic("Unhandled ranked search phase");
  }
};

type PartialPhaseEntryOptions = {
  plan: RankedSearchPlan | null;
  read: RankedPageRead;
  targets: RankedCursorTargets;
  /** The page the read's own scan answered. */
  scanned: {
    pageRanked: readonly unknown[];
    passed: number;
    stop: CorpusIndexScanStop;
    nextCursor: unknown;
    paginationOutcome: { readonly type: string; readonly reason?: string };
    reach: SearchPageReach;
  };
  limit: number;
  /** Results ahead of the page, by the request's offset. */
  offset: number;
};

/**
 * The position a cursor that starts a phase carries: none, since its target
 * says the page reads the phase from its top.
 */
export const PHASE_START_POSITION = {
  score: 0,
  id: "00000000-0000-0000-0000-000000000000",
  windowStart: 0,
} as const;

/**
 * Where the partial phase follows this page's all-words scan: on this page,
 * filling the places the all-words results left, or, when they filled it,
 * on the next page, from the phase's start. Either way it leaves out the
 * language groups the all-words phase showed, from its first page through
 * this one: a translation missing a word is the judgment already shown. When
 * those outgrow what a cursor carries, no partial result can follow without
 * showing a judgment twice, and the page ends at that budget.
 */
export type PartialPhaseEntry =
  | {
      type: "fill";
      scan: CorpusIndexQueryDsl;
      /** The cursor target of the pages after it. */
      target: string;
      /** Partial results ahead of the page: the offset past the all-words ones. */
      skip: number;
      /** The places the all-words results left on the page. */
      needed: number;
      excludedGroups: readonly string[];
    }
  | {
      type: "next_page";
      /** The target of the cursor that starts the partial phase. */
      target: string;
      excludedGroups: readonly string[];
    }
  | { type: "past_exclusion_bound" };

/**
 * Whether the partial phase follows this page's all-words scan: when that
 * scan ended here, read whole. A scan a budget stopped did not show the
 * all-words results ended, so no partial result follows it.
 */
export const partialPhaseEntry = ({
  plan,
  read,
  targets,
  scanned,
  limit,
  offset,
}: PartialPhaseEntryOptions): PartialPhaseEntry | null => {
  if (
    plan === null ||
    plan.partials.type === "none" ||
    read.type !== "ranked" ||
    read.phase !== RANKED_SEARCH_PHASE.allWords ||
    targets.type !== "ranked" ||
    targets.partials === null ||
    searchPageEnd(scanned) !== SEARCH_PAGE_END.COMPLETE
  ) {
    return null;
  }
  if (scanned.stop.type !== "exhausted") {
    return panic("A scan that ended complete read its hits to the end");
  }
  const excludedGroups = scanned.stop.groups;
  if (excludedGroups === null) {
    return { type: "past_exclusion_bound" };
  }
  return scanned.pageRanked.length >= limit
    ? { type: "next_page", target: targets.partials.start, excludedGroups }
    : {
        type: "fill",
        scan: plan.partials.scan,
        target: targets.partials.continued,
        skip: Math.max(0, offset - scanned.passed - scanned.pageRanked.length),
        needed: limit - scanned.pageRanked.length,
        excludedGroups,
      };
};

type PlanRankedSearchOptions = {
  fields: CaseLawCorpusQueryFields;
  legalAlternatives: CorpusTermExpander | null;
  /** The request's filters as engine clauses (`caseLawCorpusFilterClauses`). */
  filterClauses: readonly string[];
};
/** Distinct, non-empty leaves in first-seen order. */
const unique = (leaves: readonly string[]): string[] => [
  ...new Set(leaves.filter((leaf) => leaf.length > 0)),
];

/**
 * One word's leaves on the decision field: the form typed (which is what a
 * decision in a language with no stemmer holds) and its stems under every
 * stemmer the searched documents were written with (what each of those
 * holds), and the same for each single-word legal alternative. A multi-word
 * alternative is a phrase, which the field cannot answer; its words stay
 * with the passages. Publisher leaves name the word in the keywords and the
 * headnote as typed and in the headnote's stems.
 *
 * The stems are `queryStems`: the typed form's own stem, plus what the same
 * algorithm with folded tables makes of it, because the index holds folded
 * stems of accented text and a reader who left the diacritics out
 * (`najemniho`) would otherwise ask for a stem no document holds
 * (`najemnih` beside the indexed `najemn`).
 *
 * The typed form also goes to the opening passage's surface text, bare, as
 * the passage scan sends it: the engine folds that text, so a word typed
 * without its diacritics still matches the decision's title and opening
 * exactly as typed, whatever its stem.
 *
 * The stemmers are the searched documents' (`documentStems`), never the one
 * language the reader is taken to write in: a search with no language (no
 * country, or the European index without a language filter) has none, yet
 * each of its documents holds only its own language's stems, so a typed form
 * alone would miss every inflection.
 */
const wordLeaves = (
  token: CorpusQueryToken,
  {
    decisionField,
    fields,
    legalAlternatives,
  }: {
    decisionField: string;
    fields: CaseLawCorpusQueryFields;
    legalAlternatives: CorpusTermExpander | null;
  },
): RankedDecisionWord => {
  const stems = fields.documentStems;
  const stemmed = (form: string): readonly string[] =>
    stems === null ? [] : queryStems(form, stems.languages);
  const forms = [
    token.value,
    ...(legalAlternatives === null
      ? []
      : legalAlternatives(token.value)
    ).filter((alternative) => corpusTokens(alternative).length === 1),
  ];
  const decisionLeaves = unique(
    forms.flatMap((form) => [
      ...[form, ...stemmed(form)].map(
        (term) => `${decisionField}:${quoteCorpusValue(term)}`,
      ),
      quoteCorpusValue(form),
    ]),
  );
  const boostedLeaves = unique([
    ...[...fields.keywordFields, ...fields.surfaceFields].map(
      (field) => `${field}:${quoteCorpusValue(token.value)}`,
    ),
    ...(stems === null
      ? []
      : stemmed(token.value).map(
          (stem) => `${stems.headnoteField}:${quoteCorpusValue(stem)}`,
        )),
  ]);
  return { decisionLeaves, boostedLeaves };
};

/**
 * One word's leaves on the passages: the forms typed, on the surface text a
 * bare term reaches, and their stems (`queryStems`, as on the decision field)
 * on each passage's stem field under every stemmer the searched documents
 * were written with. The passages of a decision hold all its text whatever
 * happened to its decision field.
 */
const passageWordLeaves = (
  token: CorpusQueryToken,
  {
    fields,
    legalAlternatives,
  }: {
    fields: CaseLawCorpusQueryFields;
    legalAlternatives: CorpusTermExpander | null;
  },
): string[] => {
  const stems = fields.documentStems;
  const forms = [
    token.value,
    ...(legalAlternatives === null
      ? []
      : legalAlternatives(token.value)
    ).filter((alternative) => corpusTokens(alternative).length === 1),
  ];
  return unique(
    forms.flatMap((form) => [
      quoteCorpusValue(form),
      ...(stems === null
        ? []
        : queryStems(form, stems.languages).map(
            (stem) => `${stems.textField}:${quoteCorpusValue(stem)}`,
          )),
    ]),
  );
};

const orLeaves = ({ decisionLeaves, boostedLeaves }: RankedDecisionWord) =>
  `(${[...decisionLeaves, ...boostedLeaves].join(" OR ")})`;

/** The requests a ranked search sends, built from its shape. */
export const planRankedSearch = (
  { partials, decisionTerms, tokens }: RankedSearchShape,
  { fields, legalAlternatives, filterClauses }: PlanRankedSearchOptions,
): RankedSearchPlan => {
  const words = tokens.map((token) => ({
    term: spelledTerm(token),
    leaves: wordLeaves(token, {
      decisionField: decisionTerms.field,
      fields,
      legalAlternatives,
    }),
    passageLeaves: passageWordLeaves(token, { fields, legalAlternatives }),
  }));
  const scope = filterClauses.join(" AND ");
  // Every decision's terms sit on its opening passage, and only there.
  const opening = fields.openingPassageQuery;
  const scoped = (readScope: string, clause: string) =>
    `(${opening}) AND ${readScope === "" ? "" : `(${readScope}) AND `}${clause}`;
  // A word counts toward an arm on the same leaves either way, so this is
  // exactly the set the `all` arm admits.
  const everyWord = `(${words.map(({ leaves }) => orLeaves(leaves)).join(" AND ")})`;
  const scanScope = scope === "" ? opening : `${opening} AND ${scope}`;
  const scanOf = (arm: DecisionRankingArm, filter: string) => ({
    type: "dsl" as const,
    query: rankedDecisionQuery({
      scope: filter,
      words: words.map(({ leaves }) => leaves),
      arm,
      boost: CASE_LAW_RANKED_PUBLISHER_BOOST,
    }),
  });
  return {
    words,
    scope,
    allWordsScan: scanOf("all", scanScope),
    partials:
      partials.type === "none"
        ? partials
        : {
            type: "ranked",
            arm: partials.arm,
            scan: scanOf(partials.arm, `${scanScope} AND NOT ${everyWord}`),
          },
    allWordsQuery: (facetScope) => scoped(facetScope, everyWord),
    wordQuery: (index, wordScope) => {
      const word = words.at(index);
      if (word === undefined) {
        return panic(`No ranked word at ${String(index)}`);
      }
      return scoped(wordScope, orLeaves(word.leaves));
    },
    partialQuery: `${opening} AND ${decisionTerms.partialField}:true`,
    passageWordQuery: (index) => {
      const word = words.at(index);
      if (word === undefined) {
        return panic(`No ranked word at ${String(index)}`);
      }
      return `(${word.passageLeaves.join(" OR ")})`;
    },
  };
};

type ReadRankedPageWordsOptions = {
  aggregateBatch: CorpusIndexClient["aggregateBatch"];
  observer: RegistryRequestObservation;
  signal?: AbortSignal | undefined;
  indexId: string;
  plan: RankedSearchPlan;
  revisionField: CorpusProjectionRevisionField;
  /** Each decision and the copy of it the page shows. */
  copies: readonly { id: string; revision: CorpusProjectionRevision }[];
};

/**
 * Which of the words each decision on a ranked page holds, in the copy the
 * page shows, and how that was read: off the decision field, or, for a
 * decision whose decision field holds only a prefix of its terms (written
 * that way when the whole did not fit the opening passage), off its passages
 * as well. A word such a decision lacks on its decision field may stand in
 * the part that was cut, so it is never reported missing on that field's say.
 */
export type RankedPageWords = {
  readonly decisionField: WordsRead;
  /** Decisions whose decision field is a cut prefix, read over their passages. */
  readonly cutDecisions: WordsRead;
};

/**
 * The decision-field words and the cut mark, split out of the one read that
 * asked for both: the mark is the query after the last word.
 */
const splitCutMark = (
  read: WordsRead,
  wordCount: number,
): { decisionField: WordsRead; cutIds: ReadonlySet<string> } => ({
  decisionField: new Map(
    [...read].map(([id, { revision, held }]) => [
      id,
      {
        revision,
        held: new Set([...held].filter((index) => index < wordCount)),
      },
    ]),
  ),
  cutIds: new Set(
    [...read].flatMap(([id, { held }]) => (held.has(wordCount) ? [id] : [])),
  ),
});

/**
 * The page's words, bounded by the page: one aggregation per word on the
 * decision field and one for which decisions are cut, sent as one batch since
 * neither needs the other, and, only when a decision is cut, one per word
 * over those decisions' passages.
 */
export const readRankedPageWords = async ({
  plan,
  copies,
  ...read
}: ReadRankedPageWordsOptions): Promise<
  Result<RankedPageWords, HandlerError<400 | 502 | 503>>
> => {
  const fieldAndMark = await readWordsAtCopies({
    ...read,
    copies,
    wordQueries: [
      ...plan.words.map((_, index) => plan.wordQuery(index, "")),
      plan.partialQuery,
    ],
  });
  if (Result.isError(fieldAndMark)) {
    return fieldAndMark;
  }
  const { decisionField, cutIds } = splitCutMark(
    fieldAndMark.value,
    plan.words.length,
  );
  const cut = copies.filter(({ id }) => cutIds.has(id));
  if (cut.length === 0) {
    return Result.ok({ decisionField, cutDecisions: new Map() });
  }
  const cutDecisions = await readWordsAtCopies({
    ...read,
    copies: cut,
    wordQueries: plan.words.map((_, index) => plan.passageWordQuery(index)),
  });
  return cutDecisions.map((passages) => ({
    decisionField,
    cutDecisions: passages,
  }));
};

/**
 * A hit's words from the page's read. A cut decision holds a word when its
 * decision field or any of its passages does; any other decision, when its
 * decision field does.
 */
const pageWordsHeldAt = (
  words: RankedPageWords,
  id: string,
  shown: CorpusProjectionRevision | null,
): ReadonlySet<number> => {
  const onField = wordsHeldAt(words.decisionField, id, shown);
  if (!words.cutDecisions.has(id)) {
    return onField;
  }
  return new Set([...onField, ...wordsHeldAt(words.cutDecisions, id, shown)]);
};

const RANKED_PAGE_WORDS_TIMEOUT_SINK = failureSink({
  event: "case_law.search_ranked_words.timed_out",
  expected: [],
});

/**
 * The search's answer when a page's words could not be read. A page
 * states every hit's words, so it is not served without them: a read the
 * request's budget ended answers as the public-read timeout, which the agent
 * tools continue; any other failure answers as the index being unavailable,
 * as the search does when it cannot reach the index at all.
 */
export const pageWordsRefusal = (error: HandlerError) =>
  error.code === PUBLIC_READ_TIMEOUT_CODE ||
  publicReadTimeoutError(error) !== null
    ? publicReadTimeoutResponse({
        sink: RANKED_PAGE_WORDS_TIMEOUT_SINK,
        cause: error,
      })
    : searchIndexUnavailableResponse(error);

type RankedHitTermsOptions = {
  plan: RankedSearchPlan;
  words: RankedPageWords;
  /** Decisions an identifier named, which the words did not select. */
  pinnedIds: ReadonlySet<string>;
};

/** Each ranked hit's words: those its decision holds and those it lacks. */
export const rankedHitTerms =
  ({ plan, words, pinnedIds }: RankedHitTermsOptions) =>
  (id: string, shown: CorpusProjectionRevision | null): HitTerms => {
    if (pinnedIds.has(id)) {
      return NO_HIT_TERMS;
    }
    const held = pageWordsHeldAt(words, id, shown);
    return {
      matchedTerms: plan.words
        .filter((_, index) => held.has(index))
        .map(({ term }) => term),
      missingTerms: plan.words
        .filter((_, index) => !held.has(index))
        .map(({ term }) => term),
    };
  };

/**
 * A ranked hit is a full match when its decision holds every word, wherever
 * in its text, and partial when it lacks one.
 */
export const rankedMatch = (hit: {
  missingTerms: readonly string[];
}): "all_terms" | "some_terms" =>
  hit.missingTerms.length === 0 ? "all_terms" : "some_terms";

type ReadRankedTermDecisionCountsOptions = Omit<
  Parameters<typeof readTermDecisionCounts>[0],
  "queries"
> & {
  plan: RankedSearchPlan;
  /** The page size: fewer decisions than this holding every word is "few". */
  limit: number;
};

/**
 * On a ranked first page: how many decisions hold every word, and when fewer
 * than a page do, how many hold each word on its own. Null when enough hold
 * them all for the page to need no explanation.
 */
export const readRankedTermDecisionCounts = async ({
  plan,
  limit,
  ...read
}: ReadRankedTermDecisionCountsOptions): Promise<
  Result<TermDecisionCounts | null, unknown>
> => {
  const all = await readTermDecisionCounts({
    ...read,
    queries: [plan.allWordsQuery(plan.scope)],
  });
  if (Result.isError(all)) {
    return all;
  }
  const allTerms = all.value.at(0) ?? panic("Missing all-word count");
  if (allTerms >= limit) {
    return Result.ok(null);
  }
  const perWord = await readTermDecisionCounts({
    ...read,
    queries: plan.words.map((_, index) => plan.wordQuery(index, plan.scope)),
  });
  return perWord.map((values) => ({
    allTerms,
    terms: plan.words.map(({ term }, index) => ({
      term,
      count: values[index] ?? panic("Missing term decision count"),
    })),
    countType: FACET_COUNT_TYPE.ESTIMATE,
  }));
};
