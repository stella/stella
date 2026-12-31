import { type RefObject, useMemo, useRef, useState } from "react";

import { panic, Result } from "better-result";
import { randomUUID } from "expo-crypto";
import { File, Paths } from "expo-file-system";
import { usePreventRemove } from "expo-router/react-navigation";
import { fetch as streamingFetch } from "expo/fetch";
import { Alert, AppState } from "react-native";
import { useTranslations } from "use-intl";

import { KEPT_DRAFT_DAYS } from "@stll/api-contract/desktop-edit-file-types";
import { sleep } from "@stll/concurrency/sleep";
import { useExternalSyncEffect, useLatestCallback } from "@stll/ui/effects";

import {
  acknowledgeViewerEdit,
  createViewerHandoff,
} from "@/components/document-viewer/edit-transfer";
import type {
  EditReceipt,
  NotStoredReason,
} from "@/components/document-viewer/edit-transfer";
import type { AccessTokenSource } from "@/connection/session";
import { discardOpenedFile, downloadDocument } from "@/native/document-files";
import type { OpenedFile } from "@/native/document-files";
import {
  createEditCheckpointQueue,
  runEditCheckpoint,
} from "@/state/edit-checkpoint-queue";
import type { CheckpointOutcome } from "@/state/edit-checkpoint-queue";
import { type EditLeaseLoss, foregroundEditLease } from "@/state/edit-lease";
import {
  checkpointEditSession,
  closeEditSession,
  documentReadOnly,
  finishEditSession,
  openEditSession,
} from "@/state/edit-session";
import type {
  beginEditCheckpoint,
  EditSession,
  EditTarget,
} from "@/state/edit-session";

export type EditingPhase =
  | { readonly status: "viewing" }
  | { readonly status: "opening" }
  /**
   * The working copy the viewer shows, or null when the viewer edits the
   * version on screen in place: that version is the working copy unless an
   * earlier unfinished edit is open.
   */
  | { readonly status: "editing"; readonly file: OpenedFile | null }
  | { readonly status: "finishing"; readonly file: OpenedFile | null };

/** Whether the edits so far are stored on the server. */
export type SaveState = "saved" | "saving" | "notSaved" | "notSavedStorageFull";

const notSavedAfter = (
  reason: NotStoredReason | "failed",
): Extract<SaveState, `notSaved${string}`> =>
  reason === "storageFull" ? "notSavedStorageFull" : "notSaved";

/** Deletes an uploaded save from the cache: whether it is gone. */
const removeUpload = (file: File): boolean =>
  Result.try(() => {
    if (file.exists) {
      file.delete();
    }
  }).isOk();

/**
 * Sends one save of the edited document as a checkpoint, from a file that
 * sits in the cache only while it uploads. The file goes up as itself, and
 * its `.docx` name gives it the Word type the server checks.
 */
const sendCheckpoint = async ({
  source,
  session,
  bytes,
}: {
  readonly source: AccessTokenSource;
  readonly session: ReturnType<typeof beginEditCheckpoint>;
  readonly bytes: Uint8Array;
}) => {
  // A resumed session can overlap the previous upload’s cleanup.
  const file = new File(Paths.cache, `edit-${randomUUID()}.docx`);
  const written = await Result.tryPromise(async () => {
    await file.write(bytes);
  });
  const stored = await written.andThenAsync(
    async () => await checkpointEditSession({ fetch, source, session, file }),
  );
  removeUpload(file);
  return stored;
};

/** Waits between attempts to learn what became of an unanswered save. */
const SETTLE_RETRIES_MS = [0, 1000, 2000, 4000, 8000];

/**
 * Why the working copy replaces the version on screen: it holds an earlier
 * unfinished edit, which may have started before the current version, or the
 * lock is on a version saved after the one on screen.
 */
type Replacement =
  | { readonly type: "resumed" }
  | {
      readonly type: "resumedBehind";
      readonly baseVersion: number;
      readonly currentVersion: number;
    }
  | { readonly type: "newerVersion" };

const replacementFor = ({
  resumedFromCheckpoint,
  baseVersionNumber,
  newerVersionNumber,
  viewedVersion,
}: {
  readonly resumedFromCheckpoint: boolean;
  readonly baseVersionNumber: number;
  readonly newerVersionNumber: number | null;
  readonly viewedVersion: number;
}): Replacement | null => {
  if (resumedFromCheckpoint) {
    return newerVersionNumber === null
      ? { type: "resumed" }
      : {
          type: "resumedBehind",
          baseVersion: baseVersionNumber,
          currentVersion: newerVersionNumber,
        };
  }
  return baseVersionNumber === viewedVersion ? null : { type: "newerVersion" };
};

