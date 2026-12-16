import { expect, test } from "bun:test";

import { rejectionOf } from "@stll/property-testing/rejection";

import { createSafeId } from "@/api/lib/branded-types";
import { BACKFILL_CASE_LAW_REDACTION_TOMBSTONES_TASK } from "@/api/lib/scheduler/tasks/case-law-redaction-tombstone-backfill";
import { REDACTION_TOMBSTONE_BACKFILL_JOB_ID } from "@/api/lib/scheduler/tasks/case-law-redaction-tombstone-backfill-job";
import { createTestPglite } from "@/api/tests/pglite-test-db";

import {
  createUngatedTableGateForTests,
  OnlineConstraintViolatedError,
} from "./online-ddl";
import type { OnlineMigrationConnection } from "./online-migration-connection";
import { REDACTION_TOMBSTONE_CONSTRAINT_VALIDATION as repair } from "./redaction-tombstone-constraint-validation";

type PgliteClient = Awaited<ReturnType<typeof createTestPglite>>;

const connectionOver = (client: PgliteClient): OnlineMigrationConnection => ({
  execute: async (query, params = []) => {
    await client.query(query, [...params]);
  },
  query: async (query, params = []) =>
    (await client.query(query, [...params])).rows,
  release: () => {},
});

const CONSTRAINT = "case_law_decisions_redacted_payload_erased";
const SOURCE_ID = createSafeId<"caseLawSource">();

const readValidated = async (client: PgliteClient) =>
  (
    await client.query<{ convalidated: boolean }>(
      `SELECT convalidated FROM pg_constraint
        WHERE conrelid = 'public.case_law_decisions'::regclass
          AND conname = '${CONSTRAINT}'`,
    )
  ).rows.at(0)?.convalidated;

/** A decision redacted before the check, its payload still stored, with its redaction audit. */
const insertRedactedWithPayload = async (client: PgliteClient) => {
  const decisionId = createSafeId<"caseLawDecision">();
  await client.query(
    `INSERT INTO case_law_decisions
       (id, source_id, case_number, court, country, language, fulltext,
        content_hash, redacted_at)
     VALUES ($1, $2, '4 As 3/2008', 'Court', 'CZE', 'cs', 'Stored text.',
             $3, now())`,
    [decisionId, SOURCE_ID, "a".repeat(64)],
  );
  await client.query(
    `INSERT INTO case_law_index_jobs (id, decision_id, operation, status, detail)
     VALUES ($1, $2, 'redact', 'succeeded', 'redacted')`,
    [createSafeId<"caseLawIndexJob">(), decisionId],
  );
  return decisionId;
};

const setJob = async (client: PgliteClient, enabled: boolean) => {
  await client.query(
    `INSERT INTO scheduler_jobs (id, task, schedule, enabled, next_run_at, payload)
     VALUES ($1, $3,
             '{"type":"interval","everyMs":60000}'::jsonb, $2, now(),
             '{"cursor":null}'::jsonb)
     ON CONFLICT (id) DO UPDATE SET enabled = excluded.enabled`,
    [
      REDACTION_TOMBSTONE_BACKFILL_JOB_ID,
      enabled,
      BACKFILL_CASE_LAW_REDACTION_TOMBSTONES_TASK,
    ],
  );
};

