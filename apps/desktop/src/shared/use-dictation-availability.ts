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
import { isHoldKey } from "./hold-key";
import type { HoldKey } from "./hold-key";
import { isShortcutKeys, sameShortcut } from "./shortcut-keys";
import type { ShortcutKeys } from "./shortcut-keys";

type DictationAvailability = "loading" | DictationAccess;

/** The key that starts a dictation. */
export type DictationKey = { holdKey: HoldKey; keys: ShortcutKeys };

type DictationOffer = {
  availability: DictationAvailability;
  /** Null while no dictation can start: until dictation is on, its key is
   *  heard and the speech model or stella AI can write the text, and while one
   *  records. */
  key: DictationKey | null;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const dictationKey = (
  snapshot: Record<string, unknown>,
): DictationKey | null => {
  const { destination, holdKey, keys, model } = snapshot;
  const canTranscribe =
    destination === "cloud" || (isRecord(model) && model["status"] === "ready");
  return snapshot["enabled"] === true &&
    snapshot["holdKeyWaiting"] === false &&
    snapshot["shortcutTaken"] === false &&
    snapshot["phase"] !== "recording" &&
    canTranscribe &&
    isHoldKey(holdKey) &&
    isShortcutKeys(keys)
    ? { holdKey, keys }
    : null;
};

const sameKey = (left: DictationKey | null, right: DictationKey | null) =>
  left === null || right === null
    ? left === right
    : left.holdKey === right.holdKey && sameShortcut(left.keys, right.keys);

/** Keeps the previous offer when nothing in it changed: the event comes with
 *  every step of a download and of a dictation. */
const nextOffer = (previous: DictationOffer, next: DictationOffer) =>
  previous.availability === next.availability && sameKey(previous.key, next.key)
    ? previous
    : next;

const dictationOffer = (snapshot: unknown): DictationOffer => {
  if (!isRecord(snapshot) || !isDictationAccess(snapshot["access"])) {
    return { availability: "unavailable", key: null };
  }
  const availability = snapshot["access"];
  return {
    availability,
    key: availability === "available" ? dictationKey(snapshot) : null,
  };
};

/**
 * Whether this build and account offer dictation, which decides the
 * Dictation page and every way into it. Turned off by the organization, the
 * page stays to say so and no other way in is offered. Reads the snapshot
 * again on every dictation change, which the native side also sends when the
 * server's decision changes.
 */
export const useDictationAvailability = (
  telemetryWindow: DesktopTelemetryWindow,
) => useDictationOffer(telemetryWindow).availability;

/** The same, with the key that starts a dictation once it is set up. */
export const useDictationOffer = (telemetryWindow: DesktopTelemetryWindow) => {
  const [offer, setOffer] = useState<DictationOffer>({
    availability: "loading",
    key: null,
  });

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
      const next = dictationOffer(Result.isOk(result) ? result.value : null);
      setOffer((previous) => nextOffer(previous, next));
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
        setOffer(dictationOffer(null));
      },
    });
    void read();
    return () => {
      disposed = true;
      stopListening();
    };
  });

  return offer;
};
