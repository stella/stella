import { useRef, useState } from "react";

import { Result } from "better-result";
import { Alert } from "react-native";
import { useTranslations } from "use-intl";

import { useChanged } from "@/components/changes";
import type { AccessTokenSource } from "@/connection/session";
import { useSession } from "@/connection/session-provider";
import { stopChatBackgroundTasks } from "@/state/chat-background-tasks";

type BackgroundTasksStopOptions = {
  /** When the count shown was read. */
  readonly loadedAt: number;
  readonly source: AccessTokenSource;
  readonly threadId: string;
};

/**
 * Asks the member's computer to end a chat's background work, once however
 * often it is pressed. `asked` holds from the press until the count is read
 * again, which then says how the stop goes.
 */
export const useBackgroundTasksStop = ({
  loadedAt,
  source,
  threadId,
}: BackgroundTasksStopOptions) => {
  const tLoads = useTranslations("loads");
  const { end } = useSession();
  const changed = useChanged();
  // Set before the first await, so a second press in the same frame is one.
  const asking = useRef(false);
  const [askedAt, setAskedAt] = useState<number | null>(null);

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

  return { asked: askedAt === loadedAt, stop };
};
