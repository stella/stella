import { panic, Result } from "better-result";

import type { DecisionQueryIntent } from "@stll/api-contract/decision-query-intent";
import { SEARCH_PAGINATION_COMPLETE } from "@stll/api-contract/search";
import type { RegistryRequestObservation } from "@stll/business-registries/shared/request-observer";
import { maxOf } from "@stll/collections";

import type { SearchCallProfile } from "@/api/handlers/case-law/decisions/search-call-shape";
import { contextStore } from "@/api/lib/async-context/context-stores";
import type { CorpusAggregateCacheOutcome } from "@/api/lib/legal-search/corpus-aggregate-cache";
import {
  CORPUS_ENGINE_REQUEST_KIND,
  type CorpusEngineRequestKind,
  type CorpusEngineTally,
  corpusEngineTallyInContext,
  emptyCorpusEngineTally,
  runWithCorpusEngineTally,
} from "@/api/lib/legal-search/corpus-engine-answer";
import type { CorpusHitDispositionCounts } from "@/api/lib/legal-search/corpus-hit-telemetry";
import { runWithCorpusAdmissionWaitSink } from "@/api/lib/legal-search/corpus-index-admission";
import { tokenizeCorpusFreeText } from "@/api/lib/legal-search/corpus-query";
import { publicReadTimeoutError } from "@/api/lib/legal-search/public-read-timeout";
import { remainingRequestBudgetMs } from "@/api/lib/load/request-latency-budget";
import type { LoggerAttributes } from "@/api/lib/observability/logger";
import { logger } from "@/api/lib/observability/logger";
import { getRequestId } from "@/api/lib/observability/request-context";

/**
 * What a case-law search cost, per request. Latency here is dominated by how
 * many times the scan went back to the index, which nothing outside the
 * request could otherwise see: the response carries a page either way.
 *
 * The entry itself is never an attribute. Its shape is: a docket or an ECLI
 * is answered from identity columns, a quoted phrase and loose terms hit the
 * index differently, and that is as much as telemetry needs to explain a
 * slow request.
 *
 * Which of those an entry is comes from the same tokenizer that builds the
 * engine query, never from a second scan of the raw text: the quote
 * conventions a phrase may be written in are the tokenizer's to know, and a
 * quote that opens no span is not a phrase at all.
 */
export const DECISION_QUERY_CLASS = {
  empty: "empty",
  identifier: "identifier",
  phrase: "phrase",
  term: "term",
} as const;

export type DecisionQueryClass =
  (typeof DECISION_QUERY_CLASS)[keyof typeof DECISION_QUERY_CLASS];

export const decisionQueryClass = (
  intent: DecisionQueryIntent,
): DecisionQueryClass => {
  switch (intent.type) {
    case "empty":
      return DECISION_QUERY_CLASS.empty;
    case "identifier":
      return DECISION_QUERY_CLASS.identifier;
    case "text": {
      const tokens = tokenizeCorpusFreeText(intent.text);
      if (tokens.length === 0) {
        return DECISION_QUERY_CLASS.empty;
      }
      return tokens.some((token) => token.type === "phrase")
        ? DECISION_QUERY_CLASS.phrase
        : DECISION_QUERY_CLASS.term;
    }
    default: {
      intent satisfies never;
      return panic(`Unhandled decision query intent: ${String(intent)}`);
    }
  }
};

type CaseLawFunctionWordsExcludedEvent = {
  country: string;
  /** Tokens the reader typed. */
  queryTokens: number;
  /** Of those, the function words the search did not require. */
  excludedTokens: number;
  /** Hits the page carried under the words it did require. */
  hitsReturned: number;
};

/**
 * One record per search that stopped requiring a function word.
 *
 * Counts only, never the words: a query's terms are the reader's own
 * question, and a public-corpus search is answered for anonymous readers, so
 * the record says how much was dropped rather than what. The shape answers
 * the one question the change raises — whether dropping function words turns
 * empty pages into pages — from `excludedTokens > 0` against
 * `hitsReturned`, per jurisdiction.
 */
export const reportCaseLawFunctionWordsExcluded = ({
  country,
  queryTokens,
  excludedTokens,
  hitsReturned,
}: CaseLawFunctionWordsExcludedEvent): void => {
  if (excludedTokens === 0) {
    return;
  }
  logger.info("case_law.search.function_words_excluded", {
    country,
    queryTokens,
    excludedTokens,
    hitsReturned,
  });
};

/**
 * The Postgres reads one corpus-index search makes, named so a record can say
 * which one a slow request waited on rather than only how long it waited in
 * total.
 */
export const CASE_LAW_SEARCH_DB_READ = {
  /** Language versions of the decisions on the page. */
  alternates: "alternates",
  /** The scan's candidates, rehydrated and refiltered. */
  candidates: "candidates",
  /** The court rank registry the blend's tier signal reads. */
  courtWeights: "courtWeights",
  /** The decisions an entry names outright. */
  identity: "identity",
  /** The display rows of the decisions the page emits. */
  page: "page",
  /** Which corpus-index generation currently serves. */
  servingGeneration: "servingGeneration",
  /** The source policy and bucket labels the facet read counts under. */
  sourceRegistry: "sourceRegistry",
} as const;

type CaseLawSearchDbRead =
  (typeof CASE_LAW_SEARCH_DB_READ)[keyof typeof CASE_LAW_SEARCH_DB_READ];

/**
 * The record's attribute per read. Total over the reads, and derived from
 * them, so a read added without an attribute is a compile error rather than a
 * number quietly missing from the log.
 */
const DB_READ_ATTRIBUTE = {
  alternates: "dbAlternatesMs",
  candidates: "dbCandidatesMs",
  courtWeights: "dbCourtWeightsMs",
  identity: "dbIdentityMs",
  page: "dbPageMs",
  servingGeneration: "dbServingGenerationMs",
  sourceRegistry: "dbSourceRegistryMs",
} as const satisfies Record<CaseLawSearchDbRead, string>;

type CaseLawSearchDbTiming = {
  /** How many reads the request made, over all the named kinds. */
  reads: number;
  msByRead: Record<CaseLawSearchDbRead, number>;
};

export type CaseLawSearchDbTimer = {
  /**
   * Brackets one read. The work is a thunk, so the clock starts before the
   * query does; a helper that owns its own `caseLawDb` call takes this as its
   * hook instead of being timed from outside, because ranking, folding and
   * collapsing are not database time.
   */
  time: <TRead>(
    read: CaseLawSearchDbRead,
    run: () => Promise<TRead>,
  ) => Promise<TRead>;
  /**
   * Records a read timed at its call site. For the reads a lint rule requires
   * the handler to invoke directly, which a thunk would hide.
   */
  record: (read: CaseLawSearchDbRead, ms: number) => void;
  timing: () => CaseLawSearchDbTiming;
  /** Reads `time` began that never settled, which `timing` cannot count. */
  unfinished: () => { read: CaseLawSearchDbRead; ms: number }[];
};

