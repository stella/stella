import { requireOptionalNativeModule } from "expo";

type TimerActionsModule = {
  configure: (
    serverUrl: string,
    deviceId: string,
    key: string,
    expiresAt: number,
  ) => boolean;
  expiry: (serverUrl: string, deviceId: string) => number;
  clear: () => void;
};

/**
 * The native side that answers the Lock Screen's timer buttons
 * (`modules/timer-actions`); null in a build without it.
 */
const timerActions =
  requireOptionalNativeModule<TimerActionsModule>("TimerActions");

/**
 * Hands the native side the key its buttons act with, kept in the keychain.
 * False when this build cannot answer the buttons, or the key was not kept.
 */
export const configureTimerActions = ({
  deviceId,
  key,
  expiresAt,
  serverUrl,
}: {
  readonly deviceId: string;
  readonly key: string;
  readonly expiresAt: number;
  readonly serverUrl: string;
}): boolean =>
  timerActions?.configure(serverUrl, deviceId, key, expiresAt) ?? false;

export const timerActionsExpiry = ({
  serverUrl,
  deviceId,
}: {
  serverUrl: string;
  deviceId: string;
}) => timerActions?.expiry(serverUrl, deviceId) ?? 0;

/** Takes the key back, as the person signs out. */
export const clearTimerActions = (): void => {
  timerActions?.clear();
};

/** Whether this build can answer the buttons at all. */
export const TIMER_ACTIONS_AVAILABLE = timerActions !== null;
