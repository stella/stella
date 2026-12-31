import * as v from "valibot";

import update from "@/api/handlers/style-sets/from-editor/update";
import {
  createStellaStyleEditorPreset,
  createStyleSetEditorBuffer,
} from "@/api/lib/style-set-editor";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testRefusesStaleWrite } from "@/api/tests/helpers/stale-write-proof";
import { withStoredStyleSet } from "@/api/tests/helpers/style-set-stale-write";

testRefusesStaleWrite(
  update,
  "style settings saved over ones someone else saved meanwhile",
  async (verify, databaseUrl) => {
    const { preset, settings } = createStellaStyleEditorPreset();
    const original = await createStyleSetEditorBuffer(
      preset,
      "Contract",
      settings,
    );
    await withStoredStyleSet(
      databaseUrl,
      new Uint8Array(original),
      async ({ id, context, read, countWrites, open, finishCleanup }) => {
        await verify({
          read,
          countWrites,
          open,
          write: async (name, expectedUpdatedAt) => {
            const answer = await update.handler(
              createTestHandlerContext<Parameters<typeof update.handler>[0]>({
                ...context(
                  new Request(
                    `https://example.test/v1/style-sets/${id}/editor`,
                    {
                      method: "POST",
                    },
                  ),
                  "/v1/style-sets/:styleSetId/editor",
                ),
                params: { styleSetId: id },
                body: v.parse(update.config.body, {
                  name,
                  expectedUpdatedAt,
                  settings,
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
