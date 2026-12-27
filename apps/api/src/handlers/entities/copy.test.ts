import { panic, Result } from "better-result";
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";

import { PDF_MIME_TYPE } from "@stll/api-contract/mime-types";

import type { Transaction } from "@/api/db/root";
import {
  documentCounters,
  entities,
  entityVersions,
  fields,
} from "@/api/db/schema";
import type { FieldContent, PropertyContent } from "@/api/db/schema-validators";
import { envBase } from "@/api/env-base";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import { createAuditRecorder } from "@/api/lib/audit-log";
import type { AccessibleWorkspace } from "@/api/lib/auth/accessible-workspace";
import type { SafeId } from "@/api/lib/branded-types";
import { toSafeId } from "@/api/lib/branded-types";
import { createFileKey } from "@/api/lib/file-key";
import { deleteOrganizationFilesWithSignal } from "@/api/lib/files/delete-organization-file";
import { allocateFileObject } from "@/api/lib/files/file-object-ids";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { DOCUMENT_TYPE_CLASSIFIER_ROLE } from "@/api/lib/properties/create-schema";
import { isRecord } from "@/api/lib/type-guards";
import { entityVersionInsertResult } from "@/api/tests/helpers/entity-version-insert-mock";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import type { FakeS3 } from "@/api/tests/helpers/fake-s3";
import { installRecordingAnalytics } from "@/api/tests/helpers/recording-telemetry";
import type { RecordingAnalytics } from "@/api/tests/helpers/recording-telemetry";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { transactionDouble } from "@/api/tests/helpers/test-transaction";
import {
  createScopedDbMock,
  createSelectQueryMock,
} from "@/api/tests/scoped-db-mock";

import { createCopyToWorkspace } from "./copy";
import type { copyFileObjects, FileMapping } from "./copy-utils";

// Every copy is a real server-side copy inside a real store, so the keys the
// copy wrote and the keys a rollback returned are read back from it.
const fileBytes = new TextEncoder().encode("file content");

const requestNativeExtractionRunsMock = mock(
  async ({ requests }: { requests: readonly unknown[] }) =>
    requests.map((_, index) =>
      toSafeId<"documentProcessingRun">(`run_${index}`),
    ),
);
const enqueueDocumentProcessingRunMock = mock(
  async (_runId: SafeId<"documentProcessingRun">) => undefined,
);
const enqueueEntitySearchRepairsMock = mock(
  async (_tx: unknown, _entityIds: readonly string[]) => undefined,
);
const flushEntitySearchRepairsMock = mock(async () => ({
  failed: 0,
  repaired: 0,
}));
const enqueueWorkspaceSearchRepairsMock = mock(async () => {});
const flushWorkspaceSearchRepairsMock = mock(async () => ({
  failed: 0,
  repaired: 0,
}));

const enqueueImageThumbnailOrMarkFailedMock = mock(async () => undefined);
const enqueuePdfDerivativeOrMarkFailedMock = mock(async () => undefined);

const copyFileObjectsMock = mock(
  async ({
    copiedS3Keys,
    organizationId,
    sources,
    targetWorkspaceId,
  }: Parameters<typeof copyFileObjects>[0]) => {
    const { copyObject } = await import("@/api/lib/s3-presign");
    const mappings: FileMapping[] = [];
    for (const source of sources) {
      const newFileId = allocateFileObject();
      const targetKey = createFileKey({
        fileId: newFileId,
        mimeType: source.mimeType,
        organizationId,
        workspaceId: targetWorkspaceId,
      });
      copiedS3Keys.push(targetKey);
      const copied = await copyObject(source.sourceKey, targetKey);
      if (Result.isError(copied)) {
        panic("Seeded source object copy failed", copied.error);
      }
      mappings.push({
        ...source,
        cleanupIntentIds: [],
        newFileId,
        targetKey,
      });
    }
    return Result.ok(mappings);
  },
);

const createFileDeletionTx = () =>
  transactionDouble({
    select: () => createSelectQueryMock([]),
    selectDistinct: () => createSelectQueryMock([]),
  });
const copyToWorkspace = createCopyToWorkspace({
  copyFileObjects: copyFileObjectsMock,
  deleteCopiedObjects: async (keys, signal) =>
    await deleteOrganizationFilesWithSignal(keys, signal, {
      fileUsageDb: {
        transaction: async <T>(callback: (tx: Transaction) => Promise<T>) =>
          await callback(createFileDeletionTx()),
      },
    }),
  enqueueDocumentProcessingRun: enqueueDocumentProcessingRunMock,
  enqueueEntitySearchRepairs: enqueueEntitySearchRepairsMock,
  enqueueImageThumbnailOrMarkFailed: enqueueImageThumbnailOrMarkFailedMock,
  enqueuePdfDerivativeOrMarkFailed: enqueuePdfDerivativeOrMarkFailedMock,
  enqueueWorkspaceSearchRepairs: enqueueWorkspaceSearchRepairsMock,
  flushEntitySearchRepairs: flushEntitySearchRepairsMock,
  flushWorkspaceSearchRepairs: flushWorkspaceSearchRepairsMock,
  requestNativeExtractionRuns: requestNativeExtractionRunsMock,
});

const sourceWorkspaceId = toSafeId<"workspace">("source_workspace");
const targetWorkspaceId = toSafeId<"workspace">("target_workspace");
const organizationId = toSafeId<"organization">(
  "22222222-2222-4222-8222-222222222221",
);
const userId = toSafeId<"user">("user_1");

const documentId = toSafeId<"entity">("document_1");
const folderId = toSafeId<"entity">("folder_1");
const childDocId = toSafeId<"entity">("child_doc");

// Properties in source workspace
const sourceFilePropertyId = toSafeId<"property">("source_file_prop");
const sourceCustomPropertyId = toSafeId<"property">("source_custom_prop");
const sourceClassifierPropertyId = toSafeId<"property">(
  "source_classifier_prop",
);
const sourceDuplicateClassifierPropertyId = toSafeId<"property">(
  "source_duplicate_classifier_prop",
);

// Matching property in target workspace (same name+type as sourceFilePropertyId)
const targetFilePropertyId = toSafeId<"property">("target_file_prop");
const targetClassifierPropertyId = toSafeId<"property">(
  "target_classifier_prop",
);

const filePropertyContent: PropertyContent = { version: 1, type: "file" };
const textPropertyContent: PropertyContent = { version: 1, type: "text" };

const sourceFileId = "file-uuid-1";

const fileContent: FieldContent = {
  type: "file",
  version: 1,
  id: sourceFileId,
  fileName: "Document.pdf",
  mimeType: PDF_MIME_TYPE,
  sizeBytes: 1024,
  encrypted: false,
  sha256Hex: "a".repeat(64),
  pdfFileId: null,
};

const textFieldContent: FieldContent = {
  type: "text",
  version: 1,
  value: "Custom value",
};

const classifierPropertyContent: PropertyContent = {
  version: 1,
  type: "single-select",
  options: [{ value: "NDA", color: "blue" }],
  fallback: null,
};

const classifierFieldContent: FieldContent = {
  type: "single-select",
  version: 1,
  value: "NDA",
};

