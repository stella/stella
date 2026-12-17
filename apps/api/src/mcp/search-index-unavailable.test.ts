import type { CallToolResult } from "@modelcontextprotocol/server";
import { panic, Result, UnhandledException } from "better-result";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";

import {
  SEARCH_PAGE_REACH,
  SEARCH_PAGINATION_COMPLETE,
  SEARCH_PAGINATION_TRUNCATED_TIME_BUDGET,
  SEARCH_TOTAL_NOT_COUNTED,
} from "@stll/api-contract/search";
import { createTestState } from "@stll/test-state";

import { PUBLIC_READ_STATEMENT_TIMEOUT_MS } from "@/api/db/shared-pool-timeouts";
import { env } from "@/api/env";
import { searchCorpusIndexDecisions } from "@/api/handlers/case-law/decisions/search";
import { searchLegislationHandler } from "@/api/handlers/legislation/search";
import { HttpStatusResponse } from "@/api/http/status";
import { grantThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import { toSafeId } from "@/api/lib/branded-types";
import { caseLawPublicReadDb } from "@/api/lib/case-law-public-read-db";
import { abortTransaction } from "@/api/lib/db/transaction-abort";
import { ActionAdmissionError } from "@/api/lib/errors/action-admission-error";
import { DatabaseError, HandlerError } from "@/api/lib/errors/tagged-errors";
import type { CorpusFamily } from "@/api/lib/legal-search/corpus-generation-contract";
import { CorpusServingGenerationAbsentError } from "@/api/lib/legal-search/corpus-index-generation-store";
import {
  NATIVE_SCAN_TRANSPORT,
  readCorpusIndexSearchPage,
} from "@/api/lib/legal-search/corpus-index-pagination";
import { corpusSearchGroupToken } from "@/api/lib/legal-search/corpus-search-cursor";
import { RELEVANCE_ORDER } from "@/api/lib/legal-search/corpus-search-order";
import { PublicLawStatementError } from "@/api/lib/legal-search/public-law-statement-error";
import {
  PUBLIC_READ_TIMEOUT_HINT,
  publicReadTimeoutResponse,
} from "@/api/lib/legal-search/public-read-timeout";
import {
  getPublicReadSignal,
  getPublicReadStatementTimeoutMs,
  runWithPublicReadStatementTimeout,
} from "@/api/lib/legal-search/public-read-timeout-context";
import {
  isSearchIndexUnavailable,
  SEARCH_INDEX_UNAVAILABLE_HINT,
  SEARCH_INDEX_UNAVAILABLE_MESSAGE,
  searchIndexUnavailableError,
} from "@/api/lib/legal-search/search-index-unavailable";
import type { LegislationReadDb } from "@/api/lib/legislation-public-read-db";
import {
  remainingRequestBudgetMs,
  requestBudgetExpiry,
  runWithinRequestLatencyBudget,
} from "@/api/lib/load/request-latency-budget";
import { failureSink } from "@/api/lib/observability/failure";
import {
  flushFailureObservations,
  resetFailureObservationsForTesting,
} from "@/api/lib/observability/failure-shadow";
import { RELEASE_SCRIPT } from "@/api/lib/rate-limit/concurrency-lease";
import { withMcpPublicReadAdmission } from "@/api/lib/rate-limit/mcp-public-read-admission";
import { mapHandlerResult } from "@/api/mcp/capability-tools";
import { createCompatCorpusContinuation } from "@/api/mcp/compat-corpus";
import type { McpMode } from "@/api/mcp/constants";
import { MCP_ERROR_CODES } from "@/api/mcp/error-codes";
import { createLegislationContinuation } from "@/api/mcp/legislation-tools";
import {
  combinedSearchSlotWait,
  CONTINUABLE_PUBLIC_READ_TOOLS,
  PUBLIC_READ_RESPONSE_DEADLINE_MS,
  runAfterSlotWait,
} from "@/api/mcp/public-read-continuation";
import {
  LAW_MCP_TOOL_DISPOSITION,
  MCP_PUBLIC_CORPUS_CLASS,
} from "@/api/mcp/static-tool-definitions";
import { createCaseLawContinuation } from "@/api/mcp/stella-tools";
import type { McpToolResponse } from "@/api/mcp/tool-types";
import { isMcpEgressPlan } from "@/api/mcp/tool-types";
import {
  internalFailureResult,
  MCP_INTERNAL_ERROR_HINT,
  serializeToolResult,
} from "@/api/mcp/tool-utils";
import {
  handleMcpToolCall,
  type McpCallToolName,
  type McpToolCall,
} from "@/api/mcp/tools";
import type { AuthorizedMcpRequestContext } from "@/api/mcp/write-tool-authority";
import { directAnnotationTarget } from "@/api/tests/helpers/annotation-target";
import { authorizedMcpContextForTest } from "@/api/tests/helpers/authorized-mcp-context";
import { createFakeContinuationStore } from "@/api/tests/helpers/fake-continuation-store";
import {
  createFakePublicReadSlots,
  createManualTiming,
} from "@/api/tests/helpers/fake-public-read-slots";
import { uncheckedMcpToolName } from "@/api/tests/helpers/mcp-tool-args";
import {
  installRecordingAnalytics,
  installRecordingLogger,
} from "@/api/tests/helpers/recording-telemetry";
import { createTestFetch } from "@/api/tests/helpers/test-fetch";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { createScopedDbMock } from "@/api/tests/scoped-db-mock";

const testState = createTestState({ file: import.meta.path, config: env });

const TIMEOUT_FIXTURE_SINK = failureSink({
  event: "mcp.search_index_unavailable_test.timeout",
  expected: [],
});

const MCP_SEARCH_INDEX_UNAVAILABLE_EVENT = "mcp.search_index_unavailable";
const ORIGIN_INDEX_UNAVAILABLE_EVENT = "legal_search.index_unavailable";

const testFetchState = createTestFetch();

/**
 * A search whose index cannot be reached answers every agent the same way:
 * `search_index_unavailable`, the cause in the message, a retry in the hint,
 * `retryable: true`. Never the opaque `internal_error`, which tells an agent
 * the server broke and that resending will not help.
 *
 * The seams below run the real client and the real scan against an engine
 * that refuses the connection, so the refusal travels the path it travels in
 * production: client, scan, tool handler, dispatch boundary.
 */

const WORKSPACE_ID = "00000000-0000-4000-8000-0000000a0001";

const EXPECTED_ENVELOPE = {
  error: {
    code: "search_index_unavailable",
    message: SEARCH_INDEX_UNAVAILABLE_MESSAGE,
    hint: SEARCH_INDEX_UNAVAILABLE_HINT,
    retryable: true,
  },
};

const originalFetch = globalThis.fetch;

const slowEngineAnswers: PromiseWithResolvers<Response>[] = [];

beforeEach(() => {
  // The index is gone: every request to it is refused before an answer.
  testFetchState.set(
    Object.assign(
      async () =>
        await Promise.reject(
          Object.assign(new Error("Unable to connect"), {
            code: "ConnectionRefused",
          }),
        ),
      { preconnect: originalFetch.preconnect },
    ),
  );
  testState.setConfig("FEATURE_PUBLIC_LAW", true);
});

afterEach(() => {
  // A continued read outlives its call; it must not hold the read slots of
  // the next test.
  for (const answer of slowEngineAnswers) {
    answer.reject(new Error("The test ended"));
  }
  slowEngineAnswers.length = 0;
  testFetchState.restore();
});

/** A scan against the unreachable index, as both search handlers run one. */
const scanUnreachableIndex = async (): Promise<never> => {
  await readCorpusIndexSearchPage({
    scanTransport: NATIVE_SCAN_TRANSPORT,
    observer: "unobserved",
    cluster: "q09",
    indexId: "legal_corpus_v1_cze",
    query: "text:smlouva",
    limit: 10,
    order: RELEVANCE_ORDER,
    parsedCursor: null,
    snippetFields: ["text"],
    projectionRevisionField: "projection_revision",
    hitSplitFields: null,
    extractId: (hit) =>
      typeof hit["document_id"] === "string" ? hit["document_id"] : null,
    extractSnippet: () => null,
    unseenScoreUpperBound: () => 0,
    rankCandidates: async (candidates) =>
      await Promise.resolve({
        context: null,
        groups: candidates.map((candidate) =>
          corpusSearchGroupToken(candidate.id),
        ),
        ranked: [],
        revisionById: new Map(),
      }),
  });
  throw new Error("the scan succeeded against an unreachable index");
};

/**
 * A context with continuations of its own. The default continuation is one
 * per process and joins a call to a run with the same caller and arguments,
 * so a run one test leaves behind would answer the next test's call.
 */
const createContext = (): AuthorizedMcpRequestContext => {
  const { safeDb, scopedDb } = createScopedDbMock({
    query: {
      organizationSettings: {
        findFirst: async () => await Promise.resolve(undefined),
      },
    },
  });
  return authorizedMcpContextForTest({
    accessibleWorkspaceIds: [toSafeId<"workspace">(WORKSPACE_ID)],
    accessibleWorkspaceIdSet: new Set([WORKSPACE_ID]),
    accessibleWorkspaceStatusById: new Map([[WORKSPACE_ID, "active"]]),
    accessibleWorkspaces: [],
    grantedScopes: ["stella:read", "stella:search", "stella:knowledge_write"],
    memberRole: "owner",
    organizationId: toSafeId<"organization">("org_1"),
    recordAuditEvent: asTestRaw(async () => await Promise.resolve(undefined)),
    safeDb,
    scopedDb,
    thirdPartyOutboundPermit: grantThirdPartyOutboundPermit(),
    testDependencies: {
      getSearchReader: asTestRaw(() => ({
        search: async () =>
          await Promise.resolve({ hits: [], nextCursor: null }),
        searchContent: async () =>
          await Promise.resolve({ hits: [], totalCount: 0 }),
      })),
      readCaseLawCourtNames: async () => await Promise.resolve([]),
      searchDecisionsHandler: asTestRaw(scanUnreachableIndex),
      searchLegislationHandler: asTestRaw(scanUnreachableIndex),
      compatCorpusContinuation: createCompatCorpusContinuation({
        store: createFakeContinuationStore().store,
      }),
      caseLawSearchContinuation: createCaseLawContinuation({
        store: createFakeContinuationStore().store,
      }),
      legislationSearchContinuation: createLegislationContinuation({
        store: createFakeContinuationStore().store,
      }),
    },
    userId: toSafeId<"user">("user_1"),
    userEmail: "standard@example.test",
  });
};

const payloadOf = (result: { content: readonly unknown[] }): unknown => {
  const first = result.content.at(0);
  if (
    typeof first !== "object" ||
    first === null ||
    !("text" in first) ||
    typeof first.text !== "string"
  ) {
    throw new Error("Expected a text MCP response");
  }
  return JSON.parse(first.text);
};

const serialized = (response: McpToolResponse) => {
  if (isMcpEgressPlan(response)) {
    throw new Error("expected a CallToolResult, got an egress plan");
  }
  return serializeToolResult(response);
};

/**
 * Every MCP tool that queries the public-law search index, keyed by the
 * source file that reaches it through a search seam. The census below fails
 * when a file starts reaching the index without a row here, so a new search
 * tool cannot land without proving its answer to an unreachable index.
 */
type IndexBackedTool = {
  file: string;
  toolName: string;
  mode: McpMode;
  /** What the surface answers when its latency budget cuts the read. */
  deadline: DeadlineAnswer;
  /** The tool's call in its mode, with a context and query the case picks. */
  call: (
    context: McpToolCall["context"],
    query?: string,
  ) => ReturnType<typeof handleMcpToolCall>;
};

/**
 * What a read its latency budget cut answers, per kind, and how its call is
 * logged. A cut corpus read is never a finished result: every kind but the
 * explicit timeout logs `still_running`, never `ok`.
 */
const DEADLINE_ANSWERS = {
  /** A page without the corpus hits yet, whose cursor reads it again. */
  "cut-page": {
    isError: false,
    payload: {
      paginationOutcome: SEARCH_PAGINATION_TRUNCATED_TIME_BUDGET,
      nextCursor: expect.any(String),
    },
    outcome: "still_running",
  },
  /** A continuation the caller polls. */
  running: {
    isError: false,
    payload: { status: "running" },
    outcome: "still_running",
  },
  /** A surface with no continuation: a retryable timeout. */
  timeout: {
    isError: true,
    payload: { error: { code: "public_read_timeout", retryable: true } },
    outcome: "tool_error",
  },
} as const;
type DeadlineAnswer = keyof typeof DEADLINE_ANSWERS;

/** A row whose arguments are typed by the tool it names. */
const indexBacked = <
  const TName extends McpCallToolName,
  const TArgs extends object,
>(row: {
  file: string;
  toolName: TName;
  mode: McpMode;
  deadline: DeadlineAnswer;
  args: (query: string) => McpToolCall<TName, TArgs>["args"];
}): IndexBackedTool => ({
  file: row.file,
  toolName: row.toolName,
  mode: row.mode,
  deadline: row.deadline,
  call: async (context, query = "smlouva") =>
    await handleMcpToolCall<TName, TArgs>({
      args: row.args(query),
      context,
      mode: row.mode,
      toolName: row.toolName,
    }),
});

const INDEX_BACKED_TOOLS: readonly IndexBackedTool[] = [
  indexBacked({
    file: "stella-tools.ts",
    toolName: "search_case_law",
    mode: "default",
    deadline: "running",
    args: (query) => ({ country: "CZE", queries: [query] }),
  }),
  indexBacked({
    file: "legislation-tools.ts",
    toolName: "search_legislation",
    mode: "default",
    deadline: "running",
    args: (query) => ({ country: "CZE", query }),
  }),
  indexBacked({
    file: "compat-corpus.ts",
    toolName: "search",
    mode: "default",
    deadline: "cut-page",
    args: (query) => ({ query }),
  }),
  indexBacked({
    file: "compat-corpus.ts",
    toolName: "search",
    mode: "law",
    deadline: "cut-page",
    args: (query) => ({ query }),
  }),
];

/** The seams that put a tool on the search index. */
const INDEX_SEAMS = [
  "defaultSearchDecisionsHandler",
  "defaultSearchLegislationHandler",
] as const;

/** Where the seams are defined rather than used. */
const SEAM_OWNER = "public-law-handlers.ts";

/**
 * The response deadline for a read whose handler answers at once. The call
 * must end on the handler's answer, never on this deadline: a deadline the
 * runner's scheduling can outlast turns the answer into a continuation.
 */
const ANSWERED_READ_DEADLINE_MS = 10_000;

describe("search_index_unavailable", () => {
  test("is one of the closed envelope codes", () => {
    expect(MCP_ERROR_CODES).toContain("search_index_unavailable");
  });

  test("search_case_law with an unreachable index returns the typed, retryable envelope", async () => {
    const result = await handleMcpToolCall({
      args: { country: "CZE", queries: ["smlouva"] },
      context: createContext(),
      mode: "default",
      toolName: "search_case_law",
    });

    expect(result.isError).toBe(true);
    expect(payloadOf(result)).toEqual(EXPECTED_ENVELOPE);
  });

  for (const tool of INDEX_BACKED_TOOLS) {
    test(`${tool.toolName} (${tool.mode}) maps an unreachable index`, async () => {
      const result = await tool.call(createContext());

      expect(result.isError).toBe(true);
      expect(payloadOf(result)).toEqual(EXPECTED_ENVELOPE);
    });
  }

  test("a surface answers a cut read with a continuation exactly when it is continuable", () => {
    expect(
      INDEX_BACKED_TOOLS.map(({ toolName, mode, deadline }) => ({
        surface: `${toolName} (${mode})`,
        running: deadline === "running",
      })),
    ).toEqual(
      INDEX_BACKED_TOOLS.map(({ toolName, mode }) => ({
        surface: `${toolName} (${mode})`,
        running: CONTINUABLE_PUBLIC_READ_TOOLS.has(toolName),
      })),
    );
  });

  describe("with no serving generation", () => {
    const absent = (family: CorpusFamily) =>
      Result.err(
        new CorpusServingGenerationAbsentError({
          message: `No serving corpus generation: ${family}`,
          family,
        }),
      );
    /** The generation read refuses before any engine request is made. */
    const requested: string[] = [];
    /** How many times a search handler answered, each with one 503 body. */
    const handlerCalls = { count: 0 };
    const contextWithoutServingGeneration = (): AuthorizedMcpRequestContext => {
      requested.length = 0;
      handlerCalls.count = 0;
      testFetchState.set(
        Object.assign(
          async (input: string | URL | Request) => {
            requested.push(
              input instanceof Request ? input.url : String(input),
            );
            return await Promise.resolve(Response.json({}, { status: 500 }));
          },
          { preconnect: originalFetch.preconnect },
        ),
      );
      const context = createContext();
      return {
        ...context,
        testDependencies: {
          ...context.testDependencies,
          searchDecisionsHandler: async ({ body, caseLawDb, observer }) => {
            handlerCalls.count += 1;
            return await searchCorpusIndexDecisions({
              body,
              caseLawDb,
              observer,
              dependencies: {
                readServingTarget: async () =>
                  await Promise.resolve(absent("case_law")),
              },
            });
          },
          searchLegislationHandler: async (body, _legislationDb, observer) => {
            handlerCalls.count += 1;
            return await searchLegislationHandler(
              body,
              asTestRaw<LegislationReadDb>(
                async (run: (tx: unknown) => Promise<unknown>) =>
                  await run(null),
              ),
              observer,
              {
                provider: "corpus-index",
                loadSearchConfigs: async () => await Promise.resolve([]),
                readServingGeneration: async (_tx, family) =>
                  await Promise.resolve(absent(family)),
              },
            );
          },
        },
      };
    };

    test("both search handlers return the REST body of the thrown refusal", async () => {
      const { testDependencies } = contextWithoutServingGeneration();
      const searchDecisions = testDependencies?.searchDecisionsHandler;
      const searchLegislation = testDependencies?.searchLegislationHandler;
      if (searchDecisions === undefined || searchLegislation === undefined) {
        throw new Error("expected both search seams");
      }
      const thrown = searchIndexUnavailableError(new Error("absent"));
      const outcomes = [
        await searchDecisions({
          body: { query: "smlouva", country: "CZE", limit: 1 },
          caseLawDb: Object.assign(
            async () => panic("An absent generation must not read decisions"),
            caseLawPublicReadDb,
          ),
          observer: "unobserved",
        }),
        await searchLegislation(
          { query: "smlouva", jurisdiction: "CZE", limit: 1 },
          asTestRaw<LegislationReadDb>(async () =>
            panic("The seam supplies its own generation read"),
          ),
          "unobserved",
        ),
      ];

      expect(requested).toEqual([]);
      for (const outcome of outcomes) {
        expect(outcome).toBeInstanceOf(HttpStatusResponse);
        expect(outcome).toMatchObject({
          code: thrown.status,
          response: {
            code: thrown.code,
            message: thrown.message,
            hint: thrown.hint,
            retryable: thrown.retryable,
          },
        });
        expect(isSearchIndexUnavailable(outcome)).toBe(true);
      }
    });

    for (const tool of INDEX_BACKED_TOOLS) {
      test(`${tool.toolName} (${tool.mode}) returns the typed, retryable envelope`, async () => {
        const result = await tool.call(contextWithoutServingGeneration());

        expect(requested).toEqual([]);
        expect(result.isError).toBe(true);
        expect(payloadOf(result)).toEqual(EXPECTED_ENVELOPE);
      });

      test(`${tool.toolName} (${tool.mode}) observes the outage once, at its origin`, async () => {
        const logs = installRecordingLogger();
        try {
          await tool.call(contextWithoutServingGeneration());

          const sinks = logs.records.map(({ message }) => message);
          expect(sinks).not.toContain(MCP_SEARCH_INDEX_UNAVAILABLE_EVENT);
          expect(handlerCalls.count).toBeGreaterThan(0);
          expect(
            sinks.filter((sink) => sink === ORIGIN_INDEX_UNAVAILABLE_EVENT),
          ).toHaveLength(handlerCalls.count);
        } finally {
          logs.restore();
        }
      });
    }
  });

  for (const tool of INDEX_BACKED_TOOLS) {
    test(`${tool.toolName} (${tool.mode}) observes a thrown refusal at the MCP boundary`, async () => {
      const logs = installRecordingLogger();
      try {
        await tool.call(createContext());

        expect(
          logs.records.filter(
            ({ message }) => message === MCP_SEARCH_INDEX_UNAVAILABLE_EVENT,
          ),
        ).toHaveLength(1);
      } finally {
        logs.restore();
      }
    });
  }

  test("every MCP source that reaches the search index is in the table", () => {
    const directory = new URL(".", import.meta.url);
    const reaching = readdirSync(directory)
      .filter(
        (file) =>
          file.endsWith(".ts") &&
          !file.endsWith(".test.ts") &&
          file !== SEAM_OWNER,
      )
      .filter((file) => {
        const source = readFileSync(new URL(file, directory), "utf-8");
        return INDEX_SEAMS.some((seam) => source.includes(seam));
      })
      .toSorted();

    expect(reaching).toEqual(
      [...new Set(INDEX_BACKED_TOOLS.map(({ file }) => file))].toSorted(),
    );
  });

  test("a capability's 503 body with the code maps to the envelope, observed only at its origin", () => {
    const refusal = searchIndexUnavailableError(new Error("refused"));
    const logs = installRecordingLogger();
    try {
      const response = mapHandlerResult({
        id: "legislation.search",
        result: new HttpStatusResponse(503, {
          code: refusal.code,
          message: refusal.message,
          hint: refusal.hint,
          retryable: refusal.retryable,
        }),
      });

      expect(payloadOf(serialized(response))).toEqual(EXPECTED_ENVELOPE);
      expect(
        logs.records.filter(
          ({ message }) => message === MCP_SEARCH_INDEX_UNAVAILABLE_EVENT,
        ),
      ).toEqual([]);
    } finally {
      logs.restore();
    }
  });

  test("a failed Result carrying the refusal maps to the envelope", () => {
    const response = internalFailureResult(
      new UnhandledException({
        cause: searchIndexUnavailableError(new Error("refused")),
      }),
      "mcp.response.failure",
    );

    expect(payloadOf(serialized(response))).toEqual(EXPECTED_ENVELOPE);
  });

  test("a genuine server failure stays internal_error", () => {
    for (const error of [
      new Error("undefined is not a function"),
      new HandlerError({
        status: 503,
        code: "internal_error",
        message: "Search is temporarily unavailable",
      }),
    ]) {
      const payload = payloadOf(
        serialized(internalFailureResult(error, "mcp.payload.error")),
      );
      expect(payload).toEqual({
        error: {
          code: "internal_error",
          message: "Tool execution failed",
          hint: MCP_INTERNAL_ERROR_HINT,
        },
      });
    }
  });
});

/**
 * An engine that is up but has not answered by the deadline: a cold search,
 * not an outage. Like a real transport it gives up when the request's signal
 * aborts, so only a deadline ends the wait.
 */
const installSlowEngine = (): void => {
  slowEngineAnswers.length = 0;
  testFetchState.set(
    Object.assign(
      async (
        _input: Parameters<typeof fetch>[0],
        init?: Parameters<typeof fetch>[1],
      ): Promise<Response> => {
        const signal =
          init?.signal ?? panic("Search requires a timeout signal");
        const answer = Promise.withResolvers<Response>();
        slowEngineAnswers.push(answer);
        signal.addEventListener(
          "abort",
          () => {
            answer.reject(signal.reason);
          },
          { once: true },
        );
        return await answer.promise;
      },
      { preconnect: originalFetch.preconnect },
    ),
  );
};

/** A tool call inside the latency scope the MCP server opens for it. */
const callWithinBudget = async (
  tool: IndexBackedTool,
  budgetMs: number,
  query?: string,
) =>
  await runWithinRequestLatencyBudget(
    { label: tool.toolName, budgetMs },
    async () => await tool.call(createContext(), query),
  );

describe("a search the tool's latency budget ends is a timeout", () => {
  for (const tool of INDEX_BACKED_TOOLS) {
    test(`${tool.toolName} (${tool.mode}) answers public_read_timeout for a slow index`, async () => {
      installSlowEngine();

      // A query of its own: this engine never answers, and a later test must
      // not join the search it leaves behind.
      const logs = installRecordingLogger();
      const { result, outcomes } = await (async () => {
        try {
          const answered = await callWithinBudget(tool, 50, "slow engine");
          return {
            result: answered,
            // What the call's own record says it ended as.
            outcomes: logs.records
              .filter(({ message }) => message === "mcp.tool_call.completed")
              .map(({ attributes }) => attributes?.["outcome"]),
          };
        } finally {
          logs.restore();
        }
      })();
      // The surface's own row says what it answers; "ask again" is never
      // logged as a result.
      const expected = DEADLINE_ANSWERS[tool.deadline];
      expect(result.isError === true).toBe(expected.isError);
      expect(payloadOf(result)).toMatchObject(expected.payload);
      expect(outcomes).toEqual([expected.outcome]);
    });

    test(`${tool.toolName} (${tool.mode}) still answers search_index_unavailable for a refused connection within budget`, async () => {
      // The file's engine refuses every connection.
      const result = await callWithinBudget(tool, 8000);

      expect(result.isError).toBe(true);
      expect(payloadOf(result)).toEqual(EXPECTED_ENVELOPE);
    });
  }

  for (const tool of INDEX_BACKED_TOOLS) {
    test(`${tool.toolName} (${tool.mode}) maps a returned timeout envelope to a retryable timeout`, async () => {
      const base = createContext();
      const context = {
        ...base,
        testDependencies: {
          ...base.testDependencies,
          publicReadResponseDeadlineMs: ANSWERED_READ_DEADLINE_MS,
        },
      };
      const timedOut = async () =>
        await Promise.resolve(
          publicReadTimeoutResponse({
            sink: TIMEOUT_FIXTURE_SINK,
            cause: new Error("Fixture public read timeout"),
          }),
        );
      const result = await tool.call({
        ...context,
        testDependencies: {
          ...context.testDependencies,
          searchDecisionsHandler: asTestRaw(timedOut),
          searchLegislationHandler: asTestRaw(timedOut),
        },
      });

      expect(result.isError).toBe(true);
      // A continued read and search_case_law answer their own timeouts with
      // a hint of their own: the one repeat, then the narrowing.
      expect(payloadOf(result)).toMatchObject({
        error:
          tool.toolName === "search_case_law" ||
          CONTINUABLE_PUBLIC_READ_TOOLS.has(tool.toolName)
            ? { code: "public_read_timeout", retryable: true }
            : {
                code: "public_read_timeout",
                hint: PUBLIC_READ_TIMEOUT_HINT,
                retryable: true,
              },
      });
    });
  }

  test("an expired budget wins over the refusal that carries it", () => {
    const outcome = runWithinRequestLatencyBudget(
      { label: "search_legislation", budgetMs: 0 },
      () =>
        internalFailureResult(
          new UnhandledException({
            cause: searchIndexUnavailableError(
              requestBudgetExpiry(
                new DOMException("The operation timed out.", "TimeoutError"),
                {
                  clampedTimeout: true,
                },
              ),
            ),
          }),
          "mcp.response.failure",
        ),
    );

    expect(payloadOf(serialized(outcome))).toMatchObject({
      error: { code: "public_read_timeout", retryable: true },
    });
  });
});

describe("public corpus statement budgets", () => {
  test("a scoped annotation cancellation keeps its own error inside a public-read budget", async () => {
    const context = createContext();
    let reached = false;
    const result = await handleMcpToolCall({
      toolName: "list_reader_annotations",
      args: { target_type: "decision", target_id: WORKSPACE_ID },
      context: {
        ...context,
        safeDb: async () => {
          reached = true;
          expect(getPublicReadStatementTimeoutMs()).toBe(
            PUBLIC_READ_STATEMENT_TIMEOUT_MS.browse,
          );
          return Result.err(
            new UnhandledException({
              cause: new DatabaseError({
                message: "Workspace statement failed",
                cause: Object.assign(
                  new Error("workspace statement cancelled"),
                  {
                    code: "57014",
                  },
                ),
              }),
            }),
          );
        },
        testDependencies: {
          ...context.testDependencies,
          resolveAnnotationTarget: async (target) => ({
            status: "available",
            ...directAnnotationTarget(target),
            readBlocks: async () => ({ type: "no-blocks" }),
            readTextPieces: async () => ({ type: "pieces", pieces: [] }),
            resolveHeldAnchors: async () => new Map(),
          }),
        },
      },
    });
    expect(reached).toBe(true);
    expect(result.isError).toBe(true);
    expect(payloadOf(result)).toMatchObject({
      error: { code: "internal_error" },
    });
  });

  test("a denied corpus call does not enter admission", async () => {
    let admissions = 0;
    const result = await handleMcpToolCall({
      toolName: "create_reader_annotation",
      args: {
        target_type: "decision",
        target_id: "00000000-0000-4000-8000-0000000a00d1",
        mark: { kind: "highlight" },
        passages: [{ anchor: "p-reasons-1", quote: "smlouva" }],
      },
      context: { ...createContext(), memberRole: "external" },
      dependencies: {
        admitPublicRead: async () => {
          admissions += 1;
          return Result.err(
            new ActionAdmissionError({
              reason: "busy",
              message: "Concurrent reads in progress",
              retryAfterMs: 1250,
            }),
          );
        },
        dispatchGatewayToolCall: async () => null,
      },
    });
    expect(payloadOf(result)).toMatchObject({
      error: { code: "permission_denied" },
    });
    expect(admissions).toBe(0);
  });

  test("every corpus disposition runs at dispatch under its class budget", async () => {
    const corpusTools = Object.entries(LAW_MCP_TOOL_DISPOSITION)
      .filter(([, disposition]) => disposition === "corpus")
      .map(([name]) => name)
      .toSorted();
    const classes = new Map(Object.entries(MCP_PUBLIC_CORPUS_CLASS));
    expect(corpusTools.filter((name) => !classes.has(name))).toEqual([]);
    expect(classes.has("search_boe_legislation")).toBe(false);
    const exercised: string[] = [];
    const admitted: string[] = [];
    // Compatibility search leases its corpus and matter reads within the tool.
    const leasesAtDispatch = (name: string) =>
      name !== "search" && !CONTINUABLE_PUBLIC_READ_TOOLS.has(name);
    const success = {
      content: [{ type: "text", text: "read complete" }],
    } satisfies CallToolResult;
    for (const [toolName, corpusClass] of classes) {
      const result = await handleMcpToolCall({
        toolName: uncheckedMcpToolName(
          toolName,
          "sends {} to each corpus tool, so dispatch admits it under its class budget whatever its input",
        ),
        args: {},
        context: {
          ...createContext(),
          request: new Request("https://example.test/mcp"),
        },
        dependencies: {
          admitPublicRead: async ({ run }) => {
            admitted.push(toolName);
            return Result.ok({
              status: "leased",
              value: await run(new AbortController().signal),
            });
          },
          dispatchGatewayToolCall: async () => {
            exercised.push(toolName);
            if (leasesAtDispatch(toolName)) {
              expect(admitted.at(-1)).toBe(toolName);
            }
            expect(getPublicReadSignal()).toBeDefined();
            expect(getPublicReadStatementTimeoutMs()).toBe(
              PUBLIC_READ_STATEMENT_TIMEOUT_MS[corpusClass],
            );
            await Promise.resolve();
            expect(getPublicReadStatementTimeoutMs()).toBe(
              PUBLIC_READ_STATEMENT_TIMEOUT_MS[corpusClass],
            );
            return { type: "external_mcp", result: success };
          },
        },
      });
      expect(result, toolName).toEqual(success);
      expect(getPublicReadStatementTimeoutMs()).toBeUndefined();
    }
    expect(exercised.toSorted()).toEqual([...classes.keys()].toSorted());
    expect(admitted.toSorted()).toEqual(
      exercised.filter(leasesAtDispatch).toSorted(),
    );
  });

  test("upstream-only dispatch does not acquire a public-read budget", async () => {
    let reached = false;
    await handleMcpToolCall({
      toolName: "search_boe_legislation",
      args: {},
      context: createContext(),
      dependencies: {
        admitPublicRead: async () => {
          throw new Error("Upstream-only tool acquired a corpus slot");
        },
        dispatchGatewayToolCall: async () => {
          reached = true;
          expect(getPublicReadStatementTimeoutMs()).toBeUndefined();
          return null;
        },
      },
    });
    expect(reached).toBe(true);
  });

  test("busy public reads return retry advice without dispatching", async () => {
    let dispatched = false;
    const result = await handleMcpToolCall({
      toolName: "read_statute",
      args: { eli: "eli/cz/sb/2006/262" },
      context: createContext(),
      dependencies: {
        admitPublicRead: async () =>
          Result.err(
            new ActionAdmissionError({
              reason: "busy",
              message: "Concurrent reads in progress",
              retryAfterMs: 1250,
            }),
          ),
        dispatchGatewayToolCall: async () => {
          dispatched = true;
          return null;
        },
      },
    });
    expect(dispatched).toBe(false);
    expect(result.isError).toBe(true);
    expect(payloadOf(result)).toMatchObject({
      error: {
        code: "action_concurrency_busy",
        retryable: true,
        retryAfterMs: 1250,
        hint: "Wait for active work to finish, then retry this call.",
      },
    });
  });

  test("degraded public-read admission preserves success and its statement budget", async () => {
    const analytics = installRecordingAnalytics();
    const logs = installRecordingLogger();
    const success = {
      content: [{ type: "text", text: "read complete" }],
    } satisfies CallToolResult;
    try {
      const result = await handleMcpToolCall({
        toolName: "read_statute",
        args: { eli: "eli/cz/sb/2006/262" },
        context: createContext(),
        dependencies: {
          admitPublicRead: async (options) =>
            await withMcpPublicReadAdmission({
              ...options,
              redis: {
                send: async (_command, args) =>
                  args.at(0) === RELEASE_SCRIPT
                    ? 1
                    : await Promise.reject(
                        new TypeError("Coordination unavailable"),
                      ),
              },
            }),
          dispatchGatewayToolCall: async () => {
            expect(getPublicReadStatementTimeoutMs()).toBe(
              PUBLIC_READ_STATEMENT_TIMEOUT_MS.search,
            );
            return { type: "external_mcp", result: success };
          },
        },
      });
      expect(result).toEqual(success);
      expect(
        logs.records.filter(
          ({ message }) => message === "mcp.public_read.admission_degraded",
        ),
      ).toHaveLength(1);
      expect(analytics.exceptions()).toHaveLength(1);
    } finally {
      analytics.restore();
      logs.restore();
    }
  });

  test("ten reads sent together all answer and report their wait", async () => {
    const logs = installRecordingLogger();
    const clock = createManualTiming();
    const slots = createFakePublicReadSlots(clock.timing.now);
    const success = {
      content: [{ type: "text", text: "read complete" }],
    } satisfies CallToolResult;
    let running = 0;
    let mostRunning = 0;
    try {
      const context = createContext();
      const calls = Array.from(
        { length: 10 },
        async () =>
          await handleMcpToolCall({
            toolName: "read_statute",
            args: { eli: "eli/cz/sb/2006/262" },
            context,
            dependencies: {
              admitPublicRead: async (options) =>
                await withMcpPublicReadAdmission({
                  ...options,
                  limit: 4,
                  timing: clock.timing,
                  redis: slots.redis,
                }),
              dispatchGatewayToolCall: async () => {
                running += 1;
                mostRunning = Math.max(mostRunning, running);
                const finished = Promise.withResolvers<undefined>();
                clock.timing.schedule(() => {
                  finished.resolve(undefined);
                }, 300);
                await finished.promise;
                running -= 1;
                return { type: "external_mcp", result: success };
              },
            },
          }),
      );
      await clock.advance(2500);
      expect(await Promise.all(calls)).toEqual(
        Array.from({ length: 10 }, () => success),
      );
      expect(mostRunning).toBe(4);
      const waits = logs.records
        .filter(({ message }) => message === "mcp.tool_call.completed")
        .map(({ attributes }) => attributes?.["slot_wait_ms"]);
      expect(waits).toHaveLength(10);
      expect(waits.filter((waited) => waited === 0)).toHaveLength(4);
      expect(
        waits.filter((waited) => typeof waited === "number" && waited >= 300),
      ).toHaveLength(6);
    } finally {
      logs.restore();
    }
  });

  test.each([
    { spentMs: 0, budgetMs: 2000, waitMs: 1000 },
    { spentMs: 400, budgetMs: 2000, waitMs: 600 },
    { spentMs: 1200, budgetMs: 2000, waitMs: 0 },
    { spentMs: 400, budgetMs: 8000, waitMs: 2500 },
    // A longer budget does not move the answer past the response deadline.
    { spentMs: 4000, budgetMs: 8000, waitMs: 1000 },
    { spentMs: 5500, budgetMs: 8000, waitMs: 0 },
  ])(
    "a wait comes out of the call's own budget: $spentMs of $budgetMs ms spent leaves $waitMs",
    async ({ spentMs, budgetMs, waitMs }) => {
      const now = spyOn(performance, "now").mockReturnValue(10_000);
      const clock = createManualTiming();
      const slots = createFakePublicReadSlots(clock.timing.now);
      const finish = Promise.withResolvers<undefined>();
      try {
        const admission = {
          limit: 1,
          timing: clock.timing,
          redis: slots.redis,
        };
        const context = createContext();
        const holder = withMcpPublicReadAdmission({
          caller: context,
          ...admission,
          run: async () => {
            await finish.promise;
          },
        });
        await clock.advance(0);
        let answered = false;
        const call = runWithinRequestLatencyBudget(
          { label: "read_statute", budgetMs, startedAtMs: 10_000 - spentMs },
          async () =>
            await handleMcpToolCall({
              toolName: "read_statute",
              args: { eli: "eli/cz/sb/2006/262" },
              context,
              dependencies: {
                admitPublicRead: async (options) =>
                  await withMcpPublicReadAdmission({
                    ...options,
                    ...admission,
                  }),
                dispatchGatewayToolCall: async () =>
                  panic("A refused read must not run"),
              },
            }),
        ).then((result) => {
          answered = true;
          return result;
        });
        if (waitMs > 0) {
          await clock.advance(waitMs - 1);
          expect(answered).toBe(false);
        }
        await clock.advance(1);
        expect(answered).toBe(true);
        expect(payloadOf(await call)).toMatchObject({
          error: { code: "action_concurrency_busy", retryable: true },
        });
        finish.resolve(undefined);
        await holder;
      } finally {
        finish.resolve(undefined);
        now.mockRestore();
      }
    },
  );

  test("a read that waited runs under the deadline a continued read answers by", async () => {
    const startedAt = 10_000;
    let requestNow = startedAt;
    const now = spyOn(performance, "now").mockImplementation(() => requestNow);
    const clock = createManualTiming();
    const slots = createFakePublicReadSlots(clock.timing.now);
    const admission = {
      limit: 1,
      timing: clock.timing,
      random: () => 0.5,
      redis: slots.redis,
    };
    const context = createContext();
    const finish = Promise.withResolvers<undefined>();
    const remainingAtWork: (number | undefined)[] = [];
    const read = async () =>
      await runWithinRequestLatencyBudget(
        { label: "read_statute", budgetMs: 8000, startedAtMs: startedAt },
        async () =>
          await handleMcpToolCall({
            toolName: "read_statute",
            args: { eli: "eli/cz/sb/2006/262" },
            context,
            dependencies: {
              admitPublicRead: async (options) =>
                await withMcpPublicReadAdmission({ ...options, ...admission }),
              dispatchGatewayToolCall: async () => {
                remainingAtWork.push(remainingRequestBudgetMs());
                await finish.promise;
                return {
                  type: "external_mcp",
                  result: { content: [{ type: "text", text: "complete" }] },
                };
              },
            },
          }),
      );
    try {
      const unwaited = read();
      await clock.advance(0);
      // A read that did not wait keeps its tool's budget.
      expect(remainingAtWork).toEqual([8000]);
      const waited = read();
      await clock.advance(1000);
      requestNow = startedAt + 1000;
      finish.resolve(undefined);
      await clock.advance(100);
      await Promise.all([unwaited, waited]);
      expect(remainingAtWork).toEqual([
        8000,
        PUBLIC_READ_RESPONSE_DEADLINE_MS - 1000,
      ]);
    } finally {
      finish.resolve(undefined);
      now.mockRestore();
    }
  });

  test("a waited read keeps a tool budget shorter than that deadline", () => {
    const now = spyOn(performance, "now").mockReturnValue(10_000);
    try {
      expect(
        runWithinRequestLatencyBudget(
          { label: "read", budgetMs: 2500, startedAtMs: 10_000 - 2000 },
          () =>
            runAfterSlotWait({ label: "read", waitedMs: 500 }, () =>
              remainingRequestBudgetMs(),
            ),
        ),
      ).toBe(500);
    } finally {
      now.mockRestore();
    }
  });

  test("the matter read of a combined search waits until the response deadline, from the call's start", () => {
    const now = spyOn(performance, "now").mockReturnValue(10_000);
    try {
      expect(
        runWithinRequestLatencyBudget(
          { label: "search", budgetMs: 30_000, startedAtMs: 10_000 - 1500 },
          combinedSearchSlotWait,
        ),
      ).toEqual({
        type: "bounded",
        maxMs: PUBLIC_READ_RESPONSE_DEADLINE_MS - 1500,
      });
    } finally {
      now.mockRestore();
    }
  });

  test("the matter read of a combined search waits as long as a continued read answers in", async () => {
    const logs = installRecordingLogger();
    const now = spyOn(performance, "now").mockReturnValue(10_000);
    const clock = createManualTiming();
    const slots = createFakePublicReadSlots(clock.timing.now);
    const admission = {
      limit: 1,
      timing: clock.timing,
      redis: slots.redis,
    };
    const context = createContext();
    const finish = Promise.withResolvers<undefined>();
    let searched = false;
    const holder = withMcpPublicReadAdmission({
      caller: context,
      ...admission,
      run: async () => {
        await finish.promise;
      },
    });
    try {
      await clock.advance(0);
      let answered = false;
      const call = handleMcpToolCall({
        toolName: "search",
        args: { query: "smlouva" },
        context: {
          ...context,
          testDependencies: {
            ...context.testDependencies,
            admitPublicRead: async (options) =>
              await withMcpPublicReadAdmission({ ...options, ...admission }),
            getSearchReader: () => {
              searched = true;
              return panic("A refused search must not read matters");
            },
          },
        },
      }).then((result) => {
        answered = true;
        return result;
      });
      await clock.advance(PUBLIC_READ_RESPONSE_DEADLINE_MS - 1);
      expect(answered).toBe(false);
      await clock.advance(1);
      expect(answered).toBe(true);
      expect(payloadOf(await call)).toMatchObject({
        error: { code: "action_concurrency_busy", retryable: true },
      });
      expect(searched).toBe(false);
      expect(
        logs.records
          .filter(({ message }) => message === "mcp.tool_call.completed")
          .map(({ attributes }) => attributes?.["slot_wait_ms"]),
      ).toEqual([PUBLIC_READ_RESPONSE_DEADLINE_MS]);
    } finally {
      finish.resolve(undefined);
      await holder;
      now.mockRestore();
      logs.restore();
    }
  });

  test("a public-read lease cancellation keeps its typed admission outcome", async () => {
    const context = createContext();
    const result = await handleMcpToolCall({
      toolName: "search",
      args: { query: "smlouva" },
      context: {
        ...context,
        testDependencies: {
          ...context.testDependencies,
          searchDecisionsHandler: async () =>
            abortTransaction(
              new ActionAdmissionError({
                reason: "lease_lost",
                message: "Action lease was lost",
              }),
            ),
        },
      },
    });
    expect(result.isError).toBe(true);
    expect(payloadOf(result)).toMatchObject({
      error: { code: "action_admission_lease_lost", retryable: true },
    });
  });

  test("one case-law search with several queries takes no per-caller lease", async () => {
    let slots = 0;
    const queries = ["smlouva", "nájem", "škoda"];
    const searched: string[] = [];
    const context = createContext();
    const result = await handleMcpToolCall({
      toolName: "search_case_law",
      args: { country: "CZE", queries },
      context: {
        ...context,
        testDependencies: {
          ...context.testDependencies,
          caseLawSearchContinuation: createCaseLawContinuation({
            store: createFakeContinuationStore().store,
          }),
          searchDecisionsHandler: async ({ body }) => {
            searched.push(body.query);
            return {
              hits: [],
              facets: null,
              total: SEARCH_TOTAL_NOT_COUNTED,
              nextCursor: null,
              paginationOutcome: SEARCH_PAGINATION_COMPLETE,
              pageReach: SEARCH_PAGE_REACH.REACHED,
              queryUsed: body.query,
              warnings: [],
              hitOrder: "all_words_first",
              relaxedHitCount: 0,
              termDecisionCounts: null,
            };
          },
        },
      },
      dependencies: {
        admitPublicRead: async ({ run }) => {
          slots += 1;
          return Result.ok({
            status: "leased",
            value: await run(new AbortController().signal),
          });
        },
        dispatchGatewayToolCall: async () => null,
      },
    });
    // The continuation holds the caller to its concurrency, per run.
    expect(slots).toBe(0);
    expect(searched.toSorted()).toEqual(queries.toSorted());
    expect(result.isError).not.toBe(true);
  });

  test("a cancelled corpus search answers a typed timeout, without a defect", async () => {
    const analytics = installRecordingAnalytics();
    const logs = installRecordingLogger();
    resetFailureObservationsForTesting();
    try {
      const base = createContext();
      const context = {
        ...base,
        testDependencies: {
          ...base.testDependencies,
          publicReadResponseDeadlineMs: ANSWERED_READ_DEADLINE_MS,
        },
      };
      const result = await handleMcpToolCall({
        toolName: "search",
        args: { query: "smlouva" },
        context: {
          ...context,
          testDependencies: {
            ...context.testDependencies,
            searchDecisionsHandler: async () => {
              expect(getPublicReadStatementTimeoutMs()).toBe(
                PUBLIC_READ_STATEMENT_TIMEOUT_MS.search,
              );
              throw new PublicLawStatementError({
                message: "Public-law statement failed",
                cause: Object.assign(new Error("private SQL diagnostics"), {
                  code: "57014",
                }),
              });
            },
          },
        },
      });
      // Every read ran out of time: the typed timeout, never an empty page.
      expect(result.isError).toBe(true);
      expect(payloadOf(result)).toMatchObject({
        error: { code: "public_read_timeout", retryable: true },
      });
      expect(analytics.exceptions()).toEqual([]);
      flushFailureObservations();
      expect(
        logs.records.some(
          ({ attributes }) => attributes?.["failure.grade"] === "defect",
        ),
      ).toBe(false);
      expect(JSON.stringify(logs.records)).not.toContain(
        "private SQL diagnostics",
      );
    } finally {
      resetFailureObservationsForTesting();
      logs.restore();
      analytics.restore();
    }
  });

  test("failed Results map cancels only inside the public-read budget", () => {
    const cancelled = new UnhandledException({
      cause: new PublicLawStatementError({
        message: "Public-law statement failed",
        cause: Object.assign(new Error("private SQL diagnostics"), {
          errno: "57014",
        }),
      }),
    });
    const within = runWithPublicReadStatementTimeout(
      { budgetMs: PUBLIC_READ_STATEMENT_TIMEOUT_MS.browse },
      () => internalFailureResult(cancelled, "mcp.response.failure"),
    );
    expect(payloadOf(serialized(within))).toMatchObject({
      error: { code: "public_read_timeout", retryable: true },
    });
    const outside = internalFailureResult(cancelled, "mcp.response.failure");
    expect(payloadOf(serialized(outside))).toMatchObject({
      error: { code: "internal_error" },
    });
  });
});
