import { deepStrictEqual } from "node:assert";

import { SHAREPOINT_REFUSAL_CODE } from "@stll/api-contract/sharepoint";

import deleteSharepointLink from "@/api/handlers/sharepoint/links/delete";
import { unwrapStatus } from "@/api/http/status";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withSharepointUnlinkWorkflow } from "@/api/tests/helpers/sharepoint-unlink-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  deleteSharepointLink,
  "unlinking stops one SharePoint sync and preserves the documents and their import history",
  async (verify, databaseUrl) => {
    await withSharepointUnlinkWorkflow(
      databaseUrl,
      async ({
        context,
        workspaceId,
        entityId,
        unlinkedId,
        before,
        read,
        after,
      }) => {
        const unlink = (id: typeof entityId) =>
          createTestHandlerContext<
            Parameters<typeof deleteSharepointLink.handler>[0]
          >({
            ...context(
              new Request(
                `https://example.test/v1/sharepoint/links/${workspaceId}/${id}`,
                { method: "DELETE" },
              ),
              "/v1/sharepoint/links/:workspaceId/:entityId",
            ),
            params: { workspaceId, entityId: id },
          });
        const refusal = {
          code: 404,
          response: {
            code: SHAREPOINT_REFUSAL_CODE.notLinked,
            message: "The document is not linked to a SharePoint file",
            hint: "Import the file with sharepoint.imports.create to link it.",
          },
        };
        await verify({
          read,
          before,
          refused: unlink(unlinkedId),
          refusal,
          retry: unlink(entityId),
          success: { entityId },
          after,
        });
        deepStrictEqual(
          unwrapStatus(await deleteSharepointLink.handler(unlink(entityId))),
          { code: refusal.code, value: refusal.response },
        );
        deepStrictEqual(await read(), after);
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
