import { Suspense, use } from "react";

import { panic } from "better-result";
import { useFormatter, useTranslations } from "use-intl";

import { AGENT_HARNESS_NAMES } from "@stll/api-contract/ai-execution";
import type { ChatCloudStart } from "@stll/api-contract/chat-local-run-state";
import { CHAT_RUN_TARGET_KIND } from "@stll/api-contract/chat-run-target";
import type { ChatThreadSeat } from "@stll/api-contract/chat-thread-seat";
import { Text } from "@stll/ui/text";

import { RESET_TIME_FORMAT } from "@/components/limit-reset-format";
import type { ChatPlace, ReadChatPlace } from "@/state/chat-place";

type ChatRunsOnProps = {
  place: ChatPlace;
  /** Who writes: a co-worker's turns run in the cloud alone. */
  seat: Exclude<ChatThreadSeat["type"], "view">;
};

/**
 * Says above the message box where the chat runs: on stella's models, or on
 * the person's own computer and which agent there. A start still being read,
 * or not read, never reads as either, and the box never waits for one.
 */
export const ChatRunsOn = ({ place, seat }: ChatRunsOnProps) => {
  const t = useTranslations("chat.runOn");
  switch (place.type) {
    case "read":
      return <ReadRunsOn place={place} seat={seat} />;
    case "unread":
      return <Caption>{t("checkFailed")}</Caption>;
    case "reading":
      return (
        <Suspense
          fallback={<Caption>{t("chipLabel", { place: "…" })}</Caption>}
        >
          <StartRunsOn seat={seat} start={place.start} />
        </Suspense>
      );
    default:
      place satisfies never;
      return panic("Unknown place of a chat");
  }
};

const Caption = ({ children }: { children: string }) => (
  <Text className="px-5 pt-2" variant="caption">
    {children}
  </Text>
);

const StartRunsOn = ({
  seat,
  start,
}: Pick<ChatRunsOnProps, "seat"> &
  Pick<Extract<ChatPlace, { type: "reading" }>, "start">) => (
  <ChatRunsOn place={use(start) ?? { type: "unread" }} seat={seat} />
);

const ReadRunsOn = ({
  place: { passedOver, runTarget },
  seat,
}: Pick<ChatRunsOnProps, "seat"> & {
  place: ReadChatPlace;
}) => {
  const t = useTranslations("chat.runOn");
  if (seat === "cowork" && runTarget.kind === CHAT_RUN_TARGET_KIND.local) {
    // The owner's computer: the server runs no turn of a co-worked chat
    // there, and its refusal says what to do.
    return null;
  }
  return (
    <>
      <Caption>
        {t("chipLabel", {
          place:
            runTarget.kind === CHAT_RUN_TARGET_KIND.cloud
              ? t("cloud")
              : t("localPlace", {
                  harness: AGENT_HARNESS_NAMES[runTarget.harness],
                }),
        })}
      </Caption>
      {passedOver === undefined ? null : (
        <Suspense fallback={null}>
          <PassedOver why={passedOver} />
        </Suspense>
      )}
    </>
  );
};

const PassedOver = ({ why }: { why: Promise<ChatCloudStart | null> }) => {
  const start = use(why);
  return start === null ? null : <CloudStart start={start} />;
};

type UnavailableState = Extract<
  ChatCloudStart["why"],
  { type: "unavailable" }
>["state"];

const HARNESS_STATE_KEYS = {
  needs_login: "stateNeedsLogin",
  not_installed: "stateNotInstalled",
  offline: "stateOffline",
  organization_off: "stateOrganizationOff",
  unavailable: "stateUnavailable",
  unsupported: "stateUnsupported",
} as const satisfies Record<
  Exclude<
    Extract<UnavailableState, { type: "harness" }>["option"]["state"],
    "limit_until"
  >,
  string
>;

/** Why the chat did not start where the person last chose. */
const CloudStart = ({ start: { harness, why } }: { start: ChatCloudStart }) => {
  const t = useTranslations("chat.runOn");
  const tState = useTranslations("chat.localRun");
  const format = useFormatter();
  const stateLabel = (state: UnavailableState): string => {
    switch (state.type) {
      case "harness":
        return state.option.state === "limit_until"
          ? tState("stateLimitUntil", {
              time: format.dateTime(
                new Date(state.option.resetsAt),
                RESET_TIME_FORMAT,
              ),
            })
          : tState(HARNESS_STATE_KEYS[state.option.state]);
      // A remembered choice names no folder, so no folder is in its way.
      case "folder":
      case "folder_pending":
      case "not_allowed":
        return tState("stateUnavailable");
      default:
        state satisfies never;
        return panic("Unknown state of a passed-over computer");
    }
  };
  switch (why.type) {
    case "check_failed":
      return <Caption>{t("startedInCloudCheckFailed")}</Caption>;
    case "unavailable":
      return (
        <Caption>
          {t("startedInCloud", {
            harness: AGENT_HARNESS_NAMES[harness],
            state: stateLabel(why.state),
          })}
        </Caption>
      );
    default:
      why satisfies never;
      return panic("Unknown cloud start");
  }
};
