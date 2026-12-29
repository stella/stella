import { Result } from "better-result";

import { Temporal } from "@stll/time";

export type TimeZoneOption = {
  value: string;
  label: string;
  offset: string;
};

/** Keep the full IANA name in the list and the city on the closed field. */
export const timeZoneCity = (zone: string, prague: string): string =>
  zone === "Europe/Prague"
    ? prague
    : zone.slice(zone.lastIndexOf("/") + 1).replace(/_/gu, " ");

export type TimeZoneFollowOption = {
  trigger?: string | undefined;
  value: string;
  label: string;
  zone: string;
};

type TimeZoneOptionsParams = {
  zones: readonly string[];
  browserZone: string;
  jurisdictionZones: readonly string[];
  selectedZone: string;
  follow?: TimeZoneFollowOption | undefined;
  now: Date;
};

/**
 * Offsets use the supplied instant, including the zone's current DST rules. A
 * saved zone this browser does not know stays a choice, without an offset.
 */
const timeZoneOffset = (zone: string, now: Date): string => {
  const offset = Result.try(
    () =>
      Temporal.Instant.fromEpochMilliseconds(now.getTime()).toZonedDateTimeISO(
        zone,
      ).offset,
  );
  return offset.isErr() ? "" : `UTC${offset.value}`;
};

export const timeZoneOptions = ({
  zones,
  browserZone,
  jurisdictionZones,
  selectedZone,
  follow,
  now,
}: TimeZoneOptionsParams): TimeZoneOption[] => {
  const ordered = new Set([
    browserZone,
    ...jurisdictionZones,
    ...zones,
    ...(follow?.value === selectedZone ? [] : [selectedZone]),
  ]);
  const options = Array.from(ordered, (zone) => ({
    value: zone,
    label: zone.replace(/_/gu, " "),
    offset: timeZoneOffset(zone, now),
  }));
  return follow === undefined
    ? options
    : [
        {
          value: follow.value,
          label: follow.label,
          offset: timeZoneOffset(follow.zone, now),
        },
        ...options,
      ];
};

/** What a search finds a zone by. */
export const timeZoneTexts = ({ label, offset, value }: TimeZoneOption) => [
  label,
  value,
  offset,
];
