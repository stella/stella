import { deepStrictEqual, ok } from "node:assert";

import blank from "@/api/handlers/entities/blank-document/create";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { withAuthoredDocument } from "@/api/tests/helpers/authored-document-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import {
  initialHeader,
  nextHeader,
} from "@/api/tests/helpers/letterhead-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  blank,
  "new blank documents follow the current letterhead and saved documents keep the original",
  async (verify, databaseUrl) => {
    await withAuthoredDocument(
      databaseUrl,
      async ({
        context,
        workspaceId,
        read,
        readStoredFieldId,
        seededIds,
        replace,
      }) => {
        const request = (body: {
          name: string;
          parentId?: SafeId<"entity">;
          applyLetterhead?: boolean;
        }) => {
          const base = context(
            new Request(
              `https://example.test/v1/entities/${workspaceId}/blank-document`,
              { method: "PUT" },
            ),
            "/v1/entities/:workspaceId/blank-document",
          );
          const session = {
            ...base.session,
            grantedScopes: ["stella:documents_write"],
          };
          return createTestHandlerContext<Parameters<typeof blank.handler>[0]>({
            ...base,
            session,
            body,
          });
        };
        const name = "Original notice";
        const fileName = `${name}.docx`;
        await verify({
          read,
          before: [],
          seededIds,
          refused: request({ name, parentId: createSafeId<"entity">() }),
          refusal: {
            code: 422,
            response: { message: "Parent entity not found in this workspace" },
          },
          retry: request({ name }),
          createdResponse: {
            idKey: "entityId",
            expected: (entityId) => ({ entityId, fileName }),
            readStoredFieldId,
          },
          created: (entityId) => [
            { entityId, storedName: fileName, headers: [initialHeader] },
          ],
        });
        const [original] = await read();
        ok(original);
        await replace();
        const plain = await blank.handler(
          request({ name: "Plain notice", applyLetterhead: false }),
        );
        ok("fieldId" in plain);
        const branded = await blank.handler(request({ name: "New notice" }));
        ok("fieldId" in branded);
        deepStrictEqual(
          new Set(await read()),
          new Set([
            original,
            {
              entityId: plain.entityId,
              storedName: "Plain notice.docx",
              headers: [],
            },
            {
              entityId: branded.entityId,
              storedName: "New notice.docx",
              headers: [nextHeader],
            },
          ]),
        );
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
