import { Result } from "better-result";
import * as v from "valibot";

import { caseLawDecisionSlugSchema } from "@stll/api-contract/case-law-decision-route";
import { PUBLIC_CASE_LAW_PAGE_COUNTRIES } from "@stll/api-contract/case-law-launch-readiness";

import readDecisionAnchorRedirectsRoute from "@/api/handlers/case-law/decisions/anchor-redirects";
import readBrowseCalendar from "@/api/handlers/case-law/decisions/browse-calendar";
import listBrowseCourts from "@/api/handlers/case-law/decisions/browse-courts";
import { reparsedDecisionForDev } from "@/api/handlers/case-law/decisions/dev-reparse";
import {
  listDecisionFacetsHandler,
  listDecisionFacetsQuerySchema,
} from "@/api/handlers/case-law/decisions/facets";
import validateDecisionFilters from "@/api/handlers/case-law/decisions/filter-validation";
import { readDecisionQuerySchema } from "@/api/handlers/case-law/decisions/get";
import {
  completeDecisionDocumentRead,
  prepareDecisionDocumentRead,
} from "@/api/handlers/case-law/decisions/get-deferred-document";
import {
  listLatestDecisionsHandler,
  listLatestDecisionsQuerySchema,
} from "@/api/handlers/case-law/decisions/latest";
import listLeadingCitations from "@/api/handlers/case-law/decisions/leading-citations";
import {
  listDecisionsHandler,
  listDecisionsQuerySchema,
} from "@/api/handlers/case-law/decisions/list";
import listDecisionCitations from "@/api/handlers/case-law/decisions/list-citations";
import { createSafePublicSubjectFollowUpHandler } from "@/api/handlers/case-law/decisions/public-subject";
import verifyQuotation from "@/api/handlers/case-law/decisions/quotes/check";
import readCaseLawCoverage from "@/api/handlers/case-law/decisions/read-coverage";
import {
  projectDecisionReader,
  readDecisionResponseSchema,
} from "@/api/handlers/case-law/decisions/read-response";
import {
  type CaseLawSearchHandlerAnswer,
  searchDecisionsHandler,
} from "@/api/handlers/case-law/decisions/search";
import {
  SEARCH_DECISIONS_INPUT_ROLES,
  searchCallCountry,
  searchCallProfileOf,
  searchPhrasingClass,
} from "@/api/handlers/case-law/decisions/search-call-shape";
import {
  searchDecisionFacetsBodySchema,
  searchDecisionFacetsResponseSchema,
  searchDecisionsBodySchema,
  searchDecisionsResponseSchema,
} from "@/api/handlers/case-law/decisions/search-schema";
import {
  answeredSearchCallOutcome,
  recordCaseLawSearchCall,
  SEARCH_CALL_SURFACE,
  type SearchCallOutcome,
  type SearchCallSettlement,
  timeCaseLawSearchPhrasing,
} from "@/api/handlers/case-law/decisions/search-telemetry";
import {
  listSitemapShardDecisionsHandler,
  listSitemapShardsHandler,
  sitemapShardDecisionsQuerySchema,
} from "@/api/handlers/case-law/decisions/sitemap";
import {
  readCaseLawCorpusStatusHandler,
  readCaseLawCorpusStatusQuerySchema,
} from "@/api/handlers/case-law/decisions/status";
import summarizeDecisionCitations from "@/api/handlers/case-law/decisions/summarize-citations";
import readDecisionSummaryRoute from "@/api/handlers/case-law/decisions/summary/get";
import readJudgePortrait from "@/api/handlers/case-law/judges/read-portrait";
import {
  readStatuteCitationCountsHandler,
  statuteCitationCountsQuerySchema,
} from "@/api/handlers/case-law/provisions/citation-counts";
import {
  listCitingDecisionsBodySchema,
  listCitingDecisionsHandler,
} from "@/api/handlers/case-law/provisions/citing-decisions";
import {
  listDecisionProvisionsHandler,
  listDecisionProvisionsQuerySchema,
} from "@/api/handlers/case-law/provisions/list-for-decision";
import {
  attachDecisionProvisionPreviews,
  readDecisionDate,
} from "@/api/handlers/case-law/provisions/previews-for-decision";
import { projectProvisionPreview } from "@/api/handlers/case-law/provisions/response";
import {
  citationCountsSuccessResponseSchema,
  citingDecisionsSuccessResponseSchema,
  decisionProvisionsSuccessResponseSchema,
} from "@/api/handlers/case-law/provisions/response-schema";
import {
  corpusStatusResponseSchema,
  decisionFacetsResponseSchema,
  latestDecisionsResponseSchema,
  listDecisionsResponseSchema,
  sitemapDecisionsResponseSchema,
  sitemapShardsResponseSchema,
} from "@/api/handlers/case-law/public-response-schemas";
import { routes } from "@/api/http/route";
import {
  ACCOUNT_ACCESS,
  createSafeBoundedPublicHandler,
  safePublicHandlerResponseSchemasWithStatusText,
} from "@/api/lib/api-handlers";
import {
  caseLawPublicReadDb,
  tryCaseLawPublicRead,
} from "@/api/lib/case-law-public-read-db";
import { readCourtRegistry } from "@/api/lib/case-law/court-presentation";
import {
  finishDecisionReadTiming,
  startDecisionReadTiming,
} from "@/api/lib/case-law/decision-read-timing";
import { loadPublicCourtWeights } from "@/api/lib/case-law/public-case-law-config";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { answeredPageOutcome } from "@/api/lib/legal-search/merged-search-part";
import {
  readPublicLawCountry,
  tPublicLawCountry,
  withPublicCountryUnavailable,
} from "@/api/lib/legal-search/public-law-country";
import { legislationPublicReadDb } from "@/api/lib/legislation-public-read-db";
import { getRequestId } from "@/api/lib/observability/request-context";
import { liveReadAdmissionOf } from "@/api/lib/rate-limit/public-corpus-live-read";
import { projectResponseText } from "@/api/lib/search/project-response-text";
import { caseLawSearchFailureOutcome } from "@/api/mcp/tool-utils";

