import { useCallback, useState, useSyncExternalStore } from "react";

import { panic } from "better-result";
import { useFocusEffect } from "expo-router";
import { useFormatter, useTimeZone, useTranslations } from "use-intl";

import type { WaitingRecording } from "@/components/use-dictation";
import { useRecordingLength } from "@/components/use-recording-playback";
import { epochMilliseconds } from "@/connection/clock";
import { useSession } from "@/connection/session-provider";
import { deviceAccountStore } from "@/native/account-store";
import { threadDay } from "@/state/chat-threads";
import { isOffline, subscribeConnectivity } from "@/state/connectivity";
import { readDictationChoice } from "@/state/dictation-preferences";
import type { TriedModel } from "@/state/kept-dictations";

/** Minutes and seconds, as a recorder counts: 0:07, 1:00. */
export const dictationClock = (milliseconds: number): string => {
  const seconds = Math.floor(milliseconds / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
};

/** What is said over kept recordings: failed, or only not transcribed yet. */
export const useKeptTitle = (
  recordings: readonly WaitingRecording[],
): string => {
  const t = useTranslations("chat");
  const format = useFormatter();
  const title = recordings.every(({ refused }) => refused)
    ? t("dictationFailedTitle")
    : t("dictationPendingTitle");
  return recordings.length > 1
    ? `${title} (${format.number(recordings.length)})`
    : title;
};

/** Why a recording has no text yet; undefined when its title says all. */
export const useKeptReason = ({
  status,
}: WaitingRecording): string | undefined => {
  const t = useTranslations("chat");
  const offline = useSyncExternalStore(subscribeConnectivity, isOffline);
  switch (status) {
    case "retrying":
      return t("dictationTranscribing");
    case "waiting":
      return t(offline ? "dictationKept" : "dictationKeptRetrying");
    case "needs-person":
      return undefined;
    case "needs-model":
      return t("dictationKeptModelWithdrawn");
    case "unanswered":
      return t("dictationKeptUnanswered");
    case "other-organization":
      return t("dictationKeptOtherOrganization");
    default:
      status satisfies never;
      return panic("A kept dictation has no known status");
  }
};

/** Which recording it is: when it was made, and how long it is once read. */
export const useKeptStamp = ({
  keptAt,
  uris,
}: Pick<WaitingRecording, "keptAt"> & {
  uris: readonly string[];
}): string => {
  const t = useTranslations("chat");
  const format = useFormatter();
  const timeZone = useTimeZone() ?? "UTC";
  const [now] = useState(epochMilliseconds);
  const lengthMs = useRecordingLength(uris);
  const made = new Date(keptAt);
  const day = threadDay({ now, timeZone, updatedAt: made.toISOString() });
  const time = format.dateTime(made, { hour: "numeric", minute: "2-digit" });
  const when =
    day === "today" || day === "yesterday"
      ? `${t(`sections.${day}`)} ${time}`
      : format.dateTime(made, {
          day: "numeric",
          month: "short",
          hour: "numeric",
          minute: "2-digit",
        });
  return lengthMs === undefined
    ? when
    : `${when} · ${dictationClock(lengthMs)}`;
};

/** Whether another model could transcribe it: a retry goes with the one picked. */
export const takesOtherModel = ({ status }: WaitingRecording): boolean =>
  status === "needs-model" || status === "unanswered";

/**
 * The way on a recording offers openly, its main button last. A model no
 * longer offered cannot succeed, so there only another one leads on, until
 * the person has picked one.
 */
export type WayOn = "retry" | "model-or-retry" | "model";

export const useWayOn = (recording: WaitingRecording): WayOn => {
  const { status, refusedAgain, triedModel } = recording;
  const withdrawn = status === "needs-model";
  const picked = usePickedModel(withdrawn);
  if (withdrawn) {
    return picked !== undefined &&
      (picked.modelId !== triedModel.modelId ||
        picked.modelClass !== triedModel.modelClass)
      ? "retry"
      : "model";
  }
  return status === "unanswered" && refusedAgain ? "model-or-retry" : "retry";
};

/** The model picked for dictation, read again as the person comes back from choosing it. */
const usePickedModel = (needed: boolean): TriedModel | undefined => {
  const { state } = useSession();
  const source = state.status === "signed-in" ? state.source : undefined;
  const [picked, setPicked] = useState<TriedModel>();
  useFocusEffect(
    useCallback(() => {
      if (!needed) {
        return undefined;
      }
      const left = new AbortController();
      void (async () => {
        const choice = await readDictationChoice(
          deviceAccountStore,
          source?.session(),
        );
        if (!left.signal.aborted) {
          setPicked(choice.unwrapOr(undefined));
        }
      })();
      return () => {
        left.abort();
      };
    }, [needed, source]),
  );
  return picked;
};
