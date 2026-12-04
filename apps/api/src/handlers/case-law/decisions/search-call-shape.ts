import { panic } from "better-result";
import type * as v from "valibot";

import { PUBLIC_CASE_LAW_COUNTRIES } from "@stll/api-contract/case-law-launch-readiness";
import { parseDecisionQuery } from "@stll/api-contract/decision-query-intent";
import { decisionReporterGrammarForJurisdiction } from "@stll/api-contract/decision-reporter-grammar";
import { decisionDocketGrammarForCountry } from "@stll/case-law-ingestion-core/adapter-manifest";

import type { searchDecisionsBodySchema } from "@/api/handlers/case-law/decisions/search-schema";
import {
  DECISION_QUERY_CLASS,
  type DecisionQueryClass,
  decisionQueryClass,
} from "@/api/handlers/case-law/decisions/search-telemetry";
import { readPublicLawCountry } from "@/api/lib/legal-search/public-law-country";

/**
 * The shape of one search call: what a caller asked for, coarse enough that
 * a shape names a class of work rather than a query. A shape never carries
 * the query text or a filter value, only which kinds were present.
 */
export const SEARCH_CALL_INTENT = {
  identifier: "identifier",
  term: "term",
  phrase: "phrase",
  /** A provision list: no query, every decision citing the provision. */
  provision: "provision",
} as const;

export type SearchCallIntent =
  (typeof SEARCH_CALL_INTENT)[keyof typeof SEARCH_CALL_INTENT];

export const SEARCH_CALL_FILTER = {
  none: "none",
  court: "court",
  courts: "courts",
  provision: "provision",
  /** Any other filter, or more than one filter kind together. */
  other: "other",
} as const;

export type SearchCallFilter =
  (typeof SEARCH_CALL_FILTER)[keyof typeof SEARCH_CALL_FILTER];

export const SEARCH_CALL_PHRASINGS = {
  one: "1",
  few: "2-3",
  many: "4-5",
} as const;

export type SearchCallPhrasings =
  (typeof SEARCH_CALL_PHRASINGS)[keyof typeof SEARCH_CALL_PHRASINGS];

export const SEARCH_CALL_PAGE = {
  first: "first",
  /** Reached by cursor or offset. */
  deep: "deep",
} as const;

export type SearchCallPage =
  (typeof SEARCH_CALL_PAGE)[keyof typeof SEARCH_CALL_PAGE];

export type SearchCallShape =
  | {
      intent: Exclude<SearchCallIntent, "provision">;
      filter: SearchCallFilter;
      phrasings: SearchCallPhrasings;
      page: SearchCallPage;
    }
  | {
      // The provision is the intent, so it is not also a filter, and a list
      // runs one walk.
      intent: typeof SEARCH_CALL_INTENT.provision;
      filter: Exclude<SearchCallFilter, typeof SEARCH_CALL_FILTER.provision>;
      phrasings: typeof SEARCH_CALL_PHRASINGS.one;
      page: SearchCallPage;
    };

type ShapeKeyOf<TShape> = TShape extends {
  intent: infer TIntent extends string;
  filter: infer TFilter extends string;
  phrasings: infer TPhrasings extends string;
  page: infer TPage extends string;
}
  ? `${TIntent}/${TFilter}/${TPhrasings}/${TPage}`
  : never;

/** One string per shape, the key a record and a scorecard group by. */
export type SearchCallShapeKey = ShapeKeyOf<SearchCallShape>;

export const searchCallShapeKey = (
  shape: SearchCallShape,
): SearchCallShapeKey => {
  switch (shape.intent) {
    case SEARCH_CALL_INTENT.provision:
      return `${shape.intent}/${shape.filter}/${shape.phrasings}/${shape.page}`;
    case SEARCH_CALL_INTENT.identifier:
    case SEARCH_CALL_INTENT.term:
    case SEARCH_CALL_INTENT.phrase:
      return `${shape.intent}/${shape.filter}/${shape.phrasings}/${shape.page}`;
    default:
      shape satisfies never;
      return panic("Unhandled search call intent");
  }
};

/**
 * What one input parameter says about a call's shape. Every parameter of a
 * search input is given one (`Record<keyof Input, SearchInputRole>`), so a
 * parameter added to the input does not compile until it is classified.
 * `unshaped` is a deliberate choice, not a default: the parameter changes how
 * the answer is presented or ordered, not which class of work it is.
 */
export const SEARCH_INPUT_ROLE = {
  query: "query",
  court: "court",
  courts: "courts",
  provision: "provision",
  filter: "filter",
  page: "page",
  unshaped: "unshaped",
} as const;

