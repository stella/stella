import { afterAll, beforeEach, expect, test } from "bun:test";
import { and, eq, sql } from "drizzle-orm";

import { dbClock } from "@stll/test-kit/db";
import { createTestState } from "@stll/test-state";

import {
  entities,
  organizationSettings,
  rateEntries,
  rateTables,
  timeEntries,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import { env } from "@/api/env";
import { createHttpApp } from "@/api/http/app";
import { routes } from "@/api/http/route";
import type { RouteEntry } from "@/api/http/route";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { TASK_STATUS } from "@/api/lib/entity-constants";
import { cents } from "@/api/lib/money";
import { errorBoundary } from "@/api/lib/observability/request-lifecycle";
import { authorizedMemberRole } from "@/api/lib/permission-authorization";
import { changedRows } from "@/api/tests/helpers/changed-rows";
import { desktopTimeAccount } from "@/api/tests/helpers/desktop-time-account";
import type { DesktopTimeAccountOptions } from "@/api/tests/helpers/desktop-time-account";
import { serveForTest } from "@/api/tests/helpers/test-server";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import { createDesktopMatterCandidatesEndpoint } from "./candidates";
import { createDesktopTimeEntryEndpoint } from "./create";
import { createDesktopMattersEndpoint } from "./matters";
import { createDesktopMatterResolveEndpoint } from "./resolve";
import { desktopTimeEntriesRoute } from "./routes";

const testState = createTestState({ file: import.meta.path, config: env });

const WORKED_DATE = "2020-02-03";
/** The day the desktop reviews, which decides each matter's billing default. */
const REVIEWED_DATE = "2026-10-07";
const UNKNOWN_MATTER = "00000000-0000-4000-8000-0000000000ff";

const ENTRY = {
  dateWorked: WORKED_DATE,
  timezoneId: "UTC",
  durationMinutes: 30,
  narrative: "Confirmed work",
  billable: false,
};

let database: TestDatabase;
let ids: TestIds;

// timeout: migrates and seeds the shared test database on a first run.
testState.beforeAll(async () => {
  database = await getTestDb();
}, 120_000);

beforeEach(async () => {
  testState.setConfig("FEATURE_TIME_BILLING", true);
  // Organizations and people of its own for every test.
  ids = createTestIds();
  await setupRlsTestData(database, ids);
  await database
    .update(organizationSettings)
    .set({ timeEditWindowDays: 100_000, timeMinimumUnitMinutes: 15 })
    .where(eq(organizationSettings.organizationId, ids.orgA));
});

afterAll(releaseTestDb);

const serve = (table: readonly RouteEntry[]) =>
  serveForTest(createHttpApp({ routes: table, middleware: [errorBoundary] }));

type Caller = Pick<
  DesktopTimeAccountOptions,
  "features" | "emailVerified" | "memberRole"
>;

type Call = { path: string; method?: "GET" | "PUT" | "POST"; body?: unknown };

/** Sends one request as member A1 of organization A on a linked desktop. */
const send = async (
  { path, method = "GET", body }: Call,
  caller: Caller = {},
) => {
  const authorize = desktopTimeAccount({
    database,
    organizationId: ids.orgA,
    userId: ids.userA1,
    ...caller,
  });
  await using server = serve(
    routes(
      {
        "/matter-candidates": {
          GET: createDesktopMatterCandidatesEndpoint(authorize),
        },
        "/matter-candidates/resolve": {
          POST: createDesktopMatterResolveEndpoint(authorize),
        },
        "/time-entries/:workspaceId": {
          PUT: createDesktopTimeEntryEndpoint(authorize),
        },
        "/matters": { GET: createDesktopMattersEndpoint(authorize) },
      },
      { prefix: "/v1/desktop" },
    ),
  );
  const response = await server.fetch(
    new Request(
      `http://localhost/v1/desktop/${path}`,
      body === undefined
        ? { method }
        : {
            method,
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          },
    ),
  );
  const answer: unknown = await response.json();
  return { status: response.status, body: answer };
};

const record = (matterId: string, extra: Record<string, unknown> = {}) => ({
  path: `time-entries/${matterId}`,
  method: "PUT" as const,
  body: { ...ENTRY, ...extra },
});

const search = (query: string) => ({ path: `matters?query=${query}` });

const shortlist = (date = REVIEWED_DATE) => ({
  path: `matter-candidates?date=${date}`,
});

const resolve = (matterIds: readonly string[], date = REVIEWED_DATE) => ({
  path: "matter-candidates/resolve",
  method: "POST" as const,
  body: { date, ids: matterIds },
});

/** Requests together, with every row they changed. */
const sendAll = async (calls: readonly Call[], caller?: Caller) =>
  await changedRows(database, {
    act: async () => {
      const statuses: number[] = [];
      for (const call of calls) {
        statuses.push((await send(call, caller)).status);
      }
      return statuses;
    },
  });

/** Matters of the firm that member A1 cannot use. */
const outOfReach = async () => {
  const closed = createSafeId<"workspace">();
  const colleagues = createSafeId<"workspace">();
  await database.insert(workspaces).values([
    {
      id: closed,
      organizationId: ids.orgA,
      name: "WS closed",
      reference: closed,
      status: "archived",
    },
    {
      id: colleagues,
      organizationId: ids.orgA,
      name: "WS of a colleague",
      reference: colleagues,
      status: "active",
    },
  ]);
  await database.insert(workspaceMembers).values([
    {
      id: createSafeId<"workspaceMember">(),
      workspaceId: closed,
      userId: ids.userA1,
    },
    {
      id: createSafeId<"workspaceMember">(),
      workspaceId: colleagues,
      userId: ids.userA2,
    },
  ]);
  // A1 is on the other firm's matter too, but not as a member of this one.
  return [closed, colleagues, ids.wsB1];
};

test("desktop time entry endpoints require desktop account credentials", async () => {
  await using server = serve(desktopTimeEntriesRoute);
  const calls: Call[] = [
    search("Matter"),
    shortlist(),
    resolve([UNKNOWN_MATTER]),
    { path: "calendar-events?date=2026-10-02&timeZone=Europe%2FPrague" },
    { path: "day-entries?date=2026-10-07" },
    record(UNKNOWN_MATTER),
    {
      path: "time-entries/batch",
      method: "PUT",
      body: {
        idempotencyKey: "test",
        entries: [{ matterId: UNKNOWN_MATTER, ...ENTRY }],
      },
    },
    {
      path: "time-entries/batch/undo",
      method: "PUT",
      body: { idempotencyKey: "test", entryId: UNKNOWN_MATTER },
    },
    {
      path: "time-entries/batch/status",
      method: "PUT",
      body: { idempotencyKey: "test" },
    },
  ];
  for (const { path, method = "GET", body } of calls) {
    const response = await server.fetch(
      new Request(`http://localhost/v1/desktop/${path}`, {
        method,
        ...(body === undefined
          ? {}
          : {
              headers: { "content-type": "application/json" },
              body: JSON.stringify(body),
            }),
      }),
    );
    expect(response.status).toBe(401);
  }
});

test("a confirmed entry is stored as the member's own draft, with its audit entry", async () => {
  const { changes, result } = await changedRows(database, {
    act: async () => await send(record(ids.wsA1)),
  });

  expect(result.status).toBe(200);
  const answer: unknown = result.body;
  expect(answer).toEqual({ id: expect.any(String) });
  const stored: unknown = changes;
  expect(stored).toEqual({
    time_entries: [
      {
        type: "inserted",
        row: expect.objectContaining({
          ...(typeof answer === "object" ? answer : {}),
          organization_id: ids.orgA,
          workspace_id: ids.wsA1,
          user_id: ids.userA1,
          date_worked: WORKED_DATE,
          duration_minutes: 30,
          billed_minutes: 30,
          narrative: "Confirmed work",
          billable: false,
          source: "activity",
          status: "draft",
        }),
      },
    ],
    audit_logs: [
      {
        type: "inserted",
        row: expect.objectContaining({
          action: "create",
          organization_id: ids.orgA,
          resource_type: "time_entry",
          user_id: ids.userA1,
          workspace_id: ids.wsA1,
        }),
      },
    ],
  });
});

test("no entry is stored on a closed matter, a colleague's or another firm's", async () => {
  const matters = await outOfReach();

  const { changes, result } = await sendAll(
    matters.map((matterId) => record(matterId)),
  );

  expect(result).toEqual([404, 404, 404]);
  expect(changes).toEqual({});
});

test("an entry with a field the desktop may not send is refused whole", async () => {
  const { changes, result } = await sendAll(
    [
      { appName: "private" },
      { rawSegments: [] },
      { summary: "private" },
      { taskCode: "private" },
    ].map((extra) => record(ids.wsA1, extra)),
  );

  expect(result).toEqual([422, 422, 422, 422]);
  expect(changes).toEqual({});
});

test("a member who may only read finds matters but records no time", async () => {
  const reader: Caller = {
    memberRole: authorizedMemberRole({
      role: "member",
      credential: { type: "attenuated", permissions: { workspace: ["read"] } },
    }),
  };

  const { changes, result } = await sendAll(
    [search("WS"), record(ids.wsA1)],
    reader,
  );

  expect(result).toEqual([200, 403]);
  expect(changes).toEqual({});
  expect((await send(search("REF-A1"), reader)).body).toMatchObject({
    matters: [{ id: ids.wsA1 }],
  });
});

test("dictation alone opens the matter search and nothing about time", async () => {
  const everything = [
    search("WS"),
    shortlist(),
    resolve([ids.wsA1]),
    record(ids.wsA1),
  ];

  for (const features of [["time-billing"], ["activity-timeline"]] as const) {
    const { changes, result } = await sendAll(everything, { features });
    expect(result).toEqual([200, 403, 403, 403]);
    expect(changes).toEqual({});
    expect((await send(search("REF-A1"), { features })).body).toMatchObject({
      matters: [{ id: ids.wsA1 }],
    });
  }
  // Without a confirmed address there is not even dictation.
  expect((await sendAll(everything, { emailVerified: false })).result).toEqual([
    403, 403, 403, 403,
  ]);
});

test("the matter search shows the member's own open matters as stored", async () => {
  await outOfReach();
  await database
    .update(workspaces)
    .set({ color: "#A1B2C3", lastActivityAt: dbClock.fromNow(-60_000) })
    .where(eq(workspaces.id, ids.wsA1));
  await database
    .update(workspaces)
    .set({ reference: "", lastActivityAt: dbClock.now() })
    .where(eq(workspaces.id, ids.wsA2));
  const first = {
    id: ids.wsA1,
    name: "WS A1",
    reference: "REF-A1",
    color: "#A1B2C3",
  };
  const second = {
    id: ids.wsA2,
    name: "WS A2",
    reference: null,
    color: null,
  };

  expect((await send(search("ws"))).body).toEqual({ matters: [second, first] });
  expect((await send(search("ref-a1"))).body).toEqual({ matters: [first] });
});

/** Activity of a colleague on A1's first matter, and of A1 on the second. */
const seedSignals = async () => {
  const worked = async (
    workspaceId: SafeId<"workspace">,
    userId: SafeId<"user">,
    daysAgo: number,
  ) =>
    (
      await database
        .insert(timeEntries)
        .values({
          organizationId: ids.orgA,
          workspaceId,
          userId,
          dateWorked: sql`current_date - ${daysAgo}::int`,
          timezoneId: "UTC",
          durationMinutes: 30,
          billedMinutes: 30,
          rateAtEntry: cents(0),
          currency: "EUR",
          narrative: "Drafted the lease",
        })
        .returning({ dateWorked: timeEntries.dateWorked })
    ).at(0)?.dateWorked;
  const lastWorkedAt = await worked(ids.wsA2, ids.userA1, 3);
  await worked(ids.wsA2, ids.userA1, 5);
  await worked(ids.wsA1, ids.userA2, 1);

  await database
    .update(workspaceMembers)
    .set({ createdAt: dbClock.fromNow(-8 * 86_400_000) })
    .where(eq(workspaceMembers.userId, ids.userA1));
  await database.insert(workspaceMembers).values({
    id: createSafeId<"workspaceMember">(),
    workspaceId: ids.wsA1,
    userId: ids.userA2,
  });

  const due = async (status: string, days: number) =>
    (
      await database
        .insert(entities)
        .values({
          id: createSafeId<"entity">(),
          workspaceId: ids.wsA1,
          kind: "task",
          name: "File the answer",
          status,
          dueDate: sql`current_date + ${days}::int`,
        })
        .returning({ dueDate: sql<string>`${entities.dueDate}::text` })
    ).at(0)?.dueDate;
  await due(TASK_STATUS.DONE, 1);
  const upcomingDeadline = await due(TASK_STATUS.OPEN, 3);

  // The second matter has a rate for A1 from the reviewed day on.
  const rateTableId = createSafeId<"rateTable">();
  await database.insert(rateTables).values({
    id: rateTableId,
    organizationId: ids.orgA,
    workspaceId: ids.wsA2,
    name: "Default rates",
    currency: "EUR",
    isDefault: true,
  });
  await database.insert(rateEntries).values({
    id: createSafeId<"rateEntry">(),
    workspaceId: ids.wsA2,
    rateTableId,
    userId: ids.userA1,
    hourlyRate: cents(20_000),
    effectiveFrom: REVIEWED_DATE,
  });

  await database
    .update(workspaces)
    .set({ color: "--option-emerald" })
    .where(eq(workspaces.id, ids.wsA1));

  const quiet = {
    id: ids.wsA1,
    name: "WS A1",
    reference: "REF-A1",
    color: "--option-emerald",
    clientName: "Contact A",
    signals: { lastWorkedAt: null, newlyAssignedAt: null, upcomingDeadline },
    billableByDefault: false,
  };
  const active = {
    id: ids.wsA2,
    name: "WS A2",
    reference: "REF-A2",
    color: null,
    clientName: "Contact A2",
    signals: { lastWorkedAt, newlyAssignedAt: null, upcomingDeadline: null },
    billableByDefault: true,
  };
  return { quiet, active };
};

test("the shortlist ranks the member's open matters by their own work, never a colleague's", async () => {
  await outOfReach();
  const { active, quiet } = await seedSignals();

  expect(await send(shortlist())).toEqual({
    status: 200,
    body: { matters: [active, quiet], timeMinimumUnitMinutes: 15 },
  });

  // The rate starts on the reviewed day; the day before bills nothing.
  expect((await send(shortlist("2026-10-06"))).body).toEqual({
    matters: [{ ...active, billableByDefault: false }, quiet],
    timeMinimumUnitMinutes: 15,
  });

  // A matter the member joined this week says so.
  await database
    .update(workspaceMembers)
    .set({ createdAt: dbClock.now() })
    .where(
      and(
        eq(workspaceMembers.workspaceId, ids.wsA1),
        eq(workspaceMembers.userId, ids.userA1),
      ),
    );
  const joined: unknown = (await send(resolve([ids.wsA1]))).body;
  expect(joined).toEqual({
    matters: [
      {
        type: "accessible",
        matter: {
          ...quiet,
          signals: { ...quiet.signals, newlyAssignedAt: expect.any(String) },
        },
      },
    ],
  });
});

test("resolving names only matters the member can open, each once, in the order asked", async () => {
  const matters = await outOfReach();
  const { active, quiet } = await seedSignals();
  const inaccessible = [UNKNOWN_MATTER, ...matters].map((id) => ({
    type: "inaccessible",
    id,
  }));

  const { status, body } = await send(
    resolve([ids.wsA1, UNKNOWN_MATTER, ...matters, ids.wsA2.toUpperCase()]),
  );

  expect(status).toBe(200);
  expect(body).toEqual({
    matters: [
      { type: "accessible", matter: quiet },
      ...inaccessible,
      { type: "accessible", matter: active },
    ],
  });
  // Also when the member can open none of them.
  expect((await send(resolve([UNKNOWN_MATTER, ...matters]))).body).toEqual({
    matters: inaccessible,
  });
});

test("resolving refuses ids that are not one bounded list of distinct matter ids", async () => {
  const many = Array.from(
    { length: 101 },
    (_, index) =>
      `00000000-0000-4000-8000-${index.toString().padStart(12, "0")}`,
  );
  for (const asked of [[], ["not-a-matter"], [ids.wsA1, ids.wsA1], many]) {
    expect((await send(resolve(asked))).status).toBe(422);
  }
});
