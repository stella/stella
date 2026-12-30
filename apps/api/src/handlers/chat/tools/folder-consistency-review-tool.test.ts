import { Result } from "better-result";
import { describe, expect, test } from "bun:test";

import type { SafeDb } from "@/api/db/safe-db";
import { resolveToolWorkspaceIds } from "@/api/handlers/chat/tools/authorized-workspace-ids";
import { toSafeId } from "@/api/lib/branded-types";
import { createChatRefRegistry } from "@/api/lib/chat/ref-registry";
import type { ExtractAskContentsArgs } from "@/api/lib/document-review/review-extract";
import { LIMITS } from "@/api/lib/limits";
import { testModelAdmission } from "@/api/tests/helpers/model-dispatch-admission";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { transactionDouble } from "@/api/tests/helpers/test-transaction";

import {
  createFolderConsistencyReviewTools,
  isCitableReviewFile,
  REVIEW_FOLDER_CONSISTENCY_TOOL_NAME,
} from "./folder-consistency-review-tool";

const workspaceId = toSafeId<"workspace">(
  "11111111-1111-4111-8111-111111111111",
);
const organizationId = toSafeId<"organization">(
  "22222222-2222-4222-8222-222222222222",
);
const userId = toSafeId<"user">("33333333-3333-4333-8333-333333333333");
const folderId = toSafeId<"entity">("44444444-4444-4444-8444-444444444444");
const otherWorkspaceId = toSafeId<"workspace">(
  "55555555-5555-4555-8555-555555555555",
);

const indexedId = (index: number) =>
  `${String(index).padStart(8, "0")}-0000-4000-8000-000000000000`;

const documentRows = Array.from(
  { length: LIMITS.folderConsistencyReviewDocumentsMax + 1 },
  (_, index) => ({
    id: indexedId(index + 10),
    kind: "document",
    name: `Document ${index + 1}`,
    depth: 1,
  }),
);

const fieldIdAt = (index: number) =>
  toSafeId<"field">(
    `${String(index + 40).padStart(8, "0")}-0000-4000-8000-000000000000`,
  );

const createFileContent = (index: number) => ({
  version: 1 as const,
  type: "file" as const,
  id: `${String(index + 70).padStart(8, "0")}-0000-4000-8000-000000000000`,
  fileName: `document-${index + 1}.pdf`,
  mimeType: "application/pdf",
  sizeBytes: 1,
  encrypted: false,
  sha256Hex: "a".repeat(64),
  pdfFileId: null,
});

const createSafeDb = (
  fileContentAt: (
    index: number,
  ) => ReturnType<typeof createFileContent> = createFileContent,
): SafeDb => {
  const tx = {
    execute: async () => documentRows,
    query: {
      entities: {
        findFirst: async () => ({ kind: "folder", name: "Loan security" }),
        findMany: async () =>
          documentRows.map((row, index) => ({
            id: toSafeId<"entity">(row.id),
            name: row.name,
            currentVersion: {
              id: toSafeId<"entityVersion">(indexedId(index + 100)),
              fields: [{ id: fieldIdAt(index), content: fileContentAt(index) }],
            },
          })),
      },
    },
  };
  return async (callback) => Result.ok(await callback(transactionDouble(tx)));
};

