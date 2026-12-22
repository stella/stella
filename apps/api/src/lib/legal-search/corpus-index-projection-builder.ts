import { panic, Result } from "better-result";
import { Buffer } from "node:buffer";
import * as v from "valibot";

import {
  isLegislationDocumentStatus,
  type LegislationDocumentStatus,
} from "@stll/api-contract/legislation-status";
import {
  type DocumentAst,
  documentParts,
  hasUsableAst,
} from "@stll/legal-ast/document-ast";
import {
  type CorpusDocumentLanguageUndeclaredError,
  corpusDocumentStemLanguage,
} from "@stll/legal-morphology/corpus-language";
import { corpusTokens } from "@stll/legal-morphology/corpus-tokens";
import type { MorphologyLanguage } from "@stll/legal-morphology/stem";
import { stemCorpusText } from "@stll/legal-morphology/stem-text";

import type { SafeId } from "@/api/lib/branded-types";
import { PROVISION_KEYS_MAX_COUNT } from "@/api/lib/case-law/provision-keys";
import {
  publisherHeadnoteOf,
  publisherKeywordsOf,
  type PublisherSummaryInput,
  publisherSummaryOf,
} from "@/api/lib/case-law/publisher-summary";
import {
  type UsProvisionKeys,
  usProvisionKeysOfTexts,
} from "@/api/lib/case-law/us-provision-keys";
import {
  caseLawIndexedPassageText,
  ChunkBudgetError,
  chunkDocument,
  chunkLegislationDocument,
  LEGISLATION_PASSAGE_TEXT_MAX_BYTES,
} from "@/api/lib/corpus-index/chunking";
import type { CorpusDocumentPayload } from "@/api/lib/corpus-index/core";
import { CASE_LAW_RANKING_SIGNAL_FIELDS } from "@/api/lib/legal-search/case-law-ranking-signals";
import {
  COPY_EPOCH_FIELD,
  type DECISION_TERMS_FIELD,
  type DECISION_TERMS_PARTIAL_FIELD,
  PASSAGE_COUNT_FIELD,
  PASSAGE_KIND_FIELD,
  type PASSAGE_KINDS,
  PASSAGE_TITLE_FIELD,
  PROJECTION_GENERATION_FIELD,
  PROVISION_KEYS_FIELD,
  UNDATED_DECISION_TIMESTAMP,
  type VALID_FROM_FIELD,
  type VALID_UNTIL_FIELD,
  type WINDOW_ERA_FIELD,
  type WindowEra,
} from "@/api/lib/legal-search/corpus-index-config";
import {
  corpusIndexGroupContractForJurisdiction,
  COURT_PARTITION_FIELD,
  requireCourtPartitionIdentity,
} from "@/api/lib/legal-search/corpus-index-group-contract";
import {
  corpusIndexCopyEpochField,
  type CorpusIndexDecisionTerms,
  corpusIndexDecisionTerms,
  corpusIndexGenerationField,
  type CorpusIndexManifest,
  corpusIndexPassageKind,
  type CorpusIndexPublisherFields,
  corpusIndexPublisherFields,
  corpusIndexRankingSignals,
  type CorpusIndexStemFields,
  corpusIndexStemFields,
  corpusIndexTextStemField,
  type LegislationV4Field,
} from "@/api/lib/legal-search/corpus-index-manifest";
import {
  type CaseLawProjectionInput,
  caseLawProjectionTitle,
  type LegislationV2ProjectionInput,
} from "@/api/lib/legal-search/corpus-index-projection-descriptor";
import {
  CORPUS_PROJECTION_APPEND_MAX_REVISION_BYTES,
  CORPUS_PROJECTION_APPEND_MAX_SINGLE_REVISION_BYTES,
} from "@/api/lib/legal-search/corpus-index-projection-engine";
import {
  legislationIndexEffectiveDate,
  legislationIndexWindow,
} from "@/api/lib/legal-search/legislation-index-window";
import { LIMITS } from "@/api/lib/limits";

type ProjectionRevision = SafeId<"corpusIndexProjectionIntent">;

type SharedProjectionDocument = {
  document_id: string;
  projection_revision: ProjectionRevision;
  jurisdiction: string;
  source: string;
  language: string;
  document_type?: string;
  title?: string;
  text: string;
  is_opening: boolean;
};

type CaseLawProjectionDocument = SharedProjectionDocument & {
  [PROJECTION_GENERATION_FIELD]?: string;
  chunk_id?: string;
  anchor_id?: string;
  case_number?: string;
  court: string;
  court_partition?: string;
  provision_keys?: readonly string[];
  decision_date?: string;
  decision_date_ts: string;
  decision_year?: number;
  ecli?: string;
  headnote?: string;
  keywords?: string;
  text_stem?: string;
  headnote_stem?: string;
  [DECISION_TERMS_FIELD]?: string;
  [DECISION_TERMS_PARTIAL_FIELD]?: true;
  [PASSAGE_KIND_FIELD]?: (typeof PASSAGE_KINDS)[keyof typeof PASSAGE_KINDS];
  [COPY_EPOCH_FIELD]?: number;
} & RankingSignalFields;