const listDecisions = createSafeBoundedPublicHandler(
  {
    effect: "read",
    contract: "patch",
    accountAccess: ACCOUNT_ACCESS.sandbox,
    mcp: { type: "internal", reason: "public_indexing" },
    cache: { kind: "none" },
    response: withPublicCountryUnavailable(
      safePublicHandlerResponseSchemasWithStatusText(
        listDecisionsResponseSchema,
      ),
    ),
    query: listDecisionsQuerySchema,
  },
  async function* ({ query }) {
    const response = yield* Result.await(
      Result.tryPromise(
        async () => await listDecisionsHandler(query, caseLawPublicReadDb),
      ),
    );

    return Result.ok(
      projectResponseText(
        "items" in response
          ? {
              ...response,
              items: response.items.map((item) => ({
                ...item,
                createdAt: item.createdAt.toISOString(),
              })),
            }
          : response,
        listDecisionsResponseSchema,
      ),
    );
  },
);

const readStatuteCitationCounts = createSafeBoundedPublicHandler(
  {
    effect: "unverified",
    contract: "patch",
    accountAccess: ACCOUNT_ACCESS.sandbox,
    mcp: { type: "internal", reason: "public_indexing" },
    cache: { kind: "none" },
    response: withPublicCountryUnavailable(
      safePublicHandlerResponseSchemasWithStatusText(
        citationCountsSuccessResponseSchema,
      ),
    ),
    query: statuteCitationCountsQuerySchema,
  },
  async function* ({ query }) {
    const response = yield* Result.await(
      Result.tryPromise(
        async () =>
          await readStatuteCitationCountsHandler(query, caseLawPublicReadDb),
      ),
    );
    return Result.ok(
      projectResponseText(response, citationCountsSuccessResponseSchema),
    );
  },
);

