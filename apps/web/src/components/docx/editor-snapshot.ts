import type { DocxEditorRef } from "@stll/folio-react";

export type SnapshotEditor = Pick<DocxEditorRef, "hasPendingChanges" | "save">;

/**
 * The document as the editor shows it, to be stored; null when the editor
 * could not write it.
 *
 * The editor tells its host of a change some time after it was made, and calls
 * its changes saved once it has written them. `markUnsaved` therefore hears of
 * the changes the editor still holds before they are written, so the document
 * counts as changed until the caller learns that these bytes were stored.
 */
export const takeEditorSnapshot = async (
  editor: SnapshotEditor,
  markUnsaved: () => void,
): Promise<ArrayBuffer | null> => {
  if (editor.hasPendingChanges()) {
    markUnsaved();
  }
  return await editor.save({ selective: true });
};
