import { panic } from "better-result";
/**
 * The immutable contract of every corpus index generation: what its indexes
 * are shaped like, what a projection writes into them, and how a jurisdiction
 * reaches one.
 *
 * A generation's identity is the digest of its manifest. It is stored on the
 * `corpus_index_generations` row, checked on every serving read, and carried
 * by every projection fingerprint, so a manifest value that moves re-projects
 * the whole corpus. Everything hashed here is therefore closed over what was
 * built.
 *
 * Which jurisdictions a case-law generation carries is deliberately not part
 * of that identity. Routing is decided live by `CASE_LAW_INDEX_GROUP_OF`, so a
 * jurisdiction declared today routes into every existing generation without
 * any of them changing. What a generation records instead is the topology it
 * was *created* with, which is what tells an operator the one thing the
 * declaration cannot: a group this generation routes but was not created with
 * has no physical index yet.
 *
 * Legislation has no groups: a country has an index of its own. Through v3
 * the set of countries is open; from v4 on the manifest records it, so the
 * code can name every index the generation consists of.
 *
 * Index creation is Plane's, not this repository's: nothing here calls
 * `CorpusIndexClient.createIndex`. The contract Plane owes a newly routed
 * group is therefore stated rather than enforced here — for every serving and
 * building generation, create `corpusIndexGroupConfig(contract)` for each
 * group's resolved contract (`corpus-index-group-contract.ts`), which is
 * idempotent per group because the id is the group's and creating one group
 * touches no other. A group under a contract other than `base` is also bound
 * and attested per group before anything reads or writes it
 * (`corpus-index-group-enrollment-store.ts`). Until that index exists the
 * generation's projection for that group cannot drain; every other group keeps
 * draining, because a projection attempt is per physical index.
 */

import {
  CASE_LAW_JURISDICTIONS,
  type CaseLawJurisdiction,
  isCaseLawJurisdiction,
} from "@stll/api-contract/case-law-jurisdictions";
import type { PublicLegislationCountry } from "@stll/api-contract/legislation-publication";
import {
  isPublicCountry,
  PUBLIC_COUNTRIES,
  type PublicCountry,
} from "@stll/api-contract/public-country-capability";
import { sha256Hex as hashSha256Hex } from "@stll/sha256/bun";

import {
  CASE_LAW_INDEX_GROUP_NAMES,
  type CASE_LAW_INDEX_GROUP_OF,
  type CASE_LAW_INDEX_GROUP_REHOMES,
  caseLawIndexGroupContractAt,
} from "@/api/lib/legal-search/case-law-index-groups";
import {
  CASE_LAW_RANKING_SIGNAL_FIELDS,
  CASE_LAW_RANKING_SIGNALS_VERSION,
  CASE_LAW_RANKING_STORED_BASE_FIELDS,
  CITATION_AUTHORITY_BUCKETS,
} from "@/api/lib/legal-search/case-law-ranking-signals";
import type { CorpusFamily } from "@/api/lib/legal-search/corpus-generation-contract";
import {
  canonicalCorpusIndexMaturationPeriod,
  COPY_EPOCH_FIELD,
  CORPUS_FINAL_INDEX_CONFIG_VERSION,
  CORPUS_FINAL_INDEX_DOCSTORE_DEFAULT,
  CORPUS_FINAL_INDEX_DOCSTORE_V7,
  CORPUS_FINAL_INDEX_HEAP_SIZE_BYTES,
  CORPUS_FINAL_INDEX_INDEXING_DEFAULT,
  CORPUS_FINAL_INDEX_INDEXING_LEGISLATION_V4,
  CORPUS_FINAL_INDEX_INDEXING_V8,
  CORPUS_FINAL_INDEX_MAX_PARTITIONS,
  CORPUS_FINAL_INDEX_MIN_SHARDS,
  CORPUS_FINAL_INDEX_SPLIT_NUM_DOCS_TARGET,
  CORPUS_INDEX_DATE_INPUT_FORMATS,
  type CorpusIndexConfig,
  type CorpusIndexDocstoreSettings,
  type CorpusIndexIndexingSettings,
  DECISION_TERMS_FIELD,
  DECISION_TERMS_PARTIAL_FIELD,
  DECISION_TIMESTAMP_FIELD,
  FOLDED_TOKENIZER,
  LEGISLATION_PASSAGE_PARTITION_KEY,
  PASSAGE_COUNT_FIELD,
  PASSAGE_KIND_FIELD,
  PASSAGE_KINDS,
  PASSAGE_TITLE_FIELD,
  PROJECTION_GENERATION_FIELD,
  PUBLISHER_KEYWORDS_FIELD,
  PUBLISHER_SUMMARY_FIELD,
  STEM_FIELD_OF,
  VALID_FROM_FIELD,
  VALID_UNTIL_FIELD,
  WINDOW_ERA_FIELD,
} from "@/api/lib/legal-search/corpus-index-config";
import {
  QUICKWIT_V09_BUILD_VERSION,
  QUICKWIT_V093_BUILD_VERSION,
} from "@/api/lib/legal-search/corpus-index-engine-version";
import { deepFreeze } from "@/api/lib/legal-search/deep-freeze";
import {
  caseLawCorpusGenerationOrder,
  CORPUS_INDEX_ID_MAX_LENGTH,
  corpusIndexId,
  corpusIndexPattern,
  isCorpusIndexJurisdiction,
} from "@/api/lib/legal-search/index-naming";

const CORPUS_INDEX_MANIFEST_SCHEMA_VERSION = 1;

type CorpusIndexProjectionContract = {
  documentIdField: "document_id";
  projectionRevisionField: "projection_revision";
  openingField: "is_opening";
};

type CorpusIndexManifestBase = {
  schemaVersion: typeof CORPUS_INDEX_MANIFEST_SCHEMA_VERSION;
  cluster: "q09";
  engine: {
    binaryVersion:
      typeof QUICKWIT_V09_BUILD_VERSION | typeof QUICKWIT_V093_BUILD_VERSION;
    indexConfig: ReturnType<typeof indexConfig>;
  };
};

/**
 * The index group each of a case-law generation's physical indexes was created
 * for, by the jurisdiction it was created for.
 *
 * Partial on purpose, against the rule that a companion map over a union is
 * total: this records what was built, not a policy every union member must
 * answer. A jurisdiction declared after a generation was created has no answer
 * to give here, and demanding one is what froze the route before.
 *
 * Each value is pinned to the group `CASE_LAW_INDEX_GROUP_OF` declares for
 * that jurisdiction, or to the group it is rehomed to, so a group renamed or
 * reassigned in the live declaration stops this snapshot compiling rather
 * than silently re-pointing a generation whose splits already carry the old
 * name.
 */
type CaseLawCreatedIndexes = {
  readonly [
    TJurisdiction in CaseLawJurisdiction
  ]?: CaseLawIndexGroupCreatedFor<TJurisdiction>;
};

/**
 * The groups a jurisdiction's index may have been created under: the one every
 * generation is created with, and the one it is rehomed to from a later
 * generation on.
 */
type CaseLawIndexGroupCreatedFor<TJurisdiction extends CaseLawJurisdiction> =
  | (typeof CASE_LAW_INDEX_GROUP_OF)[TJurisdiction]
  | (TJurisdiction extends keyof typeof CASE_LAW_INDEX_GROUP_REHOMES
      ? (typeof CASE_LAW_INDEX_GROUP_REHOMES)[TJurisdiction]["group"]
      : never);

/**
 * How a case-law generation reaches a physical index: by index group, with the
 * groups it was created with recorded beside the rule.
 *
 * `byJurisdiction` is that creation topology and nothing else. It does not
 * route: `corpusIndexIdFromManifest` derives every id from the live
 * `CASE_LAW_INDEX_GROUP_OF`, so a jurisdiction declared today reaches every
 * generation without one of them changing. It is hashed because it always was
 * and a published digest may never move, and it earns that by answering the
 * one question the live declaration cannot: which groups already have an index
 * under this generation, and which ones Plane still owes one.
 */
type CaseLawManifestRoute = {
  type: "case_law_group";
  byJurisdiction: CaseLawCreatedIndexes;
  /**
   * Absent: every case-law decision projects into the generation, and
   * `byJurisdiction` is only the creation topology. `recorded`: the generation
   * holds only the jurisdictions `byJurisdiction` records. Such a generation
   * is built beside the serving one to give those jurisdictions a new group,
   * never serves the family, and is switched to per jurisdiction by the gated
   * flip (`case-law-serving-flip.ts`). Absent on every earlier generation, so
   * their digests are unchanged.
   */
  scope?: "recorded";
};

/**
 * The topology every generation built so far was created with: the five
 * jurisdictions declared before Hungary. A generation created with another one
 * declares its own; this value may never be edited, because three generations
 * are already serving under the digest it is part of.
 */
const CASE_LAW_INDEXES_CREATED_THROUGH_V7 = {
  type: "case_law_group",
  byJurisdiction: {
    AUT: "aut",
    CZE: "cs_sk",
    EU: "eu",
    POL: "pol",
    SVK: "cs_sk",
  },
} as const satisfies CaseLawManifestRoute;

/**
 * case_law_v8 declares routing for CZE, EU, HUN, POL, and SVK.
 * Other jurisdictions require their own declared routing contract.
 */
const CASE_LAW_INDEXES_CREATED_WITH_V8 = {
  type: "case_law_group",
  byJurisdiction: {
    CZE: "cs_sk",
    EU: "eu",
    HUN: "hun",
    POL: "pol",
    SVK: "cs_sk",
  },
} as const satisfies CaseLawManifestRoute;

/**
 * case_law_v9 is a partial generation: Czech decisions in a group of their own
 * (`cze`), with the provision keys. It records only CZE, so only CZE projects
 * into it.
 */
const CASE_LAW_INDEXES_CREATED_WITH_V9 = {
  type: "case_law_group",
  byJurisdiction: { CZE: "cze" },
  scope: "recorded",
} as const satisfies CaseLawManifestRoute;

/**
 * case_law_v10 is a whole generation, the one that replaces v7 as serving: the
 * jurisdictions v8 was created for, with Czech decisions in the group v9 gave
 * them. SVK stays in `cs_sk`, which from v9 on holds it alone; renaming the
 * group would move a route the SQL id function and every earlier generation
 * already agree on, for a name.
 */
const CASE_LAW_INDEXES_CREATED_WITH_V10 = {
  type: "case_law_group",
  byJurisdiction: {
    CZE: "cze",
    EU: "eu",
    HUN: "hun",
    POL: "pol",
    SVK: "cs_sk",
  },
} as const satisfies CaseLawManifestRoute;

type CaseLawManifestBase = CorpusIndexManifestBase & {
  family: "case_law";
  route: CaseLawManifestRoute;
};

type CaseLawV5Manifest = CaseLawManifestBase & {
  generation: "case_law_v5";
  projection: CorpusIndexProjectionContract & {
    layout: "passage";
    builderVersion: "case-law-passages-v1";
    yearFacetField: "decision_year";
  };
};

/**
 * v5 plus the publisher summary and the stem companions of the two fields a
 * reader's words reach. A new generation rather than fields added to v5: the
 * case-law doc mapping is `strict`, so an index created without a field drops
 * every document that carries it, and the engine never diffs the mapping of an
 * index that already exists. v5 therefore keeps its exact bytes, and with them
 * its manifest digest and every projection fingerprint derived from it, while
 * v6 builds beside it.
 */
