import { Result } from "better-result";
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { and, eq, inArray } from "drizzle-orm";

import { sha256Hex } from "@stll/sha256/bun";

import type { SafeDb } from "@/api/db/safe-db";
import { libraryUsageEvents, templates } from "@/api/db/schema";
import { createSafeDb, createScopedDb } from "@/api/db/scoped";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import type { scanFile } from "@/api/lib/file-scan/scan";
import { folioTemplatePlanEngine } from "@/api/lib/templates/house-style/folio-engine";
import { buildTemplateS3Key } from "@/api/lib/templates/storage-keys";
import { handleReformatIntoTemplateDownloadTool } from "@/api/mcp/reformat-into-template-tool";
import type { ReformatIntoTemplateDependencies } from "@/api/mcp/reformat-into-template-tool";
import type { AuthorizedMcpRequestContext } from "@/api/mcp/write-tool-authority";
import {
  reformatSourceFixture,
  reformatTemplateFixture,
} from "@/api/tests/helpers/reformat-docx-fixtures";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

// timeout: the shared RLS fixture builds the complete migration schema on first use.
setDefaultTimeout(120_000);

let db: TestDatabase;
let ids: TestIds;
const seededTemplateIds: SafeId<"template">[] = [];

beforeAll(async () => {
  const fixture = await getRlsFixture();
  db = fixture.testDb;
  ids = fixture.ids;
});

afterAll(async () => {
  if (seededTemplateIds.length > 0) {
    await db
      .delete(libraryUsageEvents)
      .where(inArray(libraryUsageEvents.itemId, seededTemplateIds));
    await db.delete(templates).where(inArray(templates.id, seededTemplateIds));
  }
  await releaseRlsFixture();
});

const seedTemplate = async (): Promise<SafeId<"template">> => {
  const templateId = createSafeId<"template">();
  seededTemplateIds.push(templateId);
  await db.insert(templates).values({
    id: templateId,
    organizationId: ids.orgA,
    name: "Agreement",
    fileName: "agreement.docx",
    s3Key: buildTemplateS3Key(ids.orgA, templateId),
    sizeBytes: 1024,
    createdBy: ids.userA1,
  });
  return templateId;
};

/** A member of organization A with the download tool's permissions, reading
 *  through the request role. */
const memberContext = (): AuthorizedMcpRequestContext =>
  asTestRaw<AuthorizedMcpRequestContext>({
    accessibleWorkspaceIds: [ids.wsA1],
    accessibleWorkspaceIdSet: new Set<string>([ids.wsA1]),
    accessibleWorkspaceStatusById: new Map([[ids.wsA1, "active"]]),
    accessibleWorkspaces: [],
    grantedScopes: ["stella:read", "stella:templates"],
    credentialPermissions: { template: ["use"], workspace: ["read"] },
    memberRole: "owner",
    organizationId: ids.orgA,
    recordAuditEvent: asTestRaw<AuditRecorder>(async () => undefined),
    safeDb: asTestRaw<SafeDb>(
      createSafeDb(db, [ids.wsA1], ids.orgA, ids.userA1),
    ),
    scopedDb: driverScopedDb(
      createScopedDb(db, [ids.wsA1], ids.orgA, ids.userA1),
    ),
    userId: ids.userA1,
    userEmail: "standard@example.test",
  });

/** Real rendering over the document and template fixtures; the delivery is
 *  staged under `uploadId`, as a stored download row would name it. */
const dependenciesFor = async (
  templateId: SafeId<"template">,
  uploadId: SafeId<"fileComparisonUpload">,
): Promise<ReformatIntoTemplateDependencies> => {
  const sourceBytes = await reformatSourceFixture({ tracked: false });
  const templateBytes = await reformatTemplateFixture();
  return {
    engine: folioTemplatePlanEngine,
    loadSourceDocument: async () =>
      await Promise.resolve({
        status: "ok" as const,
        source: {
          entityId: ids.entityA1,
          workspaceId: ids.wsA1,
          parentId: null,
          versionId: ids.entityVersionA1,
          fileName: "Services agreement.docx",
          bytes: sourceBytes,
        },
      }),
    listHouseStyleTemplates: async () => await Promise.resolve([]),
    loadStoredTemplateSource: async () =>
      await Promise.resolve(
        Result.ok({
          name: "Agreement",
          fileName: "agreement.docx",
          templateId,
          file: asTestRaw({ bytes: templateBytes.slice().buffer }),
        }),
      ),
    scanFile: asTestRaw<typeof scanFile>(
      async () =>
        await Promise.resolve(Result.ok({ verdict: "accept", findings: [] })),
    ),
    createEntityFromBuffer: async () =>
      await Promise.reject(new Error("A download saves no document")),
    storeFileDelivery: async (input) =>
      await Promise.resolve(
        Result.ok({
          delivery: {
            fileName: input.fileName,
            contentType: input.contentType,
            sizeBytes: input.bytes.byteLength,
            sha256: sha256Hex(input.bytes),
            downloadUrl: "https://stella.example.test/delivery",
            expiresAt: "2099-01-01T00:00:00.000Z",
          },
          uploadId,
        }),
      ),
  };
};

const usesOf = async (templateId: SafeId<"template">) =>
  await db
    .select({
      operationKey: libraryUsageEvents.operationKey,
      userId: libraryUsageEvents.userId,
    })
    .from(libraryUsageEvents)
    .where(
      and(
        eq(libraryUsageEvents.organizationId, ids.orgA),
        eq(libraryUsageEvents.itemKind, "template"),
        eq(libraryUsageEvents.itemId, templateId),
      ),
    );

const download = async (
  templateId: SafeId<"template">,
  dependencies: ReformatIntoTemplateDependencies,
) => {
  const result = await handleReformatIntoTemplateDownloadTool(
    {
      args: { document_id: ids.entityA1, template_id: templateId },
      context: memberContext(),
    },
    dependencies,
  );
  if ("egress" in result || result.status !== "success") {
    throw new Error(JSON.stringify(result));
  }
  return result;
};

describe("reformat_into_template_download", () => {
  test("the delivered DOCX counts as one use of its template, however often its record replays", async () => {
    const templateId = await seedTemplate();
    const uploadId = toSafeId<"fileComparisonUpload">(Bun.randomUUIDv7());
    const dependencies = await dependenciesFor(templateId, uploadId);

    await download(templateId, dependencies);
    expect(await usesOf(templateId)).toEqual([
      { operationKey: `download:${uploadId}`, userId: ids.userA1 },
    ]);

    // The same delivery recorded again is the same operation.
    await download(templateId, dependencies);
    expect(await usesOf(templateId)).toHaveLength(1);

    // Another delivery is another use.
    await download(
      templateId,
      await dependenciesFor(
        templateId,
        toSafeId<"fileComparisonUpload">(Bun.randomUUIDv7()),
      ),
    );
    expect(await usesOf(templateId)).toHaveLength(2);
  });
});
