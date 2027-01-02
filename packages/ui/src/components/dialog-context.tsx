import { createContext, useContext, useSyncExternalStore } from "react";
import type { PropsWithChildren, ReactElement } from "react";

import { useLayoutSyncEffect, useMountEffect } from "../effects/effects";
import {
  subscribeDialogOpen,
  topDialogNoticePlace,
  topDialogViewport,
} from "../lib/dialog-stack";
import { followLastPlace } from "../lib/last-place";
import { DialogDraftContext } from "./dialog-draft-context";

const noDialog = () => null;

/** A portal inside the active focus trap. Forms may own the footer themselves,
 * and a step can add or replace one without closing the dialog. */
export const useDialogNoticeTarget = () => {
  const viewport = useSyncExternalStore(
    subscribeDialogOpen,
    topDialogViewport,
    noDialog,
  );
  useLayoutSyncEffect(() => viewport?.mount(), [viewport]);
  return viewport?.host ?? null;
};

/** Where that portal stands: below the header, or above the dialog's own
 * actions. It moves when a step adds or removes the footer. */
export const useDialogNoticePlace = () =>
  useSyncExternalStore(
    subscribeDialogOpen,
    topDialogNoticePlace,
    topDialogNoticePlace,
  );

export type DialogLabels = {
  close: string;
  unsavedChanges: string;
  unsavedChangesClose: string;
};

const DialogLabelsContext = createContext<DialogLabels>({
  close: "Close",
  unsavedChanges: "Unsaved changes. Press Esc again to discard",
  unsavedChangesClose: "Unsaved changes. Close again to discard",
});

/** What a dialog asks of the app's Copy control: a small icon button. */
export type DialogCopyProps = {
  /** The id of the element that shows the text. */
  "aria-describedby": string;
  className: string;
  iconOnly: true;
  /** Call it once the clipboard holds the text. */
  onCopied: () => void;
  size: "icon-xs";
  text: string;
  variant: "ghost";
};

type RenderDialogCopy = (props: DialogCopyProps) => ReactElement;

/**
 * The app's own Copy control for a text a dialog asks the person to type. The
 * app owns the clipboard, its words and its failure notice; where it gives
 * none, a dialog shows none.
 */
export const DialogCopyContext = createContext<RenderDialogCopy | undefined>(
  undefined,
);

export const DialogProvider = ({
  labels,
  children,
  holdDirtyForm,
  renderCopy,
}: PropsWithChildren<{
  labels: DialogLabels;
  holdDirtyForm?: () => () => void;
  renderCopy?: RenderDialogCopy;
}>) => {
  // A dialog can be rendered only as it opens, too late to see what opened it.
  useMountEffect(followLastPlace);
  return (
    <DialogLabelsContext value={labels}>
      <DialogCopyContext value={renderCopy}>
        <DialogDraftContext value={holdDirtyForm}>
          {children}
        </DialogDraftContext>
      </DialogCopyContext>
    </DialogLabelsContext>
  );
};

export const useDialogLabels = (): DialogLabels =>
  useContext(DialogLabelsContext);
