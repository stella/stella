import type { PropsWithChildren } from "react";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useMatch } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import { useLatestCallback } from "@stll/ui/effects";

import { FileDropZone } from "@/components/file-drop-zone";
import { SettledQueryViewFeedback } from "@/components/query-view-feedback";
import { notifyUserError } from "@/lib/errors/user-toast";
import { queryView } from "@/lib/query-view.logic";
import type { CreateFileEntitiesInput } from "@/lib/workspaces/mutations/create-file-entities-input.logic";
import { useCreateFileEntities } from "@/lib/workspaces/mutations/use-create-file-entities";
import { viewsOptions } from "@/lib/workspaces/queries/views";
import { selectAvailableWorkspaceViews } from "@/lib/workspaces/queries/views.logic";
import type { CachedWorkspaceView } from "@/lib/workspaces/queries/views.logic";
import { useWorkspaceStore } from "@/lib/workspaces/store";

import { uploadWorkspaceDrop } from "./workspace-drop-zone.logic";

type WorkspaceDropZoneProps = PropsWithChildren<{
  workspaceId: string;
}>;

export const WorkspaceDropZone = ({
  workspaceId,
  children,
}: WorkspaceDropZoneProps) => {
  const t = useTranslations();
  const [, createFileEntities] = useCreateFileEntities(workspaceId);
  const queryClient = useQueryClient();
  const viewMatch = useMatch({
    from: "/_protected/workspaces/$workspaceId/$viewId",
    shouldThrow: false,
  });
  const viewsQuery = useQuery(viewsOptions(workspaceId));
  const viewsView = queryView(viewsQuery);
  const activeViewId = viewMatch?.params.viewId;
  const currentFolderId = viewMatch?.search.folder;
  const handleDrop = useLatestCallback((input: CreateFileEntitiesInput) => {
    uploadWorkspaceDrop({
      activeViewId,
      currentFolderId,
      shownFolder: useWorkspaceStore.getState().filesystemFolder,
      input,
      loadViews: async () =>
        selectAvailableWorkspaceViews(
          await ensureWorkspaceViews(queryClient, workspaceId),
        ),
      upload: createFileEntities,
    }).catch((error: unknown) => {
      notifyUserError(
        error instanceof Error ? error : undefined,
        t("errors.uploadFailed"),
      );
    });
  });

  return (
    <FileDropZone
      exceptionScope={{ type: "handler", handlerId: "workspace.files.drop" }}
      coverage="viewport"
      label={t("workspaces.dropToUploadFiles")}
      onDrop={(files) => handleDrop({ files })}
      onDropTree={(tree) => handleDrop({ tree })}
    >
      {/* While the views load, the view's own pending view stands below;
          only a failed read has something to say here. */}
      <SettledQueryViewFeedback view={viewsView} />
      {children}
    </FileDropZone>
  );
};

type ViewsQueryClient = {
  ensureQueryData: (
    options: ReturnType<typeof viewsOptions>,
  ) => Promise<CachedWorkspaceView[]>;
};

async function ensureWorkspaceViews(
  queryClient: ViewsQueryClient,
  workspaceId: string,
): Promise<CachedWorkspaceView[]> {
  return await queryClient.ensureQueryData(viewsOptions(workspaceId));
}