type SearchInputRole =
  (typeof SEARCH_INPUT_ROLE)[keyof typeof SEARCH_INPUT_ROLE];

export type SearchInputRoles<TInput> = Record<keyof TInput, SearchInputRole>;

/**
 * Every parameter of the HTTP search body. The country is reported beside
 * the shape; the rest that are `unshaped` order or present the answer.
 */
export const SEARCH_DECISIONS_INPUT_ROLES = {
  query: SEARCH_INPUT_ROLE.query,
  facets: SEARCH_INPUT_ROLE.unshaped,
  termDecisionCounts: SEARCH_INPUT_ROLE.unshaped,
  limit: SEARCH_INPUT_ROLE.unshaped,
  cursor: SEARCH_INPUT_ROLE.page,
  offset: SEARCH_INPUT_ROLE.page,
  court: SEARCH_INPUT_ROLE.court,
  courts: SEARCH_INPUT_ROLE.courts,
  category: SEARCH_INPUT_ROLE.filter,
  docketRegisters: SEARCH_INPUT_ROLE.filter,
  senate: SEARCH_INPUT_ROLE.filter,
  hasLegalSentence: SEARCH_INPUT_ROLE.filter,
  provision: SEARCH_INPUT_ROLE.provision,
  country: SEARCH_INPUT_ROLE.unshaped,
  dateFrom: SEARCH_INPUT_ROLE.filter,
  dateTo: SEARCH_INPUT_ROLE.filter,
  decisionType: SEARCH_INPUT_ROLE.filter,
  sourceId: SEARCH_INPUT_ROLE.filter,
  language: SEARCH_INPUT_ROLE.filter,
  sort: SEARCH_INPUT_ROLE.unshaped,
  excerpt: SEARCH_INPUT_ROLE.unshaped,
  strict: SEARCH_INPUT_ROLE.unshaped,
  alternatives: SEARCH_INPUT_ROLE.unshaped,
} as const satisfies SearchInputRoles<
  v.InferOutput<typeof searchDecisionsBodySchema>
>;

/**
 * The admitted country a call names, read as the search reads it. A call's
 * country input is the caller's text until then, so a record carries the
 * code or nothing.
 */
export const searchCallCountry = (input: string): string | undefined => {
  const read = readPublicLawCountry(input, {
    domain: "caseLaw",
    admitted: PUBLIC_CASE_LAW_COUNTRIES,
    surface: "search",
  });
  return read.kind === "read" ? read.country : undefined;
};

/** The class a phrasing runs under, read with the country's own grammars. */
export const searchPhrasingClass = (
  query: string,
  country: string | undefined,
): DecisionQueryClass =>
  decisionQueryClass(
    parseDecisionQuery(
      query,
      country === undefined
        ? {}
        : {
            grammar: decisionDocketGrammarForCountry(country),
            reporters: decisionReporterGrammarForJurisdiction(country),
          },
    ),
  );

/**
 * A call's intent is its costliest phrasing's: a phrase is a positional
 * engine query, terms a scored one, and an identifier is answered from
 * identity columns. An entry that left nothing to query is counted with
 * terms, the path its words would have taken.
 */
const intentOf = (
  classes: readonly DecisionQueryClass[],
): Exclude<SearchCallIntent, "provision"> => {
  if (classes.includes(DECISION_QUERY_CLASS.phrase)) {
    return SEARCH_CALL_INTENT.phrase;
  }
  if (
    classes.includes(DECISION_QUERY_CLASS.term) ||
    classes.includes(DECISION_QUERY_CLASS.empty)
  ) {
    return SEARCH_CALL_INTENT.term;
  }
  return SEARCH_CALL_INTENT.identifier;
};

const phrasingsOf = (count: number): SearchCallPhrasings => {
  switch (count) {
    case 1:
      return SEARCH_CALL_PHRASINGS.one;
    case 2:
    case 3:
      return SEARCH_CALL_PHRASINGS.few;
    case 4:
    case 5:
      return SEARCH_CALL_PHRASINGS.many;
    default:
      return panic(`No search call shape for ${count} phrasings`);
  }
};

type FilterRole = Extract<
  SearchInputRole,
  "court" | "courts" | "provision" | "filter"
>;

const filterOf = (present: ReadonlySet<FilterRole>): SearchCallFilter => {
  if (present.size === 0) {
    return SEARCH_CALL_FILTER.none;
  }
  const [only] = present;
  if (present.size > 1 || only === undefined) {
    return SEARCH_CALL_FILTER.other;
  }
  switch (only) {
    case SEARCH_INPUT_ROLE.court:
      return SEARCH_CALL_FILTER.court;
    case SEARCH_INPUT_ROLE.courts:
      return SEARCH_CALL_FILTER.courts;
    case SEARCH_INPUT_ROLE.provision:
      return SEARCH_CALL_FILTER.provision;
    case SEARCH_INPUT_ROLE.filter:
      return SEARCH_CALL_FILTER.other;
    default:
      only satisfies never;
      return panic("Unhandled search filter role");
  }
};

