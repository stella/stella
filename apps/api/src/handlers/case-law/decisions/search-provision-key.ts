import type { Result } from "better-result";
import { panic } from "better-result";

import { HttpStatusResponse, status } from "@/api/http/status";
import {
  type CaseLawProvisionFilter,
  linkJurisdictionOf,
} from "@/api/lib/case-law/provision-filter";
import { provisionFilterIndexKey } from "@/api/lib/case-law/provision-keys";
import type { HandlerError } from "@/api/lib/errors/tagged-errors";
import { caseLawJurisdictionProvisionKeySource } from "@/api/lib/legal-search/case-law-index-groups";
import type { CorpusIndexGroupContract } from "@/api/lib/legal-search/corpus-index-group-contract";
import { corpusIndexProvisionKeysField } from "@/api/lib/legal-search/corpus-index-read-contract";
import type { CorpusProjectionRevision } from "@/api/lib/legal-search/corpus-index-revision-clause";
import {
  caseLawCorpusFilterClauses,
  type CaseLawCorpusFilters,
} from "@/api/lib/legal-search/corpus-query";
import { isRecord } from "@/api/lib/type-guards";

import { readWordsAtCopies, wordsHeldAt } from "./search-relaxed";

/**
 * A provision filter the index answers by key, and the refusal where it
 * cannot. A search that carries a key is either narrowed by it or refused:
 * it never answers as if the filter were absent.
 */

const PROVISION_FILTER_UNAVAILABLE_CODE = "provision_filter_unavailable";

/** The refusal of a provision filter the search cannot apply. */
export const provisionFilterUnavailable = (country: string) =>
  status(400, {
    code: PROVISION_FILTER_UNAVAILABLE_CODE,
    message: `This search cannot filter decisions of ${country} by the provision they cite`,
    hint: "Omit provision and name the provision in the query text instead.",
  });

export type ProvisionFilterUnavailable = {
  code: typeof PROVISION_FILTER_UNAVAILABLE_CODE;
  message: string;
  hint: string;
};

/** The refusal's body, or null for any other answer. */
export const provisionFilterUnavailableBody = (
  answer: unknown,
): ProvisionFilterUnavailable | null => {
  if (!(answer instanceof HttpStatusResponse) || !isRecord(answer.response)) {
    return null;
  }
  const { code, message, hint } = answer.response;
  return code === PROVISION_FILTER_UNAVAILABLE_CODE &&
    typeof message === "string" &&
    typeof hint === "string"
    ? { code, message, hint }
    : null;
};

type ProvisionFilterRequest = {
  country: string;
  provision?: CaseLawProvisionFilter | undefined;
  provisionKey?: string | undefined;
};

/**
 * Why a request's provision filter cannot be applied, or null. A key needs an
 * index whose contract maps keys (`contract` is null where no one index
 * answers), and a link filter needs a country whose links are recorded: one
 * whose citations only the index holds would answer it with an empty page.
 */
export const provisionFilterRefusal = (
  { country, provision, provisionKey }: ProvisionFilterRequest,
  contract: CorpusIndexGroupContract | null,
) =>
  (provisionKey !== undefined &&
    corpusIndexProvisionKeysField(contract) === null) ||
  (provision !== undefined &&
    caseLawJurisdictionProvisionKeySource(country) === "us_code_reader")
    ? provisionFilterUnavailable(country)
    : null;

/**
 * The one exact term on the provision key field a search filters by, and what
 * it settles:
 *
 * - `named`: a key the request names, for a country whose citations only
 *   the index holds. The term is the membership rule, and the copy it was
 *   found on proves each shown decision.
 * - `section`: a cited section's key. The key, or a capped key set's marker
 *   (`provisionKeyFilterTerms`), is the membership rule, and the recorded
 *   links prove each shown decision again, so a capped decision that does
 *   not cite the section is checked and not shown. Counts run over the same
 *   terms, so a capped decision is never left out of one; one that holds
 *   every word and does not cite is counted too.
 * - `narrowing`: a section's key under a deeper or foreign filter, with the
 *   same marker. The terms only narrow; each candidate's links decide, and
 *   nothing is counted over them.
 */
export type CaseLawProvisionKeyFilter = NonNullable<
  CaseLawCorpusFilters["provision"]
>;

/**
 * Whether the term decides membership, so the engine's ranking, totals and
 * facets run over the citing decisions only.
 */
export const keyDecidesMembership = (
  filter: CaseLawProvisionKeyFilter | null | undefined,
): boolean => {
  if (filter === null || filter === undefined) {
    return false;
  }
  switch (filter.type) {
    case "named":
    case "section":
      return true;
    case "narrowing":
      return false;
    default:
      filter.type satisfies never;
      return panic("Unknown provision key filter");
  }
};

