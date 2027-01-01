import { panic } from "better-result";

import {
  PUBLIC_CASE_LAW_COUNTRIES,
  type PublicCaseLawCountry,
} from "@stll/api-contract/case-law-launch-readiness";
import { caseLawReadingLanguages } from "@stll/api-contract/case-law-reading-languages";
import {
  PUBLIC_LEGISLATION_COUNTRIES,
  type PublicLegislationCountry,
} from "@stll/api-contract/legislation-publication";
import {
  type CaseLawSearchPaginationOutcome,
  mergedScanOutcome,
  SEARCH_PAGINATION_COMPLETE,
} from "@stll/api-contract/search";
import { mapWithConcurrency } from "@stll/concurrency";
import { hasReadableAst } from "@stll/legal-ast/document-ast";
import { placeGaps } from "@stll/legal-ast/text-gap";

import {
  decisionTextRead,
  readsSharedPublicLawCorpus,
} from "@/api/handlers/case-law/decisions/get-deferred-document";
import {
  SEARCH_INPUT_ROLE,
  type SearchCallProfile,
  searchCallProfileOf,
  type SearchInputRoles,
  searchPhrasingClass,
} from "@/api/handlers/case-law/decisions/search-call-shape";
import {
  answeredSearchCallOutcome,
  recordCaseLawSearchCall,
  recordSearchCallStatute,
  SEARCH_CALL_KIND,
  SEARCH_CALL_SURFACE,
  type SearchCallOutcome,
  type SearchCallSettlement,
  timeCaseLawSearchPhrasing,
} from "@/api/handlers/case-law/decisions/search-telemetry";
import { caseLawPublicReadDb } from "@/api/lib/case-law-public-read-db";
import { parseCachedDecisionAst } from "@/api/lib/case-law/decision-ast-normalization";
import {
  type DecisionReference,
  projectDecisionReference,
} from "@/api/lib/chat/case-law-result-projections";
import { loadPracticeJurisdictions } from "@/api/lib/db/practice-jurisdictions";
import {
  askedCorpusCountries,
  corpusCountryQuotas,
  type CorpusCountryTiers,
  type CorpusSubCursors,
  hasMoreCountryPages,
  practisedCorpusCountries,
  searchCaseLawCountries,
  tierCorpusCountries,
} from "@/api/lib/legal-search/case-law-multi-country";
import { runWithCorpusAdmissionWaitSink } from "@/api/lib/legal-search/corpus-index-admission";
import { derivedTextAnswer } from "@/api/lib/legal-search/derived-text-answer";
import type { LegalMiss } from "@/api/lib/legal-search/legal-answer-basis";
import {
  answeredSearchPart,
  mergedSearchPartFromWire,
  type MergedSearchPartWire,
  mergedSearchPartWire,
  settledPartOutcome,
} from "@/api/lib/legal-search/merged-search-part";
import { getPublicReadSignal } from "@/api/lib/legal-search/public-read-timeout-context";
import { LEGAL_SEARCH_PROJECTION } from "@/api/lib/legal-search/search-projection";
import { powerSpans } from "@/api/lib/legal-search/statute-figure-note";
import { legislationPublicReadDb } from "@/api/lib/legislation-public-read-db";
import { LIMITS } from "@/api/lib/limits";
import { brandPersistedCaseLawDecisionId } from "@/api/lib/safe-id-boundaries";
import {
  ACTION_COST_CALL_KIND,
  actionRequestObserver,
} from "@/api/lib/usage/action-costs/context";
import { decisionEditions } from "@/api/mcp/case-law-decision-outline";
import { hitInReadingLanguage } from "@/api/mcp/case-law-reading-languages";
import { encodeCompatId } from "@/api/mcp/compat-ids";
import type { McpRequestResources } from "@/api/mcp/context";
import {
  defaultReadGatedDecisionWithDocument,
  defaultReadPublicLegislationHandler,
  defaultResolveStatuteExpression,
  defaultSearchDecisionsHandler,
  defaultSearchLegislationHandler,
  isLegislationSearchSuccess,
  isReadCaseLawDecisionSuccess,
  isSearchCaseLawSuccess,
  isStatuteDocument,
} from "@/api/mcp/public-law-handlers";
import { runPublicSearch } from "@/api/mcp/public-read-request";
import {
  MCP_TOOL_CALL_PHASE,
  timeMcpToolCallPhase,
} from "@/api/mcp/tool-call-phases";
import {
  type InternalToolErrorResult,
  type InternalToolResult,
  isMcpEgressPlan,
  type McpCompatFetchSubject,
  type McpCompatSearchResult,
} from "@/api/mcp/tool-types";
import {
  buildCaseLawDecisionAppUrl,
  buildLegislationDocumentAppUrl,
  errorResult,
  legalCitationLinkFields,
  searchRefusalResult,
  searchToolCallOutcome,
  toolDataResult,
  toPlainCorpusText,
} from "@/api/mcp/tool-utils";

