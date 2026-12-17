import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { integer, pgTable, text } from "drizzle-orm/pg-core";

import { runWithQueryCounter } from "@/api/lib/db-query-counter";
import { executedRows } from "@/api/lib/db/executed-rows";
import { openGatedTestDatabase } from "@/api/tests/gated-test-database";

import { withQueryPerfRollbackWhen } from "./rollback";
import { QUERY_PERF_TIME_CONFIRMATION_SAMPLES } from "./sampling";
import { classifyMeasuredStatement } from "./scheduled-run";
import { measureJobStatements } from "./statement-measurement";

const fixture = pgTable("measurement_writer_fixture", {
  id: integer().generatedAlwaysAsIdentity(),
  label: text().notNull(),
});

const enabled = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

describe.skipIf(!enabled)(
  "measure-in-place scheduled statements (postgres)",
  () => {
    const { db } = openGatedTestDatabase(
      process.env["DATABASE_URL"] ?? panic("PostgreSQL URL required"),
      { max: 1 },
    );

    test("a two-transaction identity writer sees only real insert and delete results", async () => {
      await db.execute(
        sql`CREATE TEMP TABLE measurement_writer_fixture (id integer GENERATED ALWAYS AS IDENTITY, label text NOT NULL)`,
      );
      const measured = await measureJobStatements({
        label: "identity writer",
        database: db,
        overTimeAllowance: () => false,
        run: async (database) =>
          await runWithQueryCounter(async (counter) => {
            const inserted = await database.transaction(async (tx) => {
              const rows = await tx
                .insert(fixture)
                .values({ label: "real" })
                .returning();
              expect(rows).toEqual([{ id: 2, label: "real" }]);
              const [stored, count] = await Promise.all([
                tx.select().from(fixture),
                tx.execute(
                  sql`SELECT count(*)::int AS total FROM measurement_writer_fixture`,
                ),
              ]);
              expect(stored).toEqual(rows);
              expect(executedRows(count)).toEqual([{ total: 1 }]);
              return rows;
            });
            const deleted = await database.transaction(async (tx) => {
              const rows = await tx
                .delete(fixture)
                .where(eq(fixture.label, "real"))
                .returning();
              expect(rows).toEqual(inserted);
              await tx.execute(sql`SET TRANSACTION READ ONLY`);
              expect(
                executedRows(
                  await tx.execute(
                    sql`SELECT id, label FROM measurement_writer_fixture`,
                  ),
                ),
              ).toEqual([]);
              return rows;
            });
            expect(
              executedRows(
                await database.execute(
                  sql`SELECT id, label FROM measurement_writer_fixture`,
                ),
              ),
            ).toEqual([]);
            expect(counter.count).toBe(7);
            expect(counter.transactions).toBe(4);
            return { inserted, deleted };
          }),
      });
      expect(measured.value.inserted).toEqual(measured.value.deleted);
      expect(measured.executed).toEqual(measured.issued);
      expect(
        measured.issued.map(({ text: statement }) =>
          statement.trim().split(" ").at(0)?.toUpperCase(),
        ),
      ).toEqual([
        "INSERT",
        "SELECT",
        "SELECT",
        "DELETE",
        "SET",
        "SELECT",
        "SELECT",
      ]);
      expect(measured.statements.map(({ query }) => query)).toEqual(
        measured.issued.filter(
          ({ text: statement }) => !statement.startsWith("SET TRANSACTION"),
        ),
      );
      expect(
        executedRows(
          await db.execute(
            sql`SELECT id, label FROM measurement_writer_fixture`,
          ),
        ),
      ).toEqual([]);
    });
    test("classified writes match PostgreSQL returning rows across conflicts and init plans", async () => {
      await db.execute(
        sql`CREATE TEMP TABLE measured_row_counts (id integer PRIMARY KEY)`,
      );
      await db.execute(sql`INSERT INTO measured_row_counts VALUES (1)`);
      const measured = await measureJobStatements({
        label: "returning rows",
        database: db,
        overTimeAllowance: () => false,
        run: async (database) => [
          executedRows(
            await database.execute(
              sql`INSERT INTO measured_row_counts VALUES (1), (2) ON CONFLICT DO NOTHING RETURNING id`,
            ),
          ),
          executedRows(
            await database.execute(
              sql`INSERT INTO measured_row_counts VALUES (1) ON CONFLICT DO NOTHING RETURNING id`,
            ),
          ),
          executedRows(
            await database.execute(
              sql`INSERT INTO measured_row_counts VALUES (1), (3) ON CONFLICT (id) DO UPDATE SET id = excluded.id WHERE false RETURNING id`,
            ),
          ),
          executedRows(
            await database.execute(
              sql`INSERT INTO measured_row_counts SELECT (SELECT 4) + n FROM generate_series(0, 2) n RETURNING id`,
            ),
          ),
        ],
      });
      expect(measured.value.map((rows) => rows.length)).toEqual([1, 0, 1, 3]);
      expect(
        measured.statements.map(
          ({ query, plan }) =>
            classifyMeasuredStatement({
              statement: query.text,
              plan: plan.Plan,
            }).writtenRows,
        ),
      ).toEqual(measured.value.map((rows) => rows.length));
    });
    test("confirmation samples of a slow write roll back before its one real execution", async () => {
      await db.execute(
        sql`CREATE TEMP TABLE confirmed_samples (id integer PRIMARY KEY)`,
      );
      const measured = await measureJobStatements({
        label: "slow write",
        database: db,
        overTimeAllowance: () => true,
        run: async (database) =>
          executedRows(
            await database.execute(
              sql`INSERT INTO confirmed_samples VALUES (1), (2) ON CONFLICT DO NOTHING RETURNING id`,
            ),
          ),
      });
      expect(measured.value).toHaveLength(2);
      expect(
        measured.statements.map(({ executionTimesMs, plans }) => [
          executionTimesMs.length,
          plans.length,
        ]),
      ).toEqual([
        [
          QUERY_PERF_TIME_CONFIRMATION_SAMPLES,
          QUERY_PERF_TIME_CONFIRMATION_SAMPLES,
        ],
      ]);
      expect(
        executedRows(
          await db.execute(
            sql`SELECT count(*)::int AS rows FROM confirmed_samples`,
          ),
        ),
      ).toEqual([{ rows: 2 }]);
    });
    test("an in-order sample keeps its writes unless its timing asks for a rollback", async () => {
      await db.execute(
        sql`CREATE TEMP TABLE in_order_samples (id integer PRIMARY KEY)`,
      );
      const insert = async (
        rollBack: boolean,
      ): Promise<{ value: number; rolledBack: boolean }> =>
        await db.transaction(
          async (tx) =>
            await withQueryPerfRollbackWhen(
              tx,
              async (savepoint) =>
                executedRows(
                  await savepoint.execute(
                    sql`INSERT INTO in_order_samples VALUES (1) ON CONFLICT DO NOTHING RETURNING id`,
                  ),
                ).length,
              () => rollBack,
            ),
        );
      expect(await insert(true)).toEqual({ value: 1, rolledBack: true });
      expect(await insert(false)).toEqual({ value: 1, rolledBack: false });
      expect(await insert(false)).toEqual({ value: 0, rolledBack: false });
    });
    test("statements a parent and its nested transaction issue together each count only their own rows", async () => {
      await db.execute(
        sql`CREATE TEMP TABLE measurement_queue_parent (id integer NOT NULL)`,
      );
      await db.execute(
        sql`CREATE TEMP TABLE measurement_queue_child (id integer NOT NULL)`,
      );
      try {
        const measured = await measureJobStatements({
          label: "concurrent nested writer",
          database: db,
          overTimeAllowance: () => false,
          run: async (database) =>
            await database.transaction(async (tx) => {
              // Issued together on one connection: each statement's readings
              // of the transaction's counters must enclose only itself.
              await Promise.all([
                tx.execute(
                  sql`INSERT INTO measurement_queue_parent SELECT n FROM generate_series(1, 10) n`,
                ),
                tx.transaction(async (child) => {
                  await child.execute(
                    sql`INSERT INTO measurement_queue_child SELECT n FROM generate_series(1, 20) n`,
                  );
                }),
                tx.execute(
                  sql`INSERT INTO measurement_queue_parent SELECT n FROM generate_series(1, 30) n`,
                ),
              ]);
            }),
        });
        expect(
          measured.statements
            .filter(({ query }) => query.text.startsWith("INSERT"))
            .map(({ query, rowsTouched }) => [
              /generate_series\(1, (\d+)\)/u.exec(query.text)?.at(1),
              rowsTouched,
            ])
            .toSorted(([left], [right]) => Number(left) - Number(right)),
        ).toEqual([
          ["10", 10],
          ["20", 20],
          ["30", 30],
        ]);
      } finally {
        await db.execute(
          sql`DROP TABLE measurement_queue_parent, measurement_queue_child`,
        );
      }
    });

    test("a parent statement issued beside a nested transaction never runs inside its savepoint", async () => {
      await db.execute(
        sql`CREATE TEMP TABLE measurement_queue_savepoint (id integer NOT NULL)`,
      );
      class NestedRollbackError extends Error {
        override readonly name = "NestedRollbackError";
      }
      try {
        const measured = await measureJobStatements({
          label: "parent statement beside a rolled-back nested transaction",
          database: db,
          overTimeAllowance: () => false,
          run: async (database) =>
            await database.transaction(async (tx) => {
              // The nested transaction starts first and rolls back; the
              // parent's insert, issued while it is open, must survive it.
              const [committed] = await Promise.all([
                tx
                  .transaction(async (child) => {
                    await child.execute(
                      sql`INSERT INTO measurement_queue_savepoint SELECT n FROM generate_series(1, 20) n`,
                    );
                    throw new NestedRollbackError();
                  })
                  .then(() => true)
                  .catch((error: unknown) => {
                    if (!(error instanceof NestedRollbackError)) {
                      throw error;
                    }
                    return false;
                  }),
                tx.execute(
                  sql`INSERT INTO measurement_queue_savepoint SELECT n FROM generate_series(1, 10) n`,
                ),
              ]);
              if (committed) {
                panic("The nested transaction committed");
              }
              return executedRows(
                await tx.execute(
                  sql`SELECT count(*)::int AS rows FROM measurement_queue_savepoint`,
                ),
              );
            }),
        });
        expect(measured.value).toEqual([{ rows: 10 }]);
        expect(
          measured.statements
            .filter(({ query }) => query.text.startsWith("INSERT"))
            .map(({ rowsTouched }) => rowsTouched)
            .toSorted((left, right) => left - right),
        ).toEqual([10, 20]);
      } finally {
        await db.execute(sql`DROP TABLE measurement_queue_savepoint`);
      }
    });
  },
);
