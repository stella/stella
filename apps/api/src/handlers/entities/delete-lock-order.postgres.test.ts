/**
 * A document's deletion takes the matter and then the document. Writers that
 * add a row naming both wait for the matter before they hold the document.
 */
import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";
import { and, eq, sql } from "drizzle-orm";

import { SHAREPOINT_FILE_LINK_MODE } from "@stll/api-contract/sharepoint";
import { createTestClock } from "@stll/test-kit";

import { user } from "@/api/db/auth-schema";
import type { SafeDb } from "@/api/db/safe-db";
import {
  entities,
  entityVersions,
  folioCollabRooms,
  workspaces,
} from "@/api/db/schema";
import { createSafeDb, createScopedDb, markRlsDatabase } from "@/api/db/scoped";
import { deleteEntitiesHandler } from "@/api/handlers/entities/delete";
import { renameEntityHandler } from "@/api/handlers/entities/rename-operation";
import { importSharepointFile } from "@/api/handlers/sharepoint/import-file";
import { createLinkedFile } from "@/api/handlers/sharepoint/sync/create-link";
import createTaskComment from "@/api/handlers/tasks/comments/create";
import { createSafeId } from "@/api/lib/branded-types";
import {
  createPdfSigningToken,
  hashPdfSigningToken,
  openPdfSigningSession,
} from "@/api/lib/files/pdf-signing/sessions";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import type { GatedTestDb } from "@/api/tests/gated-test-database";
import { seedDocumentMatter } from "@/api/tests/helpers/document-matter-fixture";
import type { SeededDocumentMatter } from "@/api/tests/helpers/document-matter-fixture";
import { createFakeGraph } from "@/api/tests/helpers/fake-graph";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import {
  testGraphAccess,
  withOutboundTestFetch,
} from "@/api/tests/helpers/outbound-test-fetch";
import { testRequestBudget } from "@/api/tests/helpers/request-budget";
import { SHAREPOINT_TEST_ACCESS_TOKEN } from "@/api/tests/helpers/sharepoint-documents";
import { waitForBlockedPid } from "@/api/tests/helpers/wait-for-blocked-pid";

const databaseUrl = process.env["DATABASE_URL"];
const enabled = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

const DRIVE_ID = "b!matterDocuments";
const FOLDER_ID = "01LEASES";
const ITEM_ID = "01LEASE";
const discardAuditEvent = async () => undefined;

type WriterOptions = {
  db: GatedTestDb;
  f: SeededDocumentMatter;
  graph: ReturnType<typeof createFakeGraph>;
  safeDb: SafeDb;
};

type Writer = {
  writes: string;
  prepare?: (options: Omit<WriterOptions, "safeDb">) => Promise<void>;
  write: (options: WriterOptions) => Promise<unknown>;
  /** The writer's answer once the document is gone. */
  answer: unknown;
};

const scopeOf = (db: GatedTestDb, f: SeededDocumentMatter) =>
  [markRlsDatabase(db), [f.workspaceId], f.organizationId, f.userId] as const;