/**
 * The public legal corpus behind the OpenAI-compatible `search`/`fetch` pair.
 *
 * That pair takes a query and nothing else: no country, no corpus, no filters.
 * Everything the named corpus tools take as an argument is therefore decided
 * here, from the organization's own settings and from the corpus's admission
 * lists, and every read goes through the same handlers `search_case_law`,
 * `read_case_law_decision`, `search_legislation` and `read_statute` use. There
 * is one search path per corpus, not a second one for this pair.
 *
 * Nothing in this module reads matter data, so both audiences that serve the
 * pair share it unchanged.
 */

export type CompatCorpusCursors = {
  decisions: CorpusSubCursors;
  statutes: CorpusSubCursors;
};

export const EMPTY_CORPUS_CURSORS: CompatCorpusCursors = {
  decisions: {},
  statutes: {},
};

export type CompatCorpusCountries = {
  caseLaw: CorpusCountryTiers<PublicCaseLawCountry>;
  legislation: CorpusCountryTiers<PublicLegislationCountry>;
};

/**
 * The admitted countries a search did not ask. Its later pages never ask them
 * either; `search_case_law` and `search_legislation` read them by country.
 */
export type CompatCorpusNotSearched = {
  caseLaw: readonly PublicCaseLawCountry[];
  legislation: readonly PublicLegislationCountry[];
};

/**
 * The corpus countries a query is asked of, and the caller's reading
 * languages (`caseLawReadingLanguages`), tiered by the organization's practice
 * jurisdictions (the only jurisdiction signal this pair has).
 *
 * Every country a search asks queues for the same few engine slots, so asking
 * all of them makes each call wait on searches its caller rarely reads. An
 * organization that recorded practice jurisdictions is asked those and the EU
 * first, and the rest only when the first tier answers thin; one that
 * recorded none is asked every admitted country at once. A country left out is
 * never a silent dead end: the answer lists it (`CompatCorpusNotSearched`),
 * and `search_case_law` and `search_legislation` read it by country. Within a
 * tier the practised countries lead, in result order and in the page-cap
 * remainder (`corpusCountryQuotas`); the per-country quota floor stays one
 * hit, which the cap assertion below guarantees for every admitted country.
 */
export const resolveCompatCorpusScope = async (
  context: McpRequestResources,
): Promise<{
  countries: CompatCorpusCountries;
  readingLanguages: readonly string[];
}> => {
  const jurisdictions = await loadPracticeJurisdictions(context);
  const practised = practisedCorpusCountries(jurisdictions);

  return {
    countries: {
      caseLaw: tierCorpusCountries(PUBLIC_CASE_LAW_COUNTRIES, practised),
      legislation: tierCorpusCountries(PUBLIC_LEGISLATION_COUNTRIES, practised),
    },
    // The same settings read orders the language versions hits stand as.
    readingLanguages: caseLawReadingLanguages({
      practiceJurisdictions: jurisdictions,
    }),
  };
};

/**
 * A decision's heading: the court that decided it and the docket it decided
 * under. Minted once, so the title a `search` hit carries and the title its
 * `fetch` answers with are the same string.
 */
