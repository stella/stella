import { Suspense, use, useState, useTransition } from "react";

import { Result } from "better-result";
import { Alert } from "react-native";
import { useTranslations } from "use-intl";

import { SettingSwitch } from "@/components/setting-switch";
import { SettingsCard } from "@/components/settings-card";
import type { StoredSession } from "@/connection/session";
import { deviceAccountStore } from "@/native/account-store";
import {
  authenticateDevice,
  canAuthenticateDevice,
  DEVICE_PRIVACY_AVAILABLE,
  setPrivacyBlurEnabled,
} from "@/native/device-privacy";
import {
  keyboardPinsAvailable,
  setKeyboardPins,
} from "@/native/keyboard-dictation";
import {
  effectivePrivacyBlur,
  readDevicePrivacyPreferences,
  writeDevicePrivacyPreferences,
} from "@/state/device-privacy";
import type { DevicePrivacyPreferences } from "@/state/device-privacy";

/**
 * Per-device legal privacy controls in Settings: Face ID / Touch ID / passcode
 * app lock and App Switcher blur shield.
 */
export const DevicePrivacySetting = ({
  session,
}: {
  session: StoredSession;
}) => {
  const t = useTranslations("devicePrivacy");
  const pins = useTranslations("pinSync");
  const read = async () => {
    const outcome = await readDevicePrivacyPreferences(
      deviceAccountStore,
      session,
    );
    return Result.isOk(outcome) ? outcome.value : null;
  };
  const [stored, setStored] = useState(read);
  const [saving, startSaving] = useTransition();

  if (!DEVICE_PRIVACY_AVAILABLE) {
    return null;
  }

  const biometricsAvailable = canAuthenticateDevice();

  const save = (
    change: (current: DevicePrivacyPreferences) => DevicePrivacyPreferences,
  ) => {
    startSaving(async () => {
      const current = await stored;
      if (current === null) {
        return;
      }
      const next = change(current);
      // Verify the device owner before turning app lock on or off.
      if (next.appLock !== current.appLock) {
        const verified = await authenticateDevice(t("unlockReason"));
        if (!verified) {
          return;
        }
        if (next.appLock && keyboardPinsAvailable() && !setKeyboardPins(null)) {
          Alert.alert(pins("keyboardFailed"));
          return;
        }
      }
      await writeDevicePrivacyPreferences(
        deviceAccountStore,
        session,
        next,
      ).catch(() => undefined);
      setPrivacyBlurEnabled(effectivePrivacyBlur(next));
      const kept = read();
      await kept;
      setStored(kept);
    });
  };

  return (
    <SettingsCard title={t("sectionTitle")}>
      <Suspense fallback={null}>
        <DevicePrivacySwitches
          biometricsAvailable={biometricsAvailable}
          disabled={saving}
          onAppLock={(appLock) => {
            save((current) => ({
              ...current,
              appLock,
              privacyBlur: appLock ? true : current.privacyBlur,
            }));
          }}
          onPrivacyBlur={(privacyBlur) => {
            save((current) => ({ ...current, privacyBlur }));
          }}
          stored={stored}
        />
      </Suspense>
    </SettingsCard>
  );
};

const DevicePrivacySwitches = ({
  biometricsAvailable,
  disabled,
  onAppLock,
  onPrivacyBlur,
  stored,
}: {
  biometricsAvailable: boolean;
  disabled: boolean;
  onAppLock: (next: boolean) => void;
  onPrivacyBlur: (next: boolean) => void;
  stored: Promise<DevicePrivacyPreferences | null>;
}) => {
  const t = useTranslations("devicePrivacy");
  const prefs = use(stored);
  if (prefs === null) {
    return null;
  }

  return (
    <>
      {biometricsAvailable ? (
        <SettingSwitch
          variant="settings"
          title={t("appLock")}
          hint={t("appLockHint")}
          checked={prefs.appLock}
          disabled={disabled}
          onCheckedChange={onAppLock}
        />
      ) : null}
      <SettingSwitch
        variant="settings"
        last
        title={t("privacyBlur")}
        hint={t("privacyBlurHint")}
        checked={effectivePrivacyBlur(prefs)}
        disabled={disabled || prefs.appLock}
        onCheckedChange={onPrivacyBlur}
      />
    </>
  );
};
