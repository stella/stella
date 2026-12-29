import { useRef, useState } from "react";
import type { RefObject } from "react";
import { flushSync } from "react-dom";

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
  type CheckpointConnection,
  type FinishAfterCheckpoints,
  type FinishAfterDrain,
  prepareSnapshot,
} from "./checkpoint-protocol";
import { createSaveRetry } from "./checkpoint-retry.logic";
import { captureDraft, useDocxDraftStore } from "./docx-draft-suggestions";
import type { DocxDraft, DraftCapture } from "./docx-draft-suggestions";
import {
  createTrailingSingleFlight,
  resolveCheckpointAutosaveStatus,
} from "./docx-edit-mode.logic";
import type { AutosaveStatus } from "./docx-edit-mode.logic";
import { holdsUnwrittenChanges } from "./editor-snapshot";
import type {
  SnapshotEditor,
  SnapshotRecord,
  UnwrittenText,
} from "./editor-snapshot";
import type { EditSession } from "./use-edit-session";

const CHANGE_CHECKPOINT_DELAY = 2000;
const MAX_CHECKPOINT_WAIT_MS = 10_000;
/** Without an edit session nothing is saved, so nothing is held either. */
const EMPTY_CAPTURE: DraftCapture = {
  suggestions: [],
  noteStored: () => undefined,
  dropUnsent: () => undefined,
};

type UseDocxCheckpointAutosaveOptions = {
  /** The open draft; null while no session is. */
  draft: DocxDraft | null;
  editorRef: RefObject<SnapshotEditor | null>;
  hasSessionChangesRef: RefObject<boolean>;
  isCollaborativeEditing: boolean;
  isUnlocked: boolean;
  /** Keeps the text beside a document that cannot be written. */
  keepUnwritten: (buffer?: ArrayBuffer) => Promise<UnwrittenText>;
  watchMember?: EditSession["watchMember"];
  record: SnapshotRecord;
  saveCheckpoint: EditSession["saveCheckpoint"];
  setAutosaveStatus: (status: AutosaveStatus) => void;
  timingSurface: DocumentTimingSurface;
};

// A late failure from a previous session must not arm a retry on its
// replacement, even when both edit the same document.
const useCheckpointConnection = (
  connectionRef: RefObject<CheckpointConnection | null>,
  draft: DocxDraft | null,
) => {
  useLayoutSyncEffect(() => {
    if (draft === null) {
      return undefined;
    }
    connectionRef.current = {
      generation: 0,
      retryAfter: null,
      waitingForSignIn: false,
      failures: 0,
      askedWaitMs: null,
    };
    return () => {
      connectionRef.current = null;
    };
  }, [connectionRef, draft]);
  const needsRetry = useLatestCallback(
    () =>
      connectionRef.current !== null &&
      connectionRef.current.retryAfter !== null,
  );
  return needsRetry;
};

type FinishOwnedOptions = {
  clearQueuedChangeCheckpoint: () => void;
  finish: FinishAfterDrain;
};

type UseSessionLeaveOptions = {
  connection: RefObject<CheckpointConnection | null>;
  finishOwned: (
    owner: CheckpointConnection | null,
    options: FinishOwnedOptions,
  ) => Promise<boolean>;
  record: Pick<SnapshotRecord, "holdsUnsavedWork">;
  triggerCheckpointSave: () => Promise<void>;
};

type SessionLeaveOptions = FinishOwnedOptions & {
  decisions: Parameters<FinishAfterCheckpoints>[1];
};

/** Whether another session has taken the place of the one `owner` belongs to.
 *  A session has no connection while its document loads or is finalized, so
 *  only two connections tell two sessions apart. */
const isReplaced = (
  owner: CheckpointConnection | null,
  current: CheckpointConnection | null,
) => owner !== null && current !== null && current !== owner;

/** A leave belongs to the session it was asked for, whatever it waits for. */
const useSessionLeave = ({
  connection,
  finishOwned,
  record,
  triggerCheckpointSave,
}: UseSessionLeaveOptions) => {
  const leaving = useRef<{
    owner: CheckpointConnection | null;
    result: Promise<boolean>;
  } | null>(null);

  const leaveSession = async (
    owner: CheckpointConnection | null,
    { decisions, ...options }: SessionLeaveOptions,
  ) => {
    if (decisions !== undefined) {
      // The page can go during the wait, and unsaved text with it.
      if (record.holdsUnsavedWork()) {
        options.clearQueuedChangeCheckpoint();
        detached(
          triggerCheckpointSave(),
          "docx-browser-editor.save-before-decisions",
        );
      }
      await decisions;
      if (owner !== null && owner !== connection.current) {
        return false;
      }
    }
    return await finishOwned(connection.current, options);
  };

  return async (options: SessionLeaveOptions) => {
    const owner = connection.current;
    if (leaving.current && !isReplaced(leaving.current.owner, owner)) {
      return await leaving.current.result;
    }
    const leave = {
      owner,
      result: leaveSession(owner, options).finally(() => {
        if (leaving.current === leave) {
          leaving.current = null;
        }
      }),
    };
    leaving.current = leave;
    return await leave.result;
  };
};

