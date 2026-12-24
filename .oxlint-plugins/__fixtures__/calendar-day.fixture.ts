// Passive regression fixture for `calendar-day/no-utc-user-day` and
// `calendar-day/no-viewer-day-comparison`.
import { Temporal, todayFor } from "@stll/time";

declare const createdAt: Date;
declare const viewerZone: string;
declare const appToday: () => Temporal.PlainDate;
declare const getPickerToday: () => string;
declare const localISODate: (date?: Date) => string;
declare const dueDate: string;
declare const organizationZone: string;
declare const organizationDay: string;

export const userDays = () => [
  // oxlint-disable-next-line calendar-day/no-utc-user-day -- fixture: the UTC day is not the user's today
  Temporal.Now.plainDateISO("UTC"),
  // oxlint-disable-next-line calendar-day/no-utc-user-day -- fixture: a UTC wall-clock date carries the UTC day
  Temporal.Now.plainDateTimeISO("UTC"),
  // oxlint-disable-next-line calendar-day/no-utc-user-day -- fixture: a UTC zoned now carries the UTC day
  Temporal.Now.zonedDateTimeISO("UTC"),
  // oxlint-disable-next-line calendar-day/no-utc-user-day -- fixture: converting now to UTC reads the UTC day
  Temporal.Now.instant().toZonedDateTimeISO("UTC"),
  // oxlint-disable-next-line calendar-day/no-utc-user-day -- fixture: the owner called with UTC is still the UTC day
  todayFor("UTC"),
  // oxlint-disable-next-line calendar-day/no-utc-user-day -- fixture: an ISO prefix is the UTC day
  createdAt.toISOString().slice(0, 10),
  // oxlint-disable-next-line calendar-day/no-utc-user-day -- fixture: toJSON is the same ISO string
  createdAt.toJSON().slice(0, 10),
  // oxlint-disable-next-line calendar-day/no-utc-user-day -- fixture: splitting at T keeps the UTC date
  createdAt.toISOString().split("T")[0],
  // oxlint-disable-next-line calendar-day/no-utc-user-day -- fixture: at(0) after the split keeps the UTC date
  createdAt.toISOString().split("T").at(0),
  // oxlint-disable-next-line calendar-day/no-utc-user-day -- fixture: an instant's string is UTC
  Temporal.Now.instant().toString().slice(0, 10),
  // oxlint-disable-next-line calendar-day/no-utc-user-day -- fixture: the UTC day of the month
  createdAt.getUTCDate(),
  // oxlint-disable-next-line calendar-day/no-utc-user-day -- fixture: the UTC weekday
  createdAt.getUTCDay(),
  // oxlint-disable-next-line calendar-day/no-utc-user-day -- fixture: the UTC month
  createdAt.getUTCMonth(),
  // oxlint-disable-next-line calendar-day/no-utc-user-day -- fixture: the UTC year
  createdAt.getUTCFullYear(),
  // expect-clean: calendar-day/no-utc-user-day
  todayFor(viewerZone),
  // expect-clean: calendar-day/no-utc-user-day
  Temporal.Now.plainDateISO(viewerZone),
  // expect-clean: calendar-day/no-utc-user-day
  createdAt.toISOString(),
  // expect-clean: calendar-day/no-utc-user-day
  createdAt.toISOString().slice(0, 19),
  // expect-clean: calendar-day/no-utc-user-day
  createdAt.getUTCHours(),
];

const viewerDay = localISODate();
const lastWeek = appToday().subtract({ days: 7 }).toString();

export const comparisons = () => [
  // oxlint-disable-next-line calendar-day/no-viewer-day-comparison -- fixture: the device's day decides what is overdue
  dueDate < localISODate(),
  // oxlint-disable-next-line calendar-day/no-viewer-day-comparison -- fixture: either side of the comparison counts
  getPickerToday() >= dueDate,
  // oxlint-disable-next-line calendar-day/no-viewer-day-comparison -- fixture: a const holds the same reading
  dueDate === viewerDay,
  // oxlint-disable-next-line calendar-day/no-viewer-day-comparison -- fixture: a day counted from the device's day
  dueDate > lastWeek,
  // oxlint-disable-next-line calendar-day/no-viewer-day-comparison -- fixture: no zone means the device's zone
  dueDate <= Temporal.Now.plainDateISO().toString(),
  // oxlint-disable-next-line calendar-day/no-viewer-day-comparison -- fixture: the owner called with the device's zone
  dueDate !== todayFor(Temporal.Now.timeZoneId()).toString(),
  // oxlint-disable-next-line calendar-day/no-viewer-day-comparison -- fixture: compare is a comparison too
  Temporal.PlainDate.compare(dueDate, appToday()),
  // expect-clean: calendar-day/no-viewer-day-comparison
  dueDate < organizationDay,
  // expect-clean: calendar-day/no-viewer-day-comparison
  dueDate < todayFor(organizationZone).toString(),
  // expect-clean: calendar-day/no-viewer-day-comparison
  dueDate < Temporal.Now.plainDateISO(organizationZone).toString(),
  // expect-clean: calendar-day/no-viewer-day-comparison
  localISODate(createdAt) === localISODate(new Date(0)),
];
