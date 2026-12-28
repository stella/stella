import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";
import { and, eq, sql } from "drizzle-orm";

import { DOCX_MIME_TYPE, PDF_MIME_TYPE } from "@stll/api-contract/mime-types";

import {
  auditLogs,
  entities,
  fields,
  properties,
  searchProjectionRepairQueue,
} from "@/api/db/schema";
import { renameEntityHandler } from "@/api/handlers/entities/rename-operation";
import { deleteEntityVersionHandler } from "@/api/handlers/entities/versions/delete";
import { readVersionsHandler } from "@/api/handlers/entities/versions/list";
import restoreVersion from "@/api/handlers/entities/versions/restore";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { CALLER_AUTHORIZED } from "@/api/lib/entities/buffer-write-authority";
import {
  keepDocumentName,
  nameDocumentFile,
  readDocumentFile,
} from "@/api/lib/entities/document-file-name";
import { writeFileVersion } from "@/api/lib/entity-versions/write-file-version";
import type { FileVersionWritePolicy } from "@/api/lib/entity-versions/write-file-version";
import { officeFileEncryption } from "@/api/lib/files/detect-file-encryption";
import { allocateFileObject } from "@/api/lib/files/file-object-ids";
import { withEntityWorkflow } from "@/api/tests/helpers/entity-workflow";
import type { EntityWorkflow } from "@/api/tests/helpers/entity-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withInterleaving } from "@/api/tests/helpers/transaction-interleaving";

const enabled = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

const DOCUMENT_NAME = "Lease agreement.docx";
const EXHIBIT_NAME = "Floor plan.docx";

type WriteOptions = {
  fileName: string;
  mimeType?: string;
  policy?: (
    currentVersionId: SafeId<"entityVersion">,
  ) => FileVersionWritePolicy;
};

