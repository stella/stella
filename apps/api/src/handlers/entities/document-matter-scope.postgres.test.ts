/**
 * A request pins the matter of its address; a chat turn's tools read the
 * member's matters live and pin none. Saving and deleting a document answer
 * both the same, on the migrated database.
 */
import { panic, Result } from "better-result";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { and, eq, sql } from "drizzle-orm";

import { MATTER_VISIBILITY } from "@stll/api-contract/matter-visibility";
import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import { member, organization, user } from "@/api/db/auth-schema";
import type { SafeDb } from "@/api/db/safe-db";
import {
  entities,
  entityDeletionCleanupRequests,
  entityVersions,
  fields,
  folioCollabRooms,
  ORGANIZATION_ACCESS_STATE,
  organizationAccessStates,
  pdfSigningSessions,
  properties,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import {
  attenuateSafeDb,
  createMembershipSafeDb,
  createSafeDb,
  markRlsDatabase,
  onLiveMembership,
  onMatter,
  readInSnapshot,
} from "@/api/db/scoped";
import type { Transaction } from "@/api/db/types";
import { deleteEntitiesHandler } from "@/api/handlers/entities/delete";
import { deleteEntityVersionHandler } from "@/api/handlers/entities/versions/delete";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { CALLER_AUTHORIZED } from "@/api/lib/entities/buffer-write-authority";
import { createEntityVersionFromBuffer } from "@/api/lib/entity-versions/create-entity-version-from-buffer";
import { officeFileEncryption } from "@/api/lib/files/detect-file-encryption";
import { allocateFileObject } from "@/api/lib/files/file-object-ids";
import {
  openGatedTestDatabase,
  withGatedTestClients,
} from "@/api/tests/gated-test-database";
import type { GatedTestDb } from "@/api/tests/gated-test-database";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import type { FakeS3 } from "@/api/tests/helpers/fake-s3";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";

const enabled = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

const HANDLES = ["request", "chat turn"] as const;
type HandleKind = (typeof HANDLES)[number];

const seedMatter = async (
  db: GatedTestDb,
  {
    organizationId,
    userId,
  }: { organizationId: SafeId<"organization">; userId: SafeId<"user"> },
) => {
  const workspaceId = createSafeId<"workspace">();
  await db.insert(workspaces).values({
    id: workspaceId,
    organizationId,
    name: "Lease review",
    reference: workspaceId,
    visibility: MATTER_VISIBILITY.adminsAndAssigned,
  });
  await db.insert(workspaceMembers).values({
    id: createSafeId<"workspaceMember">(),
    workspaceId,
    userId,
  });
  return workspaceId;
};

/** A document with two versions; the second is current. */
const seedDocument = async (
  db: GatedTestDb,
  workspaceId: SafeId<"workspace">,
) => {
  const entityId = createSafeId<"entity">();
  const propertyId = createSafeId<"property">();
  const earlierVersionId = createSafeId<"entityVersion">();
  const currentVersionId = createSafeId<"entityVersion">();
  await db
    .insert(entities)
    .values({ id: entityId, workspaceId, name: "Lease", kind: "document" });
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
  await db.insert(entityVersions).values([
    { id: earlierVersionId, entityId, workspaceId, versionNumber: 1 },
    { id: currentVersionId, entityId, workspaceId, versionNumber: 2 },
  ]);
  await db
    .update(entities)
    .set({ currentVersionId })
    .where(eq(entities.id, entityId));
  await db.insert(fields).values(
    [earlierVersionId, currentVersionId].map((entityVersionId) => ({
      id: createSafeId<"field">(),
      workspaceId,
      entityVersionId,
      propertyId,
      content: {
        type: "file" as const,
        version: 1 as const,
        id: allocateFileObject(),
        fileName: "lease.docx",
        mimeType: DOCX_MIME_TYPE,
        sizeBytes: 10,
        sha256Hex: "a".repeat(64),
        encrypted: false,
        pdfFileId: null,
      },
    })),
  );
  return { entityId, propertyId, earlierVersionId, currentVersionId };
};

const seed = async (db: GatedTestDb) => {
  const organizationId = mintAuthProviderId<"organization">();
  const userId = mintAuthProviderId<"user">();
  await db.insert(organization).values({
    id: organizationId,
    name: "Matter scope",
    slug: organizationId,
    createdAt: sql`now()`,
  });
  await db.insert(user).values({
    id: userId,
    name: "Matter scope",
    email: `${userId}@example.test`,
  });
  await db.insert(organizationAccessStates).values({
    organizationId,
    state: ORGANIZATION_ACCESS_STATE.selfManagedKeys,
  });
  await db.insert(member).values({
    id: Bun.randomUUIDv7(),
    organizationId,
    userId,
    role: "member",
    createdAt: sql`now()`,
  });
  const workspaceId = await seedMatter(db, { organizationId, userId });
  const otherWorkspaceId = await seedMatter(db, { organizationId, userId });
  return {
    organizationId,
    userId,
    workspaceId,
    otherWorkspaceId,
    ...(await seedDocument(db, workspaceId)),
  };
};

type Seeded = Awaited<ReturnType<typeof seed>>;

describe.skipIf(!enabled)("a document's matter in every handle", () => {
  const databaseUrl = process.env["DATABASE_URL"] ?? "";
  const { db, cleanUp } = openGatedTestDatabase(databaseUrl, { max: 2 });
  const seeded: Seeded[] = [];
  let store: FakeS3;
  let f: Seeded;

  beforeEach(async () => {
    store = startFakeS3();
    f = await seed(db);
    seeded.push(f);
  });
  afterEach(() => {
    store.stop();
  });
  cleanUp(async () => {
    await deleteOrganizationsForTest(
      db,
      seeded.map(({ organizationId }) => organizationId),
    );
    for (const { userId } of seeded) {
      await db.delete(user).where(eq(user.id, userId));
    }
  });

  const handle = (kind: HandleKind) => {
    const request = createMembershipSafeDb(markRlsDatabase(db), {
      organizationId: f.organizationId,
      serverValidatedWorkspaceIds: [f.workspaceId],
      userId: f.userId,
    });
    return kind === "request" ? request : onLiveMembership(request);
  };

  /** Two people edit the document together; its two files are stored. */
  const openSharedEdit = async (baseVersionId: SafeId<"entityVersion">) => {
    const yjsSnapshotFileId = createSafeId<"userFile">();
    const docxCheckpointFileId = createSafeId<"userFile">();
    await db.insert(folioCollabRooms).values({
      id: createSafeId<"folioCollabRoom">(),
      workspaceId: f.workspaceId,
      entityId: f.entityId,
      propertyId: f.propertyId,
      baseVersionId,
      sourceVersionId: baseVersionId,
      fileName: "lease.docx",
      yjsSnapshotFileId,
      docxCheckpointFileId,
      seedState: "seeded",
      seedClaimedAt: sql`now()`,
      seededAt: sql`now()`,
      yjsSnapshotRevision: 1,
      yjsSnapshotSizeBytes: 8,
      yjsSnapshotUpdatedAt: sql`now()`,
      docxCheckpointSizeBytes: 8,
      docxCheckpointUpdatedAt: sql`now()`,
      lastActivityAt: sql`now()`,
    });
    return [yjsSnapshotFileId, docxCheckpointFileId];
  };

  const openSigning = async (baseVersionId: SafeId<"entityVersion">) => {
    const id = createSafeId<"pdfSigningSession">();
    // The table's policies hold the owner login too, so only a request inserts.
    const opened = await handle("request")(
      async (tx) =>
        await tx.insert(pdfSigningSessions).values({
          id,
          workspaceId: f.workspaceId,
          entityId: f.entityId,
          propertyId: f.propertyId,
          baseVersionId,
          createdBy: f.userId,
          handoffTokenHash: Bun.randomUUIDv7(),
          handoffExpiresAt: sql`now() + interval '1 hour'`,
          tokenExpiresAt: sql`now() + interval '1 hour'`,
        }),
    );
    expect(Result.isOk(opened)).toBe(true);
    return id;
  };

  const loseMatter = async () => {
    await db
      .delete(workspaceMembers)
      .where(
        and(
          eq(workspaceMembers.workspaceId, f.workspaceId),
          eq(workspaceMembers.userId, f.userId),
        ),
      );
  };

  const save = async (
    safeDb: SafeDb,
    workspaceId: SafeId<"workspace"> = f.workspaceId,
  ) => {
    const saved = await createEntityVersionFromBuffer({
      authority: CALLER_AUTHORIZED,
      safeDb,
      organizationId: f.organizationId,
      workspaceId,
      entityId: f.entityId,
      userId: f.userId,
      recordAuditEvent: async () => undefined,
      buffer: new TextEncoder().encode("Revised lease"),
      fileName: "lease.docx",
      mimeType: DOCX_MIME_TYPE,
      encryption: officeFileEncryption(DOCX_MIME_TYPE),
      source: null,
      writePolicy: { type: "replace-current-file" },
    });
    return Result.isOk(saved) ? "saved" : saved.error;
  };

  const deleteDocument = async (
    safeDb: SafeDb,
    workspaceId: SafeId<"workspace"> = f.workspaceId,
  ) => {
    const deleted = await Result.gen(() =>
      deleteEntitiesHandler({
        body: { entityIds: [f.entityId] },
        deletedByUserId: f.userId,
        enqueueCleanup: async () => undefined,
        flushSearchRepairs: async () => ({ failed: 0, repaired: 0 }),
        organizationId: f.organizationId,
        recordAuditEvent: async () => undefined,
        safeDb,
        workspaceId,
      }),
    );
    return Result.isOk(deleted) ? "deleted" : deleted.error;
  };

  const deleteVersion = async (
    safeDb: SafeDb,
    versionId: SafeId<"entityVersion">,
    workspaceId: SafeId<"workspace"> = f.workspaceId,
  ) => {
    const deleted = await Result.gen(() =>
      deleteEntityVersionHandler({
        safeDb,
        workspaceId,
        entityId: f.entityId,
        versionId,
        deletedByUserId: f.userId,
        recordAuditEvent: async () => undefined,
      }),
    );
    return Result.isOk(deleted) ? "deleted" : deleted.error;
  };

  /** The live version numbers of the document. */
  const versions = async () => {
    const rows = await db
      .select({
        number: entityVersions.versionNumber,
        deletedAt: entityVersions.deletedAt,
      })
      .from(entityVersions)
      .where(eq(entityVersions.entityId, f.entityId))
      .orderBy(entityVersions.versionNumber);
    return rows
      .filter(({ deletedAt }) => deletedAt === null)
      .map(({ number }) => number);
  };

  test.each(HANDLES)(
    "%s: a save waits for people editing the document together",
    async (kind) => {
      await openSharedEdit(f.currentVersionId);

      expect(await save(handle(kind))).toMatchObject({
        code: "edit-session-open",
      });
      expect(await versions()).toEqual([1, 2]);
    },
  );

  test.each(HANDLES)(
    "%s: a save adds the next version while nobody edits",
    async (kind) => {
      expect(await save(handle(kind))).toBe("saved");
      expect(await versions()).toEqual([1, 2, 3]);
    },
  );

  test.each(HANDLES)(
    "%s: deleting a document hands over both files of its shared edit",
    async (kind) => {
      const roomFiles = await openSharedEdit(f.currentVersionId);

      expect(await deleteDocument(handle(kind))).toBe("deleted");

      const requests = await db
        .select({ s3Keys: entityDeletionCleanupRequests.s3Keys })
        .from(entityDeletionCleanupRequests)
        .where(eq(entityDeletionCleanupRequests.workspaceId, f.workspaceId));
      const keys = requests.flatMap(({ s3Keys }) => s3Keys);
      expect(
        roomFiles.filter((id) => keys.some((key) => key.includes(id))),
      ).toEqual(roomFiles);
    },
  );

  test.each(HANDLES)(
    "%s: deleting a version ends the signing opened on it at once",
    async (kind) => {
      const signingId = await openSigning(f.earlierVersionId);

      expect(await deleteVersion(handle(kind), f.earlierVersionId)).toBe(
        "deleted",
      );
      expect(await versions()).toEqual([2]);

      const signing = await db
        .select({
          status: pdfSigningSessions.status,
          closeReason: pdfSigningSessions.closeReason,
        })
        .from(pdfSigningSessions)
        .where(eq(pdfSigningSessions.id, signingId));
      expect(signing).toEqual([
        { status: "cancelled", closeReason: "base_version_diverged" },
      ]);
    },
  );

  test.each(HANDLES)(
    "%s: a version that people edit together stays",
    async (kind) => {
      await openSharedEdit(f.earlierVersionId);

      expect(
        await deleteVersion(handle(kind), f.earlierVersionId),
      ).toMatchObject({ status: 409 });
      expect(await versions()).toEqual([1, 2]);
    },
  );

  test("a chat turn that lost the matter is answered as for no matter at all", async () => {
    const chat = handle("chat turn");
    const nowhere = createSafeId<"workspace">();
    const answers = async (workspaceId: SafeId<"workspace">) => {
      const refusals = [
        await save(chat, workspaceId),
        await deleteDocument(chat, workspaceId),
        await deleteVersion(chat, f.earlierVersionId, workspaceId),
      ];
      return refusals.map((refusal) =>
        typeof refusal === "string"
          ? panic(`The matter is out of reach, yet the answer was: ${refusal}`)
          : {
              tag: refusal._tag,
              message: refusal.message,
              code: "code" in refusal ? refusal.code : undefined,
              status: "status" in refusal ? refusal.status : undefined,
            },
      );
    };
    await loseMatter();

    expect(await answers(f.workspaceId)).toEqual(await answers(nowhere));
    expect(await versions()).toEqual([1, 2]);
  });

  /** The matters of both kinds of scope a transaction reads by. */
  const reached = async (tx: Transaction) => {
    const rows = await tx
      .select({
        id: workspaces.id,
        named: sql<boolean>`${workspaces.id}::text = ANY(coalesce(nullif(current_setting('app.workspace_ids', true), ''), '{}')::text[])`,
      })
      .from(workspaces)
      .where(eq(workspaces.organizationId, f.organizationId))
      .orderBy(workspaces.id);
    return rows;
  };
  const read = async (safeDb: SafeDb) => (await safeDb(reached)).unwrap();

  test("a member of two matters works in exactly the one named", async () => {
    const chat = handle("chat turn");
    expect(await read(chat)).toEqual(
      [f.workspaceId, f.otherWorkspaceId]
        .toSorted()
        .map((id) => ({ id, named: false })),
    );

    const one = onMatter(chat, f.workspaceId);
    const only = [{ id: f.workspaceId, named: true }];
    expect(await read(one)).toEqual(only);
    expect((await readInSnapshot(one, reached)).unwrap()).toEqual(only);
    expect(await read(onLiveMembership(one))).toEqual(only);
    expect(await read(attenuateSafeDb(one, [f.workspaceId]))).toEqual(only);
    expect(await read(attenuateSafeDb(one, [f.otherWorkspaceId]))).toEqual([]);
    expect(await read(onMatter(one, f.otherWorkspaceId))).toEqual([]);
  });

  test("a matter lost between two transactions is gone in the second", async () => {
    const one = onMatter(handle("chat turn"), f.workspaceId);
    expect(await read(one)).toHaveLength(1);

    await loseMatter();

    expect(await read(one)).toEqual([]);
  });

  test("work on one matter leaves the transaction around it as it was", async () => {
    const chat = handle("chat turn");
    const { before, inside, after } = (
      await chat(async (tx) => ({
        before: await reached(tx),
        inside: await read(onMatter(chat, f.workspaceId)),
        after: await reached(tx),
      }))
    ).unwrap();

    expect(inside).toEqual([{ id: f.workspaceId, named: true }]);
    expect(before).toHaveLength(2);
    expect(after).toEqual(before);
  });

  test("the matter's name ends with its transaction, not with the connection", async () => {
    await withGatedTestClients(databaseUrl, async ({ openClient }) => {
      const connection = openClient({ max: 1 });
      const chat = createMembershipSafeDb(markRlsDatabase(connection.db), {
        organizationId: f.organizationId,
        serverValidatedWorkspaceIds: [],
        userId: f.userId,
      });
      expect(await read(onMatter(chat, f.workspaceId))).toHaveLength(1);

      // Read past the handles, each of which writes the settings anew.
      const left = await connection.sql<{ ids: string; mode: string }[]>`
        SELECT coalesce(current_setting('app.workspace_ids', true), '') AS ids,
          coalesce(current_setting('app.workspace_access_mode', true), '') AS mode`;
      expect([...left]).toEqual([{ ids: "", mode: "" }]);
    });
  });

  test("a handle that names its matters already is used as it is", () => {
    const request = handle("request");
    expect(onMatter(request, f.workspaceId)).toBe(request);
    const explicit = createSafeDb(
      markRlsDatabase(db),
      [f.workspaceId],
      f.organizationId,
      f.userId,
    );
    expect(onMatter(explicit, f.workspaceId)).toBe(explicit);
    expect(onMatter(explicit, f.otherWorkspaceId)).toBe(explicit);
  });
});
