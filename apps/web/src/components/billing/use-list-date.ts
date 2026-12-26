import {
  listDate,
  plainDateEpoch,
} from "@/components/billing/format-plain-date";
import { getPickerToday } from "@/components/date-picker-popover";
import { useFormatter } from "@/i18n/formatting-context";

/** Writes a plain date the way the billing lists do; see `listDate`. */
export const useListDate = () => {
  const format = useFormatter();
  const today = getPickerToday();
  return (date: string) =>
    format.dateTime(plainDateEpoch(date), listDate(date, today));
};

/** The same for the days from one to another; one outside this year is enough
 *  to write it. */
export const useListDateRange = () => {
  const format = useFormatter();
  const today = getPickerToday();
  return (from: string, to: string) =>
    format.dateTimeRange(
      plainDateEpoch(from),
      plainDateEpoch(to),
      listDate(from.slice(0, 4) === today.slice(0, 4) ? to : from, today),
    );
};
