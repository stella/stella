import * as v from "valibot";

import create from "@/api/handlers/library/imports/uploads/previews/create";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withLibraryImportPreview } from "@/api/tests/helpers/library-import-previews";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";

testRlsWriteWorkflow(
  create,
  "an owner's preview reads the upload once and leaves the library as it was",
  async (verify, rls) => {
    await withLibraryImportPreview(
      rls,
      async ({
        context,
        library,
        preview,
        readLibrary,
        store,
        upload,
        uploadKey,
      }) => {
        const input = (role: "intern" | "owner") =>
          createTestHandlerContext<Parameters<typeof create.handler>[0]>({
            ...context(role),
            body: v.parse(create.config.body, { uploads: [upload()] }),
          });
        await verify({
          read: async () => ({
            ...(await readLibrary()),
            requests: store.requests.map(({ method, key }) => ({
              method,
              key,
            })),
          }),
          before: { ...library, requests: [] },
          refused: input("intern"),
          refusal: {
            code: 403,
            response: { code: "forbidden", message: "Forbidden" },
          },
          retry: input("owner"),
          success: preview,
          after: {
            ...library,
            requests: [
              { method: "HEAD", key: uploadKey },
              { method: "GET", key: uploadKey },
            ],
          },
        });
      },
    );
  },
);
