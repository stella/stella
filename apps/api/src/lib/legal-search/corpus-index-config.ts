import type { CorpusFamily } from "@/api/lib/legal-search/corpus-generation-contract";

/**
 * corpus index index configuration, generic over document family. Shared
 * core fields apply to every family; each family adds its own
 * (case_law: court/decision_date/ecli/citation_*; legislation:
 * status/effective_date/version_valid_from/version_valid_to/eli). Notes that
 * matter:
 *
 * - `text` and `title` enable `fieldnorms` so BM25 scoring works
 *   (corpus index disables BM25 by default for latency).
 * - full-text fields use the custom `folded` tokenizer so a query typed
 *   without diacritics reaches text that carries them.
 * - jurisdiction / document_type / source (+ court for case law, status for
 *   legislation) are `tag_fields` so queries prune irrelevant splits.
 * - a family's own date field stays nullable, fast, and range-filterable, and
 *   is never the timestamp_field. Case law carries a second, always-present
 *   `decision_date_ts` for that role.
 */

type CorpusIndexFieldType =
  | "text"
  // The engine takes several values for a field only when its type says so.
  | "array<text>"
  | "u64"
  | "i64"
  | "f64"
  | "bool"
  | "datetime";

type CorpusIndexTokenizer = {
  name: string;
  type: "simple" | "raw" | "regex";
  filters: readonly string[];
};

/**
 * The tokenizer every full-text field uses. `ascii_folding` is the reason it
 * exists: the corpus is written with diacritics, and a query typed without
 * them ("skody") has to reach the text that carries them ("škody"). The filter
 * runs over both the indexed terms and the query terms, so the match is
 * symmetric and neither side has to be normalized by hand. `remove_long`
 * discards tokens past the default byte limit, keeping OCR runs out of the
 * term dictionary; `lower_caser` is what `default` already did.
 */
export const FOLDED_TOKENIZER = {
  name: "folded",
  type: "simple",
  filters: ["lower_caser", "ascii_folding", "remove_long"],
} as const satisfies CorpusIndexTokenizer;

/**
 * Byte length at which `remove_long` drops a token: the filter keeps a token
 * shorter than this and discards the rest, so a term of this many UTF-8 bytes
 * or more is in no index and matches no query.
 */
export const CORPUS_TOKEN_LENGTH_LIMIT_BYTES = 255;

const CUSTOM_TOKENIZERS = [FOLDED_TOKENIZER] as const;

type CorpusIndexFieldMapping = {
  name: string;
  type: CorpusIndexFieldType;
  /**
   * Quickwit defaults `indexed` and `stored` to true, and `fast` to false.
   * Those defaults carry index, object-storage, and heap costs, so every field
   * must make each decision explicitly rather than inherit engine behavior.
   */
  indexed: boolean;
  stored: boolean;
  fast: boolean;
  // Built-in names plus whatever `CUSTOM_TOKENIZERS` declares, so a field can
  // never name a tokenizer the doc mapping does not ship.
  tokenizer?:
    "raw" | "default" | "en_stem" | (typeof CUSTOM_TOKENIZERS)[number]["name"];
  record?: "basic" | "freq" | "position";
  fieldnorms?: boolean;
  /** Fast-field resolution for a datetime; coarser truncates harder. */
  fast_precision?: "seconds" | "milliseconds" | "microseconds" | "nanoseconds";
  input_formats?: string[];
  coerce?: boolean;
  output_format?: "number" | "string" | "rfc3339";
};

type CorpusIndexMergePolicy =
  | {
      type: "stable_log";
      maturation_period: CorpusIndexMaturationPeriod;
      merge_factor: number;
      max_merge_factor: number;
      min_level_num_docs: number;
    }
  | {
      /** A split is merged at most `max_merge_ops` times, then is mature. */
      type: "limit_merge";
      maturation_period: CorpusIndexMaturationPeriod;
      merge_factor: number;
      max_merge_factor: number;
      max_merge_ops: number;
    };

/**
 * The engine reports a maturation period back in humantime's format, whatever
 * spelling created the index: four hours as `4h`, seven days as `7days`
 * (Quickwit 0.9's index metadata for an index created with `7d` reads
 * `7days`). The configuration attestation compares against this rendering.
 */
const QUICKWIT_CANONICAL_MATURATION_PERIOD = {
  "4h": "4h",
  "4hours": "4h",
  "7d": "7days",
  "7days": "7days",
} as const;

