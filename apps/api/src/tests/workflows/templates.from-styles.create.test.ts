import * as v from "valibot";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import {
  createDocx,
  createEmptyDocument,
  createStellaStyleDocumentPreset,
} from "@stll/folio-core/server";

import create from "@/api/handlers/templates/from-styles/create";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { LIBRARY_FORBIDDEN } from "@/api/tests/helpers/library-rls-actor";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";
import { withTemplateCreation } from "@/api/tests/helpers/template-creation-workflow";

testRlsWriteWorkflow(
  create,
  "a template takes the styles of an uploaded document and none of its fields",
  async (verify, fixture) => {
    const source = await createDocx(
      createEmptyDocument({
        initialText: "Between {{party}} and the firm",
        preset: createStellaStyleDocumentPreset(),
      }),
    );
    await withTemplateCreation(fixture, async ({ context, read, creates }) => {
      const input = (role: "intern" | "owner") =>
        createTestHandlerContext<Parameters<typeof create.handler>[0]>({
          ...context({
            role,
            method: "PUT",
            route: "/v1/templates/from-styles",
          }),
          body: v.parse(create.config.body, {
            name: "Lease",
            styleSource: new File([source], "firm.docx", {
              type: DOCX_MIME_TYPE,
            }),
          }),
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
        retry: input("owner"),
      });
    });
  },
);
