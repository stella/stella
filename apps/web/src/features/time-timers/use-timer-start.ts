import { useTimeEntryDates } from "@/components/billing/use-time-entry-dates";
import { usePermissions } from "@/hooks/use-permissions";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";

type TimerStart =
  /** The member may not create time, so no control offers a timer. */
  | { type: "unavailable" }
  /** Why no timer can start today; null when one can. */
  | { type: "offered"; refusal: string | null };

/**
 * Whether a timer can start now, for every control that starts one. Its entry
 * lands on the day it starts, so today's limits decide, as they do for time
 * logged by hand. Until the organization's settings are read there is no
 * refusal; the start form states one that arrives while it is open.
 */
export const useTimerStart = (): TimerStart => {
  const { timezoneId } = useAuthenticatedUser();
  const canCreate = usePermissions({ timeEntry: ["create"] });
  const { day, refusalOf } = useTimeEntryDates({
    timezoneId,
    recordedDay: null,
  });
  return canCreate
    ? { type: "offered", refusal: refusalOf(day.today) }
    : { type: "unavailable" };
};
