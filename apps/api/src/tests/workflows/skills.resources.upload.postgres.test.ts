import { and, eq } from "drizzle-orm";

import { SKILL_RESOURCE_REFUSAL_CODE } from "@stll/api-contract";

import { agentSkillResources } from "@/api/db/schema";
import uploadResource from "@/api/handlers/skills/resources/upload";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withSkillEditWorkflow } from "@/api/tests/helpers/skill-edit-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  uploadResource,
  "an upload to a path a package import would drop is refused, and the same text file saves once beside its neighbors",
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
        const upload = (path: string) =>
          createTestHandlerContext<
            Parameters<typeof uploadResource.handler>[0]
          >({
            ...context,
            body: {
              path,
              expectedUpdatedAt: start.toISOString(),
              file: new File([content], "ref-0002.md", {
                type: "text/markdown",
              }),
            },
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
          refused: upload("references/._ref-0002.md"),
          refusal: {
            code: 400,
            response: {
              code: SKILL_RESOURCE_REFUSAL_CODE.pathInvalid,
              message: "Invalid resource path",
            },
          },
          retry: upload(file.path),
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
