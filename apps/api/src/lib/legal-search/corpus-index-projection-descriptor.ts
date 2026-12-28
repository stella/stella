import { panic } from "better-result";

import type { DecisionIdentifierOmissionCounts } from "@stll/legal-ast/decision-identifier";
import {
  corpusDocumentStemLanguage,
  documentMorphologyLanguage,
} from "@stll/legal-morphology/corpus-language";
import { morphologyKey } from "@stll/legal-morphology/stem";

import { publisherKeywordsOf } from "@/api/lib/case-law/publisher-summary";
import type { CaseLawRankingSignals } from "@/api/lib/legal-search/case-law-ranking-signals";
import { EMPTY_CORPUS_CONTENT_HASHES } from "@/api/lib/legal-search/corpus-content-hash";
import { UNDATED_DECISION_TIMESTAMP } from "@/api/lib/legal-search/corpus-index-config";
import {
  type CorpusIndexGroupContract,
  corpusIndexGroupContractForJurisdiction,
  type ProvisionKeysGroupContract,
  requireCourtPartitionIdentity,
} from "@/api/lib/legal-search/corpus-index-group-contract";
import {
  corpusIndexContractDigest,
  corpusIndexIdFromManifest,
  type CorpusIndexManifest,
  corpusIndexManifestDigest,
  type CorpusIndexPublisherFields,
  corpusIndexPublisherFields,
  corpusIndexRankingSignals,
  corpusIndexTextStemField,
} from "@/api/lib/legal-search/corpus-index-manifest";
import {
  type LegislationExpressionClassification,
  typedLegislationClassification,
} from "@/api/lib/legal-search/legislation-expression-classification";
import {
  projectedHeadnoteOf,
  projectedSummaryOf,
} from "@/api/lib/legal-search/projected-publisher-text";

type ProjectionInputBase = {
  documentId: string;
  sourceId: string;
  jurisdiction: string;
  language: string;
  documentType: string | null;
  contentHash: string | null;
  redistributionEligible: boolean;
};

export type CaseLawProjectionInput = ProjectionInputBase & {
  family: "case_law";
  redacted: boolean;
  /**
   * The publisher listed this decision and never served its detail (guide
   * rule 20). The row is durable and unpublished, so it is erased from the
   * projection rather than indexed — including when a later partial
   * observation gives it a body while the marker still stands.
   */
  listingOnly: boolean;
  /**
   * The decision was retired into a canonical copy through a decision alias
   * (`retired_at`). Its UUID stays resolvable to the survivor, and no
   * generation holds a copy of it, so a search can never return both.
   */
  retired: boolean;
  caseNumber: string | null;
  /**
   * The identifiers a projection shows: at most
   * `DECISION_IDENTIFIER_SHOWN_MAX_COUNT`, ordered by the presentation owner.
   */
  identifiers: readonly { type: string; value: string }[];
  /** The identifiers the decision stores beyond those shown. */
  identifiersOmitted: number;
  identifiersOmittedByType?: DecisionIdentifierOmissionCounts;
  court: string;
  /** The directory court id, where the jurisdiction stores one. */
  courtId: string | null;
  decisionDate: string | null;
  ecli: string | null;
  /**
   * Publisher metadata as the adapter recorded it, read only through
   * `publisherSummaryOf`. The document AST is that summary's other source and
   * is deliberately absent here: it lives in object storage, while this input
   * is assembled per row inside the canonical transaction.
   */
  metadata: Record<string, unknown> | null;
  /**
   * The courts' own legal sentences about the decision that may be shown
   * (`readCaseLawCourtSentences`). Written and fingerprinted as part of the
   * publisher's headnote, so a sentence added or withdrawn re-projects the
   * decision, and one without any keeps its fingerprint.
   */
  courtSentences: readonly string[];
  /**
   * The provision keys of the decision's recorded provision links, distinct
   * and sorted (`@/api/lib/case-law/provision-keys`). Empty for a decision of
   * a group that takes no keys from recorded links: only a `provision_keys_v1`
   * group with that source reads them, writes them and fingerprints them.
   */
  provisionKeys: readonly string[];
  /**
   * What search ranks the decision by beyond its text
   * (`readCaseLawRankingSignals`). Read for every decision; only a generation
   * whose manifest carries ranking signals writes them and fingerprints them.
   */
  rankingSignals: CaseLawRankingSignals;
  /**
   * The generation the gated flip moved this decision's jurisdiction away
   * from (the jurisdiction-serving pointer's `from_generation`), or null while
   * no flip has happened. That generation, and only that one, holds no copy of
   * the decision any more: its projection is an erasure, which is how what the
   * vacated generation still holds is purged once readers have moved. Every
   * other generation, a whole one being built for promotion included, projects
   * the decision as usual.
   */
  vacatedFrom: string | null;
};