const caseLawDecisionHeading = ({
  caseNumber,
  court,
}: {
  caseNumber: string;
  court: string;
}): string =>
  court.trim().length === 0 ? caseNumber : `${court.trim()} ${caseNumber}`;

type CorpusPage = {
  results: McpCompatSearchResult[];
  cursors: CorpusSubCursors;
  /** Case law may stop on unread partial matches; its cursor reruns them. */
  paginationOutcome: CaseLawSearchPaginationOutcome;
};

type CorpusPageOutcome =
  | { type: "page"; page: CorpusPage }
  | { type: "failed"; result: InternalToolErrorResult };

const EMPTY_PAGE: CorpusPage = {
  results: [],
  cursors: {},
  paginationOutcome: SEARCH_PAGINATION_COMPLETE,
};

/**
 * A country whose share floors to zero would have to be carried to a later
 * page, and this pair has no scheme for that: its merged cursor records where
 * each country got to, not which ones never ran. Both admitted lists and both
 * caps are constants, so the case is excluded here rather than handled: an
 * admission that outgrows its cap fails at module load, on the deployment that
 * made the change, instead of silently dropping a jurisdiction from `search`.
 */
const assertCapCoversAdmittedCountries = (
  source: string,
  cap: number,
  admitted: readonly string[],
): void => {
  if (admitted.length > cap) {
    panic(
      `The ${source} compat page cap is smaller than the admitted country list`,
      {
        admitted: admitted.length,
        cap,
      },
    );
  }
};

assertCapCoversAdmittedCountries(
  "case-law",
  LIMITS.mcpCompatDecisionPageSizeDefault,
  PUBLIC_CASE_LAW_COUNTRIES,
);
assertCapCoversAdmittedCountries(
  "legislation",
  LIMITS.mcpCompatStatutePageSizeDefault,
  PUBLIC_LEGISLATION_COUNTRIES,
);

type CompatCorpusSearchContext = Pick<
  McpRequestResources,
  "caseLawVisibilityRevision" | "organizationId" | "testDependencies"
>;

const searchDecisions = async ({
  cap,
  context,
  countries,
  cursors,
  query,
  readingLanguages,
}: {
  cap: number;
  context: CompatCorpusSearchContext;
  countries: readonly PublicCaseLawCountry[];
  cursors: CorpusSubCursors;
  query: string;
  readingLanguages: readonly string[];
}): Promise<CorpusPageOutcome> => {
  const { caseLawVisibilityRevision } = context;
  const handler =
    context.testDependencies?.searchDecisionsHandler ??
    defaultSearchDecisionsHandler;
  // Each country is a phrasing record of the call, by its position in the
  // admitted list, so the call's record names the slowest one. The admitted
  // order, not this round's: a page that widens asks a second round in the
  // same call, and its countries must not reuse the first round's numbers.
  const positions: readonly (string | undefined)[] = PUBLIC_CASE_LAW_COUNTRIES;
  const search: typeof handler = async (options) =>
    await timeCaseLawSearchPhrasing({
      index: positions.indexOf(options.body.country),
      country: options.body.country,
      run: async () => await handler(options),
      answered: isSearchCaseLawSuccess,
    });
  const outcome = await searchCaseLawCountries({
    query,
    // A result is an id, a heading, a reference and the links: no excerpt and
    // no words.
    projection: LEGAL_SEARCH_PROJECTION.citation,
    countries,
    cursors,
    cap,
    signal: getPublicReadSignal(),
    observer: actionRequestObserver(
      context.organizationId,
      ACTION_COST_CALL_KIND.corpusRequest,
    ),
    search:
      caseLawVisibilityRevision === undefined
        ? search
        : async (options) =>
            await search({ ...options, caseLawVisibilityRevision }),
  });
  if (outcome.type === "failed") {
    return {
      type: "failed",
      result:
        searchRefusalResult(outcome.answer) ??
        errorResult("Case-law search failed"),
    };
  }

  const page: CorpusPage = {
    results: [],
    cursors: outcome.cursors,
    paginationOutcome: outcome.paginationOutcome,
  };
  for (const { hits } of outcome.countries) {
    for (const matched of hits) {
      const hit = hitInReadingLanguage(matched, readingLanguages);
      const links = legalCitationLinkFields({
        url: buildCaseLawDecisionAppUrl({
          caseNumber: hit.caseNumber,
          country: hit.country,
          court: hit.court,
          decisionId: hit.decisionId,
          language: hit.language,
          languageAlternates: hit.languageAlternates,
          slug: hit.slug,
        }),
        sourceUrl: hit.sourceUrl,
      });
      if (links.url === null) {
        continue;
      }
      page.results.push({
        kind: "corpus",
        id: encodeCompatId({ kind: "decision", decisionId: hit.decisionId }),
        title: caseLawDecisionHeading(hit),
        reference: projectDecisionReference(hit),
        url: links.url,
        ...(links.source_url === undefined
          ? {}
          : { source_url: links.source_url }),
      });
    }
  }
  return { type: "page", page };
};

