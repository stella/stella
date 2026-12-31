/** Two moves between the same two matters, in opposite directions, at once. */
import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";

import { dbClock } from "@stll/test-kit/db";

import { organization, user } from "@/api/db/auth-schema";
import type { SafeDb } from "@/api/db/safe-db";
import {
  documentCounters,
  entities,
  entityVersions,
  fields,
  properties,
  workspaces,
} from "@/api/db/schema";
import { createSafeDb, markRlsDatabase } from "@/api/db/scoped";
import { envBase } from "@/api/env-base";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { createFileKey } from "@/api/lib/file-key";
import { allocateFileObject } from "@/api/lib/files/file-object-ids";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import {
  type GatedTestDb,
  withGatedTestClients,
} from "@/api/tests/gated-test-database";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import {
  isWaiting,
  openWork,
  waitUntilWaitingOrSettled,
} from "@/api/tests/helpers/open-work";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

import { createCopyToWorkspace } from "./copy";
import { copyFileObjects } from "./copy-utils";

const databaseUrl = process.env["DATABASE_URL"];
const runPostgresTests = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";
const noAudit = async () => undefined;

type FileUsageDb = NonNullable<
  Parameters<typeof copyFileObjects>[0]["fileUsageDb"]
>;

type Owner = {
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
};

const seedMatter = async (
  db: GatedTestDb,
  fake: ReturnType<typeof startFakeS3>,
  { organizationId, name }: Pick<Owner, "organizationId"> & { name: string },
) => {
  const workspaceId = createSafeId<"workspace">();
  const propertyId = createSafeId<"property">();
  const documentId = createSafeId<"entity">();
  const versionId = createSafeId<"entityVersion">();
  const fileId = allocateFileObject();
  await db
    .insert(workspaces)
    .values({ id: workspaceId, organizationId, name, reference: name });
  await db.insert(properties).values({
    id: propertyId,
    workspaceId,
    name: "File",
    content: { type: "file", version: 1 },
    tool: { type: "manual-input", version: 1 },
    status: "fresh",
    system: true,
    kinds: ["document"],
  });
  await db.insert(entities).values({
    id: documentId,
    workspaceId,
    kind: "document",
    name: `${name}.txt`,
    docSequence: 1,
  });
  await db.insert(documentCounters).values({
    id: createSafeId<"documentCounter">(),
    workspaceId,
    lastValue: 1,
  });
  await db.insert(entityVersions).values({
    id: versionId,
    entityId: documentId,
    workspaceId,
    versionNumber: 1,
  });
  await db.insert(fields).values({
    id: createSafeId<"field">(),
    entityVersionId: versionId,
    workspaceId,
    propertyId,
    content: {
      type: "file",
      version: 1,
      id: fileId,
      fileName: `${name}.txt`,
      mimeType: "text/plain",
      sizeBytes: 8,
      encrypted: false,
      sha256Hex: "a".repeat(64),
      pdfFileId: null,
    },
  });
  await db
    .update(entities)
    .set({ currentVersionId: versionId })
    .where(eq(entities.id, documentId));
  fake.put(
    envBase.S3_BUCKET,
    createFileKey({
      organizationId,
      workspaceId,
      fileId,
      mimeType: "text/plain",
    }),
    "original",
    "text/plain",
  );
  return { workspaceId, documentId };
};

type Matter = Awaited<ReturnType<typeof seedMatter>>;

type StartMoveOptions = Owner & {
  /** One connection of its own, so its wait can be told from the other's. */
  mover: GatedTestDb;
  files: GatedTestDb;
  source: Matter;
  target: Matter;
};

const startMove = async ({
  mover,
  files,
  source,
  target,
  organizationId,
  userId,
}: StartMoveOptions) => {
  const [session] = await mover.execute<{ pid: number }>(
    sql`SELECT pg_backend_pid() AS pid`,
  );
  const fileUsageDb: FileUsageDb = {
    transaction: async (run) =>
      await asTestRaw<FileUsageDb>(files).transaction(run),
  };
  const endpoint = createCopyToWorkspace({
    copyFileObjects: async (options) =>
      await copyFileObjects({ ...options, fileUsageDb }),
    enqueueDocumentProcessingRun: async () => undefined,
    enqueueEntitySearchRepairs: async () => undefined,
    enqueueImageThumbnailOrMarkFailed: async () => undefined,
    enqueuePdfDerivativeOrMarkFailed: async () => undefined,
    enqueueWorkspaceSearchRepairs: async () => undefined,
    flushEntitySearchRepairs: async () => ({ failed: 0, repaired: 0 }),
    flushWorkspaceSearchRepairs: async () => ({ failed: 0, repaired: 0 }),
    requestNativeExtractionRuns: async () => [],
  });
  return {
    pid: session?.pid ?? panic("No backend pid"),
    done: endpoint.handler(
      asTestRaw<Parameters<typeof endpoint.handler>[0]>({
        workspaceId: source.workspaceId,
        user: { id: userId, email: `${userId}@example.test` },
        session: { activeOrganizationId: organizationId },
        memberRole: sessionMemberRole("owner"),
        body: {
          entityId: source.documentId,
          targetWorkspaceId: target.workspaceId,
          targetParentId: null,
          deleteSource: true,
        },
        request: new Request("https://example.test/transfer"),
        route:
          "/v1/entities/:workspaceId/copy-to-workspace" satisfies ApiRoutePath,
        safeDb: asTestRaw<SafeDb>(
          createSafeDb(
            markRlsDatabase(mover),
            [source.workspaceId, target.workspaceId],
            organizationId,
            userId,
          ),
        ),
        recordAuditEvent: noAudit,
        createAuditRecorder: () => noAudit,
        getWorkspaceAccess: async () => ({
          id: target.workspaceId,
          status: "active",
        }),
      }),
    ),
  };
};