const listDecisionFacets = createSafeBoundedPublicHandler(
  {
    effect: "unverified",
    contract: "patch",
    accountAccess: ACCOUNT_ACCESS.sandbox,
    mcp: { type: "internal", reason: "public_indexing" },
    cache: { kind: "none" },
    response: withPublicCountryUnavailable(
      safePublicHandlerResponseSchemasWithStatusText(
        decisionFacetsResponseSchema,
      ),
    ),
    query: listDecisionFacetsQuerySchema,
  },
  async function* ({ query }) {
    const response = yield* Result.await(
      Result.tryPromise(async () => await listDecisionFacetsHandler(query)),
    );

    return Result.ok(
      projectResponseText(response, decisionFacetsResponseSchema),
    );
  },
);

const listLatestDecisions = createSafeBoundedPublicHandler(
  {
    effect: "read",
    contract: "patch",
    accountAccess: ACCOUNT_ACCESS.sandbox,
    mcp: { type: "internal", reason: "public_indexing" },
    cache: { kind: "none" },
    response: withPublicCountryUnavailable(
      safePublicHandlerResponseSchemasWithStatusText(
        latestDecisionsResponseSchema,
      ),
    ),
    query: listLatestDecisionsQuerySchema,
  },
  async function* ({ query }) {
    const response = yield* Result.await(
      Result.tryPromise(
        async () =>
          await listLatestDecisionsHandler(query, caseLawPublicReadDb),
      ),
    );

    return Result.ok(
      projectResponseText(response, latestDecisionsResponseSchema),
    );
  },
);

const readCaseLawCorpusStatus = createSafeBoundedPublicHandler(
  {
    effect: "unverified",
    contract: "patch",
    accountAccess: ACCOUNT_ACCESS.sandbox,
    mcp: { type: "internal", reason: "public_indexing" },
    cache: { kind: "none" },
    response: withPublicCountryUnavailable(
      safePublicHandlerResponseSchemasWithStatusText(
        corpusStatusResponseSchema,
      ),
    ),
    query: readCaseLawCorpusStatusQuerySchema,
  },
  async function* ({ query }) {
    const response = yield* Result.await(
      Result.tryPromise(
        async () =>
          await readCaseLawCorpusStatusHandler(query, caseLawPublicReadDb),
      ),
    );

    return Result.ok(projectResponseText(response, corpusStatusResponseSchema));
  },
);

const readDecision = createSafePublicSubjectFollowUpHandler({
  config: {
    effect: "unverified",
    contract: "patch",
    accountAccess: ACCOUNT_ACCESS.sandbox,
    contentDelivery: {
      type: "public",
      reason: "Returns published court collection text.",
    },
    mcp: { type: "tool", name: "read_case_law_decision" },
    cache: { kind: "none" },
    params: v.object({ decisionId: resourceIdSchema("caseLawDecision") }),
    query: readDecisionQuerySchema,
    response: readDecisionResponseSchema,
  },
  caseLawDb: caseLawPublicReadDb,
  locate: ({ params: { decisionId } }) => ({ kind: "id", id: decisionId }),
  read: async (subject, { query: { citationsCursor, caseFileCursor } }) =>
    await prepareDecisionDocumentRead({
      provisionDemand: "reader",
      subject,
      citationsCursor,
      caseFileCursor,
    }),
  // Unauthenticated, so it never leaves a request with the queue; see
  // `DecisionReadCaller`. Runs after the gated transaction closes.
  followUp: async (read, { query: { window } }) => {
    const completed = await completeDecisionDocumentRead({
      prepared: read,
      caseLawDb: caseLawPublicReadDb,
      caller: "anonymous",
      replaceDocument: reparsedDecisionForDev,
    });
    return "documentPending" in completed
      ? projectDecisionReader(completed, window)
      : completed;
  },
});

