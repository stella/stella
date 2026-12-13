import { panic, Result } from "better-result";
import { and, eq, sql } from "drizzle-orm";
import * as v from "valibot";

import { RESOURCE_TYPE } from "@stll/api-contract";
import {
  SHAREPOINT_FILE_LINK_MODE,
  type SHAREPOINT_LINK_PUSH_RESULT,
  SHAREPOINT_REFUSAL_CODE,
  SHAREPOINT_WRITE_REFUSAL,
} from "@stll/api-contract/sharepoint";
import { workspaceAcceptsWrites } from "@stll/api-contract/workspace-status";

import { entities, fields } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { documentVersionRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { requireSharepointSync } from "@/api/handlers/sharepoint/enablement";
import { readDocumentLink } from "@/api/handlers/sharepoint/file-links";
import {
  documentLinkView,
  notLinkedError,
} from "@/api/handlers/sharepoint/links/link-view";
import { withSharepointGraph } from "@/api/handlers/sharepoint/session";
import {
  type SharepointWriteRefusal,
  writeRefusalError,
} from "@/api/handlers/sharepoint/sync/graph-write-client";
import {
  PULL_OUTCOME,
  pullLink,
} from "@/api/handlers/sharepoint/sync/pull-link";
import {
  PUSH_OUTCOME,
  pushLinkedDocument,
  type PushOutcome,
  readPushableLink,
  recognisePushConservatively,
  type SyncedPushableLink,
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
  authorizeDocumentWrite,
  authorizeDocumentWriteAccess,
  documentWriteRefusal,
  documentWriteRefusalHandlerError,
} from "@/api/lib/entities/authorize-document-write";
import { CALLER_AUTHORIZED } from "@/api/lib/entities/buffer-write-authority";
import {
  readEntityVersionFile,
  resolveEntityVersionFile,
} from "@/api/lib/entity-versions/load-entity-version-file-buffer";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { broadcastWorkspaceResourceSetUpdated } from "@/api/lib/resource-realtime";
import type { AccessToken } from "@/api/lib/secret-brands";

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
    "first, and link is null when the document was unlinked meanwhile. When " +
    "the file changed in SharePoint, its content becomes the document's " +
    "current version once nobody edits the document, the refused version " +
    "stays in the history and a sync conflict records both for a decision, " +
    "unless a member already decided that version's conflict. " +
    "Only a synced link is pushed; refused while the matter is archived.",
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
      "The link, its push attempt and its conflicts change in one transaction that takes the link's generation, so a concurrent push finds the link moved and the late one settles nothing. SharePoint's file is written through the document version owner, which locks the document, and only over the version the push sent.",
  },
} satisfies WorkspaceHandlerConfig;

/**
 * The refusal for a version SharePoint did not take because its file
 * changed. `pulled` says whether the file is the current version already.
 */
const remoteChangedError = (pulled: boolean) =>
  new HandlerError({
    status: 409,
    code: SHAREPOINT_REFUSAL_CODE.remoteChanged,
    message:
      "The SharePoint file changed since the last sync; nothing was written to it",
    hint: pulled
      ? "SharePoint's file is now the document's current version and this version stays in its history. Decide what to keep with sharepoint.conflicts.list and sharepoint.conflicts.resolve, unless a member already decided this version's conflict."
      : "A later check makes SharePoint's file the document's current version once nobody edits the document; this version stays in its history. Decide what to keep with sharepoint.conflicts.list and sharepoint.conflicts.resolve, unless a member already decided this version's conflict.",
  });

const refusalError = (refusal: SharepointWriteRefusal) =>
  refusal.kind === SHAREPOINT_WRITE_REFUSAL.remoteChanged
    ? remoteChangedError(false)
    : writeRefusalError(refusal);

/** A refusal fails the Graph call, so a revoked grant marks the connection for reconnect. */
const failOnRefusal = (pushed: PushOutcome) =>
  pushed.type === PUSH_OUTCOME.refused
    ? Result.err(refusalError(pushed.refusal))
    : Result.ok(pushed);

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

/** A link removed, replaced, or switched to snapshot after a refusal. */
const LINK_MOVED_ON = { type: "link-moved-on" } as const;