if (!databaseUrl || !runPostgresTests) {
  describe.skip("crossing moves against Postgres", () => {
    test("requires STELLA_RUN_POSTGRES_TESTS=true and DATABASE_URL", () => {
      expect(runPostgresTests && Boolean(databaseUrl)).toBe(false);
    });
  });
} else {
  type OpenClient = Parameters<
    Parameters<typeof withGatedTestClients>[1]
  >[0]["openClient"];
  type TwoMatters = {
    db: GatedTestDb;
    openClient: OpenClient;
    fake: ReturnType<typeof startFakeS3>;
    owner: Owner & { files: GatedTestDb };
    older: Matter;
    newer: Matter;
  };

  /** Two matters of one owner, each with a document, for as long as `run`. */
  const withTwoMatters = async (run: (matters: TwoMatters) => Promise<void>) =>
    await withGatedTestClients(databaseUrl, async ({ openClient }) => {
      const { db } = openClient();
      const organizationId = mintAuthProviderId<"organization">();
      const userId = mintAuthProviderId<"user">();
      const fake = startFakeS3();
      await db.insert(organization).values({
        id: organizationId,
        name: "Crossing moves",
        slug: organizationId,
        createdAt: dbClock.now(),
      });
      await db.insert(user).values({
        id: userId,
        name: "Transfer user",
        email: `${userId}@example.test`,
      });
      try {
        const older = await seedMatter(db, fake, {
          organizationId,
          name: "Older",
        });
        const newer = await seedMatter(db, fake, {
          organizationId,
          name: "Newer",
        });
        await run({
          db,
          openClient,
          fake,
          owner: { organizationId, userId, files: db },
          older,
          newer,
        });
      } finally {
        fake.stop();
        await deleteOrganizationsForTest(db, [organizationId]);
        await db.delete(user).where(eq(user.id, userId));
      }
    });

  const namesIn = async (db: GatedTestDb, { workspaceId }: Matter) =>
    (
      await db
        .select({ name: entities.name })
        .from(entities)
        .where(eq(entities.workspaceId, workspaceId))
    ).map(({ name }) => name);

  // timeout: two whole moves over Postgres and fake storage, each waiting for the other's matters.
  test("two documents that swap matters at the same time both arrive", async () => {
    await withTwoMatters(
      async ({ db, openClient, fake, owner, older, newer }) => {
        const holder = openClient();
        expect(older.workspaceId < newer.workspaceId).toBe(true);
        const copies = [older, newer].map(({ workspaceId }) =>
          fake.holdNext({ method: "COPY", keyIncludes: workspaceId }),
        );
        const moves = [
          await startMove({
            ...owner,
            mover: openClient({ max: 1 }).db,
            source: older,
            target: newer,
          }),
          await startMove({
            ...owner,
            mover: openClient({ max: 1 }).db,
            source: newer,
            target: older,
          }),
        ];
        await Promise.all(copies.map(async ({ reached }) => await reached));
        // Neither move can finish before the other has begun to wait.
        const held = openWork(
          holder.db,
          async (tx) =>
            await tx
              .select({ id: workspaces.id })
              .from(workspaces)
              .where(eq(workspaces.id, older.workspaceId))
              .for("no key update"),
        );
        try {
          await held.worked;
          for (const { release } of copies) {
            release();
          }
          for (const { pid, done } of moves) {
            await waitUntilWaitingOrSettled(db, {
              waits: isWaiting(pid),
              settles: done,
            });
            expect(Bun.peek.status(done)).toBe("pending");
          }
        } finally {
          await held.finish();
        }
        for (const { done } of moves) {
          expect(await done).toHaveProperty("entityId");
        }
        expect(await namesIn(db, older)).toEqual(["Newer.txt"]);
        expect(await namesIn(db, newer)).toEqual(["Older.txt"]);
      },
    );
  }, 30_000);

  // timeout: a whole move over Postgres and fake storage beside an open deletion.
  test("a move does not wait for a column that is being deleted", async () => {
    await withTwoMatters(async ({ db, openClient, owner, older, newer }) => {
      const deleting = openWork(
        openClient().db,
        async (tx) =>
          await tx
            .select({ id: properties.id })
            .from(properties)
            .where(eq(properties.workspaceId, newer.workspaceId))
            .for("update"),
      );
      try {
        await deleting.worked;
        const { pid, done } = await startMove({
          ...owner,
          mover: openClient({ max: 1 }).db,
          source: older,
          target: newer,
        });
        // A deletion may need another column the move holds, so neither
        // may wait for the other.
        await waitUntilWaitingOrSettled(db, {
          waits: isWaiting(pid),
          settles: done,
        });
        expect(Bun.peek.status(done)).toBe("fulfilled");
        expect(await done).toMatchObject({
          code: 409,
          response: { code: "entity_transfer_source_changed", retryable: true },
        });
      } finally {
        await deleting.finish();
      }
      expect(await namesIn(db, older)).toEqual(["Older.txt"]);
      expect(await namesIn(db, newer)).toEqual(["Newer.txt"]);
    });
  }, 30_000);
}
