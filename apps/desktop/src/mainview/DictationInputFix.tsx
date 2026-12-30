import { useState } from "react";

import { invoke } from "@tauri-apps/api/core";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { useMountEffect } from "@stll/ui/effects";

import { DESKTOP_PLATFORM } from "../shared/use-clipboard-shortcut";
import {
  DESKTOP_TELEMETRY_ERROR_CODES,
  DESKTOP_TELEMETRY_OPERATIONS,
  DESKTOP_TELEMETRY_WINDOWS,
  reportDesktopError,
} from "../telemetry/desktop-telemetry";
import {
  dictationNoticeCopy,
  isDictationNoticeSnapshot,
} from "./dictation-notice";
import type { DictationNoticeSnapshot } from "./dictation-notice";

type DictationInputFailure =
  "lidClosed" | "microphone" | "microphoneSilent" | "nothingHeard";

/**
 * The action under a Settings → Dictation or setup failure line when a
 * dictation heard nothing, derived from the failure shown rather than the
 * rate-limited notice panel.
 */
export const DictationInputFix = ({
  failure,
}: {
  failure: DictationInputFailure;
}) => {
  const t = useTranslations("dictation.notice");
  const [snapshot, setSnapshot] = useState<DictationNoticeSnapshot | null>(
    null,
  );

  useMountEffect(() => {
    let disposed = false;
    const read = async () => {
      const result = await Result.tryPromise(async () =>
        invoke<unknown>("dictation_notice_get_state", { kind: failure }),
      );
      if (disposed) {
        return;
      }
      if (Result.isError(result) || !isDictationNoticeSnapshot(result.value)) {
        reportFailure();
        return;
      }
      setSnapshot(result.value);
    };
    void read();
    return () => {
      disposed = true;
    };
  });

  if (snapshot === null) {
    return null;
  }
  const { action, title } = dictationNoticeCopy(
    { fix: snapshot.fix, kind: failure },
    DESKTOP_PLATFORM,
  );
  if (action === null || action === "retype") {
    return null;
  }
  const inputDevice =
    snapshot.kind === failure && title !== "noSound"
      ? snapshot.inputDevice
      : null;
  return (
    <div className="flex flex-wrap items-center gap-3">
      {inputDevice === null ? null : (
        <p className="text-muted-foreground text-sm">
          {t("inputDevice", { device: inputDevice })}
        </p>
      )}
      <Button
        onClick={() => {
          void Result.tryPromise(async () =>
            invoke("dictation_notice_respond", {
              action: "fix",
              kind: failure,
            }),
          ).then((result) => {
            if (Result.isError(result)) {
              reportFailure();
            }
            return;
          });
        }}
        variant="outline"
      >
        {t(action)}
      </Button>
    </div>
  );
};

const reportFailure = () => {
  reportDesktopError({
    code: DESKTOP_TELEMETRY_ERROR_CODES.invokeFailed,
    operation: DESKTOP_TELEMETRY_OPERATIONS.runtime,
    window: DESKTOP_TELEMETRY_WINDOWS.main,
  });
};
