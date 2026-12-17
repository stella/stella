import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";

import { systemAuditRuns } from "@/api/db/schema";
import { toSafeId } from "@/api/lib/branded-types";
import type { SchedulerDb } from "@/api/lib/scheduler/types";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

import {
  SYSTEM_ACTOR_PATTERN,
  SYSTEM_AUDIT_CHANGED_IDS_MAX,
  SYSTEM_RUN_ACTOR_COUNTS,
  TENANT_SYSTEM_ACTOR,
} from "./actors";
import { recordSystemAudit, systemAuditRow } from "./record";

const RUN_ID = toSafeId<"schedulerJobRun">(
  "0192f1d2-0000-7000-8000-000000000001",
);

const recordingDb = () => {
  const inserts: { table: unknown; row: unknown }[] = [];
  const db = asTestRaw<SchedulerDb>({
    insert: (table: unknown) => ({
      values: async (row: unknown) => {
        inserts.push({ table, row });
      },
    }),
  });
  return { db, inserts };
};

test("a run that changed something records one row with its actor, run and counts", async () => {
  const { db, inserts } = recordingDb();

  expect(
    await recordSystemAudit(db, "system:registration-retention", {
      subject: RUN_ID,
      counts: {
        handoffs: 0,
        verifications: 2,
        assertions: 0,
        replays: 0,
        registrations: 1,
        clients: 1,
        budgets: 0,
        securityEmails: 0,
      },
    }),
  ).toBe(true);

  expect(inserts).toEqual([
    {
      table: systemAuditRuns,
      row: {
        id: expect.any(String),
        actor: "system:registration-retention",
        subject: RUN_ID,
        counts: {
          handoffs: 0,
          verifications: 2,
          assertions: 0,
          replays: 0,
          registrations: 1,
          clients: 1,
          budgets: 0,
          securityEmails: 0,
        },
      },
    },
  ]);
});

test("a run that changed nothing records nothing", async () => {
  const { db, inserts } = recordingDb();

  expect(
    await recordSystemAudit(db, "system:file-comparison-sweep", {
      subject: RUN_ID,
      counts: { sweptUploads: 0 },
    }),
  ).toBe(false);
  expect(inserts).toEqual([]);
});

test.each([
  ["a negative count", { sweptUploads: -1 }],
  ["a fractional count", { sweptUploads: 1.5 }],
  ["an undeclared count", { sweptUploads: 1, extra: 1 }],
  ["a missing count", {}],
])("%s is refused before anything is written", (_label, counts) => {
  expect(() =>
    systemAuditRow("system:file-comparison-sweep", {
      subject: RUN_ID,
      counts: asTestRaw<{ sweptUploads: number }>(counts),
    }),
  ).toThrow("system:file-comparison-sweep counts");
});

describe("a run whose actor names the records it changed", () => {
  const changedIds = [
    toSafeId<"legislationDocument">("0192f1d2-0000-7000-8000-000000000002"),
    toSafeId<"legislationDocument">("0192f1d2-0000-7000-8000-000000000003"),
  ];
  const event = { subject: RUN_ID, counts: { closedVersions: 2 }, changedIds };

  test("records them on its one row", async () => {
    const { db, inserts } = recordingDb();
    await recordSystemAudit(db, "system:legislation-window-close", event);
    expect(inserts.map(({ row }) => row)).toEqual([
      {
        id: expect.any(String),
        actor: "system:legislation-window-close",
        ...event,
      },
    ]);
  });

  test("binds them as one scalar on a statement-only connection", async () => {
    const statements: SQL[] = [];
    await recordSystemAudit(
      {
        execute: async (query: SQL) => {
          statements.push(query);
        },
      },
      "system:legislation-window-close",
      event,
    );
    const { sql, params } = new PgDialect().sqlToQuery(
      statements.at(0) ?? panic("No audit statement"),
    );
    expect(sql).toContain('"counts", "changed_ids")');
    expect(params.at(-1)).toBe(JSON.stringify(changedIds));
  });

  test("is refused past the cap before anything is written", () => {
    const [id = panic("expected an id")] = changedIds;
    expect(() =>
      systemAuditRow("system:legislation-window-close", {
        ...event,
        changedIds: Array.from(
          { length: SYSTEM_AUDIT_CHANGED_IDS_MAX + 1 },
          () => id,
        ),
      }),
    ).toThrow("changed records");
  });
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

test("a statement-only connection records the same row in one scalar-bound statement", async () => {
  const statements: SQL[] = [];

  expect(
    await recordSystemAudit(
      {
        execute: async (query: SQL) => {
          statements.push(query);
        },
      },
      "system:file-comparison-sweep",
      { subject: RUN_ID, counts: { sweptUploads: 3 } },
    ),
  ).toBe(true);

  expect(statements).toHaveLength(1);
  const query = new PgDialect().sqlToQuery(
    statements.at(0) ?? panic("No audit statement"),
  );
  expect(query.sql).toMatch(
    /^INSERT INTO (?:"public"\.)?"system_audit_runs" \("id", "actor", "subject", "counts"\) VALUES \(\$1::uuid, \$2, \$3, \$4::text::jsonb\)$/u,
  );
  expect(query.params).toEqual([
    expect.any(String),
    "system:file-comparison-sweep",
    RUN_ID,
    JSON.stringify({ sweptUploads: 3 }),
  ]);
});
