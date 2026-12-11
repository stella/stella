import { panic } from "better-result";
import type { SQL } from "bun";
import { expect } from "bun:test";

import { withGatedTestClients } from "@/api/tests/gated-test-database";
import type { GatedTestDb } from "@/api/tests/gated-test-database";
import { withScratchDatabase } from "@/api/tests/scratch-database";

/** Every migration that defines the indicator function, oldest first. */
const INDICATOR_MIGRATIONS = [
  "20261003123600_database_load_indicators",
  "20261211175730_database_load_indicators_vacuum_age",
] as const;

/**
 * The statements that install the indicator function as the migrations
 * leave it, in order, and the body the newest one gives it.
 */
export const readDatabaseLoadIndicatorMigrations = async () => {
  const texts = await Promise.all(
    INDICATOR_MIGRATIONS.map(
      async (name) =>
        await Bun.file(
          new URL(`../../drizzle/${name}/migration.sql`, import.meta.url),
        ).text(),
    ),
  );
  return {
    statements: texts.flatMap((text) =>
      text
        .split("--> statement-breakpoint")
        .filter((statement) => statement.trim().length > 0),
    ),
    definition:
      texts.at(-1)?.split("AS $$").at(1)?.split("$$;").at(0) ??
      panic("The newest indicator migration holds no function body"),
  };
};

type IndicatorFixture = {
  client: SQL;
  db: GatedTestDb;
  /** The function body the migrations install. */
  definition: string;
  /** The migrations' statements, in order, to install the function again. */
  statements: readonly string[];
  unrelatedRole: string;
};

/** template0 ensures this test cannot reuse a previously installed definer. */
export const withFreshIndicatorDatabase = async (
  databaseUrl: string,
  work: (fixture: IndicatorFixture) => Promise<void>,
) => {
  await withGatedTestClients(databaseUrl, async ({ openClient }) => {
    const admin = openClient().sql;
    const suffix = Bun.randomUUIDv7().replaceAll("-", "");
    const unrelatedRole = `load_unrelated_${suffix}`;
    await admin.unsafe(
      `CREATE ROLE ${unrelatedRole} NOLOGIN NOSUPERUSER NOBYPASSRLS NOINHERIT; GRANT ${unrelatedRole} TO CURRENT_USER WITH INHERIT TRUE, SET TRUE`,
    );
    try {
      await withScratchDatabase(databaseUrl, "load_indicator", async (url) => {
        await withGatedTestClients(url, async (scope) => {
          // The lane fixture holds one connection while corpus work uses the other.
          const { sql: client, db } = scope.openClient({ max: 2 });
          await client.unsafe(
            `GRANT CREATE ON SCHEMA public TO ${unrelatedRole}`,
          );
          const absent = (
            await client.unsafe<{ absent: boolean }[]>(
              "SELECT to_regprocedure('public.stella_database_load_indicators(regclass)') IS NULL AS absent",
            )
          ).at(0);
          expect(absent?.absent).toBe(true);
          const { statements, definition } =
            await readDatabaseLoadIndicatorMigrations();
          await client.begin(async (tx) => {
            for (const statement of statements) {
              await tx.unsafe(statement);
            }
          });
          await work({ client, db, definition, statements, unrelatedRole });
        });
      });
    } finally {
      await admin.unsafe(`DROP ROLE ${unrelatedRole}`);
    }
  });
};
