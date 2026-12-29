import { panic } from "better-result";

import { stripDirectionalControls } from "@stll/ui/bidi-text";

import { isDocxFile } from "@/lib/consts";

/**
 * Type-narrowing `.includes()` that avoids
 * `as readonly string[]` at every call site.
 */
// SAFETY: Widening the array element type is sound
// because `.includes()` only checks equality.
export const includesValue = <T extends string>(
  arr: readonly T[],
  value: string,
): value is T => arr.some((candidate) => candidate === value);

/** Only for exports with an explicit reason to skip inspection. New Word
 * downloads go through prepareDownload before reaching this browser save. */
export const downloadFile = (
  blob: Blob,
  fileName: string,
  kind:
    | "reviewed"
    | "non-word"
    | "archive"
    | "recovery"
    | "received-attachment"
    | "review-export"
    | "user-attachment"
    // A skill file is working material for its owner, not a document to send.
    | "skill-resource",
) => {
  if (kind === "non-word" && isDocxFile({ name: fileName, type: blob.type })) {
    panic("Word files require prepareDownload");
  }
  const url = URL.createObjectURL(blob);

  const link = document.createElement("a");
  link.href = url;
  link.download = stripDirectionalControls(fileName);

  document.body.append(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
};

/**
 * Force a synchronous style and layout flush so pending DOM writes (a class
 * change, an injected style) take effect before the next mutation. Reading a
 * layout property is the side effect; the returned value is intentionally
 * discarded.
 */
export const forceReflow = (element: HTMLElement): void => {
  element.getBoundingClientRect();
};
