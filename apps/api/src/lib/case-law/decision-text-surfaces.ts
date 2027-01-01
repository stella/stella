/**
 * Every place a decision's text, or something read from it, leaves the
 * server, and what it does once the text is no longer shown
 * (`decision-text-availability.ts`).
 *
 * `fenced` surfaces serve the decision's identity only; each is proven by
 * a probe of the same key in `decision-text-surfaces.db.test.ts`, run in
 * every state (its probe map is keyed by `ProbedDecisionTextSurfaceKey`).
 * `expected-open` surfaces are derived copies with
 * their own lifecycle, kept with the reason they stay open. `processing`
 * modules read the text to write or maintain the corpus, never to serve it.
 *
 * The census in `decision-text-surfaces.test.ts` fails when a module that
 * reads a text column of a decision is in none of these lists.
 */

type FencedSurface = {
  key: string;
  state: "fenced";
  modules: readonly string[];
};

type ExpectedOpenSurface = {
  key: string;
  state: "expected-open";
  modules: readonly string[];
  reason: string;
};

export type DecisionTextSurface = FencedSurface | ExpectedOpenSurface;

export const DECISION_TEXT_SURFACES = [
  {
    key: "decision-read",
    state: "fenced",
    // The reader, the deferred fetch, quote checks and the MCP reads all
    // serve the detail read's payload.
    modules: [
      "handlers/case-law/decisions/get.ts",
      "handlers/case-law/decisions/text-completion.ts",
      "lib/case-law/decision-versioned-payload.ts",
    ],
  },
  {
    key: "decision-summary",
    state: "fenced",
    modules: ["handlers/case-law/decisions/summary/get.ts"],
  },
  {
    key: "decision-row-columns",
    state: "fenced",
    modules: [
      "lib/case-law/decision-row-columns.ts",
      "lib/case-law/publisher-summary.ts",
    ],
  },
  {
    key: "matter-link-decisions",
    state: "fenced",
    modules: ["lib/case-law/matter-link-decisions.ts"],
  },
  {
    key: "latest-decisions",
    state: "fenced",
    modules: ["handlers/case-law/decisions/latest.ts"],
  },
  {
    key: "citation-passages",
    state: "fenced",
    modules: ["handlers/case-law/decisions/citation-passages.ts"],
  },
  {
    key: "analysis-input",
    state: "fenced",
    modules: [
      "handlers/case-law/analysis/analysis-input.ts",
      "lib/case-law/decision-analysis.ts",
    ],
  },
  {
    key: "court-paragraph-numbers",
    state: "fenced",
    modules: ["lib/case-law/court-paragraph-numbers.ts"],
  },
  {
    key: "annotation-target",
    state: "fenced",
    modules: ["handlers/legal-reader/annotations/document-blocks.ts"],
  },
  {
    key: "chat-open-decision",
    state: "fenced",
    modules: ["handlers/chat/chat-prompt.ts"],
  },
  {
    key: "provisions-of-decision",
    state: "fenced",
    modules: ["handlers/case-law/provisions/list-for-decision.ts"],
  },
  {
    key: "provision-citing-decisions",
    state: "fenced",
    modules: [
      "handlers/case-law/provisions/citing-decisions.ts",
      "lib/case-law/provision-filter.ts",
    ],
  },
  {
    key: "lookup-by-identity",
    state: "fenced",
    modules: ["handlers/case-law/decisions/lookup-by-identity.ts"],
  },
  {
    key: "search-results",
    state: "fenced",
    // Full-text search, the engine page and the shared engine provider each
    // read the decision row to hydrate a hit; the excerpt joins that read.
    modules: [
      "handlers/case-law/decisions/search.ts",
      "lib/legal-search/pg-fts-legal-provider.ts",
      "lib/legal-search/corpus-index-provider.ts",
    ],
  },
  {
    key: "search-preview",
    state: "fenced",
    // Reads no text column itself: the body comes from the detail read
    // (decision-read), and its probe proves the preview over that read.
    modules: [],
  },
  {
    key: "corpus-passages",
    state: "fenced",
    modules: ["lib/legal-search/corpus-passage-reader.ts"],
  },
  {
    key: "research-answers",
    state: "fenced",
    // The run's read of the text; its probe also reads the stored answers
    // back through the lookup, which takes the text state from the owner.
    modules: ["lib/case-law/research-answer-runner.ts"],
  },
  {
    key: "search-copies",
    state: "expected-open",
    modules: [
      "lib/legal-search/case-law-search-index.ts",
      "lib/legal-search/corpus-index-projection-materials.ts",
      "lib/legal-search/corpus-index-projection-builder.ts",
      "lib/legal-search/corpus-index-projection-descriptor.ts",
      "lib/legal-search/projected-publisher-text.ts",
      "lib/legal-search/case-law-corpus-upload-intents.ts",
    ],
    reason:
      "The stored search copies (search documents, preview passages, engine index documents) and the modules that write them: a copy exists until its projection erases or rebuilds it, so a query can still match the decision. Every path that serves a copy reads the decision row to hydrate it and drops the excerpt there (search-results, search-preview); no serving path reads a copy without that row.",
  },
  {
    key: "search-expansion-dictionary",
    state: "expected-open",
    modules: ["lib/legal-search/expansion-vocabulary.ts"],
    reason:
      "Word forms that widen a query, counted over the shown texts: the dictionary names no decision, and a word enters it only when at least LOWEST_MIN_DOCUMENT_FREQUENCY decisions hold it (scripts/build-expansion-dictionary.ts). Words of a decision no longer shown leave the counts with the next build.",
  },
] as const satisfies readonly DecisionTextSurface[];