type CorpusIndexMaturationPeriod =
  keyof typeof QUICKWIT_CANONICAL_MATURATION_PERIOD;

const HOUR_MS = 60 * 60 * 1000;
const MATURATION_PERIOD_MS = {
  "4h": 4 * HOUR_MS,
  "4hours": 4 * HOUR_MS,
  "7d": 7 * 24 * HOUR_MS,
  "7days": 7 * 24 * HOUR_MS,
} as const satisfies Record<CorpusIndexMaturationPeriod, number>;

/** How long a new split waits before the engine applies deletes to it. */
export const corpusIndexMaturationPeriodMs = (
  value: CorpusIndexMaturationPeriod,
): number => MATURATION_PERIOD_MS[value];

/** Render the manifest value exactly as Quickwit's metadata API does. */
export const canonicalCorpusIndexMaturationPeriod = (
  value: CorpusIndexMaturationPeriod,
) => QUICKWIT_CANONICAL_MATURATION_PERIOD[value];

/** Merge policy retained by the legacy generation helpers. */
const CORPUS_INDEX_MERGE_POLICY = {
  type: "stable_log",
  maturation_period: "7days",
  merge_factor: 10,
  max_merge_factor: 12,
  min_level_num_docs: 100_000,
} as const satisfies CorpusIndexMergePolicy;

/**
 * Final-index age-based merge window. Each merge output starts a new maturity
 * clock, so this period does not bound asynchronous-delete settlement.
 */
const CORPUS_FINAL_INDEX_MERGE_POLICY = {
  ...CORPUS_INDEX_MERGE_POLICY,
  maturation_period: "4hours",
} as const satisfies CorpusIndexMergePolicy;

/**
 * Commit window and merge policy; per generation, like the docstore, because
 * both are part of the manifest a generation is identified by.
 */
export type CorpusIndexIndexingSettings = {
  commitTimeoutSecs: number;
  mergePolicy: CorpusIndexMergePolicy;
  /** Documents at which a split is mature and never merged again. */
  splitNumDocsTarget?: number;
};

/** What the generations through case_law_v7 and legislation_v2 use. */
export const CORPUS_FINAL_INDEX_INDEXING_DEFAULT = {
  commitTimeoutSecs: 60,
  mergePolicy: CORPUS_FINAL_INDEX_MERGE_POLICY,
} as const satisfies CorpusIndexIndexingSettings;

/**
 * Settings case_law_v8 and legislation_v3 are created with. A trickle of
 * appends stages one split per commit, and a split that matures before nine
 * siblings join it is never merged again, so a longer commit window stages
 * fewer splits and a longer maturation keeps merging them. Deletes apply to
 * mature splits only; repeated merges can restart maturity, so physical
 * deletion and settlement can exceed the period. Only a generation that
 * stores the projection revision filters candidate passages on the revision
 * Postgres records as applied; on a `query_only` one (case_law_v8 and
 * legislation_v3 among them) every copy still in the index is a candidate and
 * ranks with the applied one, and only the snippet read is narrowed to the
 * applied revision.
 */
export const CORPUS_FINAL_INDEX_INDEXING_V8 = {
  commitTimeoutSecs: 600,
  mergePolicy: {
    ...CORPUS_FINAL_INDEX_MERGE_POLICY,
    maturation_period: "7days",
  },
} as const satisfies CorpusIndexIndexingSettings;

/**
 * Settings legislation_v4 is created with, for an index that holds statute
 * versions as passages and takes a few changes a day. A split stops growing
 * at a count a statute index reaches, so a delete rewrites a bounded part of
 * it. Three small splits merge, not ten, because a daily commit never stages
 * ten within the maturation period; and a split is merged twice at most, so
 * its maturity is restarted twice at most and a delete reaches it within a
 * bounded time.
 * Neither the target nor the policy is part of the generation's digest.
 */
export const CORPUS_FINAL_INDEX_INDEXING_LEGISLATION_V4 = {
  commitTimeoutSecs: 600,
  mergePolicy: {
    type: "limit_merge",
    maturation_period: "7days",
    merge_factor: 3,
    max_merge_factor: 12,
    max_merge_ops: 2,
  },
  splitNumDocsTarget: 25_000,
} as const satisfies CorpusIndexIndexingSettings;

