import { panic, Result } from "better-result";
import * as v from "valibot";

import { SHAREPOINT_REFUSAL_CODE } from "@stll/api-contract/sharepoint";

import { documentVersionRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { requireSharepointSync } from "@/api/handlers/sharepoint/enablement";
import { readDocumentLink } from "@/api/handlers/sharepoint/file-links";
import {
  documentLinkView,
  notLinkedError,
} from "@/api/handlers/sharepoint/links/link-view";
import { withSharepointGraph } from "@/api/handlers/sharepoint/session";
import {
  PULL_OUTCOME,
  pullLink,
} from "@/api/handlers/sharepoint/sync/pull-link";
import {
  ACCOUNT_ACCESS,
  createSafeHandler,
  type WorkspaceHandlerConfig,
} from "@/api/lib/api-handlers";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import {
  authorizeDocumentWrite,
  authorizeDocumentWriteAccess,
  documentWriteRefusalHandlerError,
  DocumentWriteRefusedError,
} from "@/api/lib/entities/authorize-document-write";
import { CALLER_AUTHORIZED } from "@/api/lib/entities/buffer-write-authority";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

const config = {
  effect: "write",
  contract: "patch",
  contentDelivery: {
    type: "none",
    reason:
      "Pulls the linked SharePoint file into a new document version without returning stored-file bytes.",
  },
  description:
    "Bring a document imported from SharePoint up to date now, reading the " +
    "file with the caller's own Microsoft account: a new document version " +
    "when the file's content changed (result pulled), nothing when it did " +
    "not (in_sync). While the document is open for editing nothing is " +
    "written (deferred); superseded means another update landed first. " +
    "Works for snapshot and synced documents.",
  permissions: { workspace: ["read"], entity: ["update"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  realtime: documentVersionRealtimeUpdates,
  mcp: {
    type: "capability",
    reason: "document_processing",
    consumesServices: true,
  },
  params: v.strictObject({
    workspaceId: resourceIdSchema("workspace"),
    entityId: resourceIdSchema("entity"),
  }),
  aggregateMutation: {
    type: "independent",
    reason:
      "The version is written through the document version owner, which locks the document; the link moves in the same transaction only if its generation is the one read, so a concurrent pull or import wins and this one rolls back.",
  },
} satisfies WorkspaceHandlerConfig;

const syncSharepointLink = createSafeHandler(
  config,
  async function* ({
    getWorkspaceAccess,
    memberRole,
    params: { entityId },
    recordAuditEvent,
    request,
    safeDb,
    session,
    user,
    workspaceId,
  }) {
    yield* requireSharepointSync();
    const organizationId = session.activeOrganizationId;
    const access = authorizeDocumentWriteAccess({
      authority: memberRole,
      workspace: await getWorkspaceAccess(workspaceId),
      operation: { type: "new_version", workspaceId, entityId },
    });
    if (Result.isError(access)) {
      return Result.err(documentWriteRefusalHandlerError(access.error));
    }
    const authorized = await authorizeDocumentWrite({
      access: access.value,
      safeDb,
    });
    if (Result.isError(authorized)) {
      return Result.err(
        DocumentWriteRefusedError.is(authorized.error)
          ? documentWriteRefusalHandlerError(authorized.error)
          : authorized.error,
      );
    }
    const link = yield* Result.await(
      safeDb(
        async (tx) => await readDocumentLink(tx, { workspaceId, entityId }),
      ),
    );
    if (link === null) {
      return Result.err(notLinkedError());
    }
    const outcome = yield* Result.await(
      withSharepointGraph({
        capability: "files.read",
        organizationId,
        userId: user.id,
        safeDb,
        recordAuditEvent,
        signal: request.signal,
        call: async (accessToken) =>
          await pullLink({
            accessToken,
            link,
            writer: {
              safeDb,
              authority: CALLER_AUTHORIZED,
              organizationId,
              workspaceId,
              userId: user.id,
              recordAuditEvent,
            },
            trigger: { type: "refresh" },
            now: new Date(),
            signal: request.signal,
          }),
      }),
    );
    switch (outcome.type) {
      case PULL_OUTCOME.refused:
        return Result.err(outcome.error);
      case PULL_OUTCOME.retry:
        return Result.err(
          outcome.error.code === SHAREPOINT_REFUSAL_CODE.notFound
            ? new HandlerError({
                status: 404,
                code: SHAREPOINT_REFUSAL_CODE.remoteDeleted,
                message:
                  "The linked file was deleted in SharePoint or is no longer visible to you",
                hint: "Unlink the document with sharepoint.links.delete, or import the file again from where it is now.",
              })
            : outcome.error,
        );
      case PULL_OUTCOME.pulled:
      case PULL_OUTCOME.inSync:
      case PULL_OUTCOME.deferred:
      case PULL_OUTCOME.superseded:
        break;
      default:
        outcome satisfies never;
        return panic("Unhandled SharePoint pull outcome");
    }
    const after = yield* Result.await(
      safeDb(
        async (tx) => await readDocumentLink(tx, { workspaceId, entityId }),
      ),
    );
    if (after === null && outcome.type !== PULL_OUTCOME.pulled) {
      return Result.err(notLinkedError());
    }
    return Result.ok({
      result: outcome.type,
      versionNumber:
        outcome.type === PULL_OUTCOME.pulled ? outcome.versionNumber : null,
      link: after === null ? null : documentLinkView(after),
    });
  },
);

export default syncSharepointLink;
