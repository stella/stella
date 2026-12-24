import type { DocxEditorRef } from "@stll/folio-react";

import type { CheckpointOutcome } from "./use-edit-session.logic";

export type SnapshotEditor = Pick<DocxEditorRef, "hasPendingChanges" | "save">;

/**
 * Whether the editor holds changes it has not written, the ones it has not
 * told its host of included. It compares version numbers, so it costs the same
 * on a document of any length.
 */
export const holdsUnwrittenChanges = (
  editor: Pick<SnapshotEditor, "hasPendingChanges"> | null,
): boolean => editor?.hasPendingChanges() === true;

export type DocumentRecord = {
  markUnsaved: () => void;
  /** Only `storeEditorDocument` knows that this is so. */
  markStored: () => void;
  /** Whether the document holds something the server does not have. */
  holdsUnsavedWork: () => boolean;
};

type DocumentRecordOptions = {
  editorRef: { readonly current: SnapshotEditor | null };
  onChange: (isUnsaved: boolean) => void;
};

/** Keeps whether the server has the document an editor shows. */
export const createDocumentRecord = ({
  editorRef,
  onChange,
}: DocumentRecordOptions): DocumentRecord => {
  let isUnsaved = false;
  const mark = (next: boolean) => {
    isUnsaved = next;
    onChange(next);
  };
  return {
    markUnsaved: () => mark(true),
    markStored: () => mark(false),
    holdsUnsavedWork: () =>
      isUnsaved || holdsUnwrittenChanges(editorRef.current),
  };
};

export type SnapshotResult =
  /** What the server said of the document as the editor still shows it. */
  | { type: "answered"; buffer: ArrayBuffer; checkpoint: CheckpointOutcome }
  /** The editor could not write the document. */
  | { type: "unwritten" }
  /** It was stored, and the editor holds newer changes by now. */
  | { type: "superseded" }
  /** The session or the document moved on: it says nothing of either now. */
  | { type: "outdated" };

type StoreEditorDocumentOptions = {
  editor: SnapshotEditor;
  record: Pick<DocumentRecord, "markStored" | "markUnsaved">;
  /** Whether the editor has told of a change since this began. */
  wasChanged: () => boolean;
  /** Null once the session the document belongs to is no longer open. */
  upload: (buffer: ArrayBuffer) => Promise<CheckpointOutcome | null>;
};

/**
 * Writes the document as the editor shows it and stores it. The editor tells
 * its host of a change some time after it was made, and calls its changes saved
 * once it has written them. So the editor is read on both sides: before the
 * write, because the document stays unsaved until the server answers, and after
 * the answer, because what was typed meanwhile is not part of it.
 */
export const storeEditorDocument = async ({
  editor,
  record,
  wasChanged,
  upload,
}: StoreEditorDocumentOptions): Promise<SnapshotResult> => {
  if (holdsUnwrittenChanges(editor)) {
    record.markUnsaved();
  }
  const buffer = await editor.save({ selective: true });
  if (!buffer) {
    return { type: "unwritten" };
  }
  const checkpoint = await upload(buffer);
  if (checkpoint === null) {
    return { type: "outdated" };
  }
  const isNewer = wasChanged() || holdsUnwrittenChanges(editor);
  if (isNewer) {
    record.markUnsaved();
  }
  if (checkpoint.type === "saved") {
    if (isNewer) {
      return { type: "superseded" };
    }
    record.markStored();
  }
  return isNewer && checkpoint.type !== "unreachable"
    ? { type: "outdated" }
    : { type: "answered", buffer, checkpoint };
};