/**
 * What the engine may take, past a split's maturation, to apply one
 * revision's delete: its delete pipeline picking the task up and rewriting
 * the mature splits the revision sits in. An allowance, not an engine
 * guarantee; the engine contract suite measures it
 * (`corpus-index-replacement-gap.contract.test.ts`) and holds the engine to
 * an allowance of its own, tight enough to catch a slower pipeline.
 *
 * Measured there with a matured split, from the delete request to the
 * replacement being readable: p50 and p95 about 33 s.
 *
 * The allowance is 30 min: about twice the observed task-to-settled time
 * for one delete task on mature splits (about 910 s, including up to two
 * settlement passes the bound also counts as loop turns, so the margin is
 * wider than twice). That is a single task, not a distribution.
 *
 * The bound below counts the maturation as its own term, so this allowance
 * never includes it. From the append's acceptance (`append_committed_at`)
 * to readable is the publish delay plus the turn that proves the append
 * past its barrier, one of the bound's loop turns.
 */
const CORPUS_INDEX_DELETE_APPLY_ALLOWANCE_MS = 30 * 60_000;

/**
 * Projection loop turns a replacement's gap spends beside the engine's own
 * time and the read grace. The gap starts at the retirement, so the retiring
 * turn costs none; each of these is the wait for the next turn to reach a
 * fence that has passed:
 *
 * - the cleanup pass that issues the delete, the first at or after the
 *   copy's cleanup fence: the retiring turn's own pass when there is no read
 *   grace, the first turn after the grace when there is one;
 * - the settlement pass that first finds the delete applied;
 * - a second settlement pass that confirms it on a stable split listing,
 *   wakes the state and appends the replacement;
 * - the turn that proves the replacement past its publish barrier.
 */
const CORPUS_INDEX_REPLACEMENT_GAP_LOOP_TURNS = 4;

/**
 * The longest an entity goes unreadable when a desired upsert replaces its
 * copy in a generation whose hits do not carry their revision: erase, then
 * append. From the retirement, when readers stop finding the copy, to the
 * replacement being readable it is:
 *
 * - `readGraceMs`, the hold before the copy's delete may be requested, so a
 *   request that resolved the copy just before can still read it (0 when the
 *   window is counted from the delete request);
 * - `deleteCoalesceWindowMs`, the longest the due delete waits to join a
 *   larger task (`CORPUS_PROJECTION_DELETE_COALESCING`);
 * - the split maturation, as a delete waits for a split younger than it;
 * - the engine's delete allowance (`CORPUS_INDEX_DELETE_APPLY_ALLOWANCE_MS`
 *   unless `deleteApplyAllowanceMs` gives another);
 * - the replacement's publish delay;
 * - and the loop turns in between.
 *
 * A split the merge policy keeps merging restarts its maturity, so such a
 * split can hold a delete past this bound; the settlement then waits for the
 * engine rather than guess.
 */
export const corpusIndexReplacementGapBoundMs = ({
  readGraceMs,
  deleteCoalesceWindowMs,
  maturationMs,
  deleteApplyAllowanceMs = CORPUS_INDEX_DELETE_APPLY_ALLOWANCE_MS,
  publishDelayMs,
  loopTurnMs,
}: {
  readGraceMs: number;
  deleteCoalesceWindowMs: number;
  maturationMs: number;
  deleteApplyAllowanceMs?: number;
  publishDelayMs: number;
  loopTurnMs: number;
}): number =>
  readGraceMs +
  deleteCoalesceWindowMs +
  maturationMs +
  deleteApplyAllowanceMs +
  publishDelayMs +
  CORPUS_INDEX_REPLACEMENT_GAP_LOOP_TURNS * loopTurnMs;

type CorpusIndexDocMappingMode = "lenient" | "strict" | "dynamic";

export type CorpusIndexConfig = {
  version: "0.8" | "0.9";
  index_id: string;
  doc_mapping: {
    mode: CorpusIndexDocMappingMode;
    field_mappings: CorpusIndexFieldMapping[];
    tokenizers: readonly CorpusIndexTokenizer[];
    tag_fields: string[];
    /**
     * Present only for a family that maps an always-present datetime. The
     * engine stores its min/max per split and prunes on it, and it is what
     * `start_timestamp` / `end_timestamp` search parameters address.
     */
    timestamp_field?: string | null;
    partition_key?: string | null;
    max_num_partitions?: number;
    index_field_presence?: boolean;
    store_document_size?: boolean;
    store_source: boolean;
  };
  indexing_settings: {
    merge_policy: CorpusIndexMergePolicy;
    commit_timeout_secs?: number;
    docstore_blocksize?: number;
    docstore_compression_level?: number;
    split_num_docs_target?: number;
    resources?: { heap_size: number };
  };
  ingest_settings?: { min_shards: number };
  search_settings: {
    default_search_fields: string[];
  };
  retention?: null;
};

