import { useState } from "react";
import { createPortal } from "react-dom";

import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { DecisionBar } from "@stll/ui/decision-bar";
import {
  useExternalSyncEffect,
  useLatest,
  useLayoutSyncEffect,
} from "@stll/ui/effects";
import { SquareIcon, Trash2Icon } from "@stll/ui/icons";

import { notifyUserError } from "@/lib/errors/user-toast";
import { downloadFile } from "@/lib/utils";

import type { Take } from "./dictation-session";
import { SpeechMeter } from "./speech-meter";
import "./dictation.css";

const ASK_AFTER_MS = 10_000;

const recordingExtension = (mime: string) => {
  switch (mime.split(";")[0] ?? "") {
    case "audio/mp4":
      return "m4a";
    case "audio/ogg":
      return "ogg";
    case "audio/wav":
      return "wav";
    default:
      return "webm";
  }
};

const Elapsed = ({ started }: { started: number }) => {
  const t = useTranslations();
  const [seconds, setSeconds] = useState(0);
  useExternalSyncEffect(() => {
    const timer = setInterval(
      () => setSeconds(Math.floor((performance.now() - started) / 1000)),
      1000,
    );
    return () => clearInterval(timer);
  }, [started]);
  return (
    <span className="flex items-center gap-1 text-xs font-medium whitespace-nowrap tabular-nums">
      <span aria-hidden="true" className="size-2 rounded-full bg-current" />
      <span role="status">{t("chat.dictationRecording")}</span>
      <bdi dir="ltr" className="text-sm font-semibold">
        {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, "0")}
      </bdi>
    </span>
  );
};

type Controls = {
  take: Take;
  finish: () => void;
  discard: () => void;
  retry: (audio: Blob) => void;
  disabled: boolean;
};

