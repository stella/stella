import type { CorrespondenceDetailResponse } from "@stll/api-contract/correspondence";
import { Temporal } from "@stll/time";

type MessageTimes = Pick<
  CorrespondenceDetailResponse["record"],
  "receivedAt" | "sentAt"
>;

const APART_MINUTES = 60;

/**
 * How far the sending stands from the arrival, which is the date the page
 * shows. `apart` is worth pointing at; `near` is the usual journey of a
 * message; `same` reads as the same minute, or no sending is stated.
 */
export const sendingGap = ({
  receivedAt,
  sentAt,
}: MessageTimes): "apart" | "near" | "same" => {
  if (sentAt === null) {
    return "same";
  }
  const minute = (iso: string) =>
    Temporal.Instant.from(iso).round({
      roundingMode: "floor",
      smallestUnit: "minute",
    });
  const minutes = Math.abs(
    minute(sentAt).until(minute(receivedAt)).total("minutes"),
  );
  if (minutes >= APART_MINUTES) {
    return "apart";
  }
  return minutes === 0 ? "same" : "near";
};
