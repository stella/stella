import type { ReactElement } from "react";

import { shouldRequestEditFromMouseDown } from "./docx-browser-editor.logic";

type DocxEditSurfaceProps = {
  children: ReactElement;
  canUnlock: boolean;
  isEditing: boolean;
  onEditAttempt: () => void;
};

// Only the document owns click-to-edit. Chat and review actions are siblings,
// and React portals can bubble through this boundary from outside its DOM.
export const DocxEditSurface = ({
  children,
  canUnlock,
  isEditing,
  onEditAttempt,
}: DocxEditSurfaceProps) => (
  <div
    className="contents"
    onMouseDownCapture={({ currentTarget, target }) => {
      if (!(target instanceof Element) || !currentTarget.contains(target)) {
        return;
      }
      if (
        shouldRequestEditFromMouseDown({
          canUnlock,
          isEditing,
          isToolbarTarget: target.closest('[role="toolbar"]') !== null,
        })
      ) {
        onEditAttempt();
      }
    }}
  >
    {children}
  </div>
);
