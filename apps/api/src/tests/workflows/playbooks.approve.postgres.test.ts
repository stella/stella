import approve from "@/api/handlers/playbooks/approve";
import update from "@/api/handlers/playbooks/update";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withPlaybookEdit } from "@/api/tests/helpers/playbook-edit-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  approve,
  "reapproval appends exactly one immutable snapshot and refuses an overlapping edit using the earlier revision",
  async (verify, databaseUrl) => {
    await withPlaybookEdit(
      databaseUrl,
      async ({
        read,
        input,
        edit,
        before,
        approved,
        refusal,
        stale,
        expectedUpdatedAt,
        updatedAt,
      }) => {
        const publish = (token: string, compete?: () => Promise<unknown>) =>
          createTestHandlerContext<Parameters<typeof approve.handler>[0]>({
            ...input("POST", compete),
            body: { expectedUpdatedAt: token },
          });
        const save = async () =>
          await update.handler(
            createTestHandlerContext<Parameters<typeof update.handler>[0]>({
              ...input("PUT"),
              body: edit,
            }),
          );
        await verify({
          read,
          before,
          refused: publish(stale),
          refusal,
          retry: publish(expectedUpdatedAt, save),
          success: {
            status: "approved",
            approvedAt: expectedUpdatedAt,
            version: 2,
            updatedAt,
          },
          after: approved,
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
