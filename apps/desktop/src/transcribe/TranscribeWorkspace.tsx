import { useState } from "react";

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
  show,
}: {
  writers: HistoryWriters;
  show: (next: Selected) => void;
}) => {
  const [held, setHeld] = useState<Selected | null>(null);
  // Called once the writes land: by then a new transcription may have
  // started, so the switch acts on the window as it is, not as it was.
  const showNow = useLatestCallback(show);
  const failed = () =>
    [...writers.values()].filter(
      (writer) => writer.getSnapshot().status === "failed",
    );
  const go = async (next: Selected) => {
    if (await flushAll(writers)) {
      showNow(next);
      return;
    }
    setHeld(next);
  };
  const retry = async () => {
    for (const writer of failed()) {
      writer.retry();
    }
    if (held !== null && (await flushAll(writers))) {
      setHeld(null);
      showNow(held);
    }
  };
  const discard = () => {
    for (const writer of failed()) {
      writer.discard();
    }
    setHeld(null);
    if (held !== null) {
      showNow(held);
    }
  };
  return {
    go,
    held: held !== null,
    retry,
    discard,
    stay: () => {
      setHeld(null);
    },
  };
};

/** Asks what to do with changes that could not be kept before switching. */
export const UnsavedChangesDialog = ({
  open,
  onRetry,
  onDiscard,
  onStay,
}: {
  open: boolean;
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
            {t("history.unsavedDescription")}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogClose render={<Button variant="ghost" />}>
            {t("history.cancel")}
          </AlertDialogClose>
          <Button onClick={onDiscard} variant="destructive-ghost">
            {t("history.discardChanges")}
          </Button>
          <Button onClick={onRetry}>{t("retry")}</Button>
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
