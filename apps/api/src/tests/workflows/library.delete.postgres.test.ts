import { panic } from "better-result";
import { and, eq } from "drizzle-orm";
import { deepStrictEqual } from "node:assert";
import * as v from "valibot";

import { member } from "@/api/db/auth-schema";
import {
  auditLogs,
  bufferObjectCleanupIntents,
  libraryEditions,
  libraryRevisionParts,
  libraryRevisions,
  librarySourceFiles,
  libraryWorks,
} from "@/api/db/schema";
import { createSafeDb, createScopedDb, markRlsDatabase } from "@/api/db/scoped";
import type { Transaction } from "@/api/db/types";
import { envBase } from "@/api/env-base";
import removeWork from "@/api/handlers/library/delete";
import { unwrapStatus } from "@/api/http/status";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  type AuditRecorder,
  createAuditRecorder,
} from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { lockLibraryWorkForRemoval } from "@/api/lib/db/aggregate-lock";
import { createLibrarySourceKey } from "@/api/lib/file-key";
import { lockLibrarySourcePublication } from "@/api/lib/library/source-upload";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { brandPersistedUserId } from "@/api/lib/safe-id-boundaries";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { waitForBlockedPid } from "@/api/tests/helpers/wait-for-blocked-pid";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";
import { seedMemberBillingScaling } from "@/api/tests/read-scaling/member-billing-access";

