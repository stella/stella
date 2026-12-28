import {
  SHAREPOINT_FILE_LINK_MODE,
  SHAREPOINT_LINK_KEEPER,
  SHAREPOINT_REFUSAL_CODE,
} from "@stll/api-contract/sharepoint";

import updateSharepointLink from "@/api/handlers/sharepoint/links/update";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import {
  withSharepointDocumentWorkflow,
  WORKFLOW_DOCUMENT,
} from "@/api/tests/helpers/sharepoint-document-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  updateSharepointLink,
  "keeping a document up to date makes the member its keeper once, and a document without a link changes nothing",
  async (verify, databaseUrl) => {
    await withSharepointDocumentWorkflow(
      databaseUrl,
      async ({
        workspaceId,
        target,
        sibling,
        event,
        linkDocument,
        linkRow,
        linkView,
        requestTo,
        read,
        before,
      }) => {
        const snapshot = {
          document: target,
          file: { itemId: "01LEASE", ...WORKFLOW_DOCUMENT },
          mode: SHAREPOINT_FILE_LINK_MODE.snapshot,
          syncedVersionId: target.currentVersionId,
        };
        const synced = { ...snapshot, mode: SHAREPOINT_FILE_LINK_MODE.synced };
        await linkDocument(snapshot);
        const initial = {
          ...before,
          links: new Set([linkRow(snapshot)]),
          folder: {
            ...before.folder,
            files: new Map([
              [
                snapshot.file.name,
                { itemId: snapshot.file.itemId, text: snapshot.file.text },
              ],
            ]),
          },
        };
        const keepUpToDate = ({ id }: Pick<typeof target, "id">) =>
          createTestHandlerContext<
            Parameters<typeof updateSharepointLink.handler>[0]
          >({
            ...requestTo(
              "PATCH",
              "/v1/sharepoint/links/:workspaceId/:entityId",
            ),
            params: { workspaceId, entityId: id },
            body: {
              mode: SHAREPOINT_FILE_LINK_MODE.synced,
              keptBy: SHAREPOINT_LINK_KEEPER.current,
            },
          });
        await verify({
          read,
          before: initial,
          refused: keepUpToDate(sibling),
          refusal: {
            code: 404,
            response: {
              code: SHAREPOINT_REFUSAL_CODE.notLinked,
              message: "The document is not linked to a SharePoint file",
              hint: "Import the file with sharepoint.imports.create to link it.",
            },
          },
          retry: () => keepUpToDate(target),
          replay: "same-success",
          success: { link: linkView(synced) },
          after: {
            ...initial,
            events: [event],
            links: new Set([linkRow(synced)]),
            operations: new Set(["sharepoint_link_mode_changed"]),
          },
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