const createCaseLawSearchDbTimer = (): CaseLawSearchDbTimer => {
  const msByRead = new Map<CaseLawSearchDbRead, number>([
    ["alternates", 0],
    ["candidates", 0],
    ["courtWeights", 0],
    ["identity", 0],
    ["page", 0],
    ["servingGeneration", 0],
    ["sourceRegistry", 0],
  ]);
  let reads = 0;
  const running = new Set<{ read: CaseLawSearchDbRead; startedAt: number }>();

  const record = (read: CaseLawSearchDbRead, ms: number): void => {
    msByRead.set(read, (msByRead.get(read) ?? 0) + ms);
    reads += 1;
  };

  return {
    record,
    time: async (read, run) => {
      const entry = { read, startedAt: performance.now() };
      running.add(entry);
      // Left in `running` when `run` rejects: a read the request gave up on
      // is exactly what a record of an unfinished request has to name.
      const rows = await run();
      running.delete(entry);
      record(read, performance.now() - entry.startedAt);
      return rows;
    },
    timing: () => ({
      reads,
      msByRead: {
        alternates: msByRead.get("alternates") ?? 0,
        candidates: msByRead.get("candidates") ?? 0,
        courtWeights: msByRead.get("courtWeights") ?? 0,
        identity: msByRead.get("identity") ?? 0,
        page: msByRead.get("page") ?? 0,
        servingGeneration: msByRead.get("servingGeneration") ?? 0,
        sourceRegistry: msByRead.get("sourceRegistry") ?? 0,
      },
    }),
    unfinished: () =>
      [...running].map(({ read, startedAt }) => ({
        read,
        ms: performance.now() - startedAt,
      })),
  };
};

/** Whole milliseconds per read, as a record logs them. */
const roundedDbTiming = ({
  reads,
  msByRead,
}: CaseLawSearchDbTiming): CaseLawSearchDbTiming => ({
  reads,
  msByRead: {
    alternates: Math.round(msByRead.alternates),
    candidates: Math.round(msByRead.candidates),
    courtWeights: Math.round(msByRead.courtWeights),
    identity: Math.round(msByRead.identity),
    page: Math.round(msByRead.page),
    servingGeneration: Math.round(msByRead.servingGeneration),
    sourceRegistry: Math.round(msByRead.sourceRegistry),
  },
});

/**
 * Flat, one attribute per read, and the total is what those attributes add
 * up to: a breakdown that does not reconcile with its total is worse than
 * no breakdown.
 */
const dbAttributes = (db: CaseLawSearchDbTiming): LoggerAttributes => {
  const rounded = roundedDbTiming(db);
  const msByAttribute = new Map<string, number>();
  let dbMs = 0;
  for (const read of Object.values(CASE_LAW_SEARCH_DB_READ)) {
    const ms = rounded.msByRead[read];
    msByAttribute.set(DB_READ_ATTRIBUTE[read], ms);
    dbMs += ms;
  }
  return { dbReads: db.reads, dbMs, ...Object.fromEntries(msByAttribute) };
};

/** What a run settled with, without rejecting. */
const settle = async <TAnswer>(
  running: Promise<TAnswer>,
): Promise<SearchCallSettlement<TAnswer>> => {
  const settled = await Result.tryPromise({
    try: async () => await running,
    catch: (cause) => cause,
  });
  return Result.isOk(settled)
    ? { type: "answered", answer: settled.value }
    : { type: "thrown", error: settled.error };
};

/**
 * The stages a search spends its time in, each bracketed where it runs on the
 * critical path, so a record can say where the time went and how much went
 * nowhere it names (`unattributedMs`). Stages never overlap one another; the
 * arms of a concurrent stage (`facetMs`, `alternatesMs`, `pageWordsMs`,
 * `countsMs`, `topUpMs`) and the engine queue (`admissionQueuedMs`, and
 * `admissionWaitSumMs` over every read) are reported beside them, never
 * added.
 */
export const CASE_LAW_SEARCH_STAGE = {
  /** The filters' country-scope probe, before the search starts. */
  filterScope: "filterScope",
  /** Which generation serves, read once before the search starts. */
  servingTarget: "servingTarget",
  /** The decisions citing a provision filter, read before the search starts. */
  provisionScope: "provisionScope",
  courtWeights: "courtWeights",
  /** The decisions an identifier names, and their rows. */
  identity: "identity",
  /** The engine queries built from the entry, the any-word one included. */
  resolve: "resolve",
  /**
   * The page read and the facet read together: the critical path through the
   * two, never their sum. It covers the candidate rehydration the scan
   * interleaves between its rounds.
   */
  scanAndFacets: "scanAndFacets",
  pageRows: "pageRows",
  /**
   * The page's language alternates and which of the entry's words each hit
   * holds, read beside each other: the slower of the two. An identifier's
   * page reads only its alternates here.
   */
  pageDetails: "pageDetails",
  /** The partial-match top-up and the per-word decision counts, together. */
  postScan: "postScan",
} as const;

type CaseLawSearchStage =
  (typeof CASE_LAW_SEARCH_STAGE)[keyof typeof CASE_LAW_SEARCH_STAGE];

/** Total over the stages, so a stage added without an attribute does not compile. */
const STAGE_ATTRIBUTE = {
  filterScope: "filterScopeMs",
  servingTarget: "servingTargetMs",
  provisionScope: "provisionScopeMs",
  courtWeights: "courtWeightsMs",
  identity: "identityMs",
  resolve: "resolveMs",
  scanAndFacets: "scanAndFacetsMs",
  pageRows: "pageRowsMs",
  pageDetails: "pageDetailsMs",
  postScan: "postScanMs",
} as const satisfies Record<CaseLawSearchStage, string>;

type CaseLawSearchStageTiming = Record<CaseLawSearchStage, number>;

const emptyStageTiming = (): CaseLawSearchStageTiming => ({
  filterScope: 0,
  servingTarget: 0,
  provisionScope: 0,
  courtWeights: 0,
  identity: 0,
  resolve: 0,
  scanAndFacets: 0,
  pageRows: 0,
  pageDetails: 0,
  postScan: 0,
});

export type CaseLawSearchStageTimer = {
  /** Brackets one stage; a stage run more than once accumulates. */
  time: <TResult>(
    stage: CaseLawSearchStage,
    run: () => Promise<TResult>,
  ) => Promise<TResult>;
  /**
   * Opens a stage around a call that must stay direct (a lint rule keeps
   * some reads out of thunks); the returned function closes it.
   */
  begin: (stage: CaseLawSearchStage) => () => void;
  /** The stage open now, or `unstaged` between stages. */
  current: () => CaseLawSearchStage | "unstaged";
  timing: () => CaseLawSearchStageTiming;
};

const createCaseLawSearchStageTimer = (): CaseLawSearchStageTimer => {
  const msByStage = emptyStageTiming();
  let open: CaseLawSearchStage | "unstaged" = "unstaged";
  const begin = (stage: CaseLawSearchStage) => {
    const startedAt = performance.now();
    open = stage;
    return () => {
      msByStage[stage] += performance.now() - startedAt;
      open = "unstaged";
    };
  };
  return {
    time: async (stage, run) => {
      const end = begin(stage);
      const running = run();
      await settle(running);
      end();
      // Rejects with the original failure.
      return await running;
    },
    begin,
    current: () => open,
    timing: () => ({ ...msByStage }),
  };
};

/** The stage timer of the search the current code runs in, if any. */
const searchStageStore = contextStore<CaseLawSearchStageTimer>(
  "case-law.search-stage",
);

/**
 * Which stage the search the current code runs in is in: a stage, `unstaged`
 * between its stages, or undefined outside any search. A read or an engine
 * call a search makes `unstaged` is time its record cannot name.
 */
export const caseLawSearchStageInContext = ():
  CaseLawSearchStage | "unstaged" | undefined =>
  searchStageStore.getStore()?.current();

/** The arms of the concurrent stages, each read's own time. */
type CaseLawSearchArms = {
  alternatesMs: number;
  pageWordsMs: number;
  countsMs: number;
  topUpMs: number;
};

const emptyArms = (): CaseLawSearchArms => ({
  alternatesMs: 0,
  pageWordsMs: 0,
  countsMs: 0,
  topUpMs: 0,
});

/** The arms, in the order a record lists them. */
const CASE_LAW_SEARCH_ARMS = [
  "alternatesMs",
  "pageWordsMs",
  "countsMs",
  "topUpMs",
] as const satisfies readonly (keyof CaseLawSearchArms)[];