// timeout: builds a database from the schema and validates a constraint on it.
test("validates only once the tombstone backfill reaches its fixed point, and reads pending until then", async () => {
  const client = await createTestPglite();
  try {
    const connection = connectionOver(client);
    const tables = createUngatedTableGateForTests(connection);
    await client.query(
      `INSERT INTO case_law_sources (id, adapter_key, name)
       VALUES ($1, 'tombstone-validation', 'Tombstone validation')`,
      [SOURCE_ID],
    );
    // The database as the deploy finds it: decisions redacted before the
    // check still hold their payload, and the check is NOT VALID.
    const definition =
      (
        await client.query<{ definition: string }>(
          `SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint
            WHERE conrelid = 'public.case_law_decisions'::regclass
              AND conname = '${CONSTRAINT}'`,
        )
      ).rows.at(0)?.definition ?? "";
    expect(definition).toContain("CHECK");
    await client.query(
      `ALTER TABLE case_law_decisions DROP CONSTRAINT "${CONSTRAINT}"`,
    );
    const decisionId = await insertRedactedWithPayload(client);
    await client.query(
      `ALTER TABLE case_law_decisions ADD CONSTRAINT "${CONSTRAINT}" ${definition} NOT VALID`,
    );

    // No job yet, but an audit to backfill: pending, with nothing validated.
    expect(await repair.readCompletion(connection)).toMatchObject({
      type: "pending",
      cursor: null,
    });
    expect(await repair.repair(connection, tables)).toEqual({
      type: "complete",
    });
    expect(await readValidated(client)).toBe(false);

    // The job is running: still pending, still not validated.
    await setJob(client, true);
    expect((await repair.readCompletion(connection)).type).toBe("pending");
    expect(await repair.repair(connection, tables)).toEqual({
      type: "complete",
    });
    expect(await readValidated(client)).toBe(false);

    // A job disabled before the payload is erased does not validate a row the
    // check refuses: the repair fails rather than reading complete.
    await setJob(client, false);
    expect(await repair.readCompletion(connection)).toMatchObject({
      type: "pending",
      reason: expect.stringContaining("is not validated"),
    });
    expect(await rejectionOf(repair.repair(connection, tables))).toBeInstanceOf(
      OnlineConstraintViolatedError,
    );
    expect(await readValidated(client)).toBe(false);

    // The backfill's fixed point: the payload is erased, the job disabled.
    await client.query(
      `UPDATE case_law_decisions
          SET fulltext = NULL, content_hash = NULL, sections = NULL,
              document_ast = NULL, source_raw = NULL
        WHERE id = $1`,
      [decisionId],
    );
    // A disabled job that parked a decision or stopped on locks left rows
    // that may still hold their payload: pending, with what it stopped on.
    const stopWith = async (progress: Record<string, unknown>) => {
      await client.query(
        "UPDATE scheduler_jobs SET payload = $2::text::jsonb WHERE id = $1",
        [REDACTION_TOMBSTONE_BACKFILL_JOB_ID, JSON.stringify(progress)],
      );
    };
    const parked = [{ decisionId, reason: "statement-timeout" }];
    for (const { progress, reason } of [
      { progress: { cursor: null, parked }, reason: "(statement-timeout)" },
      {
        progress: { cursor: null, carried: [decisionId] },
        reason: "(statement-timeout)",
      },
      {
        progress: { cursor: decisionId, parked: [], lockTimeouts: 5 },
        reason: "(lock-timeout)",
      },
    ]) {
      // db-await-in-loop: each state replaces the one before on the same job
      await stopWith(progress);
      expect(await repair.readCompletion(connection)).toMatchObject({
        type: "pending",
        cursor: progress.cursor,
        reason: expect.stringContaining(reason),
      });
      expect(await repair.repair(connection, tables)).toEqual({
        type: "complete",
      });
      expect(await readValidated(client)).toBe(false);
    }
    await stopWith({ cursor: decisionId, parked: [], lockTimeouts: 0 });

    expect(await repair.repair(connection, tables)).toEqual({
      type: "complete",
    });
    expect(await readValidated(client)).toBe(true);
    expect(await repair.readCompletion(connection)).toEqual({
      type: "complete",
    });
    expect(await repair.repair(connection, tables)).toEqual({
      type: "complete",
    });
  } finally {
    await client.close();
  }
}, 180_000);

// timeout: builds a database from the schema.
test("a database with no redaction audit has nothing to backfill", async () => {
  const client = await createTestPglite();
  try {
    const connection = connectionOver(client);
    await client.query(
      `ALTER TABLE case_law_decisions DROP CONSTRAINT "${CONSTRAINT}"`,
    );
    await client.query(
      `ALTER TABLE case_law_decisions ADD CONSTRAINT "${CONSTRAINT}"
         CHECK (redacted_at IS NULL) NOT VALID`,
    );
    expect(await repair.readCompletion(connection)).toMatchObject({
      type: "pending",
      reason: expect.stringContaining("is not validated"),
    });
    expect(
      await repair.repair(
        connection,
        createUngatedTableGateForTests(connection),
      ),
    ).toEqual({ type: "complete" });
    expect(await readValidated(client)).toBe(true);
  } finally {
    await client.close();
  }
}, 180_000);
