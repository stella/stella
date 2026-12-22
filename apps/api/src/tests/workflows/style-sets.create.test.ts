import { setSystemTime } from "bun:test";
import * as v from "valibot";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import {
  createDocx,
  createEmptyDocument,
  createStellaStyleDocumentPreset,
} from "@stll/folio-core/server";

import create from "@/api/handlers/style-sets/create";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { LIBRARY_FORBIDDEN } from "@/api/tests/helpers/library-rls-actor";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";
import { withStyleSetCreation } from "@/api/tests/helpers/style-set-creation-workflow";

testRlsWriteWorkflow(
  create,
  "an imported document becomes one style set with its stored package",
  async (verify, fixture) => {
    const savedAt = new Date("2026-01-02T10:00:00Z");
    const source = await createDocx(
      createEmptyDocument({ preset: createStellaStyleDocumentPreset() }),
    );
    setSystemTime(savedAt);
    try {
      await withStyleSetCreation(
        fixture,
        async ({ context, creates }) => {
          const input = (role: "intern" | "owner") =>
            createTestHandlerContext<Parameters<typeof create.handler>[0]>({
              ...context({ role, method: "PUT", route: "/v1/style-sets" }),
              body: v.parse(create.config.body, {
                name: "House",
                styleSource: new File([source], "firm.docx", {
                  type: DOCX_MIME_TYPE,
                }),
              }),
            });
          await verify({
            ...creates("House"),
            refused: input("intern"),
            refusal: LIBRARY_FORBIDDEN,
            retry: input("owner"),
          });
        },
        savedAt,
      );
    } finally {
      setSystemTime();
    }
  },
);