type SearchCallShapeOfOptions<TInput extends object> = {
  /** The validated input: absent parameters are absent, not `undefined`. */
  input: TInput;
  roles: SearchInputRoles<TInput>;
  /**
   * The class of each phrasing the call runs, in order; null for a call with
   * no query, which lists a provision's citing decisions.
   */
  phrasingClasses: readonly DecisionQueryClass[] | null;
};

/** Which court filter a call carries, whatever else it filters by. */
const SEARCH_CALL_COURT_FILTER = {
  none: "none",
  court: "court",
  courts: "courts",
} as const;

type SearchCallCourtFilter =
  (typeof SEARCH_CALL_COURT_FILTER)[keyof typeof SEARCH_CALL_COURT_FILTER];

/**
 * A call's shape and the counts the shape folds away: how many phrasings
 * exactly, how many filter parameters, and the court filter, which `other`
 * hides when it is combined with another filter.
 */
export type SearchCallProfile = {
  shape: SearchCallShape;
  phrasingCount: number;
  filterCount: number;
  courtFilter: SearchCallCourtFilter;
};

const courtFilterOf = (
  filters: ReadonlySet<FilterRole>,
): SearchCallCourtFilter => {
  if (filters.has(SEARCH_INPUT_ROLE.courts)) {
    return SEARCH_CALL_COURT_FILTER.courts;
  }
  return filters.has(SEARCH_INPUT_ROLE.court)
    ? SEARCH_CALL_COURT_FILTER.court
    : SEARCH_CALL_COURT_FILTER.none;
};

/** The one profile a validated search input has. */
export const searchCallProfileOf = <TInput extends object>(
  options: SearchCallShapeOfOptions<TInput>,
): SearchCallProfile => {
  const { shape, filters, filterCount } = classifySearchInput(options);
  return {
    shape,
    phrasingCount: options.phrasingClasses?.length ?? 1,
    filterCount,
    courtFilter: courtFilterOf(filters),
  };
};

/** The one shape a validated search input has. */
export const searchCallShapeOf = <TInput extends object>(
  options: SearchCallShapeOfOptions<TInput>,
): SearchCallShape => classifySearchInput(options).shape;

const classifySearchInput = <TInput extends object>({
  input,
  roles,
  phrasingClasses,
}: SearchCallShapeOfOptions<TInput>): {
  shape: SearchCallShape;
  filters: ReadonlySet<FilterRole>;
  filterCount: number;
} => {
  const roleByKey = new Map<string, SearchInputRole>(Object.entries(roles));
  const filters = new Set<FilterRole>();
  let filterCount = 0;
  let page: SearchCallPage = SEARCH_CALL_PAGE.first;
  for (const [key, value] of Object.entries(input)) {
    const role =
      roleByKey.get(key) ?? panic(`Unclassified search input: ${key}`);
    if (value === undefined) {
      continue;
    }
    switch (role) {
      case SEARCH_INPUT_ROLE.court:
      case SEARCH_INPUT_ROLE.courts:
      case SEARCH_INPUT_ROLE.filter:
        filters.add(role);
        filterCount += 1;
        break;
      case SEARCH_INPUT_ROLE.provision:
        if (phrasingClasses !== null) {
          filters.add(role);
          filterCount += 1;
        }
        break;
      case SEARCH_INPUT_ROLE.page:
        // An offset of zero is the first page; a cursor is always a later one.
        if (typeof value !== "number" || value > 0) {
          page = SEARCH_CALL_PAGE.deep;
        }
        break;
      case SEARCH_INPUT_ROLE.query:
      case SEARCH_INPUT_ROLE.unshaped:
        break;
      default:
        role satisfies never;
        return panic("Unhandled search input role");
    }
  }
  if (phrasingClasses === null) {
    const filter = filterOf(filters);
    return {
      shape: {
        intent: SEARCH_CALL_INTENT.provision,
        filter:
          filter === SEARCH_CALL_FILTER.provision
            ? panic("A provision list cannot be filtered by its own provision")
            : filter,
        phrasings: SEARCH_CALL_PHRASINGS.one,
        page,
      },
      filters,
      filterCount,
    };
  }
  return {
    shape: {
      intent: intentOf(phrasingClasses),
      filter: filterOf(filters),
      phrasings: phrasingsOf(phrasingClasses.length),
      page,
    },
    filters,
    filterCount,
  };
};
