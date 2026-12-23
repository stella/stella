import type { DocxEditorRef } from "@stll/folio-react";

import type { DraftSuggestion } from "./docx-draft-suggestions";
import type { AutosaveStatus } from "./docx-edit-mode.logic";
import type { CheckpointOutcome } from "./use-edit-session.logic";

// A superseded snapshot may neither acknowledge newer edits nor finalize.
type WriteSnapshot = (
  buffer: ArrayBuffer,
) => Promise<CheckpointOutcome | { type: "superseded" } | null>;
export type FinishAfterDrain = (
  prepare: () => WriteSnapshot | null,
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
  markDirty: () => void;
  /** Starts reading which suggestions the snapshot about to be taken holds. */
  captureSuggestions: () => () => readonly DraftSuggestion[];
  saveCheckpoint: (
    buffer: ArrayBuffer,
    suggestions: readonly DraftSuggestion[],
  ) => Promise<CheckpointOutcome>;
  setAutosaveStatus: (status: AutosaveStatus) => void;
};

// Capture before serialization so a reconnect or session change during
// ref.save() counts the same as one during the upload.
export const prepareSnapshot = ({
  owner,
  mode,
  connection,
  changeRevision,
  markDirty,
  captureSuggestions,
  saveCheckpoint,
  setAutosaveStatus,
}: CheckpointWriterOptions): WriteSnapshot => {
  const generation = owner.generation;
  const revision = changeRevision.current;
  const readSuggestions = captureSuggestions();
  // A close can stop before it has bytes to upload. Preserve any armed
  // retry until the upload actually starts.
  if (mode === "autosave") {
    owner.retryAfter = null;
  }
  return async (buffer) => {
    const suggestions = readSuggestions();
    if (owner !== connection.current) {
      return null;
    }
    if (mode === "final") {
      setAutosaveStatus("syncing");
    }
    owner.retryAfter = null;
    const outcome = await saveCheckpoint(buffer, suggestions);
    if (owner !== connection.current) {
      return null;
    }
    if (outcome.type === "unreachable") {
      owner.retryAfter = generation;
      return outcome;
    }
    if (revision !== changeRevision.current) {
      // Acknowledging an older snapshot must not clear the unload guard.
      markDirty();
      return mode === "final" && outcome.type === "saved"
        ? { type: "superseded" }
        : null;
    }
    return outcome;
  };
};

// Folio can deliver the last change notification after the locked snapshot
// was taken. Re-read once under the same lock only after a successful upload.
// A second invalidation leaves the editor open with its dirty guard intact.
const FINAL_SNAPSHOT_LIMIT = 2;

export const checkpointBeforeLeave = async (
  prepare: Parameters<FinishAfterDrain>[0],
  editorRef: { readonly current: Pick<DocxEditorRef, "save"> | null },
  onUnavailable: (reason: "editorUnmounted" | "serializeFailed") => void,
) => {
  for (let attempt = 0; attempt < FINAL_SNAPSHOT_LIMIT; attempt++) {
    const write = prepare();
    if (!write) {
      return null;
    }
    const editor = editorRef.current;
    if (!editor) {
      onUnavailable("editorUnmounted");
      return null;
    }
    const buffer = await editor.save({ selective: true });
    if (!buffer) {
      onUnavailable("serializeFailed");
      return null;
    }
    const checkpoint = await write(buffer);
    if (!checkpoint) {
      return null;
    }
    if (checkpoint.type !== "superseded") {
      return { buffer, checkpoint };
    }
  }
  return null;
};
