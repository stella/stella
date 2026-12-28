import * as v from "valibot";

import create from "@/api/handlers/templates/blank/create";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { LIBRARY_FORBIDDEN } from "@/api/tests/helpers/library-rls-actor";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";
import { withTemplateCreation } from "@/api/tests/helpers/template-creation-workflow";

testRlsWriteWorkflow(
  create,
  "a blank template stores the built-in style with no fields, once even when it is sent twice",
  async (verify, fixture) => {
    await withTemplateCreation(fixture, async ({ context, read, creates }) => {
      const input = (role: "intern" | "owner") =>
        createTestHandlerContext<Parameters<typeof create.handler>[0]>({
          ...context({ role, method: "PUT", route: "/v1/templates/blank" }),
          body: v.parse(create.config.body, { name: "Lease" }),
        });
      await verify({
        ...creates({
          name: "Lease",
          fileName: "Lease.docx",
          fieldCount: 0,
        }),
        read,
        refused: input("intern"),
        refusal: LIBRARY_FORBIDDEN,
        retry: () => input("owner"),
        replay: "stored-response",
      });
    });
  },
);