const useReplacementMessage = () => {
  const t = useTranslations("document.edit");
  return (reason: Replacement) =>
    reason.type === "resumedBehind"
      ? t("resumedBehind", {
          baseVersion: String(reason.baseVersion),
          currentVersion: String(reason.currentVersion),
        })
      : t(reason.type);
};

type Opened =
  | {
      readonly status: "open";
      readonly session: EditSession;
      /** The working copy that replaces the version on screen, or null. */
      readonly replacement: {
        readonly file: OpenedFile;
        readonly reason: Replacement;
      } | null;
    }
  | {
      readonly status: "failed";
      readonly message: "openFailed" | "readOnly";
      readonly detail: string | undefined;
    };

/**
 * Opens the document for editing: its edit lock, and the working copy when
 * it holds an earlier unfinished edit or the lock is on another version than
 * `viewedVersion`, the one on screen; otherwise the version on screen is the
 * working copy. Edits of an older version would replace the newer one when
 * they become a version. When the copy cannot be fetched, or the screen is
 * gone by the time the lock is taken, only a clean session is closed.
 */
const openForEditing = async ({
  source,
  target,
  viewedVersion,
  alive,
}: {
  readonly source: AccessTokenSource;
  readonly target: EditTarget;
  readonly viewedVersion: number;
  readonly alive: () => boolean;
}): Promise<Opened> => {
  const opened = await openEditSession({ fetch, source, ...target });
  if (Result.isError(opened)) {
    if (documentReadOnly(opened.error)) {
      return { status: "failed", message: "readOnly", detail: undefined };
    }
    return {
      status: "failed",
      message: "openFailed",
      detail:
        opened.error._tag === "ApiRequestError"
          ? opened.error.detail
          : undefined,
    };
  }
  const { downloadUrl, baseVersionNumber, newerVersionNumber, ...session } =
    opened.value;
  const reason = replacementFor({
    resumedFromCheckpoint: session.draft === "stored",
    baseVersionNumber,
    newerVersionNumber,
    viewedVersion,
  });
  const copy =
    reason === null
      ? Result.ok(null)
      : await downloadDocument(downloadUrl, session.fileName);
  if (Result.isError(copy) || !alive()) {
    await closeEditSession({ fetch, source, session, reason: "interrupted" });
    if (Result.isOk(copy) && copy.value !== null) {
      discardOpenedFile(copy.value);
    }
    return { status: "failed", message: "openFailed", detail: undefined };
  }
  return {
    status: "open",
    session,
    replacement:
      reason === null || copy.value === null
        ? null
        : { file: copy.value, reason },
  };
};

/**
 * Finishing did not complete: Stay keeps the editing open; Leave, offered
 * only while the screen is being left, goes anyway.
 */
const askStayOrLeave = ({
  message,
  stay,
  leave,
}: {
  readonly message: string;
  readonly stay: string;
  readonly leave: {
    readonly text: string;
    readonly onPress: () => void;
  } | null;
}) => {
  Alert.alert(message, undefined, [
    { style: "cancel", text: stay },
    ...(leave === null ? [] : [{ ...leave, style: "destructive" as const }]),
  ]);
};

/**
 * The save the viewer is sending, slice by slice. From a working copy
 * replacing the viewer until the new viewer is ready, saves from the replaced
 * one are dropped: they would overwrite the working copy.
 */
const useViewerSaves = () => {
  const replaced = useRef(false);
  // The slices of the save the viewer is sending: `[offset, base64]`.
  const pending = useRef<(readonly [number, string])[]>([]);
  return {
    replace: () => {
      replaced.current = true;
    },
    ready: () => {
      replaced.current = false;
    },
    replacing: () => replaced.current,
    write: (offset: number, base64: string) => {
      if (!replaced.current) {
        pending.current.push([offset, base64]);
      }
    },
    /** The finished save's slices, or null when its viewer was replaced. */
    take: (): readonly (readonly [number, string])[] | null => {
      const slices = pending.current;
      pending.current = [];
      return replaced.current ? null : slices;
    },
    clear: () => {
      pending.current = [];
    },
  };
};

