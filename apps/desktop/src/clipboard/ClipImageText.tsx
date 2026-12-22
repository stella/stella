import { useState } from "react";

import { invoke } from "@tauri-apps/api/core";
import { useLocale, useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { ScanTextIcon } from "@stll/ui/icons";

import {
  describeError,
  DESKTOP_TELEMETRY_ERROR_CODES,
  DESKTOP_TELEMETRY_OPERATIONS,
  DESKTOP_TELEMETRY_WINDOWS,
  reportDesktopError,
} from "../telemetry/desktop-telemetry";
import { exportMarkup } from "./clip-markup";
import type { MarkupHistory } from "./clip-markup";

/** What the native command answers. */
type ImageTextCopy = {
  /** Windows reads only the languages it has a pack for. */
  language: "available" | "packMissing";
  text: "copied" | "notFound";
};

type ImageTextState =
  | { type: "idle" }
  | { type: "reading" }
  | { type: "readingSlowly" }
  | { type: "failed" }
  | { copy: ImageTextCopy; type: "done" };

/** The first read after an install can take a minute while the system loads
 * its recognizer; a later one ends well before this. */
const SLOW_READ_MS = 3000;

const isReading = ({ type }: ImageTextState) =>
  type === "reading" || type === "readingSlowly";

const reportInvokeFailure = (error: unknown) => {
  reportDesktopError({
    code: DESKTOP_TELEMETRY_ERROR_CODES.invokeFailed,
    detail: describeError(error),
    operation: DESKTOP_TELEMETRY_OPERATIONS.clipboardEditorRead,
    window: DESKTOP_TELEMETRY_WINDOWS.clipboardEditor,
  });
};

/** Copies the text in the picture as it is marked up at that moment. */
export const useImageTextCopy = (history: MarkupHistory) => {
  const [result, setResult] = useState<{
    history: MarkupHistory;
    state: ImageTextState;
  }>({ history, state: { type: "idle" } });
  // A message speaks of the picture it was read from, not of a later one.
  const state: ImageTextState =
    result.history === history || isReading(result.state)
      ? result.state
      : { type: "idle" };

  const copy = (image: ImageBitmap) => {
    setResult({ history, state: { type: "reading" } });
    const slow = setTimeout(() => {
      setResult({ history, state: { type: "readingSlowly" } });
    }, SLOW_READ_MS);
    exportMarkup({ image, size: image, steps: history.steps })
      .then(
        async (png) =>
          await invoke<ImageTextCopy>("clipboard_copy_image_text", png),
      )
      .finally(() => {
        clearTimeout(slow);
      })
      .then((answer) => {
        setResult({ history, state: { copy: answer, type: "done" } });
        return undefined;
      })
      .catch((error: unknown) => {
        reportInvokeFailure(error);
        setResult({ history, state: { type: "failed" } });
      });
  };
  return { copy, state };
};

type ImageTextButtonProps = {
  disabled: boolean;
  disabledReason: string | undefined;
  onClick: () => void;
  state: ImageTextState;
};

export const ImageTextButton = ({
  disabled,
  disabledReason,
  onClick,
  state,
}: ImageTextButtonProps) => {
  const t = useTranslations("clipboard");
  const reading = isReading(state);
  return (
    <Button
      disabled={disabled || reading}
      disabledReason={reading ? t("imageTextReading") : disabledReason}
      onClick={onClick}
      size="sm"
      type="button"
      variant="ghost"
    >
      <ScanTextIcon aria-hidden="true" className="size-4" />
      {t("imageTextCopy")}
    </Button>
  );
};

export const ImageTextMessage = ({ state }: { state: ImageTextState }) => {
  const t = useTranslations("clipboard");
  const locale = useLocale();
  if (state.type === "idle") {
    return null;
  }
  if (state.type === "failed") {
    return (
      <p className="text-destructive text-xs" role="alert">
        {t("imageTextFailed")}
      </p>
    );
  }
  if (state.type === "reading" || state.type === "readingSlowly") {
    return (
      <p className="text-muted-foreground text-xs" role="status">
        {state.type === "reading"
          ? t("imageTextReading")
          : t("imageTextReadingSlow")}
      </p>
    );
  }
  const { language, text } = state.copy;
  if (language === "available") {
    return (
      <p className="text-muted-foreground text-xs" role="status">
        {text === "copied" ? t("imageTextCopied") : t("imageTextNotFound")}
      </p>
    );
  }
  return (
    <div
      className="text-muted-foreground flex flex-wrap items-center gap-x-3 gap-y-1 text-xs"
      role="status"
    >
      <p className="min-w-0 flex-1">
        {text === "copied" ? t("imageTextCopiedRough") : null}{" "}
        {t("imageTextPackMissing", {
          language:
            new Intl.DisplayNames([locale], { type: "language" }).of(locale) ??
            locale,
        })}
      </p>
      <Button
        onClick={() => {
          invoke("clipboard_open_text_recognition_settings").catch(
            reportInvokeFailure,
          );
        }}
        size="sm"
        type="button"
        variant="outline"
      >
        {t("imageTextOpenSettings")}
      </Button>
    </div>
  );
};
