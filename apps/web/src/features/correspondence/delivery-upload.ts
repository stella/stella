import type { DroppedFileTree } from "@/hooks/external-file-drop.logic";

export type DeliveryUploadProps = {
  onUpload: (tree: DroppedFileTree) => void;
  disabled: boolean;
  disabledReason: string;
};

export const buildDeliveryTree = (
  folder: string,
  files: readonly File[],
): DroppedFileTree => ({
  directoryPaths: [[folder]],
  files: files.map((file) => ({
    file,
    pathSegments: [folder, file.name],
  })),
});
