import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import { sha256Hex } from "@stll/sha256/node";

import { member, organization, user } from "@/api/db/auth-schema";
import {
  pendingUploads,
  properties,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import { createSafeDb, markRlsDatabase } from "@/api/db/scoped";
import readVersions from "@/api/handlers/entities/versions/list";
import { createSafeId } from "@/api/lib/branded-types";
import { UPLOAD_DOCUMENT_SOURCE } from "@/api/lib/document-source";
import { recordNewOrganizationAccessState } from "@/api/lib/usage/organization-access-state";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import { auditRecorderDouble } from "@/api/tests/helpers/audit-recorder-double";
import {
  mintAuthProviderId,
  mintAuthProviderIdValue,
} from "@/api/tests/helpers/auth-provider-id";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import {
  createTestHandlerContext,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";

import presignUpload from "./create";
import finalizeUpload from "./update";

const databaseUrl = process.env["DATABASE_URL"];
const runPostgresTests = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

if (!databaseUrl || !runPostgresTests) {
  describe.skip("document upload import provenance (postgres)", () => {
    test("requires STELLA_RUN_POSTGRES_TESTS=true and DATABASE_URL", () => {
      expect(runPostgresTests && Boolean(databaseUrl)).toBe(false);
    });
  });
} else {
  test("preserves import provenance from presign through finalize and version history", async () => {
    await withGatedTestClients(databaseUrl, async ({ openClient }) => {
      const { db } = openClient();
      const fake = startFakeS3();
      const organizationId = mintAuthProviderId<"organization">();
      const userId = mintAuthProviderId<"user">();
      const workspaceId = createSafeId<"workspace">();
      const propertyId = createSafeId<"property">();
      const bytes = new TextEncoder().encode("Imported document content");
      const importOrigin = {
        source: "archive",
        id: "document-42",
        createdAt: "2001-02-03T04:05:06+02:00",
        modifiedAt: "2002-03-04T05:06:07-03:00",
        authorName: "Original Author",
      };
      const normalizedOrigin = {
        source: importOrigin.source,
        id: importOrigin.id,
        createdAt: "2001-02-03T02:05:06Z",
        modifiedAt: "2002-03-04T08:06:07Z",
        authorName: importOrigin.authorName,
      };
      expect(importOrigin.createdAt).not.toBe(normalizedOrigin.createdAt);
      expect(importOrigin.modifiedAt).not.toBe(normalizedOrigin.modifiedAt);

      try {
        await db.insert(organization).values({
          id: organizationId,
          name: "Import provenance test",
          slug: organizationId,
          createdAt: new Date(),
        });
        await db.insert(user).values({
          id: userId,
          name: "Uploading User",
          email: `${userId}@example.test`,
          emailVerified: true,
        });
        await recordNewOrganizationAccessState(db, {
          organizationId,
          now: new Date(),
        });
        await db.insert(member).values({
          id: mintAuthProviderIdValue(),
          organizationId,
          userId,
          role: "owner",
          createdAt: new Date(),
        });
        await db.insert(workspaces).values({
          id: workspaceId,
          organizationId,
          name: "Import provenance matter",
          reference: "IMPORT",
        });
        await db.insert(workspaceMembers).values({
          id: createSafeId<"workspaceMember">(),
          workspaceId,
          userId,
        });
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

        const context = {
          safeDb: createSafeDb(
            markRlsDatabase(db),
            [workspaceId],
            organizationId,
            userId,
          ),
          scopedDb: NO_DB,
          audit: auditRecorderDouble(),
          workspaceId,
          session: { activeOrganizationId: organizationId },
          user: { id: userId, email: `${userId}@example.test` },
        };
        const presigned = await presignUpload.handler(
          createTestHandlerContext<Parameters<typeof presignUpload.handler>[0]>(
            {
              ...context,
              request: new Request(
                `https://example.test/v1/uploads/${workspaceId}/presign`,
                { method: "POST" },
              ),
              route: "/v1/uploads/:workspaceId/presign",
              body: {
                purpose: "entity_create",
                propertyId,
                name: "imported.txt",
                mimeType: "text/plain",
                size: bytes.byteLength,
                sha256Hex: sha256Hex(bytes),
                importOrigin,
              },
            },
          ),
        );
        if (!("uploadId" in presigned)) {
          panic("Expected a presigned upload grant");
        }
        expect(
          await db.query.pendingUploads.findFirst({
            where: { id: { eq: presigned.uploadId } },
            columns: { purposeData: true },
          }),
        ).toMatchObject({
          purposeData: {
            type: "entity_create",
            propertyId,
            importSource: {
              kind: "import",
              contentHash: sha256Hex(bytes),
              externalSource: normalizedOrigin.source,
              externalId: normalizedOrigin.id,
              originalCreatedAt: normalizedOrigin.createdAt,
              originalModifiedAt: normalizedOrigin.modifiedAt,
              originalAuthorName: normalizedOrigin.authorName,
            },
          },
        });
        const staged = await fetch(presigned.url, {
          method: "PUT",
          body: bytes,
          headers: presigned.headers,
        });
        expect(staged.status).toBe(200);

        const finalized = await finalizeUpload.handler(
          createTestHandlerContext<
            Parameters<typeof finalizeUpload.handler>[0]
          >({
            ...context,
            request: new Request(
              `https://example.test/v1/uploads/${workspaceId}/${presigned.uploadId}/finalize`,
              { method: "POST" },
            ),
            route: "/v1/uploads/:workspaceId/:uploadId/finalize",
            params: { workspaceId, uploadId: presigned.uploadId },
          }),
        );
        if (!("finalizedResult" in finalized)) {
          panic("Expected upload finalization to succeed");
        }
        expect(finalized.finalizedResult.type).toBe("entity_create");
        if (finalized.finalizedResult.type !== "entity_create") {
          panic("Expected a newly created document");
        }
        const versions = await readVersions.handler(
          createTestHandlerContext<Parameters<typeof readVersions.handler>[0]>({
            ...context,
            request: new Request(
              `https://example.test/v1/entities/${workspaceId}/entity/${finalized.finalizedResult.entityId}/versions`,
            ),
            route: "/v1/entities/:workspaceId/entity/:entityId/versions",
            params: {
              workspaceId,
              entityId: finalized.finalizedResult.entityId,
            },
            query: {},
          }),
        );
        if (!("versions" in versions)) {
          panic("Expected document version history");
        }
        expect(versions.versions).toHaveLength(1);
        const version = versions.versions.at(0);
        expect(version?.sourceKind).toBe("import");
        expect(version?.sourceKind).not.toBe(UPLOAD_DOCUMENT_SOURCE.kind);
        expect(version?.importOrigin).toEqual(normalizedOrigin);
        const persistedVersion = await db.query.entityVersions.findFirst({
          where: { entityId: { eq: finalized.finalizedResult.entityId } },
          columns: { id: true, source: true },
        });
        if (persistedVersion === undefined) {
          panic("Expected the imported version to be persisted");
        }
        const file = await db.query.fields.findFirst({
          where: { entityVersionId: { eq: persistedVersion.id } },
          columns: { content: true },
        });
        expect(file?.content).toMatchObject({
          type: "file",
          sha256Hex: sha256Hex(bytes),
        });
        expect(persistedVersion.source).toMatchObject({
          kind: "import",
          contentHash: sha256Hex(bytes),
        });

        const { entityId } = finalized.finalizedResult;
        const addVersion = async (
          content: string,
          origin?: typeof importOrigin,
        ) => {
          const versionBytes = new TextEncoder().encode(content);
          const grant = await presignUpload.handler(
            createTestHandlerContext<
              Parameters<typeof presignUpload.handler>[0]
            >({
              ...context,
              request: new Request(
                `https://example.test/v1/uploads/${workspaceId}/presign`,
                { method: "POST" },
              ),
              route: "/v1/uploads/:workspaceId/presign",
              body: {
                purpose: "entity_version",
                entityId,
                name: "imported.txt",
                mimeType: "text/plain",
                size: versionBytes.byteLength,
                sha256Hex: sha256Hex(versionBytes),
                ...(origin && { importOrigin: origin }),
              },
            }),
          );
          if (!("uploadId" in grant)) {
            panic("Expected a presigned version upload grant");
          }
          const put = await fetch(grant.url, {
            method: "PUT",
            body: versionBytes,
            headers: grant.headers,
          });
          expect(put.status).toBe(200);
          const added = await finalizeUpload.handler(
            createTestHandlerContext<
              Parameters<typeof finalizeUpload.handler>[0]
            >({
              ...context,
              request: new Request(
                `https://example.test/v1/uploads/${workspaceId}/${grant.uploadId}/finalize`,
                { method: "POST" },
              ),
              route: "/v1/uploads/:workspaceId/:uploadId/finalize",
              params: { workspaceId, uploadId: grant.uploadId },
            }),
          );
          if (!("finalizedResult" in added)) {
            panic("Expected version finalization to succeed");
          }
          expect(added.finalizedResult.type).toBe("entity_version");
        };
        await addVersion("Imported second version", {
          source: "archive",
          id: "document-42-v2",
          createdAt: "2003-04-05T06:07:08+02:00",
          modifiedAt: "2004-05-06T07:08:09-03:00",
          authorName: "Second Author",
        });
        await addVersion("Directly uploaded third version");

        const history = await readVersions.handler(
          createTestHandlerContext<Parameters<typeof readVersions.handler>[0]>({
            ...context,
            request: new Request(
              `https://example.test/v1/entities/${workspaceId}/entity/${entityId}/versions`,
            ),
            route: "/v1/entities/:workspaceId/entity/:entityId/versions",
            params: { workspaceId, entityId },
            query: {},
          }),
        );
        if (!("versions" in history)) {
          panic("Expected document version history");
        }
        expect(
          history.versions.map(({ sourceKind, importOrigin: origin }) => ({
            sourceKind,
            origin,
          })),
        ).toEqual([
          { sourceKind: UPLOAD_DOCUMENT_SOURCE.kind, origin: null },
          {
            sourceKind: "import",
            origin: {
              source: "archive",
              id: "document-42-v2",
              createdAt: "2003-04-05T04:07:08Z",
              modifiedAt: "2004-05-06T10:08:09Z",
              authorName: "Second Author",
            },
          },
          { sourceKind: "import", origin: normalizedOrigin },
        ]);
      } finally {
        try {
          await db
            .delete(pendingUploads)
            .where(eq(pendingUploads.workspaceId, workspaceId));
          await deleteOrganizationsForTest(db, [organizationId]);
          await db.delete(user).where(eq(user.id, userId));
        } finally {
          fake.stop();
        }
      }
    });
  });
}
