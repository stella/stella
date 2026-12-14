import { PDF } from "@libpdf/core";
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { and, eq } from "drizzle-orm";

import { PDF_MIME_TYPE } from "@stll/api-contract/mime-types";
import { sha256Hex } from "@stll/sha256/bun";

import {
  auditLogs,
  entities,
  entityVersions,
  fields,
  properties,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import { envBase } from "@/api/env-base";
import { fileContentRoute, filesRoute } from "@/api/handlers/files/route-table";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import { createFileKey } from "@/api/lib/files/utils";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { createHumanSession } from "@/api/tests/helpers/human-session";
import {
  initAgentAuthTestDb,
  releaseAgentAuthTestDb,
} from "@/api/tests/helpers/mock-agent-auth-db";
import { serveRoutesForTest } from "@/api/tests/helpers/serve-routes";
import type { TestDatabase } from "@/api/tests/security/test-utils";

// timeout: real Better Auth sessions and PGlite queries run in-process.
setDefaultTimeout(120_000);

let db: TestDatabase;
beforeAll(async () => {
  db = await initAgentAuthTestDb();
});
afterAll(async () => await releaseAgentAuthTestDb());

const unique = () => Bun.randomUUIDv7().replaceAll("-", "");

describe("filesRoute mounted download boundary", () => {
  test("delivers a signed file download to an authorized member and denies unauthenticated or cross-tenant callers", async () => {
    const fake = startFakeS3();
    try {
      const ownerA = await createHumanSession({
        email: `kovar-owner-${unique()}@stella.dev`,
        orgName: `Kovář & Partners ${unique()}`,
        orgSlugPrefix: "kovar-partners",
      });
      const ownerB = await createHumanSession({
        email: `novotny-owner-${unique()}@stella.dev`,
        orgName: `Novotný Legal ${unique()}`,
        orgSlugPrefix: "novotny-legal",
      });

      const workspaceId = createSafeId<"workspace">();
      const entityId = createSafeId<"entity">();
      const versionId = createSafeId<"entityVersion">();
      const propertyId = createSafeId<"property">();
      const fieldId = createSafeId<"field">();
      const fileId = Bun.randomUUIDv7();

      const pdf = PDF.create();
      pdf
        .addPage({ size: "letter" })
        .drawText("Commercial Lease Agreement", { x: 72, y: 700, size: 12 });
      const pdfBytes = await pdf.save();

      const orgAId = toSafeId<"organization">(ownerA.organizationId);
      const userAId = toSafeId<"user">(ownerA.userId);

      fake.put(
        envBase.S3_BUCKET,
        createFileKey({
          organizationId: orgAId,
          workspaceId,
          fileId,
          mimeType: PDF_MIME_TYPE,
        }),
        pdfBytes,
        PDF_MIME_TYPE,
      );

      await db.insert(workspaces).values({
        id: workspaceId,
        organizationId: orgAId,
        name: "Commercial Lease 2026",
        reference: `CL-${unique().slice(0, 8)}`,
      });
      await db.insert(workspaceMembers).values({
        workspaceId,
        userId: userAId,
        role: "owner",
      });
      await db
        .insert(entities)
        .values({ id: entityId, workspaceId, name: "Lease Agreement" });
      await db
        .insert(entityVersions)
        .values({ id: versionId, entityId, workspaceId });
      await db.insert(properties).values({
        id: propertyId,
        workspaceId,
        name: "Executed Copy",
        status: "fresh",
        content: { version: 1, type: "file" },
        tool: { version: 1, type: "manual-input" },
      });
      await db.insert(fields).values({
        id: fieldId,
        workspaceId,
        entityVersionId: versionId,
        propertyId,
        content: {
          version: 1,
          type: "file",
          id: fileId,
          fileName: "Lease-Agreement-2026.pdf",
          mimeType: PDF_MIME_TYPE,
          sizeBytes: pdfBytes.byteLength,
          encrypted: false,
          sha256Hex: sha256Hex(pdfBytes),
          pdfFileId: null,
        },
      });

      await using api = serveRoutesForTest([
        ...filesRoute,
        ...fileContentRoute,
      ]);
      const downloadEndpointUrl = `http://localhost/files/${workspaceId}/url/${fieldId}?purpose=download`;

      // 1. Unauthenticated caller is rejected at the route auth boundary.
      const unauthResponse = await api.fetch(new Request(downloadEndpointUrl));
      expect(unauthResponse.status).toBe(401);

      // 2. Authenticated member of another organization is denied.
      const crossTenantResponse = await api.fetch(
        new Request(downloadEndpointUrl, {
          headers: {
            cookie: ownerB.cookieHeader,
            origin: "http://localhost:3000",
          },
        }),
      );
      expect([403, 404]).toContain(crossTenantResponse.status);

      // 3. Authorized member of Org A receives a working download URL and audit trail.
      const authorizedResponse = await api.fetch(
        new Request(downloadEndpointUrl, {
          headers: {
            cookie: ownerA.cookieHeader,
            origin: "http://localhost:3000",
          },
        }),
      );
      expect(
        authorizedResponse.status,
        await authorizedResponse.clone().text(),
      ).toBe(200);
      const payload: unknown = await authorizedResponse.json();
      expect(payload).toEqual(
        expect.objectContaining({
          fileName: "Lease-Agreement-2026.pdf",
          mimeType: PDF_MIME_TYPE,
          presignedUrl: expect.any(String),
        }),
      );
      const downloadUrl =
        typeof payload === "object" &&
        payload !== null &&
        "presignedUrl" in payload &&
        typeof payload.presignedUrl === "string"
          ? payload.presignedUrl
          : "";
      expect(downloadUrl.length).toBeGreaterThan(0);

      // Deliver the actual bytes from the returned content-grant URL through
      // the mounted fileContentRoute (stripping the /v1 API prefix).
      const resolvedUrl = new URL(downloadUrl, "http://localhost");
      const mountedPath = resolvedUrl.pathname.replace(/^\/v1(?=\/)/u, "");
      const contentResponse = mountedPath.startsWith("/file-content/")
        ? await api.fetch(
            new Request(`http://localhost${mountedPath}${resolvedUrl.search}`),
          )
        : await fetch(resolvedUrl.toString());
      expect(contentResponse.status).toBe(200);
      const deliveredBytes = new Uint8Array(
        await contentResponse.arrayBuffer(),
      );
      expect(Buffer.from(deliveredBytes).equals(Buffer.from(pdfBytes))).toBe(
        true,
      );

      // Confirm an audit log row was persisted for the authorized organization.
      const recordedAudits = await db
        .select({ id: auditLogs.id, userId: auditLogs.userId })
        .from(auditLogs)
        .where(
          and(
            eq(auditLogs.organizationId, orgAId),
            eq(auditLogs.workspaceId, workspaceId),
          ),
        );
      expect(recordedAudits.length).toBeGreaterThanOrEqual(1);
    } finally {
      fake.stop();
    }
  });
});
