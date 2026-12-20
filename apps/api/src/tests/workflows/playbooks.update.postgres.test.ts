import approve from "@/api/handlers/playbooks/approve";
import update from "@/api/handlers/playbooks/update";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withPlaybookEdit } from "@/api/tests/helpers/playbook-edit-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  update,
  "editing a published playbook preserves its snapshot and refuses an overlapping approval of the unread draft",
  async (verify, databaseUrl) => {
    await withPlaybookEdit(
      databaseUrl,
      async ({
        read,
        input,
        edit,
        before,
        edited,
        refusal,
        stale,
        expectedUpdatedAt,
        updatedAt,
      }) => {
        const save = (token: string, compete?: () => Promise<unknown>) =>
          createTestHandlerContext<Parameters<typeof update.handler>[0]>({
            ...input("PUT", compete),
            body: { ...edit, expectedUpdatedAt: token },
          });
        const publish = async () =>
          await approve.handler(
            createTestHandlerContext<Parameters<typeof approve.handler>[0]>({
              ...input("POST"),
              body: { expectedUpdatedAt },
            }),
          );
        await verify({
          read,
          before,
          refused: save(stale),
          refusal,
          retry: save(expectedUpdatedAt, publish),
          success: { updatedAt },
          after: edited,
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
