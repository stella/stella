import { panic } from "better-result";
import { deepStrictEqual } from "node:assert";

import {
  SHAREPOINT_FILE_LINK_MODE,
  SHAREPOINT_REFUSAL_CODE,
} from "@stll/api-contract/sharepoint";

import importSharepointFiles from "@/api/handlers/sharepoint/imports/create";
import { unwrapStatus } from "@/api/http/status";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import {
  SHAREPOINT_WORKFLOW_DRIVE_ID,
  withSharepointDocumentWorkflow,
} from "@/api/tests/helpers/sharepoint-document-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  importSharepointFiles,
  "importing a SharePoint file creates one linked document with its text, and a file Graph holds back creates none",
  async (verify, databaseUrl) => {
    await withSharepointDocumentWorkflow(
      databaseUrl,
      async ({
        userId,
        graph,
        target,
        putRemoteFile,
        linkRow,
        requestTo,
        read,
        before,
      }) => {
        const annex = {
          itemId: "01ANNEX",
          name: "Annex.txt",
          text: "Floor plan with a cellar",
        };
        const busy = { itemId: "01BUSY", name: "Busy.txt", text: "Not yet" };
        putRemoteFile(annex);
        putRemoteFile(busy);
        graph.refuseItem(SHAREPOINT_WORKFLOW_DRIVE_ID, busy.itemId, {
          status: 429,
          retryAfter: "120",
        });
        const initial = {
          ...before,
          folder: {
            ...before.folder,
            files: new Map(
              [annex, busy].map(({ name, itemId, text }) => [
                name,
                { itemId, text },
              ]),
            ),
          },
        };
        // The answer names the document, not its version: name that one here.
        const seeded = new Set<string>(
          [...before.versions].map(({ id }) => id),
        );
        const importedVersion = "the imported version";
        const nameVersion = <T extends string | null>(id: T) =>
          id === null || seeded.has(id) ? id : importedVersion;
        const readImported = async () => {
          const { entities, versions, files, links, ...state } = await read();
          return {
            ...state,
            entities: new Set(
              [...entities].map((entity) => ({
                ...entity,
                currentVersionId: nameVersion(entity.currentVersionId),
              })),
            ),
            versions: new Set(
              [...versions].map((version) => ({
                ...version,
                id: nameVersion(version.id),
              })),
            ),
            files: new Set(
              [...files].map((file) => ({
                ...file,
                entityVersionId: nameVersion(file.entityVersionId),
              })),
            ),
            links: new Set(
              [...links].map((link) => ({
                ...link,
                syncedVersionId: nameVersion(link.syncedVersionId),
              })),
            ),
          };
        };
        const importFile = (itemId: string) =>
          createTestHandlerContext<
            Parameters<typeof importSharepointFiles.handler>[0]
          >({
            ...requestTo("POST", "/v1/sharepoint/imports/:workspaceId"),
            body: {
              items: [{ driveId: SHAREPOINT_WORKFLOW_DRIVE_ID, itemId }],
              mode: SHAREPOINT_FILE_LINK_MODE.snapshot,
            },
          });
        await verify({
          read: readImported,
          before: initial,
          refused: importFile(busy.itemId),
          refusal: {
            code: 429,
            response: {
              code: SHAREPOINT_REFUSAL_CODE.throttled,
              message: "Microsoft Graph is throttling requests",
              retryable: true,
              retryAfterMs: 120_000,
            },
          },
          retry: importFile(annex.itemId),
          createdResponse: {
            idIn: "results",
            idKey: "entityId",
            expected: (entityId) => ({
              results: [
                {
                  driveId: SHAREPOINT_WORKFLOW_DRIVE_ID,
                  itemId: annex.itemId,
                  status: "created",
                  entityId,
                  name: annex.name,
                  versionNumber: 1,
                },
              ],
            }),
          },
          seededIds: [...before.entities].map(({ id }) => id),
          created: (entityId) => ({
            ...initial,
            entities: new Set([
              ...initial.entities,
              {
                id: entityId,
                currentVersionId: importedVersion,
                kind: "document",
                readOnly: false,
              },
            ]),
            versions: new Set([
              ...initial.versions,
              { id: importedVersion, entityId, versionNumber: 1 },
            ]),
            files: new Set([
              ...initial.files,
              {
                entityVersionId: importedVersion,
                name: annex.name,
                text: annex.text,
              },
            ]),
            links: new Set([
              {
                ...linkRow({
                  document: target,
                  file: annex,
                  mode: SHAREPOINT_FILE_LINK_MODE.snapshot,
                  syncedVersionId: target.currentVersionId,
                }),
                entityId,
                syncedVersionId: importedVersion,
              },
            ]),
            events: [
              {
                action: AUDIT_ACTION.CREATE,
                resourceId: entityId,
                userId,
              },
            ],
          }),
        });
        // The matter holds the file already: a repeat adds nothing.
        const saved = await read();
        const imported =
          [...saved.links].at(0) ?? panic("Expected the imported link");
        deepStrictEqual(
          unwrapStatus(
            await importSharepointFiles.handler(importFile(annex.itemId)),
          ),
          unwrapStatus({
            results: [
              {
                driveId: SHAREPOINT_WORKFLOW_DRIVE_ID,
                itemId: annex.itemId,
                status: "unchanged",
                entityId: imported.entityId,
                name: annex.name,
              },
            ],
          }),
        );
        deepStrictEqual(await read(), saved);
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