const readDecisionBySlug = createSafePublicSubjectFollowUpHandler({
  config: {
    effect: "unverified",
    contract: "patch",
    accountAccess: ACCOUNT_ACCESS.sandbox,
    contentDelivery: {
      type: "public",
      reason: "Returns published court collection text.",
    },
    mcp: { type: "covered", by: "read_case_law_decision" },
    cache: { kind: "none" },
    params: v.object({ slug: caseLawDecisionSlugSchema }),
    response: withPublicCountryUnavailable(readDecisionResponseSchema),
    query: v.object({
      ...readDecisionQuerySchema.entries,
      country: tPublicLawCountry,
      language: v.optional(v.pipe(v.string(), v.minLength(2), v.maxLength(8))),
    }),
  },
  caseLawDb: caseLawPublicReadDb,
  locate: ({ params: { slug }, query: { country, language } }) => {
    const countryRead = readPublicLawCountry(country, {
      domain: "caseLaw",
      admitted: PUBLIC_CASE_LAW_PAGE_COUNTRIES,
      surface: "pages",
    });
    return countryRead.kind !== "read"
      ? countryRead
      : { kind: "slug", country: countryRead.country, slug, language };
  },
  read: async (subject, { query: { citationsCursor, caseFileCursor } }) => {
    // The last hex digit of the server-generated UUIDv7 samples one read in 16.
    if (getRequestId()?.endsWith("0")) {
      startDecisionReadTiming();
    }
    return await prepareDecisionDocumentRead({
      provisionDemand: "reader",
      subject,
      citationsCursor,
      caseFileCursor,
    });
  },
  followUp: async (read, { query: { window } }) => {
    const started = performance.now();
    const completed = await completeDecisionDocumentRead({
      prepared: read,
      caseLawDb: caseLawPublicReadDb,
      caller: "anonymous",
      replaceDocument: reparsedDecisionForDev,
    });
    finishDecisionReadTiming(started);
    return "documentPending" in completed
      ? projectDecisionReader(completed, window)
      : completed;
  },
});

const projectDecisionProvisionPage = async (
  page: Extract<
    Awaited<ReturnType<typeof listDecisionProvisionsHandler>>,
    { items: unknown[] }
  >,
  decisionDate: string | null,
) => {
  const withPreviews = await attachDecisionProvisionPreviews({
    page,
    decisionDate,
    legislationDb: legislationPublicReadDb,
    surface: "pages",
  });
  return projectResponseText(
    {
      ...page,
      ...withPreviews,
      previews: withPreviews.previews.map(projectProvisionPreview),
    },
    decisionProvisionsSuccessResponseSchema,
  );
};

/**
 * Provision references of a decision, each with the wording it points at.
 *
 * The previews are attached after the gated transaction closes: they are read
 * from object storage, which must not hold one open.
 */
const listDecisionProvisions = createSafePublicSubjectFollowUpHandler({
  config: {
    effect: "unverified",
    contract: "patch",
    accountAccess: ACCOUNT_ACCESS.sandbox,
    mcp: { type: "internal", reason: "public_indexing" },
    cache: { kind: "none" },
    response: safePublicHandlerResponseSchemasWithStatusText(
      decisionProvisionsSuccessResponseSchema,
    ),
    params: v.object({ decisionId: resourceIdSchema("caseLawDecision") }),
    query: listDecisionProvisionsQuerySchema,
  },
  caseLawDb: caseLawPublicReadDb,
  locate: ({ params: { decisionId } }) => ({ kind: "id", id: decisionId }),
  read: async (subject, { query }) => ({
    page: await listDecisionProvisionsHandler({ subject, query }),
    decisionDate: await readDecisionDate(subject),
  }),
  followUp: async ({ page, decisionDate }) =>
    "items" in page
      ? await projectDecisionProvisionPage(page, decisionDate)
      : page,
});

