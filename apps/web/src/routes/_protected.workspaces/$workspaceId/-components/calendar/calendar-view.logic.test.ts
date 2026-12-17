import { describe, expect, test } from "bun:test";

import {
  CALENDAR_METADATA_DATE,
  CALENDAR_TASK_DATE,
} from "@stll/api-contract/entity-views";
import { Temporal } from "@stll/time";

import { toSafeId } from "@/lib/safe-id";
import type { CalendarTask } from "@/lib/workspaces/queries/calendar-tasks";

import {
  getCalendarQueryRange,
  groupCalendarTasksByDate,
} from "./calendar-view.logic";

const baseTask = {
  taskId: toSafeId<"entity">("00000000-0000-4000-8000-000000000001"),
  name: "Draft SPA",
  status: "open",
  createdAt: "2026-05-01T10:00:00.000Z",
  updatedAt: null,
  dueDate: null,
  startAt: null,
  endAt: null,
  occurredAt: null,
  fields: [],
} satisfies CalendarTask;

describe("calendar view logic", () => {
  test("uses the focused month range for month mode", () => {
    const range = getCalendarQueryRange({
      type: "month",
      year: 2026,
      month: 4,
      firstWeekday: 1,
      weekend: new Set([0, 6]),
    });

    expect(range).toEqual({
      dateFrom: "2026-04-27T00:00:00.000Z",
      dateTo: "2026-06-07T00:00:00.000Z",
    });
  });

  test("uses the full year range for year mode", () => {
    const range = getCalendarQueryRange({
      type: "year",
      year: 2026,
    });

    expect(range).toEqual({
      dateFrom: "2026-01-01T00:00:00.000Z",
      dateTo: "2026-12-31T00:00:00.000Z",
    });
  });

  test("uses the focused week range for week mode", () => {
    const range = getCalendarQueryRange({
      type: "week",
      viewDate: Temporal.PlainDate.from("2026-05-06"),
      firstWeekday: 1,
      weekend: new Set([0, 6]),
    });

    expect(range).toEqual({
      dateFrom: "2026-05-04T00:00:00.000Z",
      dateTo: "2026-05-10T00:00:00.000Z",
    });
  });

  test("groups tasks by built-in and custom date properties", () => {
    const task2Id = toSafeId<"entity">("00000000-0000-4000-8000-000000000002");
    const tasks: CalendarTask[] = [
      { ...baseTask, dueDate: "2026-05-03" },
      {
        ...baseTask,
        taskId: task2Id,
        fields: [
          {
            id: toSafeId<"field">("00000000-0000-4000-8000-000000000003"),
            entityId: task2Id,
            propertyId: toSafeId<"property">(
              "00000000-0000-4000-8000-000000000004",
            ),
            content: { type: "date", version: 1, value: "2026-05-04" },
          },
        ],
      },
    ];

    const grouped = groupCalendarTasksByDate({
      tasks,
      datePropertyIds: ["_due-date", "00000000-0000-4000-8000-000000000004"],
      datePropertyId: "_due-date",
    });

    expect(
      grouped.get("2026-05-03")?.map((entry) => entry.entity.taskId),
    ).toEqual([baseTask.taskId]);
    expect(
      grouped.get("2026-05-04")?.map((entry) => entry.entity.taskId),
    ).toEqual([task2Id]);
  });

  test("groups each built-in date independently and recovers missing starts", () => {
    const task = {
      ...baseTask,
      updatedAt: "2026-05-02T10:00:00.000Z",
      dueDate: "2026-05-03",
      occurredAt: "2026-05-04T10:00:00.000Z",
      startAt: "2026-05-05T10:00:00.000Z",
    };
    const grouped = groupCalendarTasksByDate({
      tasks: [task],
      datePropertyIds: [
        ...Object.values(CALENDAR_METADATA_DATE),
        ...Object.values(CALENDAR_TASK_DATE),
      ],
      datePropertyId: CALENDAR_TASK_DATE.DUE,
    });
    expect(
      Object.fromEntries(
        [...grouped].map(([day, entries]) => [
          day,
          entries.map((entry) => entry.propertyId),
        ]),
      ),
    ).toEqual({
      "2026-05-01": ["_created-at"],
      "2026-05-02": ["_updated-at"],
      "2026-05-03": ["_due-date"],
      "2026-05-05": ["_start-date"],
    });
    for (const { occurredAt, day } of [
      { occurredAt: task.occurredAt, day: "2026-05-04" },
      { occurredAt: null, day: "2026-05-03" },
    ]) {
      const fallback = groupCalendarTasksByDate({
        tasks: [{ ...task, startAt: null, occurredAt }],
        datePropertyIds: [CALENDAR_TASK_DATE.START],
        datePropertyId: CALENDAR_TASK_DATE.START,
      });
      expect([...fallback.keys()]).toEqual([day]);
    }
  });

  test("spans primary date entries through configured end date", () => {
    const grouped = groupCalendarTasksByDate({
      tasks: [
        {
          ...baseTask,
          startAt: "2026-05-03T00:00:00.000Z",
          updatedAt: "2026-05-05T00:00:00.000Z",
        },
      ],
      datePropertyIds: ["_start-date"],
      datePropertyId: "_start-date",
      endDatePropertyId: "_updated-at",
    });

    expect([...grouped.keys()]).toEqual([
      "2026-05-03",
      "2026-05-04",
      "2026-05-05",
    ]);
  });
});