type InsertedEntity = {
  id: SafeId<"entity">;
  kind: string;
  name: string | null;
  parentId: SafeId<"entity"> | null;
  docSequence?: number | null;
};

type InsertedField = {
  id: SafeId<"field">;
  workspaceId: SafeId<"workspace">;
  propertyId: SafeId<"property">;
  entityVersionId: SafeId<"entityVersion">;
  content: FieldContent;
};

type InsertedVersion = {
  id: SafeId<"entityVersion">;
  entityId: SafeId<"entity">;
  versionNumber: number;
  stamp: string | null;
  label?: string | null;
};

/** A verification code printed on the source version before the move. */
const sourceVerificationCode = "K7M2QTX9PB";

type CopyToWorkspaceContext = Parameters<typeof copyToWorkspace.handler>[0];

const isInsertedEntity = (value: unknown): value is InsertedEntity =>
  typeof value === "object" &&
  value !== null &&
  "id" in value &&
  "kind" in value &&
  "name" in value &&
  "parentId" in value;

const isInsertedField = (value: unknown): value is InsertedField =>
  typeof value === "object" &&
  value !== null &&
  "workspaceId" in value &&
  "propertyId" in value &&
  "content" in value;

const isInsertedVersion = (value: unknown): value is InsertedVersion =>
  isRecord(value) && "versionNumber" in value && "entityId" in value;

let fake: FakeS3;

const sourceObjectKey = (fileId: string, mimeType: string): string =>
  createFileKey({
    organizationId,
    workspaceId: sourceWorkspaceId,
    fileId,
    mimeType,
  });

const seedSourceObject = (fileId: string, mimeType: string): string => {
  const key = sourceObjectKey(fileId, mimeType);
  fake.put(envBase.S3_BUCKET, key, fileBytes, mimeType);
  return key;
};

const objectKeysInStore = (): string[] => [...fake.objects.keys()];

const requestKeys = (method: "COPY" | "DELETE" | "GET"): string[] =>
  fake.requests
    .filter((request) => request.method === method)
    .map(({ key }) => key);

let analytics: RecordingAnalytics;

afterEach(() => {
  analytics.restore();
  fake.stop();
});

beforeEach(() => {
  copyFileObjectsMock.mockClear();
  enqueueDocumentProcessingRunMock.mockClear();
  enqueueEntitySearchRepairsMock.mockClear();
  enqueueImageThumbnailOrMarkFailedMock.mockClear();
  enqueuePdfDerivativeOrMarkFailedMock.mockClear();
  enqueueWorkspaceSearchRepairsMock.mockClear();
  flushEntitySearchRepairsMock.mockClear();
  flushWorkspaceSearchRepairsMock.mockClear();
  requestNativeExtractionRunsMock.mockClear();
  analytics = installRecordingAnalytics();
  fake = startFakeS3();
  seedSourceObject(sourceFileId, PDF_MIME_TYPE);
  requestNativeExtractionRunsMock.mockClear();
  enqueueDocumentProcessingRunMock.mockClear();
  enqueueEntitySearchRepairsMock.mockClear();
  enqueueWorkspaceSearchRepairsMock.mockClear();
  flushEntitySearchRepairsMock.mockClear();
  flushWorkspaceSearchRepairsMock.mockClear();
  enqueueImageThumbnailOrMarkFailedMock.mockClear();
  enqueuePdfDerivativeOrMarkFailedMock.mockClear();
});

const createContext = ({
  safeDb,
  entityId,
  targetWorkspaceId: targetWorkspaceIdArg = targetWorkspaceId,
  targetParentId = null,
  deleteSource = false,
  sourceFieldId,
  targetWorkspace,
}: {
  safeDb: CopyToWorkspaceContext["safeDb"];
  entityId: SafeId<"entity">;
  targetWorkspaceId?: SafeId<"workspace">;
  targetParentId?: SafeId<"entity"> | null;
  deleteSource?: boolean;
  sourceFieldId?: SafeId<"field">;
  targetWorkspace?: AccessibleWorkspace | null;
}): CopyToWorkspaceContext => {
  const resolvedTargetWorkspace =
    targetWorkspace === undefined
      ? { id: targetWorkspaceIdArg, status: "active" as const }
      : targetWorkspace;
  const sourceRecorderBindings = {
    organizationId,
    workspaceId: sourceWorkspaceId,
    userId,
    request: new Request(
      `https://example.test/v1/entities/${sourceWorkspaceId}/copy-to-workspace`,
    ),
    server: null,
  };
  const createBoundAuditRecorder: CopyToWorkspaceContext["createAuditRecorder"] =
    (opts) =>
      createAuditRecorder({
        ...sourceRecorderBindings,
        workspaceId:
          opts && "workspaceId" in opts
            ? (opts.workspaceId ?? null)
            : sourceWorkspaceId,
      });

  const context = asTestRaw<CopyToWorkspaceContext>({
    workspaceId: sourceWorkspaceId,
    user: { id: userId },
    session: { activeOrganizationId: organizationId },
    memberRole: sessionMemberRole("owner"),
    body: {
      entityId,
      targetWorkspaceId: targetWorkspaceIdArg,
      targetParentId,
      deleteSource,
      sourceFieldId,
    },
    request: sourceRecorderBindings.request,
    route: "/v1/entities/:workspaceId/copy-to-workspace" satisfies ApiRoutePath,
    getWorkspaceAccess: async (workspaceId: SafeId<"workspace">) =>
      workspaceId === targetWorkspaceIdArg ? resolvedTargetWorkspace : null,
    safeDb,
    recordAuditEvent: createAuditRecorder(sourceRecorderBindings),
    createAuditRecorder: createBoundAuditRecorder,
  });

  return context;
};

