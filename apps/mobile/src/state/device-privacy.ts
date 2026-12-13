import { Result } from "better-result";
import * as v from "valibot";

import type { AccountStore } from "@/state/recent-searches";
import { keyPart } from "@/state/recent-searches";

/**
 * Per-account device privacy controls: optional Face ID / Touch ID / passcode
 * app lock on return from background, and App Switcher blur so privileged
 * client matters are not visible in multitasking snapshots.
 */
export type DevicePrivacyPreferences = {
  readonly appLock: boolean;
  readonly privacyBlur: boolean;
};

export const DEFAULT_DEVICE_PRIVACY_PREFERENCES: DevicePrivacyPreferences = {
  appLock: false,
  privacyBlur: false,
};

/**
 * Brief grace window so system sheets (camera, share sheet, biometric prompt)
 * do not immediately trigger another lock when focus returns.
 */
export const APP_LOCK_GRACE_MS = 5000;

const preferencesSchema = v.object({
  appLock: v.boolean(),
  privacyBlur: v.boolean(),
});

type AccountKeys = { readonly serverUrl: string; readonly userId: string };

const preferencesKey = ({ serverUrl, userId }: AccountKeys): string =>
  `device-privacy.${keyPart(serverUrl)}.${keyPart(userId)}`;

export const readDevicePrivacyPreferences = async (
  store: AccountStore,
  account: AccountKeys,
): Promise<DevicePrivacyPreferences> => {
  const raw = await store.read(preferencesKey(account));
  if (raw === null) {
    return DEFAULT_DEVICE_PRIVACY_PREFERENCES;
  }
  const json = Result.try((): unknown => JSON.parse(raw));
  if (Result.isError(json)) {
    return DEFAULT_DEVICE_PRIVACY_PREFERENCES;
  }
  const parsed = v.safeParse(preferencesSchema, json.value);
  return parsed.success ? parsed.output : DEFAULT_DEVICE_PRIVACY_PREFERENCES;
};

export const writeDevicePrivacyPreferences = async (
  store: AccountStore,
  account: AccountKeys,
  preferences: DevicePrivacyPreferences,
): Promise<void> => {
  await store.write(preferencesKey(account), JSON.stringify(preferences));
};

export const clearDevicePrivacyPreferences = async (
  store: AccountStore,
  account: AccountKeys,
): Promise<void> => {
  await store.remove(preferencesKey(account));
};

/** Whether the native App Switcher blur shield should be active. */
export const effectivePrivacyBlur = ({
  appLock,
  privacyBlur,
}: DevicePrivacyPreferences): boolean => appLock || privacyBlur;

/**
 * Whether returning to the foreground should require biometric/passcode
 * unlock. Requires `appLock` and a background stay past `APP_LOCK_GRACE_MS`.
 */
export const shouldLockOnResume = ({
  appLock,
  backgroundedAtMs,
  nowMs,
}: {
  readonly appLock: boolean;
  readonly backgroundedAtMs: number | null;
  readonly nowMs: number;
}): boolean =>
  appLock &&
  backgroundedAtMs !== null &&
  nowMs - backgroundedAtMs >= APP_LOCK_GRACE_MS;
