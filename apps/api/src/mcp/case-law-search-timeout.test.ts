import { SQL } from "bun";
import { expect, test } from "bun:test";
import fc from "fast-check";

import { SEARCH_PAGINATION_TRUNCATED_TIME_BUDGET } from "@stll/api-contract/search";
import { assertProperty, propertySeed } from "@stll/property-testing";
import { createTestState } from "@stll/test-state";

import { env } from "@/api/env";
import { HttpStatusResponse } from "@/api/http/status";
import { grantThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import { toSafeId } from "@/api/lib/branded-types";
import { PUBLIC_READ_TIMEOUT_CODE } from "@/api/lib/legal-search/public-read-timeout";
import {
  flushFailureObservations,
  resetFailureObservationsForTesting,
} from "@/api/lib/observability/failure-shadow";
import { isRecord } from "@/api/lib/type-guards";
import { createCaseLawContinuation } from "@/api/mcp/stella-tools";
import {
  caseLawSearchTimeoutResult,
  searchRefusalResult,
} from "@/api/mcp/tool-utils";
import { handleMcpToolCall } from "@/api/mcp/tools";
import { authorizedMcpContextForTest } from "@/api/tests/helpers/authorized-mcp-context";
import { answeredCaseLawSearchPage } from "@/api/tests/helpers/case-law-search-page";
import { createFakeContinuationStore } from "@/api/tests/helpers/fake-continuation-store";
import {
  installRecordingAnalytics,
  installRecordingLogger,
} from "@/api/tests/helpers/recording-telemetry";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { createScopedDbMock } from "@/api/tests/scoped-db-mock";

const state = createTestState({ file: import.meta.path, config: env });

for (const failure of ["thrown", "returned", "provision lookup"] as const) {
  test(`search_case_law answers a typed timeout, not "running", on ${failure} statement timeouts`, async () => {
    state.setConfig("FEATURE_PUBLIC_LAW", true);
    const { safeDb, scopedDb } = createScopedDbMock({
      query: {
        organizationSettings: {
          findFirst: async () => undefined,
        },
      },
    });
    let searched = false;
    let provisionLookupReached = false;
    const context = authorizedMcpContextForTest({
      accessibleWorkspaceIds: [],
      accessibleWorkspaceIdSet: new Set(),
      accessibleWorkspaceStatusById: new Map(),
      accessibleWorkspaces: [],
      grantedScopes: [],
      memberRole: "owner",
      organizationId: toSafeId<"organization">("org_1"),
      recordAuditEvent: asTestRaw(async () => undefined),
      safeDb,
      scopedDb,
      thirdPartyOutboundPermit: grantThirdPartyOutboundPermit(),
      testDependencies: {
        caseLawSearchContinuation: createCaseLawContinuation({
          store: createFakeContinuationStore().store,
        }),
        readCaseLawCourtNames: async () => [],
        readProvisionWorkLinked: async () => {
          provisionLookupReached = true;
          throw new SQL.PostgresError("private provision SQL diagnostics", {
            code: "ERR_POSTGRES_SERVER_ERROR",
            errno: "57014",
            detail: "",
            hint: "",
            severity: "ERROR",
          });
        },
        searchDecisionsHandler: asTestRaw(async () => {
          searched = true;
          if (failure === "thrown") {
            throw new SQL.PostgresError("private SQL diagnostics", {
              code: "ERR_POSTGRES_SERVER_ERROR",
              errno: "57014",
              detail: "",
              hint: "",
              severity: "ERROR",
            });
          }
          return new HttpStatusResponse(503, {
            code: PUBLIC_READ_TIMEOUT_CODE,
            message: "Public read timed out. Please try again.",
          });
        }),
      },
      userId: toSafeId<"user">("user_1"),
      userEmail: "standard@example.test",
    });
    const result = await handleMcpToolCall({
      args:
        failure === "provision lookup"
          ? { country: "CZE", provision: "§ 2910 OZ" }
          : { country: "CZE", queries: ["smlouva"] },
      context,
      mode: "default",
      toolName: "search_case_law",
    });
    expect(searched).toBe(failure !== "provision lookup");
    expect(provisionLookupReached).toBe(failure === "provision lookup");
    expect(result.isError).toBe(true);
    const content = result.content.at(0);
    if (content?.type !== "text") {
      throw new Error("Expected a text MCP result");
    }
    expect(JSON.parse(content.text)).toMatchObject({
      error: { code: "public_read_timeout", retryable: true },
    });
    expect(JSON.stringify(result)).not.toContain("SQL diagnostics");
  });
}

test.each([
  {
    shape: "a returned timeout body",
    failure: new HttpStatusResponse(503, {
      code: PUBLIC_READ_TIMEOUT_CODE,
      message: "Public read timed out. Please try again.",
    }),
  },
  {
    shape: "a cancelled statement",
    failure: new SQL.PostgresError("private SQL diagnostics", {
      code: "ERR_POSTGRES_SERVER_ERROR",
      errno: "57014",
      detail: "",
      hint: "",
      severity: "ERROR",
    }),
  },
])("$shape grades as a public read timeout", ({ failure }) => {
  const analytics = installRecordingAnalytics();
  const logs = installRecordingLogger();
  resetFailureObservationsForTesting();
  try {
    expect(caseLawSearchTimeoutResult(failure)).not.toBeNull();
    expect(analytics.exceptions()).toEqual([]);
    flushFailureObservations();
    expect(
      logs.records.filter(({ message }) => message === "failure.observed"),
    ).toMatchObject([
      {
        attributes: {
          "failure.grade": "transient",
          "failure.reason": "public_read_timeout",
        },
      },
    ]);
  } finally {
    resetFailureObservationsForTesting();
    logs.restore();
    analytics.restore();
  }
});

test.each([
  { path: "the case-law time budget", read: caseLawSearchTimeoutResult },
  { path: "a public read", read: searchRefusalResult },
])("$path advises one identical repeat before narrowing", ({ read }) => {
  const analytics = installRecordingAnalytics();
  const logs = installRecordingLogger();
  resetFailureObservationsForTesting();
  try {
    const result = read(
      new HttpStatusResponse(503, {
        code: PUBLIC_READ_TIMEOUT_CODE,
        message: "Public read timed out. Please try again.",
      }),
    );
    if (result?.error.type !== "structured") {
      throw new Error("Expected a structured error");
    }
    expect(result.error.retryable).toBe(true);
    const hint = result.error.hint ?? "";
    const timesOutAgain = hint.indexOf("If it times out again");
    expect(hint.indexOf("Repeat the identical")).toBe(0);
    expect(timesOutAgain).toBeGreaterThan(0);
    expect(hint.slice(0, timesOutAgain)).not.toMatch(/narrow|fewer/iu);
    expect(hint.slice(timesOutAgain)).toMatch(/narrow/iu);
    expect(hint).not.toMatch(/succeed|will work/iu);
  } finally {
    resetFailureObservationsForTesting();
    logs.restore();
    analytics.restore();
  }
});

const PHRASING_OUTCOMES = [
  "complete",
  "timeout_answered",
  "timeout_thrown",
] as const;
type PhrasingOutcome = (typeof PHRASING_OUTCOMES)[number];

const cancelledStatement = () =>
  new SQL.PostgresError("private SQL diagnostics", {
    code: "ERR_POSTGRES_SERVER_ERROR",
    errno: "57014",
    detail: "",
    hint: "",
    severity: "ERROR",
  });

test("any mix of finished and timed-out phrasings answers one documented shape, and polling repeats a timeout at most once", async () => {
  state.setConfig("FEATURE_PUBLIC_LAW", true);
  const { safeDb, scopedDb } = createScopedDbMock({
    query: { organizationSettings: { findFirst: async () => undefined } },
  });
  const scenario = fc.record({
    outcomes: fc.array(fc.constantFrom(...PHRASING_OUTCOMES), {
      minLength: 1,
      maxLength: 3,
    }),
    // A token is issued only when the first call answers "running".
    issueToken: fc.boolean(),
    storeUpAtCall: fc.boolean(),
    storeUpAtPoll: fc.boolean(),
  });
  await assertProperty(
    "any mix of finished and timed-out phrasings answers one documented shape, and polling repeats a timeout at most once",
    fc.asyncProperty(
      scenario,
      async ({ outcomes, issueToken, storeUpAtCall, storeUpAtPoll }) => {
        const queries = outcomes.map((_, index) => `smlouva ${String(index)}`);
        const outcomeOf = new Map<string, PhrasingOutcome>(
          queries.map((query, index) => [query, outcomes[index] ?? "complete"]),
        );
        const fake = createFakeContinuationStore();
        const continuation = createCaseLawContinuation({ store: fake.store });
        let searches = 0;
        const call = async (
          responseDeadlineMs: number | undefined,
          continuationToken?: string,
        ) =>
          await handleMcpToolCall({
            args: {
              country: "CZE",
              queries,
              ...(continuationToken === undefined
                ? {}
                : { continuation_token: continuationToken }),
            },
            context: authorizedMcpContextForTest({
              accessibleWorkspaceIds: [],
              accessibleWorkspaceIdSet: new Set(),
              accessibleWorkspaceStatusById: new Map(),
              accessibleWorkspaces: [],
              grantedScopes: [],
              memberRole: "owner",
              organizationId: toSafeId<"organization">("org_1"),
              recordAuditEvent: asTestRaw(async () => undefined),
              safeDb,
              scopedDb,
              thirdPartyOutboundPermit: grantThirdPartyOutboundPermit(),
              testDependencies: {
                caseLawSearchContinuation: continuation,
                readCaseLawCourtNames: async () => [],
                ...(responseDeadlineMs === undefined
                  ? {}
                  : { publicReadResponseDeadlineMs: responseDeadlineMs }),
                searchDecisionsHandler: asTestRaw(
                  async ({ body: { query } }: { body: { query: string } }) => {
                    searches += 1;
                    const outcome = outcomeOf.get(query) ?? "complete";
                    switch (outcome) {
                      case "complete":
                        return answeredCaseLawSearchPage(query);
                      case "timeout_thrown":
                        throw cancelledStatement();
                      case "timeout_answered":
                        return new HttpStatusResponse(503, {
                          code: PUBLIC_READ_TIMEOUT_CODE,
                          message: "Public read timed out. Please try again.",
                        });
                      default:
                        outcome satisfies never;
                        throw new Error("Unhandled phrasing outcome");
                    }
                  },
                ),
              },
              userId: toSafeId<"user">("user_1"),
              userEmail: "standard@example.test",
            }),
            mode: "default",
            toolName: "search_case_law",
          });
        const payloadOf = (
          result: Awaited<ReturnType<typeof handleMcpToolCall>>,
        ): unknown => {
          const content = result.content.at(0);
          return content?.type === "text" ? JSON.parse(content.text) : null;
        };

        fake.setAvailable(storeUpAtCall);
        let answer = payloadOf(await call(issueToken ? 0 : undefined));
        let token: string | undefined;
        if (isRecord(answer) && answer["status"] === "running") {
          token = String(answer["continuationToken"]);
          fake.setAvailable(storeUpAtPoll);
          answer = payloadOf(await call(5000, token));
        }

        const timedOut = outcomes.map((outcome) => outcome !== "complete");
        if (timedOut.every(Boolean)) {
          expect(answer).toMatchObject({
            error: { code: "public_read_timeout", retryable: true },
          });
        } else {
          if (!isRecord(answer) || !Array.isArray(answer["searches"])) {
            throw new Error(`Expected a page, got ${JSON.stringify(answer)}`);
          }
          // Each phrasing says for itself whether time stopped it.
          expect(
            answer["searches"].map(
              (search) =>
                isRecord(search) &&
                isRecord(search["paginationOutcome"]) &&
                search["paginationOutcome"]["reason"] ===
                  SEARCH_PAGINATION_TRUNCATED_TIME_BUDGET.reason,
            ),
          ).toEqual(timedOut);
          const results = JSON.stringify(answer["results"]);
          for (const [index, query] of queries.entries()) {
            expect(results.includes(`dec-${query}`)).toBe(!timedOut[index]);
          }
        }
        expect(JSON.stringify(answer)).not.toContain("SQL diagnostics");
        expect(isRecord(answer) && answer["status"] === "running").toBe(false);

        if (token === undefined) {
          return;
        }
        const searchesBefore = searches;
        if (!timedOut.every(Boolean)) {
          // A page: the token reads it again and runs nothing.
          expect(payloadOf(await call(5000, token))).toEqual(answer);
          expect(searches).toBe(searchesBefore);
          return;
        }
        // Told once, the token's next call is the one repeat; it runs out of
        // time again, and from then on nothing runs it.
        const repeated = payloadOf(await call(5000, token));
        expect(repeated).toMatchObject({
          error: { code: "public_read_timeout", retryable: false },
        });
        expect(searches).toBeGreaterThan(searchesBefore);
        const searchesAfterRepeat = searches;
        expect(payloadOf(await call(5000, token))).toMatchObject({
          error: { code: "public_read_timeout", retryable: false },
        });
        expect(searches).toBe(searchesAfterRepeat);
      },
    ),
    { numRuns: 40, seed: propertySeed() },
  );
});
