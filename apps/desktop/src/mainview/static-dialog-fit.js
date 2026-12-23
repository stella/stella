import { getCurrentWindow } from "@tauri-apps/api/window";
import { panic } from "better-result";

import { createCoalescedDrain } from "@stll/concurrency/coalesced-drain";

import { loadTypefaces, reportTypeface } from "../shared/typefaces";
import { desktopTelemetryWindowFromLabel } from "../telemetry/desktop-telemetry";

// Measure natural content, including the reserved title-bar inset. A change in
// wording or certificate/status details goes through the same fit operation.
/**
 * @param {(size: { width: number, height: number }) => Promise<{ maxWidth: number, maxHeight: number } | null>} resize Native caller-scoped content resize operation.
 */
export const fitStaticDialog = (resize) => {
  const element = document.querySelector(".dialog");
  if (!(element instanceof HTMLElement)) {
    panic("Static dialog markup must contain an HTML content element");
  }
  const dialog = element;
  const limits = {
    maxHeight: Math.min(960, screen.availHeight - 64),
    maxWidth: Math.min(720, screen.availWidth - 64),
  };
  /** @type {number | null} */
  let frame = null;
  let previous = "";
  let disposed = false;
  const fit = createCoalescedDrain(async () => {
    if (disposed) {
      return;
    }
    const { maxWidth, maxHeight } = limits;
    let width = Math.min(420, maxWidth);
    dialog.style.width = `${width}px`;
    while (dialog.scrollHeight > maxHeight && width < maxWidth) {
      width = Math.min(width + 60, maxWidth);
      dialog.style.width = `${width}px`;
    }
    const height = Math.ceil(dialog.getBoundingClientRect().height);
    const geometry = `${width}:${height}:${maxWidth}:${maxHeight}`;
    if (geometry === previous) {
      return;
    }
    previous = geometry;
    const bounds = await resize({ width, height });
    if (
      bounds &&
      (bounds.maxHeight !== maxHeight || bounds.maxWidth !== maxWidth)
    ) {
      limits.maxHeight = bounds.maxHeight;
      limits.maxWidth = bounds.maxWidth;
      schedule();
    }
  });
  const schedule = () => {
    if (disposed) {
      return;
    }
    frame ??= requestAnimationFrame(() => {
      frame = null;
      fit();
    });
  };
  const observer = new ResizeObserver(schedule);
  observer.observe(dialog);
  dialog.dataset["typeface"] = "loading";
  void loadTypefaces(dialog.textContent)
    .catch((/** @type {unknown} */ error) => {
      reportTypeface(
        desktopTelemetryWindowFromLabel(getCurrentWindow().label),
        error,
      );
    })
    .finally(() => {
      delete dialog.dataset["typeface"];
      schedule();
    });
  schedule();
  window.addEventListener(
    "pagehide",
    () => {
      disposed = true;
      observer.disconnect();
      if (frame !== null) {
        cancelAnimationFrame(frame);
      }
    },
    { once: true },
  );
};
