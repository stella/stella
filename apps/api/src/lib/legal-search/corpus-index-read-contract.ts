import { panic, TaggedError } from "better-result";

import { CASE_LAW_JURISDICTIONS } from "@stll/api-contract/case-law-jurisdictions";
import {
  corpusDocumentStemLanguages,
  corpusMorphologyLanguage,
  documentMorphologyLanguage,
} from "@stll/legal-morphology/corpus-language";
import { functionWordsFor } from "@stll/legal-morphology/function-words";
import {
  LEGACY_STEMMERS,
  type MorphologyLanguage,
} from "@stll/legal-morphology/stem";

import { isCaseLawIndexGroup } from "@/api/lib/legal-search/case-law-index-groups";
import type { CorpusFamily } from "@/api/lib/legal-search/corpus-generation-contract";
import { PROVISION_KEYS_FIELD } from "@/api/lib/legal-search/corpus-index-config";
import {
  caseLawManifestGroups,
  type CorpusIndexGroupContract,
  corpusIndexGroupContractForJurisdiction,
  resolveCorpusIndexGroupContract,
} from "@/api/lib/legal-search/corpus-index-group-contract";
import {
  corpusIndexFastFields,
  type CorpusIndexManifest,
  corpusIndexManifestCoversJurisdiction,
  corpusIndexPassageKind,
  corpusIndexPositionalFields,
  type CorpusIndexPublisherFields,
  corpusIndexPublisherFields,
  type CorpusIndexStemFields,
  corpusIndexStemFields,
  corpusIndexTextStemField,
  type LegislationIndexWindowContract,
  legislationIndexWindowContract,
  requireCorpusIndexManifest,
} from "@/api/lib/legal-search/corpus-index-manifest";
import type {
  CorpusLegacyStemming,
  CorpusStemming,
} from "@/api/lib/legal-search/corpus-query";

/**
 * The serving case-law generation cannot answer a case-law read: its index
 * mapping does not support what the read contract requires. A configuration
 * failure, not a request one — the deployment is pointed at a generation
 * built before the contract — so it names the generation and the field.
 */
export class CorpusIndexReadContractError extends TaggedError(
  "CorpusIndexReadContractError",
)<{
  message: string;
}> {}

export type CaseLawIndexReadContract = {
  family: "case_law";
  openingPassageQuery: string;
  yearFacetField: string;
  /**
   * The stem companions this generation maps, or null. The query builder may
   * name a field only when it appears here: the case-law doc mapping is
   * `strict`, so a clause over a field the index never declared is not a
   * narrower query but an invalid one.
   */
  stemFields: CorpusIndexStemFields | null;
  /**
   * The fields this generation indexes with positions, read off its mapping.
   * Only these can answer a phrase.
   */
  positionalFields: ReadonlySet<string>;
  /**
   * Full-text fields this generation maps beside the ones a bare term already
   * reaches. Named explicitly by a query or not matched at all.
   */
  searchableFields: readonly string[];
  /**
   * The publisher's classification, kept apart from the fields above rather
   * than listed with them: it is the newest and weakest of a query's
   * alternatives, and the leaf budget pays for it only after every token's
   * stems and older alternatives, so naming it can never cost a query the
   * matches it had without it.
   */
  keywordFields: readonly string[];
};

type PublisherQueryFields = Pick<
  CaseLawIndexReadContract,
  "searchableFields" | "keywordFields"
>;

/**
 * The publisher fields of a generation, as the lists a query may name them
 * in. Both are matched only where a clause asks for them; what a bare term
 * reaches is the index's own decision and neither is part of it. One switch
 * answers for both, so the two lists cannot drift into disagreeing about what
 * a generation maps.
 */
const publisherQueryFields = (
  publisher: CorpusIndexPublisherFields,
): PublisherQueryFields => {
  switch (publisher.kind) {
    case "none":
      return { searchableFields: [], keywordFields: [] };
    case "summary":
      return {
        searchableFields: [publisher.summaryField],
        keywordFields: [],
      };
    case "summary_and_keywords":
      return {
        searchableFields: [publisher.summaryField],
        keywordFields: [publisher.keywordsField],
      };
    default:
      publisher satisfies never;
      return panic(`Unhandled publisher fields: ${String(publisher)}`);
  }
};