const searchStatutes = async ({
  cap,
  context,
  countries,
  cursors,
  query,
}: {
  cap: number;
  context: CompatCorpusSearchContext;
  countries: readonly PublicLegislationCountry[];
  cursors: CorpusSubCursors;
  query: string;
}): Promise<CorpusPageOutcome> => {
  if (countries.length === 0) {
    return { type: "page", page: EMPTY_PAGE };
  }
  const observer = actionRequestObserver(
    context.organizationId,
    ACTION_COST_CALL_KIND.corpusRequest,
  );
  const search =
    context.testDependencies?.searchLegislationHandler ??
    defaultSearchLegislationHandler;

  const outcomes = await mapWithConcurrency({
    items: [
      ...corpusCountryQuotas(cap, countries).map(({ country, limit }) => ({
        jurisdiction: country,
        limit,
      })),
    ],
    limit: countries.length,
    operation: async ({
      jurisdiction,
      limit,
    }: {
      jurisdiction: PublicLegislationCountry;
      limit: number;
    }) => {
      const part = mergedSearchPartFromWire(cursors[jurisdiction]);
      if (part.type === "ended" || part.type === "stopped") {
        return { type: "settled", jurisdiction, part } as const;
      }
      const startedAt = performance.now();
      let admissionWaitMs = 0;
      try {
        return {
          type: "asked",
          jurisdiction,
          result: await runWithCorpusAdmissionWaitSink(
            (waitedMs) => {
              admissionWaitMs += waitedMs;
            },
            async () =>
              await search(
                {
                  query,
                  limit,
                  jurisdiction,
                  // A result is an id, a title and the links: no excerpt.
                  projection: LEGAL_SEARCH_PROJECTION.citation,
                  ...(part.type === "continues" ? { cursor: part.cursor } : {}),
                },
                legislationPublicReadDb,
                observer,
              ),
          ),
        } as const;
      } finally {
        // A jurisdiction that failed took its time too.
        recordSearchCallStatute({
          country: jurisdiction,
          startedAt,
          settledAt: performance.now(),
          admissionWaitMs,
        });
      }
    },
  });

  const cursorEntries = new Map<string, MergedSearchPartWire>();
  const page: CorpusPage = {
    results: [],
    cursors: {},
    paginationOutcome: SEARCH_PAGINATION_COMPLETE,
  };
  for (const outcome of outcomes) {
    const { jurisdiction } = outcome;
    if (outcome.type === "settled") {
      const { part } = outcome;
      cursorEntries.set(jurisdiction, mergedSearchPartWire(part));
      // A jurisdiction a budget stopped is not asked again, and every later
      // page still says its results may go on.
      page.paginationOutcome = mergedScanOutcome([
        page.paginationOutcome,
        settledPartOutcome(part),
      ]);
      continue;
    }
    const { result } = outcome;
    const refusal = searchRefusalResult(result);
    if (refusal !== null) {
      return { type: "failed", result: refusal };
    }
    if (!isLegislationSearchSuccess(result)) {
      return {
        type: "failed",
        result: errorResult("Legislation search failed"),
      };
    }
    const answered = answeredSearchPart(result);
    cursorEntries.set(jurisdiction, mergedSearchPartWire(answered.next));
    page.paginationOutcome = mergedScanOutcome([
      page.paginationOutcome,
      answered.outcome,
    ]);
    for (const hit of result.items) {
      // With the public-law surface off there is no address in the app; the
      // publisher's own is then the one address there is, and a hit with
      // neither is dropped rather than answered with an empty url.
      const links = legalCitationLinkFields({
        url: buildLegislationDocumentAppUrl({
          country: hit.country,
          documentId: hit.documentId,
          eli: hit.eli,
          slug: hit.slug,
        }),
        sourceUrl: hit.sourceUrl,
      });
      const { url } = links;
      if (url === null) {
        continue;
      }
      page.results.push({
        kind: "corpus",
        id: encodeCompatId({ kind: "statute", eli: hit.eli }),
        title: hit.title,
        url,
        ...(links.source_url === undefined
          ? {}
          : { source_url: links.source_url }),
      });
    }
  }
  page.cursors = Object.fromEntries(cursorEntries);
  return { type: "page", page };
};

