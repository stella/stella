import { panic } from "better-result";
import { deepStrictEqual } from "node:assert";

import {
  SHAREPOINT_FILE_LINK_MODE,
  SHAREPOINT_REFUSAL_CODE,
  SHAREPOINT_WRITE_RUN_KIND,
  SHAREPOINT_WRITE_RUN_OUTCOME,
  SHAREPOINT_WRITE_RUN_STATUS,
  type SharepointWriteRunOutcome,
} from "@stll/api-contract/sharepoint";

import {
  SHAREPOINT_PUSH_ATTEMPT_KIND,
  SHAREPOINT_PUSH_ATTEMPT_STATUS,
} from "@/api/db/schema";
import pushSharepointLink from "@/api/handlers/sharepoint/links/push";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import {
  withSharepointDocumentWorkflow,
  WORKFLOW_DOCUMENT,
} from "@/api/tests/helpers/sharepoint-document-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  pushSharepointLink,
  "pushing a document writes its current version to its SharePoint file once, and a snapshot is never written back",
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
        queuedRun,
        carryOut,
        requestTo,
        read,
        before,
      }) => {
        const imported =
          [...before.versions].find(
            (version) =>
              version.entityId === target.id && version.versionNumber === 1,
          ) ?? panic("Expected the imported version");
        const behind = {
          document: target,
          file: {
            itemId: "01LEASE",
            name: WORKFLOW_DOCUMENT.name,
            text: "The tenant pays the rent on the fifth of the month.",
          },
          mode: SHAREPOINT_FILE_LINK_MODE.synced,
          syncedVersionId: imported.id,
        };
        const snapshot = {
          document: sibling,
          file: { itemId: "01ANNEX", name: "Annex.txt", text: "Floor plan" },
          mode: SHAREPOINT_FILE_LINK_MODE.snapshot,
          syncedVersionId: sibling.currentVersionId,
        };
        await linkDocument(behind);
        await linkDocument(snapshot);
        const annex = {
          itemId: snapshot.file.itemId,
          text: snapshot.file.text,
        };
        const initial = {
          ...before,
          links: new Set([linkRow(behind), linkRow(snapshot)]),
          folder: {
            ...before.folder,
            files: new Map([
              [
                behind.file.name,
                { itemId: behind.file.itemId, text: behind.file.text },
              ],
              [snapshot.file.name, annex],
            ]),
          },
        };
        const pushed = {
          ...behind,
          file: { ...behind.file, text: WORKFLOW_DOCUMENT.text },
          syncedVersionId: target.currentVersionId,
        };
        // The Graph double tags a file by the write that stored it.
        const eTag = '"{01LEASE},write-1"';
        const push = ({
          id,
          currentVersionId,
        }: Pick<typeof target, "id" | "currentVersionId">) =>
          createTestHandlerContext<
            Parameters<typeof pushSharepointLink.handler>[0]
          >({
            ...requestTo(
              "POST",
              "/v1/sharepoint/links/:workspaceId/:entityId/push",
            ),
            params: { workspaceId, entityId: id },
            body: { versionId: currentVersionId },
          });
        const after = {
          ...initial,
          events: [event],
          links: new Set([
            { ...linkRow(pushed), remoteEtag: eTag },
            linkRow(snapshot),
          ]),
          saves: [
            {
              kind: SHAREPOINT_PUSH_ATTEMPT_KIND.update,
              status: SHAREPOINT_PUSH_ATTEMPT_STATUS.committed,
              entityVersionId: target.currentVersionId,
              fileName: null,
              pushedEtag: eTag,
            },
          ],
          operations: new Set(["sharepoint_file_pushed"]),
          folder: {
            files: new Map([
              [
                pushed.file.name,
                { itemId: pushed.file.itemId, text: pushed.file.text },
              ],
              [snapshot.file.name, annex],
            ]),
            writes: 1,
            openUploads: 0,
          },
        };
        await verify({
          read,
          before: initial,
          refused: push(sibling),
          refusal: {
            code: 409,
            response: {
              code: SHAREPOINT_REFUSAL_CODE.notSynced,
              message:
                "Only a document kept up to date with its SharePoint file is written back to it",
              hint: "Keep the document up to date with sharepoint.links.update (mode synced), then push it.",
            },
          },
          retry: () => push(target),
          replay: "stored-response",
          seededIds: [],
          createdResponse: {
            idKey: "id",
            idIn: "run",
            expected: (id) => ({
              run: { id, status: SHAREPOINT_WRITE_RUN_STATUS.queued },
            }),
          },
          // The request only starts the write: neither side has changed yet.
          created: (id) => ({
            ...initial,
            runs: [queuedRun(id, SHAREPOINT_WRITE_RUN_KIND.update)],
          }),
        });
        const completed = (id: string, outcome: SharepointWriteRunOutcome) => ({
          ...queuedRun(id, SHAREPOINT_WRITE_RUN_KIND.update),
          status: SHAREPOINT_WRITE_RUN_STATUS.completed,
          outcome,
        });
        const first = (await read()).runs.at(0) ?? panic("No write started");
        await carryOut(first.id);
        const firstEnded = completed(
          first.id,
          SHAREPOINT_WRITE_RUN_OUTCOME.pushed,
        );
        deepStrictEqual(await read(), { ...after, runs: [firstEnded] });
        // The file holds the version already: a repeat writes nothing.
        await pushSharepointLink.handler(push(target));
        const second = (await read()).runs.at(1) ?? panic("No second write");
        await carryOut(second.id);
        deepStrictEqual(await read(), {
          ...after,
          runs: [
            firstEnded,
            completed(second.id, SHAREPOINT_WRITE_RUN_OUTCOME.inSync),
          ],
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
