import { useState } from "react";
import type { RefObject } from "react";

import { panic } from "better-result";

import type { DocxEditorCollaboration } from "@stll/folio-react";

import { env } from "@/env";
import { holdingSharepointSave } from "@/features/sharepoint/sync/sharepoint-save-underway";
import { useMaybeAuthenticatedUser } from "@/lib/authenticated-user-context";
import { getDisplayName } from "@/lib/get-display-name";

import type { FolioCollaborationRoomState } from "./folio-collaboration-lifecycle";
import { useCollaborationVersionPublisher } from "./use-collaboration-version-publisher";
import { useFolioCollaborationRoom } from "./use-folio-collaboration-room";

type UseDocxBrowserCollaborationOptions = {
  canUnlock: boolean;
  entityId: string;
  externalCollaboration?: DocxEditorCollaboration | undefined;
  /** Cleared once a published version captures the session's changes. */
  hasSessionChangesRef: RefObject<boolean>;
  initiallyRequested: boolean;
  /**
   * Runs once a version is published; `leaveRoom` leaves the collaboration
   * room, as when another version replaced the one the room was based on.
   */
  onVersionPublished: (versionId: string, leaveRoom: () => void) => void;
  propertyId: string;
  workspaceId: string;
};

type CollaborationRequestState =
  | { status: "automatic" }
  | { status: "cancelled"; targetKey: string }
  | { status: "requested"; targetKey: string };

export type DocxBrowserCollaboration = ReturnType<
  typeof useDocxBrowserCollaboration
>;

const takesRoomEdits = ({
  status,
}: Pick<FolioCollaborationRoomState, "status">): boolean => {
  switch (status) {
    case "synced":
    case "reconnecting":
      return true;
    case "connecting":
    case "kept":
    case "readOnly":
    case "unavailable":
      return false;
    default:
      status satisfies never;
      return panic("Unhandled collaboration room status");
  }
};

/**
 * The collaboration room this editor joins: whether it is requested, the
 * room's state, and publishing the room as a document version.
 */
export const useDocxBrowserCollaboration = ({
  canUnlock,
  entityId,
  externalCollaboration,
  hasSessionChangesRef,
  initiallyRequested,
  onVersionPublished,
  propertyId,
  workspaceId,
}: UseDocxBrowserCollaborationOptions) => {
  const targetKey = `${workspaceId}:${entityId}:${propertyId}`;
  const [requestState, setRequestState] = useState(
    (): CollaborationRequestState => ({ status: "automatic" }),
  );
  const requested = (() => {
    if (
      requestState.status === "automatic" ||
      requestState.targetKey !== targetKey
    ) {
      return initiallyRequested;
    }

    switch (requestState.status) {
      case "requested":
        return true;
      case "cancelled":
        return false;
      default: {
        requestState satisfies never;
        return panic(`Unhandled request state: ${String(requestState)}`);
      }
    }
  })();
  // Read the identity from the provider, not from route context. The editor
  // is persistent chrome: the inspector keeps it mounted across navigation,
  // so a strict `useRouteContext({ from: "/_protected" })` throws the moment
  // the user opens a route outside that tree (`/law/*` is top level).
  // `AuthenticatedUserProvider` wraps both trees, and the maybe- variant keeps
  // the editor renderable on public law routes that have no user at all.
  const currentUser = useMaybeAuthenticatedUser();
  const collaborationEnabled =
    env.VITE_FEATURE_FOLIO_COLLAB && env.VITE_COLLAB_URL !== undefined;
  const { hasUnsentText, state: collaborationState } =
    useFolioCollaborationRoom({
      enabled: collaborationEnabled && requested && canUnlock,
      hasSessionChangesRef,
      entityId,
      propertyId,
      user: currentUser
        ? {
            id: currentUser.id,
            image: currentUser.image ?? null,
            name:
              getDisplayName(currentUser.name, currentUser.email) ??
              currentUser.email,
          }
        : null,
      workspaceId,
    });
  const collaborationSession = collaborationState.room;
  const cancelCollaboration = () => {
    setRequestState((previous) =>
      previous.status === "cancelled" && previous.targetKey === targetKey
        ? previous
        : { status: "cancelled", targetKey },
    );
  };
  const requestCollaboration = () => {
    setRequestState((previous) =>
      previous.status === "requested" && previous.targetKey === targetKey
        ? previous
        : { status: "requested", targetKey },
    );
  };
  // A room held for its unsent text can outlast the right to edit it.
  const canEditCollaboratively =
    canUnlock && takesRoomEdits(collaborationState);
  const publishCollaborationVersion = useCollaborationVersionPublisher({
    canEditCollaboratively,
    userId: currentUser?.id ?? null,
    collaborationSession,
    collaborationStatus: collaborationState.status,
    entityId,
    hasSessionChangesRef,
    onPublished: (versionId) =>
      onVersionPublished(versionId, cancelCollaboration),
    workspaceId,
  });

  return {
    activeCollaboration:
      collaborationSession?.collaboration ?? externalCollaboration,
    cancelCollaboration,
    collaborationEnabled,
    collaborationSession,
    collaborationState,
    hasUnsentText,
    canEditCollaboratively,
    isCollaborativeEditing: collaborationSession !== null,
    // The published version shows before its push starts.
    publishCollaborationVersion: holdingSharepointSave(
      entityId,
      publishCollaborationVersion,
    ),
    requestCollaboration,
  };
};
