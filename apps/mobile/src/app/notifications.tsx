import { Suspense, useTransition } from "react";

import { Result } from "better-result";
import { Stack } from "expo-router";
import { useTranslations } from "use-intl";

import { Loader } from "@stll/ui/loader";

import { useRevisedLoad } from "@/components/changes";
import { LoadedNotifications } from "@/components/loaded-notifications";
import type { NotificationsLoad } from "@/components/loaded-notifications";
import { epochMilliseconds } from "@/connection/clock";
import type { AccessTokenSource } from "@/connection/session";
import { useSession } from "@/connection/session-provider";
import { listNotifications } from "@/state/notifications";

/** The person's notifications, one row per item, as the web's bell lists them. */
const NotificationsScreen = () => {
  const t = useTranslations("notifications");
  const { state } = useSession();
  return (
    <>
      <Stack.Screen options={{ title: t("title") }} />
      {state.status === "signed-in" ? (
        <Notifications source={state.source} />
      ) : null}
    </>
  );
};

const Notifications = ({ source }: { source: AccessTokenSource }) => {
  const { end } = useSession();
  const start = async (): Promise<NotificationsLoad> => {
    const result = await listNotifications({ fetch, source });
    if (Result.isError(result) && result.error._tag === "SignedOutError") {
      end(source);
    }
    return { loadedAt: epochMilliseconds(), result };
  };
  const [load, setLoad] = useRevisedLoad(start, ["notifications"]);
  const [refreshing, startRefresh] = useTransition();
  return (
    <Suspense fallback={<Loader className="flex-1" />}>
      <LoadedNotifications
        load={load}
        onReload={() => {
          startRefresh(() => {
            setLoad(start());
          });
        }}
        refreshing={refreshing}
        source={source}
      />
    </Suspense>
  );
};

export default NotificationsScreen;
