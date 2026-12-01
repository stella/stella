import { expect, test } from "bun:test";
import { sql, type SQLWrapper } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";

import type { Transaction } from "@/api/db/root";
import { openCaseLawNonCoordinatingReadOnlySession } from "@/api/lib/case-law/maintenance-lane";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

test("plan read handles set READ ONLY first without an advisory acquisition or write", async () => {
  const batches: string[][] = [];
  const dialect = new PgDialect();
  const pool = {
    transaction: async <T>(
      work: (tx: Transaction) => Promise<T>,
    ): Promise<T> => {
      const statements: string[] = [];
      batches.push(statements);
      const tx = asTestRaw<Transaction>({
        execute: async (query: SQLWrapper | string) => {
          statements.push(
            typeof query === "string"
              ? query
              : dialect.sqlToQuery(query.getSQL()).sql,
          );
          return [];
        },
      });
      return await work(tx);
    },
  };
  // Only the transport records statements; the session owner is not mocked.
  const handles = await openCaseLawNonCoordinatingReadOnlySession({
    rawPools: { root: pool, ingestion: pool },
  });
  await handles.rootDb.execute(sql`SELECT 1`);
  await handles.ingestionDb(async (tx) => await tx.execute(sql`SELECT 2`));
  await handles.rootDb.transaction(
    async (tx) => await tx.execute(sql`SELECT 3`),
  );
  expect(batches).toHaveLength(3);
  for (const statements of batches) {
    expect(statements.at(0)).toBe("SET TRANSACTION READ ONLY");
    expect(
      statements.every(
        (statement) =>
          !/pg_(?:try_)?advisory|\b(?:INSERT|UPDATE|DELETE|TRUNCATE|CREATE|ALTER|DROP|COPY)\b/iu.test(
            statement,
          ),
      ),
    ).toBe(true);
  }
  expect(
    batches.flat().some((statement) => statement.includes("stella_ingestion")),
  ).toBe(true);
});