type ProvisionKeyFilterRequest = ProvisionFilterRequest & {
  /** A citing set read from the links, which is the filter itself. */
  provisionDecisionIds?: readonly string[] | undefined;
};

/**
 * The provision filter the engine applies, for every jurisdiction:
 *
 * - a key the request names (a country whose citations only the index
 *   holds) is the filter; the search refuses one no contract maps before it
 *   builds a query, so one reaching here without a field is a defect;
 * - a provision whose links are recorded, where the group maps keys and no
 *   citing set was read, filters by its section's key
 *   (`provisionFilterIndexKey`), or the capped marker a decision writes in
 *   place of keys it lost. It decides only a filter on a section alone of the searched
 *   country's own acts: a deeper level, a key cut short or an act of another
 *   jurisdiction (keys carry none) is left to the links.
 *
 * Undefined where the index filters by no key: a citing set, a group without
 * the field (the links then check the candidates within the engine's window),
 * or no provision.
 */
export const provisionKeyFilterOf = (
  {
    country,
    provision,
    provisionKey,
    provisionDecisionIds,
  }: ProvisionKeyFilterRequest,
  contract: CorpusIndexGroupContract | null,
): CaseLawProvisionKeyFilter | undefined => {
  const field = corpusIndexProvisionKeysField(contract);
  if (provisionKey !== undefined) {
    return {
      type: "named",
      field: field ?? panic("A provision key reached an index that maps none"),
      key: provisionKey,
    };
  }
  if (
    provision === undefined ||
    provisionDecisionIds !== undefined ||
    field === null
  ) {
    return undefined;
  }
  const linkJurisdiction = linkJurisdictionOf({
    jurisdiction: country,
    provision,
  });
  const sectionKey = provisionFilterIndexKey({
    jurisdiction: linkJurisdiction,
    workIdentifier: provision.work,
    anchor: provision.anchor,
  });
  if (sectionKey === null) {
    return undefined;
  }
  const sectionAlone =
    sectionKey.whole &&
    provision.subsection === undefined &&
    provision.letter === undefined &&
    provision.point === undefined &&
    linkJurisdiction === country;
  return {
    type: sectionAlone ? "section" : "narrowing",
    field,
    key: sectionKey.key,
  };
};

/** The copy of each decision the index answered a key filter from. */
export type KeyJudgedCopies = ReadonlyMap<string, CorpusProjectionRevision>;

type ShownCopiesOptions = {
  filter: CaseLawProvisionKeyFilter | undefined;
  judged: KeyJudgedCopies;
  /** The page's rows, read after the index answered. */
  shown: ReadonlyMap<
    string,
    { appliedRevision: CorpusProjectionRevision | null }
  >;
};

/**
 * Whether a page narrowed by a key shows a decision in another copy than the
 * one the key was found on. Every other filter is applied again to the row the
 * page reads, and its words are read off the copy it shows; only the index
 * knows what a decision cites, so here a newer copy is not shown to cite the
 * provision. A revision belongs to one generation: a country moved to another
 * index shows as another revision too, or as none. Only a named key is asked:
 * the links prove a section's citers again on the row shown.
 */
export const showsUnjudgedCopy = ({
  filter,
  judged,
  shown,
}: ShownCopiesOptions): boolean =>
  filter?.type === "named" &&
  [...shown].some(
    ([id, { appliedRevision }]) =>
      appliedRevision === null || judged.get(id) !== appliedRevision,
  );

type DecisionsCitingKeyOptions<TId extends string> = Omit<
  Parameters<typeof readWordsAtCopies>[0],
  "copies" | "wordQueries"
> & {
  /** Each decision and the copy of it the database records as applied. */
  copies: readonly { id: TId; revision: CorpusProjectionRevision }[];
  filter: NonNullable<CaseLawCorpusFilters["provision"]>;
};

/**
 * Which of the decisions an identifier names cite the provision. They come
 * from the database, which does not record these citations, so the index is
 * asked about them by the clause it filters every other hit with, in the copy
 * a search hit would be read from: a replaced copy says what an earlier text
 * cited.
 */
export const readDecisionsCitingKey = async <TId extends string>({
  copies,
  filter,
  ...engine
}: DecisionsCitingKeyOptions<TId>): Promise<
  Result<TId[], HandlerError<400 | 502 | 503>>
> => {
  const read = await readWordsAtCopies({
    ...engine,
    copies,
    wordQueries: caseLawCorpusFilterClauses({ provision: filter }),
  });
  return read.map((byId) =>
    copies.flatMap(({ id, revision }) =>
      wordsHeldAt(byId, id, revision).size > 0 ? [id] : [],
    ),
  );
};
