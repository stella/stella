import { useState } from "react";

type TargetFolder = { workspaceId: string; parentId: string | null };

/**
 * The folder an open dialog adds to. The list behind the dialog can show
 * another folder after a refetch or a changed filter, so the dialog keeps the
 * one shown when it opened: call `holdTargetFolder` as it opens. A folder held
 * in one matter does not count in another.
 */
export const useTargetFolder = (shown: TargetFolder) => {
  const [held, setHeld] = useState(shown);
  return {
    targetFolderId:
      held.workspaceId === shown.workspaceId ? held.parentId : shown.parentId,
    holdTargetFolder: () => setHeld(shown),
  };
};
