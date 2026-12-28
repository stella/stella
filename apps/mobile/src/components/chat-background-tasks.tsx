import { Suspense, use } from "react";

import { panic, Result } from "better-result";
import { View } from "react-native";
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
import { useBackgroundTasksStop } from "@/components/use-background-tasks-stop";
import { epochMilliseconds } from "@/connection/clock";
import type { AccessTokenSource } from "@/connection/session";
import type { Load } from "@/state/api-request";
import { readChatBackgroundTasks } from "@/state/chat-background-tasks";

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
  const t = useTranslations("chat");
  const changed = useChanged();
  const { loadedAt, result } = use(load);
  const tasks = Result.isOk(result) ? result.value : null;
  const { asked, stop } = useBackgroundTasksStop({
    loadedAt,
    source,
    threadId,
  });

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

  // Until the read after the press, the press is what is known.
  const line = lineOf(asked ? "stopping" : tasks.stop);
  return (
    <View className="flex-row items-center gap-2 px-4 pb-1">
      <Text
        accessibilityLiveRegion="polite"
        className="flex-1"
        variant="caption"
      >
        {t(`background.${line.text}`, { count: tasks.count })}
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