export const CORPUS_INDEX_CONFIG_VERSION = "0.8";

/** Config format consumed by the isolated Quickwit 0.9 final generations. */
export const CORPUS_FINAL_INDEX_CONFIG_VERSION = "0.9";
export const CORPUS_FINAL_INDEX_MAX_PARTITIONS = 200;

/** Docstore settings; per generation, as the engine fixes these at index creation. */
export type CorpusIndexDocstoreSettings = {
  blocksize: number;
  compressionLevel: number;
};

/** Settings the generations before case_law_v7 were created with. */
export const CORPUS_FINAL_INDEX_DOCSTORE_DEFAULT = {
  blocksize: 1_000_000,
  compressionLevel: 8,
} as const satisfies CorpusIndexDocstoreSettings;

/** Settings case_law_v7 is created with. */
export const CORPUS_FINAL_INDEX_DOCSTORE_V7 = {
  blocksize: 65_536,
  compressionLevel: 8,
} as const satisfies CorpusIndexDocstoreSettings;

export const CORPUS_FINAL_INDEX_SPLIT_NUM_DOCS_TARGET = 10_000_000;
export const CORPUS_FINAL_INDEX_HEAP_SIZE_BYTES = 2_000_000_000;
export const CORPUS_FINAL_INDEX_MIN_SHARDS = 1;

export const CORPUS_INDEX_DATE_INPUT_FORMATS = [
  "%Y-%m-%d",
  "rfc3339",
  "unix_timestamp",
];

// Fields every family shares. `document_id` is the stable join key back
// to Postgres; `text`/`title` carry BM25.
const CORE_FIELDS: CorpusIndexFieldMapping[] = [
  {
    name: "document_id",
    type: "text",
    tokenizer: "raw",
    indexed: true,
    stored: true,
    fast: true,
  },
  {
    name: "jurisdiction",
    type: "text",
    tokenizer: "raw",
    indexed: true,
    stored: true,
    fast: true,
  },
  {
    name: "document_type",
    type: "text",
    tokenizer: "raw",
    indexed: true,
    stored: true,
    fast: true,
  },
  {
    name: "source",
    type: "text",
    tokenizer: "raw",
    indexed: true,
    stored: true,
    fast: true,
  },
  {
    name: "language",
    type: "text",
    tokenizer: "raw",
    indexed: true,
    stored: true,
    fast: true,
  },
  {
    name: "year",
    type: "u64",
    indexed: true,
    stored: true,
    fast: true,
  },
  // Searchable, and therefore fan-out sensitive. Under a passage layout a
  // document-level field copied onto every passage lets one document answer a
  // broad query with as many hits as it has passages, crowding every other
  // document out of the capped scan window. `title` is the only field here a
  // free-text term can reach (everything else document-level is raw-tokenized
  // or numeric), so a passage family sets it on the document's opening passage
  // only — one hit per document, as before. Any future searchable
  // document-level field has to make the same choice.
  {
    name: "title",
    type: "text",
    tokenizer: FOLDED_TOKENIZER.name,
    record: "position",
    fieldnorms: true,
    indexed: true,
    stored: true,
    fast: false,
  },
  {
    name: "text",
    type: "text",
    tokenizer: FOLDED_TOKENIZER.name,
    record: "position",
    fieldnorms: true,
    indexed: true,
    stored: true,
    fast: false,
  },
  // Authority ranking signal, blended in the API rerank (case law uses
  // the citation graph; other families can populate an analogous signal).
  {
    name: "citation_authority",
    type: "f64",
    indexed: true,
    stored: true,
    fast: true,
  },
  {
    name: "citation_count",
    type: "u64",
    indexed: true,
    stored: true,
    fast: true,
  },
  // Passage fields. A passage-granular family emits one document per passage,
  // all sharing `document_id`; a document-granular family simply never sets
  // them and, in lenient mode, the index carries them empty. The read path is
  // written against the union of both layouts (see corpus-index-pagination),
  // so a generation built either way serves the same API.
  //
  // `<document_id>:<seq>`. A deterministic, greppable identity for one
  // passage; not a primary key — the engine appends and replaces by
  // delete-by-query on `document_id`.
  {
    name: "chunk_id",
    type: "text",
    tokenizer: "raw",
    indexed: true,
    stored: true,
    fast: false,
  },
  {
    name: "seq",
    type: "u64",
    indexed: true,
    stored: true,
    fast: true,
  },
  // The AST block anchor the reader deep-links to, so a hit can open the
  // document scrolled to the passage that matched.
  {
    name: "anchor_id",
    type: "text",
    tokenizer: "raw",
    indexed: true,
    stored: true,
    fast: false,
  },
  // Heading ancestry of the passage's section. Tokenized so a query can target
  // it explicitly (`heading_path:...`), but deliberately NOT a default search
  // field: it repeats on every continuation passage of a section, so a
  // free-text term matching a boilerplate heading ("Odůvodnění", "Facts")
  // would match all of them at once. Nothing is lost by leaving it out — a
  // heading opens the passage carrying its section, so its words are already
  // in that passage's `text`, and matching there yields one hit per section
  // instead of one per passage.
  {
    name: "heading_path",
    type: "text",
    tokenizer: FOLDED_TOKENIZER.name,
    record: "position",
    fieldnorms: true,
    indexed: true,
    stored: true,
    fast: false,
  },
];

