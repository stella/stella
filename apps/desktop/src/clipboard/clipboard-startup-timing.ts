import { invoke } from "@tauri-apps/api/core";

import {
  DESKTOP_TELEMETRY_SPANS,
  DESKTOP_TELEMETRY_WINDOWS,
  reportDesktopTiming,
} from "../telemetry/desktop-telemetry";
import type { DesktopTelemetrySpan } from "../telemetry/desktop-telemetry";
import type { ClipboardSnapshot } from "./clipboard-types";

// Each span is reported once per page load. Guards live at module level so
// StrictMode double effects and hot reloads cannot duplicate a measurement.
const reported = new Set<DesktopTelemetrySpan>();

const claim = (span: DesktopTelemetrySpan) => {
  if (reported.has(span)) {
    return false;
  }
  reported.add(span);
  return true;
};

const reportSinceNavigation = (span: DesktopTelemetrySpan) => {
  reportDesktopTiming({
    durationMs: performance.now(),
    span,
    window: DESKTOP_TELEMETRY_WINDOWS.clipboard,
  });
};

export const markClipboardShellCommit = () => {
  if (claim(DESKTOP_TELEMETRY_SPANS.clipboardShellCommit)) {
    reportSinceNavigation(DESKTOP_TELEMETRY_SPANS.clipboardShellCommit);
  }
};

/** Measures the round trip of the first snapshot request only. */
export const measureClipboardSnapshotRequest = async <T>(
  request: Promise<T>,
): Promise<T> => {
  if (!claim(DESKTOP_TELEMETRY_SPANS.clipboardSnapshotRequest)) {
    return request;
  }
  const started = performance.now();
  try {
    return await request;
  } finally {
    reportDesktopTiming({
      durationMs: performance.now() - started,
      span: DESKTOP_TELEMETRY_SPANS.clipboardSnapshotRequest,
      window: DESKTOP_TELEMETRY_WINDOWS.clipboard,
    });
  }
};

const afterNextPaint = (callback: () => void) => {
  requestAnimationFrame(() => {
    requestAnimationFrame(callback);
  });
};

let awaitedPaint = 0;

/**
 * Says that the clips are on screen, once the next frame is painted. Native
 * code holds the time of the request this answers, and drops a paint nobody
 * waits for: measured here, an open would leave out the time the page itself
 * needs to wake up.
 */
export const reportClipsPainted = () => {
  awaitedPaint += 1;
  const paint = awaitedPaint;
  afterNextPaint(() => {
    if (paint !== awaitedPaint) {
      return;
    }
    void invoke("clipboard_report_painted").catch(() => undefined);
  });
};

/**
 * The window was hidden before its paint. A hidden page may draw no frames, so
 * the report would come with the next open and end that wait too early.
 */
export const dropClipsPaintReport = () => {
  awaitedPaint += 1;
};

/**
 * Call after React committed a snapshot. First paint is the frame after the
 * first applied snapshot; history ready is the first snapshot whose
 * persistence has settled, which can arrive later when initialization was
 * still running at the first read.
 */
export const markClipboardSnapshotApplied = (snapshot: ClipboardSnapshot) => {
  if (claim(DESKTOP_TELEMETRY_SPANS.clipboardFirstPaint)) {
    afterNextPaint(() => {
      reportSinceNavigation(DESKTOP_TELEMETRY_SPANS.clipboardFirstPaint);
    });
    reportClipsPainted();
  }
  if (
    snapshot.persistence.status !== "initializing" &&
    claim(DESKTOP_TELEMETRY_SPANS.clipboardHistoryReady)
  ) {
    reportSinceNavigation(DESKTOP_TELEMETRY_SPANS.clipboardHistoryReady);
  }
};
