import type { Result } from "better-result";
import { panic } from "better-result";

import { HttpStatusResponse, status } from "@/api/http/status";
import type { CaseLawProvisionFilter } from "@/api/lib/case-law/provision-filter";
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
 * A request's provision key as the filter the engine applies. The search
 * refuses a key no contract maps before it builds a query, so one reaching
 * here without a field is a defect, never a query without the clause.
 */
export const provisionKeyFilterOf = (
  key: string | undefined,
  contract: CorpusIndexGroupContract | null,
): CaseLawCorpusFilters["provision"] =>
  key === undefined
    ? undefined
    : {
        field:
          corpusIndexProvisionKeysField(contract) ??
          panic("A provision key reached an index that maps none"),
        key,
      };

/** The copy of each decision the index answered a key filter from. */
export type KeyJudgedCopies = ReadonlyMap<string, CorpusProjectionRevision>;

type ShownCopiesOptions = {
  filter: CaseLawCorpusFilters["provision"];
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
 * index shows as another revision too, or as none.
 */
export const showsUnjudgedCopy = ({
  filter,
  judged,
  shown,
}: ShownCopiesOptions): boolean =>
  filter !== undefined &&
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
