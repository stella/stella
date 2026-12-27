import { useRef } from "react";
import type { RefObject } from "react";

import { useQueryClient } from "@tanstack/react-query";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { stellaToast } from "@stll/ui/toast";

import { useFormatter } from "@/i18n/formatting-context";
import { getAnalytics } from "@/lib/analytics/provider";
import { api } from "@/lib/api";
import { toAPIError } from "@/lib/errors/api";
import { notifyUserError, notifyUserProblem } from "@/lib/errors/user-toast";
import { openIsolatedWindow } from "@/lib/open-isolated-window";
import { toSafeId } from "@/lib/safe-id";
import { invalidateChangedEntities } from "@/lib/workspaces/queries/entity-refresh.logic";

import { shouldReuseCollaborationPublication } from "./docx-browser-editor.logic";
import type {
  FolioCollaborationRoom,
  FolioCollaborationRoomState,
} from "./folio-collaboration-lifecycle";
import { publicationAttempt } from "./folio-publication-attempt";

type PendingCollaborationPublication = {
  collaboration: FolioCollaborationRoom["collaboration"];
  documentMutationRevision: number;
  localMutationRevision: number;
  downloadUrl: string;
  generation: number;
  roomId: string;
  sha256Hex: string;
};

type PrepareCollaborationPublicationOptions = {
  room: FolioCollaborationRoom;
  workspaceId: string;
};

/**
 * Flushes the room and checkpoints the flushed snapshot. Resolves to `null`
 * once a failure has been captured.
 */
const prepareCollaborationPublication = async ({
  room,
  workspaceId,
}: PrepareCollaborationPublicationOptions) => {
  const flushResult = await Result.tryPromise(
    async () => await room.flushSnapshot(),
  );
  if (Result.isError(flushResult)) {
    getAnalytics().captureError(flushResult.error, {
      fingerprintKey: "prepareCollaborationPublication:failure",
      scope: {
        type: "handler",
        handlerId: "prepareCollaborationPublication:failure",
      },
    });
    return null;
  }
  const checkpointResult = await Result.tryPromise(async () => {
    const entitiesApi = api.entities({
      workspaceId: toSafeId<"workspace">(workspaceId),
    });
    return entitiesApi["folio-collab-rooms"].checkpoint.post({
      expectedGeneration: room.generation,
      expectedSnapshotRevision: flushResult.value.snapshotRevision,
      roomId: toSafeId<"folioCollabRoom">(room.roomId),
    });
  });
  if (Result.isError(checkpointResult)) {
    getAnalytics().captureError(checkpointResult.error, {
      fingerprintKey: "prepareCollaborationPublication:failure-2",
      scope: {
        type: "handler",
        handlerId: "prepareCollaborationPublication:failure-2",
      },
    });
    return null;
  }
  if (checkpointResult.value.error) {
    getAnalytics().captureError(toAPIError(checkpointResult.value.error), {
      fingerprintKey: "prepareCollaborationPublication:failure-3",
      scope: {
        type: "handler",
        handlerId: "prepareCollaborationPublication:failure-3",
      },
    });
    return null;
  }

  const checkpoint = checkpointResult.value.data;
  return {
    collaboration: room.collaboration,
    documentMutationRevision: flushResult.value.documentMutationRevision,
    localMutationRevision: flushResult.value.localMutationRevision,
    downloadUrl: checkpoint.downloadUrl,
    generation: checkpoint.generation,
    roomId: room.roomId,
    sha256Hex: checkpoint.sha256Hex,
  };
};

type UseCollaborationVersionPublisherOptions = {
  /** Whether this person may change the room, so publish it as well. */
  canEditCollaboratively: boolean;
  userId: string | null;
  collaborationSession: FolioCollaborationRoom | null;
  collaborationStatus: FolioCollaborationRoomState["status"];
  /** The document the room edits. */
  entityId: string;
  hasSessionChangesRef: RefObject<boolean>;
  /** Runs once a published version is the document's current version. */
  onPublished: (versionId: string) => void;
  workspaceId: string;
};

/**
 * Publishes the collaboration room as a new document version. A checkpoint
 * whose publish failed is kept and retried while the room has not moved on,
 * so a retry does not mint a second checkpoint of the same state.
 */
