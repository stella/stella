import { Result } from "better-result";
import { describe, expect, test } from "bun:test";

import type { ApiRoutePath } from "@/api/http/api-route-types";
import { toSafeId } from "@/api/lib/branded-types";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

import calendarTasks from "./list";

const workspaceId = toSafeId<"workspace">(
  "00000000-0000-4000-8000-000000000001",
);
const organizationId = toSafeId<"organization">(
  "00000000-0000-4000-8000-000000000002",
);
const userId = toSafeId<"user">("user_calendar");
const taskId = toSafeId<"entity">("00000000-0000-4000-8000-000000000101");
const fieldId = toSafeId<"field">("00000000-0000-4000-8000-000000000201");
const customPropertyId = toSafeId<"property">(
  "00000000-0000-4000-8000-000000000301",
);

type CalendarCtx = Parameters<typeof calendarTasks.handler>[0];

const createContext = ({
  body,
  safeDb,
}: {
  body: CalendarCtx["body"];
  safeDb: CalendarCtx["safeDb"];
}): CalendarCtx =>
  asTestRaw<CalendarCtx>({
    workspaceId,
    user: { id: userId },
    session: { activeOrganizationId: organizationId },
    memberRole: sessionMemberRole("owner"),
    body,
    safeDb,
    request: new Request("https://example.test/v1/tasks/calendar"),
    route: "/v1/tasks/:workspaceId/calendar" satisfies ApiRoutePath,
  });

const baseBody = {
  dateFrom: "2026-05-01T00:00:00.000Z",
  dateTo: "2026-05-31T00:00:00.000Z",
  datePropertyIds: ["_start-date"],
  filters: [],
  sorts: [],
} satisfies Parameters<typeof calendarTasks.handler>[0]["body"];

const taskRows = [
  {
    id: taskId,
    name: "Prepare hearing",
    status: "open",
    createdAt: new Date("2026-04-01T00:00:00.000Z"),
    updatedAt: new Date("2026-04-02T00:00:00.000Z"),
    dueDate: null,
    startAt: new Date("2026-05-03T09:00:00.000Z"),
    endAt: null,
    occurredAt: null,
  },
];

const createSafeDb = (results: unknown[]): CalendarCtx["safeDb"] => {
  const createQuery = (): unknown => {
    const query = Object.assign(Promise.resolve(results.shift() ?? []), {
      from: (): unknown => query,
      innerJoin: (): unknown => query,
      where: (): unknown => query,
      orderBy: (): unknown => query,
      limit: (): unknown => query,
    });
    return query;
  };
  const fakeTx = {
    select: () => createQuery(),
  };
  return asTestRaw<CalendarCtx["safeDb"]>(
    async (operation: (tx: typeof fakeTx) => Promise<unknown>) =>
      Result.ok(await operation(fakeTx)),
  );
};

describe("calendar task handler", () => {
  test("returns bounded task rows and requested custom date fields", async () => {
    const safeDb = createSafeDb([
      [{ id: taskId }],
      taskRows,
      [
        {
          entityId: taskId,
          id: fieldId,
          propertyId: customPropertyId,
          content: {
            type: "date" as const,
            version: 1 as const,
            value: "2026-05-04",
          },
        },
      ],
    ]);

    const result = await calendarTasks.handler(
      createContext({
        body: {
          ...baseBody,
          datePropertyIds: ["_start-date", customPropertyId],
        },
        safeDb,
      }),
    );

    expect("tasks" in result).toBe(true);
    if (!("tasks" in result)) {
      return;
    }

    expect(result.tasks).toEqual([
      {
        taskId,
        name: "Prepare hearing",
        status: "open",
        createdAt: "2026-04-01T00:00:00.000Z",
        updatedAt: "2026-04-02T00:00:00.000Z",
        dueDate: null,
        startAt: "2026-05-03T09:00:00.000Z",
        endAt: null,
        occurredAt: null,
        fields: [
          {
            entityId: taskId,
            id: fieldId,
            propertyId: customPropertyId,
            content: {
              type: "date",
              version: 1,
              value: "2026-05-04T00:00:00.000Z",
            },
          },
        ],
      },
    ]);
  });

  test("accepts an ordered range with different offsets", async () => {
    const safeDb = createSafeDb([[]]);
    const result = await calendarTasks.handler(
      createContext({
        body: {
          ...baseBody,
          dateFrom: "2026-10-02T23:00:00+02:00",
          dateTo: "2026-10-02T22:00:00Z",
        },
        safeDb,
      }),
    );
    expect(result).toEqual({ tasks: [] });
  });

  test.each(["invalid", "2026-02-30T00:00:00Z"])(
    "returns a typed 400 for invalid instant %s",
    async (dateFrom) => {
      const result = await calendarTasks.handler(
        createContext({
          body: { ...baseBody, dateFrom },
          safeDb: async () => {
            throw new Error("safeDb should not be called");
          },
        }),
      );
      expect(result).toEqual({
        code: 400,
        response: { message: "Invalid calendar date range" },
      });
    },
  );

  test.each<Pick<CalendarCtx["body"], "datePropertyIds" | "endDatePropertyId">>(
    [
      { datePropertyIds: ["_start-date", "not-a-property-id"] },
      { datePropertyIds: ["_start-date"], endDatePropertyId: "not-a-property" },
    ],
  )("rejects a custom date property that is not an id: %o", async (ids) => {
    const result = await calendarTasks.handler(
      createContext({
        body: { ...baseBody, ...ids },
        safeDb: async () => {
          throw new Error("safeDb should not be called");
        },
      }),
    );
    expect(result).toEqual({
      code: 400,
      response: { message: "Invalid calendar date property" },
    });
  });

  test("rejects inverted instants within the same UTC day", async () => {
    const result = await calendarTasks.handler(
      createContext({
        body: {
          ...baseBody,
          dateFrom: "2026-10-02T12:00:00Z",
          dateTo: "2026-10-02T15:00:00+05:45",
        },
        safeDb: async () => {
          throw new Error("safeDb should not be called");
        },
      }),
    );
    expect(result).toEqual({
      code: 400,
      response: { message: "Invalid calendar date range" },
    });
  });

  test("rejects inverted date ranges", async () => {
    const safeDb: Parameters<
      typeof calendarTasks.handler
    >[0]["safeDb"] = async () => {
      throw new Error("safeDb should not be called");
    };

    const result = await calendarTasks.handler(
      createContext({
        body: {
          ...baseBody,
          dateFrom: "2026-06-01T00:00:00.000Z",
          dateTo: "2026-05-01T00:00:00.000Z",
        },
        safeDb,
      }),
    );

    expect(result).toEqual({
      code: 400,
      response: { message: "Invalid calendar date range" },
    });
  });
});
