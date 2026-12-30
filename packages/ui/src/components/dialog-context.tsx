import { createContext, useContext, useSyncExternalStore } from "react";
import type { PropsWithChildren } from "react";

import { useLayoutSyncEffect } from "../effects/effects";
import {
  subscribeDialogOpen,
  topDialogNoticePlace,
  topDialogViewport,
} from "../lib/dialog-stack";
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

export const DialogProvider = ({
  labels,
  children,
  holdDirtyForm,
}: PropsWithChildren<{
  labels: DialogLabels;
  holdDirtyForm?: () => () => void;
}>) => (
  <DialogLabelsContext value={labels}>
    <DialogDraftContext value={holdDirtyForm}>{children}</DialogDraftContext>
  </DialogLabelsContext>
);

export const useDialogLabels = (): DialogLabels =>
  useContext(DialogLabelsContext);
