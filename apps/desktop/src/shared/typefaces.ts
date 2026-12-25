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

/** Waits until the web view has said that the page is loaded, which is when the
 *  native side shows a window. WebKit counts whatever is asked for before then
 *  as part of the page: code, or a typeface, which it asks for by itself, even
 *  for an empty page. A file that is never answered would keep the window
 *  hidden or, where it is already open, blank. So the page asks for these only
 *  after this. */
export const pageLoaded = async () => {
  if (document.readyState !== "complete") {
    await new Promise<void>((resolve) => {
      window.addEventListener(
        "load",
        () => {
          resolve();
        },
        { once: true },
      );
    });
  }
  // WebKit says so once the event is over, so before the next task. A message
  // is one that comes at once in a hidden page too, where timers come late.
  const { port1, port2 } = new MessageChannel();
  await new Promise<void>((resolve) => {
    port1.addEventListener(
      "message",
      () => {
        resolve();
      },
      { once: true },
    );
    port1.start();
    port2.postMessage(null);
  });
  port1.close();
};

/** Loads the typefaces the window is set in, for the letters of `text`: text
 *  drawn before its face is there changes shape once it is. The rules that
 *  name the files come from here alone, so no page asks for one while it
 *  loads. Fails when a file does not load, or not in time; the text is then
 *  drawn in a typeface of the computer. */
export const loadTypefaces = async (text: string) => {
  await pageLoaded();
  await withTimeout(
    async () => {
      await import("@stll/brand/fonts.css");
      await document.fonts.load(
        `1em ${getComputedStyle(document.body).fontFamily}`,
        text,
      );
    },
    { label: "typefaces", timeoutMs: TYPEFACE_WAIT_MS },
  );
};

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
