import { type RefObject, useMemo, useRef, useState } from "react";

import { panic, Result } from "better-result";
import { File, Paths } from "expo-file-system";
import { usePreventRemove } from "expo-router/react-navigation";
import { fetch as streamingFetch } from "expo/fetch";
import { Alert, AppState } from "react-native";
import { useTranslations } from "use-intl";

import { useExternalSyncEffect, useLatestCallback } from "@stll/ui/effects";

import { storeDocumentEdit } from "@/components/document-viewer/edit-transfer";
import type { EditReceipt } from "@/components/document-viewer/edit-transfer";
import type { AccessTokenSource } from "@/connection/session";
import { discardOpenedFile, downloadDocument } from "@/native/document-files";
import type { OpenedFile } from "@/native/document-files";
import { watchEditLease } from "@/state/edit-lease";
import {
  beginEditCheckpoint,
  checkpointEditSession,
  closeEditSession,
  finishEditSession,
  openEditSession,
  sessionTakenOver,
} from "@/state/edit-session";
import type { EditSession, EditTarget } from "@/state/edit-session";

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
export type SaveState = "saved" | "saving" | "notSaved";

/** Deletes an uploaded save from the cache: whether it is gone. */
const removeUpload = (file: File): boolean =>
  Result.try(() => {
    if (file.exists) {
      file.delete();
    }
  }).isOk();

type Stored =
  | { readonly outcome: "stored"; readonly session: EditSession }
  | { readonly outcome: "takenOver" | "failed" };

/**
 * Stores one save of the edited document as a checkpoint, from a file that
 * sits in the cache only while it uploads: how it went, and the session the
 * next request uses. The file goes up as itself, and its `.docx` name gives
 * it the Word type the server checks.
 */
const storeCheckpoint = async ({
  source,
  session,
  bytes,
}: {
  readonly source: AccessTokenSource;
  readonly session: ReturnType<typeof beginEditCheckpoint>;
  readonly bytes: Uint8Array;
}): Promise<Stored> => {
  const file = new File(Paths.cache, `edit-${session.sessionId}.docx`);
  const stored = await Result.tryPromise(async () => {
    if (file.exists) {
      file.delete();
    }
    await file.write(bytes);
  }).then(
    async (written) =>
      await written.andThenAsync(
        async () =>
          await checkpointEditSession({
            fetch,
            source,
            session,
            file,
          }),
      ),
  );
  // A copy left behind is overwritten by this session's next save.
  removeUpload(file);
  if (stored.isOk()) {
    return { outcome: "stored", session: stored.value };
  }
  return {
    outcome:
      stored.error._tag === "ApiRequestError" && sessionTakenOver(stored.error)
        ? "takenOver"
        : "failed",
  };
};

/**
 * Why the working copy replaces the version on screen, as the message that
 * says so: it holds an earlier unfinished edit, or the lock is on a version
 * saved after the one on screen.
 */
type Replacement = "resumed" | "newerVersion";