type CaseLawV6Manifest = CaseLawManifestBase & {
  generation: "case_law_v6";
  projection: CorpusIndexProjectionContract & {
    layout: "passage";
    builderVersion: "case-law-passages-v2";
    yearFacetField: "decision_year";
    publisherSummaryField: typeof PUBLISHER_SUMMARY_FIELD;
    stemFields: {
      text: (typeof STEM_FIELD_OF)["text"];
      publisherSummary: (typeof STEM_FIELD_OF)[typeof PUBLISHER_SUMMARY_FIELD];
    };
  };
};

/**
 * v6 with the publisher's classification in its own field. v6 has one field
 * for everything a publisher wrote, so a decision with no headnote carries its
 * subject-index terms there instead, and a query matching those terms scores
 * against the field that stands for a written headnote. Splitting them is a
 * mapping change, and the case-law doc mapping is `strict`, so it arrives as a
 * generation: v6 keeps its exact bytes, its digest, and every projection
 * fingerprint derived from it while v7 builds beside it.
 *
 * v7 also carries its own docstore settings and marks `document_id` and
 * `anchor_id` fast; both are fixed at index creation, so they arrive with a
 * generation.
 */
type CaseLawV7Manifest = CaseLawManifestBase & {
  generation: "case_law_v7";
  projection: CorpusIndexProjectionContract & {
    layout: "passage";
    builderVersion: "case-law-passages-v3";
    yearFacetField: "decision_year";
    publisherSummaryField: typeof PUBLISHER_SUMMARY_FIELD;
    keywordsField: typeof PUBLISHER_KEYWORDS_FIELD;
    stemFields: {
      text: (typeof STEM_FIELD_OF)["text"];
      publisherSummary: (typeof STEM_FIELD_OF)[typeof PUBLISHER_SUMMARY_FIELD];
    };
  };
};

/**
 * v7's documents under a longer commit window and maturation, with a queryable
 * passage identity and `text_stem` recorded without positions. These contracts
 * arrive with a generation; v7 keeps its exact bytes and digest.
 */
type CaseLawV8Manifest = CaseLawManifestBase & {
  generation: "case_law_v8";
  projection: CorpusIndexProjectionContract & {
    layout: "passage";
    builderVersion: "case-law-passages-v4";
    yearFacetField: "decision_year";
    publisherSummaryField: typeof PUBLISHER_SUMMARY_FIELD;
    keywordsField: typeof PUBLISHER_KEYWORDS_FIELD;
    stemFields: {
      text: (typeof STEM_FIELD_OF)["text"];
      publisherSummary: (typeof STEM_FIELD_OF)[typeof PUBLISHER_SUMMARY_FIELD];
    };
  };
};

/**
 * v8's documents for the jurisdictions v9 records, under the same mapping and
 * builder. A generation rather than a mapping change on v8 because the index
 * of a new group is created from the group contract and an index already
 * created never gets a field added.
 */
type CaseLawV9Manifest = Omit<CaseLawV8Manifest, "generation"> & {
  generation: "case_law_v9";
};

/**
 * What a generation that carries ranking signals writes on every passage, and
 * how the authority is quantized. Hashed with the manifest, so a different
 * bucket count or field set is a different generation.
 */
type CaseLawRankingSignalsContract = {
  version: typeof CASE_LAW_RANKING_SIGNALS_VERSION;
  citationAuthorityBuckets: typeof CITATION_AUTHORITY_BUCKETS;
  fields: typeof CASE_LAW_RANKING_SIGNAL_FIELDS;
  storedBaseFields: typeof CASE_LAW_RANKING_STORED_BASE_FIELDS;
};

/**
 * v9's mapping for every jurisdiction, plus the signals a search blends by,
 * stored on every passage (`case-law-ranking-signals.ts`), so the engine's
 * hits carry what the per-candidate PostgreSQL read used to. The doc mapping
 * is `strict` and an index never gains a field after it is created, so the
 * signals arrive with a generation.
 */
type CaseLawV10Manifest = CaseLawManifestBase & {
  generation: "case_law_v10";
  projection: CorpusIndexProjectionContract & {
    layout: "passage";
    builderVersion: "case-law-passages-v5";
    yearFacetField: "decision_year";
    publisherSummaryField: typeof PUBLISHER_SUMMARY_FIELD;
    keywordsField: typeof PUBLISHER_KEYWORDS_FIELD;
    stemFields: {
      text: (typeof STEM_FIELD_OF)["text"];
      publisherSummary: (typeof STEM_FIELD_OF)[typeof PUBLISHER_SUMMARY_FIELD];
    };
    rankingSignals: CaseLawRankingSignalsContract;
  };
};

/**
 * Where a generation writes a decision's whole terms, their prefix mark, and
 * whether opening passages sit in splits of their own (`own_splits`, the
 * opening partition key) or share splits with every other passage
 * (`shared_splits`). The engine scores the field with per-split statistics, so
 * the layout decides what its BM25 counts as the corpus.
 */
type CaseLawDecisionTermsContract = {
  field: typeof DECISION_TERMS_FIELD;
  partialField: typeof DECISION_TERMS_PARTIAL_FIELD;
  openingPassages: CaseLawOpeningPassageLayout;
};

type CaseLawOpeningPassageLayout = "own_splits" | "shared_splits";

/**
 * v10 plus one decision-level field: the decision's terms on its opening
 * passage (`DECISION_TERMS_FIELD`), so the engine can rank decisions rather
 * than passages. Mapped like `text_stem` (frequencies, field norms, the folded
 * tokenizer, not stored); the mapping is `strict` and fixed at index creation,
 * so the field arrives with a generation and v10 keeps its bytes.
 */
type CaseLawV11Manifest = CaseLawManifestBase & {
  generation: "case_law_v11";
  projection: Omit<CaseLawV10Manifest["projection"], "builderVersion"> & {
    builderVersion: "case-law-passages-v6";
    decisionTerms: CaseLawDecisionTermsContract & {
      openingPassages: "own_splits";
    };
  };
};

/**
 * v11's documents with opening passages sharing splits with the rest, for
 * Czech decisions only: the other arm of the comparison that decides the
 * opening partition, built beside v11 on one route and compared on the same
 * queries. Partial, so it never serves the family; it is retired once the
 * comparison is read.
 */
type CaseLawV12Manifest = Omit<
  CaseLawV11Manifest,
  "generation" | "projection"
> & {
  generation: "case_law_v12";
  projection: Omit<CaseLawV11Manifest["projection"], "decisionTerms"> & {
    decisionTerms: CaseLawDecisionTermsContract & {
      openingPassages: "shared_splits";
    };
  };
};

/** Where a generation writes which of a decision's passages a document is. */
type CaseLawPassageKindContract = {
  field: typeof PASSAGE_KIND_FIELD;
  values: typeof PASSAGE_KINDS;
};

/**
 * v11's passages for United States decisions only: the generation a US load is
 * built into offline, beside the serving one, and switched to by the gated
 * flip. A flipped reader sees the same text, filters and ranking inputs;
 * partial, so it never serves the family.
 *
 * Beyond v11 each document names its passage kind, which is the generation's
 * one partition and one tag, and the epoch of its copy. Which copies a reader
 * accepts by that epoch is never part of this manifest: the manifest is
 * hashed into every fingerprint, so a rule stated here could only change with
 * a rebuild.
 */
type CaseLawV13Manifest = CaseLawManifestBase & {
  generation: "case_law_v13";
  projection: Omit<CaseLawV11Manifest["projection"], "builderVersion"> & {
    builderVersion: "case-law-passages-v7";
    passageKind: CaseLawPassageKindContract;
    copyEpochField: typeof COPY_EPOCH_FIELD;
  };
};

type LegislationV2Manifest = CorpusIndexManifestBase & {
  family: "legislation";
  generation: "legislation_v2";
  projection: CorpusIndexProjectionContract & {
    layout: "document";
    builderVersion: "legislation-document-v1";
  };
  // The routing rule is fixed while the jurisdiction set is deliberately
  // open: adding a corpus creates another jurisdiction index without changing
  // the manifest. Plane decides which jurisdictions to build and when.
  route: { type: "jurisdiction" };
};

/** legislation_v2's documents under v8's commit window and maturation. */
type LegislationV3Manifest = Omit<LegislationV2Manifest, "generation"> & {
  generation: "legislation_v3";
};

/**
 * The days a generation's window fields are written against. `floor` and
 * `ceiling` stand for "always" and "until further notice", inside the engine's
 * date range; `horizon` is the day the window eras are split at.
 *
 * Part of the manifest, because a document written under one set of days and
 * read under another would answer for the wrong dates.
 */
export type LegislationIndexWindowContract = {
  fromField: typeof VALID_FROM_FIELD;
  untilField: typeof VALID_UNTIL_FIELD;
  eraField: typeof WINDOW_ERA_FIELD;
  floor: string;
  ceiling: string;
  horizon: string;
};

/**
 * A legislation generation that records its countries: each has an index of
 * its own, named by its suffix here, and nothing else is written to the
 * generation or read from it. Recorded in the manifest, so the set is part of
 * the generation's identity: a further country needs a further generation.
 */
type RecordedLegislationRoute = {
  type: "recorded_jurisdiction";
  byJurisdiction: {
    readonly [TCountry in PublicCountry]?: Lowercase<TCountry>;
  };
};

/**
 * Two kinds of document per stored version of a statute or a section, for the
 * countries its route records, as case_law_v13 writes a decision: one opening
 * document with the title and the identifiers, and body passages of the
 * case-law chunker with the stored text and the version's title.
 *
 * Each document stores its copy's identity and epoch, so a hit proves which
 * copy it comes from; states its validity window on the engine's timestamp
 * field, so a read for a date skips the splits of texts that ended before it;
 * and holds its stems in its own language.
 */
type LegislationV4Manifest = CorpusIndexManifestBase & {
  family: "legislation";
  generation: "legislation_v4";
  // The passage kind tells an opening apart, so no opening flag is mapped.
  projection: Omit<CorpusIndexProjectionContract, "openingField"> & {
    layout: "passage";
    builderVersion: "legislation-passages-v1";
    textStemField: (typeof STEM_FIELD_OF)["text"];
    copyEpochField: typeof COPY_EPOCH_FIELD;
    passageKind: CaseLawPassageKindContract;
    window: LegislationIndexWindowContract;
  };
  route: RecordedLegislationRoute;
};

export type CorpusIndexManifest =
  | CaseLawV5Manifest
  | CaseLawV6Manifest
  | CaseLawV7Manifest
  | CaseLawV8Manifest
  | CaseLawV9Manifest
  | CaseLawV10Manifest
  | CaseLawV11Manifest
  | CaseLawV12Manifest
  | CaseLawV13Manifest
  | LegislationV2Manifest
  | LegislationV3Manifest
  | LegislationV4Manifest;
export type CorpusIndexManifestGeneration = CorpusIndexManifest["generation"];

export type CorpusRevisionRetrieval =
  | {
      type: "stored";
      field: CorpusIndexProjectionContract["projectionRevisionField"];
    }
  | {
      type: "query_only";
      field: CorpusIndexProjectionContract["projectionRevisionField"];
    };

