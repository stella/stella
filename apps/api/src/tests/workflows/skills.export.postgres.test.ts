import { SKILL_NOT_PUBLISHED_CODE } from "@stll/api-contract";
import { ZipArchive } from "@stll/docx-core/zip";
import { SKILL_PACKAGE_FILE_TYPES } from "@stll/skills/package";

import exportSkill from "@/api/handlers/skills/export";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withSkillEditWorkflow } from "@/api/tests/helpers/skill-edit-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  exportSkill,
  "a skill never published exports only as its draft, once, with every file in the package",
  async (verify, databaseUrl) => {
    await withSkillEditWorkflow(
      databaseUrl,
      async ({
        context,
        organizationId,
        skillId,
        target,
        sibling,
        read,
        before,
      }) => {
        const userId = context.user.id;
        const slug = "export-scaling";
        const input = (state: "draft" | "published") =>
          createTestHandlerContext<Parameters<typeof exportSkill.handler>[0]>({
            ...context,
            query: { format: "skill", includeText: false, state },
            request: new Request(
              `https://example.test/v1/skills/${skillId}/export`,
              { method: "POST" },
            ),
            route: "/v1/skills/:skillId/export",
          });
        const store = startFakeS3();
        try {
          await verify({
            read: async () => ({
              ...(await read()),
              files: store.objects.size,
            }),
            before: { ...before, files: 0 },
            refused: input("published"),
            refusal: {
              code: 404,
              response: {
                code: SKILL_NOT_PUBLISHED_CODE,
                message: "This skill has no published version yet.",
                hint: "Read it with state=draft, or publish it first.",
              },
            },
            retry: input("draft"),
            delivery: {
              readContents: async (bytes) => {
                const entries = (await ZipArchive.read(bytes)).entries();
                const texts = await Promise.all(
                  ["SKILL.md", target.path, sibling.path].map(
                    async (path) =>
                      await entries
                        .find((entry) => entry.path === `${slug}/${path}`)
                        ?.text(),
                  ),
                );
                const [instructions, ...references] = texts;
                return {
                  instructions: instructions?.includes(before.body),
                  references,
                };
              },
              expectedContents: {
                instructions: true,
                references: [target.content, sibling.content],
              },
              metadata: {
                userId,
                rights: {
                  permissions: { chat: ["create"] },
                  featureId: null,
                  scopes: ["stella:skills"],
                },
                organizationId,
                fileName: `${slug}.skill`,
                contentType: SKILL_PACKAGE_FILE_TYPES.skill.mediaType,
                source: {
                  type: "stored",
                  workspaceId: null,
                  keyspace: "exports",
                  keyPrefix: `exports/${organizationId}/skills/${skillId}/`,
                  requiredWorkspaceIds: [],
                },
              },
              besideDownload: {
                format: "skill",
                publication: "unpublished",
                state: "draft",
              },
            },
            after: {
              ...before,
              files: 1,
              events: [
                {
                  userId,
                  action: AUDIT_ACTION.DOWNLOAD,
                  resourceId: skillId,
                  changes: null,
                },
              ],
            },
          });
        } finally {
          store.stop();
        }
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
