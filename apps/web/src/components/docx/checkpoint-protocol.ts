import { panic } from "better-result";

import type { AutosaveStatus } from "./docx-edit-mode.logic";
import { takeEditorSnapshot } from "./editor-snapshot";
import type { SnapshotEditor } from "./editor-snapshot";
import type { CheckpointOutcome } from "./use-edit-session.logic";

type SnapshotResult =
  | { type: "answered"; buffer: ArrayBuffer; checkpoint: CheckpointOutcome }
  /** The editor could not write the document. */
  | { type: "unwritten" }
  /** It was stored, and may neither acknowledge newer edits nor finalize. */
  | { type: "superseded" }
  /** The session or the document moved on: it says nothing of either now. */
  | { type: "outdated" };

/** Writes the editor's document and checkpoints it. */
type CheckpointSnapshot = (editor: SnapshotEditor) => Promise<SnapshotResult>;
export type FinishAfterDrain = (
  prepare: () => CheckpointSnapshot | null,
) => Promise<boolean>;

export type CheckpointConnection = {
  generation: number;
  retryAfter: number | null;
};

type CheckpointWriterOptions = {
  owner: CheckpointConnection;
  mode: "autosave" | "final";
  connection: { readonly current: CheckpointConnection | null };
  changeRevision: { readonly current: number };
  markUnsaved: () => void;
  saveCheckpoint: (buffer: ArrayBuffer) => Promise<CheckpointOutcome>;
  setAutosaveStatus: (status: AutosaveStatus) => void;
};

// Capture before serialization so a reconnect or session change while the
// editor writes counts the same as one during the upload.
export const prepareSnapshot = ({
  owner,
  mode,
  connection,
  changeRevision,
  markUnsaved,
  saveCheckpoint,
  setAutosaveStatus,
}: CheckpointWriterOptions): CheckpointSnapshot => {
  const generation = owner.generation;
  const revision = changeRevision.current;
  // A close can stop before it has bytes to upload. Preserve any armed
  // retry until the upload actually starts.
  if (mode === "autosave") {
    owner.retryAfter = null;
  }
  return async (editor) => {
    const buffer = await takeEditorSnapshot(editor, markUnsaved);
    if (!buffer) {
      return { type: "unwritten" };
    }
    if (owner !== connection.current) {
      return { type: "outdated" };
    }
    if (mode === "final") {
      setAutosaveStatus("syncing");
    }
    owner.retryAfter = null;
    const checkpoint = await saveCheckpoint(buffer);
    if (owner !== connection.current) {
      return { type: "outdated" };
    }
    if (checkpoint.type === "unreachable") {
      owner.retryAfter = generation;
      return { type: "answered", buffer, checkpoint };
    }
    if (revision !== changeRevision.current) {
      // Acknowledging an older snapshot must not clear the unload guard.
      markUnsaved();
      return {
        type: checkpoint.type === "saved" ? "superseded" : "outdated",
      };
    }
    return { type: "answered", buffer, checkpoint };
  };
};

// Folio can deliver the last change notification after the locked snapshot
// was taken. Re-read once under the same lock only after a successful upload.
// A second invalidation leaves the editor open with its dirty guard intact.
const FINAL_SNAPSHOT_LIMIT = 2;

export const checkpointBeforeLeave = async (
  prepare: Parameters<FinishAfterDrain>[0],
  editorRef: { readonly current: SnapshotEditor | null },
  onUnavailable: (reason: "editorUnmounted" | "serializeFailed") => void,
) => {
  for (let attempt = 0; attempt < FINAL_SNAPSHOT_LIMIT; attempt++) {
    const checkpointSnapshot = prepare();
    if (!checkpointSnapshot) {
      return null;
    }
    const editor = editorRef.current;
    if (!editor) {
      onUnavailable("editorUnmounted");
      return null;
    }
    const result = await checkpointSnapshot(editor);
    switch (result.type) {
      case "answered":
        return result;
      case "superseded":
        break;
      case "unwritten":
        onUnavailable("serializeFailed");
        return null;
      case "outdated":
        return null;
      default:
        result satisfies never;
        return panic("Unhandled snapshot result");
    }
  }
  return null;
};
