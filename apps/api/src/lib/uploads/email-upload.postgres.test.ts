import { describe, test } from "bun:test";
import { deepStrictEqual, ok } from "node:assert";

import { EML_MIME_TYPE } from "@stll/api-contract/mime-types";
import { sha256Hex } from "@stll/sha256/bun";

import presign from "@/api/handlers/uploads/create";
import finalizeUpload, {
  UPLOAD_NOT_FOUND_CODE,
} from "@/api/handlers/uploads/update";
import { createSafeId } from "@/api/lib/branded-types";
import { withEmailUpload } from "@/api/tests/helpers/email-upload-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { verifyWrite } from "@/api/tests/helpers/write-workflow";

const runPostgresTests = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

describe.skipIf(!runPostgresTests)("uploaded email", () => {
  test("presigned email finalization keeps the uploader on version one and replay leaves one message source", async () => {
    const databaseUrl = process.env["DATABASE_URL"];
    ok(databaseUrl);
    await verifyWrite(finalizeUpload, async (verify) => {
      await withEmailUpload(
        databaseUrl,
        async ({
          context,
          workspaceId,
          propertyId,
          bytes,
          fileName,
          read,
          before,
          created,
          seededIds,
          readStoredFileId,
        }) => {
          const grant = await presign.handler(
            createTestHandlerContext<Parameters<typeof presign.handler>[0]>({
              ...context(
                new Request(
                  `https://example.test/v1/uploads/${workspaceId}/presign`,
                  { method: "POST" },
                ),
                "/v1/uploads/:workspaceId/presign",
              ),
              body: {
                purpose: "entity_create",
                propertyId,
                name: fileName,
                mimeType: EML_MIME_TYPE,
                size: bytes.byteLength,
                sha256Hex: sha256Hex(bytes),
              },
            }),
          );
          ok("uploadId" in grant);
          const staged = await fetch(grant.url, {
            method: "PUT",
            body: bytes,
            headers: grant.headers,
            signal: AbortSignal.timeout(5000),
          });
          deepStrictEqual(staged.status, 200);
          const input = (uploadId: typeof grant.uploadId) =>
            createTestHandlerContext<
              Parameters<typeof finalizeUpload.handler>[0]
            >({
              ...context(
                new Request(
                  `https://example.test/v1/uploads/${workspaceId}/${uploadId}/finalize`,
                  { method: "POST" },
                ),
                "/v1/uploads/:workspaceId/:uploadId/finalize",
              ),
              params: { workspaceId, uploadId },
            });
          await verify({
            read,
            before: { ...before, objects: 1 },
            created,
            seededIds,
            refused: input(createSafeId<"pendingUpload">()),
            refusal: {
              code: 404,
              response: {
                message: "Upload not found",
                code: UPLOAD_NOT_FOUND_CODE,
              },
            },
            retry: input(grant.uploadId),
            createdResponse: {
              idIn: "finalizedResult",
              idKey: "entityId",
              expected: (entityId) => ({
                finalizedResult: {
                  type: "entity_create",
                  entityId,
                  fileName,
                  renamed: false,
                },
              }),
              readStoredRows: async (id) => ({
                finalizedResult: { fileId: await readStoredFileId(id) },
              }),
            },
          });
          const replay = await finalizeUpload.handler(input(grant.uploadId));
          ok(
            "finalizedResult" in replay &&
              replay.finalizedResult.type === "entity_create",
          );
          const { entityId } = replay.finalizedResult;
          deepStrictEqual(replay.finalizedResult, {
            type: "entity_create",
            entityId,
            fileName,
            renamed: false,
            fileId: await readStoredFileId(entityId),
          });
          deepStrictEqual(await read(), created(entityId));
        },
      );
    });
  });
});
