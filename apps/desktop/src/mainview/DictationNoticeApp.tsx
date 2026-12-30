import { useState } from "react";

import { invoke } from "@tauri-apps/api/core";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { useMountEffect } from "@stll/ui/effects";
import { DictateIcon, XIcon } from "@stll/ui/icons";

import { subscribeDesktopEvent } from "../shared/desktop-events";
import { DESKTOP_PLATFORM } from "../shared/use-clipboard-shortcut";
import {
  DESKTOP_TELEMETRY_ERROR_CODES,
  DESKTOP_TELEMETRY_OPERATIONS,
  DESKTOP_TELEMETRY_WINDOWS,
  rejectionReason,
  reportDesktopError,
} from "../telemetry/desktop-telemetry";
import {
  dictationNoticeCopy,
  isDictationNoticeSnapshot,
} from "./dictation-notice";
import type {
  DictationNoticeAction,
  DictationNoticeKind,
  DictationNoticeSnapshot,
} from "./dictation-notice";

/** Mirrors `CHANGED_EVENT` in `dictation_notice.rs`; payload-free. */
const NOTICE_CHANGED_EVENT = "dictation-notice-changed";

/**
 * The panel shown where the speaker works when a dictation heard nothing:
 * what happened, the input device it listened to, and the one action that
 * helps. The native side places it and closes it.
 */
const DictationNoticeApp = () => {
  const t = useTranslations("dictation.notice");
  const microphoneT = useTranslations("dictation.microphone");
  const trayT = useTranslations("tray");
  const [snapshot, setSnapshot] = useState<DictationNoticeSnapshot | null>(
    null,
  );

  useMountEffect(() => {
    let disposed = false;
    let latestRequest = 0;
    const read = async () => {
      const requestId = ++latestRequest;
      const result = await Result.tryPromise(async () =>
        invoke<unknown>("dictation_notice_get_state"),
      );
      if (disposed || requestId !== latestRequest) {
        return;
      }
      if (Result.isError(result) || !isDictationNoticeSnapshot(result.value)) {
        reportFailure();
        // Still say what happened; only the action is unknown.
        setSnapshot({
          fix: null,
          inputDevice: null,
          kind: "microphone",
          missing: null,
        });
        return;
      }
      setSnapshot(result.value);
    };
    const stopListening = subscribeDesktopEvent({
      event: NOTICE_CHANGED_EVENT,
      handler: () => {
        void read();
      },
      onError: () => {
        reportFailure();
        void read();
      },
      onSubscribed: () => {
        void read();
      },
    });
    return () => {
      disposed = true;
      stopListening();
    };
  });

  if (snapshot === null) {
    return <main className="dictation-notice-window" />;
  }
  const copy = dictationNoticeCopy(snapshot, DESKTOP_PLATFORM);
  const usingDevice = snapshot.inputDevice ?? microphoneT("systemDefault");

  return (
    <main
      className="dictation-notice-window bg-background/90 text-foreground flex h-dvh items-start gap-3 rounded-2xl border p-3 ps-4 backdrop-blur"
      role="alert"
    >
      <DictateIcon
        aria-hidden="true"
        className="text-destructive-foreground mt-0.5 size-5 shrink-0"
      />
      <div className="flex min-w-0 flex-1 flex-col items-start gap-1">
        <p className="text-sm font-medium">
          {copy.title === "noSound"
            ? microphoneT("noSound", { device: usingDevice })
            : t(copy.title, { missing: snapshot.missing ?? "" })}
        </p>
        <p className="text-muted-foreground text-xs leading-snug">
          {copy.body === "pasteUnreadBody"
            ? t(copy.body, { shortcut: copy.shortcut })
            : t(copy.body, { device: usingDevice })}
        </p>
        {snapshot.inputDevice === null ||
        copy.body === "missingBody" ||
        copy.title === "noSound" ? null : (
          <p className="text-muted-foreground text-xs">
            {t("inputDevice", { device: snapshot.inputDevice })}
          </p>
        )}
        <div className="mt-1 flex flex-wrap gap-2">
          {copy.action === null ? null : (
            <Button
              onClick={() => {
                respond(
                  copy.action === "chooseMicrophone"
                    ? "chooseMicrophone"
                    : "fix",
                  snapshot.kind,
                  copy.action === "retype"
                    ? (snapshot.retypeGeneration ?? undefined)
                    : undefined,
                );
              }}
              size="sm"
            >
              {copy.action === "retype"
                ? trayT("dictationRetype")
                : t(copy.action)}
            </Button>
          )}
          {snapshot.kind === "microphone" ||
          snapshot.kind === "nothingHeard" ? (
            <Button
              onClick={() => {
                respond("chooseMicrophone", snapshot.kind);
              }}
              size="sm"
              variant="outline"
            >
              {t("chooseMicrophone")}
            </Button>
          ) : null}
        </div>
      </div>
      <Button
        aria-label={t("dismiss")}
        className="shrink-0"
        onClick={() => {
          respond("dismiss", snapshot.kind);
        }}
        size="icon-xs"
        variant="ghost"
      >
        <XIcon aria-hidden="true" />
      </Button>
    </main>
  );
};

const respond = (
  action: DictationNoticeAction,
  kind: DictationNoticeKind,
  generation?: number,
) => {
  void Result.tryPromise(async () =>
    invoke(
      "dictation_notice_respond",
      generation === undefined
        ? { action, kind }
        : { action, generation, kind },
    ),
  ).then((result) => {
    if (Result.isError(result)) {
      reportFailure();
    }
    return;
  });
};

const reportFailure = (rejection?: unknown) => {
  reportDesktopError({
    code: DESKTOP_TELEMETRY_ERROR_CODES.invokeFailed,
    operation: DESKTOP_TELEMETRY_OPERATIONS.runtime,
    ...rejectionReason(rejection),
    window: DESKTOP_TELEMETRY_WINDOWS.main,
  });
};

export default DictationNoticeApp;
