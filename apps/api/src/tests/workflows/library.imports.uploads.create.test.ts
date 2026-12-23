import * as v from "valibot";

import { MARKDOWN_MIME_TYPE } from "@stll/api-contract/mime-types";
import { sha256Hex } from "@stll/sha256/bun";

import { envBase } from "@/api/env-base";
import create from "@/api/handlers/library/imports/uploads/create";
import { toSafeId } from "@/api/lib/branded-types";
import { libraryImportUploadKey } from "@/api/lib/library/source-upload";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withLibraryImportPreview } from "@/api/tests/helpers/library-import-previews";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";

testRlsWriteWorkflow(
  create,
  "an owner's slot takes the book it was reserved for and leaves the library as it was",
  async (verify, rls) => {
    await withLibraryImportPreview(
      rls,
      async ({ context, library, readLibrary, store }) => {
        const bytes = new TextEncoder().encode("# Louky\n\nTráva roste.\n");
        const input = (role: "intern" | "owner") =>
          createTestHandlerContext<Parameters<typeof create.handler>[0]>({
            ...context(role),
            body: v.parse(create.config.body, {
              mimeType: MARKDOWN_MIME_TYPE,
              size: bytes.byteLength,
              sha256Hex: sha256Hex(bytes),
            }),
          });
        await verify({
          read: readLibrary,
          before: library,
          refused: input("intern"),
          refusal: {
            code: 403,
            response: { code: "forbidden", message: "Forbidden" },
          },
          retry: input("owner"),
          uploadSlot: {
            bytes,
            contentType: MARKDOWN_MIME_TYPE,
            readStored: (uploadId) =>
              store.objects.get(
                `${envBase.S3_BUCKET}/${libraryImportUploadKey({
                  organizationId: rls.ids.orgA,
                  uploadId: toSafeId<"libraryImportUpload">(uploadId),
                })}`,
              )?.bytes,
          },
          after: { ...library, objects: library.objects + 1 },
        });
      },
    );
  },
);