const useFinishOnLeave = (
  phase: EditingPhase,
  afterFinishRef: RefObject<(() => void) | null>,
  requestFinish: () => void,
) => {
  // Leaving while editing saves first, then leaves.
  usePreventRemove(phase.status !== "viewing", ({ repeat }) => {
    afterFinishRef.current = () => {
      afterFinishRef.current = null;
      repeat();
    };
    if (phase.status === "editing") {
      requestFinish();
    } else if (phase.status === "opening") {
      // The open will handle its own interruption.
      afterFinishRef.current();
    }
  });
};

const useInterruptedEditCleanup = ({
  lock,
  aliveRef,
  sessionRef,
  openingRef,
  workingCopyRef,
}: {
  lock: { source: AccessTokenSource; target: EditTarget } | null;
  aliveRef: RefObject<boolean>;
  sessionRef: RefObject<EditSession | null>;
  openingRef: RefObject<Promise<unknown> | null>;
  workingCopyRef: RefObject<OpenedFile | null>;
}) => {
  // Unexpected unmounts can interrupt a checkpoint before its reply arrives.
  useExternalSyncEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      openingRef.current = null;
      if (sessionRef.current !== null && lock !== null) {
        void closeEditSession({
          fetch,
          source: lock.source,
          session: sessionRef.current,
          reason: "interrupted",
        });
        sessionRef.current = null;
      }
      if (workingCopyRef.current !== null) {
        discardOpenedFile(workingCopyRef.current);
        workingCopyRef.current = null;
      }
    };
  }, [aliveRef, lock, sessionRef, openingRef, workingCopyRef]);
};

type Lease = { session: EditSession; source: AccessTokenSource };

const useForegroundLease = ({
  lease,
  session,
  onRequest,
  onLost,
  onUnanswered,
}: {
  lease: Lease | null;
  session: RefObject<EditSession | null>;
  onRequest: (owner: EditSession, at: string) => void;
  onLost: (reason: EditLeaseLoss) => void;
  onUnanswered: () => void;
}) => {
  const [accepted, setAccepted] = useState<EditSession | null>(null);
  useExternalSyncEffect(() => {
    if (!lease) {
      return undefined;
    }
    const foreground = foregroundEditLease({
      ...lease,
      fetch: streamingFetch,
      currentSession: () => session.current,
      onAccepted: (owner) => {
        setAccepted((current) =>
          owner === null && current !== lease.session ? current : owner,
        );
      },
      onRequest,
      onLost,
      onUnanswered,
    });
    const subscription = AppState.addEventListener("change", foreground.sync);
    foreground.sync(
      AppState.currentState === "active" ? "active" : "background",
    );
    return () => {
      subscription.remove();
      foreground.close();
    };
  }, [lease, session, onRequest, onLost, onUnanswered]);
  // A checkpoint can rotate the token. Never lend the previous connection's
  // acceptance to the next session, even before its effect starts.
  return lease === null || accepted !== lease.session;
};

const askToRelease = (
  t: (key: "releaseRequest" | "stay" | "done") => string,
  onAccept: () => void,
) => {
  Alert.alert(t("releaseRequest"), undefined, [
    { style: "cancel", text: t("stay") },
    { text: t("done"), onPress: onAccept },
  ]);
};

/** Runs one checkpoint at a time, and settles one whose reply was lost. */
const useCheckpointQueue = ({
  alive,
  unanswered,
  checkpointNow,
}: {
  alive: RefObject<boolean>;
  unanswered: RefObject<Uint8Array | null>;
  checkpointNow: (bytes: Uint8Array | null) => Promise<CheckpointOutcome>;
}) => {
  const [queue] = useState(() => createEditCheckpointQueue({ unanswered }));
  const checkpoint = async (bytes: Uint8Array) =>
    await queue.save(bytes, checkpointNow);

  // The stream was refused because an unanswered save may have rotated the
  // token. Typing resumes once that save is answered.
  const settleUnanswered = async () => {
    for (const delay of SETTLE_RETRIES_MS) {
      await sleep(delay);
      if (!alive.current || unanswered.current === null) {
        return;
      }
      const settled = await queue.settle(checkpointNow);
      if (settled === "stored" || settled === "takenOver") {
        return;
      }
    }
  };
  const onUnanswered = useLatestCallback(() => {
    void settleUnanswered();
  });
  return { checkpoint, onUnanswered };
};

