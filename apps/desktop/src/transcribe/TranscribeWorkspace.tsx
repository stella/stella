import { useRef, useState } from "react";

import { invoke } from "@tauri-apps/api/core";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { sleep } from "@stll/concurrency/sleep";
import { withTimeout } from "@stll/concurrency/with-timeout";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "@stll/ui/alert-dialog";
import { Button } from "@stll/ui/button";
import { DecisionBar } from "@stll/ui/decision-bar";
import { DestructiveConfirm } from "@stll/ui/destructive-confirm-dialog";
import {
  useExternalSyncEffect,
  useLatestCallback,
  useMountEffect,
} from "@stll/ui/effects";

import { subscribeDesktopEvent } from "../shared/desktop-events";
import { DESKTOP_TELEMETRY_ERROR_CODES } from "../telemetry/desktop-telemetry";
import { flushAll, isHistoryList } from "./transcribe-history";
import type { HistoryListItem, HistoryWriters } from "./transcribe-history";
import { recordingTitle } from "./transcribe-logic";
import type { HistoryList, Selected } from "./TranscribeSidebar";

/** The kept transcripts, read again after one is kept or deleted. A read
 *  again keeps the rows shown until it answers. */
export const useHistoryList = () => {
  const [list, setList] = useState<HistoryList>({ status: "loading" });
  const [reads, setReads] = useState(0);
  useExternalSyncEffect(() => {
    let disposed = false;
    const load = async () => {
      const result = await Result.tryPromise(async () =>
        invoke<unknown>("transcribe_history_list"),
      );
      if (disposed) {
        return;
      }
      setList(
        Result.isOk(result) && isHistoryList(result.value)
          ? { status: "ready", items: result.value }
          : { status: "failed" },
      );
    };
    void load();
    return () => {
      disposed = true;
    };
  }, [reads]);
  // Stable, so a subscription that reads the list again keeps its place.
  const reloadList = useLatestCallback(() => {
    setReads((count) => count + 1);
  });
  return { list, reloadList };
};

/**
 * Switches what the window shows once every change is kept. A change that
 * cannot be kept holds the switch until the speaker tries again or lets it
 * go, so no edit is lost by moving on.
 */
export const useGuardedSwitch = ({
  writers,
  shown,
  show,
}: {
  writers: HistoryWriters;
  /** What the window shows now: switching to it is no switch. */
  shown: Selected;
  show: (next: Selected) => void;
}) => {
  const [held, setHeld] = useState<Held | null>(null);
  // Each switch asked for; one asked for later, or Cancel, supersedes any
  // still waiting for its writes.
  const asked = useRef(0);
  // Called once the writes land: by then a new transcription may have
  // started, so the switch acts on the window as it is, not as it was.
  const showNow = useLatestCallback(show);
  const isShown = useLatestCallback((next: Selected) =>
    sameSelection(next, shown),
  );
  const failed = () =>
    [...writers.values()].filter(
      (writer) => writer.getSnapshot().status === "failed",
    );
  const switchTo = async (next: Selected, ask: number) => {
    if (await settledAll(writers)) {
      if (ask === asked.current) {
        setHeld(null);
        showNow(next);
      }
      return;
    }
    if (ask === asked.current) {
      setHeld({
        next,
        retryable: failed().some(
          (writer) => writer.getSnapshot().notKept === null,
        ),
      });
    }
  };
  // Stable, so a subscription that switches keeps its place.
  const go = useLatestCallback(async (next: Selected) => {
    asked.current += 1;
    if (isShown(next)) {
      setHeld(null);
      return;
    }
    await switchTo(next, asked.current);
  });
  const retry = async () => {
    if (held === null) {
      return;
    }
    asked.current += 1;
    for (const writer of failed()) {
      writer.retry();
    }
    await switchTo(held.next, asked.current);
  };
  const discard = () => {
    asked.current += 1;
    for (const writer of failed()) {
      writer.discard();
    }
    setHeld(null);
    if (held !== null) {
      showNow(held.next);
    }
  };
  return {
    go,
    held: held !== null,
    retryable: held?.retryable ?? false,
    retry,
    discard,
    stay: () => {
      asked.current += 1;
      setHeld(null);
    },
  };
};

