import { useState } from "react";
import type { RefObject } from "react";

import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { useExternalSyncEffect } from "@stll/ui/effects";

import {
  DESKTOP_TELEMETRY_ERROR_CODES,
  DESKTOP_TELEMETRY_OPERATIONS,
  reportDesktopError,
} from "../telemetry/desktop-telemetry";
import type { DesktopTelemetryWindow } from "../telemetry/desktop-telemetry";
import { isMicrophonesSnapshot, SYSTEM_DEFAULT } from "./dictation-microphone";
import type { MicrophonesSnapshot } from "./dictation-microphone";

const DEVICE_REFRESH_MS = 1000;

type MicrophonesOptions = {
  read: () => Promise<unknown>;
  active: boolean;
  refresh: "focus" | "menu";
  telemetryWindow: DesktopTelemetryWindow;
  pendingChoice?: RefObject<Promise<void>> | undefined;
};

export const useMicrophones = ({
  read,
  active,
  refresh,
  telemetryWindow,
  pendingChoice,
}: MicrophonesOptions) => {
  const t = useTranslations("dictation.microphone");
  const [snapshot, setSnapshot] = useState<MicrophonesSnapshot | null>(null);
  const [failed, setFailed] = useState(false);
  useExternalSyncEffect(() => {
    if (!active) {
      return undefined;
    }
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    let reported = false;
    const load = async () => {
      if (pendingChoice) {
        await pendingChoice.current;
        if (disposed) {
          return;
        }
      }
      const result = await Result.tryPromise(read);
      if (disposed) {
        return;
      }
      if (Result.isError(result) || !isMicrophonesSnapshot(result.value)) {
        if (!reported) {
          reportDesktopError({
            code: DESKTOP_TELEMETRY_ERROR_CODES.invokeFailed,
            operation: DESKTOP_TELEMETRY_OPERATIONS.runtime,
            window: telemetryWindow,
          });
          reported = true;
        }
        setFailed(true);
      } else {
        reported = false;
        setFailed(false);
        setSnapshot(result.value);
      }
      // A nonactivating preview never receives window focus. Only enumerate
      // while its menu is mounted, with at most one read in flight.
      if (refresh === "menu") {
        timer = setTimeout(onRefresh, DEVICE_REFRESH_MS);
      }
    };
    const onRefresh = () => {
      void load();
    };
    onRefresh();
    if (refresh === "focus") {
      window.addEventListener("focus", onRefresh);
    }
    return () => {
      disposed = true;
      clearTimeout(timer);
      window.removeEventListener("focus", onRefresh);
    };
  }, [active, pendingChoice, read, refresh, telemetryWindow]);

  const defaultLabel =
    snapshot === null || snapshot.defaultName === null
      ? t("systemDefault")
      : t("systemDefaultNamed", { name: snapshot.defaultName });
  const options =
    snapshot === null
      ? []
      : [
          { id: SYSTEM_DEFAULT, label: defaultLabel },
          ...snapshot.devices.map(({ id, name, bluetooth }) => ({
            id,
            label: bluetooth ? t("bluetoothDevice", { name }) : name,
          })),
        ];
  return { snapshot, setSnapshot, options, defaultLabel, failed };
};