/** What a generation carrying ranking signals writes on every passage. */
type RankingSignalFields = {
  [CASE_LAW_RANKING_SIGNAL_FIELDS.citationAuthorityBucket]?: number;
  [CASE_LAW_RANKING_SIGNAL_FIELDS.courtId]?: string;
  [CASE_LAW_RANKING_SIGNAL_FIELDS.languageGroupKey]?: string;
  [CASE_LAW_RANKING_SIGNAL_FIELDS.languageGroupShared]?: boolean;
  [CASE_LAW_RANKING_SIGNAL_FIELDS.passageCount]?: number;
};

type LegislationV2ProjectionDocument = SharedProjectionDocument & {
  status: string;
  effective_date?: string;
  version_valid_from?: string;
  version_valid_to?: string;
  eli: string;
};

type ProjectionBuildBase = {
  payload: CorpusDocumentPayload;
  revision: ProjectionRevision;
};

/**
 * The family is carried at the top level so the manifest and the input are
 * paired by the type rather than by a runtime check: a case-law manifest can
 * only arrive with a case-law input, and the dispatch below narrows both at
 * once.
 */
type BuildCorpusProjectionDocumentsOptions =
  | (ProjectionBuildBase & {
      family: "case_law";
      manifest: Extract<CorpusIndexManifest, { family: "case_law" }>;
      input: CaseLawProjectionInput;
      projectionEpoch: bigint;
    })
  | (ProjectionBuildBase & {
      family: "legislation";
      manifest: Extract<CorpusIndexManifest, { family: "legislation" }>;
      input: LegislationV2ProjectionInput;
      projectionEpoch: bigint;
    });

const sharedFields = (
  input: CaseLawProjectionInput | LegislationV2ProjectionInput,
  revision: ProjectionRevision,
): Omit<SharedProjectionDocument, "title" | "text" | "is_opening"> => ({
  document_id: input.documentId,
  projection_revision: revision,
  jurisdiction: input.jurisdiction.toUpperCase(),
  source: input.sourceId,
  language: input.language,
  ...(input.documentType === null ? {} : { document_type: input.documentType }),
});

type BuildCaseLawOptions = ProjectionBuildBase & {
  manifest: Extract<CorpusIndexManifest, { family: "case_law" }>;
  input: CaseLawProjectionInput;
  /**
   * The decision's projection epoch, read with the input. Beside the input
   * because it is no part of the content: the epoch also moves for what
   * another generation owes, and a fingerprint that followed it would
   * re-project every copy that did not change.
   */
  projectionEpoch: bigint;
};

const CASE_LAW_DECISION_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/u;

/** One index field and the text this decision fills it with. */
type PublisherProjectionField = { field: string; value: string };

type PublisherProjection = {
  summary: PublisherProjectionField | null;
  keywords: PublisherProjectionField | null;
};

const publisherField = (
  field: string,
  value: string | null,
): PublisherProjectionField | null =>
  value === null ? null : { field, value };

/**
 * What this decision writes into the generation's publisher fields. The full
 * source list, AST roles included: this is the one place holding both a parsed
 * document and its publisher metadata.
 *
 * Which reading fills the summary field is the generation's, not this
 * function's: a generation with a field for the classification keeps sentences
 * and tags apart, and one built before that field existed keeps the fallback
 * its indexes already hold, because changing what a built generation writes
 * would leave two readings of the same field inside one index.
 */
const publisherProjection = (
  publisher: CorpusIndexPublisherFields,
  input: PublisherSummaryInput,
): PublisherProjection => {
  switch (publisher.kind) {
    case "none":
      return { summary: null, keywords: null };
    case "summary":
      return {
        summary: publisherField(
          publisher.summaryField,
          publisherSummaryOf(input),
        ),
        keywords: null,
      };
    case "summary_and_keywords":
      return {
        summary: publisherField(
          publisher.summaryField,
          publisherHeadnoteOf(input),
        ),
        keywords: publisherField(
          publisher.keywordsField,
          publisherKeywordsOf(input),
        ),
      };
    default:
      publisher satisfies never;
      return panic(`Unhandled publisher fields: ${String(publisher)}`);
  }
};

/**
 * The texts of the decision this build is given, one per edition. Provision
 * keys are read from each of them: a section any edition cites is one the
 * decision cites. The primary edition comes first, then the others in stored
 * order: past the bound on citations, the first ones read are kept.
 */
const decisionTexts = (
  text: string,
  ast: DocumentAst | null,
): readonly string[] => [
  text,
  ...(ast === null
    ? []
    : documentParts(ast).editions.map(({ blocks }) =>
        // Joined as the stored text of the primary edition is.
        blocks.map(({ plainText }) => plainText).join("\n\n"),
      )),
];

const provisionKeyFields = (
  documentId: string,
  keys: readonly string[],
): { [PROVISION_KEYS_FIELD]?: readonly string[] } => {
  // Every source bounds its set; a larger one here is a caller that skipped
  // it, and a passage must not carry what a request cannot.
  if (keys.length > PROVISION_KEYS_MAX_COUNT) {
    return panic(
      `Provision keys exceed ${PROVISION_KEYS_MAX_COUNT}: ${documentId}`,
    );
  }
  return keys.length === 0 ? {} : { [PROVISION_KEYS_FIELD]: keys.toSorted() };
};

type GroupContractProjection = {
  fields: {
    [COURT_PARTITION_FIELD]?: string;
    [PROVISION_KEYS_FIELD]?: readonly string[];
  };
  /** Null for a group that reads no keys from the text. */
  usProvisionKeys: UsProvisionKeys | null;
};

