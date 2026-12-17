import { afterAll, afterEach, beforeAll, beforeEach } from "bun:test";

import {
  capturePgliteDatabaseBaseline,
  createTestPglite,
  type PgliteDatabaseBaseline,
  resetPgliteDatabase,
} from "@/api/tests/pglite-test-db";

type Client = Awaited<ReturnType<typeof createTestPglite>>;

type LegacyProjectionDatabaseOptions = {
  connect: (client: Client) => Promise<void>;
  installProjectionDdl: (withServedCopyGuard: boolean) => Promise<void>;
  seed: () => Promise<void>;
};

/**
 * Reuse one PGlite instance per group with stable guards. A migration replay
 * replaces function bodies that a row reset cannot restore, so those cases
 * still start from the original test database each time.
 */
export const legacyProjectionDatabase =
  ({ connect, installProjectionDdl, seed }: LegacyProjectionDatabaseOptions) =>
  (schema: "current" | "migration") => {
    let client: Client;
    const open = async () => {
      client = await createTestPglite();
      await connect(client);
    };
    const close = async () => await client.close();

    if (schema === "migration") {
      beforeEach(async () => {
        await open();
        await seed();
      });
      afterEach(close);
      return;
    }

    let baseline: PgliteDatabaseBaseline;
    beforeAll(async () => {
      await open();
      await installProjectionDdl(true);
      baseline = await capturePgliteDatabaseBaseline(client);
    });
    beforeEach(async () => {
      await resetPgliteDatabase(client, baseline);
      await seed();
    });
    afterAll(close);
  };
