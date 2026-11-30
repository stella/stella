import { Result } from "better-result";
import { SQL } from "bun";
import { expect, test } from "bun:test";

import type { CaseLawPublicReadDb } from "@/api/lib/case-law-public-read-db";
import { callScopedCaseLawFilterScopeReader } from "@/api/lib/case-law/filter-country-scope";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

// One statement serves every phrasing of a call. When it runs out of time,
// every phrasing fails on that one cancellation, which the continuation
// reads as the call's timeout: three phrasings would only have repeated the
// same statement three times against the same load.
test("a scope read that ran out of time is one statement, and every phrasing sees its cancellation", async () => {
  let issued = 0;
  const cancelled = new SQL.PostgresError(
    "canceling statement due to statement timeout",
    {
      code: "ERR_POSTGRES_SERVER_ERROR",
      errno: "57014",
      detail: "",
      hint: "",
      severity: "ERROR",
    },
  );
  const caseLawDb = asTestRaw<CaseLawPublicReadDb>(async () => {
    issued += 1;
    return await Promise.reject(cancelled);
  });
  const readFilterScope = callScopedCaseLawFilterScopeReader();
  const phrasing = async () =>
    await Result.tryPromise({
      try: async () =>
        await readFilterScope({
          country: "CZE",
          filters: { court: "Nejvyšší soud" },
          caseLawDb,
        }),
      catch: (error) => error,
    });
  const reads = await Promise.all([phrasing(), phrasing(), phrasing()]);
  expect(issued).toBe(1);
  for (const read of reads) {
    expect(Result.isError(read) ? read.error : null).toBe(cancelled);
  }
});