/**
 * What the decision's group contract adds to every passage. A court-partitioned
 * group routes splits by the partition, so a passage without it would land in
 * no partition the reader prunes to: it is written on each one. A group with
 * provision keys writes them on every passage too, because a provision filter
 * is one exact term and any passage a query reaches has to answer it; a
 * decision that cites none writes none, rather than an empty array.
 */
const groupContractProjection = (
  { manifest, input, payload }: BuildCaseLawOptions,
  ast: DocumentAst | null,
): GroupContractProjection => {
  const contract = corpusIndexGroupContractForJurisdiction(
    manifest,
    input.jurisdiction,
  );
  switch (contract.type) {
    case "base":
      return { fields: {}, usProvisionKeys: null };
    case "court_partition_v1":
      return {
        fields: {
          [COURT_PARTITION_FIELD]:
            requireCourtPartitionIdentity(input).courtPartition,
        },
        usProvisionKeys: null,
      };
    case "provision_keys_v1": {
      const { keySource } = contract;
      switch (keySource.type) {
        case "recorded_links":
          return {
            fields: provisionKeyFields(input.documentId, input.provisionKeys),
            usProvisionKeys: null,
          };
        case "us_code_reader": {
          const read = usProvisionKeysOfTexts(decisionTexts(payload.text, ast));
          return {
            fields: provisionKeyFields(input.documentId, read.keys),
            usProvisionKeys: read,
          };
        }
        default:
          keySource satisfies never;
          return panic(`Unhandled provision key source: ${String(keySource)}`);
      }
    }
    default:
      contract satisfies never;
      return panic(`Unhandled group contract: ${String(contract)}`);
  }
};

/**
 * The ranking signals every passage of the decision carries, or nothing for a
 * generation whose mapping has no field for them. On every passage rather than
 * the opening one, because the scan ranks a decision by whichever passage it
 * reached first, and that passage is the only one whose fields it reads. An
 * absent court id or group key writes no field rather than an empty string.
 */
const rankingSignalFields = (
  manifest: Extract<CorpusIndexManifest, { family: "case_law" }>,
  input: CaseLawProjectionInput,
  passageCount: number,
): RankingSignalFields => {
  if (corpusIndexRankingSignals(manifest) === null) {
    return {};
  }
  const { citationAuthorityBucket, languageGroupKey, languageGroupShared } =
    input.rankingSignals;
  return {
    [CASE_LAW_RANKING_SIGNAL_FIELDS.citationAuthorityBucket]:
      citationAuthorityBucket,
    ...(input.courtId === null
      ? {}
      : { [CASE_LAW_RANKING_SIGNAL_FIELDS.courtId]: input.courtId }),
    ...(languageGroupKey === null
      ? {}
      : {
          [CASE_LAW_RANKING_SIGNAL_FIELDS.languageGroupKey]: languageGroupKey,
        }),
    [CASE_LAW_RANKING_SIGNAL_FIELDS.languageGroupShared]: languageGroupShared,
    [CASE_LAW_RANKING_SIGNAL_FIELDS.passageCount]: passageCount,
  };
};

/**
 * An epoch is claimed before a decision is projected, so 0 is a caller that
 * skipped it; past the safe range JSON would write another number.
 */
const COPY_EPOCH = v.pipe(
  v.bigint(),
  v.toNumber(),
  v.safeInteger(),
  v.minValue(1),
);

const copyEpochValue = (projectionEpoch: bigint): number => {
  const epoch = v.safeParse(COPY_EPOCH, projectionEpoch);
  return epoch.success
    ? epoch.output
    : panic(`Projection epoch out of range: ${String(projectionEpoch)}`);
};

/** The epoch a copy is ordered by, or nothing where unmapped. */
const copyEpoch = (
  manifest: Extract<CorpusIndexManifest, { family: "case_law" }>,
  projectionEpoch: bigint,
): Pick<CaseLawProjectionDocument, typeof COPY_EPOCH_FIELD> => {
  const field = corpusIndexCopyEpochField(manifest);
  if (field === null) {
    return {};
  }
  return { [field]: copyEpochValue(projectionEpoch) };
};

/**
 * How a decision's terms were written, for a generation that maps them:
 * whole, or as a prefix cut at a term boundary because the whole would not
 * fit the engine's document ceiling (`document`) or the revision's (`revision`).
 * `form` says whether they are stems or surface tokens. Bytes are the UTF-8
 * bytes of the space-joined terms.
 */
type CaseLawDecisionTermsOutcome =
  | { kind: "not_mapped" }
  | { kind: "whole"; form: DecisionTermsForm; bytes: number }
  | { kind: "opening_over_ceiling"; form: DecisionTermsForm; bytes: number }
  | {
      kind: "prefix";
      form: DecisionTermsForm;
      bytes: number;
      writtenBytes: number;
      ceiling: "document" | "revision";
    };

type DecisionTermsForm = "stems" | "surface";

type CaseLawPassages = {
  documents: CaseLawProjectionDocument[];
  decisionTerms: CaseLawDecisionTermsOutcome;
};

export type CaseLawProjection = CaseLawPassages &
  Pick<GroupContractProjection, "usProvisionKeys">;