export const corpusIndexRevisionRetrieval = (
  manifest: CorpusIndexManifest,
): CorpusRevisionRetrieval => {
  const field = manifest.projection.projectionRevisionField;
  const mapping = manifest.engine.indexConfig.doc_mapping.field_mappings.find(
    (entry) => entry.name === field,
  );
  if (mapping === undefined) {
    return panic(
      `Corpus manifest does not map its projection revision field: ${manifest.generation}/${field}`,
    );
  }
  return mapping.stored
    ? { type: "stored", field }
    : { type: "query_only", field };
};

/** The generation marker exists only on mappings that can filter its origin. */
export const corpusIndexGenerationField = (
  manifest: CorpusIndexManifest,
): typeof PROJECTION_GENERATION_FIELD | null =>
  manifest.engine.indexConfig.doc_mapping.field_mappings.some(
    ({ name, indexed }) => name === PROJECTION_GENERATION_FIELD && indexed,
  )
    ? PROJECTION_GENERATION_FIELD
    : null;

type CorpusIndexFieldMapping =
  CorpusIndexConfig["doc_mapping"]["field_mappings"][number];

const rawField = (
  name: string,
  options: { stored: boolean; fast: boolean },
): CorpusIndexFieldMapping => ({
  name,
  type: "text",
  tokenizer: "raw",
  indexed: true,
  stored: options.stored,
  fast: options.fast,
  record: "basic",
  fieldnorms: false,
});

const dateField = (name: string): CorpusIndexFieldMapping => ({
  name,
  type: "datetime",
  indexed: true,
  stored: false,
  fast: true,
  input_formats: CORPUS_INDEX_DATE_INPUT_FORMATS,
  fast_precision: "seconds",
  output_format: "rfc3339",
});

/**
 * The stem companion of a full-text field, derived from that field rather than
 * restated beside it: same tokenizer, positions and fieldnorms, or a stem hit
 * would phrase-match and score on different terms than the field it stands in
 * for. Only the name and the docstore differ, because nothing reads a stem
 * back. Deriving it is what makes the two impossible to drift apart; a copied
 * literal would need a test to notice.
 */
const stemCompanionField = (
  surface: CorpusIndexFieldMapping,
  name: string,
): CorpusIndexFieldMapping => ({ ...surface, name, stored: false });

/** Mark mapped fields fast; panics on a name the mapping does not declare. */
const withFastFields = (
  fields: CorpusIndexFieldMapping[],
  names: readonly string[],
): CorpusIndexFieldMapping[] => {
  const mapped = new Set(fields.map(({ name }) => name));
  const missing = names.filter((name) => !mapped.has(name));
  if (missing.length > 0) {
    return panic(`Cannot make unmapped fields fast: ${missing.join(", ")}`);
  }
  const fast = new Set(names);
  return fields.map((field) =>
    fast.has(field.name) ? { ...field, fast: true } : field,
  );
};

/** Words a reader's query reaches, under the one language-neutral tokenizer. */
const fullTextField = (
  name: string,
  { stored }: { stored: boolean },
): CorpusIndexFieldMapping => ({
  name,
  type: "text",
  tokenizer: FOLDED_TOKENIZER.name,
  record: "position",
  fieldnorms: true,
  indexed: true,
  stored,
  fast: false,
});

const unsignedIntegerField = (name: string): CorpusIndexFieldMapping => ({
  name,
  type: "u64",
  indexed: false,
  stored: false,
  fast: true,
  coerce: true,
  output_format: "number",
});

const openingField = (name: string): CorpusIndexFieldMapping => ({
  name,
  type: "bool",
  indexed: true,
  stored: false,
  fast: false,
});

const commonFields = (): CorpusIndexFieldMapping[] => [
  rawField("document_id", { stored: true, fast: false }),
  // Exact cleanup queries and the standing orphan-revision census need this
  // attempt identity in the columnar store. It is never returned to readers.
  rawField("projection_revision", { stored: false, fast: true }),
  rawField("jurisdiction", { stored: false, fast: true }),
  rawField("document_type", { stored: false, fast: true }),
  rawField("source", { stored: false, fast: true }),
  rawField("language", { stored: false, fast: true }),
  fullTextField("title", { stored: false }),
  fullTextField("text", { stored: true }),
  openingField("is_opening"),
];

type IndexConfigOptions = {
  fieldMappings: CorpusIndexFieldMapping[];
  tagFields: string[];
  timestampField?: string;
  /** Required per generation: the engine fixes these at index creation. */
  docstore: CorpusIndexDocstoreSettings;
  /** Required per generation: part of the identity a manifest digests. */
  indexing: CorpusIndexIndexingSettings;
  /**
   * What a bare free-text term reaches. Only a field written once per document
   * belongs here: under a passage layout a field repeated across a document's
   * passages lets one document answer a broad query with as many hits as it
   * has passages.
   */
  defaultSearchFields: string[];
  /** Absent on every generation before v11, so their digests keep their bytes. */
  partitionKey?:
    | typeof CASE_LAW_OPENING_PARTITION_KEY
    | typeof PASSAGE_KIND_FIELD
    | typeof LEGISLATION_PASSAGE_PARTITION_KEY;
};

/**
 * The partition key that gives opening passages splits of their own. The
 * engine computes BM25's document count and average field length per split
 * over every document in it; a field only the opening passage carries would
 * otherwise be scored against statistics counted over every passage. The
 * flag has two values, so the key makes two partitions.
 */
export const CASE_LAW_OPENING_PARTITION_KEY = "is_opening";
export const CASE_LAW_OPENING_PARTITION_COUNT = 2;

const indexConfig = ({
  fieldMappings,
  tagFields,
  timestampField,
  docstore,
  indexing,
  defaultSearchFields,
  partitionKey,
}: IndexConfigOptions) =>
  ({
    version: CORPUS_FINAL_INDEX_CONFIG_VERSION,
    doc_mapping: {
      mode: "strict",
      field_mappings: fieldMappings,
      tokenizers: [FOLDED_TOKENIZER],
      tag_fields: tagFields,
      timestamp_field: timestampField ?? null,
      ...(partitionKey === undefined ? {} : { partition_key: partitionKey }),
      max_num_partitions: CORPUS_FINAL_INDEX_MAX_PARTITIONS,
      index_field_presence: false,
      store_document_size: false,
      store_source: false,
    },
    indexing_settings: {
      merge_policy: indexing.mergePolicy,
      commit_timeout_secs: indexing.commitTimeoutSecs,
      docstore_blocksize: docstore.blocksize,
      docstore_compression_level: docstore.compressionLevel,
      split_num_docs_target:
        indexing.splitNumDocsTarget ?? CORPUS_FINAL_INDEX_SPLIT_NUM_DOCS_TARGET,
      resources: { heap_size: CORPUS_FINAL_INDEX_HEAP_SIZE_BYTES },
    },
    ingest_settings: { min_shards: CORPUS_FINAL_INDEX_MIN_SHARDS },
    search_settings: { default_search_fields: defaultSearchFields },
    retention: null,
  }) satisfies Omit<CorpusIndexConfig, "index_id">;

const CASE_NUMBER_FIELD = "case_number";
const ECLI_FIELD = "ecli";

const caseLawFields = (): CorpusIndexFieldMapping[] => [
  ...commonFields(),
  {
    name: "anchor_id",
    type: "text",
    indexed: false,
    stored: true,
    fast: false,
    fieldnorms: false,
  },
  rawField(CASE_NUMBER_FIELD, { stored: false, fast: false }),
  rawField("court", { stored: false, fast: true }),
  dateField("decision_date"),
  // Quickwit 0.9 supports only fixed, not calendar, date-histogram
  // intervals. The projection emits this exact civil year on the one
  // opening passage only, avoiding both leap-year drift and per-passage
  // fast-field duplication for browse facets.
  unsignedIntegerField("decision_year"),
  {
    ...dateField(DECISION_TIMESTAMP_FIELD),
    fast_precision: "seconds",
  },
  rawField(ECLI_FIELD, { stored: false, fast: false }),
];

const CASE_LAW_TAG_FIELDS = [
  "jurisdiction",
  "document_type",
  "source",
  "court",
  "language",
];

const CASE_LAW_V5_INDEX_CONFIG = deepFreeze(
  structuredClone(
    indexConfig({
      fieldMappings: caseLawFields(),
      tagFields: [...CASE_LAW_TAG_FIELDS],
      timestampField: DECISION_TIMESTAMP_FIELD,
      docstore: CORPUS_FINAL_INDEX_DOCSTORE_DEFAULT,
      indexing: CORPUS_FINAL_INDEX_INDEXING_DEFAULT,
      defaultSearchFields: ["title", "text"],
    }),
  ),
);

const caseLawV6Fields = (): CorpusIndexFieldMapping[] => {
  const base = caseLawFields();
  const text =
    base.find((field) => field.name === "text") ??
    panic("Case-law fields no longer map `text`");
  // The summary is prose a reader quotes from, so it is mapped exactly like
  // the body text: positions for adjacency, fieldnorms for BM25. Not stored,
  // because the line a reader sees comes from Postgres; not fast, because
  // nothing filters, sorts or aggregates on it.
  const publisherSummary: CorpusIndexFieldMapping = {
    ...text,
    name: PUBLISHER_SUMMARY_FIELD,
    stored: false,
  };
  return [
    ...base,
    publisherSummary,
    stemCompanionField(text, STEM_FIELD_OF.text),
    stemCompanionField(
      publisherSummary,
      STEM_FIELD_OF[PUBLISHER_SUMMARY_FIELD],
    ),
  ];
};

const CASE_LAW_V6_INDEX_CONFIG = deepFreeze(
  structuredClone(
    indexConfig({
      fieldMappings: caseLawV6Fields(),
      tagFields: [...CASE_LAW_TAG_FIELDS],
      timestampField: DECISION_TIMESTAMP_FIELD,
      docstore: CORPUS_FINAL_INDEX_DOCSTORE_DEFAULT,
      indexing: CORPUS_FINAL_INDEX_INDEXING_DEFAULT,
      // Unchanged from v5, and the summary is deliberately not added.
      //
      // A default search field decides what a *bare* term matches, and a hit
      // is a passage whose stored `text` is what a reader — or the research
      // answer runner — is handed as the excerpt that matched. A summary-only
      // match would return the opening passage with text that does not carry
      // the terms at all. The summary and the stem fields are therefore named
      // explicitly by the query builder, which knows it is asking for them,
      // and never reached by a term that did not ask.
      defaultSearchFields: ["title", "text"],
    }),
  ),
);

/** Fields v7 marks fast in addition to stored; both are raw-normalized ids. */
const CASE_LAW_V7_FAST_ID_FIELDS = ["document_id", "anchor_id"];

const caseLawV7Fields = (): CorpusIndexFieldMapping[] => {
  const base = withFastFields(caseLawV6Fields(), CASE_LAW_V7_FAST_ID_FIELDS);
  const headnote =
    base.find((field) => field.name === PUBLISHER_SUMMARY_FIELD) ??
    panic("Case-law fields no longer map the headnote");
  // The headnote's tokenizer and positions, so the same phrase matches the
  // same way, minus the fieldnorms: a classification is a handful of terms and
  // BM25 length normalization would let it outscore a sentence a publisher
  // wrote for the same word. Not stored and not fast for the headnote's
  // reasons: nothing reads it back, nothing filters or sorts on it.
  return [
    ...base,
    { ...headnote, name: PUBLISHER_KEYWORDS_FIELD, fieldnorms: false },
  ];
};