type DocumentEditingOptions = {
  readonly source: AccessTokenSource | null;
  /** What to edit, or null when the open file cannot be edited. */
  readonly target: EditTarget | null;
  /** The number of the version on screen, which edits start from. */
  readonly viewedVersion: number | null;
  readonly onFinished: () => void;
};

const useDocumentSession = ({
  source,
  target,
  viewedVersion,
}: Omit<DocumentEditingOptions, "onFinished">) => {
  const t = useTranslations("document.edit");
  const replacementMessage = useReplacementMessage();
  const [phase, setPhase] = useState<EditingPhase>({ status: "viewing" });
  const [saveState, setSaveState] = useState<SaveState>("saved");
  const dirty = useRef<number | null>(null);
  const saved = () => {
    dirty.current = null;
    setSaveState("saved");
  };
  // Whether the last open was refused, which leaves the viewer read-only.
  const [refused, setRefused] = useState(false);
  // Bumped to reload the viewer, dropping what was typed into it.
  const [revision, setRevision] = useState(0);
  const lock = useMemo(
    () => (source === null || target === null ? null : { source, target }),
    [source, target],
  );
  const session = useRef<EditSession | null>(null);
  const [lease, setLease] = useState<Lease | null>(null);
  // A save the server may hold without its reply having reached us.
  const unanswered = useRef<Uint8Array | null>(null);
  const lost = useRef<EditLeaseLoss | null>(null);
  const lastRequest = useRef<string | null>(null);
  const workingCopy = useRef<OpenedFile | null>(null);
  // A late open must leave any resumed checkpoint intact.
  const alive = useRef(true);
  // The open in flight, which saves wait for.
  const opening = useRef<Promise<unknown> | null>(null);
  const saves = useViewerSaves();

  // Reloads the viewer read-only, dropping what was typed into it; a tap
  // into the text asks to edit again.
  const reloadReadOnly = () => {
    setRefused(true);
    setRevision((count) => count + 1);
  };

  const toViewing = () => {
    session.current = null;
    unanswered.current = null;
    opening.current = null;
    setLease(null);
    saves.clear();
    saved();
    setPhase({ status: "viewing" });
  };

  const requestEdit = async () => {
    if (
      phase.status !== "viewing" ||
      opening.current !== null ||
      lock === null ||
      viewedVersion === null
    ) {
      return;
    }
    lost.current = null;
    lastRequest.current = null;
    setPhase({ status: "opening" });
    setRefused(false);
    const open: Promise<Opened> = openForEditing({
      ...lock,
      viewedVersion,
      alive: () => alive.current && opening.current === open,
    });
    opening.current = open;
    const opened = await open;
    if (!alive.current || opening.current !== open) {
      return;
    }
    if (opened.status === "failed") {
      opening.current = null;
      reloadReadOnly();
      saved();
      setPhase({ status: "viewing" });
      Alert.alert(t(opened.message), opened.detail);
      return;
    }
    session.current = opened.session;
    unanswered.current = null;
    setLease({ session: opened.session, source: lock.source });
    const file = opened.replacement?.file ?? null;
    workingCopy.current = file;
    if (opened.replacement !== null) {
      saves.replace();
      saved();
      Alert.alert(replacementMessage(opened.replacement.reason));
    }
    setPhase({ status: "editing", file });
  };

  const checkpointNow = async (
    bytes: Uint8Array | null,
  ): Promise<CheckpointOutcome> => {
    if (session.current === null || source === null || lost.current !== null) {
      return "failed";
    }
    setSaveState("saving");
    const stored = await runEditCheckpoint({
      draft: { session, unanswered },
      bytes,
      alive: () => alive.current,
      send: async (owner, upload) =>
        await sendCheckpoint({ source, session: owner, bytes: upload }),
    });
    if (stored === null) {
      return "failed";
    }
    if (stored.outcome === "takenOver") {
      lost.current = "takenOver";
      setLease(null);
      setRefused(true);
      setSaveState("notSaved");
      return stored.outcome;
    }
    if (stored.outcome === "stored" || bytes !== null) {
      setLease({ session: stored.session, source });
    }
    // Settling an earlier save says nothing about what was typed since.
    if (stored.outcome !== "stored") {
      setSaveState(notSavedAfter(stored.outcome));
    } else if (bytes === null) {
      setSaveState("notSaved");
    }
    return stored.outcome;
  };

  const queue = useCheckpointQueue({ alive, unanswered, checkpointNow });

  const onLost = useLatestCallback((reason: EditLeaseLoss) => {
    lost.current = reason;
    setLease(null);
    // Done reports a loss through the final receipt. Closing the session
    // ourselves can also end the stream before the close response arrives.
    if (phase.status === "editing") {
      setRefused(true);
      Alert.alert(t(reason));
    }
  });
  useInterruptedEditCleanup({
    lock,
    aliveRef: alive,
    sessionRef: session,
    openingRef: opening,
    workingCopyRef: workingCopy,
  });

  const onRequest = useLatestCallback(
    (owner: EditSession, at: string, finishRequested: () => void) => {
      if (phase.status !== "editing" || lastRequest.current === at) {
        return;
      }
      lastRequest.current = at;
      const requested = opening.current;
      askToRelease(t, () => {
        if (
          alive.current &&
          opening.current === requested &&
          session.current?.sessionId === owner.sessionId
        ) {
          finishRequested();
        }
      });
    },
  );
  const subscription = {
    // Done still needs renewals while the viewer drains pending saves.
    // toViewing retires the lease after the close response.
    lease: !refused && lease?.source === source ? lease : null,
    session,
    onLost,
    onUnanswered: queue.onUnanswered,
  };
  const beginFinish = () => {
    if (phase.status !== "editing") {
      return false;
    }
    setPhase({ status: "finishing", file: phase.file });
    return true;
  };
  return {
    phase,
    saveState,
    revision,
    requestEdit,
    beginFinish,
    saves,
    checkpoint: queue.checkpoint,
    toViewing,
    subscription,
    onRequest,
    canEdit: target !== null && !refused && phase.status === "editing",
    current: () => session.current,
    opening,
    owns: (owner: Promise<unknown> | null) =>
      alive.current && opening.current === owner,
    loss: () => lost.current,
    editDirty: (generation: number) => {
      if (!saves.replacing()) {
        dirty.current = generation;
        // Typing on does not make room: the reason stays until the next save.
        setSaveState((current) =>
          current === "notSavedStorageFull" ? current : "notSaved",
        );
      }
    },
    dirty: () => dirty.current,
    saved,
    failed: (reason: NotStoredReason) => setSaveState(notSavedAfter(reason)),
    resume: () => setPhase({ status: "editing", file: workingCopy.current }),
    block: () => setRefused(true),
    reloadReadOnly,
  };
};