const WRITERS: Writer[] = [
  {
    writes: "a comment",
    prepare: async ({ db, f }) => {
      await db
        .update(entities)
        .set({ kind: "task" })
        .where(eq(entities.id, f.entityId));
    },
    write: async ({ db, f, safeDb }) =>
      await createTaskComment.handler(
        createTestHandlerContext<
          Parameters<typeof createTaskComment.handler>[0]
        >({
          audit: discardAuditEvent,
          body: { body: "Please review", mentions: [] },
          params: { workspaceId: f.workspaceId, taskId: f.entityId },
          safeDb,
          scopedDb: createScopedDb(...scopeOf(db, f)),
          session: { activeOrganizationId: f.organizationId },
          user: { id: f.userId },
          workspaceId: f.workspaceId,
        }),
      ),
    answer: expect.objectContaining({
      code: 404,
      response: expect.objectContaining({ code: "task_not_found" }),
    }),
  },
  {
    writes: "a name of its own",
    prepare: async ({ db, f }) => {
      await db
        .update(workspaces)
        .set({ documentNamingEnabled: true })
        .where(eq(workspaces.id, f.workspaceId));
    },
    write: async ({ f, safeDb }) =>
      await Result.gen(() =>
        renameEntityHandler({
          safeDb,
          workspaceId: f.workspaceId,
          recordAuditEvent: discardAuditEvent,
          body: { entityId: f.entityId, name: "Lease agreement" },
        }),
      ),
    answer: expect.objectContaining({
      error: expect.objectContaining({ status: 404 }),
    }),
  },
  {
    writes: "a signing exchange",
    write: async ({ f, safeDb }) => {
      const clock = createTestClock();
      const expiresAt = new Date(clock.now() + 120_000);
      return await safeDb(
        async (tx) =>
          await openPdfSigningSession({
            now: new Date(clock.now()),
            recordAuditEvent: discardAuditEvent,
            tx,
            values: {
              baseVersionId: f.currentVersionId,
              createdBy: f.userId,
              entityId: f.entityId,
              handoffExpiresAt: expiresAt,
              handoffTokenHash: hashPdfSigningToken(
                createPdfSigningToken({ userId: null }),
              ),
              id: createSafeId<"pdfSigningSession">(),
              propertyId: f.propertyId,
              tokenExpiresAt: expiresAt,
              workspaceId: f.workspaceId,
            },
          }),
      );
    },
    answer: Result.ok({ status: "version-changed" }),
  },
  {
    writes: "the link of an earlier import",
    prepare: async ({ db, f, graph }) => {
      graph.put(DRIVE_ID, ITEM_ID, { eTag: '"{A1},1"', cTag: '"c:{A1},1"' });
      await db
        .update(entityVersions)
        .set({
          source: {
            kind: "sharepoint",
            driveId: DRIVE_ID,
            itemId: ITEM_ID,
            eTag: '"{A1},1"',
            webUrl: "https://contoso.sharepoint.com/lease.txt",
            contentHash: "b".repeat(64),
          },
        })
        .where(eq(entityVersions.id, f.currentVersionId));
    },
    write: async ({ db, f, safeDb }) =>
      (
        await importSharepointFile({
          budget: testRequestBudget(),
          graphAccess: testGraphAccess(SHAREPOINT_TEST_ACCESS_TOKEN),
          ref: { driveId: DRIVE_ID, itemId: ITEM_ID },
          target: {
            safeDb,
            scopedDb: createScopedDb(...scopeOf(db, f)),
            organizationId: f.organizationId,
            workspaceId: f.workspaceId,
            workspace: { id: f.workspaceId, status: "active" },
            userId: f.userId,
            memberRole: sessionMemberRole("member"),
            recordAuditEvent: discardAuditEvent,
            parentId: null,
            mode: SHAREPOINT_FILE_LINK_MODE.snapshot,
          },
        })
      ).unwrap(),
    answer: expect.objectContaining({ status: "created" }),
  },
  {
    writes: "the link of a file saved to SharePoint",
    prepare: async ({ graph }) => {
      graph.putFolder(DRIVE_ID, FOLDER_ID);
    },
    write: async ({ f, safeDb }) =>
      await createLinkedFile({
        graphAccess: testGraphAccess(SHAREPOINT_TEST_ACCESS_TOKEN),
        accessWarning: { type: "clear" },
        writer: {
          safeDb,
          organizationId: f.organizationId,
          workspaceId: f.workspaceId,
          userId: f.userId,
          recordAuditEvent: discardAuditEvent,
        },
        entityId: f.entityId,
        version: {
          id: f.currentVersionId,
          bytes: new TextEncoder().encode("Lease agreement"),
        },
        destination: {
          driveId: DRIVE_ID,
          parentItemId: FOLDER_ID,
          fileName: "Lease agreement.docx",
        },
        now: new Date(createTestClock().now()),
        signal: null,
      }),
    answer: Result.ok({ type: "superseded" }),
  },
];

