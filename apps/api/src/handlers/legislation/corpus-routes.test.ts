import { expect, spyOn, test } from "bun:test";

import { PUBLIC_READ_STATEMENT_TIMEOUT_MS } from "@/api/db/shared-pool-timeouts";
import { createCorpusStatuteRead } from "@/api/handlers/legislation/get";
import { createCorpusStatuteSearch } from "@/api/handlers/legislation/search";
import { toSafeId } from "@/api/lib/branded-types";
import { getPublicReadStatementTimeoutMs } from "@/api/lib/legal-search/public-read-timeout-context";
import { legislationPublicReadDb } from "@/api/lib/legislation-public-read-db";
import { remainingRequestBudgetMs } from "@/api/lib/load/request-latency-budget";
import { PUBLIC_CORPUS_ROUTE_POLICY } from "@/api/public-corpus-policy";
import {
  createTestHandlerContext,
  NO_AUDIT,
  NO_DB,
} from "@/api/tests/helpers/handler-context";

/** `performance.now()` held at 0 until the test ends. */
const fixedClock = () => {
  const performanceNow = spyOn(performance, "now").mockReturnValue(0);
  return { [Symbol.dispose]: () => performanceNow.mockRestore() };
};

type ReadBudgets = {
  statementMs: number | undefined;
  deadlineMs: number | undefined;
  /** The public corpus connection, which sees no member's data. */
  publicConnection: boolean;
};

/** The budgets and connection a read was given, then a refusal: what it answers is not under test. */
const recordBudgets =
  (seen: ReadBudgets[]) => async (_input: unknown, db: unknown) => {
    seen.push({
      statementMs: getPublicReadStatementTimeoutMs(),
      deadlineMs: remainingRequestBudgetMs(),
      publicConnection: db === legislationPublicReadDb,
    });
    return await Promise.reject(new Error("read recorded"));
  };

const budgetsOf = (key: keyof typeof PUBLIC_CORPUS_ROUTE_POLICY) => {
  const budgetMs =
    PUBLIC_READ_STATEMENT_TIMEOUT_MS[PUBLIC_CORPUS_ROUTE_POLICY[key]];
  return {
    statementMs: budgetMs,
    deadlineMs: budgetMs,
    publicConnection: true,
  };
};

test("a member statute search uses the public statute search's connection and budget", async () => {
  using _clock = fixedClock();
  const seen: ReadBudgets[] = [];
  const route = createCorpusStatuteSearch(recordBudgets(seen));
  await route.handler(
    createTestHandlerContext<Parameters<typeof route.handler>[0]>({
      audit: NO_AUDIT,
      safeDb: NO_DB,
      scopedDb: NO_DB,
      body: { query: "náhrada", jurisdiction: "CZ" },
      request: new Request("http://localhost/v1/legislation/corpus/search", {
        method: "POST",
      }),
      route: "/v1/legislation/corpus/search",
    }),
  );
  expect(seen).toEqual([budgetsOf("POST /law/statutes/search")]);
});

test("a member statute read uses the public statute read's connection and budget", async () => {
  using _clock = fixedClock();
  const seen: ReadBudgets[] = [];
  const route = createCorpusStatuteRead(recordBudgets(seen));
  await route.handler(
    createTestHandlerContext<Parameters<typeof route.handler>[0]>({
      audit: NO_AUDIT,
      safeDb: NO_DB,
      scopedDb: NO_DB,
      params: {
        documentId: toSafeId<"legislationDocument">(
          "019e7000-0000-7000-8000-000000000003",
        ),
      },
      request: new Request(
        "http://localhost/v1/legislation/corpus/019e7000-0000-7000-8000-000000000003",
      ),
      route: "/v1/legislation/corpus/:documentId",
    }),
  );
  expect(seen).toEqual([budgetsOf("GET /law/statutes/:documentId")]);
});
