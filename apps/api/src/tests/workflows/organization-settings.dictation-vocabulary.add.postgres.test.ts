import * as v from "valibot";

import add from "@/api/handlers/organization-settings/dictation-vocabulary/add";
import { withDictationVocabularyWorkflow } from "@/api/tests/helpers/dictation-vocabulary-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  add,
  "only an owner or admin can add words and casing alone does not create a second spelling",
  async (verify, databaseUrl) => {
    await withDictationVocabularyWorkflow(
      databaseUrl,
      async ({ read, before, context, audit }) => {
        const input = (role: "member" | "owner") =>
          createTestHandlerContext<Parameters<typeof add.handler>[0]>({
            ...context("POST", role),
            body: v.parse(add.config.body, {
              terms: ["NOVÁK", "Novak", "Předžalobní výzva"],
            }),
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
          success: { added: 2, skipped: 1, total: 4 },
          after: {
            terms: new Set([
              ...before.terms,
              {
                organizationId: audit.organizationId,
                createdBy: audit.userId,
                term: "Novak",
                termKey: "novak",
              },
              {
                organizationId: audit.organizationId,
                createdBy: audit.userId,
                term: "Předžalobní výzva",
                termKey: "předžalobní výzva",
              },
            ]),
            events: [
              {
                ...audit,
                metadata: { field: "dictationVocabulary", added: 2 },
              },
            ],
          },
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