/**
 * One arm of a concurrent stage: its own time, from `startedAt` (by default
 * now) until it settles, answered or refused, handed to `record` once.
 */
export const timeArm = async <TValue>(
  running: Promise<TValue>,
  record: (ms: number) => void,
  startedAt = performance.now(),
): Promise<TValue> => {
  try {
    return await running;
  } finally {
    record(performance.now() - startedAt);
  }
};

/**
 * Two reads beside each other, answered once both have settled and in the
 * order they would have failed one after the other: the first one's failure,
 * else the second one's, else both values. The second is started at once,
 * with a signal that aborts when the first fails: its answer would be
 * discarded, so it stops rather than run to its end. Neither is left running
 * when the answer is given.
 */
export const awaitBesideInOrder = async <TFirst, TSecond>(
  first: Promise<TFirst>,
  startSecond: (stopped: AbortSignal) => Promise<TSecond>,
): Promise<[TFirst, TSecond]> => {
  const stop = new AbortController();
  const stopOnFailure = Promise.allSettled([first]).then(([settlement]) => {
    if (settlement.status === "rejected") {
      stop.abort(settlement.reason);
    }
    return undefined;
  });
  const second = startSecond(stop.signal);
  await Promise.allSettled([first, second, stopOnFailure]);
  // Both have settled: read in order, they answer the first one's failure
  // before the second one's, as one after the other would.
  return [await first, await second];
};

/**
 * The time a phrasing record accounts for, as it logs it: every stage, the
 * concurrent phase, what overlaps them, and the remainder no stage names.
 */
type CaseLawSearchTimeAccount = {
  stages: CaseLawSearchStageTiming;
  arms: CaseLawSearchArms;
  /**
   * Wall-clock time at least one of the search's engine reads was queued for
   * a slot: reads waiting together count once.
   */
  admissionQueuedMs: number;
  /**
   * Every read's own wait for a slot, added up: reads waiting together each
   * count, so this exceeds the time the search spent queued whenever they
   * overlap. A measure of queue pressure, not of waiting.
   */
  admissionWaitSumMs: number;
  unattributedMs: number;
};

/** One engine read's wait for a slot: when it ended and how long it lasted. */
type AdmissionWait = { endedAtMs: number; waitedMs: number };

/**
 * How long at least one of `waits` was under way: the length of their union,
 * so waits that overlap count once and waits one after another add up.
 */
export const admissionQueuedMs = (waits: readonly AdmissionWait[]): number => {
  const spans = waits
    .filter(({ waitedMs }) => waitedMs > 0)
    .map(({ endedAtMs, waitedMs }) => ({
      start: endedAtMs - waitedMs,
      end: endedAtMs,
    }))
    .toSorted((left, right) => left.start - right.start);
  let queued = 0;
  let coveredUntil = Number.NEGATIVE_INFINITY;
  for (const { start, end } of spans) {
    const from = Math.max(start, coveredUntil);
    if (end > from) {
      queued += end - from;
    }
    coveredUntil = Math.max(coveredUntil, end);
  }
  return queued;
};

const timeAccount = ({
  stages,
  arms,
  admissionWaits,
  totalMs,
}: {
  stages: CaseLawSearchStageTiming;
  arms: CaseLawSearchArms;
  admissionWaits: readonly AdmissionWait[];
  totalMs: number;
}): CaseLawSearchTimeAccount => {
  const rounded = emptyStageTiming();
  let attributed = 0;
  // From the rounded numbers, so the stages and the remainder a record
  // carries add up to the total it carries, to the millisecond.
  for (const stage of Object.values(CASE_LAW_SEARCH_STAGE)) {
    rounded[stage] = Math.round(stages[stage]);
    attributed += rounded[stage];
  }
  return {
    stages: rounded,
    arms: {
      alternatesMs: Math.round(arms.alternatesMs),
      pageWordsMs: Math.round(arms.pageWordsMs),
      countsMs: Math.round(arms.countsMs),
      topUpMs: Math.round(arms.topUpMs),
    },
    admissionQueuedMs: Math.round(admissionQueuedMs(admissionWaits)),
    admissionWaitSumMs: Math.round(
      admissionWaits.reduce((sum, { waitedMs }) => sum + waitedMs, 0),
    ),
    unattributedMs: Math.round(totalMs) - attributed,
  };
};

/** Total over the kinds, so a kind added without an attribute prefix does not compile. */
const ENGINE_ATTRIBUTE_PREFIX = {
  scan: "scan",
  highlight: "highlight",
  facets: "facets",
  pageWords: "pageWords",
  counts: "counts",
  coverage: "coverage",
  other: "other",
} as const satisfies Record<CorpusEngineRequestKind, string>;

/**
 * Per kind of engine request: how many the engine answered, the time it
 * reports spending on them (sum and largest), the hits they matched and the
 * splits they searched (sum and largest). Every kind is present, at zero when
 * the search made none of it. Beside the stages, never added to them: the
 * engine's time is part of the wall time of the stage that waited on it,
 * along with the queue wait and the network.
 */
const engineAttributes = (tally: CorpusEngineTally): LoggerAttributes => {
  const values = new Map<string, number>();
  for (const kind of Object.values(CORPUS_ENGINE_REQUEST_KIND)) {
    const prefix = ENGINE_ATTRIBUTE_PREFIX[kind];
    const counted = tally[kind];
    values.set(`${prefix}EngineRequests`, counted.requests);
    values.set(`${prefix}EngineMs`, Math.round(counted.engineMs));
    values.set(`${prefix}EngineMaxMs`, Math.round(counted.maxEngineMs));
    values.set(`${prefix}EngineHits`, counted.hits);
    values.set(`${prefix}EngineMaxHits`, counted.maxHits);
    values.set(`${prefix}EngineSplits`, counted.splits);
    values.set(`${prefix}EngineMaxSplits`, counted.maxSplits);
  }
  return Object.fromEntries(values);
};

/** A search's engine requests, per kind. */
type EngineRequestsByKind = Record<CorpusEngineRequestKind, number>;

const engineRequestsByKind = (
  tally: CorpusEngineTally,
): EngineRequestsByKind => ({
  scan: tally.scan.requests,
  highlight: tally.highlight.requests,
  facets: tally.facets.requests,
  pageWords: tally.pageWords.requests,
  counts: tally.counts.requests,
  coverage: tally.coverage.requests,
  other: tally.other.requests,
});

/** The per-kind request counts, under the names `engineAttributes` gives them. */
const engineRequestAttributes = (
  requests: EngineRequestsByKind,
): LoggerAttributes =>
  Object.fromEntries(
    Object.values(CORPUS_ENGINE_REQUEST_KIND).map((kind) => [
      `${ENGINE_ATTRIBUTE_PREFIX[kind]}EngineRequests`,
      requests[kind],
    ]),
  );

const timeAttributes = (
  account: CaseLawSearchTimeAccount,
): LoggerAttributes => {
  const msByAttribute = new Map<string, number>();
  for (const stage of Object.values(CASE_LAW_SEARCH_STAGE)) {
    msByAttribute.set(STAGE_ATTRIBUTE[stage], account.stages[stage]);
  }
  return {
    ...Object.fromEntries(msByAttribute),
    ...account.arms,
    admissionQueuedMs: account.admissionQueuedMs,
    admissionWaitSumMs: account.admissionWaitSumMs,
    unattributedMs: account.unattributedMs,
  };
};

const emptyTimeAccount = (): CaseLawSearchTimeAccount => ({
  stages: emptyStageTiming(),
  arms: emptyArms(),
  admissionQueuedMs: 0,
  admissionWaitSumMs: 0,
  unattributedMs: 0,
});

