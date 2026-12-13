import { Result, TaggedError } from "better-result";
import * as v from "valibot";

import type { AccountStore } from "@/state/recent-searches";
import { keyPart } from "@/state/recent-searches";

/**
 * Per-account device privacy controls: optional biometric / passcode app lock
 * on cold launch and return from background, and App Switcher blur so
 * privileged client matters are not visible in multitasking snapshots.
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

export class DevicePrivacyReadError extends TaggedError(
  "DevicePrivacyReadError",
)<{
  message: string;
  cause?: unknown;
}> {}

const preferencesSchema = v.object({
  appLock: v.boolean(),
  privacyBlur: v.boolean(),
});

type AccountKeys = { readonly serverUrl: string; readonly userId: string };

const preferencesKey = ({ serverUrl, userId }: AccountKeys): string =>
  `device-privacy.${keyPart(serverUrl)}.${keyPart(userId)}`;

/**
 * Reads this account's device privacy preferences. Storage and parse failures
 * return `Result.err` rather than defaults so callers fail closed and never
 * silently disable an active privacy lock.
 */
export const readDevicePrivacyPreferences = async (
  store: AccountStore,
  account: AccountKeys,
): Promise<Result<DevicePrivacyPreferences, DevicePrivacyReadError>> => {
  const stored = await Result.tryPromise({
    try: async () => await store.read(preferencesKey(account)),
    catch: (cause) =>
      new DevicePrivacyReadError({
        message: "Device privacy preferences could not be read",
        cause,
      }),
  });
  if (Result.isError(stored)) {
    return stored;
  }
  const raw = stored.value;
  if (raw === null) {
    return Result.ok(DEFAULT_DEVICE_PRIVACY_PREFERENCES);
  }
  const json = Result.try((): unknown => JSON.parse(raw));
  if (Result.isError(json)) {
    return Result.err(
      new DevicePrivacyReadError({
        message: "Device privacy preferences could not be parsed",
        cause: json.error,
      }),
    );
  }
  const parsed = v.safeParse(preferencesSchema, json.value);
  return parsed.success
    ? Result.ok(parsed.output)
    : Result.err(
        new DevicePrivacyReadError({
          message: "Device privacy preferences have an unexpected shape",
        }),
      );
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
