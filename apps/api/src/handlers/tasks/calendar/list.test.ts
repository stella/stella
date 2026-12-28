import { expect, test } from "bun:test";

import {
  createTestHandlerContext,
  NO_AUDIT,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import { unreachableSafeDb } from "@/api/tests/helpers/intercept-safe-db";

import calendarTasks from "./list";

type CalendarCtx = Parameters<typeof calendarTasks.handler>[0];

/** Refused from the request alone; what is read is in `list.db.test.ts`. */
const refusal = async (body: Partial<CalendarCtx["body"]>) =>
  await calendarTasks.handler(
    createTestHandlerContext<CalendarCtx>({
      audit: NO_AUDIT,
      body: {
        dateFrom: "2026-05-01T00:00:00.000Z",
        datePropertyIds: ["_start-date"],
        dateTo: "2026-05-31T00:00:00.000Z",
        ...body,
      },
      safeDb: unreachableSafeDb,
      scopedDb: NO_DB,
    }),
  );

test.each(["invalid", "2026-02-30T00:00:00Z"])(
  "returns a typed 400 for invalid instant %s",
  async (dateFrom) => {
    expect(await refusal({ dateFrom })).toEqual({
      code: 400,
      response: { message: "Invalid calendar date range" },
    });
  },
);

test.each<Pick<CalendarCtx["body"], "datePropertyIds" | "endDatePropertyId">>([
  { datePropertyIds: ["_start-date", "not-a-property-id"] },
  { datePropertyIds: ["_start-date"], endDatePropertyId: "not-a-property" },
])("rejects a custom date property that is not an id: %o", async (ids) => {
  expect(await refusal(ids)).toEqual({
    code: 400,
    response: { message: "Invalid calendar date property" },
  });
});
