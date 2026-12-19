import { useRef, useState } from "react";
import type { RefObject } from "react";
import { flushSync } from "react-dom";

import type { DocxEditorRef } from "@stll/folio-react";
import {
  useDebouncedCallback,
  useExternalSyncEffect,
  useLatestCallback,
  useLayoutSyncEffect,
  useMountEffect,
} from "@stll/ui/effects";

import { startKeyActionTimer } from "@/lib/analytics/key-action-timing";
import { getAnalytics } from "@/lib/analytics/provider";
import type { DocumentTimingSurface } from "@/lib/analytics/types";
import { detached } from "@/lib/detached";
import { scheduleIdle } from "@/lib/platform/schedule-idle";

import {
  createTrailingSingleFlight,
  resolveCheckpointAutosaveStatus,
} from "./docx-edit-mode.logic";
import type { AutosaveStatus } from "./docx-edit-mode.logic";
import type { EditSession } from "./use-edit-session";
import type { CheckpointOutcome } from "./use-edit-session.logic";

const CHANGE_CHECKPOINT_DELAY = 2000;
const MAX_CHECKPOINT_WAIT_MS = 10_000;

// A superseded snapshot may neither acknowledge newer edits nor finalize.
type WriteSnapshot = (
  buffer: ArrayBuffer,
) => Promise<CheckpointOutcome | { type: "superseded" } | null>;
export type FinishAfterDrain = (
  prepare: () => WriteSnapshot | null,
) => Promise<boolean>;

type UseDocxCheckpointAutosaveOptions = {
  editorRef: RefObject<Pick<DocxEditorRef, "save"> | null>;
  hasSessionChangesRef: RefObject<boolean>;
  isCollaborativeEditing: boolean;
  isUnlocked: boolean;
  markDirty: () => void;
  saveCheckpoint: EditSession["saveCheckpoint"];
  sessionId: string | null;
  setAutosaveStatus: (status: AutosaveStatus) => void;
  timingSurface: DocumentTimingSurface;
};

type CheckpointConnection = {
  generation: number;
  retryAfter: number | null;
};

// A late failure from a previous session must not arm a retry on its
// replacement, even when both edit the same document.
const useCheckpointConnection = (
  connectionRef: RefObject<CheckpointConnection | null>,
  sessionId: string | null,
) => {
  useLayoutSyncEffect(() => {
    if (sessionId === null) {
      return undefined;
    }
    connectionRef.current = { generation: 0, retryAfter: null };
    return () => {
      connectionRef.current = null;
    };
  }, [connectionRef, sessionId]);
  const needsRetry = useLatestCallback(
    () =>
      connectionRef.current !== null &&
      connectionRef.current.retryAfter !== null,
  );
  const onReconnect = useLatestCallback(() => {
    const owner = connectionRef.current;
    if (!owner) {
      return false;
    }
    owner.generation += 1;
    return owner.retryAfter !== null;
  });
  return { onReconnect, needsRetry };
};

