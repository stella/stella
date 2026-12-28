import { useTransition } from "react";

import { Stack, useLocalSearchParams } from "expo-router";

import { EntityDetailSheet } from "@/components/entity-detail-sheet";
import { useLinkedScreen } from "@/components/linked-screen-header";
import { useSession } from "@/connection/session-provider";

/**
 * A document, folder or task, presented as a sheet over its matter; a task
 * deleted from it closes it.
 */
const EntityScreen = () => {
  const { commentId, workspaceId, entityId } = useLocalSearchParams<{
    /** The comment a notification tells of, which a task opens at. */
    commentId?: string;
    workspaceId: string;
    entityId: string;
  }>();
  const { state } = useSession();
  const transition = useTransition();
  const screen = useLinkedScreen({
    busy: transition[0],
    fallback: "/tasks",
    presentation: "detail",
  });

  return state.status === "signed-in" ? (
    <EntityDetailSheet
      fallbackHeader={
        <Stack.Screen options={{ ...screen.options, title: "" }} />
      }
      transition={transition}
      commentId={commentId}
      entityId={entityId}
      onDeleted={screen.completed}
      source={state.source}
      workspaceId={workspaceId}
    />
  ) : null;
};

export default EntityScreen;