export type LegislationV2ProjectionInput = ProjectionInputBase &
  LegislationExpressionClassification & {
    family: "legislation";
    title: string;
    status: string;
    effectiveDate: string | null;
    versionValidFrom: string | null;
    versionValidTo: string | null;
    eli: string;
  };

export type CorpusIndexProjectionInput =
  CaseLawProjectionInput | LegislationV2ProjectionInput;

export type CorpusIndexProjectionDescriptor =
  | { action: "erase" }
  | { action: "upsert"; fingerprint: string; indexId: string };

/**
 * The fields that decide whether a generation erases a document. None of
 * them depends on the rest of the row's shape, so an erasure is decided
 * before any check of that shape, and a row that cannot become projection
 * input can still leave every index.
 */
export type CorpusIndexProjectionErasureGate =
  | Pick<
      CaseLawProjectionInput,
      | "family"
      | "contentHash"
      | "redistributionEligible"
      | "redacted"
      | "listingOnly"
      | "retired"
      | "vacatedFrom"
    >
  | Pick<
      LegislationV2ProjectionInput,
      "family" | "contentHash" | "redistributionEligible" | "windowDisposition"
    >;

/** Whether `manifest`'s generation holds no copy of the document. */
export const corpusIndexProjectionErases = (
  manifest: CorpusIndexManifest,
  gate: CorpusIndexProjectionErasureGate,
): boolean =>
  gate.contentHash === null ||
  EMPTY_CORPUS_CONTENT_HASHES.includes(gate.contentHash) ||
  !gate.redistributionEligible ||
  (gate.family === "case_law" &&
    (gate.redacted ||
      gate.listingOnly ||
      gate.retired ||
      gate.vacatedFrom === manifest.generation)) ||
  // A withdrawn version is a tombstone the publisher no longer lists: it
  // stays openable by id, and no search may find it.
  (gate.family === "legislation" && gate.windowDisposition === "withdrawn");

export const caseLawProjectionTitle = ({
  identifiers,
  caseNumber,
  court,
}: Pick<
  CaseLawProjectionInput,
  "identifiers" | "caseNumber" | "court"
>): string => {
  const reference =
    identifiers.length === 0
      ? (caseNumber ??
        panic(
          "A record without an indexed number must have a display identifier",
        ))
      : identifiers.map(({ value }) => value).join(" · ");
  return `${reference} — ${court}`;
};

type PublisherFingerprintFields = {
  publisherSummary?: string | null;
  keywords?: string | null;
};

/**
 * The publisher text a generation's fingerprint covers. Keyed by what the
 * reading means rather than by the field it lands in, and derived from the
 * same union the writer branches on, so a fingerprint cannot describe a
 * reading the writer does not perform.
 */
const publisherFingerprintFields = (
  publisher: CorpusIndexPublisherFields,
  {
    metadata,
    courtSentences,
  }: Pick<CaseLawProjectionInput, "metadata" | "courtSentences">,
): PublisherFingerprintFields => {
  const input = { documentAst: null, metadata, courtSentences };
  switch (publisher.kind) {
    case "none":
      return {};
    case "summary":
      return { publisherSummary: projectedSummaryOf(input) };
    case "summary_and_keywords":
      return {
        publisherSummary: projectedHeadnoteOf(input),
        keywords: publisherKeywordsOf(input),
      };
    default:
      publisher satisfies never;
      return panic(`Unhandled publisher fields: ${String(publisher)}`);
  }
};

const linkedKeysFingerprintFields = (
  source: ProvisionKeysGroupContract["keySource"],
  input: CaseLawProjectionInput,
): { provisionKeys?: readonly string[] } => {
  switch (source.type) {
    case "recorded_links":
      return { provisionKeys: input.provisionKeys.toSorted() };
    case "us_code_reader":
      return {};
    default:
      source satisfies never;
      return panic(`Unhandled provision key source: ${String(source)}`);
  }
};