export type CompatCorpusSearchOutcome =
  | {
      type: "page";
      results: readonly McpCompatSearchResult[];
      cursors: CompatCorpusCursors;
      notSearched: CompatCorpusNotSearched;
      paginationOutcome: CaseLawSearchPaginationOutcome;
    }
  | { type: "failed"; result: InternalToolErrorResult };

/** The later-tier countries no page of this search has asked yet. */
const unaskedCountries = <TCountry extends string>(
  tiers: CorpusCountryTiers<TCountry>,
  cursors: CorpusSubCursors,
): readonly TCountry[] =>
  tiers.rest.filter((country) => !Object.hasOwn(cursors, country));

/**
 * One corpus's page over its tiers. The countries asked are the first tier and
 * every later one an earlier page already asked (it holds a sub-cursor). The
 * rest are asked on this page only when those answer thin: when the hits they
 * left room for still give every unasked country its one-hit quota floor. A
 * first tier that has ended answers nothing, so its rest is then asked rather
 * than left behind a finished cursor.
 */
const searchCorpusTiers = async <TCountry extends string>({
  cap,
  cursors,
  run,
  tiers,
}: {
  cap: number;
  cursors: CorpusSubCursors;
  run: (options: {
    cap: number;
    countries: readonly TCountry[];
  }) => Promise<CorpusPageOutcome>;
  tiers: CorpusCountryTiers<TCountry>;
}): Promise<CorpusPageOutcome> => {
  const asked = askedCorpusCountries(tiers, cursors);
  const unasked = unaskedCountries(tiers, cursors);
  const first = await run({ cap, countries: asked });
  if (first.type === "failed") {
    return first;
  }
  const room = cap - first.page.results.length;
  if (unasked.length === 0 || room < unasked.length) {
    return first;
  }
  const rest = await run({ cap: room, countries: unasked });
  if (rest.type === "failed") {
    return rest;
  }
  return {
    type: "page",
    page: {
      results: [...first.page.results, ...rest.page.results],
      cursors: { ...first.page.cursors, ...rest.page.cursors },
      paginationOutcome: mergedScanOutcome([
        first.page.paginationOutcome,
        rest.page.paginationOutcome,
      ]),
    },
  };
};

/**
 * One page of the corpus for a compat `search`: decisions first, then
 * statutes. The order is the ranking, and it is fixed rather than scored
 * across corpora: a relevance number from the case-law index and one from the
 * legislation index are not comparable, so a merge that sorted on them would
 * be inventing an order. A question that names an act is answered by its
 * statute hits being present, not by their being first.
 */
