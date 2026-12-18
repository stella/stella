import { useRef, useState } from "react";
import type { RefObject } from "react";
import { flushSync } from "react-dom";

import { useDebouncedCallback } from "use-debounce";

import type { DocxEditorRef } from "@stll/folio-react";
import {
  useExternalSyncEffect,
  useLatestCallback,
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
  setAutosaveStatus: (status: AutosaveStatus) => void;
  timingSurface: DocumentTimingSurface;
};

/**
 * Checkpoints local edits to the edit session: after typing settles, on
 * Cmd/Ctrl+S, and on demand before a handoff. Collaborative editing persists
 * through the room instead and only tracks the pending status here.
 */
export const useDocxCheckpointAutosave = ({
  editorRef,
  hasSessionChangesRef,
  isCollaborativeEditing,
  isUnlocked,
  markDirty,
  saveCheckpoint,
  setAutosaveStatus,
  timingSurface,
}: UseDocxCheckpointAutosaveOptions) => {
  const cancelChangeCheckpointRef = useRef<(() => void) | null>(null);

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
  const retryWhenOnline = useRef(false);
  const runCheckpointSave = useLatestCallback(async () => {
    if (isCollaborativeEditing) {
      // The Hocuspocus provider streams Yjs updates; materializing DOCX in the
      // browser is no longer part of the collaboration persistence path.
      return;
    }

    const ref = editorRef.current;
    if (!ref) {
      return;
    }
    retryWhenOnline.current = false;
    const revision = changeRevision.current;
    setAutosaveStatus("syncing");
    const timer = startKeyActionTimer(getAnalytics(), {
      action: "document-save",
      surface: timingSurface,
    });
    const buffer = await ref.save({ selective: true });
    const outcome = buffer ? await saveCheckpoint(buffer) : null;
    const saved = outcome?.type === "saved";
    // Only a confirmed checkpoint is a round trip; a failed or released save
    // ends early and would read as fast.
    if (saved) {
      timer.finish();
    } else {
      timer.cancel();
    }
    if (revision !== changeRevision.current) {
      // Acknowledging an older snapshot must not clear the unload guard.
      markDirty();
      return;
    }
    retryWhenOnline.current = outcome?.type === "unreachable";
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
  const [isClosing, setIsClosing] = useState(false);
  const closing = useRef<Promise<boolean> | null>(null);
  const triggerCheckpointSave = useLatestCallback(async () => {
    if (closing.current && (await closing.current)) {
      return;
    }
    const checkpoint = enqueueCheckpoint();
    lastCheckpoint.current = checkpoint;
    await checkpoint;
  });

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

  // The session queue sees a checkpoint only after the editor has serialized
  // it. Wait for the latest trigger (including a coalesced trailing save)
  // before taking the final snapshot or releasing the session token.
  const finishAfterCheckpoints = async (finish: () => Promise<boolean>) => {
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
      if (retryWhenOnline.current) {
        clearQueuedChangeCheckpoint();
        saveChangeCheckpoint();
      }
    };
    const flushOnHide = () => {
      if (
        document.visibilityState === "hidden" &&
        (retryWhenOnline.current ||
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
    changeRevision.current += 1;
    hasSessionChangesRef.current = true;
    markDirty();
    setAutosaveStatus("pending");
    queueChangeCheckpointSave();
  };

  return {
    finishAfterCheckpoints,
    flushPendingChanges,
    handleChange,
    isClosing,
  };
};
