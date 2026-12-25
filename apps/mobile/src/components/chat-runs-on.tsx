import { Suspense, use } from "react";

import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { AGENT_HARNESS_NAMES } from "@stll/api-contract/ai-execution";
import { CHAT_RUN_TARGET_KIND } from "@stll/api-contract/chat-run-target";
import { Text } from "@stll/ui/text";

import type { ChatPlace } from "@/state/chat-place";

/**
 * Says above the message box that the chat runs on the person's own computer,
 * and which agent there. On stella's models there is nothing to say, and the
 * box never waits for a start still being read.
 */
export const ChatRunsOn = ({ place }: { place: ChatPlace }) => {
  const t = useTranslations("chat.runOn");
  switch (place.type) {
    case "read":
      return place.runTarget.kind === CHAT_RUN_TARGET_KIND.cloud ? null : (
        <Text className="px-5 pt-2" variant="caption">
          {t("chipLabel", {
            place: t("localPlace", {
              harness: AGENT_HARNESS_NAMES[place.runTarget.harness],
            }),
          })}
        </Text>
      );
    case "reading":
      return (
        <Suspense fallback={null}>
          <StartRunsOn start={place.start} />
        </Suspense>
      );
    default:
      place satisfies never;
      return panic("Unknown place of a chat");
  }
};

const StartRunsOn = ({
  start,
}: Pick<Extract<ChatPlace, { type: "reading" }>, "start">) => {
  const place = use(start);
  return place === null ? null : <ChatRunsOn place={place} />;
};
