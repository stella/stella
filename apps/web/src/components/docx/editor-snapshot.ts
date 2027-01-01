import { Result } from "better-result";

import type { DocxEditorRef } from "@stll/folio-react";

import type { CopiedEditor } from "./unsaved-copy-file";
import type { CheckpointOutcome } from "./use-edit-session.logic";

export type SnapshotEditor = Pick<DocxEditorRef, "hasPendingChanges" | "save"> &
  Partial<CopiedEditor>;

/** An editor that can write its document without calling it saved. */
export type CopyWriter = Pick<DocxEditorRef, "hasPendingChanges"> & {
  getEditor: () => Pick<
    NonNullable<ReturnType<DocxEditorRef["getEditor"]>>,
    "getDocx"
  > | null;
};

/**
 * Whether the editor holds changes it has not written, the ones it has not
 * told its host of included. It compares version numbers, so it costs the same
 * on a document of any length.
 */
export const holdsUnwrittenChanges = (
  editor: Pick<SnapshotEditor, "hasPendingChanges"> | null,
): boolean => editor?.hasPendingChanges() === true;

/**
 * The document as the editor shows it, for the person to keep. It is stored
 * nowhere, so it changes nothing about what the server lacks: `getDocx` writes
 * what `save` writes, and leaves the editor's changes unsaved.
 */
export const writeDocumentCopy = async (
  editor: CopyWriter | null,
  source?: {
    buffer: ArrayBuffer | undefined;
    shapesAllowed: boolean | undefined;
    changed: boolean;
  },
): Promise<ArrayBuffer | null> => {
  if (
    source &&
    (source.shapesAllowed === false ||
      (source.shapesAllowed === undefined &&
        !source.changed &&
        !holdsUnwrittenChanges(editor)))
  ) {
    return source.buffer ?? null;
  }
  return (await editor?.getEditor()?.getDocx({ mode: "full" })) ?? null;
};

type WatchedEditor = Pick<SnapshotEditor, "hasPendingChanges">;

type DocumentReader = Pick<SnapshotEditor, "getDocument">;

const containsTextBox = (value: unknown): boolean => {
  if (typeof value === "string") {
    return value.includes("txbxContent");
  }
  if (
    value === null ||
    typeof value !== "object" ||
    ArrayBuffer.isView(value)
  ) {
    return false;
  }
  if (
    "type" in value &&
    (value.type === "textBox" ||
      (value.type === "shape" &&
        "textBody" in value &&
        value.textBody !== undefined &&
        value.textBody !== null))
  ) {
    return true;
  }
  if (Array.isArray(value)) {
    return value.some(containsTextBox);
  }
  const children: Iterable<unknown> =
    value instanceof Map || value instanceof Set
      ? value.values()
      : Object.values(value);
  for (const child of children) {
    if (containsTextBox(child)) {
      return true;
    }
  }
  return false;
};

const hasBoxFreeStories = (editor: DocumentReader): boolean =>
  Result.try(() => {
    const pkg = editor.getDocument?.()?.package;
    if (!pkg || !Array.isArray(pkg.document.content)) {
      return false;
    }
    const { document, headers, footers, footnotes, endnotes } = pkg;
    if (
      (headers !== undefined && !(headers instanceof Map)) ||
      (footers !== undefined && !(footers instanceof Map)) ||
      (footnotes !== undefined && !Array.isArray(footnotes)) ||
      (endnotes !== undefined && !Array.isArray(endnotes))
    ) {
      return false;
    }
    return !containsTextBox([document, headers, footers, footnotes, endnotes]);
  }).unwrapOr(false);

export type DocumentRecord = {
  canSaveSelectively: (editor: DocumentReader) => boolean;
  revision: () => number;
  /** The ref callback of the editor that shows the document. */
  attachEditor: (editor: WatchedEditor | null) => (() => void) | undefined;
  markUnsaved: () => void;
  /** Only `storeEditorDocument` knows that this is so. */
  markStored: () => void;
  /** A session opens, with the document as the server has it. */
  begin: () => void;
  /** The session is over, and nothing of it is left to store. */
  end: () => void;
  /** Whether the document holds something the server does not have. */
  holdsUnsavedWork: () => boolean;
};

/** Keeps whether the server has the document an editor shows. */
export const createDocumentRecord = (
  onChange: (isUnsaved: boolean) => void,
): DocumentRecord => {
  let attached: WatchedEditor | null = null;
  let requiresFullWrite = false;
  let isOpen = false;
  let revision = 0;
  let isUnsaved = false;
  const mark = (next: boolean) => {
    revision += 1;
    isUnsaved = next;
    onChange(next);
  };
  return {
    revision: () => revision,
    attachEditor: (editor) => {
      attached = editor;
      if (editor === null) {
        return undefined;
      }
      // React takes the editor away before the cleanup that decides whether
      // the session ends, so what it still held is kept here.
      return () => {
        attached = null;
        if (isOpen && holdsUnwrittenChanges(editor)) {
          mark(true);
        }
      };
    },
    markUnsaved: () => mark(true),
    markStored: () => {
      // An editor that left during the upload can no longer say whether it
      // held anything newer.
      if (attached !== null) {
        mark(false);
      }
    },
    canSaveSelectively: (editor) => {
      // Paste can introduce a box. A later selective write can reuse the
      // original box XML even after a full write, so only reset on open.
      requiresFullWrite ||= !hasBoxFreeStories(editor);
      return !requiresFullWrite;
    },
    begin: () => {
      requiresFullWrite = false;
      isOpen = true;
      mark(false);
    },
    end: () => {
      isOpen = false;
      mark(false);
    },
    holdsUnsavedWork: () => isUnsaved || holdsUnwrittenChanges(attached),
  };
};