describe.skipIf(!enabled)(
  "a document's deletion beside a write (postgres)",
  () => {
    test.each(WRITERS)(
      "deleting the document and writing $writes both finish",
      async ({ prepare, write, answer }) => {
        await withGatedTestClients(
          databaseUrl ?? panic("Postgres tests need DATABASE_URL"),
          async ({ openClient }) => {
            const connection = { statement_timeout: 10_000 };
            const admin = openClient({ max: 1 });
            const gate = openClient({ max: 1 });
            const deletion = openClient({ max: 1, connection });
            const writer = openClient({ max: 1, connection });
            const observer = openClient({ max: 1 });
            const pidOf = async ({ sql: query }: typeof admin) =>
              (
                await query<{ pid: number }[]>`select pg_backend_pid() as pid`
              ).at(0)?.pid ?? panic("Missing backend");
            const [gatePid, deletionPid, writerPid] = [
              await pidOf(gate),
              await pidOf(deletion),
              await pidOf(writer),
            ];
            const store = startFakeS3();
            const graph = createFakeGraph();
            const f = await seedDocumentMatter(admin.db);
            const gateHeld = Promise.withResolvers<undefined>();
            const release = Promise.withResolvers<undefined>();
            const work: Promise<unknown>[] = [];
            try {
              await prepare?.({ db: admin.db, f, graph });
              const roomId = createSafeId<"folioCollabRoom">();
              await admin.db.insert(folioCollabRooms).values({
                id: roomId,
                workspaceId: f.workspaceId,
                entityId: f.entityId,
                propertyId: f.propertyId,
                baseVersionId: f.currentVersionId,
                sourceVersionId: f.currentVersionId,
                fileName: "lease.docx",
                yjsSnapshotFileId: createSafeId<"userFile">(),
                docxCheckpointFileId: createSafeId<"userFile">(),
                lastActivityAt: sql`now() - interval '1 day'`,
              });
              // The deletion takes the document's shared edits between the
              // matter and the document: holding one stops it there.
              work.push(
                gate.db.transaction(async (tx) => {
                  await tx
                    .select({ id: folioCollabRooms.id })
                    .from(folioCollabRooms)
                    .where(eq(folioCollabRooms.id, roomId))
                    .for("update");
                  gateHeld.resolve(undefined);
                  await release.promise;
                }),
              );
              await gateHeld.promise;
              const deleting = Result.gen(() =>
                deleteEntitiesHandler({
                  body: { entityIds: [f.entityId] },
                  deletedByUserId: f.userId,
                  enqueueCleanup: async () => undefined,
                  flushSearchRepairs: async () => ({ failed: 0, repaired: 0 }),
                  organizationId: f.organizationId,
                  recordAuditEvent: discardAuditEvent,
                  safeDb: createSafeDb(...scopeOf(deletion.db, f)),
                  workspaceId: f.workspaceId,
                }),
              );
              work.push(deleting);
              await waitForBlockedPid(observer.sql, {
                waitingPid: deletionPid,
                holdingPid: gatePid,
              });
              const writing = withOutboundTestFetch(
                graph.fetch,
                async () =>
                  await write({
                    db: writer.db,
                    f,
                    graph,
                    safeDb: createSafeDb(...scopeOf(writer.db, f)),
                  }),
              );
              work.push(writing);
              await waitForBlockedPid(observer.sql, {
                waitingPid: writerPid,
                holdingPid: deletionPid,
              });
              release.resolve(undefined);

              const [deleted, written] = await Promise.all([deleting, writing]);
              expect(Result.isError(deleted) ? deleted.error : "deleted").toBe(
                "deleted",
              );
              expect(written).toEqual(answer);
              expect(
                await admin.db
                  .select({ id: entities.id })
                  .from(entities)
                  .where(
                    and(
                      eq(entities.id, f.entityId),
                      eq(entities.workspaceId, f.workspaceId),
                    ),
                  ),
              ).toEqual([]);
            } finally {
              release.resolve(undefined);
              await Promise.allSettled(work);
              store.stop();
              await deleteOrganizationsForTest(admin.db, [f.organizationId]);
              await admin.db.delete(user).where(eq(user.id, f.userId));
            }
          },
        );
      },
    );
  },
);