const CASE_LAW_V7_INDEX_CONFIG = deepFreeze(
  structuredClone(
    indexConfig({
      fieldMappings: caseLawV7Fields(),
      tagFields: [...CASE_LAW_TAG_FIELDS],
      timestampField: DECISION_TIMESTAMP_FIELD,
      docstore: CORPUS_FINAL_INDEX_DOCSTORE_V7,
      indexing: CORPUS_FINAL_INDEX_INDEXING_DEFAULT,
      // Unchanged from v6, for the reason stated there: a hit is a passage and
      // its stored `text` is the excerpt that stands for the match, so a field
      // written to the opening passage only is named by the query builder or
      // not matched at all.
      defaultSearchFields: ["title", "text"],
    }),
  ),
);

/**
 * v7's fields with a stored, indexed passage identity for exact highlight
 * batches and `text_stem` recorded without positions. A phrase still
 * runs on `text` and `title`; the query builder reads which fields record
 * positions off this mapping (`corpusIndexPositionalFields`) and never sends
 * a phrase to one that does not, which the engine would reject.
 */
const caseLawV8Fields = (): CorpusIndexFieldMapping[] => {
  const base = caseLawV7Fields();
  if (!base.some(({ name }) => name === STEM_FIELD_OF.text)) {
    return panic("Case-law fields no longer map the text stem companion");
  }
  return [
    ...base.map((field) =>
      field.name === STEM_FIELD_OF.text
        ? { ...field, record: "freq" as const }
        : field,
    ),
    rawField("chunk_id", { stored: true, fast: false }),
  ];
};

const CASE_LAW_V8_INDEX_CONFIG = deepFreeze(
  structuredClone(
    indexConfig({
      fieldMappings: caseLawV8Fields(),
      tagFields: [...CASE_LAW_TAG_FIELDS],
      timestampField: DECISION_TIMESTAMP_FIELD,
      docstore: CORPUS_FINAL_INDEX_DOCSTORE_V7,
      indexing: CORPUS_FINAL_INDEX_INDEXING_V8,
      // Unchanged from v7, for the reason stated at v6.
      defaultSearchFields: ["title", "text"],
    }),
  ),
);

/** v8's fields with the passage's revision stored, so a hit names its copy. */
const caseLawV8FieldsWithStoredRevision = (): CorpusIndexFieldMapping[] =>
  caseLawV8Fields().map((field) =>
    field.name === "projection_revision" ? { ...field, stored: true } : field,
  );

const CASE_LAW_V9_INDEX_CONFIG = deepFreeze(
  structuredClone(
    indexConfig({
      fieldMappings: [
        ...caseLawV8FieldsWithStoredRevision(),
        rawField(PROJECTION_GENERATION_FIELD, { stored: false, fast: false }),
      ],
      tagFields: [...CASE_LAW_TAG_FIELDS],
      timestampField: DECISION_TIMESTAMP_FIELD,
      docstore: CORPUS_FINAL_INDEX_DOCSTORE_V7,
      indexing: CORPUS_FINAL_INDEX_INDEXING_V8,
      defaultSearchFields: ["title", "text"],
    }),
  ),
);

/** A field a hit carries back and nothing queries. */
const storedOnlyField = (
  name: string,
  kind: "text" | "u64" | "bool",
): CorpusIndexFieldMapping => {
  switch (kind) {
    case "text":
      return {
        name,
        type: kind,
        indexed: false,
        stored: true,
        fast: false,
        fieldnorms: false,
      };
    case "u64":
      return {
        name,
        type: kind,
        indexed: false,
        stored: true,
        fast: false,
        coerce: true,
        output_format: "number",
      };
    case "bool":
      return { name, type: kind, indexed: false, stored: true, fast: false };
    default:
      kind satisfies never;
      return panic(`Unhandled stored field kind: ${String(kind)}`);
  }
};

/**
 * v8's fields with the revision stored, as v9 has it, the court and
 * jurisdiction stored, so a hit names them, and the ranking signals mapped as
 * stored-only fields. Everything else keeps v8's mapping exactly: the court
 * stays a raw, indexed, fast tag. v9's generation marker is not mapped: it
 * tells an attached partial generation's documents apart from the serving
 * one's, and a whole generation is never the attached one.
 */
const caseLawV10Fields = (): CorpusIndexFieldMapping[] => {
  const storedBase = new Set<string>(CASE_LAW_RANKING_STORED_BASE_FIELDS);
  const base = caseLawV8FieldsWithStoredRevision();
  const unmapped = [...storedBase].filter(
    (name) => !base.some((field) => field.name === name),
  );
  if (unmapped.length > 0) {
    return panic(`Case-law fields no longer map ${unmapped.join(", ")}`);
  }
  return [
    ...base.map((field) =>
      storedBase.has(field.name) ? { ...field, stored: true } : field,
    ),
    storedOnlyField(
      CASE_LAW_RANKING_SIGNAL_FIELDS.citationAuthorityBucket,
      "u64",
    ),
    storedOnlyField(CASE_LAW_RANKING_SIGNAL_FIELDS.courtId, "text"),
    storedOnlyField(CASE_LAW_RANKING_SIGNAL_FIELDS.languageGroupKey, "text"),
    storedOnlyField(CASE_LAW_RANKING_SIGNAL_FIELDS.languageGroupShared, "bool"),
    storedOnlyField(CASE_LAW_RANKING_SIGNAL_FIELDS.passageCount, "u64"),
  ];
};

const CASE_LAW_V10_INDEX_CONFIG = deepFreeze(
  structuredClone(
    indexConfig({
      fieldMappings: caseLawV10Fields(),
      tagFields: [...CASE_LAW_TAG_FIELDS],
      timestampField: DECISION_TIMESTAMP_FIELD,
      docstore: CORPUS_FINAL_INDEX_DOCSTORE_V7,
      indexing: CORPUS_FINAL_INDEX_INDEXING_V8,
      defaultSearchFields: ["title", "text"],
    }),
  ),
);

/**
 * v10's fields plus the decision's terms and their prefix mark. The terms
 * field is v10's `text_stem` mapping under another name, derived rather than
 * restated: the same folding tokenizer, frequencies without positions (a
 * phrase still runs on a passage's `text`), field norms on, so BM25 normalizes
 * by the decision's length, and not stored, as nothing reads it back. The mark
 * is indexed so a count finds every decision written as a prefix, and stored
 * so a hit can say so.
 */
const caseLawV11Fields = (): CorpusIndexFieldMapping[] => {
  const base = caseLawV10Fields();
  const textStem =
    base.find(({ name }) => name === STEM_FIELD_OF.text) ??
    panic("Case-law fields no longer map the text stem companion");
  return [
    ...base,
    { ...textStem, name: DECISION_TERMS_FIELD },
    {
      name: DECISION_TERMS_PARTIAL_FIELD,
      type: "bool",
      indexed: true,
      stored: true,
      fast: false,
    },
  ];
};

const caseLawV11IndexConfig = (
  openingPassages: CaseLawOpeningPassageLayout,
  fieldMappings: CorpusIndexFieldMapping[],
) =>
  indexConfig({
    fieldMappings,
    tagFields: [...CASE_LAW_TAG_FIELDS],
    timestampField: DECISION_TIMESTAMP_FIELD,
    docstore: CORPUS_FINAL_INDEX_DOCSTORE_V7,
    indexing: CORPUS_FINAL_INDEX_INDEXING_V8,
    // Unchanged, for the reason stated at v6: the decision's terms live on
    // its opening passage only, so a query names them or never reaches them.
    defaultSearchFields: ["title", "text"],
    ...(openingPassages === "own_splits"
      ? { partitionKey: CASE_LAW_OPENING_PARTITION_KEY }
      : {}),
  });

const CASE_LAW_V11_INDEX_CONFIG = deepFreeze(
  structuredClone(caseLawV11IndexConfig("own_splits", caseLawV11Fields())),
);

const CASE_LAW_V12_INDEX_CONFIG = deepFreeze(
  structuredClone(
    caseLawV11IndexConfig("shared_splits", [
      ...caseLawV11Fields(),
      // A partial generation marks its documents' origin, as v9 does.
      rawField(PROJECTION_GENERATION_FIELD, { stored: false, fast: false }),
    ]),
  ),
);

/** The Czech decisions the opening-partition comparison is read on. */
const CASE_LAW_INDEXES_CREATED_WITH_V12 = {
  type: "case_law_group",
  byJurisdiction: { CZE: "cze" },
  scope: "recorded",
} as const satisfies CaseLawManifestRoute;

/**
 * The epoch that orders a decision's copies: fast, because the engine answers
 * a range over fast fields only; indexed for an exact term; and stored, so a
 * hit names the copy it comes from.
 */
const copyEpochField = (): CorpusIndexFieldMapping => ({
  name: COPY_EPOCH_FIELD,
  type: "u64",
  indexed: true,
  stored: true,
  fast: true,
  coerce: true,
  output_format: "number",
});

/**
 * v11's fields, the origin marker a flipped reader filters an attached
 * generation on, the passage kind and the copy's epoch. The docket number and
 * the ECLI leave: no query names either field, the title holds the docket and
 * Postgres answers an identifier. The anchor leaves the columnar store: every
 * reader takes it from the stored hit. The timestamp and the kind are stored,
 * so a hit names its copy's day and its own kind, and an excerpt read can keep
 * to the splits holding both.
 */
const caseLawV13Fields = (): CorpusIndexFieldMapping[] => [
  ...caseLawV11Fields().flatMap((field) => {
    switch (field.name) {
      case CASE_NUMBER_FIELD:
      case ECLI_FIELD:
        return [];
      case "anchor_id":
        return [{ ...field, fast: false }];
      case DECISION_TIMESTAMP_FIELD:
        return [{ ...field, stored: true }];
      default:
        return [field];
    }
  }),
  rawField(PROJECTION_GENERATION_FIELD, { stored: false, fast: false }),
  rawField(PASSAGE_KIND_FIELD, { stored: true, fast: false }),
  copyEpochField(),
];

const CASE_LAW_V13_INDEX_CONFIG = deepFreeze(
  structuredClone(
    indexConfig({
      fieldMappings: caseLawV13Fields(),
      // One country, one language and a handful of sources: the other
      // generations' tags would sit on every split and prune none.
      tagFields: [PASSAGE_KIND_FIELD],
      timestampField: DECISION_TIMESTAMP_FIELD,
      docstore: CORPUS_FINAL_INDEX_DOCSTORE_V7,
      indexing: CORPUS_FINAL_INDEX_INDEXING_V8,
      defaultSearchFields: ["title", "text"],
      partitionKey: PASSAGE_KIND_FIELD,
    }),
  ),
);

/** The United States decisions, in the group they hold in every generation. */
const CASE_LAW_INDEXES_CREATED_WITH_V13 = {
  type: "case_law_group",
  byJurisdiction: { USA: "usa" },
  scope: "recorded",
} as const satisfies CaseLawManifestRoute;

/**
 * The countries legislation_v4 holds: every one whose statutes are public,
 * and the United States, whose statutes are not public yet. The index ids,
 * the routes a flip needs proven, the routes the seeding walk covers and the
 * rows projected into the generation all derive from this record. It does not
 * compile without a country the public search offers, since a reader of that
 * country would find nothing in this generation.
 */
const LEGISLATION_INDEXES_CREATED_WITH_V4 = {
  type: "recorded_jurisdiction",
  byJurisdiction: { CZE: "cze", SVK: "svk", USA: "usa" },
} as const satisfies RecordedLegislationRoute & {
  byJurisdiction: Record<PublicLegislationCountry, string>;
};