/**
 * The work one phrasing's record reports, as it logs it: a call's record
 * sums exactly these numbers, so the two reconcile.
 */
type CaseLawSearchPhrasingWork = {
  engineRequests: number;
  engineRequestsByKind: EngineRequestsByKind;
  rounds: number;
  highlightRounds: number;
  passagesScanned: number;
  candidatesHydrated: number;
  candidatesShared: number;
  termCountsShared: number;
  candidatesRanked: number;
  candidatesProbed: number;
  pageRowsRead: number;
  db: CaseLawSearchDbTiming;
  time: CaseLawSearchTimeAccount;
};

const emptyPhrasingWork = (): CaseLawSearchPhrasingWork => ({
  engineRequests: 0,
  engineRequestsByKind: engineRequestsByKind(emptyCorpusEngineTally()),
  rounds: 0,
  highlightRounds: 0,
  passagesScanned: 0,
  candidatesHydrated: 0,
  candidatesShared: 0,
  termCountsShared: 0,
  candidatesRanked: 0,
  candidatesProbed: 0,
  pageRowsRead: 0,
  db: {
    reads: 0,
    msByRead: {
      alternates: 0,
      candidates: 0,
      courtWeights: 0,
      identity: 0,
      page: 0,
      servingGeneration: 0,
      sourceRegistry: 0,
    },
  },
  time: emptyTimeAccount(),
});

/**
 * What a call runs concurrently: the phrasings of one query in one country
 * (`search_case_law`, the HTTP search), or one query in every country it
 * covers (the OpenAI-compatible `search`), each country a phrasing record.
 */
export const SEARCH_CALL_KIND = {
  phrasings: "phrasings",
  countries: "countries",
} as const;

type SearchCallKind = (typeof SEARCH_CALL_KIND)[keyof typeof SEARCH_CALL_KIND];

/**
 * A phrasing record as its call keeps it, whole, so the call's record says
 * where its slowest search spent its time without a join. An incomplete
 * record names the phase it stopped in; that open stage's time is in its
 * remainder.
 */
type PhrasingRecordSummary = {
  country: string | undefined;
  totalMs: number;
  engineRequests: number;
  partialPass: boolean;
  ending:
    | { type: "completed" }
    | { type: "failed" | "timed_out"; phase: CaseLawSearchPhase };
  time: CaseLawSearchTimeAccount;
};

/** What a phrasing record adds to its call beside the summed work. */
type PhrasingRecordFacts = Omit<
  PhrasingRecordSummary,
  "engineRequests" | "time"
>;

/**
 * Where the slowest phrasing's answer came from: its own search wrote a
 * record, a kept answer served it (no record of its own), or it
 * wrote none (it failed before its search began).
 */
const SLOWEST_PHRASING_SOURCE = {
  recorded: "recorded",
  coalesced: "coalesced",
  untraced: "untraced",
} as const;

/**
 * One search call as its caller made it: an MCP tool call runs a search per
 * phrasing, and each phrasing writes its own record, so only the call can
 * say how long the caller waited and what the whole answer cost.
 */
type CaseLawSearchCall = {
  /** Shared by the call's record and every phrasing record inside it. */
  readonly callId: string;
  readonly kind: SearchCallKind;
  /** How many phrasings the call asked for. */
  readonly phrasingCount: number;
  readonly startedAt: number;
  /**
   * How long the call waited for its caller's fleet-wide read slot before it
   * started, when the run that holds the slot said so.
   */
  readonly callerSlotWaitMs: number | undefined;
  /** Phrasing records in which the partial-match top-up ran. */
  partialPassPhrasings: number;
  /**
   * The longest record each phrasing wrote, by the phrasing's index;
   * `undefined` keys a record written outside a timed phrasing.
   */
  readonly recordByPhrasing: Map<number | undefined, PhrasingRecordSummary>;
  /** Phrasings a kept answer served. */
  readonly coalescedIndexes: Set<number>;
  /** The country each phrasing of a `countries` call searched. */
  readonly countryByPhrasing: Map<number, string>;
  /** The phrasing behind `slowestPhrasingMs`. */
  slowestPhrasingIndex: number | null;
  /** The statute arm of a `countries` call: its jurisdictions and the slowest. */
  statutes: {
    jurisdictions: number;
    slowestMs: number;
    slowestCountry: string;
    /** The longest any one jurisdiction's reads waited for engine slots. */
    admissionWaitMaxMs: number;
    firstStartedAt: number;
    lastSettledAt: number;
  } | null;
  /** Phrasing records written inside the call, completed or not. */
  phrasingRecords: number;
  /**
   * Phrasings whose own search never ran, so they write no record: a kept
   * answer served them, or they had left or run out of time before it.
   */
  coalescedPhrasings: number;
  firstPhrasingStartedAt: number | null;
  lastPhrasingSettledAt: number | null;
  /** From the call's start to the first phrasing that answered a page. */
  firstResultMs: number | null;
  slowestPhrasingMs: number | null;
  /**
   * Every engine read's wait for a slot across the call's phrasings, so the
   * call's queued time counts phrasings that waited together once.
   */
  readonly admissionWaits: AdmissionWait[];
  readonly work: CaseLawSearchPhrasingWork;
};

const searchCallStore = contextStore<CaseLawSearchCall>("case-law.search-call");
const searchPhrasingStore = contextStore<number>("case-law.search-phrasing");

/**
 * The index of the phrasing the current code runs in, if any: which of a
 * call's concurrent searches a read belongs to.
 */
export const caseLawSearchPhrasingInContext = (): number | undefined =>
  searchPhrasingStore.getStore();

/**
 * How many phrasings the search call the current code runs in asked for, or
 * undefined outside any call. Fixed when the call starts, so every phrasing
 * of the call reads the same number.
 */
export const caseLawSearchCallPhrasings = (): number | undefined => {
  const call = searchCallStore.getStore();
  // A country of a `countries` call is not a phrasing of one query.
  return call?.kind === SEARCH_CALL_KIND.phrasings
    ? call.phrasingCount
    : undefined;
};

/**
 * The wait for the caller's fleet-wide read slot, set by the run that holds
 * the slot around the work it admits; a call started inside reports it.
 */
const callerSlotWaitStore = contextStore<number>(
  "case-law.search-caller-slot-wait",
);

export const runWithSearchCallerSlotWait = async <TValue>(
  waitedMs: number,
  run: () => Promise<TValue>,
): Promise<TValue> => await callerSlotWaitStore.run(waitedMs, run);

/**
 * One statute jurisdiction of a `countries` call, searched beside its case-law
 * countries: its time joins the call's record. Outside a call it is dropped.
 */
export const recordSearchCallStatute = ({
  country,
  startedAt,
  settledAt,
  admissionWaitMs,
}: {
  country: string;
  /** `performance.now()` when its search started and when it settled. */
  startedAt: number;
  settledAt: number;
  /** How long its reads waited for engine slots, summed. */
  admissionWaitMs: number;
}): void => {
  const call = searchCallStore.getStore();
  if (call === undefined) {
    return;
  }
  const ms = settledAt - startedAt;
  const statutes = call.statutes ?? {
    jurisdictions: 0,
    slowestMs: -1,
    slowestCountry: country,
    admissionWaitMaxMs: 0,
    firstStartedAt: startedAt,
    lastSettledAt: settledAt,
  };
  statutes.jurisdictions += 1;
  statutes.admissionWaitMaxMs = Math.max(
    statutes.admissionWaitMaxMs,
    admissionWaitMs,
  );
  statutes.firstStartedAt = Math.min(statutes.firstStartedAt, startedAt);
  statutes.lastSettledAt = Math.max(statutes.lastSettledAt, settledAt);
  if (ms > statutes.slowestMs) {
    statutes.slowestMs = ms;
    statutes.slowestCountry = country;
  }
  call.statutes = statutes;
};

