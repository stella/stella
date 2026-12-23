import { withTimeout } from "@stll/concurrency/with-timeout";

import {
  describeError,
  DESKTOP_TELEMETRY_ERROR_CODES,
  DESKTOP_TELEMETRY_OPERATIONS,
  reportDesktopError,
} from "../telemetry/desktop-telemetry";
import type { DesktopTelemetryWindow } from "../telemetry/desktop-telemetry";

/** How long a window waits for its letters. The files come with the app, so
 *  one that takes longer has a fault, and the text matters more. */
const TYPEFACE_WAIT_MS = 1000;

/** Loads the typefaces the window is set in, for the letters of `text`: text
 *  drawn before its face is there changes shape once it is. `declare` brings
 *  the rules that name the files, where the page did not come with them. Fails
 *  when a file does not load, or not in time; the text is then drawn in a
 *  typeface of the computer. */
export const loadTypefaces = async (
  text: string,
  declare?: () => Promise<unknown>,
) =>
  await withTimeout(
    async () => {
      await declare?.();
      await document.fonts.load(
        `1em ${getComputedStyle(document.body).fontFamily}`,
        text,
      );
    },
    { label: "typefaces", timeoutMs: TYPEFACE_WAIT_MS },
  );

/** Reports a window that opened without its typeface. */
export const reportTypeface = (
  window: DesktopTelemetryWindow,
  error: unknown,
) => {
  reportDesktopError({
    code: DESKTOP_TELEMETRY_ERROR_CODES.typefaceUnavailable,
    detail: describeError(error),
    operation: DESKTOP_TELEMETRY_OPERATIONS.render,
    window,
  });
};