const legislationFields = (): CorpusIndexFieldMapping[] => [
  ...commonFields(),
  rawField("status", { stored: false, fast: true }),
  dateField("effective_date"),
  dateField("version_valid_from"),
  dateField("version_valid_to"),
  rawField("eli", { stored: false, fast: false }),
];

const LEGISLATION_TAG_FIELDS = [
  "jurisdiction",
  "document_type",
  "source",
  "status",
  "language",
];

const LEGISLATION_V2_INDEX_CONFIG = deepFreeze(
  structuredClone(
    indexConfig({
      fieldMappings: legislationFields(),
      docstore: CORPUS_FINAL_INDEX_DOCSTORE_DEFAULT,
      indexing: CORPUS_FINAL_INDEX_INDEXING_DEFAULT,
      tagFields: [...LEGISLATION_TAG_FIELDS],
      defaultSearchFields: ["title", "text"],
    }),
  ),
);

const LEGISLATION_V3_INDEX_CONFIG = deepFreeze(
  structuredClone(
    indexConfig({
      fieldMappings: legislationFields(),
      docstore: CORPUS_FINAL_INDEX_DOCSTORE_DEFAULT,
      indexing: CORPUS_FINAL_INDEX_INDEXING_V8,
      tagFields: [...LEGISLATION_TAG_FIELDS],
      defaultSearchFields: ["title", "text"],
    }),
  ),
);

/**
 * Every field of legislation_v4 by name. Keyed, so the builder's document type
 * is checked against it in both directions: a field mapped here and not
 * written, or written and not mapped, does not compile.
 *
 * The full-text fields share one tokenizer that only lowercases and folds
 * diacritics, because one that stemmed would stem every country's text under
 * one language. What depends on the language is the stem companion, filled by
 * the stemmer of the document's own language.
 *
 * Raw fields are filtered by exact value and aggregated nowhere, so none is
 * fast but the revision, which the standing census counts.
 */
const LEGISLATION_V4_FIELD_MAPPINGS = {
  document_id: (name) => rawField(name, { stored: true, fast: false }),
  chunk_id: (name) => rawField(name, { stored: true, fast: false }),
  projection_revision: (name) => rawField(name, { stored: true, fast: true }),
  [PROJECTION_GENERATION_FIELD]: (name) =>
    rawField(name, { stored: true, fast: false }),
  [COPY_EPOCH_FIELD]: () => copyEpochField(),
  [PASSAGE_COUNT_FIELD]: (name) => storedOnlyField(name, "u64"),
  [PASSAGE_KIND_FIELD]: (name) =>
    rawField(name, { stored: false, fast: false }),
  jurisdiction: (name) => rawField(name, { stored: false, fast: false }),
  document_type: (name) => rawField(name, { stored: false, fast: false }),
  source: (name) => rawField(name, { stored: false, fast: false }),
  language: (name) => rawField(name, { stored: false, fast: false }),
  status: (name) => rawField(name, { stored: false, fast: false }),
  title: (name) => fullTextField(name, { stored: false }),
  text: (name) => fullTextField(name, { stored: true }),
  [STEM_FIELD_OF.text]: (name) => ({
    ...stemCompanionField(fullTextField("text", { stored: true }), name),
    record: "freq",
  }),
  [PASSAGE_TITLE_FIELD]: (name) => fullTextField(name, { stored: false }),
  effective_date: dateField,
  [VALID_FROM_FIELD]: dateField,
  [VALID_UNTIL_FIELD]: dateField,
  [WINDOW_ERA_FIELD]: (name) => rawField(name, { stored: false, fast: false }),
} as const satisfies Record<string, (name: string) => CorpusIndexFieldMapping>;

export type LegislationV4Field = keyof typeof LEGISLATION_V4_FIELD_MAPPINGS;

const LEGISLATION_V4_INDEX_CONFIG = deepFreeze(
  structuredClone(
    indexConfig({
      fieldMappings: Object.entries(LEGISLATION_V4_FIELD_MAPPINGS).map(
        ([name, mapping]) => mapping(name),
      ),
      // The country, so an unscoped search skips the splits of a country it
      // does not cover; the kind, so an opening scan skips every body split.
      // A type, status, source or language is on every split of its country
      // and would skip none.
      tagFields: ["jurisdiction", PASSAGE_KIND_FIELD, WINDOW_ERA_FIELD],
      timestampField: VALID_UNTIL_FIELD,
      docstore: CORPUS_FINAL_INDEX_DOCSTORE_V7,
      indexing: CORPUS_FINAL_INDEX_INDEXING_LEGISLATION_V4,
      // A bare term reaches the opening's title, and a body passage's text
      // and its version's title, so a query naming the act and asking about
      // its text matches within one passage.
      defaultSearchFields: ["title", "text", PASSAGE_TITLE_FIELD],
      // Openings apart from body passages, so the ranking scan opens no body
      // split; texts that ended long ago apart from the rest, so a change
      // rewrites splits of the other era only, and a read for a later day
      // opens none of theirs.
      partitionKey: LEGISLATION_PASSAGE_PARTITION_KEY,
    }),
  ),
);

const LEGISLATION_V4_WINDOW = {
  fromField: VALID_FROM_FIELD,
  untilField: VALID_UNTIL_FIELD,
  eraField: WINDOW_ERA_FIELD,
  floor: "1700-01-01",
  ceiling: "2200-01-01",
  horizon: "2027-01-01",
} as const satisfies LegislationIndexWindowContract;

