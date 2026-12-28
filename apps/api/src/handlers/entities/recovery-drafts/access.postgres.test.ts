import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { and, eq, inArray } from "drizzle-orm";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { DAY_IN_MS } from "@stll/time";

import { member, user } from "@/api/db/auth-schema";
import {
  auditLogs,
  desktopEditSessions,
  entities,
  entityVersions,
  fields,
  workspaceMembers,
} from "@/api/db/schema";
import { createSafeDb, createScopedDb, markRlsDatabase } from "@/api/db/scoped";
import { envBase } from "@/api/env-base";
import downloadDraft, {
  createDraftDownload,
} from "@/api/handlers/entities/recovery-drafts/download";
import listDrafts from "@/api/handlers/entities/recovery-drafts/list";
import { unwrapStatus } from "@/api/http/status";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  createAuditRecorder,
} from "@/api/lib/audit-log";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { hashDesktopEditSessionToken } from "@/api/lib/desktop-edit-sessions";
import { createFileKey } from "@/api/lib/files/utils";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { recordNewOrganizationAccessState } from "@/api/lib/usage/organization-access-state";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import {
  mintAuthProviderId,
  mintAuthProviderIdValue,
} from "@/api/tests/helpers/auth-provider-id";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import {
  seedMemberRemovalMatter,
  seedMemberRemovalOrganization,
} from "@/api/tests/helpers/member-removal-matter";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { testDocxFile } from "@/api/tests/helpers/scanned-file";
import {
  readScalingViolations,
  writeScalingViolations,
} from "@/api/tests/read-scaling/measurement";
import {
  recoveryDraftDownloadScalingScenario,
  recoveryDraftListScalingScenario,
} from "@/api/tests/read-scaling/recovery-drafts";

const databaseUrl = process.env["DATABASE_URL"] ?? "";
const enabled = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

