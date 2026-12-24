import { Result } from "better-result";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { existsSync, readFileSync } from "node:fs";

import {
  ACCOUNT_ACCESS,
  createSafePublicHandler,
} from "@/api/lib/api-handlers";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { runToolHandlerCall } from "@/api/mcp/tool-handler-call";
import { refusalReportFile } from "@/api/tests/helpers/refusal-oracle";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

const PROBE = "public.oracle_probe";

type OracleSuite = {
  engine: "pglite" | "postgres";
  /** The test file that runs the suite, relative to `src`. */
  file: string;
  /** A statement built here, through a database handle that names its place. */
  buildHere: (statement: SQL) => Promise<unknown>;
  /** One statement in a transaction of its own. */
  commit: (statement: string) => Promise<unknown>;
};

const refusingAfter = (work: () => Promise<unknown>) =>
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
          try: work,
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

export const testRefusalOracle = ({
  buildHere,
  commit,
  engine,
  file,
}: OracleSuite) => {
  describe(`the watch over a test run (${engine})`, () => {
    beforeAll(async () => {
      await commit(`CREATE TABLE ${PROBE} (id int PRIMARY KEY)`);
    });

    afterAll(async () => {
      await commit(`DROP TABLE ${PROBE}`);
    });

    // Nothing here opts in: the preload watches whatever a safe factory defines.
    test("a handler is watched because a safe factory defined it", async () => {
      expect(
        await refuse(refusingAfter(async () => await commit("SELECT 1"))),
      ).toEqual([]);

      const [line = "", ...others] = await refuse(
        refusingAfter(
          async () => await commit(`INSERT INTO ${PROBE} VALUES (1)`),
        ),
      );
      expect(others).toEqual([]);
      expect(JSON.parse(line)).toMatchObject({
        answer: "refused",
        code: 409,
        engine,
        file,
        kind: "left",
        writes: [{ replaced: 0, table: PROBE, written: 1 }],
      });
    });

    test("a statement a test builds inside a request is somebody else's", async () => {
      expect(
        await refuse(
          refusingAfter(
            async () =>
              await buildHere(sql`INSERT INTO public.oracle_probe VALUES (3)`),
          ),
        ),
      ).toEqual([]);
    });

    test("a tool call is watched in the envelope every entry point uses", async () => {
      const before = reportedLines().length;
      await runToolHandlerCall({
        admit: asTestRaw(null),
        caller: asTestRaw({}),
        failed: () => ({ error: { code: "not_found" }, status: "error" }),
        run: async () => {
          await commit(`INSERT INTO ${PROBE} VALUES (2)`);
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
  });
};