/** Which call and phrasing a phrasing record belongs to, when it has one. */
const phrasingIdentity = (): LoggerAttributes => {
  const call = searchCallStore.getStore();
  const phrasingIndex = searchPhrasingStore.getStore();
  return call === undefined
    ? {}
    : {
        callId: call.callId,
        ...(phrasingIndex === undefined ? {} : { phrasingIndex }),
      };
};

/**
 * Adds a phrasing's work to the call it ran in. A search outside any call
 * (the search palette's) adds nothing. A phrasing that outlives its call,
 * one the call's deadline stopped waiting for, writes its own record after
 * the call's, so the call does not count it.
 */
const addPhrasingWorkToCall = (
  work: CaseLawSearchPhrasingWork,
  facts: PhrasingRecordFacts,
): void => {
  const call = searchCallStore.getStore();
  if (call === undefined) {
    return;
  }
  const sum = call.work;
  call.phrasingRecords += 1;
  if (facts.partialPass) {
    call.partialPassPhrasings += 1;
  }
  const index = searchPhrasingStore.getStore();
  const kept = call.recordByPhrasing.get(index);
  if (kept === undefined || facts.totalMs > kept.totalMs) {
    call.recordByPhrasing.set(index, {
      ...facts,
      engineRequests: work.engineRequests,
      time: work.time,
    });
  }
  sum.engineRequests += work.engineRequests;
  for (const kind of Object.values(CORPUS_ENGINE_REQUEST_KIND)) {
    sum.engineRequestsByKind[kind] += work.engineRequestsByKind[kind];
  }
  sum.rounds += work.rounds;
  sum.highlightRounds += work.highlightRounds;
  sum.passagesScanned += work.passagesScanned;
  sum.candidatesHydrated += work.candidatesHydrated;
  sum.candidatesShared += work.candidatesShared;
  sum.termCountsShared += work.termCountsShared;
  sum.candidatesRanked += work.candidatesRanked;
  sum.candidatesProbed += work.candidatesProbed;
  sum.pageRowsRead += work.pageRowsRead;
  sum.db.reads += work.db.reads;
  for (const read of Object.values(CASE_LAW_SEARCH_DB_READ)) {
    sum.db.msByRead[read] += work.db.msByRead[read];
  }
  for (const stage of Object.values(CASE_LAW_SEARCH_STAGE)) {
    sum.time.stages[stage] += work.time.stages[stage];
  }
  for (const arm of CASE_LAW_SEARCH_ARMS) {
    sum.time.arms[arm] += work.time.arms[arm];
  }
  sum.time.admissionQueuedMs = Math.round(
    admissionQueuedMs(call.admissionWaits),
  );
  sum.time.admissionWaitSumMs += work.time.admissionWaitSumMs;
  sum.time.unattributedMs += work.time.unattributedMs;
};

const noteCoalescedCaseLawSearchPhrasing = (): void => {
  const call = searchCallStore.getStore();
  if (call === undefined) {
    return;
  }
  call.coalescedPhrasings += 1;
  const index = searchPhrasingStore.getStore();
  if (index !== undefined) {
    call.coalescedIndexes.add(index);
  }
};

/**
 * Runs a phrasing's search through the kept answers: `search` hands them the
 * phrasing's own `run`. A phrasing whose own run never started ran nothing
 * and writes no record, whether a kept answer served it or its time had run
 * out; the call counts it.
 */
export const searchCoalescedCaseLawPhrasing = async <TAnswer>(
  search: (run: () => Promise<TAnswer>) => Promise<TAnswer>,
  run: () => Promise<TAnswer>,
): Promise<TAnswer> => {
  // Set by the phrasing's own run, which a kept answer makes unnecessary.
  const own = { ran: false };
  const running = search(async () => {
    own.ran = true;
    return await run();
  });
  await settle(running);
  if (!own.ran) {
    noteCoalescedCaseLawSearchPhrasing();
  }
  // Rejects with the original failure.
  return await running;
};

/**
 * Where a search has got to. The completed record is written once at the end
 * of a search that has an answer, so a search that runs out of time writes
 * nothing and the slowest requests are absent from the data. This is what is
 * known about one at any moment, written if it never completes.
 */
/**
 * Where a search's ranked term counts started: at the plan, beside the scan
 * (a call of one phrasing with room in the engine queue), after the page, or
 * not at all (no ranked counts were due). Counted in production to see how
 * often the early path runs.
 */
export const RANKED_COUNTS_START = {
  plan: "plan",
  afterPage: "after_page",
  none: "none",
} as const;
export type RankedCountsStart =
  (typeof RANKED_COUNTS_START)[keyof typeof RANKED_COUNTS_START];

type CaseLawSearchPhase =
  | "filter_scope"
  | "serving_target"
  | "provision_scope"
  | "identity"
  | "query_resolve"
  | "scan_and_facets"
  | "page_rows"
  | "alternates"
  | "page_details"
  | "partial_top_up";

export type CaseLawSearchTrace = {
  /** When the handler started, so reads before the search are inside it. */
  readonly startedAt: number;
  readonly dbTimer: CaseLawSearchDbTimer;
  readonly stages: CaseLawSearchStageTimer;
  readonly country: string | undefined;
  phase: CaseLawSearchPhase;
  queryClass: DecisionQueryClass | null;
  /** Calls the corpus index was sent, counted when each one is issued. */
  engineRequests: number;
  /** Each corpus read's wait for an engine slot, as it ended. */
  readonly admissionWaits: AdmissionWait[];
  /** What the engine reported about each request it answered, per kind. */
  readonly engine: CorpusEngineTally;
  /** Zero until the facet read settles. */
  facetMs: number;
  readonly arms: CaseLawSearchArms;
  rankedCountsStart: RankedCountsStart;
  /** Ranked count reads that entered an idle slot before they were due. */
  rankedCountsEarlyReads: number;
  /** The partial-match top-up was due and started (`topUpMs` is its time). */
  partialPass: boolean;
  scanSettled: boolean;
  /** Set once the completed record is written; nothing further is owed. */
  reported: boolean;
};

/** The time account of a trace, as its records report it. */
export const caseLawSearchTimeAccount = (
  trace: CaseLawSearchTrace,
  totalMs: number,
): CaseLawSearchTimeAccount =>
  timeAccount({
    stages: trace.stages.timing(),
    arms: trace.arms,
    admissionWaits: trace.admissionWaits,
    totalMs,
  });

/**
 * Opens the stage a page's language alternates and its words are read in,
 * beside each other: the alternates read is started by the caller after this
 * (it stays a direct call there), and `read` awaits both. The stage is the
 * slower of the two; each read's own time, counted from the stage's start, is
 * its arm, and the alternates' is a database read as well. A failure is the
 * alternates' before the words', and a failed alternates read stops the words
 * read through its signal. The stage closes however the reads end.
 */
export const beginPageDetails = (trace: CaseLawSearchTrace) => {
  trace.phase = "page_details";
  const end = trace.stages.begin(CASE_LAW_SEARCH_STAGE.pageDetails);
  const startedAt = performance.now();
  return {
    read: async <TAlternates, TWords>(
      alternates: Promise<TAlternates>,
      startPageWords: (stopped: AbortSignal) => Promise<TWords>,
    ): Promise<[TAlternates, TWords]> => {
      try {
        return await awaitBesideInOrder(
          timeArm(
            alternates,
            (ms) => {
              trace.arms.alternatesMs = ms;
              trace.dbTimer.record(CASE_LAW_SEARCH_DB_READ.alternates, ms);
            },
            startedAt,
          ),
          async (stopped) =>
            await timeArm(
              startPageWords(stopped),
              (ms) => {
                trace.arms.pageWordsMs = ms;
              },
              startedAt,
            ),
        );
      } finally {
        end();
      }
    },
  };
};

