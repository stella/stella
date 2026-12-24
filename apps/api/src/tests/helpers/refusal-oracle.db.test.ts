import type { PGlite } from "@electric-sql/pglite";
import { Result } from "better-result";
import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";

import {
  ACCOUNT_ACCESS,
  createSafePublicHandler,
} from "@/api/lib/api-handlers";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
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

const reportedOn = async (endpoint: ReturnType<typeof refusingAfter>) => {
  const lines: string[] = [];
  const written = spyOn(process.stderr, "write").mockImplementation((line) => {
    lines.push(String(line));
    return true;
  });
  try {
    await endpoint.handler(
      asTestRaw({
        request: new Request("https://example.test/refused"),
        route: "/refused",
        set: { headers: {} },
      }),
    );
  } finally {
    written.mockRestore();
  }
  return lines.filter((line) => line.startsWith("refusal-watch "));
};

// Nothing here opts in: the preload watches whatever a safe factory defines.
test("a handler is watched because a safe factory defined it", async () => {
  expect(await reportedOn(refusingAfter("SELECT 1"))).toEqual([]);

  const [line, ...others] = await reportedOn(
    refusingAfter("INSERT INTO public.oracle_probe VALUES (1)"),
  );
  expect(others).toEqual([]);
  expect(
    JSON.parse(line?.replace("refusal-watch left ", "") ?? ""),
  ).toMatchObject({
    file: "tests/helpers/refusal-oracle.db.test.ts",
    status: 409,
    writes: [{ replaced: 0, table: "public.oracle_probe", written: 1 }],
  });
});