describe.skipIf(!enabled)("recovery drafts (PostgreSQL)", () => {
  test("recovery is for the author and for administrators, for 30 days, decided anew at download time", async () => {
    await withGatedTestClients(databaseUrl, async ({ openClient }) => {
      const { db } = openClient();
      const organizationId = mintAuthProviderId<"organization">();
      const actors = {
        owner: mintAuthProviderId<"user">(),
        admin: mintAuthProviderId<"user">(),
        member: mintAuthProviderId<"user">(),
      };
      try {
        await db.insert(user).values(
          Object.values(actors).map((id) => ({
            id,
            name: "Reviewer",
            email: `${id}@recovery.test`,
          })),
        );
        const now = await seedMemberRemovalOrganization(db, organizationId);
        await recordNewOrganizationAccessState(db, { organizationId, now });
        await db.insert(member).values(
          Object.entries(actors).map(([role, userId]) => ({
            id: mintAuthProviderIdValue(),
            userId,
            organizationId,
            role,
            createdAt: now,
          })),
        );
        const { workspaceId, session, checkpoint } =
          await seedMemberRemovalMatter(db, {
            organizationId,
            owner: actors.owner,
            editor: actors.member,
            now,
          });
        await db
          .insert(workspaceMembers)
          .values({ workspaceId, userId: actors.admin });
        const { entityId, propertyId, baseVersionId } = session;
        const currentVersionId = createSafeId<"entityVersion">();
        await db.insert(entityVersions).values({
          id: currentVersionId,
          workspaceId,
          entityId,
          versionNumber: 2,
        });
        await db
          .update(entities)
          .set({ currentVersionId })
          .where(eq(entities.id, entityId));
        await db.insert(fields).values(
          [baseVersionId, currentVersionId].map((entityVersionId) => ({
            id: createSafeId<"field">(),
            workspaceId,
            propertyId,
            entityVersionId,
            content: {
              version: 1 as const,
              type: "file" as const,
              id: createSafeId<"userFile">(),
              fileName: "Agreement.docx",
              mimeType: DOCX_MIME_TYPE,
              sizeBytes: 1,
              encrypted: false as const,
              sha256Hex: "b".repeat(64),
              pdfFileId: null,
            },
          })),
        );
        const changeSession = async (
          status: "revoked" | "cancelled",
          closedAt: Date,
        ) => {
          await db
            .update(desktopEditSessions)
            .set({ status, closedAt })
            .where(eq(desktopEditSessions.id, session.id));
        };
        await changeSession("revoked", now);
        const database = markRlsDatabase(db);
        const scope = [workspaceId];
        const context = (role: keyof typeof actors, url: string) => {
          const userId = actors[role];
          const request = new Request(url);
          return {
            request,
            workspaceId,
            memberRole: sessionMemberRole(role),
            session: { activeOrganizationId: organizationId },
            user: { id: userId },
            safeDb: createSafeDb(database, scope, organizationId, userId),
            scopedDb: createScopedDb(database, scope, organizationId, userId),
            audit: createAuditRecorder({
              organizationId,
              workspaceId,
              userId,
              request,
              server: null,
            }),
          };
        };
        const root = `https://example.test/v1/entities/${workspaceId}/entity`;
        const listInput = (role: keyof typeof actors) =>
          createTestHandlerContext<Parameters<typeof listDrafts.handler>[0]>({
            ...context(role, `${root}/${entityId}/recovery-drafts`),
            route: "/v1/entities/:workspaceId/entity/:entityId/recovery-drafts",
            params: { workspaceId, entityId },
            query: {},
          });
        const list = async (role: keyof typeof actors) =>
          await listDrafts.handler(listInput(role));
        const downloadInput = (
          role: keyof typeof actors,
          documentId: SafeId<"entity">,
        ) =>
          createTestHandlerContext<Parameters<typeof downloadDraft.handler>[0]>(
            {
              ...context(
                role,
                `${root}/${documentId}/recovery-drafts/${session.id}`,
              ),
              route:
                "/v1/entities/:workspaceId/entity/:entityId/recovery-drafts/:sessionId",
              params: {
                workspaceId,
                entityId: documentId,
                sessionId: session.id,
              },
            },
          );
        const downloadCode = async (
          role: keyof typeof actors,
          documentId: SafeId<"entity">,
        ) =>
          unwrapStatus(
            await downloadDraft.handler(downloadInput(role, documentId)),
          ).code;
        const expectUnavailable = async () => {
          expect(await list("owner")).toEqual({ drafts: [], nextCursor: null });
          expect(await downloadCode("owner", entityId)).toBe(404);
        };
        const expected = {
          drafts: [
            {
              id: session.id,
              fileName: "Agreement.docx",
              checkpointedAt: now.toISOString(),
              expiresAt: new Date(now.getTime() + 30 * DAY_IN_MS).toISOString(),
              sizeBytes: session.checkpointSizeBytes,
              startedFromVersion: 1,
            },
          ],
          nextCursor: null,
        };
        expect(await list("owner")).toEqual(expected);
        expect(await list("admin")).toEqual(expected);
        // The author, without any management authority.
        expect(await list("member")).toEqual(expected);
        expect(await downloadCode("owner", createSafeId<"entity">())).toBe(404);

        await changeSession("cancelled", now);
        await expectUnavailable();
        await changeSession(
          "revoked",
          new Date(now.getTime() - 31 * DAY_IN_MS),
        );
        await expectUnavailable();
        await changeSession("revoked", now);
        expect(await list("owner")).toEqual(expected);

        const downloads = async () =>
          await createScopedDb(
            database,
            scope,
            organizationId,
            actors.owner,
          )(
            async (tx) =>
              await tx
                .select({
                  actor: auditLogs.userId,
                  document: auditLogs.resourceId,
                })
                .from(auditLogs)
                .where(
                  and(
                    eq(auditLogs.organizationId, organizationId),
                    eq(auditLogs.workspaceId, workspaceId),
                    eq(auditLogs.action, AUDIT_ACTION.DOWNLOAD),
                    eq(auditLogs.resourceType, AUDIT_RESOURCE_TYPE.ENTITY),
                  ),
                ),
          );
        const corrupt = createDraftDownload(
          async ({ key }) =>
            await Promise.resolve(
              testDocxFile(new Uint8Array(checkpoint.byteLength), key),
            ),
        );
        expect(
          unwrapStatus(await corrupt.handler(downloadInput("owner", entityId))),
        ).toEqual({
          code: 500,
          value: { message: "Draft content could not be verified" },
        });
        expect(await downloads()).toEqual([]);

        const delivery = createDraftDownload(
          async ({ key, scope: tenant, mimeType }) => {
            expect(tenant).toEqual({ organizationId, workspaceId });
            expect(mimeType).toBe(DOCX_MIME_TYPE);
            expect(key).toBe(
              createFileKey({
                organizationId,
                workspaceId,
                fileId: session.checkpointFileId,
                mimeType: DOCX_MIME_TYPE,
              }),
            );
            return await Promise.resolve(testDocxFile(checkpoint, key));
          },
        );
        const response = await delivery.handler(
          downloadInput("admin", entityId),
        );
        if (!(response instanceof Response)) {
          panic("Expected the recovery attachment");
        }
        expect(response.status).toBe(200);
        expect(response.headers.get("content-disposition")).toContain(
          "attachment",
        );
        expect(response.headers.get("content-type")).toBe(DOCX_MIME_TYPE);
        expect(response.headers.get("cache-control")).toContain("no-store");
        expect(new Uint8Array(await response.arrayBuffer())).toEqual(
          new Uint8Array(checkpoint),
        );
        const receipt = [{ actor: actors.admin, document: entityId }];
        expect(await downloads()).toEqual(receipt);

        // Changes committed during storage I/O must win over the original
        // request's cached role and document eligibility.
        const writer = openClient();
        const demoting = createDraftDownload(async ({ key }) => {
          await writer.db
            .update(member)
            .set({ role: "member" })
            .where(
              and(
                eq(member.organizationId, organizationId),
                eq(member.userId, actors.admin),
              ),
            );
          return testDocxFile(checkpoint, key);
        });
        expect(
          unwrapStatus(await demoting.handler(downloadInput("admin", entityId)))
            .code,
        ).toBe(404);
        expect(await list("admin")).toEqual({ drafts: [], nextCursor: null });
        expect(await list("owner")).toEqual(expected);
        expect(await downloads()).toEqual(receipt);

        // A deleted document no longer answers for the draft; its matter does.
        const deleting = createDraftDownload(async ({ key }) => {
          await writer.db
            .update(desktopEditSessions)
            .set({
              entityId: null,
              baseVersionId: null,
              closeReason: "document_deleted",
            })
            .where(eq(desktopEditSessions.id, session.id));
          return testDocxFile(checkpoint, key);
        });
        expect(
          unwrapStatus(await deleting.handler(downloadInput("owner", entityId)))
            .code,
        ).toBe(404);
        expect(await downloads()).toEqual(receipt);
        await expectUnavailable();
        await db
          .update(desktopEditSessions)
          .set({ entityId, baseVersionId, closeReason: null })
          .where(eq(desktopEditSessions.id, session.id));

        // Withdrawing the version it started from does not take it away.
        await db
          .update(entityVersions)
          .set({ deletedAt: now, deletedBy: actors.owner })
          .where(eq(entityVersions.id, baseVersionId));
        expect(await list("owner")).toEqual(expected);
        expect(await list("member")).toEqual(expected);
        // Grow this same document's eligible history past its list cap.
        // Keep the original draft newest and download that exact file twice.
        const measureWithOlderDrafts = async (additional: number) => {
          await db.insert(desktopEditSessions).values(
            Array.from({ length: additional }, () => {
              const id = createSafeId<"desktopEditSession">();
              return {
                id,
                workspaceId,
                entityId,
                propertyId,
                baseVersionId,
                createdBy: actors.member,
                fileType: "docx" as const,
                fileName: "Agreement.docx",
                sessionTokenHash: hashDesktopEditSessionToken(id),
                tokenExpiresAt: now,
                status: "revoked" as const,
                closedAt: new Date(now.getTime() - DAY_IN_MS),
                checkpointFileId: createSafeId<"userFile">(),
                checkpointUpdatedAt: new Date(now.getTime() - DAY_IN_MS),
                checkpointSizeBytes: session.checkpointSizeBytes,
                checkpointSha256Hex: session.checkpointSha256Hex,
              };
            }),
          );
          const page = await recoveryDraftListScalingScenario.measure(
            listInput("owner"),
          );
          const attachment = await recoveryDraftDownloadScalingScenario.measure(
            downloadInput("owner", entityId),
          );
          expect(page.newest).toBe(session.id);
          expect(page.statements).toBeGreaterThan(0);
          expect(page.transactionRoundTrips).toBeGreaterThan(0);
          expect(attachment.transactionRoundTrips).toBeGreaterThan(0);
          expect(attachment.hash).toBe(session.checkpointSha256Hex);
          return { page, attachment };
        };
        const store = startFakeS3();
        try {
          store.put(
            envBase.S3_BUCKET,
            createFileKey({
              organizationId,
              workspaceId,
              fileId: session.checkpointFileId,
              mimeType: DOCX_MIME_TYPE,
            }),
            checkpoint,
            DOCX_MIME_TYPE,
          );
          const small = await measureWithOlderDrafts(10 - 1);
          const large = await measureWithOlderDrafts(200 - 10);
          expect(small.page.rows).toBe(10);
          expect(large.page.rows).toBe(50);
          expect(
            readScalingViolations({
              small: small.page,
              large: large.page,
              // Resource visibility (2), then scoped access and list (5).
              budget: { maxStatements: 7, maxTransactionRoundTrips: 4 },
            }),
          ).toEqual([]);
          expect(
            writeScalingViolations({
              small: small.attachment,
              large: large.attachment,
              // The same lookup, then a second grant (5), field read and lock (2), and audit.
              budget: { maxStatements: 15, maxTransactionRoundTrips: 6 },
            }),
          ).toEqual([]);
          expect(
            (await downloads()).filter(({ actor }) => actor === actors.owner),
          ).toHaveLength(2);
        } finally {
          store.stop();
        }
      } finally {
        await deleteOrganizationsForTest(db, [organizationId]);
        await db.delete(user).where(inArray(user.id, Object.values(actors)));
      }
    });
  });
});
