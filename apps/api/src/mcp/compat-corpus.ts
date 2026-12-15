import { panic } from "better-result";
import * as v from "valibot";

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
import { hasUsableAst } from "@stll/legal-ast/document-ast";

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
  recordCaseLawSearchCall,
  recordSearchCallStatute,
  SEARCH_CALL_KIND,
  SEARCH_CALL_OUTCOME,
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
  corpusCountryQuotas,
  type CorpusSubCursors,
  corpusSubCursorsSchema,
  hasMoreCountryPages,
  practisedCorpusCountries,
  rankCorpusCountries,
  searchCaseLawCountries,
} from "@/api/lib/legal-search/case-law-multi-country";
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
import { legislationPublicReadDb } from "@/api/lib/legislation-public-read-db";
import { LIMITS } from "@/api/lib/limits";
import { mcpPublicReadCallerKey } from "@/api/lib/rate-limit/mcp-public-read-admission";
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
import {
  createToolContinuation,
  runContinuablePublicRead,
} from "@/api/mcp/public-read-continuation";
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
  caseLaw: readonly PublicCaseLawCountry[];
  legislation: readonly PublicLegislationCountry[];
};

/**
 * The corpus countries a query is asked of, and the caller's reading
 * languages (`caseLawReadingLanguages`): every admitted country, ranked by
 * the organization's practice jurisdictions (the only jurisdiction signal this
 * pair has).
 *
 * Practice jurisdictions order the countries and never remove one. This pair
 * takes a query and a cursor and nothing else, so a country it left out could
 * not be asked for from here: an organization practising only where the
 * corpus holds nothing would get no corpus hits and no way to change that,
 * and one practising in a single country would never see the rest, with
 * nothing in the answer saying so. Ranking keeps the signal without that dead
 * end: the countries asked are exactly the admitted ones for every
 * organization, and the practised ones lead. Their lead is the result order
 * (hits are merged in country order) and the page-cap remainder
 * (`corpusCountryQuotas` gives the extra hits to the first countries), so a
 * practised country is also never given a smaller share than an unpractised
 * one. The per-country quota floor stays one hit, which the cap assertion
 * below guarantees for every admitted country.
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
      caseLaw: rankCorpusCountries(PUBLIC_CASE_LAW_COUNTRIES, practised),
      legislation: rankCorpusCountries(PUBLIC_LEGISLATION_COUNTRIES, practised),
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
  context,
  countries,
  cursors,
  query,
  readingLanguages,
}: {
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
  // Each country is a phrasing record of the call, by its position here, so
  // the call's record names the slowest one.
  const positions: readonly (string | undefined)[] = countries;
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
    cap: LIMITS.mcpCompatDecisionPageSizeDefault,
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
  context,
  countries,
  cursors,
  query,
}: {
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
      ...corpusCountryQuotas(
        LIMITS.mcpCompatStatutePageSizeDefault,
        countries,
      ).map(({ country, limit }) => ({ jurisdiction: country, limit })),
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
      try {
        return {
          type: "asked",
          jurisdiction,
          result: await search(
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
        } as const;
      } finally {
        // A jurisdiction that failed took its time too.
        recordSearchCallStatute({
          country: jurisdiction,
          startedAt,
          settledAt: performance.now(),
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
      paginationOutcome: CaseLawSearchPaginationOutcome;
    }
  | { type: "failed"; result: InternalToolErrorResult };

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
        await searchDecisions({
          context,
          countries: countries.caseLaw,
          cursors: cursors.decisions,
          query,
          readingLanguages,
        }),
    ),
    timeMcpToolCallPhase(
      MCP_TOOL_CALL_PHASE.statutes,
      async () =>
        await searchStatutes({
          context,
          countries: countries.legislation,
          cursors: cursors.statutes,
          query,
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
  };
};

/** Leave time to write the compatibility page before the request deadline. */
const COMPAT_CORPUS_WAIT_MS = 25_000;

type CompatCorpusDeadline = { type: "deadline"; retryNonce: string };