type UseCheckpointQueueOptions = Pick<
  UseDocxCheckpointAutosaveOptions,
  "editorRef" | "setAutosaveStatus" | "timingSurface"
> & {
  beginCheckpoint: (
    owner: CheckpointConnection,
    mode: "autosave" | "final",
  ) => ReturnType<typeof prepareSnapshot>;
  changeRevision: RefObject<number>;
  connectionRef: RefObject<CheckpointConnection | null>;
};

/**
 * The debounced autosave, the awaitable flush, and the Cmd/Ctrl+S handler all
 * serialize the live editor and persist the buffer. Two at once would race
 * their round trips and their `setAutosaveStatus` writes, so every path goes
 * through one single-flight coordinator: concurrent triggers coalesce into
 * one in-flight save plus one trailing save. `ref.save()` re-snapshots the
 * live document when it runs, so the trailing save captures edits made during
 * the in-flight save (latest wins).
 */
const useCheckpointQueue = ({
  beginCheckpoint,
  changeRevision,
  connectionRef,
  editorRef,
  setAutosaveStatus,
  timingSurface,
}: UseCheckpointQueueOptions) => {
  const runCheckpointSave = useLatestCallback(async () => {
    const owner = connectionRef.current;
    // Moving to full view can flush while the session already has credentials
    // but the editor still displays the preview, before a resumed draft loads.
    if (!owner) {
      return;
    }

    // Typing and visibility changes can also queue saves while signed out.
    // The original member returning advances the generation and saves once.
    if (owner.waitingForSignIn && owner.retryAfter === owner.generation) {
      setAutosaveStatus("failed");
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
    const checkpointSnapshot = beginCheckpoint(owner, "autosave");
    const revision = changeRevision.current;
    setAutosaveStatus("syncing");
    const timer = startKeyActionTimer(getAnalytics(), {
      action: "document-save",
      surface: timingSurface,
    });
    const result = await checkpointSnapshot(ref);
    const saved =
      result.type === "answered" && result.checkpoint.type === "saved";
    // Only a confirmed checkpoint is a round trip; a failed or released save
    // ends early and would read as fast.
    if (saved) {
      timer.finish();
    } else {
      timer.cancel();
    }
    if (
      owner !== connectionRef.current ||
      revision !== changeRevision.current ||
      result.type === "superseded" ||
      result.type === "outdated"
    ) {
      return;
    }
    if (result.type === "unwritten" && result.text.type === "kept") {
      setAutosaveStatus("kept");
      return;
    }
    setAutosaveStatus(
      resolveCheckpointAutosaveStatus({
        buffer: result.type === "answered" ? result.buffer : null,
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
  return enqueueCheckpoint;
};

const useCheckpointWriter = ({
  draft,
  editorRef,
  hasSessionChangesRef,
  isCollaborativeEditing,
  isUnlocked,
  keepUnwritten,
  record,
  saveCheckpoint,
  setAutosaveStatus,
  timingSurface,
}: UseDocxCheckpointAutosaveOptions) => {
  const changeRevision = useRef(0);
  const connection = useRef<CheckpointConnection | null>(null);
  const needsRetry = useCheckpointConnection(
    connection,
    isUnlocked && !isCollaborativeEditing ? draft : null,
  );

  const markUnsaved = () => {
    hasSessionChangesRef.current = true;
    record.markUnsaved();
  };

  const beginCheckpoint = (
    owner: CheckpointConnection,
    mode: "autosave" | "final",
  ) =>
    prepareSnapshot({
      owner,
      mode,
      connection,
      changeRevision,
      record: { ...record, markUnsaved },
      captureContent: () =>
        draft === null ? EMPTY_CAPTURE : captureDraft(draft),
      keepUnwritten,
      saveCheckpoint,
      setAutosaveStatus,
    });

  const enqueueCheckpoint = useCheckpointQueue({
    beginCheckpoint,
    changeRevision,
    connectionRef: connection,
    editorRef,
    setAutosaveStatus,
    timingSurface,
  });
  const lastCheckpoint = useRef<Promise<void> | null>(null);
  const closing = useRef<{
    owner: CheckpointConnection | null;
    result: Promise<boolean>;
    waitingForCheckpoint: boolean;
  } | null>(null);
  /** The close of the open session itself, not of the one it replaced. */
  const ownClose = () =>
    closing.current && !isReplaced(closing.current.owner, connection.current)
      ? closing.current
      : null;
  const saveLatest = useLatestCallback(async () => {
    const close = ownClose();
    if (close) {
      close.waitingForCheckpoint = true;
      if (await close.result) {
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
  // A close takes the last snapshot itself.
  const waitingSave = useLatestCallback(() =>
    needsRetry() && !connection.current?.waitingForSignIn && !ownClose()
      ? connection.current
      : null,
  );
  const [retry] = useState(() =>
    createSaveRetry({
      waitingSave,
      random: Math.random,
      save: saveLatest,
    }),
  );
  useMountEffect(() => retry.cancel);
  const onReconnect = useLatestCallback((source: "member" | "online") => {
    const owner = connection.current;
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
        retry.schedule();
      }
      return false;
    }
    owner.generation += 1;
    return owner.retryAfter !== null;
  });
  const triggerCheckpointSave = retry.run;

  const [isClosing, setIsClosing] = useState(false);
  // The session queue sees a checkpoint only after the editor has serialized
  // it. Wait for the latest trigger (including a coalesced trailing save)
  // before taking the final snapshot or releasing the session token.
  const finishOwned = async (
    owner: CheckpointConnection | null,
    { clearQueuedChangeCheckpoint, finish }: FinishOwnedOptions,
  ) => {
    clearQueuedChangeCheckpoint();
    retry.cancel();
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
        if (finished && !isReplaced(owner, connection.current)) {
          clearQueuedChangeCheckpoint();
        }
        return finished;
      })
      .finally(() => {
        // The session that replaced this one may be closing by now.
        if (closing.current === close) {
          closing.current = null;
          setIsClosing(false);
        }
      });
    const close = { owner, result, waitingForCheckpoint: false };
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
    } else if (!finished) {
      retry.schedule();
    }
    return finished;
  };
  const finishAfterCheckpoints = useSessionLeave({
    connection,
    finishOwned,
    record,
    triggerCheckpointSave,
  });

  const markChanged = () => {
    changeRevision.current += 1;
    markUnsaved();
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
    editorRef,
    isCollaborativeEditing,
    isUnlocked,
    setAutosaveStatus,
    watchMember,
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
    // Once more for what was typed while the first one was on its way.
    if (holdsUnwrittenChanges(editorRef.current)) {
      clearQueuedChangeCheckpoint();
      await triggerCheckpointSave();
    }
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
    const retry = (source: "member" | "online") => {
      if (onReconnect(source)) {
        clearQueuedChangeCheckpoint();
        saveChangeCheckpoint();
      }
    };
    const flushOnHide = () => {
      if (
        document.visibilityState === "hidden" &&
        (needsRetry() ||
          queueChangeCheckpointSave.isPending() ||
          cancelChangeCheckpointRef.current ||
          holdsUnwrittenChanges(editorRef.current))
      ) {
        clearQueuedChangeCheckpoint();
        saveChangeCheckpoint();
      }
    };
    const online = () => retry("online");
    const stopWatching = isCollaborativeEditing
      ? undefined
      : watchMember?.(() => retry("member"));
    window.addEventListener("online", online);
    document.addEventListener("keydown", handler);
    document.addEventListener("visibilitychange", flushOnHide);
    return () => {
      stopWatching?.();
      window.removeEventListener("online", online);
      document.removeEventListener("keydown", handler);
      document.removeEventListener("visibilitychange", flushOnHide);
    };
  }, [
    clearQueuedChangeCheckpoint,
    editorRef,
    isUnlocked,
    isCollaborativeEditing,
    watchMember,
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
    setAutosaveStatus("pending");
    queueChangeCheckpointSave();
  };

  // What the next save names can change without an edit of the document.
  const { draft } = options;
  const draftRevision = useDocxDraftStore((state) =>
    draft === null ? 0 : (state.drafts.get(draft)?.revision ?? 0),
  );
  const saveNames = useLatestCallback(handleChange);
  useExternalSyncEffect(() => {
    if (draftRevision > 0) {
      saveNames();
    }
  }, [draftRevision, saveNames]);

  // The save that names text for the first time does not wait for the typing to
  // stop. It follows the effect above, which has marked the change.
  const namedLate = useDocxDraftStore((state) =>
    draft === null ? 0 : (state.drafts.get(draft)?.namedLate ?? 0),
  );
  const saveLateNames = useLatestCallback(() => {
    if (isUnlocked && !isCollaborativeEditing) {
      clearQueuedChangeCheckpoint();
      saveChangeCheckpoint();
    }
  });
  useExternalSyncEffect(() => {
    if (namedLate > 0) {
      saveLateNames();
    }
  }, [namedLate, saveLateNames]);

  return {
    finishAfterCheckpoints: async (
      ...[finish, decisions]: Parameters<FinishAfterCheckpoints>
    ) =>
      await finishAfterCheckpoints({
        clearQueuedChangeCheckpoint,
        decisions,
        finish,
      }),
    flushPendingChanges,
    handleChange,
    isClosing,
  };
};