describe("copy-to-workspace", () => {
  test("copies document with matching property, skips non-matching property", async () => {
    const insertedEntities: InsertedEntity[] = [];
    const insertedFields: InsertedField[] = [];
    let nextDocumentSequence = 0;

    // Source entity has two fields: one file (matches target), one text (no match)
    const sourceEntity = {
      id: documentId,
      kind: "document" as const,
      name: "Report.pdf",
      parentId: null,
      readOnly: false,
      entityFeatureGate: "open" as const,
      currentVersion: {
        id: toSafeId<"entityVersion">("version_1"),
        fields: [
          {
            id: toSafeId<"field">("source_file_field"),
            propertyId: sourceFilePropertyId,
            content: fileContent,
          },
          {
            id: toSafeId<"field">("source_text_field"),
            propertyId: sourceCustomPropertyId,
            content: textFieldContent,
          },
        ],
      },
    };

    // Source properties
    const sourceProperties = [
      {
        id: sourceFilePropertyId,
        name: "Source File",
        content: filePropertyContent,
        system: true,
      },
      {
        id: sourceCustomPropertyId,
        name: "Custom Field",
        content: textPropertyContent,
        system: false,
      },
    ];

    // Target properties - only has "Source File" (file type), no "Custom Field"
    const targetProperties = [
      {
        id: targetFilePropertyId,
        name: "Source File",
        content: filePropertyContent,
        system: true,
      },
    ];

    const tx = {
      execute: async (query: SQL) =>
        new PgDialect().sqlToQuery(query).params.map((id) => ({ id })),
      query: {
        entities: {
          findFirst: async (opts: {
            where: { workspaceId: { eq: string } };
          }) => {
            if (opts.where.workspaceId.eq === sourceWorkspaceId) {
              return sourceEntity;
            }
            return undefined;
          },
          findMany: async () => [sourceEntity],
        },
        properties: {
          findMany: async (opts: {
            where: { workspaceId: { eq: string } };
          }) => {
            if (opts.where.workspaceId.eq === sourceWorkspaceId) {
              return sourceProperties;
            }
            if (opts.where.workspaceId.eq === targetWorkspaceId) {
              return targetProperties;
            }
            return [];
          },
        },
        workspaces: {
          findFirst: async () => ({ reference: null }),
        },
      },
      $count: async () => 1,
      select: () => ({
        from: () => ({
          where: async () => [],
        }),
      }),
      insert: (table: unknown) => ({
        values: (value: unknown) => {
          if (table === documentCounters) {
            return {
              onConflictDoUpdate: () => ({
                returning: async () => {
                  nextDocumentSequence += 1;
                  return [{ lastValue: nextDocumentSequence }];
                },
              }),
            };
          }

          if (table === entityVersions) {
            return entityVersionInsertResult(value);
          }

          if (table === entities && Array.isArray(value)) {
            insertedEntities.push(...value.filter(isInsertedEntity));
          } else if (table === fields) {
            if (Array.isArray(value)) {
              for (const v of value) {
                if (isInsertedField(v)) {
                  insertedFields.push(v);
                }
              }
            } else if (isInsertedField(value)) {
              insertedFields.push(value);
            }
          }

          return undefined;
        },
      }),
      update: (_table: unknown) => ({
        set: () => ({
          where: async () => {},
        }),
      }),
      delete: () => ({
        where: async () => {},
      }),
    };

    const { safeDb } = createScopedDbMock(tx, {
      visibleResources: {
        entity: [documentId, folderId, childDocId],
        field: [toSafeId<"field">("source_file_field")],
      },
      activeMatters: [targetWorkspaceId, sourceWorkspaceId],
    });
    const result = await copyToWorkspace.handler(
      createContext({
        safeDb,
        entityId: documentId,
        sourceFieldId: toSafeId<"field">("source_file_field"),
      }),
    );

    expect(result).toEqual({
      entityId: expect.any(String),
      entityIds: expect.any(Array),
      field: {
        sourceEntityId: documentId,
        sourceFieldId: toSafeId<"field">("source_file_field"),
        entityId: expect.any(String),
        fieldId: expect.any(String),
      },
    });

    // One entity inserted
    expect(insertedEntities).toHaveLength(1);
    const copiedEntity = insertedEntities.at(0);
    expect(copiedEntity?.kind).toBe("document");
    if (!("field" in result)) {
      throw new Error("Expected a successful copy result");
    }
    expect(result.field?.entityId).toBe(result.entityId);
    expect(result.field?.fieldId).toBe(insertedFields.at(0)?.id);
    // Name preserved since no conflict exists in target workspace
    expect(copiedEntity?.name).toBe("Report.pdf");

    // Only ONE field inserted (the file field that matched)
    // The text field should be skipped because "Custom Field" doesn't exist in target
    expect(insertedFields).toHaveLength(1);
    const copiedField = insertedFields.at(0);
    expect(copiedField?.propertyId).toBe(targetFilePropertyId);
    expect(copiedField?.content.type).toBe("file");

    // The copy owns its own object in the target workspace, and the field
    // points at it: the key derived from the persisted file id holds the
    // source bytes.
    if (copiedField?.content.type !== "file") {
      throw new Error("Expected the copied field to be a file field");
    }
    const copiedKey = createFileKey({
      organizationId,
      workspaceId: targetWorkspaceId,
      fileId: copiedField.content.id,
      mimeType: copiedField.content.mimeType,
    });
    expect(fake.objects.get(`${envBase.S3_BUCKET}/${copiedKey}`)).toEqual({
      bytes: fileBytes,
      contentType: PDF_MIME_TYPE,
    });
    // The bytes never travel through the API task.
    expect(requestKeys("GET")).toEqual([]);

    // The copy is marked for immediate name indexing while extraction adds
    // content independently to the same source-fenced projection.
    if (!copiedEntity) {
      throw new Error("Expected the copy to be inserted");
    }
    expect(requestNativeExtractionRunsMock).toHaveBeenCalledTimes(1);
    expect(enqueueDocumentProcessingRunMock.mock.calls).toEqual([
      [toSafeId<"documentProcessingRun">("run_0")],
    ]);
    expect(enqueueEntitySearchRepairsMock.mock.calls.at(0)?.at(1)).toEqual([
      copiedEntity.id,
    ]);
  });

  test("maps document type classifier fields by role before name fallback", async () => {
    const insertedFields: InsertedField[] = [];
    let nextDocumentSequence = 0;
    const sourceEntity = {
      id: documentId,
      kind: "document" as const,
      name: "Localized.pdf",
      parentId: null,
      readOnly: false,
      entityFeatureGate: "open" as const,
      currentVersion: {
        id: toSafeId<"entityVersion">("version_1"),
        fields: [
          {
            propertyId: sourceClassifierPropertyId,
            content: classifierFieldContent,
          },
        ],
      },
    };
    const sourceProperties = [
      {
        id: sourceClassifierPropertyId,
        name: "Document Type",
        content: classifierPropertyContent,
        system: false,
        role: DOCUMENT_TYPE_CLASSIFIER_ROLE,
      },
    ];
    const targetProperties = [
      {
        id: targetFilePropertyId,
        name: "Documents",
        content: filePropertyContent,
        system: true,
        role: null,
      },
      {
        id: targetClassifierPropertyId,
        name: "Type de document",
        content: classifierPropertyContent,
        system: false,
        role: DOCUMENT_TYPE_CLASSIFIER_ROLE,
      },
    ];
    const tx = {
      execute: async (query: SQL) =>
        new PgDialect().sqlToQuery(query).params.map((id) => ({ id })),
      query: {
        entities: {
          findFirst: async () => sourceEntity,
          findMany: async () => [sourceEntity],
        },
        properties: {
          findMany: async (opts: {
            where: { workspaceId: { eq: string } };
          }) => {
            if (opts.where.workspaceId.eq === sourceWorkspaceId) {
              return sourceProperties;
            }
            if (opts.where.workspaceId.eq === targetWorkspaceId) {
              return targetProperties;
            }
            return [];
          },
        },
        workspaces: {
          findFirst: async () => ({ reference: null }),
        },
      },
      $count: async () => 0,
      select: () => ({
        from: () => ({
          where: async () => [],
        }),
      }),
      insert: (table: unknown) => ({
        values: (value: unknown) => {
          if (table === documentCounters) {
            return {
              onConflictDoUpdate: () => ({
                returning: async () => {
                  nextDocumentSequence += 1;
                  return [{ lastValue: nextDocumentSequence }];
                },
              }),
            };
          }
          if (table === entityVersions) {
            return entityVersionInsertResult(value);
          }
          if (table === fields && Array.isArray(value)) {
            for (const row of value) {
              if (isInsertedField(row)) {
                insertedFields.push(row);
              }
            }
          }
          return undefined;
        },
      }),
      update: () => ({
        set: () => ({
          where: async () => {},
        }),
      }),
    };

    const { safeDb } = createScopedDbMock(tx, {
      visibleResources: {
        entity: [documentId, folderId, childDocId],
        field: [toSafeId<"field">("source_file_field")],
      },
      activeMatters: [targetWorkspaceId, sourceWorkspaceId],
    });
    const result = await copyToWorkspace.handler(
      createContext({ safeDb, entityId: documentId }),
    );

    expect(result).toEqual({
      entityId: expect.any(String),
      entityIds: expect.any(Array),
      field: null,
    });
    expect(insertedFields).toHaveLength(1);
    expect(insertedFields.at(0)?.propertyId).toBe(targetClassifierPropertyId);
    expect(insertedFields.at(0)?.content).toEqual(classifierFieldContent);
    expect(requestKeys("GET")).toEqual([]);
  });

  test("maps legacy classifier fields before backfill has tagged either side", async () => {
    const insertedFields: InsertedField[] = [];
    let nextDocumentSequence = 0;
    const classifierTool = {
      version: 1,
      type: "ai-model",
      prompt: "Classify the document type.",
    } as const;
    const sourceEntity = {
      id: documentId,
      kind: "document" as const,
      name: "Legacy.pdf",
      parentId: null,
      readOnly: false,
      entityFeatureGate: "open" as const,
      currentVersion: {
        id: toSafeId<"entityVersion">("version_1"),
        fields: [
          {
            propertyId: sourceClassifierPropertyId,
            content: classifierFieldContent,
          },
        ],
      },
    };
    const sourceProperties = [
      {
        id: sourceClassifierPropertyId,
        name: "Document Type",
        content: classifierPropertyContent,
        system: false,
        role: null,
        tool: classifierTool,
      },
    ];
    const targetProperties = [
      {
        id: targetFilePropertyId,
        name: "Documents",
        content: filePropertyContent,
        system: true,
        role: null,
        tool: { version: 1, type: "manual-input" } as const,
      },
      {
        id: targetClassifierPropertyId,
        name: "Document Type",
        content: classifierPropertyContent,
        system: false,
        role: null,
        tool: classifierTool,
      },
    ];
    const tx = {
      execute: async (query: SQL) =>
        new PgDialect().sqlToQuery(query).params.map((id) => ({ id })),
      query: {
        entities: {
          findFirst: async () => sourceEntity,
          findMany: async () => [sourceEntity],
        },
        properties: {
          findMany: async (opts: {
            where: { workspaceId: { eq: string } };
          }) => {
            if (opts.where.workspaceId.eq === sourceWorkspaceId) {
              return sourceProperties;
            }
            if (opts.where.workspaceId.eq === targetWorkspaceId) {
              return targetProperties;
            }
            return [];
          },
        },
        workspaces: {
          findFirst: async () => ({ reference: null }),
        },
      },
      $count: async () => 0,
      select: () => ({
        from: () => ({
          where: async () => [],
        }),
      }),
      insert: (table: unknown) => ({
        values: (value: unknown) => {
          if (table === entityVersions) {
            return entityVersionInsertResult(value);
          }
          if (table === documentCounters) {
            return {
              onConflictDoUpdate: () => ({
                returning: async () => {
                  nextDocumentSequence += 1;
                  return [{ lastValue: nextDocumentSequence }];
                },
              }),
            };
          }
          if (table === fields && Array.isArray(value)) {
            for (const row of value) {
              if (isInsertedField(row)) {
                insertedFields.push(row);
              }
            }
          }
          return undefined;
        },
      }),
      update: () => ({
        set: () => ({
          where: async () => {},
        }),
      }),
    };

    const { safeDb } = createScopedDbMock(tx, {
      visibleResources: {
        entity: [documentId, folderId, childDocId],
        field: [toSafeId<"field">("source_file_field")],
      },
      activeMatters: [targetWorkspaceId, sourceWorkspaceId],
    });
    const result = await copyToWorkspace.handler(
      createContext({ safeDb, entityId: documentId }),
    );

    expect(result).toEqual({
      entityId: expect.any(String),
      entityIds: expect.any(Array),
      field: null,
    });
    expect(insertedFields).toHaveLength(1);
    expect(insertedFields.at(0)?.propertyId).toBe(targetClassifierPropertyId);
    expect(insertedFields.at(0)?.content).toEqual(classifierFieldContent);
  });

  test("does not map classifier fields to unrelated target AI selects", async () => {
    const insertedFields: InsertedField[] = [];
    let nextDocumentSequence = 0;
    const classifierTool = {
      version: 1,
      type: "ai-model",
      prompt: "Classify the document type.",
    } as const;
    const sourceEntity = {
      id: documentId,
      kind: "document" as const,
      name: "Legacy.pdf",
      parentId: null,
      readOnly: false,
      entityFeatureGate: "open" as const,
      currentVersion: {
        id: toSafeId<"entityVersion">("version_1"),
        fields: [
          {
            propertyId: sourceClassifierPropertyId,
            content: classifierFieldContent,
          },
        ],
      },
    };
    const sourceProperties = [
      {
        id: sourceClassifierPropertyId,
        name: "Document Type",
        content: classifierPropertyContent,
        system: false,
        role: DOCUMENT_TYPE_CLASSIFIER_ROLE,
        tool: classifierTool,
      },
    ];
    const targetProperties = [
      {
        id: targetFilePropertyId,
        name: "Documents",
        content: filePropertyContent,
        system: true,
        role: null,
        tool: { version: 1, type: "manual-input" } as const,
      },
      {
        id: targetClassifierPropertyId,
        name: "Status",
        content: classifierPropertyContent,
        system: false,
        role: null,
        tool: classifierTool,
      },
    ];
    const tx = {
      execute: async (query: SQL) =>
        new PgDialect().sqlToQuery(query).params.map((id) => ({ id })),
      query: {
        entities: {
          findFirst: async () => sourceEntity,
          findMany: async () => [sourceEntity],
        },
        properties: {
          findMany: async (opts: {
            where: { workspaceId: { eq: string } };
          }) => {
            if (opts.where.workspaceId.eq === sourceWorkspaceId) {
              return sourceProperties;
            }
            if (opts.where.workspaceId.eq === targetWorkspaceId) {
              return targetProperties;
            }
            return [];
          },
        },
        workspaces: {
          findFirst: async () => ({ reference: null }),
        },
      },
      $count: async () => 0,
      select: () => ({
        from: () => ({
          where: async () => [],
        }),
      }),
      insert: (table: unknown) => ({
        values: (value: unknown) => {
          if (table === entityVersions) {
            return entityVersionInsertResult(value);
          }
          if (table === documentCounters) {
            return {
              onConflictDoUpdate: () => ({
                returning: async () => {
                  nextDocumentSequence += 1;
                  return [{ lastValue: nextDocumentSequence }];
                },
              }),
            };
          }
          if (table === fields && Array.isArray(value)) {
            for (const row of value) {
              if (isInsertedField(row)) {
                insertedFields.push(row);
              }
            }
          }
          return undefined;
        },
      }),
      update: () => ({
        set: () => ({
          where: async () => {},
        }),
      }),
    };

    const { safeDb } = createScopedDbMock(tx, {
      visibleResources: {
        entity: [documentId, folderId, childDocId],
        field: [toSafeId<"field">("source_file_field")],
      },
      activeMatters: [targetWorkspaceId, sourceWorkspaceId],
    });
    const result = await copyToWorkspace.handler(
      createContext({ safeDb, entityId: documentId }),
    );

    expect(result).toEqual({
      entityId: expect.any(String),
      entityIds: expect.any(Array),
      field: null,
    });
    expect(insertedFields).toHaveLength(0);
  });

  test("does not remap roleless source classifier duplicates", async () => {
    const insertedFields: InsertedField[] = [];
    let nextDocumentSequence = 0;
    const classifierTool = {
      version: 1,
      type: "ai-model",
      prompt: "Classify the document type.",
    } as const;
    const sourceEntity = {
      id: documentId,
      kind: "document" as const,
      name: "Legacy duplicate.pdf",
      parentId: null,
      readOnly: false,
      entityFeatureGate: "open" as const,
      currentVersion: {
        id: toSafeId<"entityVersion">("version_1"),
        fields: [
          {
            propertyId: sourceDuplicateClassifierPropertyId,
            content: classifierFieldContent,
          },
        ],
      },
    };
    const sourceProperties = [
      {
        id: sourceClassifierPropertyId,
        name: "Type de document",
        content: classifierPropertyContent,
        system: false,
        role: DOCUMENT_TYPE_CLASSIFIER_ROLE,
        tool: classifierTool,
      },
      {
        id: sourceDuplicateClassifierPropertyId,
        name: "Document Type",
        content: classifierPropertyContent,
        system: false,
        role: null,
        tool: classifierTool,
      },
    ];
    const targetProperties = [
      {
        id: targetFilePropertyId,
        name: "Documents",
        content: filePropertyContent,
        system: true,
        role: null,
        tool: { version: 1, type: "manual-input" } as const,
      },
      {
        id: targetClassifierPropertyId,
        name: "Type de document",
        content: classifierPropertyContent,
        system: false,
        role: DOCUMENT_TYPE_CLASSIFIER_ROLE,
        tool: classifierTool,
      },
    ];
    const tx = {
      execute: async (query: SQL) =>
        new PgDialect().sqlToQuery(query).params.map((id) => ({ id })),
      query: {
        entities: {
          findFirst: async () => sourceEntity,
          findMany: async () => [sourceEntity],
        },
        properties: {
          findMany: async (opts: {
            where: { workspaceId: { eq: string } };
          }) => {
            if (opts.where.workspaceId.eq === sourceWorkspaceId) {
              return sourceProperties;
            }
            if (opts.where.workspaceId.eq === targetWorkspaceId) {
              return targetProperties;
            }
            return [];
          },
        },
        workspaces: {
          findFirst: async () => ({ reference: null }),
        },
      },
      $count: async () => 0,
      select: () => ({
        from: () => ({
          where: async () => [],
        }),
      }),
      insert: (table: unknown) => ({
        values: (value: unknown) => {
          if (table === entityVersions) {
            return entityVersionInsertResult(value);
          }
          if (table === documentCounters) {
            return {
              onConflictDoUpdate: () => ({
                returning: async () => {
                  nextDocumentSequence += 1;
                  return [{ lastValue: nextDocumentSequence }];
                },
              }),
            };
          }
          if (table === fields && Array.isArray(value)) {
            for (const row of value) {
              if (isInsertedField(row)) {
                insertedFields.push(row);
              }
            }
          }
          return undefined;
        },
      }),
      update: () => ({
        set: () => ({
          where: async () => {},
        }),
      }),
    };

    const { safeDb } = createScopedDbMock(tx, {
      visibleResources: {
        entity: [documentId, folderId, childDocId],
        field: [toSafeId<"field">("source_file_field")],
      },
      activeMatters: [targetWorkspaceId, sourceWorkspaceId],
    });
    const result = await copyToWorkspace.handler(
      createContext({ safeDb, entityId: documentId }),
    );

    expect(result).toEqual({
      entityId: expect.any(String),
      entityIds: expect.any(Array),
      field: null,
    });
    expect(insertedFields).toHaveLength(0);
  });

  test("drops tagged classifier fields when the target has no classifier", async () => {
    const insertedFields: InsertedField[] = [];
    let nextDocumentSequence = 0;
    const classifierTool = {
      version: 1,
      type: "ai-model",
      prompt: "Classify the document type.",
    } as const;
    const sourceEntity = {
      id: documentId,
      kind: "document" as const,
      name: "Classified.pdf",
      parentId: null,
      readOnly: false,
      entityFeatureGate: "open" as const,
      currentVersion: {
        id: toSafeId<"entityVersion">("version_1"),
        fields: [
          {
            propertyId: sourceClassifierPropertyId,
            content: classifierFieldContent,
          },
        ],
      },
    };
    const sourceProperties = [
      {
        id: sourceClassifierPropertyId,
        name: "Type de document",
        content: classifierPropertyContent,
        system: false,
        role: DOCUMENT_TYPE_CLASSIFIER_ROLE,
        tool: classifierTool,
      },
    ];
    const targetProperties = [
      {
        id: targetFilePropertyId,
        name: "Documents",
        content: filePropertyContent,
        system: true,
        role: null,
        tool: { version: 1, type: "manual-input" } as const,
      },
      {
        id: targetClassifierPropertyId,
        name: "Type de document",
        content: classifierPropertyContent,
        system: false,
        role: null,
        tool: { version: 1, type: "manual-input" } as const,
      },
    ];
    const tx = {
      execute: async (query: SQL) =>
        new PgDialect().sqlToQuery(query).params.map((id) => ({ id })),
      query: {
        entities: {
          findFirst: async () => sourceEntity,
          findMany: async () => [sourceEntity],
        },
        properties: {
          findMany: async (opts: {
            where: { workspaceId: { eq: string } };
          }) => {
            if (opts.where.workspaceId.eq === sourceWorkspaceId) {
              return sourceProperties;
            }
            if (opts.where.workspaceId.eq === targetWorkspaceId) {
              return targetProperties;
            }
            return [];
          },
        },
        workspaces: {
          findFirst: async () => ({ reference: null }),
        },
      },
      $count: async () => 0,
      select: () => ({
        from: () => ({
          where: async () => [],
        }),
      }),
      insert: (table: unknown) => ({
        values: (value: unknown) => {
          if (table === entityVersions) {
            return entityVersionInsertResult(value);
          }
          if (table === documentCounters) {
            return {
              onConflictDoUpdate: () => ({
                returning: async () => {
                  nextDocumentSequence += 1;
                  return [{ lastValue: nextDocumentSequence }];
                },
              }),
            };
          }
          if (table === fields && Array.isArray(value)) {
            for (const row of value) {
              if (isInsertedField(row)) {
                insertedFields.push(row);
              }
            }
          }
          return undefined;
        },
      }),
      update: () => ({
        set: () => ({
          where: async () => {},
        }),
      }),
    };

    const { safeDb } = createScopedDbMock(tx, {
      visibleResources: {
        entity: [documentId, folderId, childDocId],
        field: [toSafeId<"field">("source_file_field")],
      },
      activeMatters: [targetWorkspaceId, sourceWorkspaceId],
    });
    const result = await copyToWorkspace.handler(
      createContext({ safeDb, entityId: documentId }),
    );

    expect(result).toEqual({
      entityId: expect.any(String),
      entityIds: expect.any(Array),
      field: null,
    });
    expect(insertedFields).toHaveLength(0);
  });

  test("does not copy files for fields without a target property", async () => {
    const insertedFields: InsertedField[] = [];
    let nextDocumentSequence = 0;

    const sourceEntity = {
      id: documentId,
      kind: "document" as const,
      name: "Orphan-prone.pdf",
      parentId: null,
      readOnly: false,
      entityFeatureGate: "open" as const,
      currentVersion: {
        id: toSafeId<"entityVersion">("version_1"),
        fields: [{ propertyId: sourceFilePropertyId, content: fileContent }],
      },
    };

    const tx = {
      execute: async (query: SQL) =>
        new PgDialect().sqlToQuery(query).params.map((id) => ({ id })),
      query: {
        entities: {
          findFirst: async () => sourceEntity,
          findMany: async () => [sourceEntity],
        },
        properties: {
          findMany: async (opts: {
            where: { workspaceId: { eq: string } };
          }) => {
            if (opts.where.workspaceId.eq === sourceWorkspaceId) {
              return [
                {
                  id: sourceFilePropertyId,
                  name: "Attachment",
                  content: filePropertyContent,
                  system: false,
                },
              ];
            }
            return [
              {
                id: targetFilePropertyId,
                name: "Documents",
                content: filePropertyContent,
                system: true,
              },
            ];
          },
        },
        workspaces: {
          findFirst: async () => ({ reference: null }),
        },
      },
      $count: async () => 0,
      select: () => ({
        from: () => ({
          where: async () => [],
        }),
      }),
      insert: (table: unknown) => ({
        values: (value: unknown) => {
          if (table === entityVersions) {
            return entityVersionInsertResult(value);
          }
          if (table === documentCounters) {
            return {
              onConflictDoUpdate: () => ({
                returning: async () => {
                  nextDocumentSequence += 1;
                  return [{ lastValue: nextDocumentSequence }];
                },
              }),
            };
          }

          if (table === fields && Array.isArray(value)) {
            for (const v of value) {
              if (isInsertedField(v)) {
                insertedFields.push(v);
              }
            }
          }

          return undefined;
        },
      }),
      update: () => ({
        set: () => ({
          where: async () => {},
        }),
      }),
    };

    const { safeDb } = createScopedDbMock(tx, {
      visibleResources: {
        entity: [documentId, folderId, childDocId],
        field: [toSafeId<"field">("source_file_field")],
      },
      activeMatters: [targetWorkspaceId, sourceWorkspaceId],
    });
    const result = await copyToWorkspace.handler(
      createContext({ safeDb, entityId: documentId }),
    );

    expect(result).toEqual({
      entityId: expect.any(String),
      entityIds: expect.any(Array),
      field: null,
    });
    expect(insertedFields).toHaveLength(0);
    expect(requestKeys("GET")).toEqual([]);
    expect(requestKeys("COPY")).toEqual([]);
    // The source object is still the only one in the store.
    expect(objectKeysInStore()).toEqual([
      `${envBase.S3_BUCKET}/${sourceObjectKey(sourceFileId, PDF_MIME_TYPE)}`,
    ]);
  });

  test("keeps move success when source file cleanup lookup fails", async () => {
    let nextDocumentSequence = 0;
    let selectCallCount = 0;
    let deletedEntityCount = 0;
    let clearedSourceCodes = 0;
    const insertedVersions: InsertedVersion[] = [];

    const sourceVersionId = toSafeId<"entityVersion">("version_1");
    const moveSourceFieldId = toSafeId<"field">("move_source_field");
    const sourceEntity = {
      id: documentId,
      kind: "document" as const,
      name: "Move.pdf",
      parentId: null,
      readOnly: false,
      entityFeatureGate: "open" as const,
      currentVersionId: sourceVersionId,
      versions: [
        {
          id: sourceVersionId,
          versionNumber: 3,
          stamp: "2026/001/015.v3",
          label: "Final version",
          fields: [
            {
              id: moveSourceFieldId,
              propertyId: sourceFilePropertyId,
              content: fileContent,
            },
          ],
        },
      ],
    };

    const tx = {
      execute: async (query: SQL) =>
        new PgDialect().sqlToQuery(query).params.map((id) => ({ id })),
      query: {
        entities: {
          findFirst: async () => sourceEntity,
          findMany: async () => [sourceEntity],
        },
        properties: {
          findMany: async (opts: {
            where: { workspaceId: { eq: string } };
          }) => {
            if (opts.where.workspaceId.eq === sourceWorkspaceId) {
              return [
                {
                  id: sourceFilePropertyId,
                  name: "Source File",
                  content: filePropertyContent,
                  system: true,
                },
              ];
            }
            return [
              {
                id: targetFilePropertyId,
                name: "Source File",
                content: filePropertyContent,
                system: true,
              },
            ];
          },
        },
        workspaces: {
          findFirst: async () => ({ reference: null }),
        },
      },
      $count: async () => 0,
      select: (selection: unknown) => {
        // The cell companions a move carries: none in this source.
        if (
          isRecord(selection) &&
          ("metadata" in selection || "fileFieldIds" in selection)
        ) {
          return { from: () => ({ where: async () => [] }) };
        }
        // No document here is edited: neither in a shared edit nor in a draft.
        if (
          isRecord(selection) &&
          (("name" in selection && "currentVersionId" in selection) ||
            "documentName" in selection ||
            "checkpointFileId" in selection)
        ) {
          return createSelectQueryMock([]);
        }
        if (
          isRecord(selection) &&
          ("entityId" in selection || "entityVersionId" in selection)
        ) {
          const grouped = { having: () => ({ limit: async () => [] }) };
          const where = () => ({ groupBy: () => grouped });
          return { from: () => ({ where, innerJoin: () => ({ where }) }) };
        }
        if (
          isRecord(selection) &&
          Object.keys(selection).length === 1 &&
          "id" in selection
        ) {
          return {
            from: (table: unknown) => {
              const versionOrEntityId =
                table === entityVersions ? sourceVersionId : documentId;
              const lockedRows =
                table === entities ||
                table === entityVersions ||
                table === fields
                  ? [
                      {
                        id:
                          table === fields
                            ? moveSourceFieldId
                            : versionOrEntityId,
                      },
                    ]
                  : [];
              const lock = { for: async () => lockedRows };
              const where = () => ({
                limit: async () => [],
                orderBy: () => ({ ...lock, limit: () => lock }),
              });
              return { where, innerJoin: () => ({ where }) };
            },
          };
        }
        return {
          from: (table: unknown) => {
            selectCallCount += 1;
            return table === entityVersions
              ? {
                  // The code carry reads the source rows FOR UPDATE.
                  where: () => ({
                    for: async () => [
                      {
                        id: sourceVersionId,
                        verificationCode: sourceVerificationCode,
                      },
                    ],
                  }),
                }
              : {
                  innerJoin: () => ({
                    where: async () => {
                      throw new Error("cleanup lookup failed");
                    },
                  }),
                  where: async () => {
                    if (selectCallCount === 1) {
                      return [];
                    }
                    throw new Error("unexpected lookup");
                  },
                };
          },
        };
      },
      insert: (table: unknown) => ({
        values: (value: unknown) => {
          if (table === entityVersions) {
            if (Array.isArray(value)) {
              for (const row of value) {
                if (isInsertedVersion(row)) {
                  insertedVersions.push(row);
                }
              }
            }
            return entityVersionInsertResult(value);
          }
          if (table === documentCounters) {
            return {
              onConflictDoUpdate: () => ({
                returning: async () => {
                  nextDocumentSequence += 1;
                  return [{ lastValue: nextDocumentSequence }];
                },
              }),
            };
          }

          return undefined;
        },
      }),
      update: (table: unknown) => ({
        set: (value: unknown) => ({
          where: async () => {
            if (
              table === entityVersions &&
              isRecord(value) &&
              value["verificationCode"] === null
            ) {
              clearedSourceCodes += 1;
            }
          },
        }),
      }),
      delete: () => ({
        where: async () => {
          deletedEntityCount += 1;
        },
      }),
    };

    const transactionFixture = Object.assign(tx, {
      transaction: async (
        callback: (transaction: typeof tx) => Promise<unknown>,
      ) => await callback(tx),
    });
    const { safeDb } = createScopedDbMock(transactionFixture, {
      siblingRows: [],
      visibleResources: {
        entity: [documentId, folderId, childDocId],
        field: [toSafeId<"field">("source_file_field")],
      },
      activeMatters: [targetWorkspaceId, sourceWorkspaceId],
    });
    const result = await copyToWorkspace.handler(
      createContext({
        safeDb,
        entityId: documentId,
        deleteSource: true,
      }),
    );

    expect(result).toEqual({
      entityId: expect.any(String),
      entityIds: expect.any(Array),
      field: null,
    });
    expect(deletedEntityCount).toBe(1);
    // The moved version keeps the number and stamp already printed on it, and
    // its code is cleared on the source before the target takes it.
    expect(insertedVersions).toMatchObject([
      { versionNumber: 3, stamp: "2026/001/015.v3", label: "Final version" },
    ]);
    expect(clearedSourceCodes).toBe(1);
    const movedKeys = requestKeys("COPY");
    expect(movedKeys).toHaveLength(1);
    // The move succeeded, so the copy stays: a failed source-cleanup lookup
    // must not take the object the target workspace now owns.
    expect(requestKeys("DELETE")).toEqual([]);
    const movedKey = movedKeys.at(0) ?? panic("no COPY reached the store");
    expect(fake.objects.has(`${envBase.S3_BUCKET}/${movedKey}`)).toBe(true);
    expect(
      analytics.exceptions().map((event) => event.properties),
    ).toMatchObject([
      {
        // `safeDb` wraps a throwing query, so the reported defect is the
        // wrapper and the raw failure rides along as its cause.
        "error.class": "UnhandledException",
        "error.cause.class": "Error",
        operation: "move-cleanup",
        sourceEntityId: documentId,
        sourceWorkspaceId,
      },
    ]);
  });

  test("copies folder tree with children", async () => {
    const insertedEntities: InsertedEntity[] = [];
    let nextDocumentSequence = 0;

    const folderEntity = {
      id: folderId,
      kind: "folder" as const,
      name: "My Folder",
      parentId: null,
      readOnly: false,
      entityFeatureGate: "open" as const,
      currentVersion: { id: toSafeId<"entityVersion">("v1"), fields: [] },
    };

    const childEntity = {
      id: childDocId,
      kind: "document" as const,
      name: "Child.pdf",
      parentId: folderId,
      entityFeatureGate: "open" as const,
      currentVersion: { id: toSafeId<"entityVersion">("v2"), fields: [] },
    };

    const allEntities = [folderEntity, childEntity];

    const tx = {
      execute: async (query: SQL) =>
        new PgDialect().sqlToQuery(query).params.map((id) => ({ id })),
      query: {
        entities: {
          findFirst: async () => folderEntity,
          findMany: async () => allEntities,
        },
        properties: {
          findMany: async () => [],
        },
        workspaces: {
          findFirst: async () => ({ reference: null }),
        },
      },
      $count: async () => 0,
      select: () => ({
        from: () => ({
          where: async () => [],
        }),
      }),
      insert: (table: unknown) => ({
        values: (value: unknown) => {
          if (table === entityVersions) {
            return entityVersionInsertResult(value);
          }
          if (table === documentCounters) {
            return {
              onConflictDoUpdate: () => ({
                returning: async () => {
                  nextDocumentSequence += 1;
                  return [{ lastValue: nextDocumentSequence }];
                },
              }),
            };
          }

          if (table === entities && Array.isArray(value)) {
            insertedEntities.push(...value.filter(isInsertedEntity));
          }

          return undefined;
        },
      }),
      update: () => ({
        set: () => ({
          where: async () => {},
        }),
      }),
    };

    const { safeDb } = createScopedDbMock(tx, {
      visibleResources: {
        entity: [documentId, folderId, childDocId],
        field: [toSafeId<"field">("source_file_field")],
      },
      activeMatters: [targetWorkspaceId, sourceWorkspaceId],
    });
    const result = await copyToWorkspace.handler(
      createContext({ safeDb, entityId: folderId }),
    );

    expect(result).toEqual({
      entityId: expect.any(String),
      entityIds: expect.any(Array),
      field: null,
    });

    // Both folder and child document inserted
    expect(insertedEntities).toHaveLength(2);

    const copiedFolder = insertedEntities.at(0);
    const copiedChild = insertedEntities.at(1);

    expect(copiedFolder?.kind).toBe("folder");
    // Name preserved since no conflict exists in target workspace
    expect(copiedFolder?.name).toBe("My Folder");
    expect(copiedFolder?.parentId).toBeNull();

    expect(copiedChild?.kind).toBe("document");
    expect(copiedChild?.name).toBe("Child.pdf");
    expect(copiedChild?.parentId).toBe(copiedFolder?.id);

    // Neither copy has a file for an extraction run to read, so both are
    // marked dirty inside the copy transaction and nothing else would index
    // them if the post-commit flush were lost.
    expect(enqueueDocumentProcessingRunMock).not.toHaveBeenCalled();
    expect(enqueueEntitySearchRepairsMock).toHaveBeenCalledTimes(1);
    expect(enqueueEntitySearchRepairsMock.mock.calls.at(0)?.at(1)).toEqual([
      copiedFolder?.id,
      copiedChild?.id,
    ]);
    expect(flushEntitySearchRepairsMock).toHaveBeenCalledTimes(1);
  });

  test("remaps file IDs in field content for S3 copy", async () => {
    const insertedFields: InsertedField[] = [];
    let nextDocumentSequence = 0;

    const originalFileId = "original-file-uuid";
    seedSourceObject(originalFileId, "image/png");
    const sourceEntity = {
      id: documentId,
      kind: "document" as const,
      name: "Doc.pdf",
      parentId: null,
      readOnly: false,
      entityFeatureGate: "open" as const,
      currentVersion: {
        id: toSafeId<"entityVersion">("v1"),
        fields: [
          {
            propertyId: sourceFilePropertyId,
            content: {
              ...fileContent,
              id: originalFileId,
              mimeType: "image/png",
              placeholder: "data:image/png;base64,AAAA",
              thumbnailDerivative: { status: "ready" },
              thumbnailFileId: "original-thumbnail-uuid",
            },
          },
        ],
      },
    };

    const tx = {
      execute: async (query: SQL) =>
        new PgDialect().sqlToQuery(query).params.map((id) => ({ id })),
      query: {
        entities: {
          findFirst: async () => sourceEntity,
          findMany: async () => [sourceEntity],
        },
        properties: {
          findMany: async (opts: {
            where: { workspaceId: { eq: string } };
          }) => {
            if (opts.where.workspaceId.eq === sourceWorkspaceId) {
              return [
                {
                  id: sourceFilePropertyId,
                  name: "Source File",
                  content: filePropertyContent,
                  system: true,
                },
              ];
            }
            return [
              {
                id: targetFilePropertyId,
                name: "Source File",
                content: filePropertyContent,
                system: true,
              },
            ];
          },
        },
        workspaces: {
          findFirst: async () => ({ reference: null }),
        },
      },
      $count: async () => 0,
      select: () => ({
        from: () => ({
          where: async () => [],
        }),
      }),
      insert: (table: unknown) => ({
        values: (value: unknown) => {
          if (table === entityVersions) {
            return entityVersionInsertResult(value);
          }
          if (table === documentCounters) {
            return {
              onConflictDoUpdate: () => ({
                returning: async () => {
                  nextDocumentSequence += 1;
                  return [{ lastValue: nextDocumentSequence }];
                },
              }),
            };
          }

          if (table === fields && Array.isArray(value)) {
            for (const v of value) {
              if (isInsertedField(v)) {
                insertedFields.push(v);
              }
            }
          }

          return undefined;
        },
      }),
      update: () => ({
        set: () => ({
          where: async () => {},
        }),
      }),
    };

    const { safeDb } = createScopedDbMock(tx, {
      visibleResources: {
        entity: [documentId, folderId, childDocId],
        field: [toSafeId<"field">("source_file_field")],
      },
      activeMatters: [targetWorkspaceId, sourceWorkspaceId],
    });
    await copyToWorkspace.handler(
      createContext({ safeDb, entityId: documentId }),
    );

    expect(insertedFields).toHaveLength(1);
    const copiedField = insertedFields.at(0);

    // File ID should be remapped to a new UUID, not the original
    expect(copiedField?.content.type).toBe("file");
    if (copiedField?.content.type === "file") {
      expect(copiedField.content.id).not.toBe(originalFileId);
      expect(copiedField.content.id).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu,
      );
      expect(copiedField.content.thumbnailFileId).toBeNull();
      expect(copiedField.content.thumbnailDerivative).toEqual({
        status: "pending",
      });
      expect("placeholder" in copiedField.content).toBe(false);
    }
  });

  test("returns every object copied for an aborted cross-matter copy", async () => {
    const insertedEntities: InsertedEntity[] = [];
    const sourceEntity = {
      id: documentId,
      kind: "document" as const,
      name: "Doc.pdf",
      parentId: null,
      readOnly: false,
      entityFeatureGate: "open" as const,
      currentVersion: {
        id: toSafeId<"entityVersion">("v1"),
        fields: [{ propertyId: sourceFilePropertyId, content: fileContent }],
      },
    };

    // The handler reads the source first; the copy then reads the target
    // parent, which turns out to be a document rather than a folder.
    let entityReadCount = 0;
    const tx = {
      execute: async (query: SQL) =>
        new PgDialect().sqlToQuery(query).params.map((id) => ({ id })),
      query: {
        entities: {
          findFirst: async () => {
            entityReadCount += 1;
            return entityReadCount === 1
              ? sourceEntity
              : { kind: "document" as const };
          },
          findMany: async () => [sourceEntity],
        },
        properties: {
          findMany: async (opts: {
            where: { workspaceId: { eq: string } };
          }) => [
            {
              id:
                opts.where.workspaceId.eq === sourceWorkspaceId
                  ? sourceFilePropertyId
                  : targetFilePropertyId,
              name: "Source File",
              content: filePropertyContent,
              system: true,
            },
          ],
        },
        workspaces: { findFirst: async () => ({ reference: null }) },
      },
      $count: async () => 0,
      select: () => ({ from: () => ({ where: async () => [] }) }),
      insert: (table: unknown) => ({
        values: (value: unknown) => {
          if (table === entityVersions) {
            return entityVersionInsertResult(value);
          }
          if (table === entities && Array.isArray(value)) {
            insertedEntities.push(...value.filter(isInsertedEntity));
          }
          return undefined;
        },
      }),
      update: () => ({ set: () => ({ where: async () => {} }) }),
    };

    const { safeDb } = createScopedDbMock(tx, {
      visibleResources: {
        entity: [documentId, folderId, childDocId],
        field: [toSafeId<"field">("source_file_field")],
      },
      activeMatters: [targetWorkspaceId, sourceWorkspaceId],
    });
    const result = await copyToWorkspace.handler(
      createContext({
        safeDb,
        entityId: documentId,
        targetParentId: folderId,
      }),
    );

    // The abort travels as the same rejection the caller always answered.
    expect(result).toMatchObject({
      code: 400,
      response: { message: "Target parent must be a folder" },
    });
    expect(insertedEntities).toHaveLength(0);

    // No row survives the abort, so every object copied for it is an orphan
    // and all of them go back.
    const copiedKeys = requestKeys("COPY");
    const deletedKeys = requestKeys("DELETE");
    expect(copiedKeys).toHaveLength(1);
    expect(new Set(deletedKeys)).toEqual(new Set(copiedKeys));
    // The store is back to the source object alone.
    expect(objectKeysInStore()).toEqual([
      `${envBase.S3_BUCKET}/${sourceObjectKey(sourceFileId, PDF_MIME_TYPE)}`,
    ]);

    // Nothing is indexed for copies that no longer exist.
    expect(enqueueEntitySearchRepairsMock).not.toHaveBeenCalled();
    expect(flushEntitySearchRepairsMock).not.toHaveBeenCalled();
    expect(enqueueDocumentProcessingRunMock).not.toHaveBeenCalled();
  });

  test("rejects copy to same workspace", async () => {
    const tx = {
      execute: async (query: SQL) =>
        new PgDialect().sqlToQuery(query).params.map((id) => ({ id })),
      query: {
        entities: { findFirst: async () => undefined },
      },
    };

    const { safeDb } = createScopedDbMock(tx, {
      visibleResources: {
        entity: [documentId, folderId, childDocId],
        field: [toSafeId<"field">("source_file_field")],
      },
      activeMatters: [targetWorkspaceId, sourceWorkspaceId],
    });

    const context = createContext({
      safeDb,
      entityId: documentId,
      targetWorkspaceId: sourceWorkspaceId,
    });

    const result = await copyToWorkspace.handler(context);

    expect(result).toMatchObject({
      response: {
        message: "Cannot copy to the same workspace; use duplicate instead",
      },
    });
  });
});
