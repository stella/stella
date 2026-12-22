import type { DroppedFileTree } from "@/hooks/external-file-drop.logic";

/** What the upload dialog gives each way to upload a group of files. */
export type UploadOptionProps = {
  onUpload: (tree: DroppedFileTree) => void;
  disabled: boolean;
  disabledReason: string;
  /** Text entered into an option. The dialog keeps it when the matter changes. */
  draft: string;
  onDraftChange: (draft: string) => void;
};