/**
 * The timestamp field for case law, and the reason `decision_date` cannot be
 * it: a decision whose date the source never published still has to be
 * indexed, and the engine requires the timestamp field on every document it
 * accepts. `decision_date` therefore stays nullable and keeps answering for
 * display and range filters, while this field is written unconditionally,
 * standing in for the missing date with `UNDATED_DECISION_TIMESTAMP`.
 *
 * Seconds precision because the source data is a calendar date. A finer fast
 * field would spend bits encoding zeros.
 */
export const DECISION_TIMESTAMP_FIELD = "decision_date_ts";

/**
 * What `decision_date_ts` carries when the decision has no published date.
 *
 * Far enough before any decision the corpus can hold that it cannot collide
 * with a real one, and readable as what it is in a raw document. A timestamp
 * range query therefore never returns an undated decision unless it asks for a
 * window this old, which is the property that matters: the field decides what
 * a date filter matches.
 *
 * A split's timestamp range spans everything written into it, so pruning is
 * tight only where the walk that filled the split was ordered by date. The
 * generation walk is (see the case-law rebuild's cursor), and it puts undated
 * decisions in their own band, at this value.
 */
export const UNDATED_DECISION_TIMESTAMP = "1800-01-01";

/**
 * The index field carrying the keys of the provisions a decision cites
 * (`@/api/lib/case-law/provision-keys`): a raw, multi-valued
 * keyword, written on every passage of the decision so a provision filter is
 * one exact term on any passage a query reaches.
 *
 * Not part of any generation's manifest. Only a case-law index group created
 * under the `provision_keys_v1` group contract maps it, and adding a field to
 * a mapping an index was already created with does nothing, so it arrives with
 * a group's index and never before one.
 */
export const PROJECTION_GENERATION_FIELD = "projection_generation";

export const PROVISION_KEYS_FIELD = "provision_keys";

/**
 * The index field carrying a decision's headnote: the publisher's own sentence
 * about the case, from `publisher-summary.ts`. Its own field rather than a
 * prefix of `text`, so a term matching the headnote is a document-level hit
 * that ranks and reads as one, and so `heading_path`'s problem cannot recur:
 * it is written to the opening passage only, exactly like `title`, and
 * therefore answers once per document.
 *
 * Not stored: the line a reader sees is read from Postgres, so a copy in the
 * docstore would pay object-storage bytes for nothing.
 *
 * A generation carries it only if its manifest declares it. Adding the field
 * to a mapping an index was already created with does nothing, and writing it
 * into a `strict` index that never mapped it drops the whole document, so it
 * arrives with a generation and never before one.
 */
export const PUBLISHER_SUMMARY_FIELD = "headnote";

/**
 * The index field saying which of a decision's passages a document is. Raw
 * text beside the older `is_opening` flag, because the engine tags a split
 * with a raw text field's values and never with a boolean's: a query that
 * requires the opening kind skips every split of body passages unopened.
 */
export const PASSAGE_KIND_FIELD = "passage_kind";

export const PASSAGE_KINDS = { opening: "opening", body: "body" } as const;

/**
 * The index field ordering a decision's copies: its projection epoch when the
 * copy was built. Content that changed, and a decision that came back after
 * an erasure, always has a higher one. Copies of one epoch hold one content
 * and differ by projection revision alone (`corpus-index-copy-order.ts`).
 */
