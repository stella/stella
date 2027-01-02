import type { ViewLayoutType } from "@stll/api-contract";

import type { FilesystemFolder } from "@/lib/workspaces/store";

type ResolveWorkspaceDropUploadParentIdInput = {
  activeViewId: string | undefined;
  /** The folder the address asks for. */
  currentFolderId: string | null | undefined;
  /** What the files view on screen shows; `null` before one is drawn. */
  shownFolder: FilesystemFolder | null;
  views: { id: string; layout: { type: ViewLayoutType } }[];
};

export const resolveWorkspaceDropUploadParentId = ({
  activeViewId,
  currentFolderId,
  shownFolder,
  views,
}: ResolveWorkspaceDropUploadParentIdInput): string | null => {
  const activeView = activeViewId
    ? views.find((view) => view.id === activeViewId)
    : undefined;
  if (activeView?.layout.type !== "filesystem") {
    return null;
  }

  return shownFolder !== null && shownFolder.viewId === activeViewId
    ? shownFolder.folderId
    : (currentFolderId ?? null);
};

type UploadWorkspaceDropOptions<TInput> = {
  activeViewId: string | undefined;
  /** The folder the address asks for. */
  currentFolderId: string | null | undefined;
  /** What the files view on screen shows; `null` before one is drawn. */
  shownFolder: FilesystemFolder | null;
  input: TInput;
  loadViews: () => Promise<{ id: string; layout: { type: ViewLayoutType } }[]>;
  upload: (input: TInput & { parentId: string | null }) => void;
};

export const uploadWorkspaceDrop = async <TInput extends object>({
  activeViewId,
  currentFolderId,
  shownFolder,
  input,
  loadViews,
  upload,
}: UploadWorkspaceDropOptions<TInput>): Promise<void> => {
  const views = await loadViews();
  upload({
    ...input,
    parentId: resolveWorkspaceDropUploadParentId({
      activeViewId,
      currentFolderId,
      shownFolder,
      views,
    }),
  });
};
