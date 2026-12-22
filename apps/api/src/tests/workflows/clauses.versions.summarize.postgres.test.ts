import { eq } from "drizzle-orm";

import { clauses, clauseVersions } from "@/api/db/schema";
import summarize from "@/api/handlers/clauses/versions/summarize";
import { createSafeId } from "@/api/lib/branded-types";
import { withClauseWorkflow } from "@/api/tests/helpers/clause-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withSummaryModel } from "@/api/tests/helpers/template-summary-model";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  summarize,
  "after a missing version, a summary compares the linked wording with the published one",
  async (verify, databaseUrl) => {
    await withClauseWorkflow(
      databaseUrl,
      async ({ context, db, organizationId, target, link }) => {
        await db.insert(clauseVersions).values({
          id: createSafeId<"clauseVersion">(),
          organizationId,
          clauseId: target.id,
          version: 2,
          body: [{ text: "Three years." }],
        });
        // The working text is not published, so it is not what is compared.
        await db
          .update(clauses)
          .set({ currentVersion: 2, body: [{ text: "Four years." }] })
          .where(eq(clauses.id, target.id));
        const request = (versionId: typeof link.clauseVersionId) =>
          createTestHandlerContext<Parameters<typeof summarize.handler>[0]>({
            ...context(
              "owner",
              new Request(
                `https://example.test/v1/clauses/${target.id}/versions/${versionId}/summarize`,
                { method: "POST" },
              ),
            ),
            params: { clauseId: target.id, versionId },
          });
        const summary = "The term increases from one year to three.";
        await withSummaryModel(summary, async (prompts) => {
          await verify({
            read: async () =>
              prompts.map((prompt) => ({
                removed: prompt.includes("- One year."),
                added: prompt.includes("+ Three years."),
                unpublished: prompt.includes("Four years."),
              })),
            before: [],
            refused: request(createSafeId<"clauseVersion">()),
            refusal: {
              code: 404,
              response: { code: "not_found", message: "Version not found" },
            },
            retry: request(link.clauseVersionId),
            success: { summary, ranOn: { target: "cloud" } },
            after: [{ removed: true, added: true, unpublished: false }],
          });
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
