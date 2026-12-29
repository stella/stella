import { panic } from "better-result";
import { afterAll, beforeEach, expect, test } from "bun:test";
import { and, asc, eq, sql } from "drizzle-orm";

import { IDEMPOTENCY_KEY_REUSED_CODE } from "@stll/api-contract";
import {
  DESKTOP_ACTIVITY_REVIEW_LIMIT,
  type DesktopTimeEntryBatch,
} from "@stll/api-contract/desktop-time-entries";
import {
  MEMBER_ACCESS_LOST_CODE,
  TIME_ENTRY_RATE_ADMIN_REQUIRED_CODE,
  TIME_ENTRY_RATE_REQUIRED_CODE,
} from "@stll/api-contract/refusal-constants";
import { sha256Hex } from "@stll/sha256/node";
import { createTestState } from "@stll/test-state";

import {
  BILLING_STATUS,
  contacts,
  desktopTimeEntryBatches,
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
import type { RouteTable } from "@/api/http/route";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { LIMITS } from "@/api/lib/limits";
import { cents } from "@/api/lib/money";
import { errorBoundary } from "@/api/lib/observability/request-lifecycle";
import {
  authorizedMemberRole,
  sessionMemberRole,
} from "@/api/lib/permission-authorization";
import { changedRows } from "@/api/tests/helpers/changed-rows";
import { desktopTimeAccount } from "@/api/tests/helpers/desktop-time-account";
import { serveForTest } from "@/api/tests/helpers/test-server";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import {
  getTestDb,
  releaseTestDb,
  withQueryLogger,
} from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import {
  createDesktopTimeEntryBatchEndpoint,
  desktopBatchFingerprint,
} from "./batch";
import { createDesktopTimeEntryBatchStatusEndpoint } from "./batch-status";
import { createDesktopBatchUndoEndpoint } from "./batch-undo";

const testState = createTestState({ file: import.meta.path, config: env });

const DATE = "2020-02-03";
type Entry = DesktopTimeEntryBatch["entries"][number];

let database: TestDatabase;
let ids: TestIds;
/** A new matter of client A, with A1 on it and nothing recorded or invoiced. */
let matter: SafeId<"workspace">;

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
    .set({ timeEditWindowDays: 100_000 })
    .where(eq(organizationSettings.organizationId, ids.orgA));
  matter = createSafeId<"workspace">();
  await database.insert(workspaces).values({
    id: matter,
    organizationId: ids.orgA,
    clientId: ids.contactA,
    name: "Lease",
    reference: matter,
    status: "active",
  });
  await database.insert(workspaceMembers).values({
    id: createSafeId<"workspaceMember">(),
    workspaceId: matter,
    userId: ids.userA1,
  });
});

afterAll(releaseTestDb);

const serve = (table: RouteTable) =>
  serveForTest(
    createHttpApp({ routes: routes(table), middleware: [errorBoundary] }),
  );

const entryOf = (overrides: Partial<Entry> = {}): Entry => ({
  matterId: matter,
  dateWorked: DATE,
  timezoneId: "UTC",
  durationMinutes: 6,
  narrative: "Reviewed agreement",
  billable: false,
  ...overrides,
});

const batchOf = (...entries: Entry[]): DesktopTimeEntryBatch => ({
  idempotencyKey: "review",
  entries,
});