const reportCaseLawSearchIncomplete = (
  trace: CaseLawSearchTrace,
  outcome: "failed" | "timed_out",
): void => {
  const unfinished = trace.dbTimer.unfinished();
  const remainingBudgetMs = remainingRequestBudgetMs();
  const db = trace.dbTimer.timing();
  const totalMs = performance.now() - trace.startedAt;
  // The stage the search was in when it stopped is open, so its time is
  // part of `unattributedMs` here; `phase` names it.
  const time = caseLawSearchTimeAccount(trace, totalMs);
  addPhrasingWorkToCall(
    {
      ...emptyPhrasingWork(),
      engineRequests: trace.engineRequests,
      engineRequestsByKind: engineRequestsByKind(trace.engine),
      db: roundedDbTiming(db),
      time,
    },
    {
      totalMs: Math.round(totalMs),
      country: trace.country,
      partialPass: trace.partialPass,
      ending: { type: outcome, phase: trace.phase },
    },
  );
  logger.warn("case_law.search.incomplete", {
    ...phrasingIdentity(),
    outcome,
    phase: trace.phase,
    partialPass: trace.partialPass,
    ...(trace.queryClass === null ? {} : { queryClass: trace.queryClass }),
    ...(trace.country === undefined ? {} : { country: trace.country }),
    ...dbAttributes(db),
    dbUnfinishedReads: unfinished.map(({ read }) => read).join(","),
    dbUnfinishedMs: Math.round(maxOf([0, ...unfinished.map(({ ms }) => ms)])),
    engineRequests: trace.engineRequests,
    scanSettled: trace.scanSettled,
    facetMs: Math.round(trace.facetMs),
    rankedCountsStart: trace.rankedCountsStart,
    rankedCountsEarlyReads: trace.rankedCountsEarlyReads,
    ...timeAttributes(time),
    ...engineAttributes(trace.engine),
    totalMs: Math.round(totalMs),
    ...(remainingBudgetMs === undefined
      ? {}
      : { remainingBudgetMs: Math.round(remainingBudgetMs) }),
  });
};

/**
 * Times a read the handler makes before its search, under `phase` while it
 * runs. One that throws writes the phrasing's incomplete record, as a search
 * that throws does; nothing else would.
 */
export const timeCaseLawSearchRead = async <TResult>(
  trace: CaseLawSearchTrace,
  { stage, phase }: { stage: CaseLawSearchStage; phase: CaseLawSearchPhase },
  read: () => Promise<TResult>,
): Promise<TResult> => {
  const before = trace.phase;
  trace.phase = phase;
  const running = trace.stages.time(stage, read);
  const settled = await settle(running);
  if (settled.type === "thrown") {
    if (!trace.reported) {
      reportCaseLawSearchIncomplete(trace, "failed");
      trace.reported = true;
    }
  } else {
    trace.phase = before;
  }
  // Rejects with the original failure.
  return await running;
};

type RunTracedCaseLawSearchOptions<TAnswer> = {
  country: string | undefined;
  observer: RegistryRequestObservation;
  /** A trace the handler opened before the search, to continue. */
  trace?: CaseLawSearchTrace;
  run: (
    trace: CaseLawSearchTrace,
    observer: RegistryRequestObservation,
  ) => Promise<TAnswer>;
};

export const createCaseLawSearchTrace = (
  country: string | undefined,
): CaseLawSearchTrace => ({
  startedAt: performance.now(),
  dbTimer: createCaseLawSearchDbTimer(),
  stages: createCaseLawSearchStageTimer(),
  country,
  phase: "serving_target",
  queryClass: null,
  engineRequests: 0,
  admissionWaits: [],
  engine: emptyCorpusEngineTally(),
  facetMs: 0,
  arms: emptyArms(),
  rankedCountsStart: RANKED_COUNTS_START.none,
  rankedCountsEarlyReads: 0,
  partialPass: false,
  scanSettled: false,
  reported: false,
});

/**
 * Runs a search and writes `case_law.search.incomplete` for one that rejects
 * or answers with its time budget spent. A refusal at the boundary is an
 * answer, and searched nothing to report.
 */
export const runTracedCaseLawSearch = async <TAnswer>({
  country,
  observer,
  trace = createCaseLawSearchTrace(country),
  run,
}: RunTracedCaseLawSearchOptions<TAnswer>): Promise<TAnswer> => {
  // The corpus client contains whatever these throw, through `onError`.
  const counted: RegistryRequestObservation = {
    onRequest: () => {
      trace.engineRequests += 1;
      if (observer !== "unobserved") {
        observer.onRequest();
      }
    },
    onError: (cause) => {
      if (observer !== "unobserved") {
        observer.onError(cause);
      }
    },
  };
  let settled = false;
  try {
    const answer = await runWithCorpusAdmissionWaitSink(
      // Reported as each wait ends, so its end is now.
      (waitedMs) => {
        const wait = { endedAtMs: performance.now(), waitedMs };
        trace.admissionWaits.push(wait);
        searchCallStore.getStore()?.admissionWaits.push(wait);
      },
      async () =>
        await runWithCorpusEngineTally(
          trace.engine,
          async () =>
            await searchStageStore.run(
              trace.stages,
              async () => await run(trace, counted),
            ),
        ),
    );
    settled = true;
    if (publicReadTimeoutError(answer) !== null && !trace.reported) {
      reportCaseLawSearchIncomplete(trace, "timed_out");
    }
    return answer;
  } finally {
    if (!settled && !trace.reported) {
      reportCaseLawSearchIncomplete(trace, "failed");
    }
  }
};

type CaseLawSearchCompletedEvent = {
  hitDispositions: CorpusHitDispositionCounts;
  /** Candidate rows read for blending, including ones the filters dropped. */
  candidatesHydrated: number;
  /**
   * Of those, the candidates whose servable copy another phrasing of the same
   * call read: answered without a probe of this search's own.
   */
  candidatesShared: number;
  /**
   * Term decision counts another phrasing of the same call read: the same
   * query under the same filters, answered without a read of this search's
   * own.
   */
  termCountsShared: number;
  /** Candidates the scan offered for ranking, probed or not. */
  candidatesRanked: number;
  /**
   * Candidates whose servability the search learned, by its own read or a
   * sibling's. Ranking lazily probes only as many as the page needs, so
   * `excluded / candidatesProbed` is the share refused among those probed.
   */
  candidatesProbed: number;
  country: string | undefined;
  /** This request's Postgres reads, per read. The total is their sum. */
  db: CaseLawSearchDbTiming;
  /** The partial-match top-up ran; its time is `time.arms.topUpMs`. */
  partialPass: boolean;
  /** The scan stopped because no unseen candidate could out-blend the page. */
  earlyStopped: boolean;
  /**
   * Where the facet read's aggregations came from, counted per named
   * aggregation rather than per engine call. All zero when the request read
   * no facets.
   */
  facetCache: CorpusAggregateCacheOutcome;
  /**
   * Wall time of the facet read that runs beside the page read: its engine
   * aggregation plus the source-registry read it fails closed on, which
   * `dbSourceRegistryMs` reports as well. Zero when the request asked for no
   * facets, which a cursor page does.
   */
  facetMs: number;
  hitsReturned: number;
  /**
   * Summed wall time of the engine calls the page read made: the scan's
   * rounds and the page's highlight round, which run in sequence. The facet
   * read runs beside all of them, so `indexMs` and `facetMs` overlap and must
   * never be added; `scanAndFacetsMs` is what the request waited on the two.
   */
  indexMs: number;
  /** Calls the corpus index was sent, the scan's, the facets' and the highlight's. */
  engineRequests: number;
  /** Wide rows read for the page, after ranking decided which ids it holds. */
  pageRowsRead: number;
  passagesScanned: number;
  queryClass: DecisionQueryClass;
  /** The scan stopped at the round cap rather than at its own bound. */
  roundCapHit: boolean;
  /** Engine round trips the scan spent. */
  rounds: number;
  /** Engine round trips spent highlighting the page: one, or none for an empty page. */
  highlightRounds: number;
  /** Where the ranked term counts started (`RANKED_COUNTS_START`). */
  rankedCountsStart: RankedCountsStart;
  /**
   * How many of the ranked count reads ran early: entered an idle engine
   * slot before the counts were due. Zero when they started after the page.
   */
  rankedCountsEarlyReads: number;
  /** Where the request's time went: every stage, and what overlaps them. */
  time: CaseLawSearchTimeAccount;
  /** From the handler's start, so reads before the search are inside it. */
  totalMs: number;
};