export const DictationControls = ({
  take,
  finish,
  discard,
  retry,
  disabled,
}: Controls) => {
  const t = useTranslations();
  const [saved, setSaved] = useState(false);
  const [confirm, setConfirm] = useState<Take>();
  const asking = confirm === take;
  const [row, setRow] = useState<HTMLDivElement | null>(null);
  const clock = row
    ?.closest("[data-chat-composer]")
    ?.querySelector<HTMLElement>("[data-dictation-clock]");
  const requestDiscard = () => {
    if (
      take.phase === "listening" &&
      performance.now() - take.started <= ASK_AFTER_MS
    ) {
      discard();
    } else if (take.phase === "listening" || take.phase === "failed") {
      setConfirm(take);
    } else if (take.phase === "starting") {
      discard();
    }
  };
  const commands = useLatest({
    requestDiscard,
    finish,
    asking,
    phase: take.phase,
  });
  useLayoutSyncEffect(() => {
    const root = row;
    if (!root) {
      return undefined;
    }
    const composer = root.closest<HTMLElement>("[data-chat-composer]") ?? root;

    const onKey = (event: KeyboardEvent) => {
      if (
        event.isComposing ||
        (event.key !== "Enter" && event.key !== "Escape")
      ) {
        return;
      }
      const action = commands.current;
      if (
        event.key === "Enter" &&
        event.target instanceof Element &&
        event.target.closest("button")
      ) {
        return;
      }
      event.stopPropagation();
      event.preventDefault();
      if (event.repeat) {
        return;
      }
      if (action.asking) {
        setConfirm(undefined);
      } else if (event.key === "Escape") {
        action.requestDiscard();
      } else if (action.phase === "listening") {
        action.finish();
      }
    };
    composer.addEventListener("keydown", onKey, true);
    return () => composer.removeEventListener("keydown", onKey, true);
  }, [commands, row]);
  useLayoutSyncEffect(() => {
    row
      ?.querySelector<HTMLButtonElement>("[data-default-action]")
      ?.focus({ preventScroll: true });
  }, [asking, take.phase, row]);

  const content = () => {
    if (asking) {
      const live = take.phase === "listening";
      return (
        <div className="flex min-w-0 flex-1 flex-col items-start gap-2">
          <span role="alert" className="text-sm">
            {live
              ? t("chat.dictationDiscardQuestion")
              : t("chat.dictationDelete")}{" "}
            {!live && !saved ? t("chat.dictationUnsaved") : null}
          </span>
          <div className="w-full min-w-0">
            <DecisionBar
              main={
                <Button size="sm" type="button" onClick={discard}>
                  {live ? t("folio.discardChanges") : t("common.delete")}
                </Button>
              }
              cancel={
                <Button
                  data-default-action=""
                  size="sm"
                  type="button"
                  variant="outline"
                  onClick={() => setConfirm(undefined)}
                >
                  {live ? t("chat.dictationKeep") : t("common.cancel")}
                </Button>
              }
            />
          </div>
        </div>
      );
    }
    if (take.phase === "failed") {
      const save = () => {
        const result = Result.try(() =>
          downloadFile(
            take.audio,
            `dictation.${recordingExtension(take.audio.type)}`,
          ),
        );
        if (Result.isError(result)) {
          notifyUserError(result.error, t("workspaces.files.downloadFailed"));
          return;
        }
        setSaved(true);
      };
      const tooLong = take.reason === "too-long";
      const saveButton = (
        <Button
          key="save"
          type="button"
          size="sm"
          variant={tooLong ? "default" : "outline"}
          data-default-action={tooLong ? "" : undefined}
          onClick={save}
        >
          {t("chat.dictationSave")}
        </Button>
      );
      const message = {
        silent: t("chat.dictationSilent"),
        "too-long": t("chat.dictationTooLong"),
        error: t("chat.dictationKept"),
      };
      return (
        <div className="flex min-w-0 flex-1 flex-col items-start gap-2">
          <span role="alert" className="text-sm">
            {message[take.reason]}
          </span>
          <DecisionBar
            destructive={
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={requestDiscard}
              >
                {t("common.delete")}
              </Button>
            }
            others={tooLong ? [] : [saveButton]}
            main={
              tooLong ? (
                saveButton
              ) : (
                <Button
                  data-default-action=""
                  type="button"
                  size="sm"
                  disabled={disabled}
                  disabledReason={t("chat.composer.waitForChat")}
                  onClick={() => retry(take.audio)}
                >
                  {t("common.tryAgain")}
                </Button>
              )
            }
          />
        </div>
      );
    }
    if (take.phase !== "listening") {
      const message =
        take.phase === "writing"
          ? t("chat.dictationWriting")
          : t("chat.dictate");
      return (
        <>
          <span role="status" className="text-muted-foreground flex-1 text-sm">
            {message}
          </span>
          {take.phase === "starting" ? (
            <Button
              data-default-action=""
              aria-label={t("common.cancel")}
              size="icon-round"
              variant="composer"
              type="button"
              onClick={discard}
            >
              <SquareIcon aria-hidden="true" className="size-5 fill-current" />
            </Button>
          ) : (
            <Button
              loading
              aria-label={message}
              size="icon-round"
              variant="composer"
              type="button"
            />
          )}
        </>
      );
    }
    return (
      <>
        <SpeechMeter stream={take.stream} started={take.started} />
        <div className="flex items-center gap-1">
          <Button
            type="button"
            variant="ghost"
            aria-label={t("folio.discardChanges")}
            size="icon-round"
            className="size-11"
            onClick={requestDiscard}
          >
            <Trash2Icon aria-hidden="true" className="size-4" />
          </Button>
          <Button
            type="button"
            data-default-action=""
            aria-label={t("chat.dictationFinish")}
            variant="composer"
            size="icon-round"
            className="size-11"
            onClick={finish}
          >
            <SquareIcon aria-hidden="true" className="size-5 fill-current" />
          </Button>
        </div>
      </>
    );
  };
  const elapsed =
    take.phase === "listening" ? <Elapsed started={take.started} /> : null;
  return (
    <div
      ref={setRow}
      data-dictation={asking ? "confirm" : take.phase}
      className="flex min-w-0 flex-1 items-center gap-2"
    >
      {content()}
      {clock ? createPortal(elapsed, clock) : elapsed}
    </div>
  );
};