const searchCompatCorpus = async ({
  context,
  countries,
  cursors,
  query,
  readingLanguages,
}: {
  context: CompatCorpusSearchContext;
  countries: CompatCorpusCountries;
  cursors: CompatCorpusCursors;
  query: string;
  readingLanguages: readonly string[];
}): Promise<CompatCorpusSearchOutcome> => {
  const [decisions, statutes] = await Promise.all([
    timeMcpToolCallPhase(
      MCP_TOOL_CALL_PHASE.decisions,
      async () =>
        await searchCorpusTiers({
          cap: LIMITS.mcpCompatDecisionPageSizeDefault,
          cursors: cursors.decisions,
          tiers: countries.caseLaw,
          run: async (scope) =>
            await searchDecisions({
              ...scope,
              context,
              cursors: cursors.decisions,
              query,
              readingLanguages,
            }),
        }),
    ),
    timeMcpToolCallPhase(
      MCP_TOOL_CALL_PHASE.statutes,
      async () =>
        await searchCorpusTiers({
          cap: LIMITS.mcpCompatStatutePageSizeDefault,
          cursors: cursors.statutes,
          tiers: countries.legislation,
          run: async (scope) =>
            await searchStatutes({
              ...scope,
              context,
              cursors: cursors.statutes,
              query,
            }),
        }),
    ),
  ]);
  if (decisions.type === "failed") {
    return decisions;
  }
  if (statutes.type === "failed") {
    return statutes;
  }

  return {
    type: "page",
    results: [...decisions.page.results, ...statutes.page.results],
    paginationOutcome: mergedScanOutcome([
      decisions.page.paginationOutcome,
      statutes.page.paginationOutcome,
    ]),
    cursors: {
      decisions: decisions.page.cursors,
      statutes: statutes.page.cursors,
    },
    notSearched: {
      caseLaw: unaskedCountries(countries.caseLaw, decisions.page.cursors),
      legislation: unaskedCountries(
        countries.legislation,
        statutes.page.cursors,
      ),
    },
  };
};

type CompatCorpusPage = Extract<CompatCorpusSearchOutcome, { type: "page" }>;

/** Every parameter of a compatibility search, as the call's shape reads it. */
const COMPAT_SEARCH_INPUT_ROLES = {
  query: SEARCH_INPUT_ROLE.query,
  cursors: SEARCH_INPUT_ROLE.page,
} as const satisfies SearchInputRoles<{
  query: string;
  cursors: CompatCorpusCursors;
}>;

/**
 * One query, unfiltered; a later page carries a position for some source.
 * The query is read without a country's grammar: it runs in every country.
 */
const compatSearchCallProfile = ({
  query,
  cursors,
}: {
  query: string;
  cursors: CompatCorpusCursors;
}): SearchCallProfile =>
  searchCallProfileOf<{ query: string; cursors?: CompatCorpusCursors }>({
    input:
      Object.keys(cursors.decisions).length +
        Object.keys(cursors.statutes).length ===
      0
        ? { query }
        : { query, cursors },
    roles: COMPAT_SEARCH_INPUT_ROLES,
    phrasingClasses: [searchPhrasingClass(query, undefined)],
  });

const compatSearchCallOutcome = (
  settled: SearchCallSettlement<InternalToolResult<CompatCorpusPage>>,
): SearchCallOutcome =>
  searchToolCallOutcome(settled, (page) =>
    answeredSearchCallOutcome({
      outcome: page.paginationOutcome,
      shown: page.results.length,
    }),
  );

/**
 * Both public corpora for one compatibility search, inside the call. The
 * shared runner answers a call that ran out of time, or spent it queued.
 */
