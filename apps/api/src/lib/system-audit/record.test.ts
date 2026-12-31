import { panic } from "better-result";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { eq } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";

import { rejectionOf } from "@stll/property-testing/rejection";

import { systemAuditRuns } from "@/api/db/schema";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import {
  SYSTEM_ACTOR_PATTERN,
  SYSTEM_AUDIT_CHANGED_IDS_MAX,
  SYSTEM_RUN_ACTOR_COUNTS,
  TENANT_SYSTEM_ACTOR,
} from "./actors";
import { recordSystemAudit, systemAuditRow } from "./record";
import type { SystemAuditConnection } from "./record";

let database: TestDatabase;
let runId: SafeId<"schedulerJobRun">;

// timeout: migrates and seeds the shared test database on a first run.
beforeAll(async () => {
  database = await getTestDb();
}, 120_000);

beforeEach(() => {
  runId = createSafeId<"schedulerJobRun">();
});

afterAll(async () => {
  await releaseTestDb();
});

/** Every row the run left. */
const recorded = async () =>
  await database
    .select({
      actor: systemAuditRuns.actor,
      changedIds: systemAuditRuns.changedIds,
      counts: systemAuditRuns.counts,
    })
    .from(systemAuditRuns)
    .where(eq(systemAuditRuns.subject, runId));

/** A connection that only runs statements, and binds nothing but strings. */
const statementsOnly = {
  execute: async (query: SQL) => {
    const { params } = new PgDialect().sqlToQuery(query);
    expect(params.filter((param) => typeof param !== "string")).toEqual([]);
    await database.execute(query);
  },
};

describe.each<[string, () => SystemAuditConnection]>([
  ["a database handle", () => database],
  ["a connection that only runs statements", () => statementsOnly],
])("on %s", (_label, connect) => {
  test("a run that changed something records one row with its actor, run and counts", async () => {
    const counts = {
      handoffs: 0,
      verifications: 2,
      assertions: 0,
      replays: 0,
      registrations: 1,
      clients: 1,
      budgets: 0,
      securityEmails: 0,
    };

    expect(
      await recordSystemAudit(connect(), "system:registration-retention", {
        subject: runId,
        counts,
      }),
    ).toBe(true);

    expect(await recorded()).toEqual([
      { actor: "system:registration-retention", changedIds: null, counts },
    ]);
  });

  test("a run whose actor names the records it changed keeps them, in order", async () => {
    const changedIds = [
      createSafeId<"legislationDocument">(),
      createSafeId<"legislationDocument">(),
    ].toReversed();

    await recordSystemAudit(connect(), "system:legislation-window-close", {
      subject: runId,
      counts: { closedVersions: 2 },
      changedIds,
    });

    expect(await recorded()).toEqual([
      {
        actor: "system:legislation-window-close",
        changedIds,
        counts: { closedVersions: 2 },
      },
    ]);
  });

  test("a run that changed nothing records nothing", async () => {
    expect(
      await recordSystemAudit(connect(), "system:file-comparison-sweep", {
        subject: runId,
        counts: { sweptUploads: 0 },
      }),
    ).toBe(false);

    expect(await recorded()).toEqual([]);
  });
});

test.each([
  ["a negative count", { sweptUploads: -1 }],
  ["a fractional count", { sweptUploads: 1.5 }],
  ["an undeclared count", { sweptUploads: 1, extra: 1 }],
  ["a missing count", {}],
])("%s is refused before anything is written", (_label, counts) => {
  expect(() =>
    systemAuditRow("system:file-comparison-sweep", {
      subject: runId,
      counts: asTestRaw<{ sweptUploads: number }>(counts),
    }),
  ).toThrow("system:file-comparison-sweep counts");
});

test("a run names as many records as one row holds, and no more", async () => {
  const ids = Array.from({ length: SYSTEM_AUDIT_CHANGED_IDS_MAX + 1 }, () =>
    toSafeId<"legislationDocument">("0192f1d2-0000-7000-8000-000000000002"),
  );
  const record = async (changedIds: typeof ids) =>
    await recordSystemAudit(database, "system:legislation-window-close", {
      subject: runId,
      counts: { closedVersions: 1 },
      changedIds,
    });

  expect(String(await rejectionOf(record(ids)))).toContain("changed records");
  expect(await recorded()).toEqual([]);

  await record(ids.slice(1));
  const [row = panic("The full row was not recorded")] = await recorded();
  expect(row.changedIds).toHaveLength(SYSTEM_AUDIT_CHANGED_IDS_MAX);
});

test("every system actor id has the shape the database accepts", () => {
  const ids = [
    ...Object.keys(SYSTEM_RUN_ACTOR_COUNTS),
    ...Object.values(TENANT_SYSTEM_ACTOR),
  ];
  expect(new Set(ids).size).toBe(ids.length);
  for (const id of ids) {
    expect(id).toMatch(SYSTEM_ACTOR_PATTERN);
  }
  for (const counts of Object.values(SYSTEM_RUN_ACTOR_COUNTS)) {
    expect(counts.length).toBeGreaterThan(0);
    expect(new Set(counts).size).toBe(counts.length);
  }
});