/**
 * What a group contract adds to a fingerprint: nothing for a group under its
 * manifest's contract, so every such fingerprint keeps its bytes. A
 * court-partitioned group covers its effective contract and the court
 * identity it writes, so a contract change or a court correction re-projects
 * the decision. A group with provision keys covers its effective contract and,
 * where they come from recorded links, the sorted keys it writes, so a link
 * recorded, corrected or removed re-projects the decision. Keys the builder
 * reads from the text follow from the content hash and the reader's revision
 * in the effective contract, and nothing else moves them.
 */
const groupContractFingerprintFields = (
  contract: CorpusIndexGroupContract,
  input: CaseLawProjectionInput,
): { groupContract?: Record<string, string | readonly string[]> } => {
  switch (contract.type) {
    case "base":
      return {};
    case "court_partition_v1": {
      const { courtId, courtPartition } = requireCourtPartitionIdentity(input);
      return {
        groupContract: {
          effectiveDigest: contract.effectiveDigest,
          courtId,
          courtPartition,
        },
      };
    }
    case "provision_keys_v1":
      return {
        groupContract: {
          effectiveDigest: contract.effectiveDigest,
          ...linkedKeysFingerprintFields(contract.keySource, input),
        },
      };
    default:
      contract satisfies never;
      return panic(`Unhandled group contract: ${String(contract)}`);
  }
};

/**
 * What the ranking signals add to a fingerprint: nothing for a generation that
 * does not write them, so every earlier fingerprint keeps its bytes. One that
 * does covers each value it writes that can move without the decision being
 * edited (its authority bucket, whether its language group is shared) and the
 * inputs the court tier is resolved from, so the decisions whose written
 * signals moved re-project, and no others. The passage count is covered by
 * the content hash it is derived from.
 */
const rankingSignalFingerprintFields = (
  writesRankingSignals: boolean,
  input: CaseLawProjectionInput,
): { rankingSignals?: Record<string, string | number | boolean | null> } =>
  writesRankingSignals
    ? {
        rankingSignals: {
          citationAuthorityBucket: input.rankingSignals.citationAuthorityBucket,
          courtId: input.courtId,
          languageGroupKey: input.rankingSignals.languageGroupKey,
          languageGroupShared: input.rankingSignals.languageGroupShared,
        },
      }
    : {};

/**
 * A document in a language its jurisdiction does not declare is blocked, not
 * built. Its fingerprint carries that mark, and only its: every declared
 * document keeps the fingerprint it had, and declaring the language later
 * changes exactly the blocked documents' fingerprints, which makes their
 * states eligible again.
 */
export const undeclaredLanguageFingerprintFields = (
  input: Pick<ProjectionInputBase, "jurisdiction" | "language">,
): { documentLanguage?: "undeclared" } =>
  corpusDocumentStemLanguage(input).isErr()
    ? { documentLanguage: "undeclared" }
    : {};

/**
 * What a generation's manifest answers for a document in one jurisdiction,
 * apart from the document's own fields: its index, its group's contract, and
 * what the generation fingerprints. A manifest that cannot answer (a
 * jurisdiction it declares no index for, among others) is a configuration
 * failure, never the document's, so `deriveCorpusProjectionRow` resolves this
 * outside a row's own derivation and the failure fails its caller.
 */
export type CorpusIndexProjectionTarget = {
  manifestDigest: string;
  indexId: string;
  stemsDocuments: boolean;
  publisher: CorpusIndexPublisherFields;
  writesRankingSignals: boolean;
  /** The jurisdiction's group contract; case law only. */
  groupContract: CorpusIndexGroupContract | null;
};

export const corpusIndexProjectionTarget = (
  manifest: CorpusIndexManifest,
  jurisdiction: string,
): CorpusIndexProjectionTarget => ({
  manifestDigest: corpusIndexManifestDigest(manifest),
  indexId: corpusIndexIdFromManifest(manifest, jurisdiction),
  stemsDocuments: corpusIndexTextStemField(manifest) !== null,
  publisher: corpusIndexPublisherFields(manifest),
  writesRankingSignals: corpusIndexRankingSignals(manifest) !== null,
  groupContract:
    manifest.family === "case_law"
      ? corpusIndexGroupContractForJurisdiction(manifest, jurisdiction)
      : null,
});