const useCheckpointWriter = ({
  editorRef,
  isCollaborativeEditing,
  isUnlocked,
  markDirty,
  saveCheckpoint,
  sessionId,
  setAutosaveStatus,
  timingSurface,
}: UseDocxCheckpointAutosaveOptions) => {
  // The debounced autosave, the awaitable flush, and the Cmd/Ctrl+S
  // handler all serialize the live editor and persist the buffer.
  // Firing two concurrently raced two `ref.save()` round-trips whose
  // `setAutosaveStatus` writes landed in nondeterministic order (and
  // `flushPendingChanges` cancelled only the queued timer, not an
  // in-flight save). Route every path through one single-flight
  // coordinator: concurrent triggers coalesce into one in-flight
  // save plus one trailing save. `ref.save()` re-snapshots the live
  // document when it runs, so the trailing save captures edits made
  // during the in-flight save (latest wins).
  const changeRevision = useRef(0);
  const connection = useRef<CheckpointConnection | null>(null);
  const { onReconnect, needsRetry } = useCheckpointConnection(
    connection,
    isUnlocked && !isCollaborativeEditing ? sessionId : null,
  );

  // Capture before serialization so a reconnect or session change during
  // ref.save() counts the same as one during the upload.
  const beginCheckpoint = (
    owner: CheckpointConnection,
    mode: "autosave" | "final",
  ): WriteSnapshot => {
    const generation = owner.generation;
    const revision = changeRevision.current;
    // A close can stop before it has bytes to upload. Preserve any armed
    // retry until the upload actually starts.
    if (mode === "autosave") {
      owner.retryAfter = null;
    }
    return async (buffer) => {
      if (owner !== connection.current) {
        return null;
      }
      if (mode === "final") {
        setAutosaveStatus("syncing");
      }
      owner.retryAfter = null;
      const outcome = await saveCheckpoint(buffer);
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

  const runCheckpointSave = useLatestCallback(async () => {
    const owner = connection.current;
    // Moving to full view can flush while the session already has credentials
    // but the editor still displays the preview, before a resumed draft loads.
    if (!owner) {
      return;
    }

    const ref = editorRef.current;
    if (!ref) {
      // Keep the retry armed for a future event, without spinning while the
      // editor is unavailable.
      if (owner.retryAfter !== null) {
        owner.retryAfter = owner.generation;
      }
      return;
    }
    const write = beginCheckpoint(owner, "autosave");
    const revision = changeRevision.current;
    setAutosaveStatus("syncing");
    const timer = startKeyActionTimer(getAnalytics(), {
      action: "document-save",
      surface: timingSurface,
    });
    const buffer = await ref.save({ selective: true });
    const outcome = buffer ? await write(buffer) : null;
    const saved = outcome?.type === "saved";
    // Only a confirmed checkpoint is a round trip; a failed or released save
    // ends early and would read as fast.
    if (saved) {
      timer.finish();
    } else {
      timer.cancel();
    }
    if (
      owner !== connection.current ||
      revision !== changeRevision.current ||
      (buffer && !outcome)
    ) {
      return;
    }
    setAutosaveStatus(
      resolveCheckpointAutosaveStatus({
        buffer: buffer ?? null,
        checkpointSaved: saved,
      }),
    );
  });

  const reportCheckpointSaveError = useLatestCallback((error: unknown) => {
    getAnalytics().captureError(error, {
      fingerprintKey: "useDocxCheckpointAutosave:failure",
      scope: {
        type: "handler",
        handlerId: "useDocxCheckpointAutosave:failure",
      },
    });
    setAutosaveStatus("failed");
  });

  // Keep the in-flight and trailing requests together across rerenders.
  const [enqueueCheckpoint] = useState(() =>
    createTrailingSingleFlight({
      run: runCheckpointSave,
      onError: reportCheckpointSaveError,
    }),
  );
  const lastCheckpoint = useRef<Promise<void> | null>(null);
  const closing = useRef<{
    result: Promise<boolean>;
    waitingForCheckpoint: boolean;
  } | null>(null);
  const triggerCheckpointSave = useLatestCallback(async () => {
    if (closing.current) {
      closing.current.waitingForCheckpoint = true;
      if (await closing.current.result) {
        return;
      }
    }
    // The browser may have announced recovery before the upload reported
    // failure. Only the last waiter may retry, once per newer online event.
    // A trailing checkpoint or the final snapshot already owns newer work.
    const owner = connection.current;
    for (;;) {
      const checkpoint = enqueueCheckpoint();
      lastCheckpoint.current = checkpoint;
      await checkpoint;
      if (
        !owner ||
        owner !== connection.current ||
        owner.retryAfter === null ||
        owner.retryAfter === owner.generation ||
        lastCheckpoint.current !== checkpoint ||
        closing.current
      ) {
        return;
      }
    }
  });

  const [isClosing, setIsClosing] = useState(false);
  // The session queue sees a checkpoint only after the editor has serialized
  // it. Wait for the latest trigger (including a coalesced trailing save)
  // before taking the final snapshot or releasing the session token.
  const finishAfterCheckpoints = async (
    finish: FinishAfterDrain,
    clearQueuedChangeCheckpoint: () => void,
  ) => {
    if (closing.current) {
      return await closing.current.result;
    }
    const owner = connection.current;
    clearQueuedChangeCheckpoint();
    const pending = lastCheckpoint.current ?? Promise.resolve();
    const result = pending
      .then(async () => {
        // Commit the input lock before the editor snapshots its final bytes.
        // The session enters its saving state only after that upload finishes.
        if (owner !== connection.current) {
          return false;
        }
        flushSync(() => setIsClosing(true));
        const finished = await finish(() =>
          owner && owner === connection.current
            ? beginCheckpoint(owner, "final")
            : null,
        );
        if (finished) {
          clearQueuedChangeCheckpoint();
        }
        return finished;
      })
      .finally(() => {
        closing.current = null;
        setIsClosing(false);
      });
    const close = { result, waitingForCheckpoint: false };
    closing.current = close;
    const finished = await result;
    if (
      !finished &&
      !close.waitingForCheckpoint &&
      owner &&
      owner === connection.current &&
      owner.retryAfter !== null &&
      owner.retryAfter !== owner.generation
    ) {
      // A pending handoff already retries after a refused close. Otherwise
      // catch up with the missed reconnect without retrying finalization.
      detached(
        triggerCheckpointSave(),
        "docx-browser-editor.trigger-checkpoint-save",
      );
    }
    return finished;
  };

  const markChanged = () => {
    changeRevision.current += 1;
  };
  return {
    markChanged,
    needsRetry,
    onReconnect,
    finishAfterCheckpoints,
    isClosing,
    triggerCheckpointSave,
  };
};

/**
 * Checkpoints local edits to the edit session: after typing settles, on
 * Cmd/Ctrl+S, and on demand before a handoff. Collaborative editing persists
 * through the room instead and only tracks the pending status here.
 */
export const useDocxCheckpointAutosave = (
  options: UseDocxCheckpointAutosaveOptions,
) => {
  const {
    hasSessionChangesRef,
    isCollaborativeEditing,
    isUnlocked,
    markDirty,
    setAutosaveStatus,
  } = options;
  const {
    markChanged,
    needsRetry,
    onReconnect,
    finishAfterCheckpoints,
    isClosing,
    triggerCheckpointSave,
  } = useCheckpointWriter(options);
  const cancelChangeCheckpointRef = useRef<(() => void) | null>(null);
  const saveChangeCheckpoint = useLatestCallback(() => {
    detached(
      triggerCheckpointSave(),
      "docx-browser-editor.trigger-checkpoint-save",
    );
  });

  // The checkpoint waits for the typing to stop, then for the main thread to
  // be idle. `useDebouncedCallback` owns the first wait; the idle handle is
  // not a debounce and stays a ref, because the cancel path has to reach it.
  const queueChangeCheckpointSave = useDebouncedCallback(
    () => {
      if (cancelChangeCheckpointRef.current) {
        return;
      }
      cancelChangeCheckpointRef.current = scheduleIdle(
        () => {
          cancelChangeCheckpointRef.current = null;
          saveChangeCheckpoint();
        },
        { timeout: 2000 },
      );
    },
    CHANGE_CHECKPOINT_DELAY,
    { maxWait: MAX_CHECKPOINT_WAIT_MS },
  );

  const clearQueuedChangeCheckpoint = useLatestCallback(() => {
    queueChangeCheckpointSave.cancel();
    cancelChangeCheckpointRef.current?.();
    cancelChangeCheckpointRef.current = null;
  });

  // Awaitable variant of `saveChangeCheckpoint` for callers that
  // need to wait for the round-trip before navigating (e.g. the
  // sidepeek → full view handoff). Cancels the queued debounced
  // checkpoint so we don't fire it twice; the coordinator coalesces
  // an already in-flight save into the trailing run this awaits.
  const flushPendingChanges = async () => {
    clearQueuedChangeCheckpoint();
    await triggerCheckpointSave();
  };

  // Cmd+S / Ctrl+S checkpoints only while the document is actively editable.
  useExternalSyncEffect(() => {
    if (!isUnlocked) {
      return undefined;
    }

    const handler = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.key !== "s") {
        return;
      }

      e.preventDefault();
      clearQueuedChangeCheckpoint();
      detached(
        triggerCheckpointSave(),
        "docx-browser-editor.trigger-checkpoint-save",
      );
    };
    const retry = () => {
      if (onReconnect()) {
        clearQueuedChangeCheckpoint();
        saveChangeCheckpoint();
      }
    };
    const flushOnHide = () => {
      if (
        document.visibilityState === "hidden" &&
        (needsRetry() ||
          queueChangeCheckpointSave.isPending() ||
          cancelChangeCheckpointRef.current)
      ) {
        clearQueuedChangeCheckpoint();
        saveChangeCheckpoint();
      }
    };
    window.addEventListener("online", retry);
    document.addEventListener("keydown", handler);
    document.addEventListener("visibilitychange", flushOnHide);
    return () => {
      window.removeEventListener("online", retry);
      document.removeEventListener("keydown", handler);
      document.removeEventListener("visibilitychange", flushOnHide);
    };
  }, [
    clearQueuedChangeCheckpoint,
    isUnlocked,
    needsRetry,
    onReconnect,
    queueChangeCheckpointSave,
    saveChangeCheckpoint,
    triggerCheckpointSave,
  ]);

  useMountEffect(() => () => {
    clearQueuedChangeCheckpoint();
  });

  const handleChange = () => {
    if (!isUnlocked) {
      return;
    }

    // A remote render also fires onChange. The room tracks local edits
    // through the canonical controller's pending batches.
    if (isCollaborativeEditing) {
      return;
    }
    markChanged();
    hasSessionChangesRef.current = true;
    markDirty();
    setAutosaveStatus("pending");
    queueChangeCheckpointSave();
  };

  return {
    finishAfterCheckpoints: async (finish: FinishAfterDrain) =>
      await finishAfterCheckpoints(finish, clearQueuedChangeCheckpoint),
    flushPendingChanges,
    handleChange,
    isClosing,
  };
};
