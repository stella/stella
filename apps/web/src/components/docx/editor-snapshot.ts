import type { DocxEditorRef } from "@stll/folio-react";

export type SnapshotEditor = Pick<DocxEditorRef, "hasPendingChanges" | "save">;

/**
 * Whether the editor holds changes it has not written, the ones it has not
 * told its host of included. It compares version numbers, so it costs the same
 * on a document of any length.
 */
export const holdsUnwrittenChanges = (
  editor: Pick<SnapshotEditor, "hasPendingChanges"> | null,
): boolean => editor?.hasPendingChanges() === true;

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
  if (holdsUnwrittenChanges(editor)) {
    markUnsaved();
  }
  return await editor.save({ selective: true });
};