type Held = {
  next: Selected;
  /** A held change can still be kept: Try again is offered. */
  retryable: boolean;
};

const sameSelection = (a: Selected, b: Selected) =>
  a.kind === "past" && b.kind === "past" ? a.id === b.id : a.kind === b.kind;

/** Settles once every writer is done, also one that started a write while
 *  the others were waited for: `true` when all changes are kept. */
const settledAll = async (writers: HistoryWriters): Promise<boolean> => {
  if (!(await flushAll(writers))) {
    return false;
  }
  const busy = [...writers.values()].some(
    (writer) => writer.getSnapshot().status !== "saved",
  );
  return busy ? settledAll(writers) : true;
};

/** Asks the window to finish its writes before it closes, or the app exits
 *  (`transcribe_window.rs`). */
const TRANSCRIBE_CLOSE_EVENT = "transcribe-close-requested";

/** How long a close waits for the writes before it asks the speaker. */
const CLOSE_WAIT_MS = 5000;

type CloseAnswer = "confirming" | "writing" | "close" | "stay";

/** Reports what failed: the codes the window's telemetry takes. */
type Report = (
  code:
    | typeof DESKTOP_TELEMETRY_ERROR_CODES.invokeFailed
    | typeof DESKTOP_TELEMETRY_ERROR_CODES.eventSubscriptionFailed,
  rejection?: unknown,
) => void;

/** Tells native code the answer; `false` when it could not be told. */
const answerClose = async (
  answer: CloseAnswer,
  report: Report,
): Promise<boolean> => {
  const result = await Result.tryPromise(async () =>
    invoke("transcribe_close_answer", { answer }),
  );
  if (Result.isError(result)) {
    report(DESKTOP_TELEMETRY_ERROR_CODES.invokeFailed, result.error);
    return false;
  }
  return true;
};

/**
 * Lets the window close once every change is kept. Changes that are not
 * kept within `CLOSE_WAIT_MS` hold the close until the speaker closes
 * anyway or keeps the window open.
 */
type RecordingGuard = (
  proceed: () => void,
  cancel: () => void,
  onQuestion: () => void,
) => void;

const useCloseGuard = ({
  guardRecording,
  unsavedRecording,
  writers,
  report,
}: {
  guardRecording: RecordingGuard;
  unsavedRecording: boolean;
  writers: HistoryWriters;
  report: Report;
}) => {
  const [held, setHeld] = useState(false);
  // A history write can hold the close before the recording question.
  // A second close must not bypass either question while audio is unsaved.
  useExternalSyncEffect(() => {
    if (held && unsavedRecording) {
      void answerClose("confirming", report);
    }
  }, [held, report, unsavedRecording]);
  // One ask at a time; an ask answered "close" may not close (an update
  // that does not install), so the next ask is answered again.
  const settling = useRef(false);
  const answer = (next: "close" | "stay") => {
    setHeld(false);
    settling.current = false;
    void answerClose(next, report);
  };
  const settle = useLatestCallback(async () => {
    if (settling.current) {
      return;
    }
    settling.current = true;
    // Unheard, native code closes on its own after a moment.
    await answerClose("writing", report);
    // An edit made a moment ago reaches its writer before the writes are
    // waited for.
    await sleep(0);
    const kept = await Result.tryPromise(async () =>
      withTimeout(async () => settledAll(writers), {
        label: "transcript writes before closing",
        timeoutMs: CLOSE_WAIT_MS,
      }),
    );
    if (Result.isOk(kept) && kept.value) {
      guardRecording(
        () => answer("close"),
        () => answer("stay"),
        () => {
          void answerClose("confirming", report);
        },
      );
      return;
    }
    setHeld(true);
  });
  useMountEffect(() =>
    subscribeDesktopEvent<unknown>({
      event: TRANSCRIBE_CLOSE_EVENT,
      handler: () => {
        void settle();
      },
      onError: (rejection) => {
        report(
          DESKTOP_TELEMETRY_ERROR_CODES.eventSubscriptionFailed,
          rejection,
        );
      },
    }),
  );
  return {
    held,
    closeAnyway: () => {
      setHeld(false);
      guardRecording(
        () => answer("close"),
        () => answer("stay"),
        () => {
          void answerClose("confirming", report);
        },
      );
    },
    keepOpen: () => {
      answer("stay");
    },
  };
};

