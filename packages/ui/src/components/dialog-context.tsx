import { createContext, useContext } from "react";
import type { PropsWithChildren } from "react";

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
}: PropsWithChildren<{ labels: DialogLabels }>) => (
  <DialogLabelsContext value={labels}>{children}</DialogLabelsContext>
);

export const useDialogLabels = (): DialogLabels =>
  useContext(DialogLabelsContext);