export const COPY_EPOCH_FIELD = "epoch";

/** How many passages a copy has, so a reader can tell a whole copy. */
export const PASSAGE_COUNT_FIELD = "passage_count";

/**
 * The first day a version applies and the first day it no longer does, as the
 * engine answers "valid on a date" from them (`legislation-index-window.ts`).
 */
export const VALID_FROM_FIELD = "valid_from";
export const VALID_UNTIL_FIELD = "valid_until";

/**
 * The index field saying whether a version's window had ended by the
 * generation's horizon. A fixed day rather than today, so the value a version
 * gets depends on the version alone and never moves.
 */
export const WINDOW_ERA_FIELD = "window_era";

export const WINDOW_ERAS = { past: "past", recent: "recent" } as const;

export type WindowEra = (typeof WINDOW_ERAS)[keyof typeof WINDOW_ERAS];

/**
 * The partition key of a statute generation written as passages: the kind and
 * the era together, so opening documents and body passages never share a
 * split (an opening scan opens no body split), and a change to a recent text
 * rewrites no split of texts that ended long ago. Two values each, four
 * partitions.
 */
export const LEGISLATION_PASSAGE_PARTITION_KEY = `${PASSAGE_KIND_FIELD},${WINDOW_ERA_FIELD}`;

/**
 * A statute version's title on each of its body passages, a default search
 * field, so a strict query that names the act and asks about its text (the
 * title's words and a provision's words) matches within one passage. Apart
 * from `title`, which only the opening carries, so the title is counted once
 * per version in the title's statistics. Not stored: the opening's title is
 * what is shown. The title's stems ride the passage's `text_stem`, which has
 * no positions, so an inflected name of the act reaches the passage without
 * a stem field of its own spending the query's leaves twice.
 */
export const PASSAGE_TITLE_FIELD = "passage_title";

/**
 * The index field carrying a decision's classification: the subject-index
 * terms and areas of law the publisher filed it under, from
 * `publisher-summary.ts`. A separate field because it is a different kind of
 * text: a headnote is a sentence somebody wrote about this decision, a
 * classification is a handful of terms shared with every other decision filed
 * the same way, and a term matching one should not score as if it had matched
 * the other.
 *
 * Written to the opening passage only and never a default search field, like
 * the headnote. Unlike the headnote it carries no fieldnorms: fieldnorms are
 * what make BM25 length normalization work, and against a field this short
 * they are amplification — a two-word tag list would outscore a paragraph a
 * publisher wrote for the same term. A classification is worth matching, not
 * worth winning on.
 */
export const PUBLISHER_KEYWORDS_FIELD = "keywords";

/**
 * The stem companions of the two full-text fields a reader's words reach.
 *
 * The corpus languages inflect heavily, and the `folded` tokenizer only
 * lowercases and folds diacritics: a query written in the nominative does not
 * reach a judgment that carries the genitive, and a phrase can match only the
 * exact surface forms it was typed in. These fields carry the same text
 * reduced to stems, so a query stemmed the same way matches across the
 * inflection.
 *
 * Companions rather than a replacement: the surface fields keep answering
 * exactly what they answer today, and a stem clause is an alternative beside
 * the surface clause, never instead of it. Not stored, because nothing reads
 * them back; they exist to be matched.
 */
export const STEM_FIELD_OF = {
  text: "text_stem",
  [PUBLISHER_SUMMARY_FIELD]: "headnote_stem",
} as const;

/**
 * The index field carrying a whole decision's terms on its opening passage, so
 * one engine query can rank decisions rather than passages: BM25 over the
 * decision, with its length as the field norm.
 *
 * Total over languages. A decision whose language has a stemmer carries the
 * stems of its passages' tokens, in order; one without (or with no recorded
 * language) carries its surface tokens, which the field's folding tokenizer
 * lowercases and folds like `text`. Named for what it holds in both cases:
 * terms, not stems. Which of the two a decision holds follows from its
 * `language`, the same key its projection fingerprint already folds in.
 *
 * Written to the opening passage only and never a default search field, for
 * the reason `title` and the headnote are: a field repeated across passages
 * would let one decision answer once per passage.
 */
export const DECISION_TERMS_FIELD = "decision_terms";

/**
 * Set on the opening passage of a decision whose terms did not fit the engine's
 * document ceiling and were written as a prefix cut at a term boundary. Its
 * passages still carry every word in `text` and `text_stem`, so only the
 * decision-level ranking reads less than the whole decision, and an exact
 * term query on this field counts every such decision.
 */
