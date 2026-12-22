import { panic } from "better-result";
import * as v from "valibot";

import {
  CASE_LAW_SEARCH_FACET_NAMES,
  DECISION_LIST_SORTS,
  DEFAULT_CASE_LAW_SEARCH_FACETS,
} from "@stll/api-contract/search";

import {
  listBrowseCourtsHandler,
  listBrowseCourtsQuerySchema,
  readBrowseCalendarHandler,
  readBrowseCalendarQuerySchema,
} from "@/api/handlers/case-law/decisions/browse-hubs";
import {
  listLatestDecisionsHandler,
  listLatestDecisionsQuerySchema,
} from "@/api/handlers/case-law/decisions/latest";
import {
  listDecisionsHandler,
  listDecisionsQuerySchema,
} from "@/api/handlers/case-law/decisions/list";
import { searchDecisionsHandler } from "@/api/handlers/case-law/decisions/search";
import {
  searchDecisionFacetsBodySchema,
  searchDecisionsBodySchema,
} from "@/api/handlers/case-law/decisions/search-schema";
import { HttpStatusResponse } from "@/api/http/status";
import { grantThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import { toSafeId } from "@/api/lib/branded-types";
import type { CaseLawPublicReadDb } from "@/api/lib/case-law-public-read-db";
import { LIMITS } from "@/api/lib/limits";
import { isRecord, isUnknownArray } from "@/api/lib/type-guards";
import { MAX_SEARCH_LIMIT } from "@/api/mcp/input-schemas";
import type { RegisteredMcpToolInput } from "@/api/mcp/static-tool-definitions";
import { previewCaseLawResultsArgs } from "@/api/mcp/stella-tools";
import { searchCaseLawArgs } from "@/api/mcp/stella-tools-case-law-helpers";
import { handleMcpToolCall } from "@/api/mcp/tools";
import { authorizedMcpContextForTest } from "@/api/tests/helpers/authorized-mcp-context";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { createScopedDbMock } from "@/api/tests/scoped-db-mock";

import {
  type DimensionCase,
  type DimensionCaseName,
  type DimensionCases,
  dimensionCaseValues,
  MAXIMUM_LIST_CASES,
  type RequestSurfaceBudgetId,
  type RequestSurfaceId,
} from "./request-surface-definition";
import {
  REQUEST_WORK_ABSENT_COURTS,
  REQUEST_WORK_ELSEWHERE_COURTS,
  REQUEST_WORK_HOME,
  REQUEST_WORK_HOME_COURTS,
  REQUEST_WORK_VALUES,
  requestWorkListableDecisionId,
} from "./request-work-seed";

/** What a measured request answered: a page of results, or a refusal. */
type RequestOutcome =
  { type: "answered"; results: number } | { type: "refused"; status: number };

type RequestSurface<Input> = {
  id: RequestSurfaceId;
  budgetId: RequestSurfaceBudgetId;
  /** The surface's own input schema, whose list bounds the maximum cases take. */
  schema: { entries: Record<string, unknown> };
  /** A request every case varies one input of. */
  base: Input;
  /**
   * Inputs a case of one input needs beside it, e.g. the year a month is
   * read in: without it the case measures only the refusal.
   */
  companions?: (key: keyof Input) => Partial<Input>;
  dimensions: DimensionCases<Input>;
  run: (
    input: Input,
    caseLawDb: CaseLawPublicReadDb,
  ) => Promise<RequestOutcome>;
};

type MeasuredRequest = {
  surface: RequestSurfaceId;
  budgetId: RequestSurfaceBudgetId;
  input: string;
  dimension: DimensionCase<unknown>["type"];
  name: DimensionCaseName;
  scales: { reason: string } | undefined;
  /** For a list at its maximum: its length and the schema's bound. */
  listLength: { length: number; schemaMaximum: number | undefined } | undefined;
  run: (caseLawDb: CaseLawPublicReadDb) => Promise<RequestOutcome>;
};

/** The `maxLength` a schema entry's pipe states, through `optional`. */
const schemaMaximumLength = (entry: unknown): number | undefined => {
  const schema =
    isRecord(entry) && isRecord(entry["wrapped"]) ? entry["wrapped"] : entry;
  if (!isRecord(schema) || !isUnknownArray(schema["pipe"])) {
    return undefined;
  }
  const bound = schema["pipe"].find(
    (action) => isRecord(action) && action["type"] === "max_length",
  );
  return isRecord(bound) && typeof bound["requirement"] === "number"
    ? bound["requirement"]
    : undefined;
};

const withInput = <Input, Key extends keyof Input>(
  surface: Pick<RequestSurface<Input>, "base" | "companions">,
  key: Key,
  value: Input[Key],
): Input => ({
  ...surface.base,
  ...surface.companions?.(key),
  [key]: value,
});

/** Every request a surface's dimension cases make, one input varied at a time. */
const surfaceRequests = <Input>(
  surface: RequestSurface<Input>,
): MeasuredRequest[] => {
  const requests: MeasuredRequest[] = [];
  for (const key in surface.dimensions) {
    if (!Object.hasOwn(surface.dimensions, key)) {
      continue;
    }
    const dimension = surface.dimensions[key];
    for (const { name, value } of dimensionCaseValues(dimension)) {
      requests.push({
        surface: surface.id,
        budgetId: surface.budgetId,
        input: key,
        dimension: dimension.type,
        name,
        scales:
          dimension.type === "cardinality" ||
          dimension.type === "membershipList"
            ? dimension.scales
            : undefined,
        listLength:
          MAXIMUM_LIST_CASES.has(name) && Array.isArray(value)
            ? {
                length: value.length,
                schemaMaximum: schemaMaximumLength(surface.schema.entries[key]),
              }
            : undefined,
        run: async (caseLawDb) =>
          await surface.run(withInput(surface, key, value), caseLawDb),
      });
    }
  }
  return requests;
};

const { court, language, decisionType, sourceId } = REQUEST_WORK_VALUES;

const membership = <Value>(values: {
  hit: Value;
  elsewhere: Value;
  absent: Value;
  rare?: Value;
}) => ({
  type: "membership" as const,
  ...values,
});

/** Phrasings of one question, as an agent sends several. */
const PHRASINGS = [
  "náhrada",
  "škoda",
  "odpovědnost",
  "zavinění",
  "promlčení",
] as const;

/** A court filter list at length one and at its maximum, in each class. */
const courtLists = {
  type: "membershipList" as const,
  one: [court.hit],
  max: [...REQUEST_WORK_HOME_COURTS],
  maxElsewhere: [...REQUEST_WORK_ELSEWHERE_COURTS],
  maxAbsent: [...REQUEST_WORK_ABSENT_COURTS],
  scales: {
    reason:
      "A longer list admits more of the engine's candidates, each read once, so the read is bounded by the candidate page; the population counts take one bucket probe per listed court, at most the schema's sixteen.",
  },
};

const DOCKET_REGISTERS = ["Cdo", "Odo", "Tdo", "Cz", "Co", "C", "Ncu", "Nd"];

const outcomeOfHandler = (response: unknown): RequestOutcome => {
  if (response instanceof HttpStatusResponse) {
    const status: unknown = response.code;
    return typeof status === "number"
      ? { type: "refused", status }
      : panic("A refusal carried no status");
  }
  if (isRecord(response)) {
    // A listing's page, a court list, a calendar's periods, a shelf's courts.
    const rows =
      response["hits"] ??
      response["items"] ??
      response["courts"] ??
      response["periods"];
    if (isUnknownArray(rows)) {
      return { type: "answered", results: rows.length };
    }
  }
  return panic("A measured request answered neither a page nor a status");
};

/**
 * What a measured description answered: its count of the result set, the
 * description's own answer to how many decisions a filter keeps.
 */
const outcomeOfDescription = (response: unknown): RequestOutcome => {
  if (response instanceof HttpStatusResponse || !isRecord(response)) {
    return outcomeOfHandler(response);
  }
  const total = response["total"];
  return {
    type: "answered",
    results:
      isRecord(total) && typeof total["count"] === "number"
        ? total["count"]
        : 0,
  };
};

type SearchCaseLawInput = v.InferInput<
  typeof searchCaseLawArgs.advertisedSchema
>;

const searchCaseLawToolSurface: RequestSurface<SearchCaseLawInput> = {
  id: "mcp:search_case_law",
  budgetId: "request.caseLaw.searchCaseLawTool",
  schema: searchCaseLawArgs.advertisedSchema,
  base: { country: REQUEST_WORK_HOME, queries: [PHRASINGS[0]] },
  dimensions: {
    facets: {
      type: "cardinality",
      one: ["court"],
      max: [...CASE_LAW_SEARCH_FACET_NAMES],
    },
    queries: {
      type: "cardinality",
      one: [PHRASINGS[0]],
      max: [...PHRASINGS],
      scales: {
        reason:
          "Each phrasing is one search of its own: its candidates are read per phrasing, bounded by the call's page size split across the phrasings.",
      },
    },
    limit: { type: "values", values: [1, MAX_SEARCH_LIMIT] },
    cursor: { type: "values", values: ["not-a-cursor"] },
    court: membership(court),
    courts: courtLists,
    category: { type: "values", values: ["A"] },
    docket_registers: {
      type: "cardinality",
      one: ["Cdo"],
      max: DOCKET_REGISTERS,
    },
    senate: { type: "values", values: [21] },
    provision: { type: "values", values: ["§ 2910 OZ"] },
    has_legal_sentence: { type: "values", values: [true] },
    country: { type: "values", values: [REQUEST_WORK_HOME] },
    language: membership(language),
    preferred_language: { type: "values", values: [language.elsewhere] },
    decision_type: membership(decisionType),
    source_id: membership(sourceId),
    date_from: { type: "values", values: ["2020-06-01"] },
    date_to: { type: "values", values: ["2020-06-01"] },
    sort: { type: "values", values: ["newest"] },
    strict: { type: "values", values: [true] },
  },
  run: async (input, caseLawDb) => {
    const result = await callSearchCaseLawTool(input, caseLawDb);
    const content = result.content.at(0);
    if (content?.type !== "text") {
      return panic("search_case_law answered no text content");
    }
    const payload: unknown = JSON.parse(content.text);
    if (result.isError === true) {
      return { type: "refused", status: 400 };
    }
    if (isRecord(payload) && payload["status"] === "running") {
      return panic("search_case_law handed back a continuation token");
    }
    const results = isRecord(payload) ? payload["results"] : undefined;
    return isUnknownArray(results)
      ? { type: "answered", results: results.length }
      : panic("search_case_law answered no results");
  },
};

/** What a `search_case_law` call sends, as the tool advertises it. */
export type SearchCaseLawToolInput = RegisteredMcpToolInput<"search_case_law">;

/**
 * One `search_case_law` call through the MCP dispatcher, reading the corpus
 * through `caseLawDb` and waiting for its own answer.
 */
export const callSearchCaseLawTool = async (
  input: SearchCaseLawToolInput,
  caseLawDb: CaseLawPublicReadDb,
  /** Who calls: each user is its own caller in the engine queue. */
  userId = "user_request_work",
) =>
  await handleMcpToolCall({
    args: input,
    context: requestWorkContext(caseLawDb, userId),
    mode: "default",
    toolName: "search_case_law",
  });

const requestWorkContext = (caseLawDb: CaseLawPublicReadDb, userId: string) => {
  const { safeDb, scopedDb } = createScopedDbMock({
    query: {
      organizationSettings: {
        findFirst: async () => await Promise.resolve(undefined),
      },
    },
  });
  return authorizedMcpContextForTest({
    accessibleWorkspaceIds: [],
    accessibleWorkspaceIdSet: new Set(),
    accessibleWorkspaceStatusById: new Map(),
    accessibleWorkspaces: [],
    grantedScopes: [],
    memberRole: "owner",
    organizationId: toSafeId<"organization">("org_request_work"),
    recordAuditEvent: asTestRaw(async () => await Promise.resolve()),
    safeDb,
    scopedDb,
    thirdPartyOutboundPermit: grantThirdPartyOutboundPermit(),
    testDependencies: {
      caseLawPublicReadDb: caseLawDb,
    },
    userId: toSafeId<"user">(userId),
    userEmail: "request-work@example.test",
  });
};

type PreviewCaseLawInput = v.InferInput<
  typeof previewCaseLawResultsArgs.advertisedSchema
>;

const oneGroup = [
  { label: "Topic", decision_ids: [requestWorkListableDecisionId(1)] },
];
export const previewCaseLawToolSurface = {
  id: "mcp:preview_case_law_results",
  budgetId: "request.caseLaw.previewCaseLawResultsTool",
  schema: previewCaseLawResultsArgs.advertisedSchema,
  base: { groups: oneGroup },
  dimensions: {
    groups: {
      type: "cardinality",
      one: oneGroup,
      max: Array.from(
        { length: LIMITS.caseLawSearchQueriesMax },
        (_, group) => ({
          label: `Topic ${group + 1}`,
          decision_ids: Array.from(
            { length: LIMITS.caseLawDecisionBatchMax },
            (__, row) =>
              requestWorkListableDecisionId(
                group * LIMITS.caseLawDecisionBatchMax + row + 1,
              ),
          ),
        }),
      ),
      scales: {
        reason:
          "Each distinct decision named in a group adds a returned summary to the batched primary-key lookup.",
      },
    },
  },
  run: async (input, caseLawDb) => {
    const result = await handleMcpToolCall({
      args: input,
      context: requestWorkContext(caseLawDb, "user_request_work"),
      mode: "default",
      toolName: "preview_case_law_results",
    });
    const answer = result.structuredContent;
    const rows = isRecord(answer) ? answer["results"] : undefined;
    const expected = input.groups.reduce(
      (count, group) => count + group.decision_ids.length,
      0,
    );
    if (
      result.isError === true ||
      !isUnknownArray(rows) ||
      rows.length !== expected
    ) {
      return panic("The case-law panel must return every seeded decision");
    }
    return { type: "answered", results: rows.length };
  },
} satisfies RequestSurface<PreviewCaseLawInput>;

const listDecisionsSurface: RequestSurface<
  v.InferInput<typeof listDecisionsQuerySchema>
> = {
  id: "GET /v1/case/decisions",
  budgetId: "request.caseLaw.listDecisions",
  schema: listDecisionsQuerySchema,
  base: { country: REQUEST_WORK_HOME },
  dimensions: {
    limit: {
      type: "values",
      values: ["20", String(LIMITS.caseLawSearchPageSizeMax)],
    },
    cursor: { type: "values", values: ["not-a-cursor"] },
    offset: { type: "values", values: ["20"] },
    court: membership(court),
    country: { type: "values", values: [REQUEST_WORK_HOME] },
    dateFrom: { type: "values", values: ["2020-06-01"] },
    dateTo: { type: "values", values: ["2020-06-01"] },
    decisionType: membership(decisionType),
    sourceId: membership(sourceId),
    language: membership(language),
    readingLanguages: { type: "values", values: ["sk,cs"] },
    sort: { type: "values", values: DECISION_LIST_SORTS },
  },
  run: async (input, caseLawDb) =>
    outcomeOfHandler(
      await listDecisionsHandler(
        v.parse(listDecisionsQuerySchema, input),
        caseLawDb,
      ),
    ),
};

const searchDecisionsSurface: RequestSurface<
  v.InferInput<typeof searchDecisionsBodySchema>
> = {
  id: "POST /v1/case/decisions/search",
  budgetId: "request.caseLaw.searchDecisions",
  schema: searchDecisionsBodySchema,
  base: { country: REQUEST_WORK_HOME, query: PHRASINGS[0] },
  dimensions: {
    query: { type: "values", values: [PHRASINGS[0], "21 Cdo 1200/2020"] },
    facets: {
      type: "cardinality",
      one: ["court"],
      max: [...CASE_LAW_SEARCH_FACET_NAMES],
    },
    termDecisionCounts: { type: "values", values: [true] },
    limit: { type: "values", values: [20, LIMITS.caseLawSearchPageSizeMax] },
    cursor: { type: "values", values: ["not-a-cursor"] },
    offset: { type: "values", values: [20] },
    court: membership(court),
    courts: courtLists,
    category: { type: "values", values: ["A"] },
    docketRegisters: {
      type: "cardinality",
      one: ["Cdo"],
      max: DOCKET_REGISTERS,
    },
    senate: { type: "values", values: [21] },
    hasLegalSentence: { type: "values", values: [true] },
    provision: {
      type: "values",
      values: [{ work: "89/2012", anchor: "par_2910" }],
    },
    country: { type: "values", values: [REQUEST_WORK_HOME] },
    dateFrom: { type: "values", values: ["2020-06-01"] },
    dateTo: { type: "values", values: ["2020-06-01"] },
    decisionType: membership(decisionType),
    sourceId: membership(sourceId),
    language: membership(language),
    sort: { type: "values", values: ["newest"] },
    excerpt: { type: "values", values: ["long"] },
    strict: { type: "values", values: [true] },
    alternatives: {
      type: "cardinality",
      one: [{ term: PHRASINGS[0], alternatives: ["odškodnění"] }],
      max: [...PHRASINGS, "smlouva"].map((term) => ({
        term,
        alternatives: [`${term}í`],
      })),
    },
  },
  run: async (input, caseLawDb) =>
    outcomeOfHandler(
      await searchDecisionsHandler({
        body: v.parse(searchDecisionsBodySchema, input),
        caseLawDb,
        observer: "unobserved",
        signal: undefined,
      }),
    ),
};

const browseCalendarSurface: RequestSurface<
  v.InferInput<typeof readBrowseCalendarQuerySchema>
> = {
  id: "GET /v1/case/browse/calendar",
  budgetId: "request.caseLaw.browseCalendar",
  schema: readBrowseCalendarQuerySchema,
  base: { country: REQUEST_WORK_HOME, court: court.hit },
  // A month is read within its year; alone it is refused.
  companions: (key) => (key === "month" ? { year: "2020" } : {}),
  dimensions: {
    country: { type: "values", values: [REQUEST_WORK_HOME] },
    court: membership(court),
    // The servable decisions' year, and the rejected populations' year.
    year: { type: "values", values: ["2020", "2025"] },
    month: { type: "values", values: ["6"] },
  },
  run: async (input, caseLawDb) =>
    outcomeOfHandler(
      await readBrowseCalendarHandler(
        v.parse(readBrowseCalendarQuerySchema, input),
        caseLawDb,
      ),
    ),
};

const browseCourtsSurface: RequestSurface<
  v.InferInput<typeof listBrowseCourtsQuerySchema>
> = {
  id: "GET /v1/case/browse/courts",
  budgetId: "request.caseLaw.browseCourts",
  schema: listBrowseCourtsQuerySchema,
  base: { country: REQUEST_WORK_HOME },
  dimensions: {
    country: { type: "values", values: [REQUEST_WORK_HOME] },
  },
  run: async (input, caseLawDb) =>
    outcomeOfHandler(
      await listBrowseCourtsHandler(
        v.parse(listBrowseCourtsQuerySchema, input),
        caseLawDb,
      ),
    ),
};

const latestDecisionsSurface: RequestSurface<
  v.InferInput<typeof listLatestDecisionsQuerySchema>
> = {
  id: "GET /v1/case/decisions/latest",
  budgetId: "request.caseLaw.latestDecisions",
  schema: listLatestDecisionsQuerySchema,
  base: { country: REQUEST_WORK_HOME },
  dimensions: {
    country: { type: "values", values: [REQUEST_WORK_HOME] },
    readingLanguages: { type: "values", values: ["sk,cs"] },
  },
  run: async (input, caseLawDb) =>
    outcomeOfHandler(
      await listLatestDecisionsHandler(
        v.parse(listLatestDecisionsQuerySchema, input),
        caseLawDb,
      ),
    ),
};

/**
 * What a search's description varies by: the search's own query and
 * filters, without what places or draws a page.
 */
const {
  facets: _searchFacets,
  termDecisionCounts: _termDecisionCounts,
  limit: _limit,
  cursor: _cursor,
  offset: _offset,
  excerpt: _excerpt,
  ...searchDescriptionDimensions
} = searchDecisionsSurface.dimensions;

const searchDecisionFacetsSurface: RequestSurface<
  v.InferInput<typeof searchDecisionFacetsBodySchema>
> = {
  id: "POST /v1/case/decisions/search/facets",
  budgetId: "request.caseLaw.searchDecisionFacets",
  schema: searchDecisionFacetsBodySchema,
  base: {
    country: REQUEST_WORK_HOME,
    query: PHRASINGS[0],
    facets: [...DEFAULT_CASE_LAW_SEARCH_FACETS],
  },
  dimensions: {
    ...searchDescriptionDimensions,
    // A held language only. A language held elsewhere or nowhere is refused
    // by the filter scope read before either route answers, and that read's
    // cost is measured (and allowed) on `POST /v1/case/decisions/search`.
    language: { type: "values", values: [language.hit] },
    // The total alone, one facet, and every facet with the court/year matrix.
    facets: {
      type: "values",
      values: [[], ["court"], [...CASE_LAW_SEARCH_FACET_NAMES]],
    },
  },
  run: async (input, caseLawDb) =>
    outcomeOfDescription(
      await searchDecisionsHandler({
        body: {
          ...v.parse(searchDecisionFacetsBodySchema, input),
          describeOnly: true,
        },
        caseLawDb,
        observer: "unobserved",
        signal: undefined,
      }),
    ),
};

export const REQUEST_SURFACES = [
  searchCaseLawToolSurface,
  previewCaseLawToolSurface,
  listDecisionsSurface,
  searchDecisionsSurface,
  browseCalendarSurface,
  browseCourtsSurface,
  latestDecisionsSurface,
  searchDecisionFacetsSurface,
] as const;

export const measuredRequests = (): MeasuredRequest[] => [
  ...surfaceRequests(searchCaseLawToolSurface),
  ...surfaceRequests(previewCaseLawToolSurface),
  ...surfaceRequests(listDecisionsSurface),
  ...surfaceRequests(searchDecisionsSurface),
  ...surfaceRequests(browseCalendarSurface),
  ...surfaceRequests(browseCourtsSurface),
  ...surfaceRequests(latestDecisionsSurface),
  ...surfaceRequests(searchDecisionFacetsSurface),
];