const prepare = async (workflow: EntityWorkflow) => {
  const { context, organizationId, scopedDb, target, userId, workspaceId } =
    workflow;
  // The exhibit column is the older one: only the matter's own file column
  // decides which file follows the name.
  const exhibitPropertyId = createSafeId<"property">();
  const documentPropertyId = createSafeId<"property">();
  const fileContent = (fileName: string) => ({
    version: 1 as const,
    type: "file" as const,
    id: allocateFileObject(),
    fileName,
    mimeType: DOCX_MIME_TYPE,
    sizeBytes: 1024,
    encrypted: false,
    sha256Hex: "a".repeat(64),
    pdfFileId: null,
  });
  await scopedDb(async (tx) => {
    await tx.insert(properties).values(
      [
        { id: exhibitPropertyId, name: "Exhibit", system: false },
        { id: documentPropertyId, name: "Document", system: true },
      ].map((property) => ({
        ...property,
        workspaceId,
        status: "fresh" as const,
        content: { version: 1 as const, type: "file" as const },
        tool: { version: 1 as const, type: "manual-input" as const },
      })),
    );
    await tx.insert(fields).values(
      [
        { propertyId: exhibitPropertyId, fileName: EXHIBIT_NAME },
        { propertyId: documentPropertyId, fileName: DOCUMENT_NAME },
      ].map(({ propertyId, fileName }) => ({
        id: createSafeId<"field">(),
        workspaceId,
        propertyId,
        entityVersionId: target.currentVersionId,
        content: fileContent(fileName),
      })),
    );
    await tx
      .update(entities)
      .set({ name: DOCUMENT_NAME })
      .where(eq(entities.id, target.id));
  });
  const base = context(
    new Request(`https://example.test/v1/entities/${workspaceId}`, {
      method: "POST",
    }),
    "/v1/entities/:workspaceId/entity/:entityId/versions/:versionId/restore",
  );

  const read = async () =>
    await scopedDb(async (tx) => {
      const entity =
        (
          await tx
            .select({
              name: entities.name,
              currentVersionId: entities.currentVersionId,
            })
            .from(entities)
            .where(eq(entities.id, target.id))
        ).at(0) ?? panic("Fixture document is missing");
      const currentVersionId =
        entity.currentVersionId ?? panic("Fixture has no current version");
      const stored = await tx
        .select({ propertyId: fields.propertyId, content: fields.content })
        .from(fields)
        .where(eq(fields.entityVersionId, currentVersionId));
      const nameOf = (propertyId: SafeId<"property">) => {
        const content = stored.find(
          (row) => row.propertyId === propertyId,
        )?.content;
        return content?.type === "file" ? content.fileName : null;
      };
      const uploadedNameOf = (propertyId: SafeId<"property">) => {
        const content = stored.find(
          (row) => row.propertyId === propertyId,
        )?.content;
        return content?.type === "file"
          ? (content.uploadedFileName ?? null)
          : null;
      };
      return {
        currentVersionId,
        name: entity.name,
        fileName: nameOf(documentPropertyId),
        uploadedFileName: uploadedNameOf(documentPropertyId),
        exhibitName: nameOf(exhibitPropertyId),
      };
    });

  const write = async ({
    fileName,
    mimeType = DOCX_MIME_TYPE,
    policy = () => ({ type: "replace-current-file" }),
  }: WriteOptions) => {
    const { currentVersionId } = await read();
    const written = await scopedDb(
      async (tx) =>
        await writeFileVersion({
          authority: CALLER_AUTHORIZED,
          tx,
          organizationId,
          workspaceId,
          entityId: target.id,
          userId,
          recordAuditEvent: base.audit,
          entityVersionId: createSafeId<"entityVersion">(),
          fieldId: createSafeId<"field">(),
          fileId: allocateFileObject(),
          fileName,
          mimeType,
          encryption: officeFileEncryption(DOCX_MIME_TYPE),
          sizeBytes: 12,
          sha256Hex: "b".repeat(64),
          source: null,
          writePolicy: policy(currentVersionId),
          savedRooms: [],
        }),
    );
    if (written.status !== "ok") {
      return panic(`The version was refused: ${written.status}`);
    }
    return written;
  };

  const auditOf = async (
    resourceType: (typeof AUDIT_RESOURCE_TYPE)[keyof typeof AUDIT_RESOURCE_TYPE],
    resourceId: string,
  ) =>
    await scopedDb(
      async (tx) =>
        await tx
          .select({ action: auditLogs.action, changes: auditLogs.changes })
          .from(auditLogs)
          .where(
            and(
              eq(auditLogs.workspaceId, workspaceId),
              eq(auditLogs.resourceType, resourceType),
              eq(auditLogs.resourceId, resourceId),
            ),
          ),
    );

  return {
    ...workflow,
    base,
    documentPropertyId,
    exhibitPropertyId,
    read,
    write,
    auditOf,
  };
};

type Prepared = Awaited<ReturnType<typeof prepare>>;

const withDocument = async (run: (lease: Prepared) => Promise<void>) =>
  await withEntityWorkflow(
    process.env["DATABASE_URL"] ?? panic("Postgres test requires DATABASE_URL"),
    async (workflow) => {
      await run(await prepare(workflow));
    },
  );

