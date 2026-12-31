import type { MouseEvent, ReactElement } from "react";

import { isClickIntoText } from "@/components/inspector/locked-edit-attempt";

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
}: DocxEditSurfaceProps) => {
  // Toolbar commands act on a locked document without opening an edit.
  const isAttempt = ({ currentTarget, target }: MouseEvent<HTMLElement>) =>
    !isEditing &&
    target instanceof Element &&
    currentTarget.contains(target) &&
    target.closest('[role="toolbar"]') === null;
  return (
    <div
      className="contents"
      // What says why a locked text takes no edit appears above it: only once
      // the button is up, so the text never moves under a selection.
      onClickCapture={(event) => {
        if (!canUnlock && isAttempt(event) && isClickIntoText(event.target)) {
          onEditAttempt();
        }
      }}
      onMouseDownCapture={(event) => {
        if (canUnlock && isAttempt(event)) {
          onEditAttempt();
        }
      }}
    >
      {children}
    </div>
  );
};
