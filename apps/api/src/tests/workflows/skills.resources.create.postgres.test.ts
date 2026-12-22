import { SKILL_RESOURCE_REFUSAL_CODE } from "@stll/api-contract";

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
        copy,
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
        const create = (base: string) =>
          createTestHandlerContext<
            Parameters<typeof createResource.handler>[0]
          >({
            ...context,
            body: {
              path: file.path,
              content,
              expectedCopyVersion: base,
            },
          });
        await verify({
          read: readWithIds,
          before: beforeWithIds,
          refused: create(copy.unread),
          refusal: conflict,
          retry: create(copy.first),
          seededIds,
          createdResponse: {
            idKey: "id",
            expected: (id) => ({
              id,
              skillId,
              ...file,
              copyVersion: copy.edited,
            }),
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

testPostgresWriteWorkflow(
  createResource,
  "a path a package import would drop is refused, and the same file saves once under a path an export keeps",
  async (verify, databaseUrl) => {
    await withSkillEditWorkflow(
      databaseUrl,
      async ({
        context,
        skillId,
        copy,
        readWithIds,
        beforeWithIds,
        saved,
        seededIds,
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
            body: { path, content, expectedCopyVersion: copy.first },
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
          read: readWithIds,
          before: beforeWithIds,
          refused: create("__MACOSX/ref-0002.md"),
          refusal: {
            code: 400,
            response: {
              code: SKILL_RESOURCE_REFUSAL_CODE.pathInvalid,
              message: "Invalid resource path",
            },
          },
          retry: create(file.path),
          seededIds,
          created: (id) => ({ ...after, ids: [...seededIds, id] }),
          createdResponse: {
            idKey: "id",
            expected: (id) => ({
              id,
              skillId,
              ...file,
              copyVersion: copy.edited,
            }),
          },
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
