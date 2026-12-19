import { type RefObject, useMemo, useRef, useState } from "react";

import { panic, Result } from "better-result";
import { File, Paths } from "expo-file-system";
import { usePreventRemove } from "expo-router/react-navigation";
import { Alert } from "react-native";
import { useTranslations } from "use-intl";

import { useExternalSyncEffect } from "@stll/ui/effects";

import { storeDocumentEdit } from "@/components/document-viewer/edit-transfer";
import type { EditReceipt } from "@/components/document-viewer/edit-transfer";
import type { AccessTokenSource } from "@/connection/session";
import { discardOpenedFile, downloadDocument } from "@/native/document-files";
import type { OpenedFile } from "@/native/document-files";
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
  workingCopyRef,
}: {
  lock: { source: AccessTokenSource; target: EditTarget } | null;
  aliveRef: RefObject<boolean>;
  sessionRef: RefObject<EditSession | null>;
  workingCopyRef: RefObject<OpenedFile | null>;
}) => {
  // Unexpected unmounts can interrupt a checkpoint before its reply arrives.
  useExternalSyncEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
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
  }, [aliveRef, lock, sessionRef, workingCopyRef]);
};

type DocumentEditingOptions = {
  readonly source: AccessTokenSource | null;
  /** What to edit, or null when the open file cannot be edited. */
  readonly target: EditTarget | null;
  /** The number of the version on screen, which edits start from. */
  readonly viewedVersion: number | null;
  readonly onFinished: () => void;
};

/**
 * Editing a Word document on the phone, as the web edits one: there is no
 * edit button. The document is editable from the start, so the first tap
 * into the text places the caret and brings up the keyboard, and the same
 * tap opens the document for editing in the background, taking its edit
 * lock. Saves wait until it is open. When an earlier unfinished edit is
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
  const [phase, setPhase] = useState<EditingPhase>({ status: "viewing" });
  const [saveState, setSaveState] = useState<SaveState>("saved");
  // Bumped to ask the viewer for its edits now, to finish.
  const [saveRequest, setSaveRequest] = useState(0);
  // Whether the last open was refused, which leaves the viewer read-only.
  const [refused, setRefused] = useState(false);
  // Bumped to reload the viewer, dropping what was typed into it.
  const [revision, setRevision] = useState(0);
  const lock = useMemo(
    () => (source === null || target === null ? null : { source, target }),
    [source, target],
  );
  const session = useRef<EditSession | null>(null);
  const workingCopy = useRef<OpenedFile | null>(null);
  // A late open must leave any resumed checkpoint intact.
  const alive = useRef(true);
  // The open in flight, which saves wait for.
  const opening = useRef<Promise<unknown> | null>(null);
  const saves = useViewerSaves();
  // What to do once finishing has settled, such as leaving the screen.
  const afterFinish = useRef<(() => void) | null>(null);

  // Reloads the viewer read-only, dropping what was typed into it; a tap
  // into the text asks to edit again.
  const reloadReadOnly = () => {
    setRefused(true);
    setRevision((count) => count + 1);
  };

  const toViewing = () => {
    session.current = null;
    saves.clear();
    setSaveState("saved");
    setPhase({ status: "viewing" });
  };

  const requestEdit = async () => {
    if (phase.status !== "viewing" || lock === null || viewedVersion === null) {
      return;
    }
    setPhase({ status: "opening" });
    setRefused(false);
    const open = openForEditing({
      ...lock,
      viewedVersion,
      alive: () => alive.current,
    });
    opening.current = open;
    const opened = await open;
    if (!alive.current) {
      return;
    }
    if (opened.status === "failed") {
      reloadReadOnly();
      setPhase({ status: "viewing" });
      Alert.alert(t("openFailed"), opened.detail);
      return;
    }
    session.current = opened.session;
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
    if (current === null || source === null) {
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
      setSaveState("saved");
    } else {
      setSaveState("notSaved");
    }
    return stored.outcome;
  };

  /**
   * Finishing did not complete: the editing stays open, or the screen is
   * left anyway without publishing an uncertain upload.
   */
  const stayOrLeave = (message: string) => {
    const leave = afterFinish.current;
    afterFinish.current = null;
    setPhase({ status: "editing", file: workingCopy.current });
    askStayOrLeave({
      message,
      stay: t("stay"),
      leave:
        leave === null
          ? null
          : {
              text: t("leave"),
              onPress: () => {
                session.current = null;
                leave();
              },
            },
    });
  };

  const finish = async () => {
    const current = session.current;
    if (current === null || source === null) {
      stayOrLeave(t("notStored"));
      return;
    }
    const closed = await finishEditSession({ fetch, source, session: current });
    if (!alive.current || session.current !== current) {
      return;
    }
    switch (closed) {
      case "retryCheckpoint":
        stayOrLeave(t("notStored"));
        return;
      case "retryFinish":
        // Preserve the saved working copy for a retry, but a lost reply
        // may mean the server has already consumed this token.
        setRefused(true);
        stayOrLeave(t("finishFailed"));
        return;
      case "closeUnconfirmed":
        reloadReadOnly();
        Alert.alert(t("closeUnconfirmed"));
        break;
      case "finalized":
      case "no_changes":
        break;
      default:
        closed satisfies never;
        return panic("Unknown document close result");
    }
    toViewing();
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
    await opening.current;
    // None from a viewer a working copy replaced, also by the open this save
    // waited for: its edits go with it.
    const slices = saves.take();
    if (slices === null) {
      return true;
    }
    const outcome = await storeDocumentEdit(receipt, slices, checkpoint);
    if (outcome !== "stored") {
      setSaveState("notSaved");
      // The viewer still owns the unsent bytes, even after losing its token.
      if (final && alive.current) {
        stayOrLeave(outcome === "takenOver" ? t("takenOver") : t("notStored"));
      } else if (outcome === "takenOver") {
        Alert.alert(t("takenOver"));
      }
      return false;
    }
    if (final && session.current !== null) {
      await finish();
    }
    return true;
  };

  /** Done: the viewer saves what it has, and the editing finishes. */
  const requestFinish = () => {
    if (phase.status !== "editing") {
      return;
    }
    setPhase({ status: "finishing", file: phase.file });
    if (saves.replacing()) {
      // The working copy's viewer is not on screen yet, so nothing was typed
      // into it and there is nothing to save; it would miss the request.
      void finish();
      return;
    }
    setSaveRequest((count) => count + 1);
  };

  useFinishOnLeave(phase, afterFinish, requestFinish);

  useInterruptedEditCleanup({
    lock,
    aliveRef: alive,
    sessionRef: session,
    workingCopyRef: workingCopy,
  });

  return {
    phase,
    saveState,
    saveRequest,
    /** Whether the viewer takes edits: a Word document not refused. */
    canEdit: target !== null && !refused && phase.status !== "finishing",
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
