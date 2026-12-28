import * as v from "valibot";

import { API_CALENDAR_DATE_CHECK } from "@stll/api-contract/api-date";
import { INBOX_LISTS } from "@stll/api-contract/inbox";

export const inboxViewSchema = v.picklist(INBOX_LISTS);

/** The caller's own day; without it, the organization's day is used. */
export const inboxAsOfSchema = v.optional(
  v.pipe(
    v.string(),
    v.isoDate(),
    API_CALENDAR_DATE_CHECK,
    v.description(
      "The caller's calendar day (YYYY-MM-DD); defaults to the organization's day in its time zone",
    ),
  ),
);