export const DECISION_TERMS_PARTIAL_FIELD = "decision_terms_partial";

const FAMILY_FIELDS: Record<CorpusFamily, CorpusIndexFieldMapping[]> = {
  case_law: [
    // The docket, exactly as the court wrote it. Raw-tokenized, so it answers
    // an exact lookup and no free-text term reaches it; it repeats on every
    // passage, which is what makes an exact lookup return the whole decision
    // rather than one passage of it. Until now the number reached the index
    // only inside `title`, where it is folded and tokenized with everything
    // else on that line.
    //
    // Nothing queries it yet, and nothing can before the generation that maps
    // it exists: the query layer builds its filters explicitly and strips
    // engine field syntax out of free text, so a docket filter is added there
    // with, or after, the flip.
    {
      name: "case_number",
      type: "text",
      tokenizer: "raw",
      indexed: true,
      stored: true,
      fast: false,
    },
    {
      name: "court",
      type: "text",
      tokenizer: "raw",
      indexed: true,
      stored: true,
      fast: true,
    },
    {
      name: "decision_date",
      type: "datetime",
      indexed: true,
      stored: true,
      fast: true,
      input_formats: CORPUS_INDEX_DATE_INPUT_FORMATS,
    },
    {
      name: DECISION_TIMESTAMP_FIELD,
      type: "datetime",
      indexed: true,
      stored: true,
      fast: true,
      fast_precision: "seconds",
      input_formats: CORPUS_INDEX_DATE_INPUT_FORMATS,
    },
    {
      name: "ecli",
      type: "text",
      tokenizer: "raw",
      indexed: true,
      stored: true,
      fast: false,
    },
  ],
  legislation: [
    // Compatibility boundary for the serving legislation_v1 indexes. Unlike
    // case law, legislation has no configurable blue-green generation yet;
    // removing these fields from only new writes would leave a permanently
    // mixed physical index. Remove them with that family's generation bump.
    {
      name: "canonical_text_key",
      type: "text",
      tokenizer: "raw",
      indexed: true,
      stored: true,
      fast: false,
    },
    {
      name: "canonical_ast_key",
      type: "text",
      tokenizer: "raw",
      indexed: true,
      stored: true,
      fast: false,
    },
    // The stored status. `current` and `historical` are the ingest day's
    // reading of the window, so search filters only the other values here
    // (see `legislationStatusToday`).
    {
      name: "status",
      type: "text",
      tokenizer: "raw",
      indexed: true,
      stored: true,
      fast: true,
    },
    {
      name: "effective_date",
      type: "datetime",
      indexed: true,
      stored: true,
      fast: true,
      input_formats: CORPUS_INDEX_DATE_INPUT_FORMATS,
    },
    // The consolidation's point-in-time validity window, half-open
    // `[version_valid_from, version_valid_to)`: the text in force on date D is
    // the version with `version_valid_from <= D` and `version_valid_to > D`.
    // A missing `version_valid_to` is the current consolidation, open-ended,
    // so the upper half of that test is asked as a negation — a document
    // without the field cannot match a range over it.
    //
    // Fast so an as-of filter is pushed into the engine and evaluated off the
    // fast field, instead of being re-derived per hit after the scan. Both
    // stay nullable (a source that publishes no window still has to be
    // indexed) and neither is the timestamp field, for the same reason.
    //
    // Like every mapping here, these reach only indexes created after this
    // change: the engine never diffs the mapping of an index that exists, and
    // in `lenient` mode it would take the fields and drop them. An existing
    // legislation index would therefore need a generation bump to serve an
    // as-of filter; the serving-generation row is the flip.
    {
      name: "version_valid_from",
      type: "datetime",
      indexed: true,
      stored: true,
      fast: true,
      input_formats: CORPUS_INDEX_DATE_INPUT_FORMATS,
    },
    {
      name: "version_valid_to",
      type: "datetime",
      indexed: true,
      stored: true,
      fast: true,
      input_formats: CORPUS_INDEX_DATE_INPUT_FORMATS,
    },
    // European Legislation Identifier / national statute number.
    {
      name: "eli",
      type: "text",
      tokenizer: "raw",
      indexed: true,
      stored: true,
      fast: false,
    },
  ],
};

