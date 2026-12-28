import { panic, Result } from "better-result";
import * as v from "valibot";

import {
  SHAREPOINT_LINK_LAST_CHECK,
  SHAREPOINT_REFUSAL_CODE,
} from "@stll/api-contract/sharepoint";

import { documentVersionRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { requireSharepointSync } from "@/api/handlers/sharepoint/enablement";
import { readDocumentLink } from "@/api/handlers/sharepoint/file-links";
import {
  documentLinkView,
  notLinkedError,
} from "@/api/handlers/sharepoint/links/link-view";
import { withSharepointGraph } from "@/api/handlers/sharepoint/session";
import {
  checkKeptLink,
  keepsLink,
} from "@/api/handlers/sharepoint/sync/check-kept-link";
import {
  PULL_OUTCOME,
  pullLink,
} from "@/api/handlers/sharepoint/sync/pull-link";
import { recordLastCheck } from "@/api/handlers/sharepoint/sync/record-link-change";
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
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";

/** A check that missed is not on its link; the caller still hears why. */
const missedCheckNotRecorded = failureSink({
  event: "sharepoint.missed_check_not_recorded",
  expected: [],
});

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
    "Works for snapshot and synced documents. For the member who keeps a " +
    "synced document up to date, what the check finds is recorded on the " +
    "link, also when it is refused.",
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
    const writer = {
      safeDb,
      authority: CALLER_AUTHORIZED,
      organizationId,
      workspaceId,
      userId: user.id,
      recordAuditEvent,
    };
    const now = new Date();
    const kept = keepsLink(link, user.id);
    // Set once the link says what the check read.
    const check = { recorded: false };
    const checked = await withSharepointGraph({
      capability: "files.read",
      organizationId,
      userId: user.id,
      safeDb,
      recordAuditEvent,
      signal: request.signal,
      call: async (graphAccess) =>
        kept
          ? await checkKeptLink({
              graphAccess,
              link,
              writer,
              now,
              signal: request.signal,
              onRecorded: () => {
                check.recorded = true;
              },
            })
          : await pullLink({
              graphAccess,
              link,
              writer,
              trigger: { type: "refresh" },
              now,
              signal: request.signal,
            }),
    });
    if (
      Result.isError(checked) &&
      kept &&
      !check.recorded &&
      !request.signal.aborted
    ) {
      const missed = await safeDb(
        async (tx) =>
          await recordLastCheck({
            tx,
            link,
            workspaceId,
            userId: user.id,
            lastCheck: SHAREPOINT_LINK_LAST_CHECK.missed,
            recordAuditEvent,
          }),
      );
      // The caller hears why the check missed, not that this was not kept.
      if (Result.isError(missed)) {
        observeFailure(missed.error, {
          sink: missedCheckNotRecorded,
          ctx: { workspaceId, entityId },
        });
      }
    }
    const outcome = yield* checked;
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