const serializedLineBytes = (document: CaseLawProjectionDocument): number =>
  Buffer.byteLength(JSON.stringify(document), "utf-8");

/**
 * The longest prefix of `terms`, cut at a term boundary, whose JSON string
 * content fits `budget` bytes. Measured per term as the engine receives it
 * (escaped, UTF-8), so the cut holds for any character a term may carry.
 */
const termsPrefixWithin = (terms: string, budget: number): string => {
  let used = 0;
  let end = 0;
  for (const term of terms.split(" ")) {
    const termBytes =
      Buffer.byteLength(JSON.stringify(term), "utf-8") - 2 + (end > 0 ? 1 : 0);
    if (used + termBytes > budget) {
      break;
    }
    used += termBytes;
    end += (end > 0 ? 1 : 0) + term.length;
  }
  return terms.slice(0, end);
};

/**
 * The opening passage with the decision's terms on it, whole when they fit
 * both ceilings the append planner enforces (one document, one revision), and
 * otherwise as the longest prefix that does, marked partial. Never a refusal:
 * a decision too long for the field keeps every word in its passages, and
 * keeps the rest of its generation, rather than dropping out of it.
 */
const withDecisionTerms = (
  documents: CaseLawProjectionDocument[],
  field: CorpusIndexDecisionTerms,
  terms: string,
  form: DecisionTermsForm,
): CaseLawPassages => {
  const [opening, ...rest] = documents;
  const bytes = Buffer.byteLength(terms, "utf-8");
  if (opening === undefined || terms === "") {
    return { documents, decisionTerms: { kind: "whole", form, bytes } };
  }
  const restBytes = rest.reduce(
    (total, document) => total + serializedLineBytes(document) + 1,
    0,
  );
  const fits = (document: CaseLawProjectionDocument): boolean => {
    const line = serializedLineBytes(document);
    return (
      line <= CORPUS_PROJECTION_APPEND_MAX_SINGLE_REVISION_BYTES &&
      restBytes + line + 1 <= CORPUS_PROJECTION_APPEND_MAX_REVISION_BYTES
    );
  };
  const whole = { ...opening, [field.field]: terms };
  if (fits(whole)) {
    return {
      documents: [whole, ...rest],
      decisionTerms: { kind: "whole", form, bytes },
    };
  }
  // An opening passage over a ceiling before any terms are added cannot be
  // helped by a prefix. Its documents go out as they are, and the append
  // planner refuses the revision as too large, as for every generation, which
  // blocks this revision alone.
  if (!fits({ ...opening, [field.partialField]: true as const })) {
    return {
      documents,
      decisionTerms: { kind: "opening_over_ceiling", form, bytes },
    };
  }
  const marked = {
    ...opening,
    [field.field]: "",
    [field.partialField]: true as const,
  };
  const markedBytes = serializedLineBytes(marked);
  const documentRoom =
    CORPUS_PROJECTION_APPEND_MAX_SINGLE_REVISION_BYTES - markedBytes;
  const revisionRoom =
    CORPUS_PROJECTION_APPEND_MAX_REVISION_BYTES - restBytes - markedBytes - 1;
  const prefix = termsPrefixWithin(
    terms,
    Math.max(0, Math.min(documentRoom, revisionRoom)),
  );
  const partial =
    prefix === ""
      ? { ...opening, [field.partialField]: true as const }
      : { ...marked, [field.field]: prefix };
  if (!fits(partial)) {
    return panic("Decision terms prefix exceeds the ceiling it was cut to");
  }
  return {
    documents: [partial, ...rest],
    decisionTerms: {
      kind: "prefix",
      form,
      bytes,
      writtenBytes: Buffer.byteLength(prefix, "utf-8"),
      ceiling: documentRoom <= revisionRoom ? "document" : "revision",
    },
  };
};

/**
 * Collects each passage's terms, in order: its stems where the language has a
 * stemmer, its surface tokens otherwise. Passages do not overlap, so their
 * terms joined are the decision's. A generation that maps no field for them
 * collects nothing.
 */
const decisionTermsCollector = (field: CorpusIndexDecisionTerms | null) => {
  const passageTerms: string[] = [];
  return {
    add: (text: string, textStem: string | null): void => {
      if (field !== null) {
        passageTerms.push(textStem ?? corpusTokens(text).join(" "));
      }
    },
    finish: (
      documents: CaseLawProjectionDocument[],
      stemmed: boolean,
    ): CaseLawPassages =>
      field === null
        ? { documents, decisionTerms: { kind: "not_mapped" } }
        : withDecisionTerms(
            documents,
            field,
            passageTerms.filter((terms) => terms !== "").join(" "),
            stemmed ? "stems" : "surface",
          ),
  };
};

/**
 * The stem fields a decision writes and the language it stems them under, or
 * null where the generation maps none or the language has no stemmer.
 *
 * Stems come from the decision's own language, not its jurisdiction: an
 * index group spans several countries and the European index holds 24
 * languages. The language must be one its jurisdiction declares, because the
 * read side asks each jurisdiction's documents in those languages only. The
 * public builder refuses one it does not declare with the typed error the
 * revision build blocks under its own failure kind, before building, so here
 * it is a caller's defect. A language with no stemmer writes no stem fields
 * at all, rather than a copy of the surface text under a stem name.
 */
