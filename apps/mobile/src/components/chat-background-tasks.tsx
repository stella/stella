import { Suspense, use, useRef, useState } from "react";

import { panic, Result } from "better-result";
import { Alert, View } from "react-native";
import { useTranslations } from "use-intl";

import {
  CHAT_BACKGROUND_STOP_CONFIRM_MS,
  type ChatBackgroundStopStatus,
  type ChatBackgroundTasks as BackgroundTasks,
} from "@stll/api-contract/chat-background-tasks";
import { Button } from "@stll/ui/button";
import { useExternalSyncEffect } from "@stll/ui/effects";
import { Text } from "@stll/ui/text";

import { useChanged, useRevisedLoad } from "@/components/changes";
import { epochMilliseconds } from "@/connection/clock";
import type { AccessTokenSource } from "@/connection/session";
import { useSession } from "@/connection/session-provider";
import type { Load } from "@/state/api-request";
import {
  readChatBackgroundTasks,
  stopChatBackgroundTasks,
} from "@/state/chat-background-tasks";

type ChatBackgroundTasksProps = {
  readonly source: AccessTokenSource;
  readonly threadId: string;
};

/**
 * What the chat's coding agent left running in the background on the
 * member's computer after its last turn, with one Stop for all of it, as on
 * the web. Shown between turns only: a running turn holds the work.
 */
export const ChatBackgroundTasks = ({
  source,
  threadId,
}: ChatBackgroundTasksProps) => {
  const [load] = useRevisedLoad(
    async (): Promise<Load<BackgroundTasks>> => ({
      loadedAt: epochMilliseconds(),
      result: await readChatBackgroundTasks({ fetch, source, threadId }),
    }),
    ["chatBackgroundTasks"],
  );
  return (
    <Suspense fallback={null}>
      <LoadedBackgroundTasks load={load} source={source} threadId={threadId} />
    </Suspense>
  );
};

const LoadedBackgroundTasks = ({
  load,
  source,
  threadId,
}: ChatBackgroundTasksProps & {
  readonly load: Promise<Load<BackgroundTasks>>;
}) => {
  const t = useTranslations("chat.background");
  const tLoads = useTranslations("loads");
  const { end } = useSession();
  const changed = useChanged();
  const { loadedAt, result } = use(load);
  const tasks = Result.isOk(result) ? result.value : null;
  // Set before the first await, so a second press in the same frame is one.
  const asking = useRef(false);
  const [askedAt, setAskedAt] = useState<number | null>(null);

  const stopping = tasks?.stop === "stopping";
  useExternalSyncEffect(() => {
    if (!stopping) {
      return undefined;
    }
    // The computer's answer is announced; that none came in time is not.
    const timer = setTimeout(() => {
      changed("chatBackgroundTasks");
    }, CHAT_BACKGROUND_STOP_CONFIRM_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [stopping, loadedAt, changed]);

  if (tasks === null || tasks.count === 0) {
    return null;
  }

  const stop = () => {
    if (asking.current) {
      return;
    }
    asking.current = true;
    setAskedAt(loadedAt);
    void (async () => {
      const asked = await stopChatBackgroundTasks({ fetch, source, threadId });
      asking.current = false;
      // Read again rather than taken from the answer: the work may have
      // ended while the answer was on its way.
      changed("chatBackgroundTasks");
      if (Result.isOk(asked)) {
        return;
      }
      setAskedAt(null);
      const { error } = asked;
      if (error._tag === "SignedOutError") {
        end(source);
        return;
      }
      const status =
        error._tag === "ApiRequestError" ? error.status : undefined;
      Alert.alert(
        status === undefined
          ? tLoads("offline")
          : tLoads("refused", { status }),
      );
    })();
  };

  // Until the read after the press, the press is what is known.
  const line = lineOf(askedAt === loadedAt ? "stopping" : tasks.stop);
  return (
    <View className="flex-row items-center gap-2 px-4 pb-1">
      <Text
        accessibilityLiveRegion="polite"
        className="flex-1"
        variant="caption"
      >
        {t(line.text, { count: tasks.count })}
      </Text>
      {line.action === null ? null : (
        <Button onPress={stop} size="sm" variant="ghost">
          {t(line.action)}
        </Button>
      )}
    </View>
  );
};

const lineOf = (stop: ChatBackgroundStopStatus) => {
  switch (stop) {
    case "unavailable":
      return { text: "running", action: null } as const;
    case "available":
      return { text: "running", action: "stop" } as const;
    case "stopping":
      return { text: "stopping", action: null } as const;
    case "failed":
      return { text: "stopFailed", action: "retry" } as const;
    case "undelivered":
      return { text: "undelivered", action: null } as const;
    default:
      stop satisfies never;
      return panic("Unknown state of a chat's background work");
  }
};