/** Decisions citing a provision. */
const listCitingDecisions = createSafeBoundedPublicHandler(
  {
    effect: "unverified",
    contract: "patch",
    accountAccess: ACCOUNT_ACCESS.sandbox,
    mcp: { type: "internal", reason: "public_indexing" },
    cache: { kind: "none" },
    response: withPublicCountryUnavailable(
      safePublicHandlerResponseSchemasWithStatusText(
        citingDecisionsSuccessResponseSchema,
      ),
    ),
    aggregateMutation: {
      type: "independent",
      reason:
        "Reads the public corpus's decisions citing one provision; writes nothing.",
    },
    body: listCitingDecisionsBodySchema,
  },
  async function* ({ body }) {
    const response = yield* Result.await(
      Result.tryPromise(
        async () =>
          await listCitingDecisionsHandler(body, {
            caseLawDb: caseLawPublicReadDb,
            courtRegistry: await readCourtRegistry(loadPublicCourtWeights),
          }),
      ),
    );

    return Result.ok(
      projectResponseText(response, citingDecisionsSuccessResponseSchema),
    );
  },
);

type SearchDecisionsAnswer = CaseLawSearchHandlerAnswer;

/** The page a search answered, or null for a refusal. */
const searchDecisionsPage = (answer: SearchDecisionsAnswer) =>
  "hits" in answer ? answer : null;

/** How an HTTP search call ended, from what its handler settled with. */
export const searchDecisionsCallOutcome = (
  settled: SearchCallSettlement<SearchDecisionsAnswer>,
): SearchCallOutcome => {
  if (settled.type === "thrown") {
    return caseLawSearchFailureOutcome(settled.error);
  }
  const page = searchDecisionsPage(settled.answer);
  if (page === null) {
    return caseLawSearchFailureOutcome(settled.answer);
  }
  return answeredSearchCallOutcome({
    outcome: answeredPageOutcome(page),
    shown: page.hits.length,
  });
};

const searchDecisions = createSafeBoundedPublicHandler(
  {
    effect: "read",
    contract: "patch",
    accountAccess: ACCOUNT_ACCESS.sandbox,
    mcp: { type: "tool", name: "search_case_law" },
    cache: { kind: "none" },
    body: searchDecisionsBodySchema,
    response: searchDecisionsResponseSchema,
  },
  async function* ({ body, request }) {
    const country = searchCallCountry(body.country);
    const response = yield* Result.await(
      Result.tryPromise(
        async () =>
          await recordCaseLawSearchCall({
            surface: SEARCH_CALL_SURFACE.http,
            profile: searchCallProfileOf({
              input: body,
              roles: SEARCH_DECISIONS_INPUT_ROLES,
              phrasingClasses: [searchPhrasingClass(body.query, country)],
            }),
            country,
            outcomeOf: searchDecisionsCallOutcome,
            run: async () =>
              await timeCaseLawSearchPhrasing({
                index: 0,
                run: async () =>
                  await searchDecisionsHandler({
                    body,
                    caseLawDb: caseLawPublicReadDb,
                    observer: "unobserved",
                    signal: request.signal,
                  }),
                answered: (answer) => searchDecisionsPage(answer) !== null,
              }),
          }),
      ),
    );

    return Result.ok(response);
  },
);

/**
 * A search's description without its page: the facets and the total its
 * first page answers when it names the same facets, from the same reads and
 * the same cache. A reader asks it beside the page, so the hits are drawn
 * without waiting for the counts over the whole result set.
 */
const searchDecisionFacets = createSafeBoundedPublicHandler(
  {
    effect: "read",
    contract: "patch",
    accountAccess: ACCOUNT_ACCESS.sandbox,
    mcp: { type: "internal", reason: "search_ui" },
    cache: { kind: "none" },
    aggregateMutation: {
      type: "independent",
      reason:
        "Reads the public corpus's counts for one search; writes nothing.",
    },
    body: searchDecisionFacetsBodySchema,
    response: searchDecisionFacetsResponseSchema,
  },
  async function* ({ body, request }) {
    const answer = yield* Result.await(
      Result.tryPromise(
        async () =>
          await searchDecisionsHandler({
            body: { ...body, describeOnly: true },
            caseLawDb: caseLawPublicReadDb,
            observer: "unobserved",
            signal: request.signal,
          }),
      ),
    );
    // A refusal passes through as it is; a page gives up its description.
    return Result.ok(
      "hits" in answer
        ? { facets: answer.facets, total: answer.total }
        : answer,
    );
  },
);

