import { createContext, useContext } from "react";
import type { PropsWithChildren } from "react";

import { DialogDraftContext } from "./dialog-draft-context";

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
