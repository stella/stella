import { useRef, useState } from "react";

import { invoke } from "@tauri-apps/api/core";
import { panic } from "better-result";
import { useLocale, useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { useLatestCallback, useMountEffect } from "@stll/ui/effects";
import { ScanTextIcon } from "@stll/ui/icons";

import { detectDesktopPlatform } from "../shared/shortcut-keys";
import {
  describeError,
  DESKTOP_TELEMETRY_ERROR_CODES,
  DESKTOP_TELEMETRY_OPERATIONS,
  DESKTOP_TELEMETRY_WINDOWS,
  reportDesktopError,
} from "../telemetry/desktop-telemetry";
import { exportMarkup } from "./clip-markup";
import type { MarkupHistory } from "./clip-markup";

/** What the native read answers. */
type ImageTextRead = {
  clipboardVersion: number;
  /** `approximate`: macOS misses some of the language's accents.
   * `packMissing`: Windows reads only the languages it has a pack for. */
  language: "approximate" | "available" | "packMissing";
  text: string;
};

type ImageTextCopy = {
  language: ImageTextRead["language"];
  text: "copied" | "notFound";
};

/** Only macOS and Windows ship text recognition. */
export const CAN_READ_IMAGE_TEXT =
  detectDesktopPlatform(navigator.userAgent) !== "other";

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

type CopyImageTextOptions = {
  history: MarkupHistory;
  image: ImageBitmap;
  isCurrent: () => boolean;
};

/** Null when the text is no longer wanted: nothing was copied then. */
const copyImageText = async ({
  history,
  image,
  isCurrent,
}: CopyImageTextOptions): Promise<ImageTextCopy | null> => {
  const png = await exportMarkup({ image, size: image, steps: history.steps });
  const { clipboardVersion, language, text } = await invoke<ImageTextRead>(
    "clipboard_read_image_text",
    png,
  );
  if (!isCurrent()) {
    return null;
  }
  if (text.trim() === "") {
    return { language, text: "notFound" };
  }
  const copied = await invoke<"copied" | "clipboardChanged">(
    "clipboard_copy_image_text",
    { clipboardVersion, text },
  );
  return copied === "copied" ? { language, text: "copied" } : null;
};

/**
 * Copies the text in the picture as it is marked up. Changing the picture or
 * leaving it ends the read, so text redacted meanwhile is never copied.
 */
export const useImageTextCopy = (history: MarkupHistory) => {
  const [result, setResult] = useState<{
    history: MarkupHistory;
    state: ImageTextState;
  }>({ history, state: { type: "idle" } });
  const state: ImageTextState =
    result.history === history ? result.state : { type: "idle" };

  const latestRead = useRef<symbol | null>(null);
  const isLatest = useLatestCallback(
    (read: symbol, readHistory: MarkupHistory) =>
      latestRead.current === read && readHistory === history,
  );
  useMountEffect(() => () => {
    latestRead.current = null;
  });

  const copy = (image: ImageBitmap) => {
    const read = Symbol("image text read");
    latestRead.current = read;
    const isCurrent = () => isLatest(read, history);
    const show = (next: ImageTextState) => {
      if (isCurrent()) {
        setResult({ history, state: next });
      }
    };
    show({ type: "reading" });
    const slow = setTimeout(
      () => show({ type: "readingSlowly" }),
      SLOW_READ_MS,
    );
    copyImageText({ history, image, isCurrent })
      .finally(() => {
        clearTimeout(slow);
      })
      .then((answer) => {
        show(
          answer === null ? { type: "idle" } : { copy: answer, type: "done" },
        );
        return undefined;
      })
      .catch((error: unknown) => {
        reportInvokeFailure(error);
        show({ type: "failed" });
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

/**
 * Floats over the picture's edge: taking room would resize the picture, under
 * the pointer when a new mark ends the message. Marks can be drawn through it.
 */
export const ImageTextMessage = ({ state }: { state: ImageTextState }) => {
  if (state.type === "idle") {
    return null;
  }
  return (
    <div className="pointer-events-none absolute inset-x-3 bottom-3 flex justify-center">
      <div
        className="bg-popover text-popover-foreground flex items-center gap-3 rounded-xl border px-3 py-2 text-xs shadow-md"
        role={state.type === "failed" ? "alert" : "status"}
      >
        <ImageTextMessageBody state={state} />
      </div>
    </div>
  );
};

type ImageTextMessageBodyProps = {
  state: Exclude<ImageTextState, { type: "idle" }>;
};

const ImageTextMessageBody = ({ state }: ImageTextMessageBodyProps) => {
  const t = useTranslations("clipboard");
  const locale = useLocale();
  switch (state.type) {
    case "failed":
      return <p className="text-destructive">{t("imageTextFailed")}</p>;
    case "reading":
      return <p>{t("imageTextReading")}</p>;
    case "readingSlowly":
      return <p>{t("imageTextReadingSlow")}</p>;
    case "done":
      break;
    default:
      state satisfies never;
      return panic("Unhandled image text state");
  }
  const { language, text } = state.copy;
  if (language !== "packMissing") {
    const copied =
      language === "available"
        ? t("imageTextCopied")
        : t("imageTextCopiedRough");
    return <p>{text === "copied" ? copied : t("imageTextNotFound")}</p>;
  }
  return (
    <>
      <p className="min-w-0">
        {text === "copied" ? t("imageTextCopiedRough") : null}{" "}
        {t("imageTextPackMissingWindows", {
          language:
            new Intl.DisplayNames([locale], { type: "language" }).of(locale) ??
            locale,
        })}
      </p>
      <Button
        className="pointer-events-auto shrink-0"
        onClick={() => {
          invoke("clipboard_open_text_recognition_settings").catch(
            reportInvokeFailure,
          );
        }}
        size="sm"
        type="button"
        variant="outline"
      >
        {t("imageTextOpenSettingsWindows")}
      </Button>
    </>
  );
};
