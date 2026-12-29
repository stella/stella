import { panic } from "better-result";
import { deepStrictEqual } from "node:assert";

import { SHAREPOINT_FILE_LINK_MODE } from "@stll/api-contract/sharepoint";

import syncSharepointLink from "@/api/handlers/sharepoint/links/sync";
import { PULL_OUTCOME } from "@/api/handlers/sharepoint/sync/pull-link";
import { unwrapStatus } from "@/api/http/status";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import {
  withSharepointDocumentWorkflow,
  WORKFLOW_DOCUMENT,
} from "@/api/tests/helpers/sharepoint-document-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  syncSharepointLink,
  "bringing a document up to date adds SharePoint's text as one version, and a read-only document keeps its own",
  async (verify, databaseUrl) => {
    await withSharepointDocumentWorkflow(
      databaseUrl,
      async ({
        workspaceId,
        target,
        sibling,
        event,
        putRemoteFile,
        linkDocument,
        linkRow,
        linkView,
        requestTo,
        read,
        before,
      }) => {
        const lease = {
          document: target,
          file: { itemId: "01LEASE", ...WORKFLOW_DOCUMENT },
          mode: SHAREPOINT_FILE_LINK_MODE.snapshot,
          syncedVersionId: target.currentVersionId,
        };
        const annex = {
          document: sibling,
          file: { itemId: "01ANNEX", name: "Annex.txt", text: "Floor plan" },
          mode: SHAREPOINT_FILE_LINK_MODE.snapshot,
          syncedVersionId: sibling.currentVersionId,
        };
        await linkDocument(lease);
        await linkDocument(annex);
        const changedLease = {
          ...lease.file,
          name: "Lease agreement signed.txt",
          text: "The tenant pays the rent on the fifth of the month.",
          revision: 2,
        };
        const changedAnnex = {
          ...annex.file,
          text: "Floor plan with a cellar",
          revision: 2,
        };
        putRemoteFile(changedLease);
        putRemoteFile(changedAnnex);
        const initial = {
          ...before,
          links: new Set([linkRow(lease), linkRow(annex)]),
          folder: {
            ...before.folder,
            files: new Map(
              [changedLease, changedAnnex].map(({ name, itemId, text }) => [
                name,
                { itemId, text },
              ]),
            ),
          },
        };
        const versionNumber =
          Math.max(
            ...[...before.versions].flatMap((version) =>
              version.entityId === target.id ? [version.versionNumber] : [],
            ),
          ) + 1;
        const updated = { ...lease, file: changedLease };
        const sync = ({ id }: Pick<typeof target, "id">) =>
          createTestHandlerContext<
            Parameters<typeof syncSharepointLink.handler>[0]
          >({
            ...requestTo(
              "POST",
              "/v1/sharepoint/links/:workspaceId/:entityId/sync",
            ),
            params: { workspaceId, entityId: id },
          });
        await verify({
          read,
          before: initial,
          refused: sync(sibling),
          refusal: {
            code: 409,
            response: { message: "Entity is read-only" },
          },
          retry: sync(target),
          createdResponse: {
            idIn: "link",
            idKey: "syncedVersionId",
            expected: (id) => ({
              result: PULL_OUTCOME.pulled,
              versionNumber,
              link: { ...linkView(updated), syncedVersionId: id },
            }),
          },
          seededIds: [...before.versions].map(({ id }) => id),
          created: (id) => ({
            ...initial,
            entities: new Set([{ ...target, currentVersionId: id }, sibling]),
            versions: new Set([
              ...initial.versions,
              { id, entityId: target.id, versionNumber },
            ]),
            files: new Set([
              ...initial.files,
              {
                entityVersionId: id,
                // Renamed in SharePoint; the document keeps its name.
                name: WORKFLOW_DOCUMENT.name,
                text: changedLease.text,
              },
            ]),
            links: new Set([
              { ...linkRow(updated), syncedVersionId: id },
              linkRow(annex),
            ]),
            events: [event],
          }),
        });
        // The document holds the file already: a repeat adds nothing.
        const saved = await read();
        const current =
          [...saved.entities].find(({ id }) => id === target.id) ??
          panic("Expected the document");
        deepStrictEqual(
          unwrapStatus(await syncSharepointLink.handler(sync(target))),
          unwrapStatus({
            result: PULL_OUTCOME.inSync,
            versionNumber: null,
            link: {
              ...linkView(updated),
              syncedVersionId: current.currentVersionId,
            },
          }),
        );
        deepStrictEqual(await read(), saved);
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
