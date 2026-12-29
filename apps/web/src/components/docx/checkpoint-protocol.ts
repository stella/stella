import { panic } from "better-result";

import { APIError } from "@/lib/errors/api";

import type { DraftCapture, DraftSuggestion } from "./docx-draft-suggestions";
import type { AutosaveStatus } from "./docx-edit-mode.logic";
import { storeEditorDocument } from "./editor-snapshot";
import type {
  SnapshotEditor,
  SnapshotRecord,
  SnapshotResult,
  UnwrittenText,
} from "./editor-snapshot";
import type { CheckpointOutcome } from "./use-edit-session.logic";

/** Writes the editor's document and checkpoints it. */
type CheckpointSnapshot = (editor: SnapshotEditor) => Promise<SnapshotResult>;
export type FinishAfterDrain = (
  prepare: () => CheckpointSnapshot | null,
) => Promise<boolean>;

/**
 * Ends the session a leave is asked for, after its saves. `decisions` are the
 * review decisions still on their way, which the last save waits for. False
 * when the session was replaced or went with its page meanwhile.
 */
export type FinishAfterCheckpoints = (
  finish: FinishAfterDrain,
  decisions?: Promise<unknown>,
) => Promise<boolean>;

export type CheckpointConnection = {
  generation: number;
  retryAfter: number | null;
  /** A 401 waits for a new session, never a timer or an online event. */
  waitingForSignIn: boolean;
  /** Saves in a row whose text no server confirmed; they space the retries. */
  failures: number;
  /**
   * How long the server wants to be left alone after it turned the last save
   * away, zero when it named no time; null when it did not turn one away.
   */
  askedWaitMs: number | null;
};

/** Whether a reconnect can send the waiting save straight away. */
export const resumeCheckpoint = (
  owner: CheckpointConnection | null,
  source: "member" | "online",
  schedule: () => void,
): boolean => {
  if (!owner || (owner.waitingForSignIn && source === "online")) {
    return false;
  }
  const signedBackIn = owner.waitingForSignIn;
  // The member is back even if the editor is still mounting.
  owner.waitingForSignIn = false;
  if (owner.askedWaitMs !== null) {
    // A refused copy can leave both a sign-in and a server pause pending.
    // Resume the suspended timer once without shortening the pause.
    if (signedBackIn) {
      schedule();
    }
    return false;
  }
  owner.generation += 1;
  return owner.retryAfter !== null;
};

type CheckpointWriterOptions = {
  owner: CheckpointConnection;
  mode: "autosave" | "final";
  connection: { readonly current: CheckpointConnection | null };
  changeRevision: { readonly current: number };
  record: SnapshotRecord;
  /** Reads what the document the editor just took holds. */
  captureContent: () => DraftCapture;
  keepUnwritten: (buffer?: ArrayBuffer) => Promise<UnwrittenText>;
  saveCheckpoint: (
    buffer: ArrayBuffer,
    suggestions: readonly DraftSuggestion[],
  ) => Promise<CheckpointOutcome>;
  setAutosaveStatus: (status: AutosaveStatus) => void;
};

// Capture before serialization so a reconnect or session change while the
// editor writes counts the same as one during the upload.
export const prepareSnapshot = ({
  owner,
  mode,
  connection,
  changeRevision,
  record,
  captureContent,
  keepUnwritten,
  saveCheckpoint,
  setAutosaveStatus,
}: CheckpointWriterOptions): CheckpointSnapshot => {
  const generation = owner.generation;
  const revision = changeRevision.current;
  // A close can stop before it has bytes to upload. Preserve any armed
  // retry until the upload actually starts.
  if (mode === "autosave") {
    owner.retryAfter = null;
    owner.askedWaitMs = null;
  }
  return async (editor) => {
    const taken: { copy: DraftCapture | null } = { copy: null };
    const storing = storeEditorDocument({
      editor,
      record,
      wasChanged: () => revision !== changeRevision.current,
      captureContent: () => {
        const copy = captureContent();
        taken.copy = copy;
        return copy;
      },
      keepUnwritten: async (buffer) => {
        if (owner !== connection.current) {
          return null;
        }
        const text = await keepUnwritten(buffer);
        return owner === connection.current ? text : null;
      },
      upload: async (buffer, { noteStored, suggestions }) => {
        if (owner !== connection.current) {
          return null;
        }
        if (mode === "final") {
          setAutosaveStatus("syncing");
        }
        owner.retryAfter = null;
        owner.askedWaitMs = null;
        const checkpoint = await saveCheckpoint(buffer, suggestions);
        if (checkpoint.type === "saved") {
          noteStored();
        }
        if (owner !== connection.current) {
          return null;
        }
        owner.waitingForSignIn =
          checkpoint.type === "refused" && checkpoint.error.status === 401;
        if (owner.waitingForSignIn) {
          owner.retryAfter = generation;
          owner.failures = 0;
        } else if (checkpoint.type === "unreachable") {
          owner.retryAfter = generation;
          owner.failures += 1;
        } else if (checkpoint.type === "busy") {
          // The server was reached, so a reconnect meanwhile changes nothing.
          owner.retryAfter = owner.generation;
          owner.askedWaitMs = checkpoint.retryAfterMs ?? 0;
          owner.failures += 1;
        } else {
          owner.failures = 0;
        }
        return checkpoint;
      },
    });
    const result = await storing.finally(() => taken.copy?.dropUnsent());
    if (
      result.type === "answered" &&
      result.checkpoint.type === "recover" &&
      result.unsaved === "newer"
    ) {
      setAutosaveStatus("failed");
    }
    if (result.type === "superseded") {
      setAutosaveStatus("pending");
    }
    if (result.type === "unwritten" && result.text.type === "onScreen") {
      owner.retryAfter = generation;
      owner.waitingForSignIn =
        APIError.is(result.text.error) && result.text.error.status === 401;
      owner.failures = owner.waitingForSignIn ? 0 : owner.failures + 1;
    }
    return result;
  };
};

// Folio can deliver the last change notification after the locked snapshot
// was taken. Re-read once under the same lock, only where the newest bytes
// decide: after a successful upload, and for a copy the person may be asked to
// give up. A second invalidation of an upload leaves the editor open with its
// dirty guard intact.
const FINAL_SNAPSHOT_LIMIT = 2;

type LeavingSnapshot = Extract<
  SnapshotResult,
  { type: "answered" | "unwritten" }
>;

/** Every answer of the server that is not outdated reaches the caller. */
export const checkpointBeforeLeave = async (
  prepare: Parameters<FinishAfterDrain>[0],
  editorRef: { readonly current: SnapshotEditor | null },
  onEditorUnmounted: () => void,
): Promise<LeavingSnapshot | null> => {
  for (let attempt = 0; attempt < FINAL_SNAPSHOT_LIMIT; attempt++) {
    const checkpointSnapshot = prepare();
    if (!checkpointSnapshot) {
      return null;
    }
    const editor = editorRef.current;
    if (!editor) {
      onEditorUnmounted();
      return null;
    }
    const result = await checkpointSnapshot(editor);
    switch (result.type) {
      case "answered":
        if (
          result.checkpoint.type !== "recover" ||
          result.unsaved !== "newer"
        ) {
          return result;
        }
        break;
      case "superseded":
        break;
      case "unwritten":
        return result;
      case "outdated":
        return null;
      default:
        result satisfies never;
        return panic("Unhandled snapshot result");
    }
  }
  return null;
};
