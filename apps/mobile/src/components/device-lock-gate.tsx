import { useRef, useState, useTransition } from "react";

import { AppState, StyleSheet, View } from "react-native";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { useExternalSyncEffect, useLatestCallback } from "@stll/ui/effects";
import { StellaWordmarkLatin } from "@stll/ui/stella-wordmark";
import { Text } from "@stll/ui/text";

import { epochMilliseconds } from "@/connection/clock";
import { useSession } from "@/connection/session-provider";
import { deviceAccountStore } from "@/native/account-store";
import {
  authenticateDevice,
  canAuthenticateDevice,
  DEVICE_PRIVACY_AVAILABLE,
  setPrivacyBlurEnabled,
} from "@/native/device-privacy";
import {
  DEFAULT_DEVICE_PRIVACY_PREFERENCES,
  effectivePrivacyBlur,
  readDevicePrivacyPreferences,
  shouldLockOnResume,
} from "@/state/device-privacy";
import type { DevicePrivacyPreferences } from "@/state/device-privacy";

/**
 * Syncs the native App Switcher blur shield with the signed-in account's
 * device privacy settings and locks signed-in screens behind Face ID / Touch ID
 * / device passcode when returning from background.
 */
export const DeviceLockGate = () => {
  const t = useTranslations("devicePrivacy");
  const settingsT = useTranslations("settings");
  const { signOut, state } = useSession();
  const session =
    state.status === "signed-in" ? (state.source.session() ?? null) : null;
  const [lockedSignInId, setLockedSignInId] = useState<string | null>(null);
  const [unlocking, setUnlocking] = useState(false);
  const [signingOut, startSignOut] = useTransition();
  const prefsRef = useRef<DevicePrivacyPreferences>(
    DEFAULT_DEVICE_PRIVACY_PREFERENCES,
  );
  const backgroundedAtRef = useRef<number | null>(null);

  const locked =
    lockedSignInId !== null && lockedSignInId === session?.signInId;

  const attemptUnlock = useLatestCallback(async () => {
    if (unlocking) {
      return;
    }
    setUnlocking(true);
    const ok = await authenticateDevice(t("unlockReason"));
    setUnlocking(false);
    if (ok) {
      setLockedSignInId(null);
    }
  });

  useExternalSyncEffect(() => {
    if (!DEVICE_PRIVACY_AVAILABLE || session === null) {
      prefsRef.current = DEFAULT_DEVICE_PRIVACY_PREFERENCES;
      setPrivacyBlurEnabled(false);
      backgroundedAtRef.current = null;
      return undefined;
    }
    let cancelled = false;
    const syncPreferences = async () => {
      const prefs = await readDevicePrivacyPreferences(
        deviceAccountStore,
        session,
      ).catch(() => DEFAULT_DEVICE_PRIVACY_PREFERENCES);
      if (cancelled) {
        return;
      }
      prefsRef.current = prefs;
      setPrivacyBlurEnabled(effectivePrivacyBlur(prefs));
    };
    void syncPreferences();

    const subscription = AppState.addEventListener("change", (next) => {
      if (next === "background") {
        backgroundedAtRef.current = epochMilliseconds();
        return;
      }
      if (next === "active") {
        void (async () => {
          await syncPreferences();
          if (cancelled) {
            return;
          }
          const shouldLock =
            canAuthenticateDevice() &&
            shouldLockOnResume({
              appLock: prefsRef.current.appLock,
              backgroundedAtMs: backgroundedAtRef.current,
              nowMs: epochMilliseconds(),
            });
          backgroundedAtRef.current = null;
          if (shouldLock) {
            setLockedSignInId(session.signInId);
            void attemptUnlock();
          }
        })();
      }
    });

    return () => {
      cancelled = true;
      subscription.remove();
    };
  }, [session, attemptUnlock]);

  if (!locked) {
    return null;
  }

  return (
    <View
      accessibilityViewIsModal
      className="bg-background items-center justify-center gap-6 px-8"
      style={StyleSheet.absoluteFill}
    >
      <StellaWordmarkLatin height={28} />
      <View className="items-center gap-2">
        <Text accessibilityRole="header" variant="title">
          {t("lockedTitle")}
        </Text>
        <Text className="text-center" variant="caption">
          {t("lockedHint")}
        </Text>
      </View>
      <View className="w-full max-w-xs gap-3">
        <Button
          disabled={unlocking || signingOut}
          loading={unlocking}
          onPress={() => {
            void attemptUnlock();
          }}
          size="lg"
        >
          {t("unlock")}
        </Button>
        <Button
          disabled={unlocking || signingOut}
          loading={signingOut}
          onPress={() => {
            startSignOut(async () => {
              const outcome = await signOut();
              if (outcome.isOk()) {
                setLockedSignInId(null);
              }
            });
          }}
          variant="ghost"
        >
          {settingsT("signOut")}
        </Button>
      </View>
    </View>
  );
};