/**
 * `input`'s descriptor under `manifest`'s generation. With `target` given, it
 * was resolved for the input's jurisdiction already, and nothing here asks
 * the manifest anything but whether the document is erased.
 */
export const deriveCorpusIndexProjectionDescriptor = (
  manifest: CorpusIndexManifest,
  input: CorpusIndexProjectionInput,
  target?: CorpusIndexProjectionTarget,
): CorpusIndexProjectionDescriptor => {
  if (manifest.family !== input.family) {
    return panic(
      `Corpus projection family mismatch: ${manifest.family}/${input.family}`,
    );
  }
  if (corpusIndexProjectionErases(manifest, input)) {
    return { action: "erase" };
  }

  const {
    manifestDigest,
    indexId,
    stemsDocuments,
    publisher,
    writesRankingSignals,
    groupContract,
  } = target ?? corpusIndexProjectionTarget(manifest, input.jurisdiction);
  // The manifest digest pins the stem *fields*; the algorithms filling them
  // live outside it, so a stemmer change would otherwise leave
  // already-projected documents holding stems the read path no longer asks
  // for. A generation that writes stem fields folds in the key of the
  // document's own language, the one the builder stems it under, so a change
  // to one language re-projects that language's documents alone; one that
  // writes none keeps the fingerprints it already has.
  const morphology = stemsDocuments
    ? { morphology: morphologyKey(documentMorphologyLanguage(input.language)) }
    : {};
  const common = {
    contract: "corpus-index-projection-v1",
    manifestDigest,
    documentId: input.documentId,
    contentHash: input.contentHash,
    indexId,
    jurisdiction: input.jurisdiction.toUpperCase(),
    source: input.sourceId,
    language: input.language,
    documentType: input.documentType,
    redistributionEligible: true,
    ...morphology,
  } as const;

  switch (input.family) {
    case "case_law": {
      // A fingerprint has to cover everything the generation writes, under the
      // exact reading that generation writes it with. The AST source is
      // already covered through `contentHash`; the metadata sources are not,
      // so a generation carrying a publisher field folds its metadata reading
      // in and re-projects when a publisher edits it. A generation without the
      // fields keeps the fingerprints it already has.
      const publisherFields = publisherFingerprintFields(publisher, input);
      return {
        action: "upsert",
        indexId,
        fingerprint: corpusIndexContractDigest({
          ...common,
          title: caseLawProjectionTitle(input),
          caseNumber: input.caseNumber,
          court: input.court,
          decisionDate: input.decisionDate,
          decisionDateTimestamp:
            input.decisionDate ?? UNDATED_DECISION_TIMESTAMP,
          ecli: input.ecli,
          ...publisherFields,
          ...groupContractFingerprintFields(
            groupContract ??
              panic("A case-law target carries its group contract"),
            input,
          ),
          ...rankingSignalFingerprintFields(writesRankingSignals, input),
          ...undeclaredLanguageFingerprintFields(input),
          // Only where identifiers are hidden, so every fingerprint projected
          // before the count existed keeps its bytes.
          ...(input.identifiersOmitted === 0
            ? {}
            : {
                identifiersOmitted: input.identifiersOmitted,
                identifiersOmittedByType: input.identifiersOmittedByType,
              }),
        }),
      };
    }
    case "legislation": {
      // The classification only where a version carries one it could not
      // have before, so every fingerprint projected before it keeps its
      // bytes and no untyped version re-projects.
      const classification = typedLegislationClassification(input);
      return {
        action: "upsert",
        indexId,
        fingerprint: corpusIndexContractDigest({
          ...common,
          title: input.title,
          status: input.status,
          effectiveDate: input.effectiveDate,
          versionValidFrom: input.versionValidFrom,
          versionValidTo: input.versionValidTo,
          eli: input.eli,
          ...(classification === null ? {} : { classification }),
          // A generation that writes no stems builds a version in any language.
          ...(stemsDocuments ? undeclaredLanguageFingerprintFields(input) : {}),
        }),
      };
    }
    default:
      input satisfies never;
      return panic(`Unhandled input: ${String(input)}`);
  }
};