export const CORPUS_INDEX_MANIFESTS = deepFreeze({
  case_law_v5: {
    schemaVersion: CORPUS_INDEX_MANIFEST_SCHEMA_VERSION,
    family: "case_law",
    generation: "case_law_v5",
    cluster: "q09",
    engine: {
      binaryVersion: QUICKWIT_V09_BUILD_VERSION,
      indexConfig: CASE_LAW_V5_INDEX_CONFIG,
    },
    projection: {
      layout: "passage",
      builderVersion: "case-law-passages-v1",
      documentIdField: "document_id",
      projectionRevisionField: "projection_revision",
      openingField: "is_opening",
      yearFacetField: "decision_year",
    },
    route: CASE_LAW_INDEXES_CREATED_THROUGH_V7,
  },
  case_law_v6: {
    schemaVersion: CORPUS_INDEX_MANIFEST_SCHEMA_VERSION,
    family: "case_law",
    generation: "case_law_v6",
    cluster: "q09",
    engine: {
      binaryVersion: QUICKWIT_V09_BUILD_VERSION,
      indexConfig: CASE_LAW_V6_INDEX_CONFIG,
    },
    projection: {
      layout: "passage",
      builderVersion: "case-law-passages-v2",
      documentIdField: "document_id",
      projectionRevisionField: "projection_revision",
      openingField: "is_opening",
      yearFacetField: "decision_year",
      publisherSummaryField: PUBLISHER_SUMMARY_FIELD,
      stemFields: {
        text: STEM_FIELD_OF.text,
        publisherSummary: STEM_FIELD_OF[PUBLISHER_SUMMARY_FIELD],
      },
    },
    route: CASE_LAW_INDEXES_CREATED_THROUGH_V7,
  },
  case_law_v7: {
    schemaVersion: CORPUS_INDEX_MANIFEST_SCHEMA_VERSION,
    family: "case_law",
    generation: "case_law_v7",
    cluster: "q09",
    engine: {
      binaryVersion: QUICKWIT_V09_BUILD_VERSION,
      indexConfig: CASE_LAW_V7_INDEX_CONFIG,
    },
    projection: {
      layout: "passage",
      builderVersion: "case-law-passages-v3",
      documentIdField: "document_id",
      projectionRevisionField: "projection_revision",
      openingField: "is_opening",
      yearFacetField: "decision_year",
      publisherSummaryField: PUBLISHER_SUMMARY_FIELD,
      keywordsField: PUBLISHER_KEYWORDS_FIELD,
      stemFields: {
        text: STEM_FIELD_OF.text,
        publisherSummary: STEM_FIELD_OF[PUBLISHER_SUMMARY_FIELD],
      },
    },
    route: CASE_LAW_INDEXES_CREATED_THROUGH_V7,
  },
  case_law_v8: {
    schemaVersion: CORPUS_INDEX_MANIFEST_SCHEMA_VERSION,
    family: "case_law",
    generation: "case_law_v8",
    cluster: "q09",
    engine: {
      binaryVersion: QUICKWIT_V09_BUILD_VERSION,
      indexConfig: CASE_LAW_V8_INDEX_CONFIG,
    },
    projection: {
      layout: "passage",
      builderVersion: "case-law-passages-v4",
      documentIdField: "document_id",
      projectionRevisionField: "projection_revision",
      openingField: "is_opening",
      yearFacetField: "decision_year",
      publisherSummaryField: PUBLISHER_SUMMARY_FIELD,
      keywordsField: PUBLISHER_KEYWORDS_FIELD,
      stemFields: {
        text: STEM_FIELD_OF.text,
        publisherSummary: STEM_FIELD_OF[PUBLISHER_SUMMARY_FIELD],
      },
    },
    route: CASE_LAW_INDEXES_CREATED_WITH_V8,
  },
  case_law_v9: {
    schemaVersion: CORPUS_INDEX_MANIFEST_SCHEMA_VERSION,
    family: "case_law",
    generation: "case_law_v9",
    cluster: "q09",
    engine: {
      binaryVersion: QUICKWIT_V09_BUILD_VERSION,
      indexConfig: CASE_LAW_V9_INDEX_CONFIG,
    },
    projection: {
      layout: "passage",
      builderVersion: "case-law-passages-v4",
      documentIdField: "document_id",
      projectionRevisionField: "projection_revision",
      openingField: "is_opening",
      yearFacetField: "decision_year",
      publisherSummaryField: PUBLISHER_SUMMARY_FIELD,
      keywordsField: PUBLISHER_KEYWORDS_FIELD,
      stemFields: {
        text: STEM_FIELD_OF.text,
        publisherSummary: STEM_FIELD_OF[PUBLISHER_SUMMARY_FIELD],
      },
    },
    route: CASE_LAW_INDEXES_CREATED_WITH_V9,
  },
  case_law_v10: {
    schemaVersion: CORPUS_INDEX_MANIFEST_SCHEMA_VERSION,
    family: "case_law",
    generation: "case_law_v10",
    cluster: "q09",
    engine: {
      binaryVersion: QUICKWIT_V09_BUILD_VERSION,
      indexConfig: CASE_LAW_V10_INDEX_CONFIG,
    },
    projection: {
      layout: "passage",
      builderVersion: "case-law-passages-v5",
      documentIdField: "document_id",
      projectionRevisionField: "projection_revision",
      openingField: "is_opening",
      yearFacetField: "decision_year",
      publisherSummaryField: PUBLISHER_SUMMARY_FIELD,
      keywordsField: PUBLISHER_KEYWORDS_FIELD,
      stemFields: {
        text: STEM_FIELD_OF.text,
        publisherSummary: STEM_FIELD_OF[PUBLISHER_SUMMARY_FIELD],
      },
      rankingSignals: {
        version: CASE_LAW_RANKING_SIGNALS_VERSION,
        citationAuthorityBuckets: CITATION_AUTHORITY_BUCKETS,
        fields: CASE_LAW_RANKING_SIGNAL_FIELDS,
        storedBaseFields: CASE_LAW_RANKING_STORED_BASE_FIELDS,
      },
    },
    route: CASE_LAW_INDEXES_CREATED_WITH_V10,
  },
  case_law_v11: {
    schemaVersion: CORPUS_INDEX_MANIFEST_SCHEMA_VERSION,
    family: "case_law",
    generation: "case_law_v11",
    cluster: "q09",
    engine: {
      binaryVersion: QUICKWIT_V09_BUILD_VERSION,
      indexConfig: CASE_LAW_V11_INDEX_CONFIG,
    },
    projection: {
      layout: "passage",
      builderVersion: "case-law-passages-v6",
      documentIdField: "document_id",
      projectionRevisionField: "projection_revision",
      openingField: "is_opening",
      yearFacetField: "decision_year",
      publisherSummaryField: PUBLISHER_SUMMARY_FIELD,
      keywordsField: PUBLISHER_KEYWORDS_FIELD,
      stemFields: {
        text: STEM_FIELD_OF.text,
        publisherSummary: STEM_FIELD_OF[PUBLISHER_SUMMARY_FIELD],
      },
      rankingSignals: {
        version: CASE_LAW_RANKING_SIGNALS_VERSION,
        citationAuthorityBuckets: CITATION_AUTHORITY_BUCKETS,
        fields: CASE_LAW_RANKING_SIGNAL_FIELDS,
        storedBaseFields: CASE_LAW_RANKING_STORED_BASE_FIELDS,
      },
      decisionTerms: {
        field: DECISION_TERMS_FIELD,
        partialField: DECISION_TERMS_PARTIAL_FIELD,
        openingPassages: "own_splits",
      },
    },
    // Created with v10's topology: the same groups, Czech decisions in `cze`.
    route: CASE_LAW_INDEXES_CREATED_WITH_V10,
  },
  case_law_v12: {
    schemaVersion: CORPUS_INDEX_MANIFEST_SCHEMA_VERSION,
    family: "case_law",
    generation: "case_law_v12",
    cluster: "q09",
    engine: {
      binaryVersion: QUICKWIT_V09_BUILD_VERSION,
      indexConfig: CASE_LAW_V12_INDEX_CONFIG,
    },
    projection: {
      layout: "passage",
      builderVersion: "case-law-passages-v6",
      documentIdField: "document_id",
      projectionRevisionField: "projection_revision",
      openingField: "is_opening",
      yearFacetField: "decision_year",
      publisherSummaryField: PUBLISHER_SUMMARY_FIELD,
      keywordsField: PUBLISHER_KEYWORDS_FIELD,
      stemFields: {
        text: STEM_FIELD_OF.text,
        publisherSummary: STEM_FIELD_OF[PUBLISHER_SUMMARY_FIELD],
      },
      rankingSignals: {
        version: CASE_LAW_RANKING_SIGNALS_VERSION,
        citationAuthorityBuckets: CITATION_AUTHORITY_BUCKETS,
        fields: CASE_LAW_RANKING_SIGNAL_FIELDS,
        storedBaseFields: CASE_LAW_RANKING_STORED_BASE_FIELDS,
      },
      decisionTerms: {
        field: DECISION_TERMS_FIELD,
        partialField: DECISION_TERMS_PARTIAL_FIELD,
        openingPassages: "shared_splits",
      },
    },
    route: CASE_LAW_INDEXES_CREATED_WITH_V12,
  },
  case_law_v13: {
    schemaVersion: CORPUS_INDEX_MANIFEST_SCHEMA_VERSION,
    family: "case_law",
    generation: "case_law_v13",
    cluster: "q09",
    engine: {
      binaryVersion: QUICKWIT_V093_BUILD_VERSION,
      indexConfig: CASE_LAW_V13_INDEX_CONFIG,
    },
    projection: {
      layout: "passage",
      builderVersion: "case-law-passages-v7",
      documentIdField: "document_id",
      projectionRevisionField: "projection_revision",
      openingField: "is_opening",
      yearFacetField: "decision_year",
      publisherSummaryField: PUBLISHER_SUMMARY_FIELD,
      keywordsField: PUBLISHER_KEYWORDS_FIELD,
      stemFields: {
        text: STEM_FIELD_OF.text,
        publisherSummary: STEM_FIELD_OF[PUBLISHER_SUMMARY_FIELD],
      },
      rankingSignals: {
        version: CASE_LAW_RANKING_SIGNALS_VERSION,
        citationAuthorityBuckets: CITATION_AUTHORITY_BUCKETS,
        fields: CASE_LAW_RANKING_SIGNAL_FIELDS,
        storedBaseFields: CASE_LAW_RANKING_STORED_BASE_FIELDS,
      },
      decisionTerms: {
        field: DECISION_TERMS_FIELD,
        partialField: DECISION_TERMS_PARTIAL_FIELD,
        openingPassages: "own_splits",
      },
      passageKind: { field: PASSAGE_KIND_FIELD, values: PASSAGE_KINDS },
      copyEpochField: COPY_EPOCH_FIELD,
    },
    route: CASE_LAW_INDEXES_CREATED_WITH_V13,
  },
  legislation_v2: {
    schemaVersion: CORPUS_INDEX_MANIFEST_SCHEMA_VERSION,
    family: "legislation",
    generation: "legislation_v2",
    cluster: "q09",
    engine: {
      binaryVersion: QUICKWIT_V09_BUILD_VERSION,
      indexConfig: LEGISLATION_V2_INDEX_CONFIG,
    },
    projection: {
      layout: "document",
      builderVersion: "legislation-document-v1",
      documentIdField: "document_id",
      projectionRevisionField: "projection_revision",
      openingField: "is_opening",
    },
    route: { type: "jurisdiction" },
  },
  legislation_v3: {
    schemaVersion: CORPUS_INDEX_MANIFEST_SCHEMA_VERSION,
    family: "legislation",
    generation: "legislation_v3",
    cluster: "q09",
    engine: {
      binaryVersion: QUICKWIT_V09_BUILD_VERSION,
      indexConfig: LEGISLATION_V3_INDEX_CONFIG,
    },
    projection: {
      layout: "document",
      builderVersion: "legislation-document-v1",
      documentIdField: "document_id",
      projectionRevisionField: "projection_revision",
      openingField: "is_opening",
    },
    route: { type: "jurisdiction" },
  },
  legislation_v4: {
    schemaVersion: CORPUS_INDEX_MANIFEST_SCHEMA_VERSION,
    family: "legislation",
    generation: "legislation_v4",
    cluster: "q09",
    engine: {
      binaryVersion: QUICKWIT_V093_BUILD_VERSION,
      indexConfig: LEGISLATION_V4_INDEX_CONFIG,
    },
    projection: {
      layout: "passage",
      builderVersion: "legislation-passages-v1",
      documentIdField: "document_id",
      projectionRevisionField: "projection_revision",
      textStemField: STEM_FIELD_OF.text,
      copyEpochField: COPY_EPOCH_FIELD,
      passageKind: { field: PASSAGE_KIND_FIELD, values: PASSAGE_KINDS },
      window: LEGISLATION_V4_WINDOW,
    },
    route: LEGISLATION_INDEXES_CREATED_WITH_V4,
  },
} as const satisfies Record<
  CorpusIndexManifestGeneration,
  CorpusIndexManifest
>);

export const requireCorpusIndexManifest = (
  family: CorpusFamily,
  generation: string,
): CorpusIndexManifest => {
  switch (family) {
    case "case_law":
      switch (generation) {
        case "case_law_v5":
          return CORPUS_INDEX_MANIFESTS.case_law_v5;
        case "case_law_v6":
          return CORPUS_INDEX_MANIFESTS.case_law_v6;
        case "case_law_v7":
          return CORPUS_INDEX_MANIFESTS.case_law_v7;
        case "case_law_v8":
          return CORPUS_INDEX_MANIFESTS.case_law_v8;
        case "case_law_v9":
          return CORPUS_INDEX_MANIFESTS.case_law_v9;
        case "case_law_v10":
          return CORPUS_INDEX_MANIFESTS.case_law_v10;
        case "case_law_v11":
          return CORPUS_INDEX_MANIFESTS.case_law_v11;
        case "case_law_v12":
          return CORPUS_INDEX_MANIFESTS.case_law_v12;
        case "case_law_v13":
          return CORPUS_INDEX_MANIFESTS.case_law_v13;
        default:
          return panic(`Unknown case-law index manifest: ${generation}`);
      }
    case "legislation":
      switch (generation) {
        case "legislation_v2":
          return CORPUS_INDEX_MANIFESTS.legislation_v2;
        case "legislation_v3":
          return CORPUS_INDEX_MANIFESTS.legislation_v3;
        case "legislation_v4":
          return CORPUS_INDEX_MANIFESTS.legislation_v4;
        default:
          return panic(`Unknown legislation index manifest: ${generation}`);
      }
    default:
      return panic("Unknown corpus index manifest family");
  }
};

/**
 * How a generation's indexes hold what a publisher wrote, as the three shapes
 * that exist rather than as a field name plus a convention:
 *
 * - `none`: the generation mapped neither field. Nothing publisher-authored is
 *   written, because writing a field into a `strict` index that does not map
 *   it drops the whole document, and the engine reports that as a successful
 *   ingest.
 * - `summary`: one field for everything a publisher wrote. A decision with no
 *   headnote carries its classification there, which is the reading the
 *   generation was built with and may not change under it.
 * - `summary_and_keywords`: a field each. The headnote holds sentences and
 *   nothing else; the classification has somewhere of its own to go.
 *
 * Total over every generation, so a new one answers rather than inherits, and
 * the kind is what the writer, the fingerprint and the reader all branch on.
 */
export type CorpusIndexPublisherFields =
  | { kind: "none" }
  | { kind: "summary"; summaryField: typeof PUBLISHER_SUMMARY_FIELD }
  | {
      kind: "summary_and_keywords";
      summaryField: typeof PUBLISHER_SUMMARY_FIELD;
      keywordsField: typeof PUBLISHER_KEYWORDS_FIELD;
    };

export const corpusIndexPublisherFields = (
  manifest: CorpusIndexManifest,
): CorpusIndexPublisherFields => {
  switch (manifest.generation) {
    case "case_law_v5":
      return { kind: "none" };
    case "case_law_v6":
      return {
        kind: "summary",
        summaryField: manifest.projection.publisherSummaryField,
      };
    case "case_law_v7":
    case "case_law_v8":
    case "case_law_v9":
    case "case_law_v10":
    case "case_law_v11":
    case "case_law_v12":
    case "case_law_v13":
      return {
        kind: "summary_and_keywords",
        summaryField: manifest.projection.publisherSummaryField,
        keywordsField: manifest.projection.keywordsField,
      };
    case "legislation_v2":
    case "legislation_v3":
    case "legislation_v4":
      return { kind: "none" };
    default:
      manifest satisfies never;
      return panic(`Unhandled manifest: ${String(manifest)}`);
  }
};

/**
 * The fields a generation's mapping marks fast, read off that mapping rather
 * than off the generation name. Only a fast field has a columnar store, which
 * is what an aggregation reads; a reader asking whether it may aggregate over
 * a field asks this.
 */
export const corpusIndexFastFields = (
  manifest: CorpusIndexManifest,
): ReadonlySet<string> =>
  new Set(
    manifest.engine.indexConfig.doc_mapping.field_mappings
      .filter((field) => field.fast)
      .map((field) => field.name),
  );