const replacementFor = ({
  resumedFromCheckpoint,
  baseVersionNumber,
  viewedVersion,
}: {
  readonly resumedFromCheckpoint: boolean;
  readonly baseVersionNumber: number;
  readonly viewedVersion: number;
}): Replacement | null => {
  if (resumedFromCheckpoint) {
    return "resumed";
  }
  return baseVersionNumber === viewedVersion ? null : "newerVersion";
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
  | { readonly status: "failed"; readonly detail: string | undefined };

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
    return {
      status: "failed",
      detail:
        opened.error._tag === "ApiRequestError"
          ? opened.error.detail
          : undefined,
    };
  }
  const { downloadUrl, baseVersionNumber, ...session } = opened.value;
  const reason = replacementFor({
    resumedFromCheckpoint: session.draft === "stored",
    baseVersionNumber,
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
    return { status: "failed", detail: undefined };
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
type Lost = "takenOver" | "leaseLost";

const useForegroundLease = ({
  lease,
  session,
  onRequest,
  onLost,
}: {
  lease: Lease | null;
  session: RefObject<EditSession | null>;
  onRequest: (owner: EditSession, at: string) => void;
  onLost: (reason: Lost) => void;
}) => {
  const [paused, setPaused] = useState(false);
  useExternalSyncEffect(() => {
    if (!lease || session.current !== lease.session) {
      return undefined;
    }
    let connection: AbortController | null = null;
    const connect = () => {
      if (connection || session.current !== lease.session) {
        return;
      }
      const controller = new AbortController();
      connection = controller;
      // A checkpoint can rotate the token before the old stream sees its
      // refusal. Only the exact session that subscribed owns that response.
      const current = () =>
        !controller.signal.aborted && session.current === lease.session;
      const follow = async () => {
        const result = await watchEditLease({
          fetch: streamingFetch,
          source: lease.source,
          session: lease.session,
          signal: controller.signal,
          onOpen: () => {
            if (current()) {
              setPaused(false);
            }
          },
          onInterrupted: () => {
            if (current()) {
              setPaused(true);
            }
          },
          onRequest: (at) => {
            if (current()) {
              onRequest(lease.session, at);
            }
          },
        });
        if (result !== "stopped" && current()) {
          onLost(result);
        }
      };
      follow().catch(() => {
        if (current()) {
          onLost("leaseLost");
        }
      });
    };
    const sync = (state: string) => {
      if (state === "background") {
        connection?.abort();
        connection = null;
        setPaused(true);
      } else if (state === "active") {
        connect();
      }
    };
    const subscription = AppState.addEventListener("change", sync);
    if (AppState.currentState !== "background") {
      connect();
    }
    return () => {
      subscription.remove();
      connection?.abort();
    };
  }, [lease, session, onRequest, onLost]);
  return paused;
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
  const [phase, setPhase] = useState<EditingPhase>({ status: "viewing" });
  const [saveState, setSaveState] = useState<SaveState>("saved");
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
  const lost = useRef<Lost | null>(null);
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
    opening.current = null;
    setLease(null);
    saves.clear();
    setSaveState("saved");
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
      setPhase({ status: "viewing" });
      Alert.alert(t("openFailed"), opened.detail);
      return;
    }
    session.current = opened.session;
    setLease({ session: opened.session, source: lock.source });
    const file = opened.replacement?.file ?? null;
    workingCopy.current = file;
    if (opened.replacement !== null) {
      saves.replace();
      Alert.alert(t(opened.replacement.reason));
    }
    setPhase({ status: "editing", file });
  };

  /** Stores one save as a checkpoint. */
  const checkpoint = async (
    bytes: Uint8Array,
  ): Promise<"stored" | "takenOver" | "failed"> => {
    const current = session.current;
    if (current === null || source === null || lost.current !== null) {
      return "failed";
    }
    setSaveState("saving");
    const pending = beginEditCheckpoint(current);
    session.current = pending;
    const stored = await storeCheckpoint({ source, session: pending, bytes });
    if (session.current !== pending || !alive.current) {
      return "failed";
    }
    if (stored.outcome === "stored") {
      session.current = stored.session;
      setLease({ session: stored.session, source });
      setSaveState("saved");
    } else {
      if (stored.outcome === "takenOver") {
        lost.current = "takenOver";
        setLease(null);
        setRefused(true);
      } else {
        setLease({ session: pending, source });
      }
      setSaveState("notSaved");
    }
    return stored.outcome;
  };

  const onLost = useLatestCallback((reason: Lost) => {
    if (phase.status === "editing") {
      lost.current = reason;
      setLease(null);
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
      Alert.alert(t("releaseRequest"), undefined, [
        { style: "cancel", text: t("stay") },
        {
          text: t("done"),
          onPress: () => {
            if (
              alive.current &&
              opening.current === requested &&
              session.current?.sessionId === owner.sessionId
            ) {
              finishRequested();
            }
          },
        },
      ]);
    },
  );
  const subscription = {
    lease:
      phase.status === "editing" && !refused && lease?.source === source
        ? lease
        : null,
    session,
    onLost,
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
    checkpoint,
    toViewing,
    subscription,
    onRequest,
    canEdit: target !== null && !refused && phase.status !== "finishing",
    current: () => session.current,
    opening,
    owns: (owner: Promise<unknown> | null) =>
      alive.current && opening.current === owner,
    loss: () => lost.current,
    failed: () => setSaveState("notSaved"),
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
        // Preserve the saved working copy for a retry, but a lost reply
        // may mean the server has already consumed this token.
        editor.block();
        stayOrLeave(t("finishFailed"));
        return;
      case "closeUnconfirmed":
        editor.reloadReadOnly();
        Alert.alert(t("closeUnconfirmed"));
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
  ): Promise<boolean> => {
    const owner = editor.opening.current;
    await owner;
    if (!owner || !editor.owns(owner)) {
      return false;
    }
    const loss = editor.loss();
    if (loss !== null) {
      saves.clear();
      if (receipt.type !== "unchanged") {
        editor.failed();
      }
      if (final) {
        stayOrLeave(t(loss));
      }
      return false;
    }
    // None from a viewer a working copy replaced, also by the open this save
    // waited for: its edits go with it.
    const slices = saves.take();
    if (slices === null) {
      return true;
    }
    const outcome = await storeDocumentEdit(receipt, slices, editor.checkpoint);
    if (!editor.owns(owner)) {
      return false;
    }
    if (outcome !== "stored") {
      editor.failed();
      // The viewer still owns the unsent bytes, even after losing its token.
      if (final) {
        stayOrLeave(outcome === "takenOver" ? t("takenOver") : t("notStored"));
      } else if (outcome === "takenOver") {
        Alert.alert(t("takenOver"));
      }
      return false;
    }
    if (final && editor.current() !== null) {
      await finish();
    }
    return true;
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
    if (!editor.beginFinish()) {
      return;
    }
    if (saves.replacing()) {
      // The working copy's viewer is not on screen yet, so nothing was typed
      // into it and there is nothing to save; it would miss the request.
      void finish();
      return;
    }
    setSaveRequest((count) => count + 1);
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
    /** Whether the viewer takes edits: a Word document not refused. */
    canEdit: canEdit && !(phase.status === "editing" && paused),
    /** Part of the viewer's key: a change reloads it. */
    revision,
    requestEdit: () => {
      void requestEdit();
    },
    requestFinish,
    /** One slice of a save from the viewer. */
    writeEdit: saves.write,
    editSaved,
    /** The viewer's first page is on screen. */
    viewerReady: saves.ready,
  };
};