type RegisteredSurface = (typeof DECISION_TEXT_SURFACES)[number];

type FencedSurfaceKey = Extract<RegisteredSurface, { state: "fenced" }>["key"];

type BoundedDelay = {
  key: string;
  /** The fenced surface whose answers the cache keeps. */
  surface: FencedSurfaceKey;
  /** The longest a decision withdrawn after an answer was kept stays in it. */
  boundMs: number;
  holds: string;
};

/**
 * Process caches in front of a fenced surface: an answer read while the text
 * was shown is served until its time to live ends, and not after. Each bound
 * equals its owner's time to live (`decision-text-surfaces.test.ts`), and the
 * conformance probes read through the real cache on a test clock.
 *
 * The web app's analysis query cache is not one of them: it holds what the
 * reader's browser already received for at most the longest of these bounds,
 * then asks again through the fenced read (`DONE_ANALYSIS_FRESH_MS` in the
 * web app's `decision-analysis.ts`).
 */
export const DECISION_TEXT_BOUNDED_DELAYS = [
  {
    key: "latest-decisions-shelf",
    surface: "latest-decisions",
    boundMs: 5 * 60 * 1000,
    holds:
      "Each country's shelf of latest decisions, per API process (LATEST_CACHE_TTL_MS in decisions/latest.ts).",
  },
  {
    key: "search-answers",
    surface: "search-results",
    boundMs: 30 * 1000,
    holds:
      "Each finished engine search answer, per API process (CASE_LAW_SEARCH_ANSWERS_TTL_MS in decisions/search.ts).",
  },
] as const satisfies readonly BoundedDelay[];

/** The fenced surfaces the conformance probes must cover. */
export type ProbedDecisionTextSurfaceKey = FencedSurfaceKey;

type DecisionTextState = {
  key: string;
  /**
   * What every fenced surface serves in this state: the text, the identity
   * alone, or the text until the row is emptied and after that the identity
   * with the publisher's metadata (headnote, keywords).
   */
  serves:
    | "text"
    | "identity"
    | "text-until-emptied-then-identity-and-publisher-metadata";
  why: string;
};

/**
 * The states the conformance probes put a decision in, each with the result
 * decided for it, so a change to any answer is a change to this list.
 */
export const DECISION_TEXT_STATES = [
  {
    key: "shown",
    serves: "text",
    why: "The baseline: every probe reads the text, so a probe that reads nothing cannot pass.",
  },
  {
    key: "withdrawal-recorded",
    serves: "identity",
    why: "A withdrawal from publication with only its first write: one that stopped there, or any later state once its tombstones were compacted.",
  },
  {
    key: "withdrawal-stopped",
    serves: "identity",
    why: "A withdrawal from publication that stopped before it emptied the row: the row still names every copy, and the column fences them.",
  },
  {
    key: "withdrawal-completed",
    serves: "identity",
    why: "A withdrawal from publication that emptied the row, with the column set.",
  },
  {
    key: "parse-yielded-no-document",
    serves: "text-until-emptied-then-identity-and-publisher-metadata",
    why: "A parse outcome, not a withdrawal from publication (DOCUMENT_REMOVAL in withdraw-document.ts): it says something about our parse, not about what the publisher states, so the column is not set and the publisher's metadata stays. The text is served until the row is emptied; after that, sentences cut from the document are not served (extractedSentencesShownSql) until a document is written onto the row again. The stored raw is kept, so a replay after a parser fix restores what it finds.",
  },
] as const satisfies readonly DecisionTextState[];

export type TakenBackDecisionTextState = Exclude<
  (typeof DECISION_TEXT_STATES)[number]["key"],
  "shown"
>;

/**
 * Modules that read a decision's text to write, repair or measure the
 * corpus, or only test it for presence, never to serve it to a reader or a
 * model.
 */
export const DECISION_TEXT_PROCESSING_MODULES = [
  "handlers/case-law/decision-removal.ts",
  "handlers/case-law/erasure.ts",
  "handlers/case-law/withdraw-document.ts",
  "handlers/case-law/ingestion/bulk-load/replace-precheck.ts",
  "handlers/case-law/ingestion/bulk-load/stored-document.ts",
  "handlers/case-law/ingestion/pipeline/decision-plan.ts",
  "handlers/case-law/ingestion/pipeline/decision-row-update.ts",
  "handlers/case-law/ingestion/pipeline/document-canary.ts",
  "handlers/case-law/ingestion/pipeline/settled-decision-replacer.ts",
  "handlers/case-law/ingestion/reconciliation-engine.ts",
  "handlers/case-law/ingestion/replay.ts",
  "handlers/case-law/ingestion/shared-text-rule-replay.ts",
  "handlers/case-law/ingestion/supplement-erasure.ts",
  "handlers/case-law/polarity/form-repair.ts",
  "handlers/case-law/polarity/recheck.ts",
  "lib/case-law/analysis-store-core.ts",
  "lib/case-law/corpus-ast-census.ts",
  "lib/case-law/portal-document.ts",
  "lib/case-law/public-subject.ts",
  "lib/legal-search/deferred-document-state.ts",
  "lib/legal-search/refused-copy-reopen.ts",
  "lib/legal-search/sk-document-backfill.ts",
  "lib/legal-search/sk-emptied-document-repair.ts",
  "lib/scheduler/tasks/case-law-redaction-tombstone-backfill.ts",
] as const;