/**
 * Selecting an edit mode acquires the lock before the viewer takes input.
 * When an earlier unfinished edit is
 * open, or a newer version was saved since the one on screen, its working
 * copy replaces the version on screen and the edit continues from it. When
 * the document cannot be opened for editing, the
 * viewer reloads read-only and what was typed is dropped, said aloud. The
 * viewer saves after each pause, and each save is stored as a checkpoint. Done, or leaving the screen, saves
 * the rest and makes it the document's new version; with nothing changed it
 * gives the lock back. A live checkpoint can be resumed on the next open.
 *
 * `onFinished` runs once a new version exists, so the screen can show it.
 */
export const useDocumentEditing = ({
  source,
  target,
  viewedVersion,
  onFinished,
}: DocumentEditingOptions) => {
  const t = useTranslations("document.edit");
  const [saveRequest, setSaveRequest] = useState(0);
  const [handoff] = useState(createViewerHandoff);
  const afterFinish = useRef<(() => void) | null>(null);
  const editor = useDocumentSession({
    source,
    target,
    viewedVersion,
  });
  const { phase, saves, saveState, revision, requestEdit, canEdit } = editor;
  /**
   * Finishing did not complete: the editing stays open, or the screen is
   * left anyway without publishing an uncertain upload.
   */
  const stayOrLeave = (message: string) => {
    const owner = editor.opening.current;
    const leave = afterFinish.current;
    afterFinish.current = null;
    editor.resume();
    askStayOrLeave({
      message,
      stay: t("stay"),
      leave:
        leave === null
          ? null
          : {
              text: t("leave"),
              onPress: () => {
                if (editor.owns(owner)) {
                  editor.toViewing();
                  leave();
                }
              },
            },
    });
  };

  const finish = async () => {
    const current = editor.current();
    const owner = editor.opening.current;
    if (current === null || source === null) {
      stayOrLeave(t("notStored"));
      return;
    }
    const closed = await finishEditSession({ fetch, source, session: current });
    if (!editor.owns(owner) || editor.current() !== current) {
      return;
    }
    switch (closed) {
      case "retryCheckpoint":
        stayOrLeave(t("notStored"));
        return;
      case "retryFinish":
        // The server may have published this draft already: Done asks again
        // and gets that version, but newer text would have no session.
        editor.block();
        stayOrLeave(t("finishFailed"));
        return;
      case "storageFull":
        // The draft is stored and its session open: newer text still saves.
        stayOrLeave(t("storageFullVersion"));
        return;
      case "closeUnconfirmed":
        editor.reloadReadOnly();
        Alert.alert(t("closeUnconfirmed"));
        break;
      case "readOnly":
        // Only text the server has stored can end this way.
        editor.reloadReadOnly();
        Alert.alert(t("readOnly"), t("draftKept", { days: KEPT_DRAFT_DAYS }));
        break;
      case "finalized":
      case "no_changes":
        break;
      default:
        closed satisfies never;
        panic("Unknown document close result");
    }
    editor.toViewing();
    afterFinish.current?.();
    if (closed === "finalized") {
      onFinished();
    }
  };

  // A failed export is still dirty. Only an acknowledged transfer or an
  // explicitly unchanged viewer may proceed to the version boundary.
  const editSaved = async (
    receipt: EditReceipt,
    final: boolean,
    generation: number,
  ): Promise<boolean> => {
    const owner = editor.opening.current;
    await owner;
    if (!owner || !editor.owns(owner) || handoff.unavailable()) {
      return false;
    }
    const loss = editor.loss();
    return await acknowledgeViewerEdit({
      receipt,
      slices: saves.take(),
      final,
      loss,
      generation,
      dirty: editor.dirty,
      saved: editor.saved,
      checkpoint: editor.checkpoint,
      owns: () => editor.owns(owner) && !handoff.unavailable(),
      fail: (reason) => {
        if (receipt.type !== "unchanged" || reason === "notStored") {
          editor.failed(reason);
        }
        if (final) {
          handoff.received();
          stayOrLeave(t(reason));
        } else if (reason === "takenOver" && loss === null) {
          Alert.alert(t("takenOver"));
        }
      },
      finish: async () => {
        handoff.received();
        await finish();
      },
    });
  };

  /** Done: the viewer saves what it has, and the editing finishes. */
  const requestFinish = () => {
    if (phase.status !== "editing") {
      return;
    }
    const loss = editor.loss();
    if (loss !== null) {
      stayOrLeave(t(loss));
      return;
    }
    if (handoff.unavailable()) {
      stayOrLeave(t("notStored"));
      return;
    }
    if (!editor.beginFinish()) {
      return;
    }
    if (saves.replacing()) {
      // The working copy's viewer is not on screen yet, so nothing was typed
      // into it and there is nothing to save; it would miss the request.
      void finish();
      return;
    }
    if (handoff.request()) {
      setSaveRequest((count) => count + 1);
    }
  };

  const finishRequested = useLatestCallback(requestFinish);
  const onRequest = useLatestCallback((owner: EditSession, at: string) =>
    editor.onRequest(owner, at, finishRequested),
  );
  const paused = useForegroundLease({ ...editor.subscription, onRequest });
  useFinishOnLeave(phase, afterFinish, requestFinish);

  return {
    phase,
    saveState,
    saveRequest,
    /** The edit open now, which a comment written in the viewer belongs to. */
    sessionId: () => editor.current()?.sessionId ?? null,
    /** Whether the viewer takes edits: a Word document not refused. */
    canEdit: canEdit && !paused,
    /** Part of the viewer's key: a change reloads it. */
    revision,
    requestEdit: () => {
      void requestEdit();
    },
    requestFinish,
    /** One slice of a save from the viewer. */
    writeEdit: saves.write,
    editDirty: editor.editDirty,
    editSaved,
    /** The viewer's first page is on screen. */
    viewerReady: saves.ready,
    viewerFailed: () => {
      editor.failed("notStored");
      if (handoff.disconnect()) {
        stayOrLeave(t("notStored"));
      }
    },
  };
};