export const readCompatCorpus = async (
  options: Omit<Parameters<typeof searchCompatCorpus>[0], "context"> & {
    context: McpRequestResources;
  },
): Promise<CompatCorpusSearchOutcome> => {
  const { context, countries, cursors, query, readingLanguages } = options;
  const { caseLawVisibilityRevision, organizationId, testDependencies } =
    context;
  const searchContext = {
    caseLawVisibilityRevision,
    organizationId,
    ...(testDependencies === undefined ? {} : { testDependencies }),
  };
  const result = await runPublicSearch({
    toolName: "search",
    context,
    execute: async () =>
      await recordCaseLawSearchCall({
        surface: SEARCH_CALL_SURFACE.mcp,
        kind: SEARCH_CALL_KIND.countries,
        profile: compatSearchCallProfile({ query, cursors }),
        country: undefined,
        outcomeOf: compatSearchCallOutcome,
        run: async (): Promise<InternalToolResult<CompatCorpusPage>> => {
          const outcome = await searchCompatCorpus({
            countries,
            cursors,
            query,
            readingLanguages,
            context: searchContext,
          });
          return outcome.type === "page"
            ? toolDataResult(outcome)
            : outcome.result;
        },
      }),
  });
  if (isMcpEgressPlan(result)) {
    return panic("Compatibility corpus search emitted an egress plan");
  }
  return result.status === "error" ? { type: "failed", result } : result.data;
};

/**
 * Whether any corpus source can still answer a further page: a country with a
 * page left, or one not asked yet, which the next page asks once the countries
 * before it have ended.
 */
export const hasMoreCorpusPages = ({
  cursors,
  notSearched,
}: {
  cursors: CompatCorpusCursors;
  notSearched: CompatCorpusNotSearched;
}): boolean =>
  notSearched.caseLaw.length > 0 ||
  notSearched.legislation.length > 0 ||
  hasMoreCountryPages(cursors.decisions) ||
  hasMoreCountryPages(cursors.statutes);

export type CompatCorpusRead =
  | {
      type: "read";
      subject: Exclude<McpCompatFetchSubject, { kind: "document" }>;
      text: string;
      title: string;
      reference?: DecisionReference;
      url: string;
      source_url?: string;
    }
  | { type: "not_found"; legalAnswer: LegalMiss }
  | { type: "withheld"; url: string; source_url?: string };

/**
 * One decision, read through the same gate the public route applies: a
 * restricted decision does not exist for any caller, and a source cleared for
 * display but not for AI use answers `withheld` rather than with its wording.
 */
export const readCompatDecision = async ({
  context,
  decisionId,
}: {
  context: McpRequestResources;
  decisionId: string;
}): Promise<CompatCorpusRead> => {
  const read =
    context.testDependencies?.readGatedDecisionWithDocument ??
    defaultReadGatedDecisionWithDocument;
  const unavailable = {
    type: "not_found",
    legalAnswer: {
      reason: "document_unavailable",
      basis: {
        read: "document",
        scope: decisionId,
        asOf: null,
        completeness: "unchecked",
      },
    },
  } as const satisfies CompatCorpusRead;
  const decision = await read({
    caseLawDb:
      context.testDependencies?.caseLawPublicReadDb ?? caseLawPublicReadDb,
    locator: { kind: "id", id: brandPersistedCaseLawDecisionId(decisionId) },
    citationsCursor: undefined,
    // An agent holding a token is a reader we can attribute, so its interest
    // counts as demand for the publisher document.
    caller: "attributed",
    surface: "search",
  });
  if (decision === null || !isReadCaseLawDecisionSuccess(decision)) {
    return unavailable;
  }

  const links = legalCitationLinkFields({
    url: buildCaseLawDecisionAppUrl({
      caseNumber: decision.caseNumber,
      country: decision.country,
      court: decision.court,
      decisionId: decision.id,
      language: decision.language,
      languageAlternates: decision.languageAlternates,
      slug: decision.slug,
    }),
    sourceUrl: decision.sourceUrl,
  });
  const { url, source_url } = links;
  if (url === null) {
    return unavailable;
  }
  const ast = parseCachedDecisionAst(decision.documentAst);
  const storedText =
    (ast && decisionEditions(ast)?.text) ??
    toPlainCorpusText({
      blocks: ast?.blocks ?? null,
      fulltext: decision.fulltext,
    });
  const answer = derivedTextAnswer(
    decision.aiUse.text,
    decisionTextRead(
      decision,
      storedText,
      (
        context.testDependencies?.readsSharedPublicLawCorpus ??
        readsSharedPublicLawCorpus
      )(),
    ),
  );
  const found = {
    type: "read",
    title: caseLawDecisionHeading(decision),
    reference: projectDecisionReference(decision),
    url,
    ...(source_url === undefined ? {} : { source_url }),
  } as const;
  switch (answer.type) {
    case "pending":
    case "retry":
    case "unavailable":
      return {
        ...found,
        subject: { kind: "decision", textState: answer.type },
        text: "",
      };
    case "withheld":
      return {
        type: "withheld",
        url,
        ...(source_url === undefined ? {} : { source_url }),
      };
    case "text":
      return { ...found, subject: { kind: "decision" }, text: answer.text };
    default:
      answer satisfies never;
      return panic("Unhandled decision text answer");
  }
};

