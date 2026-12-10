import { useRef, useState } from "react";

import { invoke } from "@tauri-apps/api/core";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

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
import { useExternalSyncEffect, useLatestCallback } from "@stll/ui/effects";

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
  return (
    <AlertDialog
      onOpenChange={(next) => {
        if (!next) {
          onStay();
        }
      }}
      open={open}
    >
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>{t("history.unsavedTitle")}</AlertDialogTitle>
          <AlertDialogDescription>
            {retryable
              ? t("history.unsavedDescription")
              : t("history.goneDescription")}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogClose render={<Button variant="ghost" />}>
            {t("history.cancel")}
          </AlertDialogClose>
          <Button onClick={onDiscard} variant="destructive-ghost">
            {t("history.discardChanges")}
          </Button>
          {retryable ? <Button onClick={onRetry}>{t("retry")}</Button> : null}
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
  const [state, setState] = useState<"idle" | "deleting" | "failed">("idle");
  const remove = async (target: HistoryListItem) => {
    setState("deleting");
    const result = await Result.tryPromise(async () =>
      invoke("transcribe_history_delete", { id: target.id }),
    );
    if (Result.isError(result)) {
      setState("failed");
      return;
    }
    setState("idle");
    onDeleted(target);
  };
  return (
    <AlertDialog
      onOpenChange={(open) => {
        if (!open && state !== "deleting") {
          setState("idle");
          onClose();
        }
      }}
      open={item !== null}
    >
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>{t("history.deleteTitle")}</AlertDialogTitle>
          <AlertDialogDescription>
            {t("history.deleteDescription", {
              name: recordingTitle(item?.fileName ?? ""),
            })}
          </AlertDialogDescription>
          {state === "failed" ? (
            <p className="text-destructive text-sm text-pretty" role="alert">
              {t("history.deleteFailed")}
            </p>
          ) : null}
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogClose render={<Button variant="ghost" />}>
            {t("history.cancel")}
          </AlertDialogClose>
          <Button
            disabled={state === "deleting"}
            disabledReason={t("history.deleting")}
            onClick={() => {
              if (item !== null) {
                void remove(item);
              }
            }}
            variant="destructive"
          >
            {t("history.delete")}
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
};
