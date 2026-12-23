import * as v from "valibot";

import { SKILL_RESOURCE_REFUSAL_CODE } from "@stll/api-contract";
import { PLAIN_TEXT_MIME_TYPE } from "@stll/api-contract/mime-types";

import uploadResource from "@/api/handlers/skills/resources/upload";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withSkillEditWorkflow } from "@/api/tests/helpers/skill-edit-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  uploadResource,
  "an upload never replaces the file that holds its path, and lands beside it under another name",
  async (verify, databaseUrl) => {
    await withSkillEditWorkflow(
      databaseUrl,
      async ({
        context,
        skillId,
        target,
        copy,
        readWithIds,
        beforeWithIds,
        saved,
        seededIds,
      }) => {
        const content = "Zkontroluj doručenku.\n";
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
            body: v.parse(uploadResource.config.body, {
              expectedCopyVersion: copy.first,
              file: new File([content], "notes.md", {
                type: PLAIN_TEXT_MIME_TYPE,
              }),
              path,
            }),
          });
        await verify({
          read: readWithIds,
          before: beforeWithIds,
          refused: upload(target.path),
          refusal: {
            code: 409,
            response: {
              code: SKILL_RESOURCE_REFUSAL_CODE.pathTaken,
              message: "File already exists",
            },
          },
          retry: upload(file.path),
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
