import { useRef, useState } from "react";

import { Result } from "better-result";
import { AppState, StyleSheet, View } from "react-native";
import { useLocale, useTranslations } from "use-intl";

import { BRAND_CLAIM } from "@stll/brand/claim";
import { Button } from "@stll/ui/button";
import { useExternalSyncEffect, useLatestCallback } from "@stll/ui/effects";
import { StellaWordmark } from "@stll/ui/stella-wordmark";
import { Text } from "@stll/ui/text";

import { FlutedBrandBackdrop } from "@/components/fluted-brand-backdrop";
import { useDeviceLockWords } from "@/components/use-device-lock-words";
import { useSignOut } from "@/components/use-sign-out";
import { epochMilliseconds } from "@/connection/clock";
import { useSession } from "@/connection/session-provider";
import { textStartingWithLatinName } from "@/i18n/latin-name-first";
import { deviceAccountStore } from "@/native/account-store";
import {
  authenticateDevice,
  canAuthenticateDevice,
  DEVICE_PRIVACY_AVAILABLE,
  setPrivacyBlurEnabled,
  setShieldLanguage,
} from "@/native/device-privacy";
import { setKeyboardPins } from "@/native/keyboard-dictation";
import { setScreenCovered } from "@/native/push-device";
import {
  DEFAULT_DEVICE_PRIVACY_PREFERENCES,
  effectivePrivacyBlur,
  readDevicePrivacyPreferences,
  shouldLockOnResume,
} from "@/state/device-privacy";
import type { DevicePrivacyPreferences } from "@/state/device-privacy";

type GateState = {
  readonly signInId: string;
  readonly status: "checking" | "locked" | "unlocked";
};

/**
 * Syncs the native App Switcher blur shield with the signed-in account's
 * device privacy settings and locks signed-in screens behind biometrics /
 * passcode both when restoring a persisted session on launch and when
 * returning from background. Fails closed when preference reads fail.
 */
export const DeviceLockGate = () => {
  const t = useTranslations("devicePrivacy");
  const lock = useDeviceLockWords();
  const settingsT = useTranslations("settings");
  const locale = useLocale();
  const { state } = useSession();
  const session =
    state.status === "signed-in" ? (state.source.session() ?? null) : null;
  const [gate, setGate] = useState<GateState | null>(null);
  const [unlocking, setUnlocking] = useState(false);
  const { leave, leaving: signingOut } = useSignOut();
  const prefsRef = useRef<DevicePrivacyPreferences>(
    DEFAULT_DEVICE_PRIVACY_PREFERENCES,
  );
  const backgroundedAtRef = useRef<number | null>(null);

  // Until preferences finish loading for a newly restored session, keep the
  // screen covered so force-quitting and reopening never flashes matters.
  let status: GateState["status"] = "checking";
  if (!DEVICE_PRIVACY_AVAILABLE || session === null) {
    status = "unlocked";
  } else if (gate?.signInId === session.signInId) {
    status = gate.status;
  }

  const covered = status !== "unlocked";
  useExternalSyncEffect(() => {
    setScreenCovered(covered);
    return () => {
      setScreenCovered(false);
    };
  }, [covered]);

  const attemptUnlock = useLatestCallback(async (signInId: string) => {
    if (unlocking) {
      return;
    }
    setUnlocking(true);
    const ok = await authenticateDevice(lock.reason());
    setUnlocking(false);
    if (ok) {
      setGate({ signInId, status: "unlocked" });
    }
  });

  useExternalSyncEffect(() => {
    setShieldLanguage(locale);
  }, [locale]);

  useExternalSyncEffect(() => {
    if (!DEVICE_PRIVACY_AVAILABLE || session === null) {
      prefsRef.current = DEFAULT_DEVICE_PRIVACY_PREFERENCES;
      setPrivacyBlurEnabled(false);
      backgroundedAtRef.current = null;
      return undefined;
    }
    const guard = { cancelled: false };

    const syncInitial = async () => {
      const outcome = await readDevicePrivacyPreferences(
        deviceAccountStore,
        session,
      );
      if (guard.cancelled) {
        return;
      }
      if (Result.isError(outcome)) {
        // Fail closed: keep protection on and require unlock if available.
        setPrivacyBlurEnabled(true);
        if (canAuthenticateDevice()) {
          setGate({ signInId: session.signInId, status: "locked" });
          void attemptUnlock(session.signInId);
        } else {
          setGate({ signInId: session.signInId, status: "unlocked" });
        }
        return;
      }
      prefsRef.current = outcome.value;
      setPrivacyBlurEnabled(effectivePrivacyBlur(outcome.value));
      if (outcome.value.appLock && canAuthenticateDevice()) {
        setGate({ signInId: session.signInId, status: "locked" });
        void attemptUnlock(session.signInId);
      } else {
        setGate({ signInId: session.signInId, status: "unlocked" });
      }
    };
    void syncInitial();

    const subscription = AppState.addEventListener("change", (next) => {
      if (next === "background") {
        if (prefsRef.current.appLock) {
          setKeyboardPins(null);
        }
        backgroundedAtRef.current = epochMilliseconds();
        return;
      }
      if (next === "active") {
        void (async () => {
          const outcome = await readDevicePrivacyPreferences(
            deviceAccountStore,
            session,
          );
          if (guard.cancelled) {
            return;
          }
          if (Result.isOk(outcome)) {
            prefsRef.current = outcome.value;
            setPrivacyBlurEnabled(effectivePrivacyBlur(outcome.value));
          }
          // On a failed read, preserve last known prefsRef.current and native
          // shield, and fail closed by locking if biometrics are available.
          const readFailed = Result.isError(outcome);
          const shouldLock =
            canAuthenticateDevice() &&
            (readFailed ||
              shouldLockOnResume({
                appLock: prefsRef.current.appLock,
                backgroundedAtMs: backgroundedAtRef.current,
                nowMs: epochMilliseconds(),
              }));
          backgroundedAtRef.current = null;
          if (shouldLock) {
            setKeyboardPins(null);
            setGate({ signInId: session.signInId, status: "locked" });
            void attemptUnlock(session.signInId);
          }
        })();
      }
    });

    return () => {
      guard.cancelled = true;
      subscription.remove();
    };
  }, [session, attemptUnlock]);

  if (session === null || status === "unlocked") {
    return null;
  }

  const title = textStartingWithLatinName(locale, t("lockedTitle"));
  return (
    <View
      accessibilityViewIsModal
      className="bg-background items-center justify-center gap-6 px-8"
      style={StyleSheet.absoluteFill}
    >
      <FlutedBrandBackdrop />
      <View className="items-center gap-3">
        <StellaWordmark locale={locale} height={36} />
        <Text className="text-center" variant="caption">
          {BRAND_CLAIM[locale]}
        </Text>
      </View>
      {status === "locked" && !unlocking ? (
        <>
          <View className="items-center gap-1.5">
            <Text
              accessibilityRole="header"
              accessibilityLabel={title.accessibilityLabel}
              variant="title"
            >
              {title.display}
            </Text>
            <Text className="text-center" variant="caption">
              {lock.hint}
            </Text>
          </View>
          <View className="w-full max-w-xs gap-3">
            <Button
              disabled={signingOut}
              onPress={() => {
                void attemptUnlock(session.signInId);
              }}
              size="lg"
            >
              {t("unlock")}
            </Button>
            <Button
              disabled={signingOut}
              loading={signingOut}
              onPress={() => {
                leave(() => {
                  setGate(null);
                });
              }}
              variant="ghost"
            >
              {settingsT("signOut")}
            </Button>
          </View>
        </>
      ) : null}
    </View>
  );
};
