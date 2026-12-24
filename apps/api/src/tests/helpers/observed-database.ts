import type { SQL } from "bun";

import { openObserverClient } from "@/api/tests/gated-test-database";
import { heldTestDb } from "@/api/tests/security/test-utils";

import type { DatabaseObserver } from "./committed-writes";

type ObservedDatabase = {
  close: () => Promise<void>;
  observe: DatabaseObserver;
};

export const postgresObserver =
  (client: SQL): DatabaseObserver =>
  async (statement, prelude) => {
    if (prelude === undefined) {
      return await client.unsafe(statement);
    }
    const connection = await client.reserve();
    try {
      await connection.unsafe(`BEGIN; ${prelude}`);
      return await connection.unsafe(statement);
    } finally {
      await connection.unsafe("ROLLBACK");
      await connection.release();
    }
  };

export const currentTestDatabase =
  async (): Promise<ObservedDatabase | null> => {
    if (process.env["STELLA_RUN_POSTGRES_TESTS"] === "true") {
      const client = openObserverClient(process.env["DATABASE_URL"] ?? "");
      return {
        close: async () => {
          await client.close();
        },
        observe: postgresObserver(client),
      };
    }
    const testDb = await heldTestDb();
    return testDb === null
      ? null
      : {
          close: async () => undefined,
          // Past the statement log: a budget counts what the product runs.
          observe: async (statement) =>
            (await testDb.$client.query<Record<string, unknown>>(statement))
              .rows,
        };
  };
