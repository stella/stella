import createResource from "@/api/handlers/skills/resources/create";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withSkillEditWorkflow } from "@/api/tests/helpers/skill-edit-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  createResource,
  "a new file is saved once under the id the answer names, after a request from an older version is refused",
  async (verify, databaseUrl) => {
    await withSkillEditWorkflow(
      databaseUrl,
      async ({
        context,
        skillId,
        start,
        next,
        conflict,
        readWithIds,
        beforeWithIds,
        saved,
        seededIds,
      }) => {
        const content = "Lhůta běží od doručení.\n";
        const file = {
          path: "references/ref-0002.md",
          content,
          sizeBytes: Buffer.byteLength(content),
        };
        const create = (base: Date) =>
          createTestHandlerContext<
            Parameters<typeof createResource.handler>[0]
          >({
            ...context,
            body: {
              path: file.path,
              content,
              expectedUpdatedAt: base.toISOString(),
            },
          });
        await verify({
          read: readWithIds,
          before: beforeWithIds,
          refused: create(new Date(start.getTime() - 1)),
          refusal: conflict,
          retry: create(start),
          seededIds,
          createdResponse: {
            idKey: "id",
            expected: (id) => ({ id, skillId, ...file, updatedAt: next }),
          },
          created: (id) => ({
            ...saved({
              action: AUDIT_ACTION.CREATE,
              added: [file],
              changes: {
                resource: {
                  old: null,
                  new: { path: file.path, sizeBytes: file.sizeBytes },
                },
              },
            }),
            ids: [...seededIds, id],
          }),
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