/**
 * One record per search that reached the corpus index or the identity path.
 * A request rejected at the boundary (a malformed cursor, an unknown
 * country) searched nothing and reports nothing.
 */
export const reportCaseLawSearchCompleted = ({
  hitDispositions,
  candidatesHydrated,
  candidatesShared,
  candidatesRanked,
  candidatesProbed,
  country,
  db,
  earlyStopped,
  engineRequests,
  facetCache,
  facetMs,
  hitsReturned,
  indexMs,
  pageRowsRead,
  partialPass,
  passagesScanned,
  queryClass,
  roundCapHit,
  rounds,
  highlightRounds,
  rankedCountsEarlyReads,
  rankedCountsStart,
  termCountsShared,
  time,
  totalMs,
}: CaseLawSearchCompletedEvent): void => {
  const engine = corpusEngineTallyInContext() ?? emptyCorpusEngineTally();
  addPhrasingWorkToCall(
    {
      engineRequests,
      engineRequestsByKind: engineRequestsByKind(engine),
      rounds,
      highlightRounds,
      passagesScanned,
      candidatesHydrated,
      candidatesShared,
      termCountsShared,
      candidatesRanked,
      candidatesProbed,
      pageRowsRead,
      db: roundedDbTiming(db),
      time,
    },
    {
      totalMs: Math.round(totalMs),
      country,
      partialPass,
      ending: { type: "completed" },
    },
  );
  logger.info("case_law.search.completed", {
    ...phrasingIdentity(),
    ...hitDispositions,
    queryClass,
    ...(country === undefined ? {} : { country }),
    partialPass,
    engineRequests,
    rounds,
    highlightRounds,
    passagesScanned,
    candidatesHydrated,
    candidatesShared,
    termCountsShared,
    candidatesRanked,
    candidatesProbed,
    pageRowsRead,
    hitsReturned,
    indexMs: Math.round(indexMs),
    facetMs: Math.round(facetMs),
    facetCacheHits: facetCache.hits,
    facetCacheMisses: facetCache.misses,
    rankedCountsStart,
    rankedCountsEarlyReads,
    ...timeAttributes(time),
    ...engineAttributes(engine),
    ...dbAttributes(db),
    totalMs: Math.round(totalMs),
    roundCapHit,
    earlyStopped,
  });
};

/**
 * How a search call ended for its caller. `partial` is a page the call
 * answered while some of its work ran out of time or budget; `timeout` is a
 * call that answered nothing in time; `capacity` is a call the search could
 * not serve for reasons outside the request. `refused` is the caller's
 * mistake, and `failed` anything else, so no call goes unrecorded.
 */
export const SEARCH_CALL_OUTCOME = {
  hit: "hit",
  miss: "miss",
  partial: "partial",
  timeout: "timeout",
  capacity: "capacity",
  refused: "refused",
  failed: "failed",
} as const;

export type SearchCallOutcome =
  (typeof SEARCH_CALL_OUTCOME)[keyof typeof SEARCH_CALL_OUTCOME];

/**
 * How a call that answered a page ended: partial when the page states a
 * stop, else a hit or a miss by what it showed. `outcome` is the page's
 * answered outcome, its reach already read in (`answeredPageOutcome`); a
 * page that states none stated no stop.
 */
export const answeredSearchCallOutcome = ({
  outcome,
  shown,
}: {
  outcome: { readonly type: string } | undefined;
  shown: number;
}): SearchCallOutcome => {
  if (
    outcome !== undefined &&
    outcome.type !== SEARCH_PAGINATION_COMPLETE.type
  ) {
    return SEARCH_CALL_OUTCOME.partial;
  }
  return shown === 0 ? SEARCH_CALL_OUTCOME.miss : SEARCH_CALL_OUTCOME.hit;
};

export const SEARCH_CALL_SURFACE = {
  mcp: "mcp",
  http: "http",
} as const;

type SearchCallSurface =
  (typeof SEARCH_CALL_SURFACE)[keyof typeof SEARCH_CALL_SURFACE];

/** What a call's run settled with, for its caller to grade. */
export type SearchCallSettlement<TAnswer> =
  { type: "answered"; answer: TAnswer } | { type: "thrown"; error: unknown };

/**
 * Times one phrasing of the current call and gives its records the call's id
 * and the phrasing's index: its query's position in the call, which is also
 * its admission lane, so a phrasing an exhausted one precedes keeps its own.
 * `answered` says whether its answer is a page; the first one is the call's
 * first result. `country` is the one a phrasing of a `countries` call
 * searches, so the call names it even when the phrasing writes no record.
 */
export const timeCaseLawSearchPhrasing = async <TAnswer>({
  index,
  country,
  run,
  answered,
}: {
  index: number;
  country?: string | undefined;
  run: () => Promise<TAnswer>;
  answered: (answer: TAnswer) => boolean;
}): Promise<TAnswer> => {
  const call =
    searchCallStore.getStore() ??
    panic("A search phrasing was timed outside its call");
  if (country !== undefined) {
    call.countryByPhrasing.set(index, country);
  }
  const startedAt = performance.now();
  call.firstPhrasingStartedAt ??= startedAt;
  const running = searchPhrasingStore.run(index, run);
  const settled = await settle(running);
  const settledAt = performance.now();
  call.lastPhrasingSettledAt = Math.max(
    call.lastPhrasingSettledAt ?? settledAt,
    settledAt,
  );
  const phrasingMs = settledAt - startedAt;
  if (call.slowestPhrasingMs === null || phrasingMs > call.slowestPhrasingMs) {
    call.slowestPhrasingMs = phrasingMs;
    call.slowestPhrasingIndex = index;
  }
  if (
    call.firstResultMs === null &&
    settled.type === "answered" &&
    answered(settled.answer)
  ) {
    call.firstResultMs = settledAt - call.startedAt;
  }
  // Rejects with the original failure.
  return await running;
};

type ReportCaseLawSearchCallOptions = {
  surface: SearchCallSurface;
  profile: SearchCallProfile;
  /** An admitted country code, never the caller's own text. */
  country: string | undefined;
  outcome: SearchCallOutcome;
  call: CaseLawSearchCall;
};

/**
 * Where a call's own time went, around its searches: before the first one
 * started (reading the call's filters and cursor), from there to the last
 * case-law phrasing's settle, the statute arm's tail past that (a
 * `countries` call), and after (merging and projecting). They add up to
 * `totalMs`, each a difference of the same rounded offsets. A call in which
 * nothing was searched (every source had ended) has only its total.
 */
