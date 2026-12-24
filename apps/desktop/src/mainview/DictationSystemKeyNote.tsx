import { invoke } from "@tauri-apps/api/core";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";

import {
  DESKTOP_TELEMETRY_ERROR_CODES,
  DESKTOP_TELEMETRY_OPERATIONS,
  DESKTOP_TELEMETRY_WINDOWS,
  reportDesktopError,
} from "../telemetry/desktop-telemetry";

/**
 * Under the hold key while the system acts on that key as well: what it
 * does, what to choose, and the settings page where that is chosen.
 */
export const DictationSystemKeyNote = ({ shortcut }: { shortcut: string }) => {
  const t = useTranslations("dictation.holdKey");
  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <p
        className="text-muted-foreground min-w-0 flex-1 basis-64 text-xs"
        role="status"
      >
        {t("systemRespondsMac", { shortcut })}
      </p>
      <Button
        onClick={() => {
          void openKeyboardSettings();
        }}
        variant="outline"
      >
        {t("openKeyboardSettings")}
      </Button>
    </div>
  );
};

const openKeyboardSettings = async () => {
  const result = await Result.tryPromise(async () =>
    invoke("dictation_open_keyboard_settings"),
  );
  if (Result.isError(result)) {
    reportDesktopError({
      code: DESKTOP_TELEMETRY_ERROR_CODES.invokeFailed,
      operation: DESKTOP_TELEMETRY_OPERATIONS.runtime,
      window: DESKTOP_TELEMETRY_WINDOWS.main,
    });
  }
};
