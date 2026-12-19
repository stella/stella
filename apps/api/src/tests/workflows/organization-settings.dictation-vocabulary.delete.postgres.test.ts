import * as v from "valibot";

import remove from "@/api/handlers/organization-settings/dictation-vocabulary/delete";
import { withDictationVocabularyWorkflow } from "@/api/tests/helpers/dictation-vocabulary-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  remove,
  "deleting vocabulary preserves a neighboring term and the same word in a second organization",
  async (verify, databaseUrl) => {
    await withDictationVocabularyWorkflow(
      databaseUrl,
      async ({
        read,
        before,
        context,
        audit,
        selectedId,
        foreignId,
        sibling,
        foreign,
      }) => {
        const input = (role: "member" | "owner") =>
          createTestHandlerContext<Parameters<typeof remove.handler>[0]>({
            ...context("DELETE", role),
            body: v.parse(remove.config.body, { ids: [selectedId, foreignId] }),
          });
        await verify({
          read,
          before,
          refused: input("member"),
          refusal: {
            code: 403,
            response: { code: "forbidden", message: "Forbidden" },
          },
          retry: input("owner"),
          success: { deleted: 1, total: 1 },
          after: {
            terms: new Set([sibling, foreign]),
            events: [
              {
                ...audit,
                metadata: { field: "dictationVocabulary", deleted: 1 },
              },
            ],
          },
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
