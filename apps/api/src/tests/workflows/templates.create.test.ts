import * as v from "valibot";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { createDocx, createEmptyDocument } from "@stll/folio-core/server";

import create from "@/api/handlers/templates/create";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { LIBRARY_FORBIDDEN } from "@/api/tests/helpers/library-rls-actor";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";
import { withTemplateCreation } from "@/api/tests/helpers/template-creation-workflow";

testRlsWriteWorkflow(
  create,
  "an uploaded document becomes one template with the fields its markers declare",
  async (verify, fixture) => {
    const bytes = await createDocx(
      createEmptyDocument({ initialText: "Between {{party}} and the firm" }),
    );
    await withTemplateCreation(fixture, async ({ context, read, creates }) => {
      const input = (role: "intern" | "owner") =>
        createTestHandlerContext<Parameters<typeof create.handler>[0]>({
          ...context({ role, method: "PUT", route: "/v1/templates" }),
          body: v.parse(create.config.body, {
            name: "Lease",
            file: new File([bytes], "lease.docx", { type: DOCX_MIME_TYPE }),
          }),
        });
      await verify({
        ...creates({
          name: "Lease",
          fileName: "lease.docx",
          fieldCount: 1,
        }),
        read,
        refused: input("intern"),
        refusal: LIBRARY_FORBIDDEN,
        retry: input("owner"),
      });
    });
  },
);