/**
 * What the server lacks of the document: nothing, what the snapshot's own
 * buffer holds, or changes newer than that buffer.
 */
export type UnsavedPart = "nothing" | "written" | "newer";

/** What became of the text of a document the editor could not write. */
export type UnwrittenText =
  /**
   * The server keeps it as a copy beside the document. `end` leaves a session
   * the server had already given up, which has nothing left to finish.
   */
  | { type: "kept"; end: (() => void) | null | { ask: () => void } }
  /** Only this window has it. */
  | { type: "onScreen"; error: Error }
  /** Only this window has it, and the server will not take it from here. */
  | { type: "recover"; recover: () => Promise<boolean> };

export type SnapshotResult =
  /** What the server said of the document, and what it lacks of it now. */
  | {
      type: "answered";
      buffer: ArrayBuffer;
      checkpoint: CheckpointOutcome;
      unsaved: UnsavedPart;
    }
  /**
   * The document was not stored: the editor could not write it, or the server
   * refused it, as `checkpoint` then says.
   */
  | {
      type: "unwritten";
      text: UnwrittenText;
      checkpoint: CheckpointOutcome | null;
    }
  /** It was stored, and the editor holds newer changes by now, or left. */
  | { type: "superseded" }
  /** The session or the document moved on: it says nothing of either now. */
  | { type: "outdated" };

/** What storing a document tells of it and asks about it. */
export type SnapshotRecord = Pick<
  DocumentRecord,
  "canSaveSelectively" | "holdsUnsavedWork" | "markStored" | "markUnsaved"
>;

type StoreEditorDocumentOptions<TContent> = {
  editor: SnapshotEditor;
  record: SnapshotRecord;
  /** Whether the editor has told of a change since this began. */
  wasChanged: () => boolean;
  /** Reads what the server is told of the document beside its bytes. */
  captureContent: () => TContent;
  /** Keeps the text another way when the document cannot be written. */
  keepUnwritten: (buffer?: ArrayBuffer) => Promise<UnwrittenText | null>;
  /** Null once the session the document belongs to is no longer open. */
  upload: (
    buffer: ArrayBuffer,
    content: TContent,
  ) => Promise<CheckpointOutcome | null>;
};

/**
 * Writes the document as the editor shows it and stores it. The editor tells
 * its host of a change some time after it was made, and calls its changes saved
 * once it has written them. So the editor is read on both sides: before the
 * write, because the document stays unsaved until the server answers, and after
 * the answer, because what was typed meanwhile is not part of it.
 */
export const storeEditorDocument = async <TContent>({
  editor,
  record,
  wasChanged,
  captureContent,
  keepUnwritten,
  upload,
}: StoreEditorDocumentOptions<TContent>): Promise<SnapshotResult> => {
  if (holdsUnwrittenChanges(editor)) {
    record.markUnsaved();
  }
  // The editor takes the document when it is asked and writes it afterwards, so
  // what goes with the bytes is read in this same step.
  const writing = editor.save({ selective: record.canSaveSelectively(editor) });
  const content = captureContent();
  const buffer = await writing;
  if (!buffer) {
    // The document itself still lacks the text, kept or not.
    // A failed write leaves hasPendingChanges true even for the state just
    // kept. The immutable document changes immediately, before onChange.
    const shown = () => editor.getEditorRef?.()?.getState()?.doc;
    const before = shown();
    const text = await keepUnwritten();
    if (text === null) {
      return { type: "outdated" };
    }
    if (wasChanged() || shown() !== before) {
      record.markUnsaved();
      return { type: "superseded" };
    }
    return { type: "unwritten", text, checkpoint: null };
  }
  const checkpoint = await upload(buffer, content);
  if (checkpoint === null) {
    return { type: "outdated" };
  }
  const isNewer = wasChanged() || holdsUnwrittenChanges(editor);
  if (isNewer) {
    record.markUnsaved();
  } else if (checkpoint.type === "saved") {
    record.markStored();
  }
  if (
    !isNewer &&
    (checkpoint.type === "recover" ||
      (checkpoint.type === "refused" && checkpoint.error.status !== 401))
  ) {
    // The file is complete. Keep those exact bytes rather than rebuilding
    // them from an editor that may already show the next change.
    const text = await keepUnwritten(buffer);
    if (text === null) {
      return { type: "outdated" };
    }
    if (wasChanged() || holdsUnwrittenChanges(editor)) {
      record.markUnsaved();
      return { type: "superseded" };
    }
    return { type: "unwritten", text, checkpoint };
  }
  const isUnsaved = isNewer || record.holdsUnsavedWork();
  if (checkpoint.type === "saved" && isUnsaved) {
    return { type: "superseded" };
  }
  const written = isUnsaved ? "written" : "nothing";
  return {
    type: "answered",
    buffer,
    checkpoint,
    unsaved: isNewer ? "newer" : written,
  };
};