const pushSharepointLink = createSafeHandler(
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
    /**
     * What the push did, with the link as it now stands: null when the
     * document was unlinked meanwhile.
     */
    const answer = async (result: SharepointLinkPushResult) =>
      (
        await safeDb(
          async (tx) => await readDocumentLink(tx, { workspaceId, entityId }),
        )
      ).map((after) => ({
        result,
        link: after === null ? null : documentLinkView(after),
      }));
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
    const writer = {
      safeDb,
      organizationId,
      workspaceId,
      userId: user.id,
      recordAuditEvent,
    };
    const version = { id: versionId, bytes: new Uint8Array(scanned.bytes) };
    const push = async (accessToken: AccessToken, target: SyncedPushableLink) =>
      (
        await pushLinkedDocument({
          accessToken,
          link: target,
          version,
          writer,
          recognise: recognisePushConservatively,
          now: new Date(),
        })
      ).map((pushed) => {
        if (pushed.type === PUSH_OUTCOME.refused) {
          // A refusal can move the link's status, and only a successful
          // answer is announced for the route: open views read the link
          // again.
          broadcastWorkspaceResourceSetUpdated(
            workspaceId,
            RESOURCE_TYPE.ENTITY,
          );
        }
        return pushed;
      });
    /**
     * Brings SharePoint's file over the refused version. Null when the
     * caller may not write a version: the next check pulls it. A link
     * removed, replaced, or switched to snapshot meanwhile has moved on, and
     * nothing is pulled into it.
     */
    const pullOverRefused = async (accessToken: AccessToken) =>
      await Result.gen(async function* () {
        const access = authorizeDocumentWriteAccess({
          authority: memberRole,
          workspace: await getWorkspaceAccess(workspaceId),
          operation: { type: "new_version", workspaceId, entityId },
        });
        if (Result.isError(access)) {
          return Result.ok(null);
        }
        const authorized = await authorizeDocumentWrite({
          access: access.value,
          safeDb,
        });
        if (Result.isError(authorized)) {
          return Result.ok(null);
        }
        const relinked = yield* Result.await(
          safeDb(
            async (tx) => await readDocumentLink(tx, { workspaceId, entityId }),
          ),
        );
        if (
          relinked === null ||
          relinked.id !== link.id ||
          relinked.mode !== SHAREPOINT_FILE_LINK_MODE.synced
        ) {
          return Result.ok(LINK_MOVED_ON);
        }
        const pulled = yield* Result.await(
          pullLink({
            accessToken,
            link: relinked,
            writer: { ...writer, authority: CALLER_AUTHORIZED },
            trigger: { type: "refused-push", versionId },
            now: new Date(),
            signal: request.signal,
          }),
        );
        return Result.ok(pulled);
      });
    /**
     * Writes the version; when SharePoint's file changed, brings that file
     * over it instead. A standalone `Result.gen` gives the Graph call one
     * Result type of its own, so `withSharepointGraph` infers its error
     * lane from this body rather than from the handler around it.
     */
    const pushOrPull = async (accessToken: AccessToken) =>
      await Result.gen(async function* () {
        const first = yield* Result.await(push(accessToken, link));
        if (
          first.type !== PUSH_OUTCOME.refused ||
          first.refusal.kind !== SHAREPOINT_WRITE_REFUSAL.remoteChanged
        ) {
          return failOnRefusal(first);
        }
        const pulled = yield* Result.await(pullOverRefused(accessToken));
        // The link moved on before the pull read it or while it wrote: no
        // check pulls into a link removed, replaced or switched to snapshot.
        if (
          pulled?.type === LINK_MOVED_ON.type ||
          pulled?.type === PULL_OUTCOME.superseded
        ) {
          return Result.ok({ type: PUSH_OUTCOME.superseded } as const);
        }
        if (pulled?.type === PULL_OUTCOME.pulled) {
          return Result.err(remoteChangedError(true));
        }
        if (pulled?.type !== PULL_OUTCOME.inSync) {
          return Result.err(remoteChangedError(false));
        }
        // Only the file's metadata changed (a rename, a move): the link
        // now holds the file's new tag, so the version is written again.
        const again = yield* Result.await(
          safeDb(
            async (tx) => await readPushableLink(tx, { workspaceId, entityId }),
          ),
        );
        // A link removed, replaced, or switched to snapshot meanwhile has
        // moved on.
        const relinked = again === null ? null : syncedPushableLink(again);
        if (relinked === null || relinked.id !== link.id) {
          return Result.ok({ type: PUSH_OUTCOME.superseded } as const);
        }
        return failOnRefusal(yield* Result.await(push(accessToken, relinked)));
      });
    const outcome = yield* Result.await(
      withSharepointGraph({
        capability: "files.readwrite",
        organizationId,
        userId: user.id,
        safeDb,
        recordAuditEvent,
        signal: request.signal,
        call: pushOrPull,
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