const caseLawProjectionStemming = (
  manifest: BuildCaseLawOptions["manifest"],
  input: BuildCaseLawOptions["input"],
): { fields: CorpusIndexStemFields; language: MorphologyLanguage } | null => {
  const declared = corpusDocumentStemLanguage(input);
  if (declared.isErr()) {
    return panic(declared.error.message, declared.error);
  }
  const fields = corpusIndexStemFields(manifest);
  return fields === null || declared.value === null
    ? null
    : { fields, language: declared.value };
};

type MappedFields = ReadonlySet<string>;

/** The decision's identifiers, those of them the generation maps. */
const identifierFields = (
  mapped: MappedFields,
  { caseNumber, ecli }: BuildCaseLawOptions["input"],
): Pick<CaseLawProjectionDocument, "case_number" | "ecli"> => ({
  ...(caseNumber === null || !mapped.has("case_number")
    ? {}
    : { case_number: caseNumber }),
  ...(ecli === null || !mapped.has("ecli") ? {} : { ecli }),
});

/** A case-law decision's documents and how its terms and keys were written. */
export const buildCaseLawProjection = (
  options: BuildCaseLawOptions,
): CaseLawProjection => {
  const { manifest, input, payload, revision, projectionEpoch } = options;
  if (
    input.decisionDate !== null &&
    !CASE_LAW_DECISION_DATE_PATTERN.test(input.decisionDate)
  ) {
    return panic("Case-law projection decision date is not canonical");
  }
  const generationField = corpusIndexGenerationField(manifest);
  // The mapping is strict: a field it lacks would drop the document.
  const mapped: MappedFields = new Set(
    manifest.engine.indexConfig.doc_mapping.field_mappings.map(
      ({ name }) => name,
    ),
  );
  const ast = hasUsableAst(payload.ast) ? payload.ast : null;
  const groupContract = groupContractProjection(options, ast);
  const shared = {
    ...sharedFields(input, revision),
    ...(generationField === null
      ? {}
      : { [generationField]: manifest.generation }),
    ...groupContract.fields,
    ...copyEpoch(manifest, projectionEpoch),
    ...identifierFields(mapped, input),
    court: input.court,
    decision_date_ts: input.decisionDate ?? UNDATED_DECISION_TIMESTAMP,
    ...(input.decisionDate === null
      ? {}
      : { decision_date: input.decisionDate }),
  };
  const title = caseLawProjectionTitle(input);
  const decisionYear =
    input.decisionDate === null ? null : Number(input.decisionDate.slice(0, 4));
  const publisher = publisherProjection(corpusIndexPublisherFields(manifest), {
    documentAst: ast,
    metadata: input.metadata,
  });
  const stemmed = caseLawProjectionStemming(manifest, input);
  const summaryStem =
    stemmed === null || publisher.summary === null
      ? null
      : stemCorpusText(publisher.summary.value, stemmed.language);
  const chunks = chunkDocument({ ast, fallbackText: payload.text });
  const signals = rankingSignalFields(
    manifest,
    input,
    chunks.filter((chunk) => !chunk.otherEdition).length,
  );
  const passageIdentity = mapped.has("chunk_id");
  const passageKind = corpusIndexPassageKind(manifest);
  const decisionTerms = decisionTermsCollector(
    corpusIndexDecisionTerms(manifest),
  );
  const documents: CaseLawProjectionDocument[] = [];
  for (const chunk of chunks) {
    // Source-supplied plain text and fallback text can bypass inline projection.
    const text = caseLawIndexedPassageText(chunk.text);
    const textStem =
      stemmed === null ? null : stemCorpusText(text, stemmed.language);
    if (!chunk.otherEdition) {
      decisionTerms.add(text, textStem);
    }
    documents.push({
      ...shared,
      ...signals,
      // The manifest owns whether passages can be addressed independently;
      // the revision clause keeps this stable sequence inside its applied copy.
      ...(passageIdentity
        ? { chunk_id: `${input.documentId}:${chunk.seq}` }
        : {}),
      text,
      is_opening: chunk.seq === 0,
      ...(passageKind === null
        ? {}
        : {
            [passageKind.field]:
              chunk.seq === 0
                ? passageKind.values.opening
                : passageKind.values.body,
          }),
      ...(chunk.seq === 0 ? { title } : {}),
      ...(chunk.seq === 0 && decisionYear !== null
        ? { decision_year: decisionYear }
        : {}),
      // Opening passage only, like `title`: a document-level line repeated on
      // every passage would let one decision answer a broad query as many
      // times as it has passages. The summary's stem follows it, so the two
      // are always written together or not at all, and the classification
      // sits beside them under the same rule.
      ...(chunk.seq === 0 && publisher.summary !== null
        ? { [publisher.summary.field]: publisher.summary.value }
        : {}),
      ...(chunk.seq === 0 && publisher.keywords !== null
        ? { [publisher.keywords.field]: publisher.keywords.value }
        : {}),
      ...(chunk.seq === 0 && stemmed !== null && summaryStem !== null
        ? { [stemmed.fields.publisherSummary]: summaryStem }
        : {}),
      // Per passage, beside that passage's own text, so a stemmed phrase
      // matches inside one passage exactly as a surface phrase does.
      ...(stemmed !== null && textStem !== null && textStem !== ""
        ? { [stemmed.fields.text]: textStem }
        : {}),
      ...(chunk.anchorId === null ? {} : { anchor_id: chunk.anchorId }),
    });
  }
  return {
    ...decisionTerms.finish(documents, stemmed !== null),
    usProvisionKeys: groupContract.usProvisionKeys,
  };
};