const put = async (
  endpoint:
    | ReturnType<typeof createDesktopTimeEntryBatchEndpoint>
    | ReturnType<typeof createDesktopBatchUndoEndpoint>
    | ReturnType<typeof createDesktopTimeEntryBatchStatusEndpoint>,
  body: unknown,
) => {
  await using server = serve({ "/batch": { PUT: endpoint } });
  const response = await server.fetch(
    new Request("http://localhost/batch", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
  const answer: unknown = await response.json();
  return { status: response.status, body: answer };
};

const ROLES = {
  member: sessionMemberRole("member"),
  owner: sessionMemberRole("owner"),
  reader: authorizedMemberRole({
    role: "member",
    credential: { type: "attenuated", permissions: { workspace: ["read"] } },
  }),
};
type Role = keyof typeof ROLES;

/** Sends a reviewed day as member A1; `rateReads` counts how often rates were read. */
const send = async (body: DesktopTimeEntryBatch, role: Role = "member") => {
  let rateReads = 0;
  const counted = withQueryLogger(database, {
    logQuery: (statement) => {
      if (/from "workspaces" left join "rate_tables"/u.test(statement)) {
        rateReads += 1;
      }
    },
  });
  const endpoint = createDesktopTimeEntryBatchEndpoint(
    desktopTimeAccount({
      database: counted,
      organizationId: ids.orgA,
      userId: ids.userA1,
      memberRole: ROLES[role],
    }),
  );
  return { ...(await put(endpoint, body)), rateReads };
};

const recover = async (
  body: Pick<DesktopTimeEntryBatch, "idempotencyKey"> | DesktopTimeEntryBatch,
  role: Role = "member",
) =>
  await put(
    createDesktopTimeEntryBatchStatusEndpoint(
      desktopTimeAccount({
        database,
        organizationId: ids.orgA,
        userId: ids.userA1,
        memberRole: ROLES[role],
      }),
    ),
    body,
  );

const undo = async (
  entryId: string,
  role: Role = "member",
  idempotencyKey = "review",
) =>
  await put(
    createDesktopBatchUndoEndpoint(
      desktopTimeAccount({
        database,
        organizationId: ids.orgA,
        userId: ids.userA1,
        memberRole: ROLES[role],
      }),
    ),
    { idempotencyKey, entryId },
  );

/** Sends a batch that must be refused, with every row it changed. */
const sendRefused = async (body: DesktopTimeEntryBatch, role?: Role) =>
  await changedRows(database, { act: async () => await send(body, role) });

/** The day's entries on the matter, by what they say. */
const recorded = async () =>
  await database
    .select({
      id: timeEntries.id,
      userId: timeEntries.userId,
      narrative: timeEntries.narrative,
      updatedAt: timeEntries.updatedAt,
      billable: timeEntries.billable,
      rateAtEntry: timeEntries.rateAtEntry,
      currency: timeEntries.currency,
      taskCode: timeEntries.taskCode,
      activityCode: timeEntries.activityCode,
    })
    .from(timeEntries)
    .where(
      and(
        eq(timeEntries.workspaceId, matter),
        eq(timeEntries.dateWorked, DATE),
      ),
    )
    .orderBy(asc(timeEntries.narrative));

/** A rate for A1 on the matter, from the day of the batch on. */
const addRate = async () => {
  const rateTableId = createSafeId<"rateTable">();
  await database.insert(rateTables).values({
    id: rateTableId,
    organizationId: ids.orgA,
    workspaceId: matter,
    name: "Default rates",
    currency: "EUR",
    isDefault: true,
  });
  await database.insert(rateEntries).values({
    id: createSafeId<"rateEntry">(),
    workspaceId: matter,
    rateTableId,
    userId: ids.userA1,
    hourlyRate: cents(20_000),
    effectiveFrom: DATE,
  });
};

const LEDES = {
  type: "ledes",
  taskCode: "L120",
  activityCode: "A104",
} as const;
const CLIENT_GROUP = {
  type: "activity_group",
  activityGroup: "client",
} as const;

/** How the matter's client bills, if it has a client. */
const billIn = async (billing: "no client" | "categories" | "ledes") => {
  if (billing === "no client") {
    await database
      .update(workspaces)
      .set({ clientId: null })
      .where(eq(workspaces.id, matter));
    return;
  }
  await database
    .update(contacts)
    .set({ timeBillingFormat: billing })
    .where(eq(contacts.id, ids.contactA));
};

test("batch fingerprint follows reviewed field values rather than JSON key order", () => {
  const entry = entryOf();
  const {
    matterId,
    dateWorked,
    timezoneId,
    durationMinutes,
    narrative,
    billable,
  } = entry;
  expect(desktopBatchFingerprint(batchOf(entry))).toBe(
    desktopBatchFingerprint({
      entries: [
        {
          billable,
          narrative,
          durationMinutes,
          timezoneId,
          dateWorked,
          matterId,
        },
      ],
      idempotencyKey: "different-key",
    }),
  );
  expect(desktopBatchFingerprint(batchOf(entry))).not.toBe(
    desktopBatchFingerprint(batchOf({ ...entry, narrative: "Changed" })),
  );
});

test("a classification is part of the fingerprint, in any key order, and an entry without one keeps its stored fingerprint", () => {
  const entry = entryOf();
  const withCodes = (classification: Entry["classification"]) =>
    desktopBatchFingerprint(batchOf({ ...entry, classification }));
  // Written out, as days already recorded were fingerprinted from this text.
  expect(withCodes(undefined)).toBe(
    sha256Hex(
      `[{"matterId":"${matter}","dateWorked":"2020-02-03","timezoneId":"UTC","durationMinutes":6,"narrative":"Reviewed agreement","billable":false}]`,
    ),
  );
  expect(withCodes(LEDES)).not.toBe(desktopBatchFingerprint(batchOf(entry)));
  expect(withCodes(LEDES)).toBe(
    withCodes({ activityCode: "A104", taskCode: "L120", type: "ledes" }),
  );
  expect(withCodes(LEDES)).not.toBe(withCodes({ ...LEDES, taskCode: "L130" }));
});

test("batch rejects unknown fields before authorization", async () => {
  const endpoint = createDesktopTimeEntryBatchEndpoint(async () =>
    panic("Invalid batch must fail validation before authorization"),
  );
  for (const extra of [
    { appName: "private" },
    { rawSegments: [] },
    { summary: "private" },
    { taskCode: "private" },
  ]) {
    for (const body of [
      { ...batchOf(entryOf()), ...extra },
      { ...batchOf(), entries: [{ ...entryOf(), ...extra }] },
    ]) {
      expect((await put(endpoint, body)).status).toBe(422);
    }
  }
});

test.each(["2026-02-30", "1900-02-29", "2026-04-31", "0000-01-01"])(
  "batch rejects invalid calendar date %s before authorization",
  async (dateWorked) => {
    const endpoint = createDesktopTimeEntryBatchEndpoint(async () =>
      panic("Invalid calendar date must not reach authorization"),
    );
    expect((await put(endpoint, batchOf(entryOf({ dateWorked })))).status).toBe(
      422,
    );
  },
);

test("a matter named in capitals is the same matter, and the same day sent again is recorded once", async () => {
  const inCapitals = batchOf(entryOf({ matterId: matter.toUpperCase() }));
  expect(inCapitals.entries[0]?.matterId).not.toBe(matter);

  const first = await send(inCapitals);
  const again = await send(batchOf(entryOf()));

  const day = await recorded();
  expect(day).toMatchObject([
    { userId: ids.userA1, narrative: "Reviewed agreement" },
  ]);
  const answer = { entries: [{ id: day[0]?.id, matterId: matter }] };
  expect(first).toMatchObject({ status: 200, body: answer });
  expect(again).toMatchObject({ status: 200, body: answer });
});

test("status verifies the original entries and returns their insert version even after editing", async () => {
  const batch = batchOf(entryOf());
  const sent = await send(batch);
  const [created] = await recorded();
  if (!created?.updatedAt) {
    panic("Expected a version on the new entry");
  }
  const entries = [
    {
      id: created.id,
      matterId: matter,
      updatedAt: created.updatedAt.toISOString(),
      undo: "available",
    },
  ];
  expect(sent.body).toEqual({ entries });
  await database
    .update(timeEntries)
    .set({ narrative: "Later edit" })
    .where(eq(timeEntries.id, created.id));
  expect((await recorded())[0]?.updatedAt?.toISOString()).not.toBe(
    entries[0]?.updatedAt,
  );
  expect(await recover(batch)).toEqual({
    status: 200,
    body: { type: "committed", verification: "entries_matched", entries },
  });
  expect(await recover({ idempotencyKey: batch.idempotencyKey })).toEqual({
    status: 200,
    body: {
      type: "committed",
      entries: [{ id: created.id, matterId: matter }],
    },
  });
  expect((await send(batch)).body).toEqual({ entries });
});

test("Undo is restricted to the original receipt, delete rights and the active matter", async () => {
  const batch = batchOf(entryOf());
  expect((await send(batch)).status).toBe(200);
  const target = (await recorded())[0] ?? panic("Missing draft");
  expect(await undo(target.id, "member", "another")).toMatchObject({
    status: 404,
    body: { code: "time_entry_not_found" },
  });
  expect((await undo(target.id, "reader")).status).toBe(403);
  await database
    .update(workspaces)
    .set({ status: "archived" })
    .where(eq(workspaces.id, matter));
  expect(await undo(target.id)).toMatchObject({
    status: 404,
    body: { code: "time_entry_not_found" },
  });
  expect(await recorded()).toEqual([target]);
});

test.each([
  BILLING_STATUS.SUBMITTED,
  BILLING_STATUS.APPROVED,
  BILLING_STATUS.BILLED,
])("Undo preserves an entry now %s even for an approver", async (status) => {
  const batch = batchOf(entryOf());
  expect((await send(batch)).status).toBe(200);
  const target = (await recorded())[0] ?? panic("Missing draft");
  await database
    .update(timeEntries)
    .set({ status })
    .where(eq(timeEntries.id, target.id));
  expect(await undo(target.id, "owner")).toMatchObject({
    status: 409,
    body: { code: "version_conflict" },
  });
  expect(
    await database
      .select({ status: timeEntries.status })
      .from(timeEntries)
      .where(eq(timeEntries.id, target.id)),
  ).toEqual([{ status }]);
});

test("even an approver cannot undo a reassigned draft", async () => {
  const batch = batchOf(entryOf());
  const sent = await send(batch);
  const target = (await recorded())[0] ?? panic("Missing draft");
  await database
    .update(timeEntries)
    .set({ userId: ids.userA2 })
    .where(eq(timeEntries.id, target.id));
  const before = await recorded();
  expect(await undo(target.id, "owner")).toMatchObject({
    status: 404,
    body: { code: "time_entry_not_found" },
  });
  expect(await recorded()).toEqual(before);
  expect((await send(batch)).body).toEqual(sent.body);
});
test("after Undo a replay and either status return only the removal", async () => {
  const batch = batchOf(entryOf());
  expect((await send(batch)).status).toBe(200);
  const target = (await recorded())[0] ?? panic("Missing draft");
  expect(await undo(target.id)).toEqual({
    status: 200,
    body: { type: "removed" },
  });
  const removed = {
    type: "removed",
    removedEntryIds: [target.id],
    remaining: [],
  };
  expect((await send(batch)).body).toEqual(removed);
  expect((await recover(batch)).body).toEqual(removed);
  expect(
    (await recover({ idempotencyKey: batch.idempotencyKey })).body,
  ).toEqual(removed);
  expect(await recorded()).toEqual([]);
});

test("status refuses different entries under the same key without echoing either narrative", async () => {
  const batch = batchOf(entryOf());
  expect((await send(batch)).status).toBe(200);
  const changed = entryOf({ narrative: "Different wording" });
  const mismatch = await recover(batchOf(changed));
  expect(mismatch.status).toBe(409);
  expect(mismatch.body).toMatchObject({ code: IDEMPOTENCY_KEY_REUSED_CODE });
  expect(JSON.stringify(mismatch.body)).not.toContain(changed.narrative);
  expect(JSON.stringify(mismatch.body)).not.toContain(entryOf().narrative);
  expect((await recover(batch)).body).toMatchObject({
    verification: "entries_matched",
  });
  expect(await recorded()).toHaveLength(1);
});

test("verification needs the same time permission and active matters as replay", async () => {
  const batch = batchOf(entryOf());
  expect((await send(batch)).status).toBe(200);
  expect(await recover(batch, "reader")).toMatchObject({
    status: 403,
    body: { code: MEMBER_ACCESS_LOST_CODE.role },
  });
  await database
    .update(workspaces)
    .set({ status: "archived" })
    .where(eq(workspaces.id, matter));
  expect(await recover(batch)).toMatchObject({
    status: 404,
    body: { code: MEMBER_ACCESS_LOST_CODE.matter },
  });
});

test("an older receipt verifies without inventing a version", async () => {
  const batch = batchOf(entryOf());
  const entries = [{ id: "old-entry", matterId: matter }];
  await database.insert(desktopTimeEntryBatches).values({
    organizationId: ids.orgA,
    userId: ids.userA1,
    idempotencyKey: batch.idempotencyKey,
    requestFingerprint: desktopBatchFingerprint(batch),
    status: "committed",
    result: { entries },
  });
  expect(await recover(batch)).toEqual({
    status: 200,
    body: { type: "committed", verification: "entries_matched", entries },
  });
});

test("checking entries before delivery fences a late send under the same key", async () => {
  const batch = batchOf(entryOf());
  expect(await recover(batch)).toEqual({
    status: 200,
    body: { type: "cancelled" },
  });
  expect((await send(batch)).status).toBe(409);
  expect(await recorded()).toEqual([]);
});

test("a day is refused whole when one of its matters is closed or another firm's, or the member may only read", async () => {
  const day = (matterId: string) => batchOf(entryOf(), entryOf({ matterId }));
  await database
    .update(workspaces)
    .set({ status: "archived" })
    .where(eq(workspaces.id, ids.wsA2));

  // A1 is on all three matters, but answers for organization A here.
  for (const matterId of [ids.wsA2, ids.wsB1]) {
    const { changes, result } = await sendRefused(day(matterId));
    expect(result.status).toBe(404);
    expect(changes).toEqual({});
  }

  const { changes, result } = await sendRefused(batchOf(entryOf()), "reader");
  expect(result.status).toBe(403);
  expect(changes).toEqual({});
});

test("a day that would overfill a matter is refused whole, and one that just fits is recorded", async () => {
  // Copies of a stored entry, leaving room for one more. They are as valid as
  // the original, so the triggers need not look at each of them.
  await database.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL session_replication_role = replica`);
    await tx.execute(sql`
      INSERT INTO time_entries (
        id, organization_id, workspace_id, user_id, date_worked, timezone_id,
        duration_minutes, billed_minutes, rate_at_entry, currency, narrative
      )
      SELECT gen_random_uuid(), organization_id, ${matter}::uuid, user_id,
        date_worked, timezone_id, duration_minutes, billed_minutes,
        rate_at_entry, currency, narrative
      FROM time_entries,
        generate_series(1, ${LIMITS.timeEntriesPerWorkspace - 1}::int)
      WHERE id = ${ids.timeEntryA1}
    `);
  });
  try {
    // In capitals, as the limit counts the matter's entries and not the id's spelling.
    const matterId = matter.toUpperCase();
    const two = await send(
      batchOf(entryOf({ matterId }), entryOf({ matterId })),
    );
    expect(two.status).toBe(400);
    expect(await recorded()).toEqual([]);

    expect((await send(batchOf(entryOf({ matterId })))).status).toBe(200);
    expect(await recorded()).toHaveLength(1);

    const nextDay = {
      ...batchOf(entryOf({ matterId })),
      idempotencyKey: "next review",
    };
    expect((await send(nextDay)).status).toBe(400);
    expect(await recorded()).toHaveLength(1);
  } finally {
    await database
      .delete(timeEntries)
      .where(eq(timeEntries.workspaceId, matter));
  }
});

test("a full day is priced at the member's rate, read once, and keeps what is not billed", async () => {
  await addRate();
  const entries = Array.from(
    { length: DESKTOP_ACTIVITY_REVIEW_LIMIT },
    (_, index) =>
      entryOf({
        narrative: `Reviewed clause ${String(index).padStart(3, "0")}`,
        billable: index % 2 === 0,
      }),
  );

  const { status, rateReads } = await send(batchOf(...entries));

  expect(status).toBe(200);
  expect(rateReads).toBe(1);
  expect(
    (await recorded()).map(
      ({ narrative, billable, rateAtEntry, currency }) => ({
        narrative,
        billable,
        rateAtEntry,
        currency,
      }),
    ),
  ).toEqual(
    entries.map(({ narrative, billable }) => ({
      narrative,
      billable,
      rateAtEntry: cents(20_000),
      currency: "EUR",
    })),
  );
});

test.each([
  { role: "member", code: TIME_ENTRY_RATE_ADMIN_REQUIRED_CODE },
  { role: "owner", code: TIME_ENTRY_RATE_REQUIRED_CODE },
] as const)(
  "without a rate nothing of the day is recorded, and the $role is told who may add one",
  async ({ role, code }) => {
    const { changes, result } = await sendRefused(
      batchOf(entryOf(), entryOf({ billable: true })),
      role,
    );

    expect(result).toMatchObject({ status: 400, body: { code }, rateReads: 1 });
    expect(changes).toEqual({});
  },
);

test("UTBMS codes reach the entry only on a matter whose client bills in LEDES", async () => {
  const coded = batchOf(entryOf({ classification: LEDES }));
  for (const billing of ["categories", "no client"] as const) {
    await billIn(billing);
    const { changes, result } = await sendRefused(coded);
    expect(result.status).toBe(400);
    expect(changes).toEqual({});
  }

  await database
    .update(workspaces)
    .set({ clientId: ids.contactA })
    .where(eq(workspaces.id, matter));
  await billIn("ledes");
  expect((await send(coded)).status).toBe(200);
  expect(await recorded()).toMatchObject([
    { taskCode: "L120", activityCode: "A104" },
  ]);
});

test.each([
  { billing: "categories", matterIs: "whose client bills in categories" },
  { billing: "no client", matterIs: "without a client" },
] as const)(
  "client work on a matter $matterIs is recorded without codes",
  async ({ billing }) => {
    await billIn(billing);

    const { status } = await send(
      batchOf(entryOf({ classification: CLIENT_GROUP })),
    );

    expect(status).toBe(200);
    expect(await recorded()).toMatchObject([
      { taskCode: null, activityCode: null },
    ]);
  },
);

test("client work without codes is refused where the client bills in LEDES, and internal work on every matter", async () => {
  const internal = batchOf(
    entryOf({
      classification: { type: "activity_group", activityGroup: "internal" },
    }),
  );
  expect(await sendRefused(internal)).toMatchObject({
    changes: {},
    result: { status: 400 },
  });

  await billIn("ledes");
  for (const body of [
    internal,
    batchOf(entryOf({ classification: CLIENT_GROUP })),
  ]) {
    const { changes, result } = await sendRefused(body);
    expect(result.status).toBe(400);
    expect(changes).toEqual({});
  }
});

test("a client the member cannot read stops only entries with a classification", async () => {
  await database
    .update(workspaces)
    .set({ clientId: ids.contactB })
    .where(eq(workspaces.id, matter));

  const { changes, result } = await sendRefused(
    batchOf(entryOf({ classification: LEDES })),
  );
  expect(result.status).toBe(409);
  expect(changes).toEqual({});

  // Without a classification the client's billing format does not matter.
  expect((await send(batchOf(entryOf()))).status).toBe(200);
  expect(await recorded()).toHaveLength(1);
});