export const useCollaborationVersionPublisher = ({
  canEditCollaboratively,
  userId,
  collaborationSession,
  collaborationStatus,
  entityId,
  hasSessionChangesRef,
  onPublished,
  workspaceId,
}: UseCollaborationVersionPublisherOptions) => {
  const queryClient = useQueryClient();
  const t = useTranslations();
  const format = useFormatter();
  const pendingCollaborationPublicationRef =
    useRef<PendingCollaborationPublication | null>(null);
  const isPublishingCollaborationVersionRef = useRef(false);
  const publishCollaborationVersion = async () => {
    if (
      !canEditCollaboratively ||
      userId === null ||
      collaborationSession === null ||
      collaborationStatus !== "synced" ||
      isPublishingCollaborationVersionRef.current
    ) {
      notifyUserProblem(
        "docx-collaboration",
        t("folio.createVersionFailedTitle"),
        {
          description: t("folio.createVersionFailedDescription"),
        },
      );
      return false;
    }

    isPublishingCollaborationVersionRef.current = true;
    const finishPublishing = () => {
      isPublishingCollaborationVersionRef.current = false;
    };
    // Publication itself can replace the file field before its response arrives.
    // Mutation revisions belong to the live document, not that field.
    let pendingPublication = pendingCollaborationPublicationRef.current;
    if (
      pendingPublication !== null &&
      (pendingPublication.collaboration !==
        collaborationSession.collaboration ||
        !shouldReuseCollaborationPublication({
          current: {
            documentMutationRevision:
              collaborationSession.getDocumentMutationRevision(),
            generation: collaborationSession.generation,
            roomId: collaborationSession.roomId,
          },
          pending: pendingPublication,
        }))
    ) {
      pendingCollaborationPublicationRef.current = null;
      pendingPublication = null;
    }
    if (pendingPublication === null) {
      pendingPublication = await prepareCollaborationPublication({
        room: collaborationSession,
        workspaceId,
      });
      if (pendingPublication === null) {
        finishPublishing();
        notifyUserProblem("reported", t("folio.createVersionFailedTitle"), {
          description: t("folio.createVersionFailedDescription"),
        });
        return false;
      }
      pendingCollaborationPublicationRef.current = pendingPublication;
    }
    const attempt = publicationAttempt({
      queryClient,
      userId,
      workspaceId,
      roomId: pendingPublication.roomId,
      generation: pendingPublication.generation,
      sha256Hex: pendingPublication.sha256Hex,
    });
    const clearPublication = () => {
      pendingCollaborationPublicationRef.current = null;
      attempt.settle();
    };
    const publishResult = await Result.tryPromise(async () => {
      const entitiesApi = api.entities({
        workspaceId: toSafeId<"workspace">(workspaceId),
      });
      return entitiesApi["folio-collab-rooms"]["publish-version"].post({
        expectedGeneration: pendingPublication.generation,
        expectedSha256Hex: pendingPublication.sha256Hex,
        idempotencyKey: attempt.key,
        roomId: toSafeId<"folioCollabRoom">(pendingPublication.roomId),
      });
    });
    finishPublishing();
    if (Result.isError(publishResult)) {
      getAnalytics().captureError(publishResult.error, {
        fingerprintKey: "useCollaborationVersionPublisher:failure",
        scope: {
          type: "handler",
          handlerId: "useCollaborationVersionPublisher:failure",
        },
      });
      notifyUserError(
        publishResult.error,
        t("folio.createVersionFailedTitle"),
        { description: t("folio.createVersionFailedDescription") },
      );
      return false;
    }
    if (publishResult.value.error) {
      const apiError = toAPIError(publishResult.value.error);
      getAnalytics().captureError(apiError, {
        fingerprintKey: "useCollaborationVersionPublisher:apiError",
        scope: {
          type: "handler",
          handlerId: "useCollaborationVersionPublisher:apiError",
        },
      });
      if (apiError.code === "folio_collab_base_version_changed") {
        clearPublication();
        stellaToast.add({
          action: {
            label: t("folio.downloadCheckpoint"),
            onClick: () => {
              openIsolatedWindow(pendingPublication.downloadUrl);
            },
          },
          description: t("folio.versionConflictDescription"),
          title: t("folio.versionConflictTitle"),
          type: "warning",
        });
        return false;
      }
      if (
        apiError.code === "folio_collab_checkpoint_changed" ||
        apiError.code === "folio_collab_idempotency_key_reused"
      ) {
        clearPublication();
      }
      notifyUserError(
        toAPIError(publishResult.value.error),
        t("folio.createVersionFailedTitle"),
        { description: t("folio.createVersionFailedDescription") },
      );
      return false;
    }

    clearPublication();
    // A final controller transaction can land while the snapshot is in
    // flight. Keep that session open until the newer changes are saved.
    hasSessionChangesRef.current =
      pendingPublication.localMutationRevision !==
      collaborationSession.getLocalMutationRevision();
    await invalidateChangedEntities({
      queryClient,
      workspaceId,
      entityIds: [entityId],
    });
    if (!publishResult.value.data.idempotent) {
      stellaToast.add({
        description: t("folio.versionCreatedDescription", {
          versionNumber: format.number(publishResult.value.data.versionNumber),
        }),
        title: t("folio.versionCreatedTitle"),
        type: "success",
      });
    }
    if (hasSessionChangesRef.current) {
      notifyUserProblem("docx-collaboration", t("folio.syncing"));
      return false;
    }
    onPublished(publishResult.value.data.versionId);
    return true;
  };

  return publishCollaborationVersion;
};
