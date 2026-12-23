import * as v from "valibot";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import create from "@/api/handlers/library/imports/previews/create";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withLibraryImportPreview } from "@/api/tests/helpers/library-import-previews";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";

testRlsWriteWorkflow(
  create,
  "a refused preview never opens the file and an owner's leaves the library as it was",
  async (verify, rls) => {
    await withLibraryImportPreview(
      rls,
      async ({ context, file, library, preview, readLibrary }) => {
        const opened: string[] = [];
        // The preview stores nothing: reading the file is all it does to it.
        class ObservedFile extends File {
          override async arrayBuffer() {
            opened.push(this.name);
            return await super.arrayBuffer();
          }
        }
        const input = (role: "intern" | "owner") =>
          createTestHandlerContext<Parameters<typeof create.handler>[0]>({
            ...context(role),
            body: v.parse(create.config.body, {
              files: new ObservedFile([file.bytes], file.name, {
                type: DOCX_MIME_TYPE,
              }),
            }),
          });
        await verify({
          read: async () => ({ ...(await readLibrary()), opened: [...opened] }),
          before: { ...library, opened: [] },
          refused: input("intern"),
          refusal: {
            code: 403,
            response: { code: "forbidden", message: "Forbidden" },
          },
          retry: input("owner"),
          success: preview,
          after: { ...library, opened: [file.name] },
        });
      },
    );
  },
);
