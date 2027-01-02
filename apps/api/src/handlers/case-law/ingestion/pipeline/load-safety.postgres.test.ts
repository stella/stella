import { describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";

import { rootDb } from "@/api/db/root";
import {
  readCaseLawLoadDatabaseLoginPosture,
  verifyCaseLawLoadDatabaseLoginPosture,
} from "@/api/handlers/case-law/ingestion/pipeline/load-safety";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import { withIsolatedPostgresCluster } from "@/api/tests/isolated-postgres-cluster";

const runPostgresTests = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

if (!runPostgresTests) {
  describe.skip("case-law load login posture on real PostgreSQL", () => {
    test("requires STELLA_RUN_POSTGRES_TESTS=true", () => {
      expect(runPostgresTests).toBe(false);
    });
  });
} else {
  describe("case-law load login posture on real PostgreSQL", () => {
    test("refuses the migrated table-owner login and unset expected login", async () => {
      const [current] = await rootDb.execute<{ name: string }>(
        sql`SELECT SESSION_USER::text AS name`,
      );
      const loginName = current?.name;
      expect(loginName).toBeDefined();

      const posture = await readCaseLawLoadDatabaseLoginPosture(rootDb);
      expect(posture).toBeDefined();
      expect(posture?.loginName).toBe(loginName);
      expect(posture?.ownedPolicyTables).toBeGreaterThan(0);

      expect(
        (
          await verifyCaseLawLoadDatabaseLoginPosture(rootDb, loginName)
        ).isErr(),
      ).toBe(true);
      expect(
        (
          await verifyCaseLawLoadDatabaseLoginPosture(rootDb, undefined)
        ).isErr(),
      ).toBe(true);
      expect(
        (await verifyCaseLawLoadDatabaseLoginPosture(rootDb, "")).isErr(),
      ).toBe(true);
    });

    // timeout: initializes and tears down an isolated PostgreSQL cluster for role checks.
    test("refuses policy table owners, rds_superuser, CREATEROLE, CREATEDB, BYPASSRLS, and superuser directly and by membership", async () => {
      await withIsolatedPostgresCluster(
        {
          prefix: "load-login-posture",
          database: "stella",
          user: "fixture_admin",
          password: "fixture",
        },
        async (adminUrl) => {
          await withGatedTestClients(adminUrl, async ({ openClient }) => {
            const admin = openClient().sql;
            await admin.unsafe(`
              REVOKE CREATE ON SCHEMA public FROM PUBLIC;
              CREATE ROLE stella_ingestion NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION;
              CREATE ROLE load_worker LOGIN PASSWORD 'fixture' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION;
              GRANT stella_ingestion TO load_worker WITH INHERIT FALSE, SET TRUE;

              CREATE ROLE rds_superuser NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION;
              CREATE ROLE policy_table_owner NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION;
              CREATE ROLE role_with_createrole NOLOGIN NOSUPERUSER NOCREATEDB CREATEROLE NOBYPASSRLS NOREPLICATION;
              CREATE ROLE role_with_createdb NOLOGIN NOSUPERUSER CREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION;
              CREATE ROLE role_with_bypassrls NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE BYPASSRLS NOREPLICATION;
              CREATE ROLE role_with_superuser NOLOGIN SUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION;

              CREATE TABLE public.guarded_items (id integer primary key);
              ALTER TABLE public.guarded_items ENABLE ROW LEVEL SECURITY;
              ALTER TABLE public.guarded_items OWNER TO policy_table_owner;
            `);

            const workerUrl = new URL(adminUrl);
            workerUrl.username = "load_worker";
            workerUrl.password = "fixture";
            const { db: workerDb } = openClient({
              databaseUrl: workerUrl.href,
            });

            // Clean non-owner runtime login passes when expectedLogin matches,
            // including inside a transaction that has assumed stella_ingestion.
            expect(
              (
                await verifyCaseLawLoadDatabaseLoginPosture(
                  workerDb,
                  "load_worker",
                )
              ).isOk(),
            ).toBe(true);
            await workerDb.transaction(async (tx) => {
              await tx.execute(sql`SET LOCAL ROLE stella_ingestion`);
              expect(
                (
                  await verifyCaseLawLoadDatabaseLoginPosture(tx, "load_worker")
                ).isOk(),
              ).toBe(true);
            });

            // Unset, empty, or mismatched expectedLogin is always refused.
            expect(
              (
                await verifyCaseLawLoadDatabaseLoginPosture(workerDb, undefined)
              ).isErr(),
            ).toBe(true);
            expect(
              (
                await verifyCaseLawLoadDatabaseLoginPosture(workerDb, "")
              ).isErr(),
            ).toBe(true);
            expect(
              (
                await verifyCaseLawLoadDatabaseLoginPosture(
                  workerDb,
                  "other_login",
                )
              ).isErr(),
            ).toBe(true);

            // Direct attributes: CREATEROLE, CREATEDB, BYPASSRLS, SUPERUSER.
            for (const { grant, revoke } of [
              { grant: "CREATEROLE", revoke: "NOCREATEROLE" },
              { grant: "CREATEDB", revoke: "NOCREATEDB" },
              { grant: "BYPASSRLS", revoke: "NOBYPASSRLS" },
              { grant: "SUPERUSER", revoke: "NOSUPERUSER" },
            ]) {
              await admin.unsafe(`ALTER ROLE load_worker ${grant}`);
              expect(
                (
                  await verifyCaseLawLoadDatabaseLoginPosture(
                    workerDb,
                    "load_worker",
                  )
                ).isErr(),
              ).toBe(true);
              await admin.unsafe(`ALTER ROLE load_worker ${revoke}`);
              expect(
                (
                  await verifyCaseLawLoadDatabaseLoginPosture(
                    workerDb,
                    "load_worker",
                  )
                ).isOk(),
              ).toBe(true);
            }

            // Direct ownership of an RLS policy table.
            await admin.unsafe(
              "ALTER TABLE public.guarded_items OWNER TO load_worker",
            );
            const ownerPosture =
              await readCaseLawLoadDatabaseLoginPosture(workerDb);
            expect(ownerPosture?.ownedPolicyTables).toBe(1);
            expect(
              (
                await verifyCaseLawLoadDatabaseLoginPosture(
                  workerDb,
                  "load_worker",
                )
              ).isErr(),
            ).toBe(true);
            await admin.unsafe(
              "ALTER TABLE public.guarded_items OWNER TO policy_table_owner",
            );
            expect(
              (
                await verifyCaseLawLoadDatabaseLoginPosture(
                  workerDb,
                  "load_worker",
                )
              ).isOk(),
            ).toBe(true);

            // Membership (both INHERIT FALSE + SET TRUE and INHERIT TRUE):
            // policy table owner, rds_superuser, CREATEROLE, CREATEDB, BYPASSRLS, SUPERUSER.
            for (const role of [
              "policy_table_owner",
              "rds_superuser",
              "role_with_createrole",
              "role_with_createdb",
              "role_with_bypassrls",
              "role_with_superuser",
            ]) {
              for (const grantOptions of [
                "WITH INHERIT FALSE, SET TRUE",
                "WITH INHERIT TRUE, SET FALSE",
              ]) {
                await admin.unsafe(
                  `GRANT ${role} TO load_worker ${grantOptions}`,
                );
                expect(
                  (
                    await verifyCaseLawLoadDatabaseLoginPosture(
                      workerDb,
                      "load_worker",
                    )
                  ).isErr(),
                ).toBe(true);
                await admin.unsafe(`REVOKE ${role} FROM load_worker`);
              }
              expect(
                (
                  await verifyCaseLawLoadDatabaseLoginPosture(
                    workerDb,
                    "load_worker",
                  )
                ).isOk(),
              ).toBe(true);
            }

            // Direct login named rds_superuser is also refused even without elevated attributes.
            await admin.unsafe(
              "ALTER ROLE rds_superuser LOGIN PASSWORD 'fixture'",
            );
            const rdsSuperUrl = new URL(adminUrl);
            rdsSuperUrl.username = "rds_superuser";
            rdsSuperUrl.password = "fixture";
            const { db: rdsSuperDb } = openClient({
              databaseUrl: rdsSuperUrl.href,
            });
            const rdsPosture =
              await readCaseLawLoadDatabaseLoginPosture(rdsSuperDb);
            expect(rdsPosture?.hasRdsSuperuser).toBe(true);
            expect(
              (
                await verifyCaseLawLoadDatabaseLoginPosture(
                  rdsSuperDb,
                  "rds_superuser",
                )
              ).isErr(),
            ).toBe(true);
          });
        },
      );
    }, 600_000);
  });
}