/**
 * Distinct values a split may hold for a tag field before the engine stops
 * recording that field's values in the split's metadata.
 *
 * Crossing it costs pruning, not correctness: a split whose tag values were
 * dropped is opened by every query instead of only the matching ones. Silent,
 * and visible only as latency, which is why a field joins `tag_fields` on an
 * argument about its value domain rather than on hope. `court` per
 * jurisdiction is the case the corpus-index config test states.
 */
export const TAG_FIELD_VALUE_LIMIT = 1000;

/**
 * Fields whose values a split records so a query can skip splits that cannot
 * match. Every one of them is a filter the browse and search paths apply, and
 * every one has a value domain bounded well under `TAG_FIELD_VALUE_LIMIT`
 * within a single index (indexes are per jurisdiction, or per index group
 * from case-law generation 3 on, so `court` is bounded by one group's court
 * registries, not by every country's at once).
 */
const FAMILY_TAG_FIELDS: Record<CorpusFamily, string[]> = {
  // `language` is bounded by the languages a jurisdiction's courts publish in,
  // which is one or a few; a jurisdiction that publishes in several is exactly
  // where tagging it lets a language-filtered query skip splits.
  case_law: ["jurisdiction", "document_type", "source", "court", "language"],
  legislation: ["jurisdiction", "document_type", "source", "status"],
};

/**
 * How the engine treats a document field the mapping does not declare.
 *
 * `lenient` indexes the document and drops the field, so a filter on it
 * matches nothing, forever, with nothing to notice. `strict` drops the whole
 * document — and not loudly: the ingest still answers 200 with the document
 * counted as accepted, and the only direct trace is a warning in the engine's
 * own log.
 *
 * So `strict` is worth its failure mode only where something counts the
 * documents that should be there. Case law has that: the rebuild's census
 * compares the engine's count against the corpus' per jurisdiction, and a
 * dropped document is a difference it reports. Legislation has no census yet
 * and stays `lenient` until it does, because a silently dropped document
 * there would be marked indexed with nothing to find it. Both families are
 * covered on the other side by a test that every field their writer emits is
 * one their mapping declares.
 *
 * Total, so a new family answers this rather than inheriting an answer.
 */
const FAMILY_DOC_MAPPING_MODE = {
  case_law: "strict",
  legislation: "lenient",
} as const satisfies Record<CorpusFamily, CorpusIndexDocMappingMode>;

/**
 * The datetime every document of a family carries, or null for a family that
 * has none. Total so a new family has to answer the question: the engine takes
 * the timestamp field as a promise about every document, and a family whose
 * date is nullable can only keep that promise by mapping a second field for it
 * (see `DECISION_TIMESTAMP_FIELD`).
 */
const FAMILY_TIMESTAMP_FIELD = {
  case_law: DECISION_TIMESTAMP_FIELD,
  legislation: null,
} as const satisfies Record<CorpusFamily, string | null>;

export const corpusIndexConfig = (
  family: CorpusFamily,
  indexId: string,
): CorpusIndexConfig => {
  const timestampField = FAMILY_TIMESTAMP_FIELD[family];
  return {
    version: CORPUS_INDEX_CONFIG_VERSION,
    index_id: indexId,
    doc_mapping: {
      // Per family, and generation-scoped like everything else here: an index
      // already created keeps the mode it was made with, which is what lets
      // the writer emit a field that generation never mapped
      // (`decision_date_ts` against a v2 index) without losing that document.
      mode: FAMILY_DOC_MAPPING_MODE[family],
      field_mappings: [...CORE_FIELDS, ...FAMILY_FIELDS[family]],
      tokenizers: CUSTOM_TOKENIZERS,
      tag_fields: FAMILY_TAG_FIELDS[family],
      ...(timestampField === null ? {} : { timestamp_field: timestampField }),
      store_source: false,
    },
    indexing_settings: { merge_policy: CORPUS_INDEX_MERGE_POLICY },
    search_settings: {
      // The rule under a passage layout: no field that repeats across a
      // document's passages may be a default search field. One free-text term
      // hitting such a field lets a single document answer with as many hits
      // as it has passages and crowd everything else out of the capped scan
      // window. `text` is the only per-passage field here, and it is
      // per-passage *content* — each passage matches on its own words, which
      // is the point. Everything else document-level is raw-tokenized,
      // numeric, or (like `title`) written to one passage only.
      default_search_fields: ["title", "text"],
    },
  };
};

export const caseLawIndexConfig = (indexId: string): CorpusIndexConfig =>
  corpusIndexConfig("case_law", indexId);
