/**
 * Importing from SharePoint on an empty matter's first-use screen. The first
 * imported file ends that screen, so the dialog is held by the matter's
 * layout, not by the screen: it stays open to show the import's outcome, its
 * failure or the readers confirmation.
 */
import { useTranslations } from "use-intl";
import { create } from "zustand";

import { Button } from "@stll/ui/button";
import { useMountEffect } from "@stll/ui/effects";
import { FolderInputIcon } from "@stll/ui/icons";

import { SharepointImportDialog } from "./sharepoint-import-dialog";
import { useSharepointImportOffered } from "./sharepoint-menu-item";

type FirstUseImportState = {
  /** The matter whose import dialog is open; null when none is. */
  workspaceId: string | null;
  open: (workspaceId: string) => void;
  close: (workspaceId: string) => void;
};

const useFirstUseImport = create<FirstUseImportState>((set) => ({
  workspaceId: null,
  open: (workspaceId) => set({ workspaceId }),
  close: (workspaceId) =>
    set((state) =>
      state.workspaceId === workspaceId ? { workspaceId: null } : state,
    ),
}));

/**
 * "From SharePoint or OneDrive" beside the first upload. Unlike the add
 * menu, which reads the gate only once it opens, this reads it when an empty
 * matter shows.
 */
export const SharepointFirstUseImportAction = ({
  workspaceId,
  size,
}: {
  workspaceId: string;
  /** The size of the upload button it stands beside. */
  size?: React.ComponentProps<typeof Button>["size"];
}) => {
  const t = useTranslations();
  const offered = useSharepointImportOffered();
  const open = useFirstUseImport((state) => state.open);
  if (!offered) {
    return null;
  }
  return (
    <Button onClick={() => open(workspaceId)} size={size} variant="outline">
      <FolderInputIcon />
      {t("sharepoint.picker.menuItem")}
    </Button>
  );
};

/**
 * The dialog the action opens, for the matter's layout to hold. Leaving the
 * matter closes it, so coming back does not reopen it.
 */
export const SharepointFirstUseImportDialog = ({
  workspaceId,
}: {
  workspaceId: string;
}) => {
  const isOpen = useFirstUseImport(
    (state) => state.workspaceId === workspaceId,
  );
  const close = useFirstUseImport((state) => state.close);
  useMountEffect(() => () => close(workspaceId));
  return (
    <SharepointImportDialog
      onOpenChange={(next) => {
        if (!next) {
          close(workspaceId);
        }
      }}
      open={isOpen}
      parentId={null}
      workspaceId={workspaceId}
    />
  );
};