export const buildCaseLawProjectionDocuments = (
  options: BuildCaseLawOptions,
): CaseLawProjectionDocument[] => buildCaseLawProjection(options).documents;

type LegislationManifest = Extract<
  CorpusIndexManifest,
  { family: "legislation" }
>;

type BuildLegislationOptions = ProjectionBuildBase & {
  manifest: LegislationManifest;
  input: LegislationV2ProjectionInput;
  /** Beside the input for the reason given at `BuildCaseLawOptions`. */
  projectionEpoch: bigint;
};

/** Engine document cap with room for indexing metadata. */
export const LEGISLATION_SINGLE_DOCUMENT_MAX_BYTES =
  CORPUS_PROJECTION_APPEND_MAX_SINGLE_REVISION_BYTES;

/** One document of a version: its whole text, or a cut of an oversized one. */
type LegislationPassage = { seq: number; text: string; passageCount: number };

type WriteLegislationPassage<TDocument> = (
  passage: LegislationPassage,
) => TDocument;

const legislationV2Writer =
  (
    input: LegislationV2ProjectionInput,
    revision: ProjectionRevision,
  ): WriteLegislationPassage<LegislationV2ProjectionDocument> =>
  ({ seq, text }) => ({
    ...sharedFields(input, revision),
    ...(seq === 0 ? { title: input.title } : {}),
    text,
    is_opening: seq === 0,
    status: input.status,
    eli: input.eli,
    ...(input.effectiveDate === null
      ? {}
      : { effective_date: input.effectiveDate }),
    ...(input.versionValidFrom === null
      ? {}
      : { version_valid_from: input.versionValidFrom }),
    ...(input.versionValidTo === null
      ? {}
      : { version_valid_to: input.versionValidTo }),
  });

type LegislationV4Manifest = Extract<
  CorpusIndexManifest,
  { generation: "legislation_v4" }
>;

/**
 * Every field of the mapping, so a field added to it has to be written here.
 * `undefined` is a field the document has no value for, and serializes to
 * nothing: the opening document writes no passage text and no passage title,
 * a body passage no title.
 */
type LegislationV4ProjectionDocument = {
  document_id: string;
  chunk_id: string;
  projection_revision: ProjectionRevision;
  [PROJECTION_GENERATION_FIELD]: LegislationV4Manifest["generation"];
  [COPY_EPOCH_FIELD]: number;
  [PASSAGE_COUNT_FIELD]: number;
  [PASSAGE_KIND_FIELD]: (typeof PASSAGE_KINDS)[keyof typeof PASSAGE_KINDS];
  jurisdiction: string;
  document_type: string | undefined;
  source: string;
  language: string;
  status: LegislationDocumentStatus;
  title: string | undefined;
  text: string | undefined;
  text_stem: string | undefined;
  [PASSAGE_TITLE_FIELD]: string | undefined;
  effective_date: string | undefined;
  [VALID_FROM_FIELD]: string;
  [VALID_UNTIL_FIELD]: string;
  [WINDOW_ERA_FIELD]: WindowEra;
};

true satisfies [LegislationV4Field] extends [
  keyof LegislationV4ProjectionDocument,
]
  ? [keyof LegislationV4ProjectionDocument] extends [LegislationV4Field]
    ? true
    : never
  : never;

type LegislationWriterOptions = Pick<
  BuildLegislationOptions,
  "manifest" | "input" | "revision" | "projectionEpoch"
>;

/**
 * What puts a version of a generation of whole-version documents over the
 * engine's cap on one document: its own text, as no such generation writes
 * stems. A generation written as passages is never cut.
 */
export type LegislationCut = "text";

type LegislationV4Options = LegislationWriterOptions & {
  manifest: LegislationV4Manifest;
  payload: CorpusDocumentPayload;
  /** The stemmer of the version's own language; null where it has none. */
  stemLanguage: MorphologyLanguage | null;
};

type LegislationProjection<TDocument> = {
  documents: TDocument[];
  cut: LegislationCut | null;
};

/**
 * A statute version as legislation_v4 writes it: one opening document with
 * the title, then the body passages of the case-law chunker, each with its
 * stored text, its stems and its version's title. Every document carries the
 * version's identity, copy and window. A document or a revision over its
 * ceiling is a refusal.
 */
const buildLegislationV4Projection = ({
  manifest,
  input,
  revision,
  projectionEpoch,
  payload,
  stemLanguage,
}: LegislationV4Options): Result<
  LegislationProjection<LegislationV4ProjectionDocument>,
  ChunkBudgetError
