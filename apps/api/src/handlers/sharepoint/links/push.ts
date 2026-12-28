import { Result } from "better-result";
import * as v from "valibot";

import { SHAREPOINT_WRITE_RUN_KIND } from "@stll/api-contract/sharepoint";
import { workspaceAcceptsWrites } from "@stll/api-contract/workspace-status";

import { requireSharepointSync } from "@/api/handlers/sharepoint/enablement";
import { readPushTarget } from "@/api/handlers/sharepoint/sync/push-current-version";
import {
  startSharepointWriteRun,
  WRITE_RUN_START_REALTIME,
} from "@/api/handlers/sharepoint/write-runs/start-run";
import {
  ACCOUNT_ACCESS,
  createSafeHandler,
  type WorkspaceHandlerConfig,
} from "@/api/lib/api-handlers";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import {
  documentWriteRefusal,
  documentWriteRefusalHandlerError,
} from "@/api/lib/entities/authorize-document-write";

const config = {
  effect: "write",
  contract: "patch",
  contentDelivery: {
    type: "none",
    reason:
      "Starts a background write of the document version's file; the answer returns no stored-file bytes.",
  },
  description:
    "Start writing the named version of a linked document to its SharePoint or " +
    "OneDrive file with the caller's own Microsoft account, which must have " +
    "granted file write access. Only the document's current version is " +
    "written: an older one ends as superseded and the file keeps what it " +
    "holds. The write runs in the background: poll " +
    "sharepoint.write-runs.get with the returned run id until it ends. The " +
    "upload opens only on the file as the document last took it: a file that " +
    "changed in SharePoint before then is refused. The outcome pushed means " +
    "the file now holds the version, in_sync that it already did; superseded " +
    "means a newer version was saved before the upload, or another write or " +
    "push moved the link first. When the file changed " +
    "in SharePoint, its content becomes the document's current version once " +
    "nobody edits the document, the refused version stays in the history and " +
    "a sync conflict records both for a decision, unless a member already " +
    "decided that version's conflict. Only a synced link is pushed; refused " +
    "while the matter is archived.",
  permissions: { workspace: ["read"], entity: ["update"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  idempotency: { type: "replay" },
  realtime: WRITE_RUN_START_REALTIME,
  mcp: {
    type: "capability",
    reason: "document_processing",
    consumesServices: true,
  },
  params: v.strictObject({
    workspaceId: resourceIdSchema("workspace"),
    entityId: resourceIdSchema("entity"),
  }),
  body: v.strictObject({
    versionId: v.pipe(
      resourceIdSchema("entityVersion"),
      v.description(
        "The version to write: currentVersionId from entities.versions.list",
      ),
    ),
  }),
  aggregateMutation: {
    type: "independent",
    reason:
      "Inserts one queued run. In its worker, the link, its push attempt and its conflicts change in one transaction that takes the link's generation, so a concurrent push finds the link moved and the late one settles nothing. SharePoint's file is written through the document version owner, which locks the document, and only over the version the push sent.",
  },
} satisfies WorkspaceHandlerConfig;

const pushSharepointLink = createSafeHandler(
  config,
  async function* ({
    body,
    getWorkspaceAccess,
    params: { entityId },
    safeDb,
    session,
    user,
    workspaceId,
  }) {
    yield* requireSharepointSync();
    // The refusal a pull into an archived matter gets: neither side of the
    // link is written while the matter is archived.
    if (
      !workspaceAcceptsWrites((await getWorkspaceAccess(workspaceId))?.status)
    ) {
      return Result.err(
        documentWriteRefusalHandlerError(
          documentWriteRefusal("workspace-not-active"),
        ),
      );
    }
    // A version overtaken since the member sent it still gets its run: the
    // worker writes the current version only and ends this one as superseded.
    const { versionId } = yield* Result.await(
      readPushTarget({
        safeDb,
        workspaceId,
        entityId,
        version: { type: "chosen", id: body.versionId },
      }),
    );
    return await startSharepointWriteRun({
      safeDb,
      organizationId: session.activeOrganizationId,
      workspaceId,
      userId: user.id,
      entityId,
      entityVersionId: versionId,
      write: { kind: SHAREPOINT_WRITE_RUN_KIND.update },
    });
  },
);

export default pushSharepointLink;
