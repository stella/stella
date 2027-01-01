import { useState } from "react";

import { AppState } from "react-native";
import { useTranslations } from "use-intl";

import { useMountEffect } from "@stll/ui/effects";

import {
  canAuthenticateDevice,
  deviceLockMethod,
} from "@/native/device-privacy";

const current = () => {
  if (!canAuthenticateDevice()) {
    return null;
  }
  const method = deviceLockMethod() ?? "unknown";
  switch (method) {
    case "face":
    case "touch":
    case "passcode":
    case "fingerprint":
    case "screen":
      return method;
    default:
      return "unknown";
  }
};

export const useDeviceLockWords = () => {
  const t = useTranslations("devicePrivacy");
  const [method, setMethod] = useState(current);
  useMountEffect(() => {
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") {
        setMethod(current());
      }
    });
    return () => subscription.remove();
  });
  const known = method !== null && method !== "unknown";
  const title = known ? t("lockWith", { method }) : t("appLock");
  return {
    title: method === null ? null : title,
    hint: known ? t("verifyWith", { method }) : t("lockedHint"),
    // The automatic prompt can run on resume before React renders the new method.
    reason: () => {
      const latest = current();
      return latest !== null && latest !== "unknown"
        ? t("verifyWith", { method: latest })
        : t("unlockReason");
    },
  };
};
