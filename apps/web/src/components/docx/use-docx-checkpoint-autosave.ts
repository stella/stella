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

const CHANGE_CHECKPOINT_DELAY = 2000;
const MAX_CHECKPOINT_WAIT_MS = 10_000;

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
  // A late failure from a previous session must not arm a retry on its
  // replacement, even when both edit the same document.
  const connection = useRef<{
    generation: number;
    retryAfter: number | null;
  } | null>(null);
  useLayoutSyncEffect(() => {
    if (!isUnlocked || isCollaborativeEditing || sessionId === null) {
      return undefined;
    }
    connection.current = { generation: 0, retryAfter: null };
    return () => {
      connection.current = null;
    };
  }, [isCollaborativeEditing, isUnlocked, sessionId]);

  const runCheckpointSave = useLatestCallback(async () => {
    const owner = connection.current;
    if (isCollaborativeEditing) {
      // The Hocuspocus provider streams Yjs updates; materializing DOCX in the
      // browser is no longer part of the collaboration persistence path.
      return;
    }

    const ref = editorRef.current;
    if (!ref) {
      // Keep the retry armed for a future event, without spinning while the
      // editor is unavailable.
      if (owner && owner.retryAfter !== null) {
        owner.retryAfter = owner.generation;
      }
      return;
    }
    const generation = owner?.generation ?? 0;
    if (owner) {
      owner.retryAfter = null;
    }
    const revision = changeRevision.current;
    setAutosaveStatus("syncing");
    const timer = startKeyActionTimer(getAnalytics(), {
      action: "document-save",
      surface: timingSurface,
    });
    const buffer = await ref.save({ selective: true });
    if (owner !== connection.current) {
      timer.cancel();
      return;
    }
    const outcome = buffer ? await saveCheckpoint(buffer) : null;
    const saved = outcome?.type === "saved";
    // Only a confirmed checkpoint is a round trip; a failed or released save
    // ends early and would read as fast.
    if (saved) {
      timer.finish();
    } else {
      timer.cancel();
    }
    if (owner !== connection.current) {
      return;
    }
    if (revision !== changeRevision.current) {
      // Acknowledging an older snapshot must not clear the unload guard.
      markDirty();
      return;
    }
    if (owner && outcome?.type === "unreachable") {
      owner.retryAfter = generation;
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
  const closing = useRef<Promise<boolean> | null>(null);
  const triggerCheckpointSave = useLatestCallback(async () => {
    if (closing.current && (await closing.current)) {
      return;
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
    finish: () => Promise<boolean>,
    clearQueuedChangeCheckpoint: () => void,
  ) => {
    if (closing.current) {
      return await closing.current;
    }
    clearQueuedChangeCheckpoint();
    const pending = lastCheckpoint.current ?? Promise.resolve();
    const result = pending
      .then(async () => {
        // Commit the input lock before the editor snapshots its final bytes.
        // The session enters its saving state only after that upload finishes.
        flushSync(() => setIsClosing(true));
        const finished = await finish();
        if (finished) {
          clearQueuedChangeCheckpoint();
        }
        return finished;
      })
      .finally(() => {
        closing.current = null;
        setIsClosing(false);
      });
    closing.current = result;
    return await result;
  };

  const markChanged = () => {
    changeRevision.current += 1;
  };
  const needsRetry = useLatestCallback(
    () => connection.current !== null && connection.current.retryAfter !== null,
  );
  const onReconnect = useLatestCallback(() => {
    const owner = connection.current;
    if (!owner) {
      return false;
    }
    owner.generation += 1;
    return owner.retryAfter !== null;
  });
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
    finishAfterCheckpoints: async (finish: () => Promise<boolean>) =>
      await finishAfterCheckpoints(finish, clearQueuedChangeCheckpoint),
    flushPendingChanges,
    handleChange,
    isClosing,
  };
};
