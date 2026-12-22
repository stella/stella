import { useRef } from "react";

import * as Notifications from "expo-notifications";
import { useRouter } from "expo-router";
import { AppState } from "react-native";
import { useLocale } from "use-intl";

import { useExternalSyncEffect } from "@stll/ui/effects";

import { useSession } from "@/connection/session-provider";
import { PUSH_NOTIFICATIONS } from "@/env";
import { getPhonePush, pushRegistrationFor } from "@/native/push-device";
import { routeForPush } from "@/state/push-route";

/**
 * Signed in, registers this phone for the person's notifications, which
 * asks their leave the first time, and tries again whenever the app comes
 * back to the front until that worked; and opens what a tapped notification
 * points at, from a cold start too. Renders nothing; a build without push
 * skips it all.
 */
export const PushRegistration = () => {
  const { state } = useSession();
  const locale = useLocale();
  const router = useRouter();
  const source = state.status === "signed-in" ? state.source : null;
  const response = Notifications.useLastNotificationResponse();
  const opened = useRef<string | null>(null);

  useExternalSyncEffect(() => {
    const registration = source === null ? null : pushRegistrationFor(source);
    if (registration === null) {
      return undefined;
    }
    void getPhonePush().refresh();
    return registration.start({
      locale,
      onForeground: (listener) => {
        const returns = AppState.addEventListener("change", (next) => {
          if (next === "active") {
            listener();
            void getPhonePush().refresh();
          }
        });
        return () => {
          returns.remove();
        };
      },
    });
  }, [locale, source]);

  useExternalSyncEffect(() => {
    const id = response?.notification.request.identifier;
    if (
      !PUSH_NOTIFICATIONS ||
      source === null ||
      response === undefined ||
      response === null ||
      id === undefined ||
      opened.current === id ||
      response.actionIdentifier !== Notifications.DEFAULT_ACTION_IDENTIFIER
    ) {
      return;
    }
    opened.current = id;
    router.push(routeForPush(response.notification.request.content.data));
  }, [response, router, source]);

  return null;
};
