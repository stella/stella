import { describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";

import {
  SEARCH_PAGINATION_COMPLETE,
  SEARCH_PAGINATION_TRUNCATED_TIME_BUDGET,
} from "@stll/api-contract/search";
import { createTestState } from "@stll/test-state";

import { env } from "@/api/env";
import { grantThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import { toSafeId } from "@/api/lib/branded-types";
import { runWithPublicReadStatementTimeout } from "@/api/lib/legal-search/public-read-timeout-context";
import { publicLawReadDb } from "@/api/lib/public-law-read-db";
import { isRecord } from "@/api/lib/type-guards";
import { createCaseLawContinuation } from "@/api/mcp/stella-tools";
import { handleMcpToolCall } from "@/api/mcp/tools";
import { authorizedMcpContextForTest } from "@/api/tests/helpers/authorized-mcp-context";
import { answeredCaseLawSearchPage } from "@/api/tests/helpers/case-law-search-page";
import { createFakeContinuationStore } from "@/api/tests/helpers/fake-continuation-store";
import { installRecordingLogger } from "@/api/tests/helpers/recording-telemetry";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { createScopedDbMock } from "@/api/tests/scoped-db-mock";

const databaseUrl = process.env["DATABASE_URL"];
const runPostgres = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

const state = createTestState({ file: import.meta.path, config: env });

/** A cap a one-second sleep cannot fit, so the database cancels it (57014). */
const STATEMENT_CAP_MS = 100;

const FIRST_PHRASING = "náhrada škody";
const SLOW_PHRASING = "promlčení nároku";
const LAST_PHRASING = "odpovědnost za škodu";
const QUERIES = [FIRST_PHRASING, SLOW_PHRASING, LAST_PHRASING];

/** A real statement the database cancels at its cap. */
const cancelledStatement = async () =>
  await runWithPublicReadStatementTimeout(
    { budgetMs: STATEMENT_CAP_MS },
    async () =>
      await publicLawReadDb(async (tx) => {
        await tx.execute(sql`SELECT pg_sleep(1)`);
        return "answered late";
      }),
  );

type ContextOptions = {
  continuation: ReturnType<typeof createCaseLawContinuation>;
  responseDeadlineMs?: number;
  search: (query: string) => Promise<unknown>;
};

const contextFor = ({
  continuation,
  responseDeadlineMs,
  search,
}: ContextOptions) => {
  const { safeDb, scopedDb } = createScopedDbMock({
    query: { organizationSettings: { findFirst: async () => undefined } },
  });
  return authorizedMcpContextForTest({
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
        async ({ body: { query } }: { body: { query: string } }) =>
          await search(query),
      ),
    },
    userId: toSafeId<"user">("user_1"),
    userEmail: "standard@example.test",
  });
};

const payloadOf = (result: Awaited<ReturnType<typeof handleMcpToolCall>>) => {
  const content = result.content.at(0);
  if (content?.type !== "text") {
    throw new Error("Expected a text MCP result");
  }
  const payload: unknown = JSON.parse(content.text);
  return payload;
};

if (!databaseUrl || !runPostgres) {
  describe.skip("search_case_law under a cancelled statement (postgres)", () => {
    test("requires STELLA_RUN_POSTGRES_TESTS=true and DATABASE_URL", () => {});
  });
} else {
  describe("search_case_law under a cancelled statement (postgres)", () => {
    test("a phrasing whose statement is cancelled is reported as such, beside the others' results", async () => {
      state.setConfig("FEATURE_PUBLIC_LAW", true);
      const logs = installRecordingLogger();
      try {
        const result = await handleMcpToolCall({
          args: { country: "CZE", queries: QUERIES },
          context: contextFor({
            continuation: createCaseLawContinuation({
              store: createFakeContinuationStore().store,
            }),
            search: async (query) =>
              query === SLOW_PHRASING
                ? await cancelledStatement()
                : answeredCaseLawSearchPage(query),
          }),
          mode: "default",
          toolName: "search_case_law",
        });
        expect(result.isError).not.toBe(true);
        const payload = payloadOf(result);
        if (!isRecord(payload) || !Array.isArray(payload["searches"])) {
          throw new Error("Expected a search page");
        }
        expect(payload["paginationOutcome"]).toEqual(
          SEARCH_PAGINATION_TRUNCATED_TIME_BUDGET,
        );
        expect(payload["searches"]).toMatchObject([
          {
            query: FIRST_PHRASING,
            paginationOutcome: SEARCH_PAGINATION_COMPLETE,
          },
          {
            query: SLOW_PHRASING,
            paginationOutcome: SEARCH_PAGINATION_TRUNCATED_TIME_BUDGET,
            warnings: [expect.objectContaining({ code: "phrasing_timed_out" })],
          },
          {
            query: LAST_PHRASING,
            paginationOutcome: SEARCH_PAGINATION_COMPLETE,
          },
        ]);
        expect(JSON.stringify(payload["results"])).toContain(
          `dec-${FIRST_PHRASING}`,
        );
        expect(JSON.stringify(payload["results"])).toContain(
          `dec-${LAST_PHRASING}`,
        );
        const cancelled = logs.records.find(
          ({ message }) => message === "public_law.read_statement_cancelled",
        );
        expect(cancelled?.attributes?.["handler.id"]).toEqual(
          expect.stringContaining("search_case_law"),
        );
      } finally {
        logs.restore();
      }
    });

    test("a statement cancelled in every phrasing ends in a typed timeout its token hears without a rerun, repeated once at most", async () => {
      state.setConfig("FEATURE_PUBLIC_LAW", true);
      const continuation = createCaseLawContinuation({
        store: createFakeContinuationStore().store,
      });
      let searches = 0;
      const search = async () => {
        searches += 1;
        return await cancelledStatement();
      };
      const call = async (
        responseDeadlineMs: number,
        continuationToken?: string,
      ) =>
        await handleMcpToolCall({
          args: {
            country: "CZE",
            queries: QUERIES,
            ...(continuationToken === undefined
              ? {}
              : { continuation_token: continuationToken }),
          },
          context: contextFor({ continuation, responseDeadlineMs, search }),
          mode: "default",
          toolName: "search_case_law",
        });

      const first = payloadOf(await call(0));
      if (!isRecord(first) || typeof first["continuationToken"] !== "string") {
        throw new Error("Expected a running answer with a token");
      }
      const token = first["continuationToken"];
      const told = await call(5000, token);
      expect(told.isError).toBe(true);
      expect(payloadOf(told)).toMatchObject({
        error: { code: "public_read_timeout", retryable: true },
      });
      // Polling heard the timeout without running the search again.
      expect(searches).toBe(QUERIES.length);
      // The next call is the one repeat; after it nothing runs, however often
      // the token asks.
      for (let poll = 0; poll < 3; poll += 1) {
        const polled = await call(5000, token);
        expect(polled.isError).toBe(true);
        expect(payloadOf(polled)).toMatchObject({
          error: { code: "public_read_timeout", retryable: false },
        });
      }
      expect(searches).toBe(QUERIES.length * 2);
    });
  });
}