const callSpanAttributes = (
  call: CaseLawSearchCall,
  endedAt: number,
): LoggerAttributes => {
  const at = (time: number) => Math.round(time - call.startedAt);
  const totalMs = at(endedAt);
  const { statutes } = call;
  const firstStart = Math.min(
    call.firstPhrasingStartedAt ?? Infinity,
    statutes?.firstStartedAt ?? Infinity,
  );
  if (firstStart === Infinity) {
    return { totalMs };
  }
  const first = at(firstStart);
  const caseLawEnd =
    call.lastPhrasingSettledAt === null
      ? first
      : at(call.lastPhrasingSettledAt);
  const last =
    statutes === null
      ? caseLawEnd
      : Math.max(caseLawEnd, at(statutes.lastSettledAt));
  return {
    beforePhrasingsMs: first,
    phrasingSpanMs: caseLawEnd - first,
    ...(statutes === null ? {} : { statuteTailMs: last - caseLawEnd }),
    afterPhrasingsMs: totalMs - last,
    totalMs,
  };
};

/** A kept phrasing record, as the call's `slowest*` attributes. */
const recordAttributes = (record: PhrasingRecordSummary): LoggerAttributes => ({
  ...(record.country === undefined ? {} : { slowestCountry: record.country }),
  slowestOutcome: record.ending.type,
  ...(record.ending.type === "completed"
    ? {}
    : { slowestPhase: record.ending.phase }),
  slowestTotalMs: record.totalMs,
  ...Object.fromEntries(
    Object.entries(timeAttributes(record.time)).map(([name, ms]) => [
      `slowest${name.charAt(0).toUpperCase()}${name.slice(1)}`,
      ms,
    ]),
  ),
  slowestPartialPass: record.partialPass,
  slowestEngineRequests: record.engineRequests,
});

/**
 * The slowest phrasing of a call, the one behind `slowestPhrasingMs`, and
 * where its answer came from. Its own record, whole, when it wrote one: the
 * named stages and the remainder add up to its total, and an incomplete one
 * names the phase it stopped in. A phrasing another search served, or one
 * that failed before its search began, has no record, and the line says so
 * rather than describing another phrasing's.
 */
const slowestAttributes = (call: CaseLawSearchCall): LoggerAttributes => {
  const index = call.slowestPhrasingIndex;
  if (index === null) {
    // No phrasing was timed: the longest record written in the call.
    let longest: PhrasingRecordSummary | undefined;
    for (const record of call.recordByPhrasing.values()) {
      if (longest === undefined || record.totalMs > longest.totalMs) {
        longest = record;
      }
    }
    return longest === undefined
      ? {}
      : {
          slowestPhrasingSource: SLOWEST_PHRASING_SOURCE.recorded,
          ...recordAttributes(longest),
        };
  }
  const record = call.recordByPhrasing.get(index);
  if (record !== undefined) {
    return {
      slowestPhrasingIndex: index,
      slowestPhrasingSource: SLOWEST_PHRASING_SOURCE.recorded,
      ...recordAttributes(record),
    };
  }
  const country = call.countryByPhrasing.get(index);
  return {
    slowestPhrasingIndex: index,
    slowestPhrasingSource: call.coalescedIndexes.has(index)
      ? SLOWEST_PHRASING_SOURCE.coalesced
      : SLOWEST_PHRASING_SOURCE.untraced,
    ...(country === undefined ? {} : { slowestCountry: country }),
  };
};

const statuteAttributes = (
  statutes: CaseLawSearchCall["statutes"],
): LoggerAttributes =>
  statutes === null
    ? {}
    : {
        statuteJurisdictions: statutes.jurisdictions,
        slowestStatuteCountry: statutes.slowestCountry,
        slowestStatuteMs: Math.round(statutes.slowestMs),
        statuteAdmissionWaitMaxMs: Math.round(statutes.admissionWaitMaxMs),
      };

const reportCaseLawSearchCall = ({
  surface,
  profile: { shape, phrasingCount, filterCount, courtFilter },
  country,
  outcome,
  call,
}: ReportCaseLawSearchCallOptions): void => {
  const { work } = call;
  const requestId = getRequestId();
  logger.info("case_law.search_call.completed", {
    callId: call.callId,
    ...(requestId === undefined ? {} : { requestId }),
    surface,
    kind: call.kind,
    shape: `${shape.intent}/${shape.filter}/${shape.phrasings}/${shape.page}`,
    intent: shape.intent,
    filter: shape.filter,
    phrasings: shape.phrasings,
    page: shape.page,
    phrasingCount,
    filterCount,
    courtFilter,
    outcome,
    ...(country === undefined ? {} : { country }),
    phrasingRecords: call.phrasingRecords,
    coalescedPhrasings: call.coalescedPhrasings,
    ...(call.firstResultMs === null
      ? {}
      : { firstResultMs: Math.round(call.firstResultMs) }),
    ...(call.slowestPhrasingMs === null
      ? {}
      : { slowestPhrasingMs: Math.round(call.slowestPhrasingMs) }),
    ...callSpanAttributes(call, performance.now()),
    ...(call.callerSlotWaitMs === undefined
      ? {}
      : { callerSlotWaitMs: Math.round(call.callerSlotWaitMs) }),
    partialPassPhrasings: call.partialPassPhrasings,
    ...slowestAttributes(call),
    ...statuteAttributes(call.statutes),
    engineRequests: work.engineRequests,
    ...engineRequestAttributes(work.engineRequestsByKind),
    rounds: work.rounds,
    highlightRounds: work.highlightRounds,
    passagesScanned: work.passagesScanned,
    candidatesHydrated: work.candidatesHydrated,
    candidatesShared: work.candidatesShared,
    termCountsShared: work.termCountsShared,
    candidatesRanked: work.candidatesRanked,
    candidatesProbed: work.candidatesProbed,
    pageRowsRead: work.pageRowsRead,
    ...timeAttributes(work.time),
    ...dbAttributes(work.db),
  });
};

type RecordCaseLawSearchCallOptions<TAnswer> = Omit<
  ReportCaseLawSearchCallOptions,
  "outcome" | "call"
> & {
  /** `phrasings` unless the call searches one query across countries. */
  kind?: SearchCallKind;
  run: () => Promise<TAnswer>;
  outcomeOf: (settled: SearchCallSettlement<TAnswer>) => SearchCallOutcome;
};

/**
 * Runs one search call and writes `case_law.search_call.completed` once,
 * whatever it settles with: the call's shape and outcome, how long its caller
 * waited and where, and the work and time of every phrasing record written
 * inside it, summed (the phrasings run concurrently, so their summed stage
 * times exceed the call's wall time). Never the query text or a filter value;
 * the release rides on every record.
 */
export const recordCaseLawSearchCall = async <TAnswer>({
  run,
  outcomeOf,
  kind = SEARCH_CALL_KIND.phrasings,
  ...report
}: RecordCaseLawSearchCallOptions<TAnswer>): Promise<TAnswer> => {
  const call: CaseLawSearchCall = {
    callId: Bun.randomUUIDv7(),
    kind,
    phrasingCount: report.profile.phrasingCount,
    startedAt: performance.now(),
    callerSlotWaitMs: callerSlotWaitStore.getStore(),
    partialPassPhrasings: 0,
    recordByPhrasing: new Map(),
    coalescedIndexes: new Set(),
    countryByPhrasing: new Map(),
    slowestPhrasingIndex: null,
    statutes: null,
    phrasingRecords: 0,
    coalescedPhrasings: 0,
    firstPhrasingStartedAt: null,
    lastPhrasingSettledAt: null,
    firstResultMs: null,
    slowestPhrasingMs: null,
    admissionWaits: [],
    work: emptyPhrasingWork(),
  };
  const running = searchCallStore.run(call, run);
  const outcome = outcomeOf(await settle(running));
  reportCaseLawSearchCall({ ...report, outcome, call });
  // Rejects with the original failure.
  return await running;
};
