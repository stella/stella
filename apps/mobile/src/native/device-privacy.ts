import { Result } from "better-result";
import { requireOptionalNativeModule } from "expo";

import type { UiLocale } from "@stll/locales";

type DevicePrivacyModule = {
  readonly setShieldLanguage?: (language: UiLocale) => void;
  readonly lockMethod?: () => string;
  readonly canAuthenticate: () => boolean;
  readonly authenticate: (reason: string) => Promise<boolean>;
  readonly setPrivacyBlurEnabled: (enabled: boolean) => void;
};

const devicePrivacy =
  requireOptionalNativeModule<DevicePrivacyModule>("DevicePrivacy");

/** Whether this build has the native device-privacy module. */
export const DEVICE_PRIVACY_AVAILABLE = devicePrivacy !== null;

/** Whether Face ID, Touch ID or a device passcode is configured on this device. */
export const canAuthenticateDevice = (): boolean =>
  devicePrivacy?.canAuthenticate() ?? false;

/** Older builds and a failed read identify no method, so the caller keeps its
 * generic wording. The app has no telemetry capture, and this runs inside the
 * lock gate: a failure must cost only the specific wording. */
export const deviceLockMethod = () => {
  const outcome = Result.try(() => devicePrivacy?.lockMethod?.());
  return Result.isOk(outcome) ? outcome.value : undefined;
};

/** Prompts the device owner with Face ID, Touch ID or passcode. */
export const authenticateDevice = async (reason: string): Promise<boolean> => {
  if (devicePrivacy === null) {
    return true;
  }
  const outcome = await Result.tryPromise(
    async () => await devicePrivacy.authenticate(reason),
  );
  return Result.isOk(outcome) ? outcome.value : false;
};

/** The iOS app switcher uses the same language as the current screen.
 * Android and earlier builds have no wordmark setter. */
export const setShieldLanguage = (locale: UiLocale): void => {
  devicePrivacy?.setShieldLanguage?.(locale);
};

/** Enables or disables the native App Switcher blur shield. */
export const setPrivacyBlurEnabled = (enabled: boolean): void => {
  devicePrivacy?.setPrivacyBlurEnabled(enabled);
};