/**
 * The fields a generation's mapping records positions for, read off that
 * mapping. Only these can answer a phrase; the engine rejects a phrase over a
 * field indexed without positions.
 */
export const corpusIndexPositionalFields = (
  manifest: CorpusIndexManifest,
): ReadonlySet<string> =>
  new Set(
    manifest.engine.indexConfig.doc_mapping.field_mappings
      .filter((field) => field.record === "position")
      .map((field) => field.name),
  );

export type CorpusIndexStemFields = {
  text: (typeof STEM_FIELD_OF)["text"];
  publisherSummary: (typeof STEM_FIELD_OF)[typeof PUBLISHER_SUMMARY_FIELD];
};

/**
 * The stem companions a case-law generation maps, or null. Total for the same
 * reason: the writer must not emit a field the generation's mapping lacks, and
 * the query builder must not name one, since a `strict` index rejects a clause
 * over a field it never declared.
 */
export const corpusIndexStemFields = (
  manifest: Extract<CorpusIndexManifest, { family: "case_law" }>,
): CorpusIndexStemFields | null => {
  switch (manifest.generation) {
    case "case_law_v5":
      return null;
    case "case_law_v6":
    case "case_law_v7":
    case "case_law_v8":
    case "case_law_v9":
    case "case_law_v10":
    case "case_law_v11":
    case "case_law_v12":
    case "case_law_v13":
      return manifest.projection.stemFields;
    default:
      manifest satisfies never;
      return panic(`Unhandled manifest: ${String(manifest)}`);
  }
};

/**
 * The field a generation of either family holds its text's stems in, or null.
 * A document of a generation that has one depends on its language's stemmer.
 */
export const corpusIndexTextStemField = (
  manifest: CorpusIndexManifest,
): (typeof STEM_FIELD_OF)["text"] | null => {
  if (manifest.family === "case_law") {
    return corpusIndexStemFields(manifest)?.text ?? null;
  }
  switch (manifest.generation) {
    case "legislation_v2":
    case "legislation_v3":
      return null;
    case "legislation_v4":
      return manifest.projection.textStemField;
    default:
      manifest satisfies never;
      return panic(`Unhandled manifest: ${String(manifest)}`);
  }
};

/** How a generation's documents answer "valid on a date", or null. */
export const legislationIndexWindowContract = (
  manifest: Extract<CorpusIndexManifest, { family: "legislation" }>,
): LegislationIndexWindowContract | null => {
  switch (manifest.generation) {
    case "legislation_v2":
    case "legislation_v3":
      return null;
    case "legislation_v4":
      return manifest.projection.window;
    default:
      manifest satisfies never;
      return panic(`Unhandled manifest: ${String(manifest)}`);
  }
};

/**
 * The ranking signals a generation writes on every passage, or null. Total,
 * like the stem fields: the writer must not emit a field the generation's
 * `strict` mapping lacks, and a search must not read one from a hit of a
 * generation that never wrote it.
 */
export const corpusIndexRankingSignals = (
  manifest: CorpusIndexManifest,
): CaseLawRankingSignalsContract | null => {
  switch (manifest.generation) {
    case "case_law_v5":
    case "case_law_v6":
    case "case_law_v7":
    case "case_law_v8":
    case "case_law_v9":
      return null;
    case "case_law_v10":
    case "case_law_v11":
    case "case_law_v12":
    case "case_law_v13":
      return manifest.projection.rankingSignals;
    case "legislation_v2":
    case "legislation_v3":
    case "legislation_v4":
      return null;
    default:
      manifest satisfies never;
      return panic(`Unhandled manifest: ${String(manifest)}`);
  }
};

export type CorpusIndexDecisionTerms = CaseLawDecisionTermsContract;

/**
 * Where a generation writes a decision's whole terms, or null. Total, like the
 * stem fields: the writer must not emit a field the generation's `strict`
 * mapping lacks, and a query must not name one a generation never wrote.
 */
export const corpusIndexDecisionTerms = (
  manifest: CorpusIndexManifest,
): CorpusIndexDecisionTerms | null => {
  switch (manifest.generation) {
    case "case_law_v5":
    case "case_law_v6":
    case "case_law_v7":
    case "case_law_v8":
    case "case_law_v9":
    case "case_law_v10":
      return null;
    case "case_law_v11":
    case "case_law_v12":
    case "case_law_v13":
      return manifest.projection.decisionTerms;
    case "legislation_v2":
    case "legislation_v3":
    case "legislation_v4":
      return null;
    default:
      manifest satisfies never;
      return panic(`Unhandled manifest: ${String(manifest)}`);
  }
};

/** The stored fields by which a hit names the splits that can hold its copy. */
export type CorpusIndexHitSplitFields = {
  /** The engine's timestamp field: the day of the hit's copy. */
  timestamp: string;
  /** A tag: the splits of the other kind cannot hold the hit's passage. */
  passageKind: string;
};

/** Where every hit of a generation names its splits, or null. */
export const corpusIndexHitSplitFields = (
  manifest: CorpusIndexManifest,
): CorpusIndexHitSplitFields | null => {
  const { field_mappings: fields, timestamp_field: timestampField } =
    manifest.engine.indexConfig.doc_mapping;
  const stored = new Set(
    fields.filter((field) => field.stored).map(({ name }) => name),
  );
  const passageKind = corpusIndexPassageKind(manifest);
  return timestampField !== null &&
    passageKind !== null &&
    stored.has(timestampField) &&
    stored.has(passageKind.field)
    ? { timestamp: timestampField, passageKind: passageKind.field }
    : null;
};

/** Where a generation writes a document's passage kind, or null. */
export const corpusIndexPassageKind = (
  manifest: CorpusIndexManifest,
): CaseLawPassageKindContract | null => {
  switch (manifest.generation) {
    case "case_law_v5":
    case "case_law_v6":
    case "case_law_v7":
    case "case_law_v8":
    case "case_law_v9":
    case "case_law_v10":
    case "case_law_v11":
    case "case_law_v12":
      return null;
    case "case_law_v13":
    case "legislation_v4":
      return manifest.projection.passageKind;
    case "legislation_v2":
    case "legislation_v3":
      return null;
    default:
      manifest satisfies never;
      return panic(`Unhandled manifest: ${String(manifest)}`);
  }
};

/**
 * The clause that matches exactly a generation's opening documents: its
 * passage kind where it maps one, its opening flag otherwise.
 */
export const corpusIndexOpeningQuery = (
  manifest: CorpusIndexManifest,
): string => {
  switch (manifest.generation) {
    case "case_law_v5":
    case "case_law_v6":
    case "case_law_v7":
    case "case_law_v8":
    case "case_law_v9":
    case "case_law_v10":
    case "case_law_v11":
    case "case_law_v12":
    case "legislation_v2":
    case "legislation_v3":
      return `${manifest.projection.openingField}:true`;
    case "case_law_v13":
    case "legislation_v4": {
      const { field, values } = manifest.projection.passageKind;
      return `${field}:${values.opening}`;
    }
    default:
      manifest satisfies never;
      return panic(`Unhandled manifest: ${String(manifest)}`);
  }
};

/** The field a generation orders a decision's copies by, or null. */
export const corpusIndexCopyEpochField = (
  manifest: CorpusIndexManifest,
): typeof COPY_EPOCH_FIELD | null => {
  switch (manifest.generation) {
    case "case_law_v5":
    case "case_law_v6":
    case "case_law_v7":
    case "case_law_v8":
    case "case_law_v9":
    case "case_law_v10":
    case "case_law_v11":
    case "case_law_v12":
    case "legislation_v2":
    case "legislation_v3":
      return null;
    case "case_law_v13":
    case "legislation_v4":
      return manifest.projection.copyEpochField;
    default:
      manifest satisfies never;
      return panic(`Unhandled manifest: ${String(manifest)}`);
  }
};

const compareCanonicalJsonKeys = (left: string, right: string): number => {
  if (left < right) {
    return -1;
  }
  if (left > right) {
    return 1;
  }
  return 0;
};