> => {
  const { status } = input;
  if (!isLegislationDocumentStatus(status)) {
    return panic(`Legislation status outside the vocabulary: ${status}`);
  }
  if (
    Buffer.byteLength(payload.text, "utf-8") >
    LIMITS.corpusPayloadMaxDecompressedBytes
  ) {
    return Result.err(
      new ChunkBudgetError({
        message: "Legislation text exceeds the projection ceiling",
      }),
    );
  }
  // A block is never split into passages, so one oversized block (a long
  // table, a source without paragraph breaks) is cut again by bytes.
  const chunks = Result.try({
    try: () =>
      chunkDocument({
        ast: hasUsableAst(payload.ast) ? payload.ast : null,
        fallbackText: payload.text,
      }).flatMap(({ text }) =>
        Buffer.byteLength(text, "utf-8") <= LEGISLATION_PASSAGE_TEXT_MAX_BYTES
          ? [text]
          : chunkLegislationDocument({ ast: null, fallbackText: text }).map(
              (piece) => piece.text,
            ),
      ),
    catch: (cause: unknown) => cause,
  });
  if (chunks.isErr()) {
    if (chunks.error instanceof ChunkBudgetError) {
      return Result.err(chunks.error);
    }
    return panic("Legislation chunker failed unexpectedly");
  }
  const { passageKind } = manifest.projection;
  const passageCount = chunks.value.length + 1;
  const version = {
    document_id: input.documentId,
    projection_revision: revision,
    [PROJECTION_GENERATION_FIELD]: manifest.generation,
    [COPY_EPOCH_FIELD]: copyEpochValue(projectionEpoch),
    [PASSAGE_COUNT_FIELD]: passageCount,
    jurisdiction: input.jurisdiction.toUpperCase(),
    document_type: input.documentType ?? undefined,
    source: input.sourceId,
    language: input.language,
    status,
    effective_date: legislationIndexEffectiveDate(
      manifest.projection.window,
      input.effectiveDate,
    ),
    ...legislationIndexWindow(manifest.projection.window, input),
  };
  // The same on every passage of the version, so stemmed once. Written into
  // each passage's text stems, so an inflected name of the act reaches the
  // passage as the text's inflected words do.
  const titleStems =
    stemLanguage === null ? null : stemCorpusText(input.title, stemLanguage);
  const opening: LegislationV4ProjectionDocument = {
    ...version,
    chunk_id: `${input.documentId}:0`,
    [PASSAGE_KIND_FIELD]: passageKind.values.opening,
    title: input.title,
    text: undefined,
    text_stem: undefined,
    [PASSAGE_TITLE_FIELD]: undefined,
  };
  const bodies: LegislationV4ProjectionDocument[] = chunks.value.map(
    (text, index) => ({
      ...version,
      chunk_id: `${input.documentId}:${String(index + 1)}`,
      [PASSAGE_KIND_FIELD]: passageKind.values.body,
      title: undefined,
      text,
      text_stem:
        stemLanguage === null || titleStems === null
          ? undefined
          : [stemCorpusText(text, stemLanguage), titleStems]
              .filter((stems) => stems !== "")
              .join(" "),
      [PASSAGE_TITLE_FIELD]: input.title,
    }),
  );
  const documents = [opening, ...bodies];
  let revisionBytes = 0;
  for (const document of documents) {
    const lineBytes = Buffer.byteLength(JSON.stringify(document), "utf-8");
    if (lineBytes > LEGISLATION_SINGLE_DOCUMENT_MAX_BYTES) {
      return Result.err(
        new ChunkBudgetError({
          message: "Legislation passage exceeds the single-document ceiling",
        }),
      );
    }
    revisionBytes += lineBytes + 1;
    if (revisionBytes > CORPUS_PROJECTION_APPEND_MAX_REVISION_BYTES) {
      return Result.err(
        new ChunkBudgetError({
          message: "Legislation revision exceeds the append safety ceiling",
        }),
      );
    }
  }
  return Result.ok({ documents, cut: null });
};

/** The version's stemmer, or why no document of it may be written. */
const legislationStemLanguage = (
  options: LegislationWriterOptions,
): Result<MorphologyLanguage | null, CorpusDocumentLanguageUndeclaredError> =>
  corpusIndexTextStemField(options.manifest) === null
    ? Result.ok(null)
    : corpusDocumentStemLanguage(options.input);

type LegislationDocument = { text: string };

type LegislationWhole<TDocument> =
  { type: "whole"; document: TDocument } | { type: "cut"; by: LegislationCut };

const overSingleDocument = (line: string): boolean =>
  Buffer.byteLength(line, "utf-8") > LEGISLATION_SINGLE_DOCUMENT_MAX_BYTES;

/** The version as one document, or why it has to be cut into several. */
const legislationWholeDocument = <TDocument extends LegislationDocument>(
  write: WriteLegislationPassage<TDocument>,
  text: string,
): LegislationWhole<TDocument> => {
  if (overSingleDocument(text)) {
    return { type: "cut", by: "text" };
  }
  const document = write({ seq: 0, text, passageCount: 1 });
  return overSingleDocument(JSON.stringify(document))
    ? { type: "cut", by: "text" }
    : { type: "whole", document };
};

/**
 * Whether a version's build reads its stored AST: always for a generation
 * written as passages, whose passages open at the AST's provisions; for one of
 * whole-version documents only where the version is cut, which cuts at the
 * AST's headings.
 */
export const legislationNeedsStoredAst = ({
  text,
  ...options
}: LegislationWriterOptions & { text: string }): boolean => {
  switch (options.manifest.generation) {
    case "legislation_v2":
    case "legislation_v3":
      return (
        legislationWholeDocument(
          legislationV2Writer(options.input, options.revision),
          text,
        ).type === "cut"
      );
    case "legislation_v4":
      return true;
    default:
      options.manifest satisfies never;
      return panic(`Unhandled manifest: ${String(options.manifest)}`);
  }
};

