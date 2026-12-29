import { expect, test } from "bun:test";

import {
  collectUnusedClones,
  initializeCloneRegistry,
  trackClones,
} from "@stll/scripts/src/shared-test-clones";

import { withGatedTestClients } from "../src/tests/gated-test-database";
import { withIsolatedPostgresCluster } from "../src/tests/isolated-postgres-cluster";
import { workerDatabaseName } from "./postgres-test-workers";

// timeout: starts a disposable cluster and creates independent database clones
test.skipIf(process.env["STELLA_RUN_POSTGRES_TESTS"] !== "true")(
  "shared clone sweep needs registration, age, a quiet database and a released runner lock",
  async () => {
    await withIsolatedPostgresCluster(
      {
        prefix: "stella-clone-gc",
        database: "registry",
        user: "fixture",
        password: "fixture",
      },
      async (url) =>
        withGatedTestClients(url, async ({ openClient }) => {
          const gc = await openClient().sql.reserve();
          const runner = await openClient().sql.reserve();
          try {
            const parent = "stella_test_0123456789abcdef01234567";
            const clone = (worker: number) =>
              workerDatabaseName({
                template: parent,
                runId: "fixture",
                worker,
              });
            const orphan = clone(1);
            const fresh = clone(2);
            const legacy = clone(3);
            const busy = clone(4);
            const replacement = clone(5);
            await gc`CREATE SCHEMA stella_shared_test`;
            await gc`CREATE TABLE stella_shared_test.worktrees (database_name text PRIMARY KEY)`;
            await gc`INSERT INTO stella_shared_test.worktrees VALUES (${parent})`;
            await initializeCloneRegistry(gc);
            const record = await trackClones(runner, parent);
            if (!record) {
              throw new Error("Missing shared clone tracker");
            }
            const create = async (name: string) => {
              await gc.unsafe(`CREATE DATABASE "${name}"`);
            };
            const present = async (name: string) =>
              (await gc`SELECT 1 FROM pg_database WHERE datname = ${name}`)
                .length === 1;
            for (const name of [orphan, fresh, legacy, busy, replacement]) {
              await create(name);
              if (name !== legacy) {
                await record(name);
              }
            }
            await gc`UPDATE stella_shared_test.clones SET created_at=now()-interval '25 hours' WHERE database_name <> ${fresh}`;
            await gc.unsafe(`DROP DATABASE "${replacement}"`);
            await create(replacement);
            const busyUrl = new URL(url);
            busyUrl.pathname = busy;
            const client = openClient({ databaseUrl: busyUrl.toString() }).sql;
            await client`SELECT 1`;
            await collectUnusedClones(gc);
            expect(await present(orphan)).toBe(true);
            // Simulate abrupt runner loss, without executing any of its finally blocks.
            const [backend] = await runner`SELECT pg_backend_pid() AS pid`;
            await gc`SELECT pg_terminate_backend(${backend.pid}, 5000)`;
            await collectUnusedClones(gc);
            expect(await present(orphan)).toBe(false);
            for (const name of [fresh, legacy, busy, replacement]) {
              expect(await present(name)).toBe(true);
            }
            expect(await client`SELECT 1 AS alive`).toEqual([{ alive: 1 }]);
          } finally {
            await runner.release();
            await gc.release();
          }
        }),
    );
  },
  60_000,
);
