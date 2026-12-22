import { and, eq } from "drizzle-orm";

import { agentSkillResources } from "@/api/db/schema";
import createResource from "@/api/handlers/skills/resources/create";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withSkillEditWorkflow } from "@/api/tests/helpers/skill-edit-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  createResource,
  "a path a package import would drop is refused, and the same file saves once under a path an export keeps",
  async (verify, databaseUrl) => {
    await withSkillEditWorkflow(
      databaseUrl,
      async ({
        context,
        skillId,
        resourceId,
        start,
        next,
        read,
        before,
        saved,
      }) => {
        const content = "Důkaz č. 1\n";
        const file = {
          path: "references/ref-0002.md",
          content,
          sizeBytes: Buffer.byteLength(content),
        };
        const create = (path: string) =>
          createTestHandlerContext<
            Parameters<typeof createResource.handler>[0]
          >({
            ...context,
            body: { path, content, expectedUpdatedAt: start.toISOString() },
          });
        const after = saved({
          action: AUDIT_ACTION.CREATE,
          added: [file],
          changes: {
            resource: {
              old: null,
              new: { path: file.path, sizeBytes: file.sizeBytes },
            },
          },
        });
        await verify({
          read: async () => ({
            ...(await read()),
            created: await context.scopedDb((tx) =>
              tx
                .select({ id: agentSkillResources.id })
                .from(agentSkillResources)
                .where(
                  and(
                    eq(agentSkillResources.skillId, skillId),
                    eq(agentSkillResources.path, file.path),
                  ),
                ),
            ),
          }),
          before: { ...before, created: [] },
          refused: create("__MACOSX/ref-0002.md"),
          refusal: {
            code: 400,
            response: { message: "Invalid resource path" },
          },
          retry: create(file.path),
          seededIds: [resourceId],
          created: (id) => ({ ...after, created: [{ id }] }),
          createdResponse: {
            idKey: "id",
            expected: (id) => ({ id, skillId, ...file, updatedAt: next }),
          },
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