const buildLegislationDocuments = <TDocument extends LegislationDocument>(
  write: WriteLegislationPassage<TDocument>,
  payload: CorpusDocumentPayload,
): Result<LegislationProjection<TDocument>, ChunkBudgetError> => {
  if (
    Buffer.byteLength(payload.text, "utf-8") >
    LIMITS.corpusPayloadMaxDecompressedBytes
  ) {
    return Result.err(
      new ChunkBudgetError({
        message: "Legislation text exceeds the projection ceiling",
      }),
    );
  }
  const whole = legislationWholeDocument(write, payload.text);
  if (whole.type === "whole") {
    return Result.ok({ documents: [whole.document], cut: null });
  }
  const chunks = Result.try({
    try: () =>
      chunkLegislationDocument({
        ast: hasUsableAst(payload.ast) ? payload.ast : null,
        fallbackText: payload.text,
      }),
    catch: (cause: unknown) => cause,
  });
  if (chunks.isErr()) {
    if (chunks.error instanceof ChunkBudgetError) {
      return Result.err(chunks.error);
    }
    return panic("Legislation chunker failed unexpectedly");
  }
  const passages: TDocument[] = [];
  let revisionBytes = 0;
  for (const { seq, text } of chunks.value) {
    const passage = write({ seq, text, passageCount: chunks.value.length });
    const lineBytes = Buffer.byteLength(JSON.stringify(passage), "utf-8");
    if (lineBytes > LEGISLATION_SINGLE_DOCUMENT_MAX_BYTES) {
      return Result.err(
        new ChunkBudgetError({
          message: "Legislation passage exceeds the single-document ceiling",
        }),
      );
    }
    revisionBytes += lineBytes + 1;
    if (revisionBytes > CORPUS_PROJECTION_APPEND_MAX_REVISION_BYTES) {
      return Result.err(
        new ChunkBudgetError({
          message: "Legislation revision exceeds the append safety ceiling",
        }),
      );
    }
    passages.push(passage);
  }
  return Result.ok({ documents: passages, cut: whole.by });
};

type BuildLegislationV2Options = ProjectionBuildBase & {
  input: LegislationV2ProjectionInput;
};

export const buildLegislationV2ProjectionDocuments = ({
  input,
  payload,
  revision,
}: BuildLegislationV2Options): Result<
  LegislationV2ProjectionDocument[],
  ChunkBudgetError
> =>
  buildLegislationDocuments(legislationV2Writer(input, revision), payload).map(
    ({ documents }) => documents,
  );

type CorpusProjection = {
  documents: Record<string, unknown>[];
  /** Why a statute version is over a ceiling on one document; null otherwise. */
  legislationCut: LegislationCut | null;
} & Pick<GroupContractProjection, "usProvisionKeys">;

type CorpusProjectionBuildError =
  ChunkBudgetError | CorpusDocumentLanguageUndeclaredError;

/** A statute version's documents and its cut, by its generation's layout. */
const buildLegislationProjection = (
  options: Extract<
    BuildCorpusProjectionDocumentsOptions,
    { family: "legislation" }
  >,
): Result<CorpusProjection, CorpusProjectionBuildError> => {
  const stemLanguage = legislationStemLanguage(options);
  if (stemLanguage.isErr()) {
    return Result.err(stemLanguage.error);
  }
  const { manifest } = options;
  const projection = ({
    documents,
    cut,
  }: LegislationProjection<Record<string, unknown>>): CorpusProjection => ({
    documents,
    legislationCut: cut,
    usProvisionKeys: null,
  });
  switch (manifest.generation) {
    case "legislation_v2":
    case "legislation_v3":
      return buildLegislationDocuments(
        legislationV2Writer(options.input, options.revision),
        options.payload,
      ).map(projection);
    case "legislation_v4":
      return buildLegislationV4Projection({
        ...options,
        manifest,
        stemLanguage: stemLanguage.value,
      }).map(projection);
    default:
      manifest satisfies never;
      return panic(`Unhandled manifest: ${String(manifest)}`);
  }
};

export const buildCorpusProjection = (
  options: BuildCorpusProjectionDocumentsOptions,
): Result<CorpusProjection, CorpusProjectionBuildError> => {
  switch (options.family) {
    case "case_law": {
      const language = corpusDocumentStemLanguage(options.input);
      if (language.isErr()) {
        return Result.err(language.error);
      }
      return Result.try({
        try: () => ({
          ...buildCaseLawProjection({
            manifest: options.manifest,
            input: options.input,
            payload: options.payload,
            revision: options.revision,
            projectionEpoch: options.projectionEpoch,
          }),
          legislationCut: null,
        }),
        catch: (cause: unknown) => {
          if (cause instanceof ChunkBudgetError) {
            return cause;
          }
          return panic("Case-law projection builder failed unexpectedly");
        },
      });
    }
    case "legislation":
      return buildLegislationProjection(options);
    default:
      options satisfies never;
      return panic(`Unhandled options: ${String(options)}`);
  }
};

export const buildCorpusProjectionDocuments = (
  options: BuildCorpusProjectionDocumentsOptions,
): Result<Record<string, unknown>[], CorpusProjectionBuildError> =>
  buildCorpusProjection(options).map(({ documents }) => documents);
