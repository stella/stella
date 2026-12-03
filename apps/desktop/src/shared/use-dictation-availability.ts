import { useState } from "react";

import { invoke } from "@tauri-apps/api/core";
import { Result } from "better-result";

import { useMountEffect } from "@stll/ui/effects";

import {
  DESKTOP_TELEMETRY_ERROR_CODES,
  DESKTOP_TELEMETRY_OPERATIONS,
  rejectionReason,
  reportDesktopError,
} from "../telemetry/desktop-telemetry";
import type { DesktopTelemetryWindow } from "../telemetry/desktop-telemetry";
import { subscribeDesktopEvent } from "./desktop-events";
import { isDictationAccess } from "./dictation-access";
import type { DictationAccess } from "./dictation-access";

type DictationAvailability = "loading" | DictationAccess;

const dictationAccess = (snapshot: unknown): DictationAccess =>
  typeof snapshot === "object" &&
  snapshot !== null &&
  "access" in snapshot &&
  isDictationAccess(snapshot.access)
    ? snapshot.access
    : "unavailable";

/**
 * Whether this build and account offer dictation, which decides the
 * Dictation page and every way into it. Turned off by the organization, the
 * page stays to say so and no other way in is offered. Reads the snapshot
 * again on every dictation change, which the native side also sends when the
 * server's decision changes.
 */
export const useDictationAvailability = (
  telemetryWindow: DesktopTelemetryWindow,
) => {
  const [availability, setAvailability] =
    useState<DictationAvailability>("loading");

  useMountEffect(() => {
    let disposed = false;
    let request = 0;
    const read = async () => {
      request += 1;
      const current = request;
      const result = await Result.tryPromise(async () =>
        invoke<unknown>("dictation_get_snapshot"),
      );
      if (disposed || current !== request) {
        return;
      }
      setAvailability(
        Result.isOk(result) ? dictationAccess(result.value) : "unavailable",
      );
    };
    const stopListening = subscribeDesktopEvent({
      event: "dictation-changed",
      handler: () => {
        void read();
      },
      onError: (rejection) => {
        reportDesktopError({
          code: DESKTOP_TELEMETRY_ERROR_CODES.eventSubscriptionFailed,
          operation: DESKTOP_TELEMETRY_OPERATIONS.runtime,
          ...rejectionReason(rejection),
          window: telemetryWindow,
        });
        setAvailability("unavailable");
      },
    });
    void read();
    return () => {
      disposed = true;
      stopListening();
    };
  });

  return availability;
};
