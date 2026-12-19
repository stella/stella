import { panic } from "better-result";
import { expect, test } from "bun:test";
import { and, eq, inArray } from "drizzle-orm";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { dbClock } from "@stll/test-kit/db";
import { DAY_IN_MS } from "@stll/time";

import { member, organization, user } from "@/api/db/auth-schema";
import {
  auditLogs,
  desktopEditSessions,
  entities,
  entityVersions,
  fields,
  workspaceMembers,
} from "@/api/db/schema";
import { createSafeDb, createScopedDb, markRlsDatabase } from "@/api/db/scoped";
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
import { createFileKey } from "@/api/lib/files/utils";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { recordNewOrganizationAccessState } from "@/api/lib/usage/organization-access-state";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import {
  mintAuthProviderId,
  mintAuthProviderIdValue,
} from "@/api/tests/helpers/auth-provider-id";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { seedMemberRemovalMatter } from "@/api/tests/helpers/member-removal-matter";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { testDocxFile } from "@/api/tests/helpers/scanned-file";

const databaseUrl = process.env["DATABASE_URL"] ?? "";

test.skipIf(process.env["STELLA_RUN_POSTGRES_TESTS"] !== "true")(
  "recovery requires management authority, a recent revocation and live document access at download time",
  async () => {
    await withGatedTestClients(databaseUrl, async ({ openClient }) => {
      const { db } = openClient();
      const organizationId = mintAuthProviderId<"organization">();
      const actors = {
        owner: mintAuthProviderId<"user">(),
        admin: mintAuthProviderId<"user">(),
        member: mintAuthProviderId<"user">(),
      };
      const now = dbClock.now();
      try {
        await db.insert(user).values(
          Object.values(actors).map((id) => ({
            id,
            name: "Reviewer",
            email: `${id}@recovery.test`,
          })),
        );
        await db.insert(organization).values({
          id: organizationId,
          createdAt: now,
          name: "Review",
          slug: organizationId,
        });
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
        const list = async (role: keyof typeof actors) =>
          await listDrafts.handler(
            createTestHandlerContext<Parameters<typeof listDrafts.handler>[0]>({
              ...context(role, `${root}/${entityId}/recovery-drafts`),
              route:
                "/v1/entities/:workspaceId/entity/:entityId/recovery-drafts",
              params: { workspaceId, entityId },
            }),
          );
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
          expect(await list("owner")).toEqual({ drafts: [] });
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
            },
          ],
        };
        expect(await list("owner")).toEqual(expected);
        expect(await list("admin")).toEqual(expected);
        expect(unwrapStatus(await list("member")).code).toBe(403);
        expect(await downloadCode("member", entityId)).toBe(403);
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
          checkpoint,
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
        expect(await list("admin")).toEqual({ drafts: [] });
        expect(await list("owner")).toEqual(expected);
        expect(await downloads()).toEqual(receipt);

        const withdrawing = createDraftDownload(async ({ key }) => {
          await writer.db
            .update(entityVersions)
            .set({ deletedAt: now, deletedBy: actors.owner })
            .where(eq(entityVersions.id, baseVersionId));
          return testDocxFile(checkpoint, key);
        });
        expect(
          unwrapStatus(
            await withdrawing.handler(downloadInput("owner", entityId)),
          ).code,
        ).toBe(404);
        expect(await downloads()).toEqual(receipt);
        await expectUnavailable();
        await db
          .update(entityVersions)
          .set({ deletedAt: null, deletedBy: null })
          .where(eq(entityVersions.id, baseVersionId));
        expect(await list("owner")).toEqual(expected);
        await db
          .delete(fields)
          .where(eq(fields.entityVersionId, currentVersionId));
        await expectUnavailable();
      } finally {
        await deleteOrganizationsForTest(db, [organizationId]);
        await db.delete(user).where(inArray(user.id, Object.values(actors)));
      }
    });
  },
);
