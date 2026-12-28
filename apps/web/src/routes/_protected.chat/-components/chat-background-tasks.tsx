import { useQuery } from "@tanstack/react-query";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import type { ChatBackgroundTasks as BackgroundTasks } from "@stll/api-contract/chat-background-tasks";
import { Button } from "@stll/ui/button";
import { StatusMark } from "@stll/ui/status-mark";

import { Message, MessageContent } from "@/components/ai-elements/message";
import {
  chatBackgroundTasksOptions,
  type ChatBackgroundTasksThread,
  useStopChatBackgroundTasks,
} from "@/features/chat/background-tasks";
import { useSingleFlight } from "@/hooks/use-single-flight";
import { useMaybeAuthenticatedUser } from "@/lib/authenticated-user-context";
import { detached } from "@/lib/detached";
import { queryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";

const NO_THREAD = { activeOrganizationId: "", userId: "", threadId: "" };

/**
 * What the chat's coding agent left running in the background on the
 * member's computer after its last turn, such as a server or a watcher. The
 * chat's next turn continues where that work runs. Read for every chat,
 * whatever it runs on now: a chat switched to the cloud may still hold work
 * an earlier turn left on a computer. Shown between turns only: a running
 * turn holds the work, and nothing shows once it ended or while the
 * computer is away.
 */
export const ChatBackgroundTasks = ({
  threadId,
  stored,
  generationActive,
}: {
  threadId: string;
  /** Whether the server stores the chat: before that it has no count to read. */
  stored: boolean;
  generationActive: boolean;
}) => {
  const user = useMaybeAuthenticatedUser();
  const thread =
    user === null
      ? null
      : {
          activeOrganizationId: user.activeOrganizationId,
          userId: user.id,
          threadId,
        };
  const view = queryView(
    useQuery({
      ...chatBackgroundTasksOptions(thread ?? NO_THREAD),
      enabled: stored && thread !== null,
    }),
  );
  useQueryViewError(view, "ChatBackgroundTasks:query");
  const tasks = view.type === "items" ? view.items : null;
  if (
    generationActive ||
    thread === null ||
    tasks === null ||
    tasks.count === 0
  ) {
    return null;
  }
  return (
    <Message from="assistant">
      <MessageContent>
        <BackgroundTasksLine tasks={tasks} thread={thread} />
      </MessageContent>
    </Message>
  );
};

const STATUS_ID = "chat-background-tasks";

/**
 * What runs, and the one control that ends it all. The control is there only
 * while pressing it can reach the computer; the count stays until the
 * computer says the work ended.
 */
const BackgroundTasksLine = ({
  tasks: { count, stop },
  thread,
}: {
  tasks: BackgroundTasks;
  thread: ChatBackgroundTasksThread;
}) => {
  const t = useTranslations();
  const { mutate } = useStopChatBackgroundTasks(thread);
  const { runSettled, pending } = useSingleFlight();
  const line = lineOf(pending ? "stopping" : stop);
  return (
    <div className="text-muted-foreground flex items-center gap-2 text-xs">
      <span className="flex items-center gap-2" id={STATUS_ID} role="status">
        <StatusMark status={line.mark} />
        <span className="tabular-nums">{t(line.text, { count })}</span>
      </span>
      {line.action !== null && (
        <Button
          aria-describedby={STATUS_ID}
          onClick={() => {
            detached(
              runSettled((settled) =>
                mutate({ count }, { onSettled: settled }),
              ),
              "chat-background-tasks.stop",
            );
          }}
          size="xs"
          variant="ghost"
        >
          {t(line.action)}
        </Button>
      )}
    </div>
  );
};

const lineOf = (stop: BackgroundTasks["stop"]) => {
  switch (stop) {
    case "unavailable":
      return {
        mark: "pending",
        text: "chat.localRun.backgroundTasks",
        action: null,
      } as const;
    case "available":
      return {
        mark: "pending",
        text: "chat.localRun.backgroundTasks",
        action: "chat.stopResponse",
      } as const;
    case "stopping":
      return {
        mark: "running",
        text: "chat.localRun.backgroundStopping",
        action: null,
      } as const;
    case "failed":
      return {
        mark: "failed",
        text: "chat.localRun.backgroundStopFailed",
        action: "common.tryAgain",
      } as const;
    case "undelivered":
      return {
        mark: "failed",
        text: "chat.localRun.backgroundStopUndelivered",
        action: null,
      } as const;
    default:
      stop satisfies never;
      return panic("Unknown state of a chat's background work");
  }
};
