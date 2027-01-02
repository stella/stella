import { isPanic, panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";

import { FOLIO_COLLAB_RECORD_REFUSAL } from "@stll/api-contract/folio-collab";
import { MATTER_VISIBILITY } from "@stll/api-contract/matter-visibility";
import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { ORGANIZATION_ROLE_NAMES } from "@stll/auth-model";
import { compareCodeUnit } from "@stll/collation";
import { withTimeout } from "@stll/concurrency/with-timeout";
import { roleAllows } from "@stll/permissions";
import { waitForExternalState } from "@stll/property-testing/external-state";
import { rejectionOf } from "@stll/property-testing/rejection";

import { member, organization, user } from "@/api/db/auth-schema";
import type { rootDb, Transaction } from "@/api/db/root";
import { safeDbFromScoped } from "@/api/db/safe-db";
import type { SafeDb } from "@/api/db/safe-db";
import {
  documentProcessingRuns,
  entities,
  entityVersions,
  fields,
  folioCollabRooms,
  ORGANIZATION_ACCESS_STATE,
  organizationAccessStates,
  pendingUploads,
  properties,
  timeEntries,
  timeTimers,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import { createSafeDb, createScopedDb, markRlsDatabase } from "@/api/db/scoped";
import { storeRoomCheckpoint } from "@/api/handlers/entities/checkpoint-folio-collab-room";
import restoreVersion from "@/api/handlers/entities/versions/restore";
import { finalizeEntityVersion } from "@/api/handlers/uploads/entity-version";
import { archiveWorkspaceHandler } from "@/api/handlers/workspaces/archive";
import { AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { reserveObjectCleanupIntent } from "@/api/lib/buffer-intent-reconciliation";
import {
  lockWorkspaceLifecycle,
  withAggregateLock,
} from "@/api/lib/db/aggregate-lock";
import { processDocumentProcessingRun } from "@/api/lib/document-processing-queue";
import { UPLOAD_DOCUMENT_SOURCE } from "@/api/lib/document-source";
import { CALLER_AUTHORIZED } from "@/api/lib/entities/buffer-write-authority";
import { lockWorkspaceForEntityCreate } from "@/api/lib/entity-cap-lock";
import { lockDocxEditTarget } from "@/api/lib/entity-versions/desktop-edit-session-utils";
import { publishCheckpointInTransaction } from "@/api/lib/entity-versions/publish-folio-collab-checkpoint";
import { officeFileEncryption } from "@/api/lib/files/detect-file-encryption";
import { allocateFileObject } from "@/api/lib/files/file-object-ids";
import { cents } from "@/api/lib/money";
import { filledDocumentAuthority } from "@/api/lib/templates/filled-document-authority";
import { touchMatterActivity } from "@/api/lib/workspaces/matter-activity";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import type {
  GatedTestDatabase,
  GatedTestDb,
} from "@/api/tests/gated-test-database";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { testScannedFile } from "@/api/tests/helpers/scanned-file";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import { waitForBlockedPid } from "@/api/tests/helpers/wait-for-blocked-pid";

import { appendFolioCollabRoomRecords } from "./folio-collab-room-records";
import { writeFileVersion } from "./write-file-version";

const databaseUrl = process.env["DATABASE_URL"];
const enabled = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";
const recordAuditEvent = async () => undefined;

const seedFixture = async (db: GatedTestDb) => {
  const organizationId = mintAuthProviderId<"organization">();
  const userId = mintAuthProviderId<"user">();
  const workspaceId = createSafeId<"workspace">();
  const entityId = createSafeId<"entity">();
  const versionId = createSafeId<"entityVersion">();
  const propertyId = createSafeId<"property">();
  const fieldId = createSafeId<"field">();
  const uploadId = createSafeId<"pendingUpload">();
  const roomId = createSafeId<"folioCollabRoom">();
  const checkpointFileId = createSafeId<"userFile">();
  const sha256Hex = "a".repeat(64);
  const checkpointUpdatedAt = new Date();
  await db.insert(organization).values({
    id: organizationId,
    name: "Version lock fixture",
    slug: organizationId,
    createdAt: new Date(),
  });
  await db.insert(user).values({
    id: userId,
    name: "Version writer",
    email: `${userId}@example.test`,
  });
  await db.insert(workspaces).values({
    id: workspaceId,
    organizationId,
    name: "Version matter",
    reference: workspaceId,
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
    createdAt: checkpointUpdatedAt,
  });
  await db.insert(workspaceMembers).values({
    id: createSafeId<"workspaceMember">(),
    workspaceId,
    userId,
  });
  await db.insert(entities).values({
    id: entityId,
    workspaceId,
    name: "Version source",
    kind: "document",
  });
  await db
    .insert(entityVersions)
    .values({ id: versionId, entityId, workspaceId, versionNumber: 1 });
  await db
    .update(entities)
    .set({ currentVersionId: versionId })
    .where(eq(entities.id, entityId));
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
  await db.insert(fields).values({
    id: fieldId,
    workspaceId,
    entityVersionId: versionId,
    propertyId,
    content: {
      type: "file",
      version: 1,
      id: allocateFileObject(),
      fileName: "source.docx",
      mimeType: DOCX_MIME_TYPE,
      sizeBytes: 10,
      sha256Hex,
      encrypted: false,
      pdfFileId: null,
    },
  });
  await db.insert(pendingUploads).values({
    id: uploadId,
    workspaceId,
    organizationId,
    userId,
    purpose: "entity_version",
    purposeData: { type: "entity_version", entityId },
    declaredName: "source.docx",
    declaredMime: DOCX_MIME_TYPE,
    declaredSize: 10,
    declaredSha256: sha256Hex,
    status: "scanning",
    claimedByRequestId: "version-lock-claim",
    expiresAt: new Date(Date.now() + 60_000),
  });
  await db.insert(folioCollabRooms).values({
    id: roomId,
    workspaceId,
    entityId,
    propertyId,
    baseVersionId: versionId,
    sourceVersionId: versionId,
    fileName: "source.docx",
    yjsSnapshotFileId: createSafeId<"userFile">(),
    docxCheckpointFileId: checkpointFileId,
    docxCheckpointSha256Hex: sha256Hex,
    docxCheckpointUpdatedAt: checkpointUpdatedAt,
  });
  return {
    organizationId,
    userId,
    workspaceId,
    entityId,
    versionId,
    propertyId,
    fieldId,
    uploadId,
    roomId,
    sha256Hex,
    checkpointRoom: {
      checkpointFileId,
      checkpointScanWarnings: null,
      checkpointSha256Hex: sha256Hex,
      checkpointSnapshotSha256Hex: null,
      checkpointSizeBytes: 10,
      checkpointUpdatedAt,
      entityId,
      fileName: "source.docx",
      generation: 0,
      propertyId,
    },
    cleanup: async () => {
      await deleteOrganizationsForTest(db, [organizationId]);
      await db.delete(user).where(eq(user.id, userId));
    },
  };
};

type Fixture = Awaited<ReturnType<typeof seedFixture>>;
type BarrierOptions = {
  run: (tx: Transaction, fixture: Fixture) => Promise<void>;
  workspaceMode?: "update";
  prepareFixture?: (db: GatedTestDb, fixture: Fixture) => Promise<void>;
  acquireParent?: (tx: Transaction, fixture: Fixture) => Promise<void>;
};

const againstCap = async ({
  run,
  workspaceMode,
  prepareFixture,
  acquireParent,
}: BarrierOptions) => {
  const url = databaseUrl ?? panic("Postgres test requires DATABASE_URL");
  await withGatedTestClients(url, async ({ openClient }) => {
    const cap = openClient({ max: 1, connection: { statement_timeout: 5000 } });
    const writer = openClient({
      max: 1,
      connection: { statement_timeout: 5000 },
    });
    const observer = openClient({ max: 1 });
    const fixture = await seedFixture(cap.db);
    await prepareFixture?.(cap.db, fixture);
    const releaseCap = Promise.withResolvers<undefined>();
    const capReady = Promise.withResolvers<undefined>();
    const writerReady = Promise.withResolvers<undefined>();
    const releaseWriter = Promise.withResolvers<undefined>();
    const capPid =
      (await cap.sql<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`).at(0)
        ?.pid ?? panic("Missing cap PID");
    const writerPid =
      (await writer.sql<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`).at(
        0,
      )?.pid ?? panic("Missing writer PID");
    let capWork: Promise<void> | undefined;
    let writerWork: Promise<void> | undefined;
    try {
      capWork = cap.db.transaction(async (tx) => {
        if (acquireParent === undefined) {
          await lockWorkspaceForEntityCreate(
            testTransaction(tx),
            fixture.workspaceId,
          );
        } else {
          await acquireParent(testTransaction(tx), fixture);
        }
        capReady.resolve(undefined);
        await releaseCap.promise;
        // These are the rows downstream callers acquire. NOWAIT proves that
        // the waiting writer has retained none of them behind the parent.
        await tx
          .select({ id: entities.id })
          .from(entities)
          .where(eq(entities.id, fixture.entityId))
          .for("update", { noWait: true });
        await tx
          .select({ id: pendingUploads.id })
          .from(pendingUploads)
          .where(eq(pendingUploads.id, fixture.uploadId))
          .for("update", { noWait: true });
        await tx
          .select({ id: folioCollabRooms.id })
          .from(folioCollabRooms)
          .where(eq(folioCollabRooms.id, fixture.roomId))
          .for("update", { noWait: true });
        await tx
          .update(entities)
          .set({ name: "Cap completed" })
          .where(eq(entities.id, fixture.entityId));
      });
      await withTimeout(async () => await capReady.promise, {
        timeoutMs: 3000,
        label: "cap parent barrier",
      });
      writerWork = writer.db.transaction(async (tx) => {
        await run(testTransaction(tx), fixture);
        writerReady.resolve(undefined);
        await releaseWriter.promise;
      });
      await waitForBlockedPid(observer.sql, {
        waitingPid: writerPid,
        holdingPid: capPid,
      });
      releaseCap.resolve(undefined);
      await capWork;
      await withTimeout(async () => await writerReady.promise, {
        timeoutMs: 3000,
        label: "version writer completion",
      });
      if (workspaceMode === "update") {
        await cap.db.transaction(async (tx) => {
          const result = await withAggregateLock({
            tx: testTransaction(tx),
            aggregate: "workspace",
            id: {
              id: fixture.workspaceId,
              organizationId: fixture.organizationId,
            },
            mode: "key share",
            wait: "nowait",
          });
          expect(result.status).toBe("busy");
        });
      }
      releaseWriter.resolve(undefined);
      await writerWork;
      expect(
        (
          await cap.db
            .select({ name: entities.name })
            .from(entities)
            .where(eq(entities.id, fixture.entityId))
        ).at(0)?.name,
      ).toBe("Cap completed");
    } finally {
      releaseCap.resolve(undefined);
      releaseWriter.resolve(undefined);
      await Promise.allSettled(
        [capWork, writerWork].filter((work) => work !== undefined),
      );
      await fixture.cleanup();
    }
  });
};

const transactionSafeDb =
  (tx: Transaction): SafeDb =>
  async (operation) =>
    Result.ok(await operation(tx));

const archiveSafeDbIn = (
  tx: Transaction,
  fixture: Awaited<ReturnType<typeof seedFixture>>,
): SafeDb =>
  createSafeDb(
    markRlsDatabase(tx),
    [fixture.workspaceId],
    fixture.organizationId,
    fixture.userId,
  );

const readPid = async ({ sql: query }: Pick<GatedTestDatabase, "sql">) =>
  (await query<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`).at(0)?.pid ??
  panic("Missing backend PID");

const memberScope = (db: GatedTestDb, fixture: Fixture) =>
  createScopedDb(
    markRlsDatabase(db),
    [fixture.workspaceId],
    fixture.organizationId,
    fixture.userId,
  );

type VersionWriterOptions = {
  db: GatedTestDb;
  fixture: Fixture;
  audit: AuditRecorder;
};

const restoreFixtureVersion = async ({
  db,
  fixture,
  audit,
}: VersionWriterOptions) => {
  const scopedDb = memberScope(db, fixture);
  return await restoreVersion.handler(
    createTestHandlerContext<Parameters<typeof restoreVersion.handler>[0]>({
      audit,
      params: {
        workspaceId: fixture.workspaceId,
        entityId: fixture.entityId,
        versionId: fixture.versionId,
      },
      safeDb: safeDbFromScoped(scopedDb),
      scopedDb,
      session: { activeOrganizationId: fixture.organizationId },
      user: { id: fixture.userId },
      workspaceId: fixture.workspaceId,
    }),
  );
};

const VERSION_WRITERS = [
  {
    version: "an upload",
    write: async ({ db, fixture, audit }: VersionWriterOptions) => {
      const status = await db.transaction(async (tx) => {
        const result = await writeFileVersion({
          authority: CALLER_AUTHORIZED,
          tx: testTransaction(tx),
          organizationId: fixture.organizationId,
          workspaceId: fixture.workspaceId,
          entityId: fixture.entityId,
          userId: fixture.userId,
          recordAuditEvent: audit,
          entityVersionId: createSafeId<"entityVersion">(),
          fieldId: createSafeId<"field">(),
          fileId: allocateFileObject(),
          fileName: "replacement.docx",
          mimeType: DOCX_MIME_TYPE,
          encryption: officeFileEncryption(DOCX_MIME_TYPE),
          sizeBytes: 10,
          sha256Hex: fixture.sha256Hex,
          source: UPLOAD_DOCUMENT_SOURCE,
          savedRooms: [],
          writePolicy: { type: "replace-current-file" },
        });
        return result.status;
      });
      expect(status).toBe("ok");
    },
  },
  {
    version: "a restored version",
    write: async (options: VersionWriterOptions) => {
      expect(await restoreFixtureVersion(options)).toMatchObject({
        versionNumber: 3,
      });
    },
  },
];

const FINALIZED_UPLOAD = {
  version: "a finalized upload",
  write: async ({ db, fixture, audit }: VersionWriterOptions) => {
    const document = await db.query.entities.findFirst({
      where: { id: { eq: fixture.entityId } },
      columns: { currentVersionId: true },
    });
    const bytes = new ArrayBuffer(10);
    const result = await Result.gen(() =>
      finalizeEntityVersion({
        safeDb: safeDbFromScoped(memberScope(db, fixture)),
        recordAuditEvent: audit,
        organizationId: fixture.organizationId,
        workspaceId: fixture.workspaceId,
        userId: fixture.userId,
        declaredName: "replacement.txt",
        declaredMime: "text/plain",
        declaredSize: 10,
        declaredSha256Hex: fixture.sha256Hex,
        purposeData: {
          type: "entity_version",
          entityId: fixture.entityId,
          expectedCurrentVersionId:
            document?.currentVersionId ?? panic("Missing current version"),
        },
        scanned: testScannedFile({ bytes, mimeType: "text/plain" }),
        scanWarnings: undefined,
        uploadId: fixture.uploadId,
        fileBuffer: bytes,
        claimRequestId: "version-lock-claim",
        promoteTmpObject: async (objectKey) => {
          const reserved = await reserveObjectCleanupIntent({
            objectKey,
            organizationId: fixture.organizationId,
            safeDb: safeDbFromScoped(memberScope(db, fixture)),
            workspaceId: fixture.workspaceId,
          });
          return Result.ok({
            intentId: reserved.unwrap(),
            cleanup: async () => undefined,
          });
        },
      }),
    );
    expect(result).toMatchObject({
      value: { finalizedResult: { type: "entity_version" } },
    });
  },
};

/** Gives the fixture's document a second, current version. */
const addCurrentVersion = async (db: GatedTestDb, fixture: Fixture) => {
  const versionId = createSafeId<"entityVersion">();
  await db.insert(entityVersions).values({
    id: versionId,
    entityId: fixture.entityId,
    workspaceId: fixture.workspaceId,
    versionNumber: 2,
  });
  await db
    .update(entities)
    .set({ currentVersionId: versionId })
    .where(eq(entities.id, fixture.entityId));
  await db
    .update(folioCollabRooms)
    .set({ baseVersionId: versionId, lastActivityAt: new Date(0) })
    .where(eq(folioCollabRooms.id, fixture.roomId));
  return versionId;
};

const queueExtraction = async (
  db: GatedTestDb,
  fixture: Fixture,
  entityVersionId: Fixture["versionId"],
) => {
  const runId = createSafeId<"documentProcessingRun">();
  await db.insert(documentProcessingRuns).values({
    id: runId,
    organizationId: fixture.organizationId,
    workspaceId: fixture.workspaceId,
    entityId: fixture.entityId,
    entityVersionId,
    fieldId: fixture.fieldId,
    sourceFileId: Bun.randomUUIDv7(),
    sourceSha256Hex: fixture.sha256Hex,
    kind: "native-extraction",
    requestSource: "upload",
    status: "queued",
  });
  return runId;
};

/** What the shared edit stores under the matter and its room. */
const ROOM_WRITERS = [
  {
    change: "a stored checkpoint",
    store: async (db: GatedTestDb, fixture: Fixture) => {
      const room =
        (await db.query.folioCollabRooms.findFirst({
          where: { id: { eq: fixture.roomId } },
        })) ?? panic("Missing room");
      const stored = await db.transaction(
        async (tx) =>
          await storeRoomCheckpoint(testTransaction(tx), {
            organizationId: fixture.organizationId,
            workspaceId: fixture.workspaceId,
            roomId: fixture.roomId,
            materialized: {
              baseVersionId: room.baseVersionId,
              generation: room.generation,
              snapshotFileId: room.yjsSnapshotFileId,
              snapshotRevision: room.yjsSnapshotRevision,
              snapshotUpdatedAt: room.yjsSnapshotUpdatedAt,
            },
            cleanupIntentId: createSafeId<"pendingUpload">(),
            checkpoint: {
              docxCheckpointFileId: createSafeId<"userFile">(),
              docxCheckpointScanWarnings: null,
              docxCheckpointSha256Hex: fixture.sha256Hex,
              docxCheckpointSnapshotSha256Hex: fixture.sha256Hex,
              docxCheckpointSizeBytes: 10,
              docxCheckpointUpdatedAt: new Date(0),
            },
            recordAuditEvent,
          }),
      );
      // The room it was made from has moved on meanwhile.
      expect(stored).toBe(false);
    },
  },
  {
    change: "an appended record",
    store: async (db: GatedTestDb, fixture: Fixture) => {
      const appended = await appendFolioCollabRoomRecords({
        value: {
          organizationId: fixture.organizationId,
          roomId: fixture.roomId,
          scopedDb: memberScope(db, fixture),
          workspaceId: fixture.workspaceId,
        },
        term: 1,
        fromSeq: 0,
        records: [{}],
      });
      expect(appended).toMatchObject({
        error: { code: FOLIO_COLLAB_RECORD_REFUSAL.staleTerm },
      });
    },
  },
];

if (!databaseUrl || !enabled) {
  describe.skip("file version parent order (postgres)", () => {
    test("requires STELLA_RUN_POSTGRES_TESTS=true and DATABASE_URL", () => {});
  });
} else {
  describe("file version parent order (postgres)", () => {
    test("timer presence permission snapshot matches canonical matter-update roles", async () => {
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const { db } = openClient();
        const [routine] = await db
          .select({ source: sql<string>`prosrc` })
          .from(sql`pg_catalog.pg_proc`)
          .where(
            sql`oid = 'public.stella_matter_has_running_timers(uuid)'::regprocedure`,
          );
        const roles = routine?.source.match(
          /allowed_workspace_update_roles constant text\[\] := ARRAY\[(?<roles>[^\]]+)\]/u,
        )?.groups?.["roles"];
        expect(roles).toBeDefined();
        const installed = [...(roles ?? "").matchAll(/'(?<role>[^']+)'/gu)].map(
          (match) =>
            match.groups?.["role"] ?? panic("Matched role capture must exist"),
        );
        const allowed = ORGANIZATION_ROLE_NAMES.filter((role) =>
          roleAllows(role, { workspace: ["update"] }),
        );
        expect(installed.toSorted(compareCodeUnit)).toEqual(
          allowed.toSorted(compareCodeUnit),
        );
      });
    });

    test("does not archive while OCR has an active dispatch claim", async () => {
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const db = openClient().db;
        const fixture = await seedFixture(db);
        try {
          await db.insert(documentProcessingRuns).values({
            id: createSafeId<"documentProcessingRun">(),
            organizationId: fixture.organizationId,
            workspaceId: fixture.workspaceId,
            entityId: fixture.entityId,
            entityVersionId: fixture.versionId,
            fieldId: fixture.fieldId,
            sourceFileId: Bun.randomUUIDv7(),
            sourceSha256Hex: fixture.sha256Hex,
            kind: "ocr",
            requestSource: "manual",
            status: "running",
          });
          const result = await db.transaction(
            async (tx) =>
              await Result.gen(() =>
                archiveWorkspaceHandler({
                  safeDb: archiveSafeDbIn(testTransaction(tx), fixture),
                  workspaceId: fixture.workspaceId,
                  recordAuditEvent,
                }),
              ),
          );
          expect(Result.isError(result)).toBe(true);
          expect(result).toMatchObject({ error: { status: 409 } });
          expect(
            (
              await db
                .select({ status: workspaces.status })
                .from(workspaces)
                .where(eq(workspaces.id, fixture.workspaceId))
            ).at(0)?.status,
          ).toBe("active");
        } finally {
          await fixture.cleanup();
        }
      });
    });

    test("does not archive while a timer is active", async () => {
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const db = openClient().db;
        const fixture = await seedFixture(db);
        try {
          await db.insert(timeEntries).values({
            id: createSafeId<"timeEntry">(),
            organizationId: fixture.organizationId,
            workspaceId: fixture.workspaceId,
            userId: fixture.userId,
            dateWorked: "2026-10-11",
            timezoneId: "Europe/Prague",
            durationMinutes: 1,
            billedMinutes: 1,
            rateAtEntry: cents(0),
            currency: "CZK",
            narrative: "Timer fixture",
            timerStartedAt: new Date(),
          });
          const result = await db.transaction(
            async (tx) =>
              await Result.gen(() =>
                archiveWorkspaceHandler({
                  safeDb: archiveSafeDbIn(testTransaction(tx), fixture),
                  workspaceId: fixture.workspaceId,
                  recordAuditEvent,
                }),
              ),
          );
          expect(Result.isError(result)).toBe(true);
          expect(result).toMatchObject({
            error: {
              status: 409,
              message: "Stop active timers before archiving this matter",
            },
          });
          expect(
            (
              await db
                .select({ status: workspaces.status })
                .from(workspaces)
                .where(eq(workspaces.id, fixture.workspaceId))
            ).at(0)?.status,
          ).toBe("active");
        } finally {
          await fixture.cleanup();
        }
      });
    });

    test.each([
      { state: "running", matter: "same", timerOwner: "actor", blocked: true },
      {
        state: "running",
        matter: "same",
        timerOwner: "colleague",
        blocked: true,
      },
      {
        state: "paused",
        matter: "same",
        timerOwner: "colleague",
        blocked: false,
      },
      {
        state: "running",
        matter: "other",
        timerOwner: "colleague",
        blocked: false,
      },
      {
        state: "running",
        matter: "unassigned",
        timerOwner: "colleague",
        blocked: false,
      },
    ] as const)(
      "archive handles a $state current timer owned by $timerOwner assigned to $matter matter",
      async ({ state, matter, timerOwner, blocked }) => {
        await withGatedTestClients(databaseUrl, async ({ openClient }) => {
          const db = openClient().db;
          const fixture = await seedFixture(db);
          const colleagueId = mintAuthProviderId<"user">();
          try {
            await db.insert(user).values({
              id: colleagueId,
              name: "Timer colleague",
              email: `${colleagueId}@example.test`,
            });
            const startedAt = new Date("2026-10-11T09:00:00.000Z");
            await db.insert(member).values({
              id: Bun.randomUUIDv7(),
              organizationId: fixture.organizationId,
              userId: colleagueId,
              role: "member",
              createdAt: startedAt,
            });
            await db.insert(workspaceMembers).values({
              id: createSafeId<"workspaceMember">(),
              workspaceId: fixture.workspaceId,
              userId: colleagueId,
            });
            const otherWorkspaceId = createSafeId<"workspace">();
            if (matter === "other") {
              await db.insert(workspaces).values({
                id: otherWorkspaceId,
                organizationId: fixture.organizationId,
                name: "Other timer matter",
                reference: otherWorkspaceId,
              });
              await db.insert(workspaceMembers).values({
                id: createSafeId<"workspaceMember">(),
                workspaceId: otherWorkspaceId,
                userId: colleagueId,
              });
            }
            const timerId = createSafeId<"timeTimer">();
            const ownerUserId =
              timerOwner === "actor" ? fixture.userId : colleagueId;
            const timerDb = createScopedDb(
              markRlsDatabase(db),
              [
                fixture.workspaceId,
                ...(matter === "other" ? [otherWorkspaceId] : []),
              ],
              fixture.organizationId,
              ownerUserId,
            );
            const archiverDb = createSafeDb(
              markRlsDatabase(db),
              [fixture.workspaceId],
              fixture.organizationId,
              fixture.userId,
            );
            await timerDb(
              async (tx) =>
                await tx.insert(timeTimers).values({
                  id: timerId,
                  organizationId: fixture.organizationId,
                  userId: ownerUserId,
                  workspaceId: {
                    same: fixture.workspaceId,
                    other: otherWorkspaceId,
                    unassigned: null,
                  }[matter],
                  state,
                  startedAt,
                  lastResumedAt: state === "running" ? startedAt : null,
                }),
            );
            const beforeTimer = await timerDb(
              async (tx) =>
                await tx.query.timeTimers.findFirst({
                  where: { id: { eq: timerId } },
                }),
            );
            expect(beforeTimer?.state).toBe(state);
            expect(
              await db
                .select()
                .from(timeEntries)
                .where(eq(timeEntries.workspaceId, fixture.workspaceId)),
            ).toHaveLength(0);
            let auditCount = 0;
            const result = await Result.gen(() =>
              archiveWorkspaceHandler({
                safeDb: archiverDb,
                workspaceId: fixture.workspaceId,
                recordAuditEvent: async () => {
                  auditCount += 1;
                },
              }),
            );
            expect(Result.isError(result)).toBe(blocked);
            if (blocked) {
              expect(result).toMatchObject({
                error: {
                  status: 409,
                  message: "Stop active timers before archiving this matter",
                },
              });
            }
            const workspace = await db.query.workspaces.findFirst({
              where: { id: { eq: fixture.workspaceId } },
            });
            expect(workspace?.status).toBe(blocked ? "active" : "archived");
            expect(auditCount).toBe(blocked ? 0 : 1);
            expect(
              await timerDb(
                async (tx) =>
                  await tx.query.timeTimers.findFirst({
                    where: { id: { eq: timerId } },
                  }),
              ),
            ).toEqual(beforeTimer);
          } finally {
            await fixture.cleanup();
            await db.delete(user).where(eq(user.id, colleagueId));
          }
        });
      },
    );

    test("archive sees a timer committed while it waits on the lifecycle fence", async () => {
      await againstCap({
        acquireParent: async (tx, fixture) => {
          await lockWorkspaceLifecycle(tx, fixture.workspaceId);
          await createScopedDb(
            markRlsDatabase(tx),
            [fixture.workspaceId],
            fixture.organizationId,
            fixture.userId,
          )(async (timerTx) => {
            const startedAt = new Date("2026-10-11T09:00:00.000Z");
            await timerTx.insert(timeTimers).values({
              id: createSafeId<"timeTimer">(),
              organizationId: fixture.organizationId,
              userId: fixture.userId,
              workspaceId: fixture.workspaceId,
              state: "running",
              startedAt,
              lastResumedAt: startedAt,
            });
          });
        },
        run: async (tx, fixture) => {
          let auditCount = 0;
          const result = await Result.gen(() =>
            archiveWorkspaceHandler({
              safeDb: archiveSafeDbIn(tx, fixture),
              workspaceId: fixture.workspaceId,
              recordAuditEvent: async () => {
                auditCount += 1;
              },
            }),
          );
          expect(result).toMatchObject({
            error: {
              status: 409,
              message: "Stop active timers before archiving this matter",
            },
          });
          expect(auditCount).toBe(0);
          expect(
            await tx.query.workspaces.findFirst({
              where: { id: { eq: fixture.workspaceId } },
            }),
          ).toMatchObject({ status: "active" });
        },
      });
    });

    test("canonical version writes wait before locking the entity", async () => {
      await againstCap({
        run: async (tx, fixture) => {
          const result = await writeFileVersion({
            authority: CALLER_AUTHORIZED,
            tx,
            organizationId: fixture.organizationId,
            workspaceId: fixture.workspaceId,
            entityId: fixture.entityId,
            userId: fixture.userId,
            recordAuditEvent,
            entityVersionId: createSafeId<"entityVersion">(),
            fieldId: createSafeId<"field">(),
            fileId: allocateFileObject(),
            fileName: "replacement.docx",
            mimeType: DOCX_MIME_TYPE,
            encryption: officeFileEncryption(DOCX_MIME_TYPE),
            sizeBytes: 10,
            sha256Hex: fixture.sha256Hex,
            source: UPLOAD_DOCUMENT_SOURCE,
            savedRooms: [],
            writePolicy: { type: "replace-current-file" },
          });
          expect(result.status).toBe("ok");
        },
      });
    });

    test("file-property version writes acquire UPDATE before the entity", async () => {
      await againstCap({
        workspaceMode: "update",
        run: async (tx, fixture) => {
          const result = await writeFileVersion({
            authority: CALLER_AUTHORIZED,
            tx,
            organizationId: fixture.organizationId,
            workspaceId: fixture.workspaceId,
            entityId: fixture.entityId,
            userId: fixture.userId,
            recordAuditEvent,
            entityVersionId: createSafeId<"entityVersion">(),
            fieldId: createSafeId<"field">(),
            fileId: allocateFileObject(),
            fileName: "replacement.docx",
            mimeType: DOCX_MIME_TYPE,
            encryption: officeFileEncryption(DOCX_MIME_TYPE),
            sizeBytes: 10,
            sha256Hex: fixture.sha256Hex,
            source: UPLOAD_DOCUMENT_SOURCE,
            savedRooms: [],
            writePolicy: {
              type: "pdf-signature",
              expectedCurrentVersionId: fixture.versionId,
              filePropertyId: fixture.propertyId,
            },
          });
          expect(result.status).toBe("ok");
        },
      });
    });

    test("linked-file pulls wait for the edit target an editor is opening", async () => {
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const opener = openClient({
          max: 1,
          connection: { statement_timeout: 5000 },
        });
        const writer = openClient({
          max: 1,
          connection: { statement_timeout: 5000 },
        });
        const observer = openClient({ max: 1 });
        const fixture = await seedFixture(opener.db);
        const openerPid =
          (
            await opener.sql<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`
          ).at(0)?.pid ?? panic("Missing opener PID");
        const writerPid =
          (
            await writer.sql<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`
          ).at(0)?.pid ?? panic("Missing writer PID");
        const openerReady = Promise.withResolvers<undefined>();
        const releaseOpener = Promise.withResolvers<undefined>();
        let openerWork: Promise<void> | undefined;
        let writerWork: Promise<void> | undefined;
        try {
          // Not againstCap: its parent writes the document once released,
          // which needs the matter row this writer holds while it waits. The
          // opener holds only the edit target, as an editor does until it
          // writes its session.
          openerWork = opener.db.transaction(async (tx) => {
            await lockDocxEditTarget({
              tx: testTransaction(tx),
              entityId: fixture.entityId,
              propertyId: fixture.propertyId,
              workspaceId: fixture.workspaceId,
            });
            openerReady.resolve(undefined);
            await releaseOpener.promise;
          });
          await withTimeout(async () => await openerReady.promise, {
            timeoutMs: 3000,
            label: "edit target barrier",
          });
          writerWork = writer.db.transaction(async (tx) => {
            const result = await writeFileVersion({
              authority: CALLER_AUTHORIZED,
              tx: testTransaction(tx),
              organizationId: fixture.organizationId,
              workspaceId: fixture.workspaceId,
              entityId: fixture.entityId,
              userId: fixture.userId,
              recordAuditEvent,
              entityVersionId: createSafeId<"entityVersion">(),
              fieldId: createSafeId<"field">(),
              fileId: allocateFileObject(),
              fileName: "replacement.docx",
              mimeType: DOCX_MIME_TYPE,
              encryption: officeFileEncryption(DOCX_MIME_TYPE),
              sizeBytes: 10,
              sha256Hex: fixture.sha256Hex,
              source: UPLOAD_DOCUMENT_SOURCE,
              savedRooms: [],
              writePolicy: {
                type: "linked-file-pull",
                expectedCurrentVersionId: fixture.versionId,
                filePropertyId: fixture.propertyId,
              },
            });
            expect(result.status).toBe("ok");
          });
          await waitForBlockedPid(observer.sql, {
            waitingPid: writerPid,
            holdingPid: openerPid,
          });
          releaseOpener.resolve(undefined);
          await openerWork;
          await writerWork;
        } finally {
          releaseOpener.resolve(undefined);
          await Promise.allSettled(
            [openerWork, writerWork].filter((work) => work !== undefined),
          );
          await fixture.cleanup();
        }
      });
    });

    test("a write to one file takes the document's edit locks in column order", async () => {
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const holder = openClient({
          max: 1,
          connection: { statement_timeout: 5000 },
        });
        const writer = openClient({
          max: 1,
          connection: { statement_timeout: 5000 },
        });
        const observer = openClient({ max: 1 });
        const fixture = await seedFixture(holder.db);
        // Later in column order than the column with the shared edit.
        const secondPropertyId = createSafeId<"property">();
        expect(
          compareCodeUnit(fixture.propertyId, secondPropertyId),
        ).toBeLessThan(0);
        const holderPid =
          (
            await holder.sql<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`
          ).at(0)?.pid ?? panic("Missing holder PID");
        const writerPid =
          (
            await writer.sql<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`
          ).at(0)?.pid ?? panic("Missing writer PID");
        const firstLocked = Promise.withResolvers<undefined>();
        const takeSecond = Promise.withResolvers<undefined>();
        let holderWork: Promise<void> | undefined;
        let writerWork: Promise<void> | undefined;
        try {
          await holder.db.insert(properties).values({
            id: secondPropertyId,
            workspaceId: fixture.workspaceId,
            name: "Second file",
            content: { type: "file", version: 1 },
            tool: { type: "manual-input", version: 1 },
            status: "fresh",
            system: false,
            kinds: ["document"],
          });
          await holder.db.insert(fields).values({
            id: createSafeId<"field">(),
            workspaceId: fixture.workspaceId,
            entityVersionId: fixture.versionId,
            propertyId: secondPropertyId,
            content: {
              type: "file",
              version: 1,
              id: allocateFileObject(),
              fileName: "second.docx",
              mimeType: DOCX_MIME_TYPE,
              sizeBytes: 10,
              sha256Hex: fixture.sha256Hex,
              encrypted: false,
              pdfFileId: null,
            },
          });
          // Withdrawing the version takes both edit locks, without the matter.
          holderWork = holder.db.transaction(async (tx) => {
            await lockDocxEditTarget({
              tx: testTransaction(tx),
              entityId: fixture.entityId,
              propertyId: fixture.propertyId,
              workspaceId: fixture.workspaceId,
            });
            firstLocked.resolve(undefined);
            await takeSecond.promise;
            await lockDocxEditTarget({
              tx: testTransaction(tx),
              entityId: fixture.entityId,
              propertyId: secondPropertyId,
              workspaceId: fixture.workspaceId,
            });
          });
          await withTimeout(async () => await firstLocked.promise, {
            timeoutMs: 3000,
            label: "first edit lock",
          });
          writerWork = writer.db.transaction(async (tx) => {
            const result = await writeFileVersion({
              authority: CALLER_AUTHORIZED,
              tx: testTransaction(tx),
              organizationId: fixture.organizationId,
              workspaceId: fixture.workspaceId,
              entityId: fixture.entityId,
              userId: fixture.userId,
              recordAuditEvent,
              entityVersionId: createSafeId<"entityVersion">(),
              fieldId: createSafeId<"field">(),
              fileId: allocateFileObject(),
              fileName: "replacement.docx",
              mimeType: DOCX_MIME_TYPE,
              encryption: officeFileEncryption(DOCX_MIME_TYPE),
              sizeBytes: 10,
              sha256Hex: fixture.sha256Hex,
              source: UPLOAD_DOCUMENT_SOURCE,
              savedRooms: [],
              writePolicy: {
                type: "linked-file-pull",
                expectedCurrentVersionId: fixture.versionId,
                filePropertyId: secondPropertyId,
              },
            });
            expect(result.status).toBe("ok");
          });
          await waitForBlockedPid(observer.sql, {
            waitingPid: writerPid,
            holdingPid: holderPid,
          });
          takeSecond.resolve(undefined);
          await holderWork;
          await writerWork;
        } finally {
          takeSecond.resolve(undefined);
          await Promise.allSettled(
            [holderWork, writerWork].filter((work) => work !== undefined),
          );
          await fixture.cleanup();
        }
      });
    });

    test.each(
      VERSION_WRITERS.flatMap((writer) =>
        ROOM_WRITERS.map((store) => ({ ...writer, ...store })),
      ),
    )(
      "$version and $change of its shared edit both finish",
      async ({ write, store }) => {
        await withGatedTestClients(databaseUrl, async ({ openClient }) => {
          const connection = { statement_timeout: 5000 };
          const versionClient = openClient({ max: 1, connection });
          const roomClient = openClient({ max: 1, connection });
          const observer = openClient({ max: 1 });
          const fixture = await seedFixture(observer.db);
          const versionPid = await readPid(versionClient);
          const roomPid = await readPid(roomClient);
          const roomMoved = Promise.withResolvers<undefined>();
          const finishVersion = Promise.withResolvers<undefined>();
          let versionWork: Promise<void> | undefined;
          let roomWork: Promise<void> | undefined;
          try {
            const versionId = await addCurrentVersion(observer.db, fixture);

            // Stops with the room moved and the matter not yet updated.
            versionWork = write({
              db: versionClient.db,
              fixture,
              audit: async (_tx, events) => {
                if (
                  [events]
                    .flat()
                    .some(
                      ({ resourceType }) =>
                        resourceType === AUDIT_RESOURCE_TYPE.FOLIO_COLLAB_ROOM,
                    )
                ) {
                  roomMoved.resolve(undefined);
                  await finishVersion.promise;
                }
              },
            });
            await withTimeout(async () => await roomMoved.promise, {
              timeoutMs: 3000,
              label: "moved room",
            });
            roomWork = store(roomClient.db, fixture);
            await waitForBlockedPid(observer.sql, {
              waitingPid: roomPid,
              holdingPid: versionPid,
            });
            finishVersion.resolve(undefined);
            await versionWork;
            await roomWork;

            const document = await observer.db.query.entities.findFirst({
              where: { id: { eq: fixture.entityId } },
            });
            const room = await observer.db.query.folioCollabRooms.findFirst({
              where: { id: { eq: fixture.roomId } },
            });
            expect(document?.currentVersionId).not.toBe(versionId);
            expect(room?.baseVersionId).toBe(
              document?.currentVersionId ?? panic("Missing current version"),
            );
          } finally {
            finishVersion.resolve(undefined);
            await Promise.allSettled(
              [versionWork, roomWork].filter((work) => work !== undefined),
            );
            await fixture.cleanup();
          }
        });
      },
    );

    test("two saves for members whose role reaches the matter both finish", async () => {
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const connection = { statement_timeout: 5000 };
        const savers = [
          openClient({ max: 1, connection }),
          openClient({ max: 1, connection }),
        ];
        const gateClient = openClient({ max: 1 });
        const observer = openClient({ max: 1 });
        const fixture = await seedFixture(observer.db);
        const saverPids = await Promise.all(savers.map(readPid));
        const gateHeld = Promise.withResolvers<undefined>();
        const releaseGate = Promise.withResolvers<undefined>();
        const work: Promise<unknown>[] = [];
        try {
          // Without an assignment, the member's access rests on the matter.
          await observer.db
            .delete(workspaceMembers)
            .where(eq(workspaceMembers.workspaceId, fixture.workspaceId));
          await observer.db
            .update(workspaces)
            .set({ visibility: MATTER_VISIBILITY.allMembers })
            .where(eq(workspaces.id, fixture.workspaceId));
          // A reference to the matter lets a SHARE lock pass and stops the
          // UPDATE lock these saves need.
          work.push(
            gateClient.db.transaction(async (tx) => {
              await tx
                .select({ id: workspaces.id })
                .from(workspaces)
                .where(eq(workspaces.id, fixture.workspaceId))
                .for("key share");
              gateHeld.resolve(undefined);
              await releaseGate.promise;
            }),
          );
          await withTimeout(async () => await gateHeld.promise, {
            timeoutMs: 3000,
            label: "referenced matter",
          });
          const saves = savers.map(
            async ({ db }) =>
              await db.transaction(
                async (tx) =>
                  await writeFileVersion({
                    authority: filledDocumentAuthority({
                      organizationId: fixture.organizationId,
                      userId: fixture.userId,
                      workspaceId: fixture.workspaceId,
                      writes: "update",
                    }),
                    tx: testTransaction(tx),
                    organizationId: fixture.organizationId,
                    workspaceId: fixture.workspaceId,
                    entityId: fixture.entityId,
                    userId: fixture.userId,
                    recordAuditEvent,
                    entityVersionId: createSafeId<"entityVersion">(),
                    fieldId: createSafeId<"field">(),
                    fileId: allocateFileObject(),
                    fileName: "replacement.docx",
                    mimeType: DOCX_MIME_TYPE,
                    encryption: officeFileEncryption(DOCX_MIME_TYPE),
                    sizeBytes: 10,
                    sha256Hex: fixture.sha256Hex,
                    source: UPLOAD_DOCUMENT_SOURCE,
                    savedRooms: [],
                    writePolicy: {
                      type: "linked-file-pull",
                      expectedCurrentVersionId: fixture.versionId,
                      filePropertyId: fixture.propertyId,
                    },
                  }),
              ),
          );
          work.push(...saves);
          await Promise.all(
            saverPids.map(
              async (pid) =>
                await waitForExternalState({
                  description: "the save waits for the matter",
                  read: async () =>
                    (
                      await observer.sql<{ blocked: boolean }[]>`
                        SELECT cardinality(pg_blocking_pids(${pid})) > 0 AS blocked`
                    ).at(0)?.blocked === true,
                }),
            ),
          );
          releaseGate.resolve(undefined);

          const statuses = (await Promise.all(saves)).map(
            ({ status }) => status,
          );
          // The second finds the version it was made from replaced.
          expect(statuses.toSorted(compareCodeUnit)).toEqual([
            "current-version-changed",
            "ok",
          ]);
        } finally {
          releaseGate.resolve(undefined);
          await Promise.allSettled(work);
          await fixture.cleanup();
        }
      });
    });

    test.each([
      { held: "nothing", mode: null },
      { held: "a reference to the matter", mode: "key share" as const },
    ])("matter activity is refused under $held", async ({ mode }) => {
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const { db } = openClient({ max: 1 });
        const fixture = await seedFixture(db);
        const activity = async () =>
          await db.query.workspaces.findFirst({
            where: { id: { eq: fixture.workspaceId } },
            columns: { lastActivityAt: true },
          });
        try {
          const before = await activity();
          const refusal = await rejectionOf(
            db.transaction(async (tx) => {
              if (mode !== null) {
                await withAggregateLock({
                  tx: testTransaction(tx),
                  aggregate: "workspace",
                  id: {
                    id: fixture.workspaceId,
                    organizationId: fixture.organizationId,
                  },
                  mode,
                });
              }
              await touchMatterActivity({
                tx: testTransaction(tx),
                workspaceId: fixture.workspaceId,
                at: new Date(0),
              });
            }),
          );
          expect(isPanic(refusal)).toBe(true);
          expect(await activity()).toEqual(before);
        } finally {
          await fixture.cleanup();
        }
      });
    });

    test("a restore that waited for the matter's archive is refused", async () => {
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const connection = { statement_timeout: 5000 };
        const archive = openClient({ max: 1, connection });
        const restore = openClient({ max: 1, connection });
        const observer = openClient({ max: 1 });
        const fixture = await seedFixture(observer.db);
        const archivePid = await readPid(archive);
        const restorePid = await readPid(restore);
        const archived = Promise.withResolvers<undefined>();
        const releaseArchive = Promise.withResolvers<undefined>();
        const work: Promise<unknown>[] = [];
        try {
          const versionId = await addCurrentVersion(observer.db, fixture);
          work.push(
            archive.db.transaction(async (tx) => {
              await tx
                .update(workspaces)
                .set({ status: "archived" })
                .where(eq(workspaces.id, fixture.workspaceId));
              archived.resolve(undefined);
              await releaseArchive.promise;
            }),
          );
          await withTimeout(async () => await archived.promise, {
            timeoutMs: 3000,
            label: "archived matter",
          });
          const restoring = restoreFixtureVersion({
            db: restore.db,
            fixture,
            audit: recordAuditEvent,
          });
          work.push(restoring);
          await waitForBlockedPid(observer.sql, {
            waitingPid: restorePid,
            holdingPid: archivePid,
          });
          releaseArchive.resolve(undefined);

          expect(await restoring).toMatchObject({
            code: 409,
            response: { code: "workspace_not_active" },
          });
          expect(
            await observer.db.query.entities.findFirst({
              where: { id: { eq: fixture.entityId } },
              columns: { currentVersionId: true },
            }),
          ).toEqual({ currentVersionId: versionId });
          expect(
            await observer.db.$count(
              entityVersions,
              eq(entityVersions.entityId, fixture.entityId),
            ),
          ).toBe(2);
        } finally {
          releaseArchive.resolve(undefined);
          await Promise.allSettled(work);
          await fixture.cleanup();
        }
      });
    });

    test.each([...VERSION_WRITERS, FINALIZED_UPLOAD])(
      "$version and the dispatch of its document's run both finish",
      async ({ write }) => {
        await withGatedTestClients(databaseUrl, async ({ openClient }) => {
          const connection = { statement_timeout: 5000 };
          const versionClient = openClient({ max: 1, connection });
          const dispatchClient = openClient({ max: 1, connection });
          const gateClient = openClient({ max: 1 });
          const observer = openClient({ max: 1 });
          const fixture = await seedFixture(observer.db);
          const versionPid = await readPid(versionClient);
          const dispatchPid = await readPid(dispatchClient);
          const gatePid = await readPid(gateClient);
          const gateHeld = Promise.withResolvers<undefined>();
          const releaseGate = Promise.withResolvers<undefined>();
          const work: Promise<unknown>[] = [];
          try {
            const versionId = await addCurrentVersion(observer.db, fixture);
            const runId = await queueExtraction(
              observer.db,
              fixture,
              versionId,
            );
            await observer.db
              .update(workspaces)
              .set({ lastActivityAt: new Date(0) })
              .where(eq(workspaces.id, fixture.workspaceId));

            // A new version's fields reference the file column, so this stops
            // the writer with the document locked and the matter's activity
            // not yet recorded.
            work.push(
              gateClient.db.transaction(async (tx) => {
                await tx
                  .select({ id: properties.id })
                  .from(properties)
                  .where(eq(properties.id, fixture.propertyId))
                  .for("update");
                gateHeld.resolve(undefined);
                await releaseGate.promise;
              }),
            );
            await withTimeout(async () => await gateHeld.promise, {
              timeoutMs: 3000,
              label: "held file column",
            });
            work.push(
              write({
                db: versionClient.db,
                fixture,
                audit: recordAuditEvent,
              }),
            );
            await waitForBlockedPid(observer.sql, {
              waitingPid: versionPid,
              holdingPid: gatePid,
            });
            work.push(
              processDocumentProcessingRun(
                asTestRaw<typeof rootDb>(dispatchClient.db),
                runId,
                new AbortController().signal,
              ),
            );
            await waitForBlockedPid(observer.sql, {
              waitingPid: dispatchPid,
              holdingPid: versionPid,
            });
            releaseGate.resolve(undefined);
            await Promise.all(work);

            const document = await observer.db.query.entities.findFirst({
              where: { id: { eq: fixture.entityId } },
              columns: { currentVersionId: true },
            });
            expect(document?.currentVersionId).not.toBe(versionId);
            const matter = await observer.db.query.workspaces.findFirst({
              where: { id: { eq: fixture.workspaceId } },
              columns: { lastActivityAt: true },
            });
            expect(matter?.lastActivityAt).not.toEqual(new Date(0));
            // The run reads the matter and the document after the writer.
            expect(
              await observer.db.query.documentProcessingRuns.findFirst({
                where: { id: { eq: runId } },
                columns: { status: true, errorCode: true },
              }),
            ).toEqual({
              status: "cancelled",
              errorCode: "source_superseded",
            });
          } finally {
            releaseGate.resolve(undefined);
            await Promise.allSettled(work);
            await fixture.cleanup();
          }
        });
      },
    );

    test("uploads at the same time each take the idle shared edit along", async () => {
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const { db } = openClient({
          max: 4,
          connection: { statement_timeout: 5000 },
        });
        const fixture = await seedFixture(db);
        try {
          await db
            .update(folioCollabRooms)
            .set({ lastActivityAt: new Date(0) })
            .where(eq(folioCollabRooms.id, fixture.roomId));

          const statuses = await Promise.all(
            Array.from({ length: 4 }, async () =>
              db.transaction(async (tx) => {
                const { status } = await writeFileVersion({
                  authority: CALLER_AUTHORIZED,
                  tx: testTransaction(tx),
                  organizationId: fixture.organizationId,
                  workspaceId: fixture.workspaceId,
                  entityId: fixture.entityId,
                  userId: fixture.userId,
                  recordAuditEvent,
                  entityVersionId: createSafeId<"entityVersion">(),
                  fieldId: createSafeId<"field">(),
                  fileId: allocateFileObject(),
                  fileName: "replacement.docx",
                  mimeType: DOCX_MIME_TYPE,
                  encryption: officeFileEncryption(DOCX_MIME_TYPE),
                  sizeBytes: 10,
                  sha256Hex: fixture.sha256Hex,
                  source: UPLOAD_DOCUMENT_SOURCE,
                  savedRooms: [],
                  writePolicy: { type: "replace-current-file" },
                });
                return status;
              }),
            ),
          );

          expect(statuses).toEqual(["ok", "ok", "ok", "ok"]);
          const document = await db.query.entities.findFirst({
            where: { id: { eq: fixture.entityId } },
          });
          const room = await db.query.folioCollabRooms.findFirst({
            where: { id: { eq: fixture.roomId } },
          });
          expect(document?.currentVersionId).not.toBe(fixture.versionId);
          expect(room?.baseVersionId).toBe(
            document?.currentVersionId ?? panic("Missing current version"),
          );
        } finally {
          await fixture.cleanup();
        }
      });
    });

    test("upload finalization waits before locking the pending upload", async () => {
      await againstCap({
        prepareFixture: async (db, fixture) => {
          await db
            .update(entities)
            .set({ readOnly: true })
            .where(eq(entities.id, fixture.entityId));
        },
        run: async (tx, fixture) => {
          const bytes = new ArrayBuffer(10);
          const result = await Result.gen(() =>
            finalizeEntityVersion({
              safeDb: transactionSafeDb(tx),
              recordAuditEvent,
              organizationId: fixture.organizationId,
              workspaceId: fixture.workspaceId,
              userId: fixture.userId,
              fileBuffer: bytes,
              declaredName: "replacement.txt",
              declaredMime: "text/plain",
              declaredSize: 10,
              declaredSha256Hex: fixture.sha256Hex,
              purposeData: {
                type: "entity_version",
                entityId: fixture.entityId,
                expectedCurrentVersionId: fixture.versionId,
              },
              scanned: testScannedFile({ bytes, mimeType: "text/plain" }),
              scanWarnings: undefined,
              uploadId: fixture.uploadId,
              claimRequestId: "version-lock-claim",
              promoteTmpObject: async () =>
                Result.ok({
                  intentId: createSafeId<"pendingUpload">(),
                  cleanup: async () => undefined,
                }),
            }),
          );
          expect(Result.isError(result)).toBe(true);
          expect(result).toMatchObject({
            error: { rejectReason: "entity-read-only" },
          });
        },
      });
    });

    test("publication holds UPDATE before acquiring its room", async () => {
      await againstCap({
        workspaceMode: "update",
        run: async (tx, fixture) => {
          const result = await publishCheckpointInTransaction({
            tx,
            body: {
              roomId: fixture.roomId,
              expectedGeneration: 1,
              expectedSha256Hex: fixture.sha256Hex,
              idempotencyKey: Bun.randomUUIDv7(),
            },
            checkpointKey: "fixture-checkpoint",
            checkpointRoom: fixture.checkpointRoom,
            organizationId: fixture.organizationId,
            recordAuditEvent,
            source: {
              cleanupIntentId: createSafeId<"pendingUpload">(),
              fileId: allocateFileObject(),
              key: "fixture-source",
              organizationId: fixture.organizationId,
            },
            storedSha256Hex: fixture.sha256Hex,
            storedSizeBytes: 10,
            userId: fixture.userId,
            workspaceId: fixture.workspaceId,
          });
          expect(result.status).toBe("checkpoint-changed");
        },
      });
    });

    test("archive waits on the cap parent before checking activity", async () => {
      await againstCap({
        workspaceMode: "update",
        run: async (tx, fixture) => {
          const result = await Result.gen(() =>
            archiveWorkspaceHandler({
              safeDb: archiveSafeDbIn(tx, fixture),
              workspaceId: fixture.workspaceId,
              recordAuditEvent,
            }),
          );
          expect(result).toEqual(Result.ok({ success: true }));
          expect(
            (
              await tx
                .select({ status: workspaces.status })
                .from(workspaces)
                .where(eq(workspaces.id, fixture.workspaceId))
            ).at(0)?.status,
          ).toBe("archived");
        },
      });
    });
  });
}
