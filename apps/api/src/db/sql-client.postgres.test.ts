import { panic } from "better-result";
import type { SQL } from "bun";
import { describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { bigint, integer, pgTable } from "drizzle-orm/pg-core";

import { rejectionOf } from "@stll/property-testing/rejection";

import { jsonb } from "@/api/db/columns";
import { createDatabase } from "@/api/db/sql-client";
import { afterCommit } from "@/api/lib/idempotency/commit-effects";
import { withGatedTestClients } from "@/api/tests/gated-test-database";

const databaseUrl = process.env["DATABASE_URL"];
const enabled = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

// Above Number.MAX_SAFE_INTEGER: a string or Number decoding loses or reorders it.
const LARGE = 9_007_199_254_740_993n;

const int8Modes = pgTable("int8_modes", {
  asBigint: bigint("as_bigint", { mode: "bigint" }),
  asNumber: bigint("as_number", { mode: "number" }),
});

const jsonbValues = pgTable("jsonb_values", {
  id: integer("id").primaryKey(),
  value: jsonb("value").notNull(),
});

describe.skipIf(!enabled)("int8 decoding with PostgreSQL", () => {
  test("raw client reads decode every int8 as BigInt", async () => {
    if (databaseUrl === undefined) {
      throw new TypeError("DATABASE_URL required");
    }
    await withGatedTestClients(databaseUrl, async ({ openClient }) => {
      const client = openClient({ max: 1 }).sql;
      // An aggregate without GROUP BY returns exactly one row.
      const [row] = await client<
        [{ small: bigint; ten: bigint; large: bigint; rows: bigint }]
      >`SELECT 9::int8 AS small, 10::int8 AS ten, ${LARGE.toString()}::int8 AS large, count(*) AS rows FROM (VALUES (1), (2)) AS v(x)`;
      expect(row).toEqual({ small: 9n, ten: 10n, large: LARGE, rows: 2n });
      expect(row.ten > row.small).toBe(true);
    });
  });

  test("raw drizzle executes decode int8 and timestamptz as the client does", async () => {
    if (databaseUrl === undefined) {
      throw new TypeError("DATABASE_URL required");
    }
    await withGatedTestClients(databaseUrl, async ({ openClient }) => {
      const client = openClient({ max: 1 }).sql;
      const db = createDatabase({ client });
      // Raw results carry no column codecs; they decode by the client's own
      // options, so int8 stays a BigInt rather than a lexically ordered string.
      const [row] = await db.execute<{
        ten: unknown;
        large: unknown;
        at: unknown;
      }>(
        sql`SELECT 10::int8 AS ten, ${LARGE.toString()}::int8 AS large, '2026-01-02T03:04:05.678Z'::timestamptz AS at`,
      );
      expect(row?.ten).toBe(10n);
      expect(row?.large).toBe(LARGE);
      expect(row?.at).toBeInstanceOf(Date);
      expect(row?.at instanceof Date ? row.at.toISOString() : null).toBe(
        "2026-01-02T03:04:05.678Z",
      );
    });
  });

  test("jsonb values round-trip on the real engine", async () => {
    if (databaseUrl === undefined) {
      throw new TypeError("DATABASE_URL required");
    }
    await withGatedTestClients(databaseUrl, async ({ openClient }) => {
      const client = openClient({ max: 1 }).sql;
      const db = createDatabase({ client });
      await db.execute(
        sql`CREATE TEMP TABLE jsonb_values (id int PRIMARY KEY, value jsonb NOT NULL)`,
      );
      const values = [
        { nested: { list: [1, "two", null] } },
        ["a", 2, true],
        "text",
        7,
        false,
      ];
      await db
        .insert(jsonbValues)
        .values(values.map((value, index) => ({ id: index, value })));
      const rows = await db
        .select({ value: jsonbValues.value })
        .from(jsonbValues)
        .orderBy(jsonbValues.id);
      expect(rows.map((row) => row.value)).toEqual(values);
    });
  });

  test("drizzle columns decode int8 to their declared mode", async () => {
    if (databaseUrl === undefined) {
      throw new TypeError("DATABASE_URL required");
    }
    await withGatedTestClients(databaseUrl, async ({ openClient }) => {
      const client = openClient({ max: 1 }).sql;
      const db = createDatabase({ client });
      await db.execute(
        sql`CREATE TEMP TABLE int8_modes (as_bigint int8, as_number int8)`,
      );
      await db.insert(int8Modes).values([
        { asBigint: 9n, asNumber: 9 },
        { asBigint: LARGE, asNumber: 10 },
      ]);
      const rows = await db
        .select()
        .from(int8Modes)
        .orderBy(int8Modes.asBigint);
      expect(rows).toEqual([
        { asBigint: 9n, asNumber: 9 },
        { asBigint: LARGE, asNumber: 10 },
      ]);
      // mode number refuses a value it cannot represent exactly.
      await db.execute(
        sql`UPDATE int8_modes SET as_number = ${LARGE.toString()}::int8`,
      );
      const refused = await rejectionOf(db.select().from(int8Modes));
      expect(String(refused)).toContain("not a safe integer");
    });
  });
});

describe.skipIf(!enabled)("transaction commit effects with PostgreSQL", () => {
  // createSqlClient installs the scopes, so a dedicated maintenance
  // connection, a script or a worker's own client gets them as the pools do.
  const withPlainClient = async (run: (client: SQL) => Promise<void>) => {
    if (databaseUrl === undefined) {
      throw new TypeError("DATABASE_URL required");
    }
    await withGatedTestClients(databaseUrl, async ({ openClient }) => {
      await run(openClient({ max: 1 }).sql);
    });
  };

  test("a transaction defers its effects until COMMIT and drops them on ROLLBACK", async () => {
    await withPlainClient(async (client) => {
      const ran: string[] = [];
      await client.begin(async (tx) => {
        await tx`SELECT 1`;
        afterCommit(() => {
          ran.push("committed");
        });
        expect(ran).toEqual([]);
      });
      expect(ran).toEqual(["committed"]);
      await rejectionOf(
        client.begin(async (tx) => {
          await tx`SELECT 1`;
          afterCommit(() => {
            ran.push("rolled back");
          });
          panic("refused");
        }),
      );
      expect(ran).toEqual(["committed"]);
    });
  });

  test("a reserved session and a savepoint open their own scopes", async () => {
    await withPlainClient(async (client) => {
      const ran: string[] = [];
      const session = await client.reserve();
      try {
        await session.begin(async (tx) => {
          await rejectionOf(
            tx.savepoint(async (savepoint) => {
              await savepoint`SELECT 1`;
              afterCommit(() => {
                ran.push("rolled-back savepoint");
              });
              panic("refused");
            }),
          );
          await tx.savepoint(async (savepoint) => {
            await savepoint`SELECT 1`;
            afterCommit(() => {
              ran.push("released savepoint");
            });
          });
          expect(ran).toEqual([]);
        });
      } finally {
        await session.release();
      }
      expect(ran).toEqual(["released savepoint"]);
    });
  });

  test("drizzle transactions on the client defer their effects too", async () => {
    await withPlainClient(async (client) => {
      const db = createDatabase({ client });
      const ran: string[] = [];
      await db.transaction(async (tx) => {
        await tx.execute(sql`SELECT 1`);
        await rejectionOf(
          tx.transaction(async (nested) => {
            await nested.execute(sql`SELECT 1`);
            afterCommit(() => {
              ran.push("rolled-back savepoint");
            });
            panic("refused");
          }),
        );
        afterCommit(() => {
          ran.push("transaction");
        });
        expect(ran).toEqual([]);
      });
      expect(ran).toEqual(["transaction"]);
    });
  });
});
