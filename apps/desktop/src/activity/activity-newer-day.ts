import type { ActivityNewerFormatDay } from "./activity-types";

/** What the day says while a part of it is not shown, and why time cannot be
 * entered for it, by what brings that part back. */
export const NEWER_DAY_KEYS = {
  update: {
    entryDisabled: "newerFormatDayEntryDisabled",
    notice: "newerFormatDay",
  },
  restart: {
    entryDisabled: "unmergedDayEntryDisabled",
    notice: "unmergedDay",
  },
} as const satisfies Record<
  ActivityNewerFormatDay,
  { entryDisabled: string; notice: string }
>;
