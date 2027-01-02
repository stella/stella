import Constants from "expo-constants";
import * as Notifications from "expo-notifications";
import { AppState } from "react-native";

import { platformTimer, withDeadline } from "@/connection/deadline";
import type { AccessTokenSource } from "@/connection/session";
import { APP_VARIANT, PUSH_NOTIFICATIONS } from "@/env";
import { createPhonePushStore } from "@/state/phone-push";
import type { PhonePushStore, PushPermission } from "@/state/phone-push";
import { createPushRegistration } from "@/state/push-devices";
import type { PushAddress, PushRegistration } from "@/state/push-devices";
import { isPushOnScreen } from "@/state/push-route";

let threadOnScreen: string | undefined;
let screenCovered = false;

/** Says whether the lock screen hides what is open. */
export const setScreenCovered = (covered: boolean) => {
  screenCovered = covered;
};

/** Says which chat the person looks at; undefined for none. */
export const setThreadOnScreen = (threadId: string | undefined) => {
  threadOnScreen = threadId;
};

// A notification that arrives while the app is open still shows, as a banner,
// unless it tells of the chat on screen: that one goes to the list alone.
if (PUSH_NOTIFICATIONS) {
  Notifications.setNotificationHandler({
    handleNotification: async ({ request }) => {
      const inSight = AppState.currentState === "active" && !screenCovered;
      const alerts = !(inSight && isPushOnScreen(request, threadOnScreen));
      return await Promise.resolve({
        shouldPlaySound: alerts,
        shouldSetBadge: true,
        shouldShowBanner: alerts,
        shouldShowList: true,
      });
    },
  });
}

/** Apple can leave a token request unanswered while the phone is offline. */
const TOKEN_TIMEOUT_MS = 10_000;

const pushPermission = ({
  canAskAgain,
  granted,
}: Notifications.NotificationPermissionsStatus): PushPermission => {
  if (granted) {
    return "allowed";
  }
  return canAskAgain ? "undecided" : "not-allowed";
};

/** This phone as the server should know it; null without leave or a token. */
const currentPushDevice = async (): Promise<PushAddress | null> => {
  const settings = await Notifications.getPermissionsAsync();
  if (!settings.granted) {
    return null;
  }
  const found = await withDeadline({
    timeoutMs: TOKEN_TIMEOUT_MS,
    timer: platformTimer,
    work: async () => await Notifications.getDevicePushTokenAsync(),
  });
  const token = found.unwrapOr(null);
  return typeof token?.data === "string"
    ? {
        environment: APP_VARIANT === "development" ? "sandbox" : "production",
        appVersion: Constants.expoConfig?.version ?? "0",
        bundleId: Constants.expoConfig?.ios?.bundleIdentifier ?? "",
        token: token.data,
      }
    : null;
};

// One owner per sign-in, so its sign-out and its registration cannot cross.
const registrations = new WeakMap<AccessTokenSource, PushRegistration>();

/** Who registers and removes this phone for `source`; null without push. */
export const pushRegistrationFor = (
  source: AccessTokenSource,
): PushRegistration | null => {
  if (!PUSH_NOTIFICATIONS) {
    return null;
  }
  const existing = registrations.get(source);
  if (existing !== undefined) {
    return existing;
  }
  const created = createPushRegistration({
    currentDevice: currentPushDevice,
    fetch,
    source,
    timer: platformTimer,
  });
  registrations.set(source, created);
  return created;
};

let phonePush: PhonePushStore | undefined;

/** Whether alerts can reach this phone. */
export const getPhonePush = (): PhonePushStore => {
  phonePush ??= createPhonePushStore(
    PUSH_NOTIFICATIONS
      ? {
          ask: async () =>
            pushPermission(await Notifications.requestPermissionsAsync()),
          read: async () =>
            pushPermission(await Notifications.getPermissionsAsync()),
        }
      : null,
  );
  return phonePush;
};