/**
 * The field a case-law search counts distinct decisions by, proven
 * aggregatable.
 *
 * The index unit is a passage, so every number that describes decisions — a
 * facet bucket, a result total — is a cardinality over the document id, and an
 * aggregation reads a columnar store, which only a fast field has. A
 * generation that does not mark it fast can therefore report passage counts or
 * nothing, and the first is worse: a filter rail of plausible, wrong numbers
 * next to every court.
 *
 * So this is an assertion, not a capability check. A search asks once, before
 * any engine work, and a deployment pointed at such a generation fails every
 * case-law corpus search loudly instead of serving one.
 */
export const requireCaseLawDecisionCountField = (
  generation: string,
): string => {
  const manifest = requireCorpusIndexManifest("case_law", generation);
  const field = manifest.projection.documentIdField;
  if (corpusIndexFastFields(manifest).has(field)) {
    return field;
  }
  const message = `Generation ${manifest.generation} does not mark ${field} fast, so a search cannot count decisions`;
  // A panic, because no request can recover from it and no caller should try:
  // the deployment is pointed at a generation it cannot read. The tagged error
  // rides along as the cause so the failure still reports what it was.
  return panic(message, new CorpusIndexReadContractError({ message }));
};

/**
 * What one index group of a case-law generation lets a query name. Per group
 * rather than per generation, because a group created under a contract of its
 * own maps fields its generation's other groups do not, and a clause over a
 * field the index never declared is not a narrower query but an invalid one.
 */
export type CaseLawIndexGroupReadContract = {
  /** The raw multi-valued provision key field, or null where none is mapped. */
  provisionKeysField: string | null;
};

/**
 * The field an index maps its decisions' provision keys under, read off the
 * contract of the one group a read targets; null where that contract maps
 * none and for a read that spans groups (a null contract). Exhaustive, so a
 * new contract states whether it maps the field rather than reading as none.
 */
export const corpusIndexProvisionKeysField = (
  contract: CorpusIndexGroupContract | null,
): string | null => {
  if (contract === null) {
    return null;
  }
  switch (contract.type) {
    case "provision_keys_v1":
      return PROVISION_KEYS_FIELD;
    case "base":
    case "court_partition_v1":
      return null;
    default:
      contract satisfies never;
      return panic("Unknown corpus index group contract");
  }
};

/**
 * The read contract of one index group of a case-law generation. A group the
 * generation does not hold maps nothing in it.
 */
export const caseLawIndexGroupReadContract = (
  generation: string,
  indexGroup: string,
): CaseLawIndexGroupReadContract => {
  const manifest = requireCorpusIndexManifest("case_law", generation);
  if (manifest.family !== "case_law") {
    return panic(`Not a case-law generation: ${generation}`);
  }
  const held =
    isCaseLawIndexGroup(indexGroup) &&
    caseLawManifestGroups(manifest).includes(indexGroup);
  const contract = held
    ? resolveCorpusIndexGroupContract({ manifest, indexGroup })
    : null;
  return { provisionKeysField: corpusIndexProvisionKeysField(contract) };
};

/**
 * The read contract of the one group a jurisdiction's decisions are written
 * to in this generation: does the target serving this jurisdiction have
 * provision keys? A read with no jurisdiction spans groups and so names no
 * group-specific field.
 */
export const caseLawJurisdictionReadContract = (
  generation: string,
  jurisdiction: string | undefined,
): CaseLawIndexGroupReadContract => {
  if (jurisdiction === undefined) {
    return { provisionKeysField: null };
  }
  const manifest = requireCorpusIndexManifest("case_law", generation);
  if (
    manifest.family !== "case_law" ||
    !corpusIndexManifestCoversJurisdiction(manifest, jurisdiction)
  ) {
    return { provisionKeysField: null };
  }
  const contract = corpusIndexGroupContractForJurisdiction(
    manifest,
    jurisdiction,
  );
  return { provisionKeysField: corpusIndexProvisionKeysField(contract) };
};

export type LegislationIndexReadContract = {
  family: "legislation";
  openingPassageQuery: string;
  /** The stem companion of the text, or null; see the case-law contract. */
  textStemField: string | null;
  /** The fields indexed with positions: only these can answer a phrase. */
  positionalFields: ReadonlySet<string>;
  /**
   * How a query asks this generation for the versions of a date, or null where
   * it cannot and PostgreSQL alone filters them.
   */
  window: LegislationIndexWindowContract | null;
};