const listSitemapShardDecisions = createSafeBoundedPublicHandler(
  {
    effect: "unverified",
    contract: "patch",
    accountAccess: ACCOUNT_ACCESS.sandbox,
    mcp: { type: "internal", reason: "public_indexing" },
    cache: { kind: "none" },
    response: withPublicCountryUnavailable(
      safePublicHandlerResponseSchemasWithStatusText(
        sitemapDecisionsResponseSchema,
      ),
    ),
    query: sitemapShardDecisionsQuerySchema,
  },
  async function* ({ query, request }) {
    // A shard read refused by the corpus schema lane answers 503.
    const response = yield* Result.await(
      tryCaseLawPublicRead(
        async () =>
          await listSitemapShardDecisionsHandler(query, caseLawPublicReadDb, {
            admitLiveRead: liveReadAdmissionOf(request),
          }),
      ),
    );

    return Result.ok(
      projectResponseText(response, sitemapDecisionsResponseSchema),
    );
  },
);

const listSitemapShards = createSafeBoundedPublicHandler(
  {
    effect: "unverified",
    contract: "patch",
    accountAccess: ACCOUNT_ACCESS.sandbox,
    mcp: { type: "internal", reason: "public_indexing" },
    cache: { kind: "none" },
    response: safePublicHandlerResponseSchemasWithStatusText(
      sitemapShardsResponseSchema,
    ),
  },
  async function* () {
    const response = yield* Result.await(
      Result.tryPromise(
        async () => await listSitemapShardsHandler(caseLawPublicReadDb),
      ),
    );

    return Result.ok(
      projectResponseText(response, sitemapShardsResponseSchema),
    );
  },
);

/**
 * Public-read routes: no auth, no session, no organization context.
 * Decisions are public records; protected workspace features live elsewhere.
 */
export const publicCaseLawRoute = routes(
  {
    "/coverage": { GET: readCaseLawCoverage },
    "/browse/courts": { GET: listBrowseCourts },
    "/browse/calendar": { GET: readBrowseCalendar },
    "/decisions": { GET: listDecisions },
    "/decisions/facets": { GET: listDecisionFacets },
    "/decisions/search/facets": { POST: searchDecisionFacets },
    "/decisions/filter-validation": { GET: validateDecisionFilters },
    "/decisions/status": { GET: readCaseLawCorpusStatus },
    "/decisions/latest": { GET: listLatestDecisions },
    "/decisions/by-slug/:slug": { GET: readDecisionBySlug },
    "/decisions/:decisionId": { GET: readDecision },
    "/decisions/:decisionId/anchor-redirects": {
      POST: readDecisionAnchorRedirectsRoute,
    },
    "/decisions/:decisionId/citations": { GET: listDecisionCitations },
    "/decisions/:decisionId/citations/summary": {
      GET: summarizeDecisionCitations,
    },
    "/decisions/:decisionId/citations/leading": { GET: listLeadingCitations },
    "/decisions/:decisionId/provisions": { GET: listDecisionProvisions },
    "/decisions/:decisionId/summary": { GET: readDecisionSummaryRoute },
    "/judges/:judgeId/portrait": { GET: readJudgePortrait },
    "/provisions/citing-decisions": { POST: listCitingDecisions },
    "/provisions/citation-counts": { GET: readStatuteCitationCounts },
    "/decisions/search": { POST: searchDecisions },
    "/decisions/quotes/verify": { POST: verifyQuotation },
    "/sitemap/shards": { GET: listSitemapShards },
    "/sitemap/decisions/shard": { GET: listSitemapShardDecisions },
  },
  {
    prefix: "/case",
    deployment: { type: "flag", flag: "FEATURE_PUBLIC_LAW" },
  },
);
