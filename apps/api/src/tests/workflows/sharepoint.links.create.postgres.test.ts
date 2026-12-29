import { panic } from "better-result";
import { and, eq } from "drizzle-orm";
import { deepStrictEqual } from "node:assert";

import {
  SHAREPOINT_FILE_LINK_MODE,
  SHAREPOINT_LINK_DESTINATION,
  SHAREPOINT_REFUSAL_CODE,
  SHAREPOINT_WRITE_REFUSAL,
  SHAREPOINT_WRITE_RUN_KIND,
  SHAREPOINT_WRITE_RUN_OUTCOME,
  SHAREPOINT_WRITE_RUN_STATUS,
} from "@stll/api-contract/sharepoint";

import {
  SHAREPOINT_PUSH_ATTEMPT_KIND,
  SHAREPOINT_PUSH_ATTEMPT_STATUS,
  sharepointPushAttempts as attempts,
} from "@/api/db/schema";
import createSharepointLink from "@/api/handlers/sharepoint/links/create";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import {
  SHAREPOINT_WORKFLOW_DRIVE_ID,
  SHAREPOINT_WORKFLOW_FOLDER_ID,
  withSharepointDocumentWorkflow,
  WORKFLOW_DOCUMENT,
} from "@/api/tests/helpers/sharepoint-document-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  createSharepointLink,
  "saving a document to SharePoint creates one file and one link, and a taken name changes neither side",
  async (verify, databaseUrl) => {
    await withSharepointDocumentWorkflow(
      databaseUrl,
      async ({
        workspaceId,
        scopedDb,
        target,
        event,
        putRemoteFile,
        linkRow,
        queuedRun,
        carryOut,
        requestTo,
        read,
        before,
      }) => {
        const neighbour = {
          itemId: "01NEIGHBOUR",
          name: WORKFLOW_DOCUMENT.name,
          text: "The landlord's own copy",
        };
        putRemoteFile(neighbour);
        const { files } = before.folder;
        const initial = {
          ...before,
          folder: {
            ...before.folder,
            files: new Map([
              ...files,
              [
                neighbour.name,
                { itemId: neighbour.itemId, text: neighbour.text },
              ],
            ]),
          },
        };
        // The Graph double numbers the files it creates and tags them by write.
        const saved = {
          itemId: "created-1",
          name: "Lease agreement (2).txt",
          text: WORKFLOW_DOCUMENT.text,
          eTag: '"{created-1},write-1"',
        };
        const linked = {
          document: target,
          file: saved,
          mode: SHAREPOINT_FILE_LINK_MODE.synced,
          syncedVersionId: target.currentVersionId,
        };
        const save = (fileName: string) =>
          createTestHandlerContext<
            Parameters<typeof createSharepointLink.handler>[0]
          >({
            ...requestTo("POST", "/v1/sharepoint/links/:workspaceId/:entityId"),
            params: { workspaceId, entityId: target.id },
            body: {
              destination: {
                type: SHAREPOINT_LINK_DESTINATION.folder,
                driveId: SHAREPOINT_WORKFLOW_DRIVE_ID,
                parentItemId: SHAREPOINT_WORKFLOW_FOLDER_ID,
              },
              fileName,
            },
          });
        const { create } = SHAREPOINT_WRITE_RUN_KIND;
        await verify({
          read,
          before: initial,
          refused: save("Lease agreement.pdf"),
          refusal: {
            code: 400,
            response: {
              code: SHAREPOINT_REFUSAL_CODE.invalidFileName,
              message: "The new name must keep the document's file extension",
              hint: "Keep the original file extension when naming the new file and retry sharepoint.links.create.",
            },
          },
          retry: () => save(neighbour.name),
          replay: "stored-response",
          seededIds: [],
          createdResponse: {
            idKey: "id",
            idIn: "run",
            expected: (id) => ({
              run: { id, status: SHAREPOINT_WRITE_RUN_STATUS.queued },
            }),
          },
          // The request only starts the save: neither side has changed yet.
          created: (id) => ({ ...initial, runs: [queuedRun(id, create)] }),
        });
        // The folder holds the name: the save ends refused and writes nothing.
        const taken = (await read()).runs.at(0) ?? panic("No save started");
        await carryOut(taken.id);
        const refusedRun = {
          ...queuedRun(taken.id, create),
          status: SHAREPOINT_WRITE_RUN_STATUS.refused,
          errorCode: SHAREPOINT_REFUSAL_CODE.nameTaken,
        };
        deepStrictEqual(await read(), { ...initial, runs: [refusedRun] });
        // Another name is saved, once.
        await createSharepointLink.handler(save(saved.name));
        const next = (await read()).runs.at(1) ?? panic("No second save");
        await carryOut(next.id);
        await carryOut(next.id);
        deepStrictEqual(await read(), {
          ...initial,
          events: [event, event],
          links: new Set([{ ...linkRow(linked), remoteEtag: saved.eTag }]),
          runs: [
            refusedRun,
            {
              ...queuedRun(next.id, create),
              status: SHAREPOINT_WRITE_RUN_STATUS.completed,
              outcome: SHAREPOINT_WRITE_RUN_OUTCOME.created,
            },
          ],
          saves: [
            {
              kind: SHAREPOINT_PUSH_ATTEMPT_KIND.create,
              status: SHAREPOINT_PUSH_ATTEMPT_STATUS.committed,
              entityVersionId: target.currentVersionId,
              fileName: saved.name,
              pushedEtag: saved.eTag,
            },
          ],
          operations: new Set([
            "sharepoint_file_created",
            "sharepoint_link_mode_changed",
          ]),
          folder: {
            files: new Map([
              ...initial.folder.files,
              [saved.name, { itemId: saved.itemId, text: saved.text }],
            ]),
            writes: 1,
            openUploads: 0,
          },
        });
        // The taken name stays on record as the one refused save.
        deepStrictEqual(
          await scopedDb(
            async (tx) =>
              await tx
                .select({
                  fileName: attempts.fileName,
                  errorCode: attempts.errorCode,
                })
                .from(attempts)
                .where(
                  and(
                    eq(attempts.workspaceId, workspaceId),
                    eq(attempts.status, SHAREPOINT_PUSH_ATTEMPT_STATUS.refused),
                  ),
                ),
          ),
          [
            {
              fileName: neighbour.name,
              errorCode: SHAREPOINT_WRITE_REFUSAL.nameTaken,
            },
          ],
        );
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
