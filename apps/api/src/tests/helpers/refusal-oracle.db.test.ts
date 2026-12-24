import type { PGlite } from "@electric-sql/pglite";
import { Result } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";

import {
  ACCOUNT_ACCESS,
  createSafePublicHandler,
} from "@/api/lib/api-handlers";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { runToolHandlerCall } from "@/api/mcp/tool-handler-call";
import { refusalReportFile } from "@/api/tests/helpers/refusal-oracle";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { createTestPglite } from "@/api/tests/pglite-test-db";

let client: PGlite;

beforeAll(async () => {
  client = await createTestPglite();
  await client.exec("CREATE TABLE public.oracle_probe (id int PRIMARY KEY)");
});

afterAll(async () => {
  await client.close();
});

const refusingAfter = (statement: string) =>
  createSafePublicHandler(
    {
      accountAccess: ACCOUNT_ACCESS.sandbox,
      cache: { kind: "none" },
      contract: "patch",
      effect: "write",
      mcp: { reason: "health_infra", type: "internal" },
    },
    async function* () {
      yield* Result.await(
        Result.tryPromise({
          catch: () => new HandlerError({ message: "Not run", status: 500 }),
          try: async () => await client.exec(statement),
        }),
      );
      return Result.err(new HandlerError({ message: "No", status: 409 }));
    },
  );

const reportedLines = () =>
  existsSync(refusalReportFile)
    ? readFileSync(refusalReportFile, "utf-8").trimEnd().split("\n")
    : [];

const refuse = async (endpoint: ReturnType<typeof refusingAfter>) => {
  const before = reportedLines().length;
  await endpoint.handler(
    asTestRaw({
      request: new Request("https://example.test/refused"),
      route: "/refused",
      set: { headers: {} },
    }),
  );
  return reportedLines().slice(before);
};

// Nothing here opts in: the preload watches whatever a safe factory defines.
test("a handler is watched because a safe factory defined it", async () => {
  expect(await refuse(refusingAfter("SELECT 1"))).toEqual([]);

  const [line = "", ...others] = await refuse(
    refusingAfter("INSERT INTO public.oracle_probe VALUES (1)"),
  );
  expect(others).toEqual([]);
  expect(JSON.parse(line)).toMatchObject({
    answer: "refused",
    code: 409,
    file: "tests/helpers/refusal-oracle.db.test.ts",
    kind: "left",
    writes: [{ replaced: 0, table: "public.oracle_probe", written: 1 }],
  });
});

test("a tool call is watched in the envelope every entry point uses", async () => {
  const before = reportedLines().length;
  await runToolHandlerCall({
    admit: asTestRaw(null),
    caller: asTestRaw({}),
    failed: () => ({ error: { code: "not_found" }, status: "error" }),
    run: async () => {
      await client.query("INSERT INTO public.oracle_probe VALUES (2)");
      return { error: { code: "not_found" }, status: "error" };
    },
    signal: undefined,
    toolName: "probe_tool",
  });
  expect(
    reportedLines()
      .slice(before)
      .map((line) => JSON.parse(line)),
  ).toMatchObject([
    { answer: "refused", code: "not_found", operation: "tool:probe_tool" },
  ]);
});