export type CorpusIndexReadContract =
  CaseLawIndexReadContract | LegislationIndexReadContract;

/**
 * The clause selecting one document per decision. The passage kind where the
 * generation maps it: a tag, so the engine skips the splits of body passages
 * before opening them. The flag otherwise, and for any read spanning both
 * kinds of generation, because every index maps it.
 */
const openingPassageQuery = (manifest: CorpusIndexManifest): string => {
  const passageKind = corpusIndexPassageKind(manifest);
  return passageKind === null
    ? `${manifest.projection.openingField}:true`
    : `${passageKind.field}:${passageKind.values.opening}`;
};

/**
 * Query capabilities owned by a generation's physical schema. Every field name
 * is derived from the generation's immutable manifest, so readers cannot drift
 * from writers when a generation changes shape.
 */
export function corpusIndexReadContract(
  family: "case_law",
  generation: string,
): CaseLawIndexReadContract;
export function corpusIndexReadContract(
  family: "legislation",
  generation: string,
): LegislationIndexReadContract;
export function corpusIndexReadContract(
  family: CorpusFamily,
  generation: string,
): CorpusIndexReadContract;
export function corpusIndexReadContract(
  family: CorpusFamily,
  generation: string,
): CorpusIndexReadContract {
  const manifest = requireCorpusIndexManifest(family, generation);
  switch (manifest.family) {
    case "case_law":
      return {
        family: manifest.family,
        openingPassageQuery: openingPassageQuery(manifest),
        yearFacetField: manifest.projection.yearFacetField,
        stemFields: corpusIndexStemFields(manifest),
        positionalFields: corpusIndexPositionalFields(manifest),
        ...publisherQueryFields(corpusIndexPublisherFields(manifest)),
      };
    case "legislation":
      return {
        family: manifest.family,
        openingPassageQuery: openingPassageQuery(manifest),
        textStemField: corpusIndexTextStemField(manifest),
        positionalFields: corpusIndexPositionalFields(manifest),
        window: legislationIndexWindowContract(manifest),
      };
    default:
      manifest satisfies never;
      return panic(`Unhandled manifest: ${String(manifest)}`);
  }
}

type CaseLawCorpusQueryFieldsOptions = {
  generation: string;
  /** The query's jurisdiction, or undefined for an unscoped search. */
  jurisdiction: string | undefined;
  /** The request's language filter, when it carries one. */
  language: string | undefined;
};

type CaseLawDocumentStems = {
  /** Sorted, at least one. */
  languages: readonly [MorphologyLanguage, ...MorphologyLanguage[]];
  /** The headnote's stem field. */
  headnoteField: string;
  /** Each passage's own stem field, beside its surface `text`. */
  textField: string;
};

export type CaseLawCorpusQueryFields = {
  /** The clause selecting each decision's opening passage. */
  openingPassageQuery: string;
  surfaceFields: readonly string[];
  keywordFields: readonly string[];
  stemming: CorpusStemming | null;
  /**
   * The stemmers the searched documents' stems were written with, for the
   * fields that hold each document's stems in its own language (the
   * decision-level terms, the headnote stems); null where the generation
   * writes no stems or no searched document's language has a stemmer.
   *
   * Not {@link stemming}'s one language: that answers which language the
   * reader writes in, and a search spanning several (unscoped, or the
   * European index without a language filter) has none, yet its documents
   * were each stemmed under their own. Asking those fields only for the typed
   * form would miss every inflection.
   */
  documentStems: CaseLawDocumentStems | null;
  legacyStemming?: CorpusLegacyStemming | undefined;
  /**
   * The words a query in this language may stop requiring, or null where it
   * requires every one it carries.
   *
   * Resolved beside the stemming language and from the same answer, because
   * both are the same question — which language is the reader writing in —
   * and two resolvers would eventually disagree. It does not depend on the
   * generation's stem fields the way {@link CorpusStemming} does: dropping a
   * function word is a decision about the reader's text, not about a field
   * the index declares, so a generation that maps no stem companion still
   * gets it.
   */
  functionWords: ReadonlySet<string> | null;
};

