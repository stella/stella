/**
 * A run records itself before it reads the matter's columns. Whoever changes a
 * column together with its cells holds the matter's key, so a run either is
 * there for them to see or reads what they left.
 */

import { panic, Result } from "better-result";
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { eq, sql } from "drizzle-orm";

import { dbClock } from "@stll/test-kit/db";

import { organization, user } from "@/api/db/auth-schema";
import type { rootDb } from "@/api/db/root";
import { extractionRuns, properties, workspaces } from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { lockWorkspaceLifecycle } from "@/api/lib/db/aggregate-lock";
import { createExtractionRunStore } from "@/api/lib/extraction-runs/store";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import type {
  GatedTestClientScope,
  GatedTestDb,
} from "@/api/tests/gated-test-database";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { waitUntilBlockingAny } from "@/api/tests/helpers/wait-for-blocked-pid";

// timeout: each test opens its own PostgreSQL connections.
setDefaultTimeout(60_000);

const databaseUrl = process.env["DATABASE_URL"];
const runPostgresTests = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

type Client = ReturnType<GatedTestClientScope["openClient"]>;

type Scene = {
  client: Client;
  holder: Client;
  columnId: SafeId<"property">;
  record: () => Promise<unknown>;
  workspaceId: SafeId<"workspace">;
};

const withMatter = async (run: (scene: Scene) => Promise<void>) => {
  await withGatedTestClients(
    databaseUrl ?? panic("DATABASE_URL required"),
    async ({ openClient }) => {
      const client = openClient();
      const { db } = client;
      const organizationId = mintAuthProviderId<"organization">();
      const userId = mintAuthProviderId<"user">();
      const workspaceId = createSafeId<"workspace">();
      const columnId = createSafeId<"property">();
      await db.insert(organization).values({
        id: organizationId,
        name: "Recorded runs",
        slug: organizationId,
        createdAt: dbClock.now(),
      });
      await db.insert(user).values({
        id: userId,
        name: "Reviewer",
        email: `${userId}@example.test`,
      });
      try {
        await db.insert(workspaces).values({
          id: workspaceId,
          organizationId,
          name: "Recorded runs matter",
          reference: workspaceId,
        });
        await db.insert(properties).values({
          id: columnId,
          workspaceId,
          name: "Before",
          status: "fresh",
          content: { version: 1, type: "text" },
          tool: { version: 1, type: "manual-input" },
        });
        const store = createExtractionRunStore(
          asTestRaw<typeof rootDb>(openClient({ max: 1 }).db),
        );
        await run({
          client,
          holder: openClient({ max: 1 }),
          columnId,
          record: async () =>
            await store.create({
              id: createSafeId<"extractionRun">(),
              organizationId,
              workspaceId,
              requestedBy: userId,
              scope: "workspace",
            }),
          workspaceId,
        });
      } finally {
        await deleteOrganizationsForTest(db, [organizationId]);
        await db.delete(user).where(eq(user.id, userId));
      }
    },
  );
};

const countRuns = async ({ client, workspaceId }: Scene) =>
  await client.db.$count(
    extractionRuns,
    eq(extractionRuns.workspaceId, workspaceId),
  );

const columnName = async ({ client, columnId }: Scene) =>
  (
    await client.db
      .select({ name: properties.name })
      .from(properties)
      .where(eq(properties.id, columnId))
  ).at(0)?.name;

const sessionPid = async (db: GatedTestDb) =>
  (await db.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`)).at(0)
    ?.pid ?? panic("The session has no process");

/** Changes the column under the matter's key and keeps it until `release`. */
const holdMatter = async ({ holder, columnId, workspaceId }: Scene) => {
  const pid = await sessionPid(holder.db);
  const held = Promise.withResolvers<undefined>();
  const release = Promise.withResolvers<undefined>();
  const over = holder.db.transaction(async (tx) => {
    await lockWorkspaceLifecycle(tx, workspaceId);
    await tx
      .update(properties)
      .set({ name: "After" })
      .where(eq(properties.id, columnId));
    held.resolve(undefined);
    await release.promise;
  });
  await Promise.race([held.promise, over]);
  return {
    pid,
    release: async () => {
      release.resolve(undefined);
      await over;
    },
  };
};

if (databaseUrl && runPostgresTests) {
  test("a run that starts during a change of the matter reads what it left", async () => {
    await withMatter(async (scene) => {
      const matter = await holdMatter(scene);
      try {
        const recorded = scene.record().then(async () => columnName(scene));
        expect(await waitUntilBlockingAny(scene.client.sql, matter.pid)).toBe(
          true,
        );
        expect(await countRuns(scene)).toBe(0);
        await matter.release();
        expect(await recorded).toBe("After");
        expect(await countRuns(scene)).toBe(1);
      } finally {
        await matter.release();
      }
    });
  });

  test("a run and a change at the same moment never miss each other", async () => {
    await withMatter(async (scene) => {
      const { client, holder, columnId, record, workspaceId } = scene;
      /** Changes the column unless the matter has a run. */
      const change = async () =>
        await holder.db.transaction(async (tx) => {
          await lockWorkspaceLifecycle(tx, workspaceId);
          const runs = await tx.$count(
            extractionRuns,
            eq(extractionRuns.workspaceId, workspaceId),
          );
          if (runs > 0) {
            return "refused";
          }
          // As long as a change that rewrites the column's cells as well.
          for (let step = 0; step < 5; step += 1) {
            // db-await-in-loop: five round trips stand for the cells.
            await tx.execute(sql`SELECT 1`);
          }
          await tx
            .update(properties)
            .set({ name: "After" })
            .where(eq(properties.id, columnId));
          return "changed";
        });
      const start = async () => {
        await record();
        return await columnName(scene);
      };
      const missed: number[] = [];
      for (let round = 0; round < 50; round += 1) {
        // db-await-in-loop: each round races once on a matter put back first.
        await client.db
          .delete(extractionRuns)
          .where(eq(extractionRuns.workspaceId, workspaceId));
        // db-await-in-loop: see above.
        await client.db
          .update(properties)
          .set({ name: "Before" })
          .where(eq(properties.id, columnId));
        const runFirst = round % 2 === 0;
        const first = runFirst ? start() : change();
        // A little later each time, so the second meets every step of the first.
        const later = async () => {
          for (let step = 0; step < Math.floor(round / 2) % 5; step += 1) {
            // db-await-in-loop: each round trip moves the second one step back.
            await client.db.execute(sql`SELECT 1`);
          }
          return await (runFirst ? change() : start());
        };
        const second = later();
        // db-await-in-loop: see above.
        const outcome = await Promise.all([first, second]);
        if (outcome.includes("changed") && outcome.includes("Before")) {
          missed.push(round);
        }
      }
      expect(missed).toEqual([]);
    });
  });

  test("a run that cannot be recorded in time is not recorded at all", async () => {
    await withMatter(async (scene) => {
      const matter = await holdMatter(scene);
      try {
        const recorded = await Result.tryPromise({
          try: scene.record,
          catch: (cause) => cause,
        });
        expect(recorded.isErr()).toBe(true);
      } finally {
        await matter.release();
      }
      expect(await countRuns(scene)).toBe(0);
      // The same connection records the next one: nothing of the wait is left.
      expect(await scene.record()).toBe("planning");
      expect(await countRuns(scene)).toBe(1);
    });
  });
} else {
  describe.skip("recording a run on PostgreSQL", () => {
    test("requires DATABASE_URL and STELLA_RUN_POSTGRES_TESTS=true", () => {});
  });
}