testPostgresWriteWorkflow(
  removeWork,
  "library removal owns the audit and object cleanup once and preserves a shared edition source",
  async (verify, databaseUrl) => {
    await withGatedTestClients(databaseUrl, async ({ openClient }) => {
      const observer = openClient();
      const { db, organizationId, actorUserId, targetMemberId, cleanup } =
        await seedMemberBillingScaling(observer.db, 2);
      const store = startFakeS3();
      const competing: Promise<unknown>[] = [];
      try {
        const [intern] = await db
          .update(member)
          .set({ role: "intern" })
          .where(
            and(
              eq(member.id, targetMemberId),
              eq(member.organizationId, organizationId),
            ),
          )
          .returning({ userId: member.userId });
        if (!intern) {
          panic("Missing library intern");
        }
        const target = {
          id: createSafeId<"libraryWork">(),
          title: "Commentary",
        };
        const sibling = {
          id: createSafeId<"libraryWork">(),
          title: "Reference",
        };
        const edition = (work: typeof target) => {
          const id = createSafeId<"libraryEdition">();
          const sourceObjectKey = createLibrarySourceKey({
            organizationId,
            editionId: id,
            sanitizedFileName: "edition.docx",
          });
          return { id, workId: work.id, sourceObjectKey };
        };
        const primary = edition(target);
        const retained = edition(sibling);
        const privateKey = primary.sourceObjectKey;
        const sharedKey = retained.sourceObjectKey;
        const bucket = envBase.S3_BUCKET;
        for (const key of [privateKey, sharedKey]) {
          store.put(bucket, key, "edition");
        }
        const source = {
          id: createSafeId<"librarySourceFile">(),
          objectKey: privateKey,
        };
        const editions = [
          primary,
          {
            id: createSafeId<"libraryEdition">(),
            workId: target.id,
            sourceObjectKey: sharedKey,
          },
          retained,
        ];
        const revisionId = createSafeId<"libraryRevision">();
        const scope = createScopedDb(
          markRlsDatabase(db),
          [],
          organizationId,
          actorUserId,
        );
        await scope(async (tx) => {
          await tx.insert(libraryWorks).values(
            [target, sibling].map((work) => ({
              ...work,
              organizationId,
              createdBy: actorUserId,
            })),
          );
          await tx.insert(libraryEditions).values(
            editions.map((row, index) => ({
              ...row,
              organizationId,
              createdBy: actorUserId,
              editionLabel: String(index),
              sourceSha256Hex: "a".repeat(64),
              sourceFilename: "edition.docx",
              sourceByteSize: 7,
              sourceMime:
                "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            })),
          );
          await tx.insert(libraryRevisions).values({
            id: revisionId,
            organizationId,
            editionId: primary.id,
            revisionNumber: 1,
          });
          await tx.insert(librarySourceFiles).values({
            ...source,
            organizationId,
            createdBy: actorUserId,
            sha256Hex: "a".repeat(64),
            filename: "edition.docx",
            byteSize: 7,
            mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
          });
          await tx.insert(libraryRevisionParts).values({
            id: createSafeId<"libraryRevisionPart">(),
            organizationId,
            editionId: primary.id,
            revisionId,
            sourceFileId: source.id,
            logicalPartId: "p-001",
            ordinal: 0,
            partLabel: "Part one",
          });
        });
        const winner = openClient({ max: 1 });
        const competitor = openClient({ max: 1 });
        const pid = async (client: typeof winner) =>
          (
            await client.sql<{ pid: number }[]>`select pg_backend_pid() as pid`
          ).at(0)?.pid ?? panic("Missing writer backend");
        const holdingPid = await pid(winner);
        const waitingPid = await pid(competitor);
        // A publisher holding a revision must still be able to activate it
        // while a removal waits. NOWAIT detects an inverted lock immediately.
        const publisher = createScopedDb(
          markRlsDatabase(winner.db),
          [],
          organizationId,
          actorUserId,
        );
        const remover = createScopedDb(
          markRlsDatabase(competitor.db),
          [],
          organizationId,
          actorUserId,
        );
        const assertRemovalWaits = async (
          hold: (tx: Transaction) => Promise<unknown>,
          whileWaiting?: (tx: Transaction) => Promise<unknown>,
        ) => {
          const pendingLocks: Promise<unknown>[] = [];
          try {
            await publisher(async (tx) => {
              await hold(tx);
              pendingLocks.push(
                remover(
                  async (other) =>
                    await lockLibraryWorkForRemoval(other, {
                      organizationId,
                      workId: target.id,
                    }),
                ),
              );
              await waitForBlockedPid(observer.sql, { holdingPid, waitingPid });
              await whileWaiting?.(tx);
            });
          } finally {
            await Promise.all(pendingLocks);
          }
        };
        await assertRemovalWaits(
          async (tx) =>
            await lockLibraryWorkForRemoval(tx, {
              organizationId,
              workId: sibling.id,
            }),
        );
        await assertRemovalWaits(
          async (tx) =>
            await lockLibrarySourcePublication(tx, organizationId, []),
        );
        await assertRemovalWaits(
          async (tx) =>
            await tx
              .select({ id: libraryRevisions.id })
              .from(libraryRevisions)
              .where(eq(libraryRevisions.id, revisionId))
              .for("update"),
          async (tx) =>
            await tx
              .select({ id: libraryEditions.id })
              .from(libraryEditions)
              .where(eq(libraryEditions.id, primary.id))
              .for("no key update", { noWait: true }),
        );
        const input = (
          role: "owner" | "intern",
          compete?: () => Promise<unknown>,
        ) => {
          const userId =
            role === "owner"
              ? actorUserId
              : brandPersistedUserId(intern.userId);
          const request = new Request("https://example.test/library", {
            method: "DELETE",
          });
          const database = markRlsDatabase(compete ? winner.db : competitor.db);
          const record = createAuditRecorder({
            organizationId,
            workspaceId: null,
            userId,
            request,
            server: null,
          });
          const audit: AuditRecorder = async (tx, event) => {
            if (compete) {
              competing.push(compete());
              await waitForBlockedPid(observer.sql, { holdingPid, waitingPid });
            }
            await record(tx, event);
          };
          return createTestHandlerContext<
            Parameters<typeof removeWork.handler>[0]
          >({
            memberRole: sessionMemberRole(role),
            session: { activeOrganizationId: organizationId },
            user: { id: userId },
            params: v.parse(removeWork.config.params, { workId: target.id }),
            request,
            safeDb: createSafeDb(database, [], organizationId, userId),
            scopedDb: createScopedDb(database, [], organizationId, userId),
            audit,
          });
        };
        const read = async () => {
          const statuses = (await Promise.all(competing)).map(
            (result) => unwrapStatus(result).code,
          );
          // The scoped transaction occupies the observer's only connection.
          const intents = await observer.db.$count(
            bufferObjectCleanupIntents,
            eq(bufferObjectCleanupIntents.organizationId, organizationId),
          );
          return await scope(async (tx) => ({
            works: new Set(
              await tx
                .select({ id: libraryWorks.id, title: libraryWorks.title })
                .from(libraryWorks)
                .where(eq(libraryWorks.organizationId, organizationId)),
            ),
            editions: new Set(
              await tx
                .select({
                  id: libraryEditions.id,
                  workId: libraryEditions.workId,
                  sourceObjectKey: libraryEditions.sourceObjectKey,
                })
                .from(libraryEditions)
                .where(eq(libraryEditions.organizationId, organizationId)),
            ),
            sources: await tx
              .select({
                id: librarySourceFiles.id,
                objectKey: librarySourceFiles.objectKey,
              })
              .from(librarySourceFiles)
              .where(eq(librarySourceFiles.organizationId, organizationId)),
            events: await tx
              .select({
                userId: auditLogs.userId,
                action: auditLogs.action,
                id: auditLogs.resourceId,
              })
              .from(auditLogs)
              .where(
                and(
                  eq(auditLogs.organizationId, organizationId),
                  eq(auditLogs.resourceType, AUDIT_RESOURCE_TYPE.LIBRARY_WORK),
                ),
              ),
            intents,
            objects: new Set(store.objects.keys()),
            removed: store.requests
              .filter(({ method }) => method === "DELETE")
              .map(({ key }) => key),
            statuses,
          }));
        };
        const before = {
          works: new Set([target, sibling]),
          editions: new Set(editions),
          sources: [source],
          events: [],
          intents: 0,
          objects: new Set([
            `${bucket}/${privateKey}`,
            `${bucket}/${sharedKey}`,
          ]),
          removed: [],
          statuses: [],
        };
        deepStrictEqual(await read(), before);
        const scenario = {
          read,
          before,
          refused: input("intern"),
          refusal: {
            code: 403,
            response: { code: "forbidden", message: "Forbidden" },
          },
          retry: input(
            "owner",
            async () => await removeWork.handler(input("owner")),
          ),
          success: { deleted: true, id: target.id },
          after: {
            works: new Set([sibling]),
            editions: new Set([retained]),
            sources: [],
            events: [
              {
                userId: actorUserId,
                action: AUDIT_ACTION.DELETE,
                id: target.id,
              },
            ],
            intents: 0,
            objects: new Set([`${bucket}/${sharedKey}`]),
            removed: [privateKey],
            statuses: [404],
          },
        };
        await verify(scenario);
      } finally {
        await Promise.allSettled(competing);
        store.stop();
        await cleanup();
      }
    });
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
