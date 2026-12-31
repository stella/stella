import { type ReactNode, type RefObject, useState } from "react";
import { createPortal } from "react-dom";

import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { DecisionBar } from "@stll/ui/decision-bar";
import { SPEECH_TO_FIELD } from "@stll/ui/editable-target";
import {
  useExternalSyncEffect,
  useLatest,
  useLayoutSyncEffect,
} from "@stll/ui/effects";
import { SquareIcon, Trash2Icon } from "@stll/ui/icons";
import { cn } from "@stll/ui/utils";

import { notifyUserError } from "@/lib/errors/user-toast";
import { downloadFile } from "@/lib/utils";

import type { KeptTake } from "./dictation-handoff";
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

const saveRecording = (audio: Blob) =>
  Result.try(() =>
    downloadFile(
      audio,
      `dictation.${recordingExtension(audio.type)}`,
      "recovery",
    ),
  );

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

const idleControl = (composer: HTMLElement) =>
  composer.querySelector<HTMLElement>("[data-dictation-mic]") ??
  composer.querySelector<HTMLElement>("[role=textbox]");

const useComposerFocus = (
  composer: HTMLElement | null | undefined,
  { setFocus, ownsFocus }: Pick<Controls, "setFocus" | "ownsFocus">,
  controls: HTMLElement | null | undefined,
  phase: Take["phase"] | "confirm",
) => {
  useLayoutSyncEffect(() => {
    if (!composer) {
      return undefined;
    }
    const sync = () => {
      setFocus(composer.contains(document.activeElement));
    };
    // Removing the focused microphone leaves focus on the body until the new controls mount.
    if (document.activeElement !== document.body) {
      sync();
    }
    document.addEventListener("focusin", sync);
    return () => document.removeEventListener("focusin", sync);
  }, [composer, setFocus]);
  useLayoutSyncEffect(() => {
    if (!composer || !ownsFocus.current) {
      return;
    }
    const target =
      phase === "unavailable"
        ? idleControl(composer)
        : controls?.querySelector<HTMLButtonElement>("[data-default-action]");
    target?.focus({ preventScroll: true });
  }, [phase, controls, ownsFocus, composer]);
};

type Controls = {
  setFocus: (inside: boolean) => void;
  ownsFocus: RefObject<boolean>;
  children: ReactNode;
  restart: () => void;
  idle: (press: () => void) => ReactNode;
  take: Take;
  finish: () => void;
  discard: () => void;
  markSaved: () => void;
  retry: (take: KeptTake) => void;
  disabled: boolean;
};

export const DictationControls = ({
  idle,
  children,
  restart,
  ownsFocus,
  setFocus,
  take,
  finish,
  discard,
  markSaved,
  retry,
  disabled,
}: Controls) => {
  const t = useTranslations();
  const [confirm, setConfirm] = useState<{ take: Take; replace: boolean }>();
  const asking = confirm?.take === take;
  const recovered = take.phase === "failed" || take.phase === "unavailable";
  const [row, setRow] = useState<HTMLDivElement | null>(null);
  const composer = row?.closest<HTMLElement>("[data-chat-composer]");
  const recovery = composer?.querySelector<HTMLElement>(
    "[data-dictation-recovery]",
  );
  const clock = composer?.querySelector<HTMLElement>("[data-dictation-clock]");
  const requestDiscard = () => {
    if (
      take.phase === "listening" &&
      performance.now() - take.started <= ASK_AFTER_MS
    ) {
      discard();
    } else if (take.phase === "listening" || take.phase === "failed") {
      setConfirm({ take, replace: false });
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
  const phase = asking ? "confirm" : take.phase;
  useComposerFocus(
    composer,
    { setFocus, ownsFocus },
    recovered ? recovery : row,
    phase,
  );
  useLayoutSyncEffect(() => {
    const root = row;
    if (!root) {
      return undefined;
    }
    const target = composer ?? root;

    const onKey = (event: KeyboardEvent) => {
      if (
        event.isComposing ||
        (event.key !== "Enter" && event.key !== "Escape")
      ) {
        return;
      }
      const action = commands.current;
      if (action.phase === "failed" || action.phase === "unavailable") {
        if (action.asking && event.key === "Escape") {
          event.stopPropagation();
          event.preventDefault();
          setConfirm(undefined);
        }
        return;
      }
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
    target.addEventListener("keydown", onKey, true);
    return () => target.removeEventListener("keydown", onKey, true);
  }, [commands, composer, row]);

  const content = () => {
    if (take.phase === "unavailable") {
      return (
        <span role="status" className="text-sm">
          {t("chat.dictationUnavailable")}
        </span>
      );
    }
    if (asking) {
      const live = take.phase === "listening";
      return (
        <div className="flex min-w-0 flex-1 flex-col items-start gap-2">
          <span role="alert" className="text-sm">
            {live
              ? t("chat.dictationDiscardQuestion")
              : t("chat.dictationDelete")}{" "}
            {confirm.take.phase === "failed" && !confirm.take.saved
              ? t("chat.dictationUnsaved")
              : null}
          </span>
          <div className="w-full min-w-0">
            <DecisionBar
              main={
                <Button
                  size="sm"
                  type="button"
                  onClick={() => {
                    setConfirm(undefined);
                    if (confirm.replace) {
                      restart();
                    } else {
                      discard();
                    }
                  }}
                >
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
        const result = saveRecording(take.audio);
        if (Result.isError(result)) {
          notifyUserError(result.error, t("workspaces.files.downloadFailed"));
          return;
        }
        markSaved();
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
                  onClick={() => retry(take)}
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
  const press =
    take.phase === "failed"
      ? () => setConfirm({ take, replace: true })
      : restart;
  return (
    <>
      <div
        ref={setRow}
        hidden={recovered}
        data-dictation={recovered ? undefined : phase}
        {...(recovered ? undefined : SPEECH_TO_FIELD)}
        className={cn(!recovered && "flex min-w-0 flex-1 items-center gap-2")}
      >
        {!recovered && content()}
        {clock ? createPortal(elapsed, clock) : elapsed}
      </div>
      {recovered && recovery
        ? createPortal(<div className="mb-3 px-1">{content()}</div>, recovery)
        : null}
      {recovered ? idle(press) : children}
    </>
  );
};
