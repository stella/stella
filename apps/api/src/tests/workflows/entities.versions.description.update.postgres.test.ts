import update from "@/api/handlers/entities/versions/description/update";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withVersionAnnotation } from "@/api/tests/helpers/version-annotation-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  update,
  "read-only descriptions refuse edits and a concurrent clear preserves the audit chain",
  async (verify, databaseUrl) => {
    await withVersionAnnotation(
      databaseUrl,
      async ({ locked, edit, read, before, after }) => {
        const first = "Ready for review";
        const second = null;
        const input = (target: typeof locked, description: string | null) =>
          createTestHandlerContext<Parameters<typeof update.handler>[0]>({
            ...target,
            body: { description },
          });
        await verify({
          read,
          before,
          refused: input(locked, first),
          refusal: { code: 409, response: { message: "Entity is read-only" } },
          retry: input(
            edit(async () => await update.handler(input(edit(), second))),
            first,
          ),
          success: { updated: true },
          after: after(first, second),
        });
      },
      "description",
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