const canonicalJson = (value: unknown): string => {
  if (
    value === null ||
    typeof value === "boolean" ||
    typeof value === "string"
  ) {
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    return Number.isFinite(value)
      ? JSON.stringify(value)
      : panic("Canonical JSON forbids non-finite numbers");
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  if (typeof value !== "object") {
    return panic(`Canonical JSON forbids ${typeof value}`);
  }
  const prototype = Reflect.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    return panic("Canonical JSON accepts plain objects only");
  }
  const entries = Object.entries(value).toSorted(([left], [right]) =>
    compareCanonicalJsonKeys(left, right),
  );
  return `{${entries
    .map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`)
    .join(",")}}`;
};

export const corpusIndexContractDigest = (value: unknown): string =>
  hashSha256Hex(canonicalJson(value));

/**
 * What a generation's digest covers: the whole manifest up to `case_law_v12`
 * and `legislation_v3`, whose registered digests it must keep matching. From
 * `case_law_v13` and `legislation_v4` on, without the split target and the
 * merge policy. The engine changes both on an existing index and neither
 * changes a document or when an ingest publishes, so a new value asks for no
 * rebuild. The commit window and the indexing memory stay covered: publish
 * fences and the offline build's shards are sized by them.
 */
const digestedManifest = (manifest: CorpusIndexManifest): unknown => {
  switch (manifest.generation) {
    case "case_law_v5":
    case "case_law_v6":
    case "case_law_v7":
    case "case_law_v8":
    case "case_law_v9":
    case "case_law_v10":
    case "case_law_v11":
    case "case_law_v12":
    case "legislation_v2":
    case "legislation_v3":
      return manifest;
    case "case_law_v13":
    case "legislation_v4": {
      const { engine, ...contract } = manifest;
      const { indexing_settings: settings, ...config } = engine.indexConfig;
      const {
        merge_policy: _mergePolicy,
        split_num_docs_target: _splitTarget,
        ...covered
      } = settings;
      return {
        ...contract,
        engine: {
          ...engine,
          indexConfig: { ...config, indexing_settings: covered },
        },
      };
    }
    default:
      manifest satisfies never;
      return panic(`Unhandled manifest: ${String(manifest)}`);
  }
};

/**
 * The jurisdictions whose routes a generation seeds in decision-date order
 * (`corpus-index-route-date-walk.ts`) before its id pass, which refuses the
 * generation until each of those walks has completed. The order states are
 * created in changes no document, so, like the split target, this is not in
 * the manifest and no digest covers it. Only case-law routes are walked by
 * date: the walk reads the decisions' date index.
 */
export const corpusIndexDateWalkedJurisdictions = (
  manifest: CorpusIndexManifest,
): readonly string[] => {
  switch (manifest.generation) {
    case "case_law_v13":
      return ["USA"];
    case "case_law_v5":
    case "case_law_v6":
    case "case_law_v7":
    case "case_law_v8":
    case "case_law_v9":
    case "case_law_v10":
    case "case_law_v11":
    case "case_law_v12":
    case "legislation_v2":
    case "legislation_v3":
    case "legislation_v4":
      return [];
    default:
      manifest satisfies never;
      return panic(`Unhandled manifest: ${String(manifest)}`);
  }
};

const manifestDigestByIdentity = new WeakMap<CorpusIndexManifest, string>();

export const corpusIndexManifestDigest = (
  manifest: CorpusIndexManifest,
): string => {
  const cachedDigest = manifestDigestByIdentity.get(manifest);
  if (cachedDigest !== undefined) {
    return cachedDigest;
  }
  const digest = corpusIndexContractDigest(digestedManifest(manifest));
  manifestDigestByIdentity.set(manifest, digest);
  return digest;
};

/**
 * A physical configuration from an unindexed one: the id set and the
 * maturation period rendered as the engine reports it back.
 */
export const corpusIndexConfigWithId = (
  unindexedConfig: Omit<CorpusIndexConfig, "index_id">,
  indexId: string,
): CorpusIndexConfig => {
  const config = structuredClone(unindexedConfig);
  return {
    ...config,
    index_id: indexId,
    indexing_settings: {
      ...config.indexing_settings,
      merge_policy: {
        ...config.indexing_settings.merge_policy,
        maturation_period: canonicalCorpusIndexMaturationPeriod(
          config.indexing_settings.merge_policy.maturation_period,
        ),
      },
    },
  };
};

/**
 * The configuration of a physical index created under the manifest's own
 * contract. A case-law group declared under another contract
 * (`caseLawIndexGroupContractAt`) is refused: its configuration is the
 * group contract's, and creating it from the manifest would build an index
 * the group's writers and readers do not agree with.
 */
export const corpusIndexConfigFromManifest = (
  manifest: CorpusIndexManifest,
  indexId: string,
): CorpusIndexConfig => {
  if (manifest.family === "case_law") {
    const order =
      caseLawCorpusGenerationOrder(manifest.generation) ??
      panic(`Not a case-law generation: ${manifest.generation}`);
    for (const group of CASE_LAW_INDEX_GROUP_NAMES) {
      const contract = caseLawIndexGroupContractAt(order, group);
      if (
        contract !== "base" &&
        indexId === `${manifest.generation}_${group}`
      ) {
        return panic(
          `Corpus index ${indexId} is created under the ${contract} group contract`,
        );
      }
    }
  }
  return corpusIndexConfigWithId(manifest.engine.indexConfig, indexId);
};

/**
 * Resolve a canonical jurisdiction to this generation's physical index.
 *
 * Case law routes through the live `CASE_LAW_INDEX_GROUP_OF` declaration, the
 * one `corpusIndexId` and the projection trigger's SQL already read, so a
 * jurisdiction declared today reaches every generation and no generation is
 * edited to let it in. It still fails closed off the declared union: a country
 * code nobody declared a group for would otherwise derive an index of its own
 * that nothing ever created. An open legislation generation keeps the
 * deliberate one-index-per-jurisdiction rule and therefore accepts any valid
 * jurisdiction code; one that records its countries accepts those.
 */
export const corpusIndexIdFromManifest = (
  manifest: CorpusIndexManifest,
  jurisdiction: string,
): string => {
  const canonical = jurisdiction.toUpperCase();
  if (!isCorpusIndexJurisdiction(canonical)) {
    return panic(`Invalid corpus jurisdiction: ${jurisdiction}`);
  }

  switch (manifest.route.type) {
    case "case_law_group":
      return isCaseLawJurisdiction(canonical)
        ? corpusIndexId(manifest.generation, canonical)
        : panic(`Undeclared case-law jurisdiction: ${jurisdiction}`);
    case "jurisdiction": {
      const indexId = `${manifest.generation}_${jurisdiction.toLowerCase()}`;
      return indexId.length <= CORPUS_INDEX_ID_MAX_LENGTH
        ? indexId
        : panic(`Corpus index id exceeds storage limit: ${indexId}`);
    }
    case "recorded_jurisdiction": {
      const suffix = isPublicCountry(canonical)
        ? manifest.route.byJurisdiction[canonical]
        : undefined;
      return suffix === undefined
        ? panic(`${manifest.generation} does not hold ${jurisdiction}`)
        : `${manifest.generation}_${suffix}`;
    }
    default:
      manifest.route satisfies never;
      return panic(`Unhandled route: ${String(manifest.route)}`);
  }
};

/**
 * Whether the generation holds this jurisdiction's rows. Every generation
 * does, except one limited to the jurisdictions its route records
 * (`corpusIndexManifestScopeJurisdictions`).
 */
export const corpusIndexManifestCoversJurisdiction = (
  manifest: CorpusIndexManifest,
  jurisdiction: string,
): boolean => {
  switch (manifest.route.type) {
    case "case_law_group":
      return manifest.route.scope === undefined
        ? true
        : Object.hasOwn(manifest.route.byJurisdiction, jurisdiction);
    case "recorded_jurisdiction":
      return Object.hasOwn(manifest.route.byJurisdiction, jurisdiction);
    case "jurisdiction":
      return true;
    default:
      manifest.route satisfies never;
      return panic(`Unhandled route: ${String(manifest.route)}`);
  }
};

/**
 * A partial generation never serves a family: promoting it would retire the
 * generation that holds every other jurisdiction. A legislation generation
 * that records its countries is whole: its record includes every country the
 * family is searched in.
 */
export const corpusIndexManifestIsPartial = (
  manifest: CorpusIndexManifest,
): boolean =>
  manifest.route.type === "case_law_group" &&
  manifest.route.scope !== undefined;

/**
 * Whether the generation routes any jurisdiction, each to an index of its
 * own, so the code cannot name its routes: they are the ones its projection
 * states name (`corpus-index-named-routes.ts`).
 */
export const corpusIndexRouteSetIsOpen = (
  manifest: CorpusIndexManifest,
): boolean => manifest.route.type === "jurisdiction";

/**
 * The jurisdictions the generation is limited to, in declaration order: those
 * of a partial case-law generation, or of a legislation generation that
 * records its countries. Null when it takes every jurisdiction.
 */
export const corpusIndexManifestScopeJurisdictions = (
  manifest: CorpusIndexManifest,
): readonly PublicCountry[] | null => {
  const { route } = manifest;
  switch (route.type) {
    case "case_law_group":
      return route.scope === undefined
        ? null
        : CASE_LAW_JURISDICTIONS.filter((jurisdiction) =>
            Object.hasOwn(route.byJurisdiction, jurisdiction),
          );
    case "recorded_jurisdiction":
      return PUBLIC_COUNTRIES.filter((country) =>
        Object.hasOwn(route.byJurisdiction, country),
      );
    case "jurisdiction":
      return null;
    default:
      route satisfies never;
      return panic(`Unhandled route: ${String(route)}`);
  }
};

/**
 * The case-law jurisdictions the manifest covers and routes into one physical
 * index: read over the live declaration the route itself reads, not over the
 * generation's creation topology, which a later jurisdiction never enters.
 * Coverage only: which of them the generation upserts now is its route modes'
 * call (`corpus-index-projected-generations.ts`).
 */
export const corpusIndexCaseLawRouteJurisdictions = (
  manifest: CorpusIndexManifest,
  indexId: string,
): CaseLawJurisdiction[] =>
  CASE_LAW_JURISDICTIONS.filter(
    (jurisdiction) =>
      corpusIndexManifestCoversJurisdiction(manifest, jurisdiction) &&
      corpusIndexId(manifest.generation, jurisdiction) === indexId,
  );

/** How many jurisdictions this manifest routes into one physical index. */
const manifestIndexJurisdictionCount = (
  manifest: CorpusIndexManifest,
  indexId: string,
): number => {
  switch (manifest.route.type) {
    case "case_law_group":
      return corpusIndexCaseLawRouteJurisdictions(manifest, indexId).length;
    case "jurisdiction":
    case "recorded_jurisdiction":
      return 1;
    default:
      manifest.route satisfies never;
      return panic(`Unhandled route: ${String(manifest.route)}`);
  }
};

export type CorpusIndexRoute = {
  /** Query-level scope that aggregate callers must preserve on merged routes. */
  aggregationFilter?: string | undefined;
  /** Physical index, or the generation glob when the query is unscoped. */
  indexId: string;
  /**
   * Jurisdiction the engine query must carry as a clause, in the canonical
   * uppercase form indexed documents carry: the scoped one when its physical
   * index holds other jurisdictions, otherwise undefined because the index
   * itself already bounds the query.
   */
  jurisdictionClause: string | undefined;
};

/**
 * Index selection for a query, scoped to one jurisdiction or unscoped.
 *
 * Read off `corpusIndexIdFromManifest`, the same resolution the projection
 * writer derives `desired_index_id` from, so a query names the index its
 * jurisdiction's documents are written to. A code outside the declared union
 * has no group and fails there rather than composing a name: a query against
 * an index that does not exist reports no matches, which reads as an empty
 * corpus.
 */
export const corpusIndexRoute = (
  manifest: CorpusIndexManifest,
  jurisdiction: string | undefined,
): CorpusIndexRoute => {
  if (jurisdiction === undefined) {
    return {
      indexId: corpusIndexPattern(manifest.generation),
      jurisdictionClause: undefined,
    };
  }
  const canonical = jurisdiction.toUpperCase();
  const indexId = corpusIndexIdFromManifest(manifest, canonical);
  return {
    indexId,
    jurisdictionClause:
      manifestIndexJurisdictionCount(manifest, indexId) > 1
        ? canonical
        : undefined,
  };
};

/**
 * Assert that a physical index id is one this manifest routes a declared
 * jurisdiction to. Callers must not accept an arbitrary generation-prefixed
 * string: a case-law id has to be some declared jurisdiction's group, while a
 * legislation id has to be the manifest's canonical jurisdiction spelling.
 */
export const requireCorpusIndexIdForManifest = (
  manifest: CorpusIndexManifest,
  indexId: string,
): string => {
  switch (manifest.route.type) {
    case "case_law_group":
      return CASE_LAW_JURISDICTIONS.some(
        (jurisdiction) =>
          corpusIndexManifestCoversJurisdiction(manifest, jurisdiction) &&
          corpusIndexIdFromManifest(manifest, jurisdiction) === indexId,
      )
        ? indexId
        : panic(
            `Corpus index id is not a manifest route: ${manifest.generation}/${indexId}`,
          );
    case "recorded_jurisdiction":
      return Object.values(manifest.route.byJurisdiction).some(
        (suffix) => `${manifest.generation}_${suffix}` === indexId,
      )
        ? indexId
        : panic(
            `Corpus index id is not a manifest route: ${manifest.generation}/${indexId}`,
          );
    case "jurisdiction": {
      const prefix = `${manifest.generation}_`;
      const jurisdiction = indexId.startsWith(prefix)
        ? indexId.slice(prefix.length)
        : "";
      return jurisdiction !== "" &&
        corpusIndexIdFromManifest(manifest, jurisdiction) === indexId
        ? indexId
        : panic(
            `Corpus index id is not a manifest route: ${manifest.generation}/${indexId}`,
          );
    }
    default:
      manifest.route satisfies never;
      return panic(`Unhandled route: ${String(manifest.route)}`);
  }
};

/**
 * The jurisdiction an index of an open route set holds: the inverse of
 * `corpusIndexIdFromManifest` there, where each index holds one.
 */
export const corpusIndexOpenRouteJurisdiction = (
  manifest: CorpusIndexManifest,
  indexId: string,
): string =>
  corpusIndexRouteSetIsOpen(manifest)
    ? requireCorpusIndexIdForManifest(manifest, indexId)
        .slice(`${manifest.generation}_`.length)
        .toUpperCase()
    : panic(`${manifest.generation} declares its routes`);
