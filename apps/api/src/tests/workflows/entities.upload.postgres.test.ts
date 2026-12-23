import * as v from "valibot";

import { EML_MIME_TYPE } from "@stll/api-contract/mime-types";

import upload from "@/api/handlers/entities/upload";
import { readBody } from "@/api/http/input";
import { createSafeId } from "@/api/lib/branded-types";
import { withEmailUpload } from "@/api/tests/helpers/email-upload-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  upload,
  "multipart email upload records the uploader on the first version after a missing column is refused",
  async (verify, databaseUrl) => {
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
        readStoredFieldId,
        readStoredFileId,
      }) => {
        const input = async (column: typeof propertyId) => {
          const body = new FormData();
          body.set(
            "file",
            new File([bytes], fileName, { type: EML_MIME_TYPE }),
          );
          body.set("name", fileName);
          body.set("propertyId", column);
          const request = new Request(
            `https://example.test/v1/entities/${workspaceId}/upload`,
            { method: "POST", body },
          );
          return createTestHandlerContext<Parameters<typeof upload.handler>[0]>(
            {
              ...context(request, "/v1/entities/:workspaceId/upload"),
              body: v.parse(
                upload.config.body,
                await readBody(request.clone(), "auto"),
              ),
            },
          );
        };
        await verify({
          read,
          before,
          created,
          seededIds,
          refused: await input(createSafeId<"property">()),
          refusal: {
            code: 400,
            response: { message: "Property not found in workspace" },
          },
          retry: await input(propertyId),
          createdResponse: {
            idKey: "entityId",
            expected: (entityId) => ({ entityId, fileName, renamed: false }),
            readStoredFieldId,
            readStoredFileId,
          },
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
