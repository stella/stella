import * as v from "valibot";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import {
  createDocx,
  createEmptyDocument,
  createStellaStyleDocumentPreset,
} from "@stll/folio-core/server";

import replace from "@/api/handlers/style-sets/replace";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testRefusesStaleWrite } from "@/api/tests/helpers/stale-write-proof";
import { withStoredStyleSet } from "@/api/tests/helpers/style-set-stale-write";

testRefusesStaleWrite(
  replace,
  "a style package replaced over one someone else replaced meanwhile",
  async (verify, databaseUrl) => {
    const packageOf = async (initialText: string) =>
      await createDocx(
        createEmptyDocument({
          initialText,
          preset: createStellaStyleDocumentPreset(),
        }),
      );
    await withStoredStyleSet(
      databaseUrl,
      new Uint8Array(await packageOf("Original")),
      async ({ id, context, read, countWrites, open, finishCleanup }) => {
        await verify({
          read,
          countWrites,
          open,
          write: async (text, expectedUpdatedAt) => {
            const answer = await replace.handler(
              createTestHandlerContext<Parameters<typeof replace.handler>[0]>({
                ...context(
                  new Request(
                    `https://example.test/v1/style-sets/${id}/source`,
                    {
                      method: "POST",
                    },
                  ),
                  "/v1/style-sets/:styleSetId/source",
                ),
                params: { styleSetId: id },
                body: v.parse(replace.config.body, {
                  expectedUpdatedAt,
                  styleSource: new File(
                    [await packageOf(text)],
                    "Agreement.docx",
                    {
                      type: DOCX_MIME_TYPE,
                    },
                  ),
                }),
              }),
            );
            await finishCleanup();
            return answer;
          },
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