describe.skipIf(!enabled)("one document name on PostgreSQL", () => {
  for (const policyType of [
    "replace-current-file",
    "replace-current-file-from-version",
    "linked-file-pull",
    "collaboration-room-publish",
    "pdf-signature",
  ] as const) {
    test(`${policyType} keeps the document's name and records the submitted one`, async () => {
      await withDocument(async (lease) => {
        const written = await lease.write({
          fileName: "Upload final (3).docx",
          policy: (expectedCurrentVersionId) => {
            switch (policyType) {
              case "replace-current-file":
                return { type: policyType };
              case "replace-current-file-from-version":
                return { type: policyType, expectedCurrentVersionId };
              case "linked-file-pull":
              case "collaboration-room-publish":
              case "pdf-signature":
                return {
                  type: policyType,
                  expectedCurrentVersionId,
                  filePropertyId: lease.documentPropertyId,
                };
              default:
                policyType satisfies never;
                return panic("Unhandled write policy");
            }
          },
        });
        const broughtIn =
          policyType === "replace-current-file" ||
          policyType === "linked-file-pull";
        const uploadedFileName = broughtIn ? "Upload final (3).docx" : null;
        expect(written.fileName).toBe(DOCUMENT_NAME);
        expect(await lease.read()).toEqual({
          currentVersionId: written.entityVersionId,
          name: DOCUMENT_NAME,
          fileName: DOCUMENT_NAME,
          uploadedFileName,
          exhibitName: EXHIBIT_NAME,
        });
        const listed = await Result.gen(() =>
          readVersionsHandler({
            safeDb: lease.base.safeDb,
            workspaceId: lease.workspaceId,
            entityId: lease.target.id,
            before: undefined,
            filePropertyId: lease.documentPropertyId,
          }),
        );
        expect(Result.unwrap(listed).versions.at(0)?.file).toMatchObject({
          fileName: DOCUMENT_NAME,
          uploadedFileName,
        });
        expect(
          await lease.auditOf(
            AUDIT_RESOURCE_TYPE.ENTITY_VERSION,
            written.entityVersionId,
          ),
        ).toMatchObject([
          {
            changes: {
              created: { new: { fileName: "Upload final (3).docx" } },
            },
          },
        ]);
      });
    });
  }

  test("a file of another format changes only the name's extension, as a rename", async () => {
    await withDocument(async (lease) => {
      await lease.write({
        fileName: "scan-0042.pdf",
        mimeType: PDF_MIME_TYPE,
      });
      expect(await lease.read()).toMatchObject({
        name: "Lease agreement.pdf",
        fileName: "Lease agreement.pdf",
        exhibitName: EXHIBIT_NAME,
      });
      expect(
        await lease.auditOf(AUDIT_RESOURCE_TYPE.ENTITY, lease.target.id),
      ).toContainEqual({
        action: AUDIT_ACTION.UPDATE,
        changes: { name: { old: DOCUMENT_NAME, new: "Lease agreement.pdf" } },
      });
    });
  });

  test.each([
    {
      name: "Lease.docx",
      file: { fileName: "scan", mimeType: PDF_MIME_TYPE },
      stored: { name: "Lease.pdf", fileName: "Lease.pdf" },
    },
    {
      name: "Lease",
      file: { fileName: "scan", mimeType: PDF_MIME_TYPE },
      stored: { name: "Lease", fileName: "Lease.pdf" },
    },
    // A name that changes is cleaned, and the file takes the cleaned one.
    {
      name: "Lease\u200B.docx",
      file: { fileName: "scan", mimeType: PDF_MIME_TYPE },
      stored: { name: "Lease.pdf", fileName: "Lease.pdf" },
    },
    // An ending of digits alone belongs to the name.
    {
      name: "Lease.docx",
      file: { fileName: "scan v1.2", mimeType: PDF_MIME_TYPE },
      stored: { name: "Lease.pdf", fileName: "Lease.pdf" },
    },
    {
      name: "Lease.docx",
      file: { fileName: "scan v1.2", mimeType: "application/octet-stream" },
      stored: { name: "Lease.docx", fileName: "Lease.docx" },
    },
    // Many formats are stored as a ZIP, so the type alone names none.
    {
      name: "Lease.docx",
      file: { fileName: "bundle", mimeType: "application/zip" },
      stored: { name: "Lease.docx", fileName: "Lease.docx" },
    },
  ])(
    "$name takes $file.fileName as $file.mimeType: $stored",
    async ({ name, file, stored }) => {
      await withDocument(async (lease) => {
        await lease.scopedDb(async (tx) => {
          await tx
            .update(entities)
            .set({ name })
            .where(eq(entities.id, lease.target.id));
        });
        await lease.write(file);
        expect(await lease.read()).toMatchObject({
          ...stored,
          uploadedFileName: file.fileName,
        });
        // The extension the file now counts with is settled.
        await lease.write(file);
        expect(await lease.read()).toMatchObject(stored);
      });
    },
  );

  test("an upload called like the document is recorded, and shown once the document is renamed", async () => {
    await withDocument(async (lease) => {
      const { base, database, scopedDb, target, workspaceId } = lease;
      const written = await lease.write({ fileName: DOCUMENT_NAME });
      const uploadedName = async () => {
        const listed = await Result.gen(() =>
          readVersionsHandler({
            safeDb: base.safeDb,
            workspaceId,
            entityId: target.id,
            before: undefined,
            filePropertyId: lease.documentPropertyId,
          }),
        );
        return Result.unwrap(listed).versions.at(0)?.file?.uploadedFileName;
      };
      const repairs = async () =>
        await database
          .select()
          .from(searchProjectionRepairQueue)
          .where(eq(searchProjectionRepairQueue.sourceId, target.id));
      expect(await lease.read()).toMatchObject({
        fileName: DOCUMENT_NAME,
        uploadedFileName: DOCUMENT_NAME,
      });
      expect(await uploadedName()).toBeNull();

      // Recording it is no rename.
      const marked = await repairs();
      const events: unknown[] = [];
      await scopedDb(async (tx) => {
        await keepDocumentName(tx, {
          workspaceId,
          entityId: target.id,
          previousVersionId: target.currentVersionId,
          uploaded: { fieldId: written.fieldId, fileName: DOCUMENT_NAME },
          recordAuditEvent: async (_tx, event) => {
            events.push(event);
          },
        });
      });
      expect(events).toEqual([]);
      expect(await repairs()).toEqual(marked);

      const renamed = await Result.gen(() =>
        renameEntityHandler({
          safeDb: base.safeDb,
          workspaceId,
          recordAuditEvent: base.audit,
          body: { entityId: target.id, name: "Other" },
        }),
      );
      expect(Result.isOk(renamed)).toBe(true);
      expect(await lease.read()).toMatchObject({
        name: "Other",
        fileName: "Other.docx",
        uploadedFileName: DOCUMENT_NAME,
      });
      expect(await uploadedName()).toBe(DOCUMENT_NAME);
    });
  });

  test("a rename keeps the PDF published while it waited for the file's row", async () => {
    await withDocument(async (lease) => {
      const { documentPropertyId, scopedDb, target, workspaceId } = lease;
      const version = { workspaceId, entityVersionId: target.currentVersionId };
      const isDocumentFile = and(
        eq(fields.workspaceId, workspaceId),
        eq(fields.entityVersionId, target.currentVersionId),
        eq(fields.propertyId, documentPropertyId),
      );
      const pdfFileId = allocateFileObject();
      await withInterleaving({
        databaseUrl:
          process.env["DATABASE_URL"] ??
          panic("Postgres test requires DATABASE_URL"),
        a: {
          steps: [
            {
              name: "publish",
              run: async (tx) => {
                await tx
                  .update(fields)
                  .set({
                    content: sql`${fields.content} || ${JSON.stringify({
                      pdfFileId,
                      pdfDerivative: { status: "ready" },
                    })}::text::jsonb`,
                  })
                  .where(isDocumentFile);
              },
            },
          ],
        },
        b: {
          steps: [
            {
              name: "rename",
              run: async (tx) => {
                await nameDocumentFile(tx, { ...version, name: "Sublease" });
              },
            },
          ],
        },
        schedules: [["a.publish", "b.rename", "a.commit", "b.commit"]],
        reset: async () => undefined,
        readState: async () =>
          await scopedDb(async (tx) => await readDocumentFile(tx, version)),
        invariant: ({ blocked, outcomes, state }) => {
          expect(blocked).toEqual(["b.rename"]);
          expect(outcomes.a).toEqual({ status: "committed" });
          expect(outcomes.b).toEqual({ status: "committed" });
          expect(state?.content).toMatchObject({
            fileName: "Sublease.docx",
            pdfFileId,
            pdfDerivative: { status: "ready" },
          });
        },
      });
    });
  });

  test("a file in another column keeps its own name, before and after", async () => {
    await withDocument(async (lease) => {
      const written = await lease.write({
        fileName: "Garden plan.docx",
        policy: (expectedCurrentVersionId) => ({
          type: "linked-file-pull",
          expectedCurrentVersionId,
          filePropertyId: lease.exhibitPropertyId,
        }),
      });
      expect(written.fileName).toBe("Garden plan.docx");
      // The next upload still replaces the document's own file.
      await lease.write({ fileName: "Second upload.docx" });
      expect(await lease.read()).toMatchObject({
        name: DOCUMENT_NAME,
        fileName: DOCUMENT_NAME,
        exhibitName: "Garden plan.docx",
      });
    });
  });

  test("a rename, a restored and a promoted version carry the current name", async () => {
    await withDocument(async (lease) => {
      const { base, target, workspaceId } = lease;
      const first = target.currentVersionId;
      const second = await lease.write({ fileName: "Upload.docx" });
      const rename = async (name: string) => {
        const renamed = await Result.gen(() =>
          renameEntityHandler({
            safeDb: base.safeDb,
            workspaceId,
            recordAuditEvent: base.audit,
            body: { entityId: target.id, name },
          }),
        );
        expect(Result.isOk(renamed)).toBe(true);
      };
      await rename("Sublease");
      const named = {
        name: "Sublease",
        fileName: "Sublease.docx",
        exhibitName: EXHIBIT_NAME,
      };
      // The rename leaves what the file was called on upload.
      expect(await lease.read()).toMatchObject({
        ...named,
        uploadedFileName: "Upload.docx",
      });

      const deleted = await Result.gen(() =>
        deleteEntityVersionHandler({
          safeDb: base.safeDb,
          workspaceId,
          entityId: target.id,
          versionId: second.entityVersionId,
          deletedByUserId: lease.userId,
          recordAuditEvent: base.audit,
          processPromotedVersion: async () => undefined,
        }),
      );
      expect(Result.isOk(deleted)).toBe(true);
      const promoted = await lease.read();
      // The promoted file only followed the name; it was never an upload's.
      expect(promoted).toEqual({
        ...named,
        uploadedFileName: null,
        currentVersionId: first,
      });

      // Renamed while another version is current, so the restored one still
      // holds the earlier name.
      const third = await lease.write({ fileName: "Third upload.docx" });
      await rename("Sublease 2027");

      await restoreVersion.handler(
        createTestHandlerContext<Parameters<typeof restoreVersion.handler>[0]>({
          ...base,
          params: { workspaceId, entityId: target.id, versionId: first },
        }),
      );
      const restored = await lease.read();
      expect([first, third.entityVersionId]).not.toContain(
        restored.currentVersionId,
      );
      expect(restored).toMatchObject({
        name: "Sublease 2027",
        fileName: "Sublease 2027.docx",
        exhibitName: EXHIBIT_NAME,
        uploadedFileName: null,
      });
    });
  });

  test("a promoted version replaces the extension of a deleted format stella does not know", async () => {
    await withDocument(async (lease) => {
      const drawing = await lease.write({
        fileName: "Site.dwg",
        mimeType: "application/octet-stream",
      });
      expect(await lease.read()).toMatchObject({
        name: "Lease agreement.dwg",
        fileName: "Lease agreement.dwg",
      });
      const deleted = await Result.gen(() =>
        deleteEntityVersionHandler({
          safeDb: lease.base.safeDb,
          workspaceId: lease.workspaceId,
          entityId: lease.target.id,
          versionId: drawing.entityVersionId,
          deletedByUserId: lease.userId,
          recordAuditEvent: lease.base.audit,
          processPromotedVersion: async () => undefined,
        }),
      );
      expect(Result.isOk(deleted)).toBe(true);
      expect(await lease.read()).toMatchObject({
        name: DOCUMENT_NAME,
        fileName: DOCUMENT_NAME,
      });
    });
  });
});