/**
 * Which fields beyond the default ones a case-law query may name, and under
 * which language its words are stemmed.
 *
 * Both read paths resolve it here rather than each assembling its own answer,
 * for the same reason both assemble their query through one builder: two
 * answers to what the engine sees is the failure this indirection exists to
 * prevent. A generation that maps nothing extra yields the query it yields
 * today.
 *
 * {@link caseLawQueryLanguage} is the one answer to which language the
 * reader is writing in, because two answers to that question is how the
 * stemming and the function-word exclusion drift apart.
 *
 * The stemming language comes from the request's `language` filter first,
 * because that filter names the documents whose stems are being matched: a
 * search scoped to `EU` but filtered to Czech text has to stem Czech, and a
 * filter with no country at all has no jurisdiction to fall back on. Only when
 * the request names no language does the jurisdiction answer, and an unscoped
 * search — spanning every jurisdiction of a generation — answers with none.
 * A language filter naming text no stemmer covers yields no stemming rather
 * than the jurisdiction's, which would stem the reader's words against a
 * language the documents are not written in.
 */
export const caseLawQueryLanguage = ({
  jurisdiction,
  language,
}: Omit<
  CaseLawCorpusQueryFieldsOptions,
  "generation"
>): MorphologyLanguage | null =>
  language === undefined
    ? corpusMorphologyLanguage(jurisdiction)
    : documentMorphologyLanguage(language);

/**
 * The stemmers the documents a case-law read reaches were projected under.
 *
 * A language filter names the documents' language, so it answers alone (and
 * a language with no stemmer answers none). Otherwise the documents are those
 * of the read's jurisdiction, or of every jurisdiction the generation holds,
 * each in the languages its jurisdiction declares: the same declaration the
 * projection refuses an undeclared language against, so the two sides cannot
 * drift.
 */
const caseLawReadDocumentStemLanguages = ({
  generation,
  jurisdiction,
  language,
}: CaseLawCorpusQueryFieldsOptions): readonly MorphologyLanguage[] => {
  if (language !== undefined) {
    const stem = documentMorphologyLanguage(language);
    return stem === null ? [] : [stem];
  }
  if (jurisdiction !== undefined) {
    return corpusDocumentStemLanguages([jurisdiction]);
  }
  const manifest = requireCorpusIndexManifest("case_law", generation);
  return corpusDocumentStemLanguages(
    CASE_LAW_JURISDICTIONS.filter((held) =>
      corpusIndexManifestCoversJurisdiction(manifest, held),
    ),
  );
};

const caseLawDocumentStems = (
  languages: readonly MorphologyLanguage[],
  { headnoteField, textField }: { headnoteField: string; textField: string },
): CaseLawDocumentStems | null => {
  const [first, ...rest] = languages;
  return first === undefined
    ? null
    : { languages: [first, ...rest], headnoteField, textField };
};

export const caseLawCorpusQueryFields = ({
  generation,
  jurisdiction,
  language,
}: CaseLawCorpusQueryFieldsOptions): CaseLawCorpusQueryFields => {
  const {
    openingPassageQuery: openingQuery,
    stemFields,
    positionalFields,
    searchableFields,
    keywordFields,
  } = corpusIndexReadContract("case_law", generation);
  const stemLanguage = caseLawQueryLanguage({ jurisdiction, language });
  const legacyStemmer =
    stemLanguage === null ? null : LEGACY_STEMMERS[stemLanguage];
  return {
    ...(stemFields !== null && legacyStemmer !== null
      ? {
          legacyStemming: {
            fields: [stemFields.text, stemFields.publisherSummary],
            stemTerm: legacyStemmer,
          },
        }
      : {}),
    openingPassageQuery: openingQuery,
    surfaceFields: searchableFields,
    keywordFields,
    functionWords: functionWordsFor(stemLanguage),
    documentStems:
      stemFields === null
        ? null
        : caseLawDocumentStems(
            caseLawReadDocumentStemLanguages({
              generation,
              jurisdiction,
              language,
            }),
            {
              headnoteField: stemFields.publisherSummary,
              textField: stemFields.text,
            },
          ),
    stemming:
      stemFields === null || stemLanguage === null
        ? null
        : {
            language: stemLanguage,
            fields: [stemFields.text, stemFields.publisherSummary],
            positionlessFields: [
              stemFields.text,
              stemFields.publisherSummary,
            ].filter((field) => !positionalFields.has(field)),
          },
  };
};
