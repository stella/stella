// Passive regression fixture for `calendar-day/no-viewer-day-comparison`.
import { Temporal, todayFor } from "@stll/time";

declare const appToday: () => Temporal.PlainDate;
declare const getPickerToday: () => string;
declare const localISODate: (date?: Date) => string;
declare const createdAt: Date;
declare const dueDate: string;
declare const organizationZone: string;
declare const organizationDay: string;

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