describe("review_folder_consistency", () => {
  test("excludes native Office text unless it has a citable PDF derivative", () => {
    const officeFile = {
      fileFieldId: fieldIdAt(0),
      fileId: createFileContent(0).id,
      mimeType:
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      sha256Hex: "a".repeat(64),
      encrypted: false,
      pdfFileId: null,
    };

    expect(isCitableReviewFile(officeFile)).toBe(false);
    expect(
      isCitableReviewFile({
        ...officeFile,
        pdfFileId: "99999999-9999-4999-8999-999999999999",
      }),
    ).toBe(true);
  });

  test("keeps folder coverage explicit and emits only verified source refs", async () => {
    const refRegistry = createChatRefRegistry();
    const folderRef = refRegistry.toEntityRef({
      entityId: folderId,
      workspaceId,
    });
    const extractAskContentsFn = async (args: ExtractAskContentsArgs) => {
      expect(args.resolvedFiles).toHaveLength(
        LIMITS.folderConsistencyReviewDocumentsMax,
      );
      return Result.ok({
        lastBlockId: null,
        withheld: [],
        outcomeBySourceId: new Map([
          [
            "cross-document-consistency",
            {
              type: "answered" as const,
              content: {
                type: "text" as const,
                version: 1 as const,
                value: "The principal and guarantee amounts conflict.",
              },
              citations: [
                {
                  kind: "pdf-bates" as const,
                  fileFieldId: fieldIdAt(0),
                  statement: "Principal is CZK 10,000,000.",
                  bates: "F0-0002",
                  pageNumber: 2,
                },
                {
                  kind: "docx-folio" as const,
                  fileFieldId: fieldIdAt(1),
                  statement: "Guarantee is CZK 8,000,000.",
                  blockId: "A1B2C3D4",
                  text: "Ručitel ručí do výše 8 000 000 Kč.",
                  blockContentHash: "a".repeat(32),
                },
              ],
            },
          ],
        ]),
      });
    };
    const tools = createFolderConsistencyReviewTools({
      createAbortSignal: () => new AbortController().signal,
      extractAskContentsFn,
      organizationId,
      modelAdmission: testModelAdmission(organizationId),
      orgAIConfig: null,
      managedAIResidency: "eu" as const,
      promptCachingEnabled: false,
      refRegistry,
      safeDb: createSafeDb(),
      // The folder's first document, open in a version before its current one.
      shownVersion: {
        type: "earlier",
        entityId: toSafeId<"entity">(indexedId(10)),
        workspaceId,
        fieldId: fieldIdAt(0),
        versionId: toSafeId<"entityVersion">(indexedId(99)),
        versionNumber: 1,
        fileName: "document-1.pdf",
        mimeType: "application/pdf",
      },
      toolWorkspaceIds: resolveToolWorkspaceIds({
        pinnedIds: [],
        accessibleWorkspaceIds: [workspaceId],
      }),
      userId,
    });
    const tool = tools[REVIEW_FOLDER_CONSISTENCY_TOOL_NAME];
    if (!tool) {
      throw new Error("review_folder_consistency must be registered");
    }
    const execute = tool.execute;
    if (!execute) {
      throw new Error("review_folder_consistency must be server-executed");
    }

    const output = await execute(
      { folderRef },
      asTestRaw<Parameters<typeof execute>[1]>({}),
    );

    expect(output.folder).toEqual({ folderRef, name: "Loan security" });
    expect(output.coverage).toEqual({
      complete: false,
      snapshotDocumentCount: 21,
      traversalDepthLimit: LIMITS.folderConsistencyTraversalDepthMax,
      additionalDescendantsMayExist: false,
    });
    expect(output.documentsReviewed).toHaveLength(20);
    expect(output.documentsSkipped).toEqual([]);
    expect(output.documentsNotChecked).toEqual([
      { documentRef: "ent_22", name: "Document 21" },
    ]);
    expect(output.documentsNotCheckedOmittedCount).toBe(0);
    expect(output.versionRead).toBe(
      "The document on the user's screen was reviewed in its current version, not in the version on screen.",
    );
    expect(output.citations).toEqual([
      {
        type: "pdf-bates",
        documentName: "Document 1",
        documentRef: "ent_2",
        sourceHref: "#stella-source-ref=src_1",
        statement: "Principal is CZK 10,000,000.",
        bates: "F0-0002",
        pageNumber: 2,
      },
      {
        type: "docx-folio",
        documentName: "Document 2",
        documentRef: "ent_3",
        sourceHref: "#stella-source-ref=src_2",
        statement: "Guarantee is CZK 8,000,000.",
        passage: "Ručitel ručí do výše 8 000 000 Kč.",
        blockId: "A1B2C3D4",
      },
    ]);
  });

  test("fills the review cap after excluding unsupported documents", async () => {
    const refRegistry = createChatRefRegistry();
    const folderRef = refRegistry.toEntityRef({
      entityId: folderId,
      workspaceId,
    });
    const tools = createFolderConsistencyReviewTools({
      createAbortSignal: () => new AbortController().signal,
      extractAskContentsFn: async ({ resolvedFiles }) => {
        expect(resolvedFiles).toHaveLength(
          LIMITS.folderConsistencyReviewDocumentsMax,
        );
        return Result.ok({
          lastBlockId: null,
          withheld: [],
          outcomeBySourceId: new Map([
            [
              "cross-document-consistency",
              {
                type: "answered" as const,
                content: { type: "text", version: 1, value: "No conflict." },
                citations: [],
              },
            ],
          ]),
        });
      },
      organizationId,
      modelAdmission: testModelAdmission(organizationId),
      orgAIConfig: null,
      managedAIResidency: "eu" as const,
      promptCachingEnabled: false,
      refRegistry,
      safeDb: createSafeDb((index) =>
        index === 0
          ? {
              ...createFileContent(index),
              mimeType: "application/vnd.ms-excel",
            }
          : createFileContent(index),
      ),
      shownVersion: undefined,
      toolWorkspaceIds: resolveToolWorkspaceIds({
        pinnedIds: [],
        accessibleWorkspaceIds: [workspaceId],
      }),
      userId,
    });
    const execute = tools[REVIEW_FOLDER_CONSISTENCY_TOOL_NAME]?.execute;
    if (!execute) {
      throw new Error("review_folder_consistency must be server-executed");
    }

    const output = await execute(
      { folderRef },
      asTestRaw<Parameters<typeof execute>[1]>({}),
    );

    expect(output.documentsReviewed).toHaveLength(20);
    expect(output.documentsReviewed.at(0)?.name).toBe("Document 2");
    expect(output.documentsReviewed.at(-1)?.name).toBe("Document 21");
    expect(output.documentsSkipped).toEqual([
      {
        documentRef: "ent_22",
        name: "Document 1",
        reason:
          "No citable PDF, DOCX, or PDF-converted Office file was available.",
      },
    ]);
    expect(output.documentsNotChecked).toEqual([]);
    expect(output).not.toHaveProperty("versionRead");
  });

  test("does not register without an authorized matter", () => {
    expect(
      createFolderConsistencyReviewTools({
        createAbortSignal: () => new AbortController().signal,
        organizationId,
        modelAdmission: testModelAdmission(organizationId),
        orgAIConfig: null,
        managedAIResidency: "eu" as const,
        promptCachingEnabled: false,
        refRegistry: createChatRefRegistry(),
        safeDb: createSafeDb(),
        shownVersion: undefined,
        toolWorkspaceIds: resolveToolWorkspaceIds({
          pinnedIds: [],
          accessibleWorkspaceIds: [],
        }),
        userId,
      }),
    ).toEqual({});
  });

  test("rejects a folder ref from a matter outside the authorized set", async () => {
    const refRegistry = createChatRefRegistry();
    const folderRef = refRegistry.toEntityRef({
      entityId: folderId,
      workspaceId: otherWorkspaceId,
    });
    const safeDb: SafeDb = async () => {
      throw new Error("authorization must fail before querying the folder");
    };
    const tools = createFolderConsistencyReviewTools({
      createAbortSignal: () => new AbortController().signal,
      organizationId,
      modelAdmission: testModelAdmission(organizationId),
      orgAIConfig: null,
      managedAIResidency: "eu" as const,
      promptCachingEnabled: false,
      refRegistry,
      safeDb,
      shownVersion: undefined,
      toolWorkspaceIds: resolveToolWorkspaceIds({
        pinnedIds: [],
        accessibleWorkspaceIds: [workspaceId],
      }),
      userId,
    });
    const tool = tools[REVIEW_FOLDER_CONSISTENCY_TOOL_NAME];
    const execute = tool?.execute;
    if (!execute) {
      throw new Error("review_folder_consistency must be server-executed");
    }

    const result = await Result.tryPromise(async () =>
      execute({ folderRef }, asTestRaw<Parameters<typeof execute>[1]>({})),
    );

    expect(Result.isError(result)).toBe(true);
    if (Result.isOk(result)) {
      return;
    }
    expect(result.error).toMatchObject({ cause: { kind: "not-found" } });
  });
});
