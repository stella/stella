import { useRef } from "react";

import * as Notifications from "expo-notifications";
import { useRouter } from "expo-router";
import { AppState } from "react-native";
import { useLocale } from "use-intl";

import { useExternalSyncEffect, useLatestCallback } from "@stll/ui/effects";

import { useThreadOnScreen } from "@/components/open-thread";
import { useSettleNotificationRead } from "@/components/settle-notification-read";
import type { AccessTokenSource } from "@/connection/session";
import { useSession } from "@/connection/session-provider";
import { PUSH_NOTIFICATIONS } from "@/env";
import {
  getPhonePush,
  pushRegistrationFor,
  setThreadOnScreen,
} from "@/native/push-device";
import { markNotificationRead } from "@/state/notifications";
import { openedPush } from "@/state/push-route";

/**
 * Signed in, registers this phone for the person's notifications once they
 * have allowed them, and tries again when they do and whenever the app comes
 * back to the front until that worked; and opens what a tapped notification
 * points at, from a cold start too, marking it read. News of the chat on
 * screen raises no alert over it. Renders nothing; a build
 * without push skips it all.
 */
export const PushRegistration = () => {
  const { state } = useSession();
  const locale = useLocale();
  const router = useRouter();
  const settle = useSettleNotificationRead();
  const source = state.status === "signed-in" ? state.source : null;
  const response = Notifications.useLastNotificationResponse();
  const opened = useRef<string | null>(null);
  const threadOnScreen = useThreadOnScreen();
  const markRead = useLatestCallback(
    async (reader: AccessTokenSource, notificationId: string) => {
      await settle(
        reader,
        markNotificationRead({ fetch, notificationId, source: reader }),
      );
    },
  );

  useExternalSyncEffect(() => {
    setThreadOnScreen(threadOnScreen);
    return () => {
      setThreadOnScreen(undefined);
    };
  }, [threadOnScreen]);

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
        const allowed = getPhonePush().subscribe(listener);
        return () => {
          returns.remove();
          allowed();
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
    const { href, notificationId } = openedPush(
      response.notification.request.content.data,
    );
    router.push(href);
    if (notificationId !== null) {
      void markRead(source, notificationId);
    }
  }, [markRead, response, router, source]);

  return null;
};