const compatCorpusWorkArgs = v.strictObject({
  countries: v.strictObject({
    caseLaw: v.array(v.picklist(PUBLIC_CASE_LAW_COUNTRIES)),
    legislation: v.array(v.picklist(PUBLIC_LEGISLATION_COUNTRIES)),
  }),
  cursors: v.strictObject({
    decisions: corpusSubCursorsSchema,
    statutes: corpusSubCursorsSchema,
  }),
  query: v.string(),
  readingLanguages: v.array(v.string()),
  nonce: v.pipe(v.string(), v.uuid()),
  callerKey: v.string(),
});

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
  searchToolCallOutcome(settled, (page) => {
    if (page.paginationOutcome.type === "truncated") {
      return SEARCH_CALL_OUTCOME.partial;
    }
    return page.results.length === 0
      ? SEARCH_CALL_OUTCOME.miss
      : SEARCH_CALL_OUTCOME.hit;
  });

export const createCompatCorpusContinuation = (
  options: Pick<
    Parameters<typeof createToolContinuation>[1],
    "store" | "ownerId" | "limits" | "clock"
  > = {},
) =>
  createToolContinuation<typeof compatCorpusWorkArgs, CompatCorpusPage, null>(
    compatCorpusWorkArgs,
    { ...options, progress: () => null },
  );

export type CompatCorpusContinuation = ReturnType<
  typeof createCompatCorpusContinuation
>;

let compatCorpusContinuation: CompatCorpusContinuation | undefined;

const getCompatCorpusContinuation = (): CompatCorpusContinuation => {
  compatCorpusContinuation ??= createCompatCorpusContinuation();
  return compatCorpusContinuation;
};

/** Only a deadline cursor can reattach to this request's corpus work. */
export const readCompatCorpus = async ({
  retryNonce,
  ...options
}: Omit<Parameters<typeof searchCompatCorpus>[0], "context"> & {
  context: McpRequestResources;
  retryNonce?: string | undefined;
}): Promise<CompatCorpusSearchOutcome | CompatCorpusDeadline> => {
  const { context, countries, cursors, query, readingLanguages } = options;
  const { caseLawVisibilityRevision, organizationId, testDependencies } =
    context;
  const searchContext = {
    caseLawVisibilityRevision,
    organizationId,
    ...(testDependencies === undefined ? {} : { testDependencies }),
  };

  const nonce = retryNonce ?? Bun.randomUUIDv7();
  const result = await runContinuablePublicRead({
    toolName: "search",
    continuation:
      context.testDependencies?.compatCorpusContinuation ??
      getCompatCorpusContinuation(),
    args: {
      countries: {
        caseLaw: [...countries.caseLaw],
        legislation: [...countries.legislation],
      },
      cursors,
      query,
      readingLanguages: [...readingLanguages],
      nonce,
      callerKey: mcpPublicReadCallerKey(context),
    },
    continuationToken: undefined,
    resumeMatchingArgs: retryNonce !== undefined,
    responseWaitMs: COMPAT_CORPUS_WAIT_MS,
    // V2 admits separate-database callers against the public visibility revision.
    ...(caseLawVisibilityRevision === undefined
      ? {}
      : { visibilityRevision: caseLawVisibilityRevision }),
    context,
    // One record per run of the work, which a retry reattaches to rather
    // than repeats.
    execute: async (args) =>
      await recordCaseLawSearchCall({
        surface: SEARCH_CALL_SURFACE.mcp,
        kind: SEARCH_CALL_KIND.countries,
        profile: compatSearchCallProfile(args),
        country: undefined,
        outcomeOf: compatSearchCallOutcome,
        run: async () => {
          const outcome = await searchCompatCorpus({
            ...args,
            context: searchContext,
          });
          return outcome.type === "page"
            ? toolDataResult(outcome)
            : outcome.result;
        },
      }),
    finish: async (answer) => await Promise.resolve(answer),
  });
  if (isMcpEgressPlan(result)) {
    return panic("Compatibility corpus search emitted an egress plan");
  }
  if (result.status === "error") {
    return { type: "failed", result };
  }
  return "status" in result.data
    ? { type: "deadline", retryNonce: nonce }
    : result.data;
};

/** Whether any corpus source can still answer a further page. */
export const hasMoreCorpusPages = (cursors: CompatCorpusCursors): boolean =>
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
    caseLawDb: caseLawPublicReadDb,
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
    blocks: hasUsableAst(document.documentAst)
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

  return {
    type: "read",
    subject: { kind: "statute", wordingCheck: document.wordingCheck },
    text: answer.text,
    title: document.title,
    url,
    ...(source_url === undefined ? {} : { source_url }),
  };
};
