import { Result } from "better-result";
import { expect, mock, test } from "bun:test";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import { envBase } from "@/api/env-base";
import { toSafeId } from "@/api/lib/branded-types";
import { SameBytesFiledError } from "@/api/lib/entities/create-from-buffer";
import { deliverFile } from "@/api/lib/file-delivery/delivery";
import { fileComparisonObjectKey } from "@/api/lib/uploads/file-comparison/uploads";
import { DOCUMENT_TOOL_SET } from "@/api/mcp/document-tools";
import { authorizedMcpContextForTest } from "@/api/tests/helpers/authorized-mcp-context";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { mcpToolHandler } from "@/api/tests/helpers/mcp-tool-args";
import { minimalDocx } from "@/api/tests/helpers/minimal-docx";
import {
  createScopedDbMock,
  selectDeliveryReader,
} from "@/api/tests/scoped-db-mock";

/** Saves a file whose tool asks for both scopes, with a token of these. */
const saveDeliveredFile = async (grantedScopes: string[]) => {
  const storage = startFakeS3();
  try {
    const organizationId = toSafeId<"organization">("org_1");
    const userId = toSafeId<"user">("user_1");
    const uploadId = toSafeId<"fileComparisonUpload">(
      "00000000-0000-4000-8000-000000000001",
    );
    const matterId = toSafeId<"workspace">(
      "00000000-0000-4000-8000-000000000002",
    );
    const folderId = toSafeId<"entity">("00000000-0000-4000-8000-000000000003");
    const existingId = toSafeId<"entity">(
      "00000000-0000-4000-8000-000000000004",
    );
    const bytes = await minimalDocx(
      "<w:p><w:r><w:t>Agreement</w:t></w:r></w:p>",
    );
    storage.put(
      envBase.S3_BUCKET,
      fileComparisonObjectKey({ organizationId, uploadId }),
      bytes,
    );
    const delivery = (
      await deliverFile({
        bytes,
        contentType: DOCX_MIME_TYPE,
        fileName: "agreement.docx",
        downloadUrl: "https://storage.example.test/file",
        expiresAt: "2099-01-01T00:00:00.000Z",
        owner: {
          organizationId,
          userId,
          rights: {
            permissions: { workspace: ["read"] },
            featureId: null,
            scopes: ["stella:read", "stella:templates"],
          },
          source: { type: "temporary", uploadId },
        },
      })
    ).unwrap();
    const createEntityFromBufferOnce = mock(
      async () =>
        await Promise.resolve(
          Result.err(
            new SameBytesFiledError({
              message: "Already filed",
              entityId: existingId,
              name: "Original agreement.docx",
            }),
          ),
        ),
    );
    const { safeDb, scopedDb } = createScopedDbMock({
      select: selectDeliveryReader,
      query: {
        fileComparisonUploads: { findFirst: async () => ({ id: uploadId }) },
      },
    });
    const result = await mcpToolHandler(
      DOCUMENT_TOOL_SET,
      "save_document",
    )({
      args: {
        download_url: delivery.downloadUrl,
        matter_id: matterId,
        parent_id: folderId,
        name: "Requested agreement.docx",
      },
      context: authorizedMcpContextForTest({
        accessibleWorkspaceIds: [matterId],
        accessibleWorkspaceIdSet: new Set([matterId]),
        accessibleWorkspaceStatusById: new Map([[matterId, "active"]]),
        accessibleWorkspaces: [{ id: matterId, status: "active" }],
        grantedScopes,
        memberRole: "owner",
        organizationId,
        recordAuditEvent: async () => await Promise.resolve(),
        safeDb,
        scopedDb,
        userId,
        userEmail: "standard@example.test",
        testDependencies: { createEntityFromBufferOnce },
      }),
    });

    return { createEntityFromBufferOnce, existingId, folderId, result };
  } finally {
    storage.stop();
  }
};

test("saving a delivered file reports when deduplication prevents the requested placement", async () => {
  const { createEntityFromBufferOnce, existingId, folderId, result } =
    await saveDeliveredFile([
      "stella:documents_write",
      "stella:read",
      "stella:templates",
    ]);

  expect(createEntityFromBufferOnce).toHaveBeenCalledWith(
    expect.objectContaining({
      parentId: folderId,
      fileName: "Requested agreement.docx",
    }),
  );
  expect(result).toMatchObject({
    status: "error",
    error: {
      code: "conflict",
      message: expect.stringContaining(existingId),
    },
  });
});

test("saving a delivered file needs every scope of the tool that made it", async () => {
  const { createEntityFromBufferOnce, result } = await saveDeliveredFile([
    "stella:documents_write",
    "stella:read",
  ]);

  expect(createEntityFromBufferOnce).not.toHaveBeenCalled();
  expect(result).toMatchObject({
    status: "error",
    error: {
      code: "validation_error",
      issues: [{ path: "download_url" }],
    },
  });
});
