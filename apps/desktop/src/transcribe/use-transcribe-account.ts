import { useState } from "react";

import { invoke } from "@tauri-apps/api/core";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { useExternalSyncEffect } from "@stll/ui/effects";

import {
  ACCOUNT_STATUS,
  accountAvatar,
  accountStatusTone,
} from "../mainview/account-presentation";
import { subscribeDesktopEvent } from "../shared/desktop-events";
import type { SidebarAccount } from "../shared/DesktopSidebarFooter";
import {
  DESKTOP_TELEMETRY_ERROR_CODES,
  DESKTOP_TELEMETRY_OPERATIONS,
  DESKTOP_TELEMETRY_WINDOWS,
  rejectionReason,
  reportDesktopError,
} from "../telemetry/desktop-telemetry";

const ACCOUNT_CHANGED_EVENT = "desktop-account-changed";

type DisplayIdentity =
  | {
      status: "connected";
      /** The member's name, or their email when they have none. */
      name: string;
      avatar: string | null;
    }
  | { status: "reconnectRequired" }
  | { status: "expired" }
  | { status: "disconnected" };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const isDisplayIdentity = (value: unknown): value is DisplayIdentity => {
  if (!isRecord(value) || typeof value["status"] !== "string") {
    return false;
  }
  switch (value["status"]) {
    case "connected":
      return (
        typeof value["name"] === "string" &&
        (value["avatar"] === null || typeof value["avatar"] === "string")
      );
    case "reconnectRequired":
    case "expired":
    case "disconnected":
      return true;
    default:
      return false;
  }
};

/** The read-only identity this window may read, kept in step with
 *  `desktop-account-changed`. Only the Transcribe window is allowed it. */
const useDisplayIdentity = (): DisplayIdentity | null => {
  const [identity, setIdentity] = useState<DisplayIdentity | null>(null);

  useExternalSyncEffect(() => {
    let active = true;
    // Read once listening, so no change between the read and the
    // subscription is missed; each read answers in order of asking.
    let asked = 0;
    const read = async () => {
      asked += 1;
      const ask = asked;
      const result = await Result.tryPromise(async () =>
        invoke<unknown>("account_get_display_identity"),
      );
      if (!active || ask !== asked) {
        return;
      }
      if (Result.isError(result)) {
        reportDesktopError({
          code: DESKTOP_TELEMETRY_ERROR_CODES.invokeFailed,
          operation: DESKTOP_TELEMETRY_OPERATIONS.runtime,
          ...rejectionReason(result.error.cause),
          window: DESKTOP_TELEMETRY_WINDOWS.transcribe,
        });
        return;
      }
      if (!isDisplayIdentity(result.value)) {
        reportDesktopError({
          code: DESKTOP_TELEMETRY_ERROR_CODES.invalidResponse,
          operation: DESKTOP_TELEMETRY_OPERATIONS.runtime,
          window: DESKTOP_TELEMETRY_WINDOWS.transcribe,
        });
        return;
      }
      setIdentity(result.value);
    };
    const stop = subscribeDesktopEvent<unknown>({
      event: ACCOUNT_CHANGED_EVENT,
      handler: () => {
        void read();
      },
      onSubscribed: () => {
        void read();
      },
      onError: (rejection) => {
        reportDesktopError({
          code: DESKTOP_TELEMETRY_ERROR_CODES.eventSubscriptionFailed,
          operation: DESKTOP_TELEMETRY_OPERATIONS.runtime,
          ...rejectionReason(rejection),
          window: DESKTOP_TELEMETRY_WINDOWS.transcribe,
        });
      },
    });
    return () => {
      active = false;
      stop();
    };
  }, []);

  return identity;
};

/** The Transcribe window's account, as its sidebar footer shows it. */
export const useTranscribeAccount = (): SidebarAccount => {
  const t = useTranslations("settings");
  const identity = useDisplayIdentity();
  if (identity === null) {
    return { avatar: null, name: null, status: null };
  }
  const { status, statusKey } = ACCOUNT_STATUS[identity.status];
  const tone = accountStatusTone(status);
  const connected = identity.status === "connected" ? identity : null;
  return {
    avatar: connected === null ? null : accountAvatar(connected.avatar),
    name: connected?.name ?? null,
    status: tone === null ? null : { label: t(statusKey), tone },
  };
};
