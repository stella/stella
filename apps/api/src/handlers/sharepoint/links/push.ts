import { panic, Result } from "better-result";
import { and, eq, sql } from "drizzle-orm";
import * as v from "valibot";

import { RESOURCE_TYPE } from "@stll/api-contract";
import {
  type SHAREPOINT_LINK_PUSH_RESULT,
  SHAREPOINT_REFUSAL_CODE,
} from "@stll/api-contract/sharepoint";
import { workspaceAcceptsWrites } from "@stll/api-contract/workspace-status";

import { entities, fields } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { entityRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { requireSharepointSync } from "@/api/handlers/sharepoint/enablement";
import { readDocumentLink } from "@/api/handlers/sharepoint/file-links";
import {
  documentLinkView,
  notLinkedError,
} from "@/api/handlers/sharepoint/links/link-view";
import { withSharepointGraph } from "@/api/handlers/sharepoint/session";
import { writeRefusalError } from "@/api/handlers/sharepoint/sync/graph-write-client";
import {
  PUSH_OUTCOME,
  pushLinkedDocument,
  readPushableLink,
  recognisePushConservatively,
  syncedPushableLink,
} from "@/api/handlers/sharepoint/sync/push-link";
import {
  ACCOUNT_ACCESS,
  createSafeHandler,
  type WorkspaceHandlerConfig,
} from "@/api/lib/api-handlers";
import type { SafeId } from "@/api/lib/branded-types";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import {
  documentWriteRefusal,
  documentWriteRefusalHandlerError,
} from "@/api/lib/entities/authorize-document-write";
import {
  readEntityVersionFile,
  resolveEntityVersionFile,
} from "@/api/lib/entity-versions/load-entity-version-file-buffer";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { broadcastWorkspaceResourceSetUpdated } from "@/api/lib/resource-realtime";

type SharepointLinkPushResult =
  (typeof SHAREPOINT_LINK_PUSH_RESULT)[keyof typeof SHAREPOINT_LINK_PUSH_RESULT];

const config = {
  effect: "write",
  contract: "patch",
  contentDelivery: {
    type: "none",
    reason:
      "Writes the document version's file to its linked SharePoint file; the answer returns no stored-file bytes.",
  },
  description:
    "Write a linked document's current version to its SharePoint or " +
    "OneDrive file with the caller's own Microsoft account, which must have " +
    "granted file write access. The upload opens only on the file as the " +
    "document last took it: a file that changed in SharePoint before then " +
    "is refused. pushed means the file now holds the version, in_sync that " +
    "it already did; superseded means another write or push moved the link " +
    "first. Only a synced link is pushed; refused while the matter is " +
    "archived.",
  permissions: { workspace: ["read"], entity: ["update"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  realtime: entityRealtimeUpdates,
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
      "Only the link and its push attempt change; the attempt is recorded and the link's generation taken in one transaction, so a concurrent push finds the link moved and the late one settles nothing.",
  },
} satisfies WorkspaceHandlerConfig;

/** The document's current version and the field holding its file. */
const readCurrentFile = async (
  tx: Transaction,
  {
    workspaceId,
    entityId,
  }: { workspaceId: SafeId<"workspace">; entityId: SafeId<"entity"> },
) => {
  const rows = await tx
    .select({ versionId: entities.currentVersionId, fieldId: fields.id })
    .from(entities)
    .innerJoin(
      fields,
      and(
        eq(fields.entityVersionId, entities.currentVersionId),
        eq(fields.workspaceId, workspaceId),
      ),
    )
    .where(
      and(
        eq(entities.id, entityId),
        eq(entities.workspaceId, workspaceId),
        sql`${fields.content}->>'type' = 'file'`,
      ),
    )
    .limit(1);
  const row = rows.at(0);
  if (row === undefined) {
    return null;
  }
  const { versionId, fieldId } = row;
  return versionId === null ? null : { versionId, fieldId };
};

/**
 * A version without a file, or with an empty one, holds nothing an upload
 * can carry: the file cell of a linked document can be cleared after its
 * import.
 */
const nothingToPushError = () =>
  new HandlerError({
    status: 409,
    code: SHAREPOINT_REFUSAL_CODE.noFileContent,
    message:
      "The document's current version holds no file content to write to SharePoint",
    hint: "Save a file to the document, then push it.",
  });

const pushSharepointLink = createSafeHandler(
  config,
  async function* ({
    getWorkspaceAccess,
    params: { entityId },
    recordAuditEvent,
    request,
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
    const organizationId = session.activeOrganizationId;
    /** What the push did, with the link as it now stands. */
    const answer = async (result: SharepointLinkPushResult) =>
      (
        await safeDb(
          async (tx) => await readDocumentLink(tx, { workspaceId, entityId }),
        )
      ).andThen((after) =>
        after === null
          ? Result.err(notLinkedError())
          : Result.ok({ result, link: documentLinkView(after) }),
      );
    const found = yield* Result.await(
      safeDb(
        async (tx) => await readPushableLink(tx, { workspaceId, entityId }),
      ),
    );
    if (found === null) {
      return Result.err(notLinkedError());
    }
    const link = syncedPushableLink(found);
    if (link === null) {
      return Result.err(
        new HandlerError({
          status: 409,
          code: SHAREPOINT_REFUSAL_CODE.notSynced,
          message:
            "Only a document kept up to date with its SharePoint file is written back to it",
          hint: "Keep the document up to date with sharepoint.links.update (mode synced), then push it.",
        }),
      );
    }
    const current = yield* Result.await(
      safeDb(
        async (tx) => await readCurrentFile(tx, { workspaceId, entityId }),
      ),
    );
    if (current === null) {
      return Result.err(nothingToPushError());
    }
    const { versionId, fieldId } = current;
    const file = yield* Result.await(
      resolveEntityVersionFile({
        safeDb,
        workspaceId,
        entityId,
        fileFieldId: fieldId,
        allowReadOnly: true,
      }),
    );
    if (file.entityVersionId !== versionId) {
      return await answer(PUSH_OUTCOME.superseded);
    }
    const scanned = yield* Result.await(
      readEntityVersionFile(file, organizationId, request.signal),
    );
    if (scanned.bytes.byteLength === 0) {
      return Result.err(nothingToPushError());
    }
    const outcome = yield* Result.await(
      withSharepointGraph({
        capability: "files.readwrite",
        organizationId,
        userId: user.id,
        safeDb,
        recordAuditEvent,
        signal: request.signal,
        call: async (accessToken) =>
          (
            await pushLinkedDocument({
              accessToken,
              link,
              version: { id: versionId, bytes: new Uint8Array(scanned.bytes) },
              writer: {
                safeDb,
                organizationId,
                workspaceId,
                userId: user.id,
                recordAuditEvent,
              },
              recognise: recognisePushConservatively,
              now: new Date(),
            })
          ).andThen((pushed) => {
            if (pushed.type !== PUSH_OUTCOME.refused) {
              return Result.ok(pushed);
            }
            // A refusal can move the link's status, and only a successful
            // answer is announced for the route: open views read the link
            // again.
            broadcastWorkspaceResourceSetUpdated(
              workspaceId,
              RESOURCE_TYPE.ENTITY,
            );
            // A refusal fails the call, so a revoked grant marks the
            // connection for reconnect.
            return Result.err(writeRefusalError(pushed.refusal));
          }),
      }),
    );
    switch (outcome.type) {
      case PUSH_OUTCOME.pushed:
      case PUSH_OUTCOME.inSync:
      case PUSH_OUTCOME.superseded:
        return await answer(outcome.type);
      default:
        outcome satisfies never;
        return panic("Unhandled SharePoint push outcome");
    }
  },
);

export default pushSharepointLink;