/**
 * One statute's current consolidation, addressed by the ELI `read_statute`
 * accepts and resolved by the one resolver the public routes share.
 */
export const readCompatStatute = async ({
  context,
  eli,
}: {
  context: McpRequestResources;
  eli: string;
}): Promise<CompatCorpusRead> => {
  const resolved = await (
    context.testDependencies?.resolveStatuteExpression ??
    defaultResolveStatuteExpression
  )({ eli }, legislationPublicReadDb, "search");
  if (resolved.type !== "expression" && resolved.type !== "promulgated-only") {
    const { statuteRefusal } =
      await import("@/api/handlers/legislation/by-eli");
    const { reason, basis } = statuteRefusal(resolved);
    return { type: "not_found", legalAnswer: { reason, basis } };
  }
  const unavailable = {
    type: "not_found",
    legalAnswer: {
      reason: "document_unavailable",
      basis: {
        read: "document",
        scope: eli,
        sourceDocument: resolved.id,
        asOf: resolved.asOf,
        completeness: "unchecked",
      },
    },
  } as const satisfies CompatCorpusRead;

  const document = await (
    context.testDependencies?.readPublicLegislationHandler ??
    defaultReadPublicLegislationHandler
  )(resolved.id, legislationPublicReadDb, "search", { asOf: resolved.asOf });
  if (!isStatuteDocument(document)) {
    return unavailable;
  }

  const links = legalCitationLinkFields({
    url: buildLegislationDocumentAppUrl({
      country: document.country,
      documentId: document.id,
      eli: document.eli,
      slug: document.slug,
    }),
    sourceUrl: document.sourceUrl,
  });
  const { url, source_url } = links;
  if (url === null) {
    return unavailable;
  }
  const storedText = toPlainCorpusText({
    projection: "law",
    blocks: hasReadableAst(document.documentAst)
      ? document.documentAst.blocks
      : null,
    fulltext: document.fulltext,
  });
  // Neither structure nor text was there to read: not an act without words.
  const answer = derivedTextAnswer(
    document.allowsDerivedAi,
    storedText === null || storedText === ""
      ? { type: "unavailable" }
      : { type: "read", text: storedText },
  );
  switch (answer.type) {
    case "unavailable":
      return unavailable;
    case "withheld":
      return {
        type: "withheld",
        url,
        ...(source_url === undefined ? {} : { source_url }),
      };
    case "text":
      break;
    default:
      answer satisfies never;
      return panic("Unhandled statute text answer");
  }

  const whole = placeGaps(
    answer.text,
    hasReadableAst(document.documentAst) ? document.documentAst.blocks : [],
  );
  return {
    type: "read",
    subject: {
      kind: "statute",
      inlineScriptVersion: document.inlineScriptVersion,
      documentStatus: document.status,
      wordingCheck: document.wordingCheck,
      gaps: whole.gaps,
      powerSpans: powerSpans({
        country: document.country,
        text: whole.text,
        blocks: hasReadableAst(document.documentAst)
          ? document.documentAst.blocks
          : null,
      }),
    },
    text: whole.text,
    title: document.title,
    url,
    ...(source_url === undefined ? {} : { source_url }),
  };
};