/** Asks whether to close with changes that are not kept yet. */
const CloseWithUnsavedDialog = ({
  open,
  onClose,
  onKeepOpen,
}: {
  open: boolean;
  onClose: () => void;
  onKeepOpen: () => void;
}) => {
  const t = useTranslations("transcribe");
  const tClip = useTranslations("clipboard");
  const stay = useRef<HTMLButtonElement>(null);
  return (
    <AlertDialog
      onOpenChange={(next) => {
        if (!next) {
          onKeepOpen();
        }
      }}
      open={open}
    >
      <AlertDialogPopup initialFocus={stay}>
        <AlertDialogHeader>
          <AlertDialogTitle>{t("history.closeTitle")}</AlertDialogTitle>
          <AlertDialogDescription>
            {t("history.closeDescription")}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <DecisionBar
            footer
            destructive={
              <Button onClick={onClose} variant="destructive-ghost">
                {t("history.closeAnyway")}
              </Button>
            }
            main={
              <AlertDialogClose ref={stay} render={<Button />}>
                {tClip("keepEditing")}
              </AlertDialogClose>
            }
          />
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
};

/** Holds a close of the window until every change is kept, asking the
 *  speaker when one is not kept in time. */
export const TranscribeCloseGuard = (props: {
  guardRecording: RecordingGuard;
  unsavedRecording: boolean;
  writers: HistoryWriters;
  report: Report;
}) => {
  const closing = useCloseGuard(props);
  return (
    <CloseWithUnsavedDialog
      onClose={closing.closeAnyway}
      onKeepOpen={closing.keepOpen}
      open={closing.held}
    />
  );
};

/** Asks what to do with changes that could not be kept before switching. */
export const UnsavedChangesDialog = ({
  open,
  retryable,
  onRetry,
  onDiscard,
  onStay,
}: {
  open: boolean;
  /** `false` when the transcript is no longer kept: nothing can keep the
   *  change, so the speaker copies it or lets it go. */
  retryable: boolean;
  onRetry: () => void;
  onDiscard: () => void;
  onStay: () => void;
}) => {
  const t = useTranslations("transcribe");
  const tClip = useTranslations("clipboard");
  const stay = useRef<HTMLButtonElement>(null);
  const keepEditing = (
    <AlertDialogClose
      ref={stay}
      render={<Button variant={retryable ? "ghost" : "default"} />}
    >
      {tClip("keepEditing")}
    </AlertDialogClose>
  );
  return (
    <AlertDialog
      onOpenChange={(next) => {
        if (!next) {
          onStay();
        }
      }}
      open={open}
    >
      <AlertDialogPopup initialFocus={stay}>
        <AlertDialogHeader>
          <AlertDialogTitle>{t("history.unsavedTitle")}</AlertDialogTitle>
          <AlertDialogDescription>
            {retryable
              ? t("history.unsavedDescription")
              : t("history.goneDescription")}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <DecisionBar
            footer
            cancel={retryable ? keepEditing : null}
            destructive={
              <Button onClick={onDiscard} variant="destructive-ghost">
                {t("history.discardChanges")}
              </Button>
            }
            main={
              retryable ? (
                <Button onClick={onRetry}>{t("retry")}</Button>
              ) : (
                keepEditing
              )
            }
          />
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
};

/** Confirms deleting a kept transcript, and deletes it. */
export const DeleteTranscriptDialog = ({
  item,
  onClose,
  onDeleted,
}: {
  item: HistoryListItem | null;
  onClose: () => void;
  onDeleted: (item: HistoryListItem) => void;
}) => {
  const t = useTranslations("transcribe");
  return (
    <DestructiveConfirm
      cancelLabel={t("history.cancel")}
      confirmLabel={t("history.delete")}
      describeFailure={() => t("history.deleteFailed")}
      description={t("history.deleteDescription", {
        name: recordingTitle(item?.fileName ?? ""),
      })}
      onConfirm={async () => {
        if (item !== null) {
          await invoke("transcribe_history_delete", { id: item.id });
          onDeleted(item);
        }
        return "done";
      }}
      onOpenChange={(open) => {
        if (!open) {
          onClose();
        }
      }}
      open={item !== null}
      title={t("history.deleteTitle")}
    />
  );
};
