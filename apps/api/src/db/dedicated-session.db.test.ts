import { expect, test } from "bun:test";
import type { SQLWrapper } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";

import { rejectionOf } from "@stll/property-testing/rejection";

import { createDedicatedSession } from "@/api/db/long-running-connection";
import { installRecordingLogger } from "@/api/tests/helpers/recording-telemetry";
import { createTestPglite } from "@/api/tests/pglite-test-db";

test("each reservation checks the login, releases locks, restores settings and retires on abort", async () => {
  const client = await createTestPglite();
  const dialect = new PgDialect();
  const logs = installRecordingLogger();
  const checks = () =>
    logs.records.filter(
      ({ message }) => message === "startup.database_login_posture",
    ).length;
  let opens = 0;
  let closes = 0;
  const session = createDedicatedSession(async (signal) => {
    opens++;
    await client.exec("SET SESSION AUTHORIZATION lane_owner");
    return {
      handle: {
        db: {
          execute: async <T extends Record<string, unknown>>(
            query: SQLWrapper | string,
          ) => {
            const statement =
              typeof query === "string"
                ? { sql: query, params: [] }
                : dialect.sqlToQuery(query.getSQL());
            return (await client.query<T>(statement.sql, statement.params))
              .rows;
          },
        },
        signal,
      },
      batch: async (statement) => await client.exec(statement),
      close: async () => {
        closes++;
        await client.exec("RESET SESSION AUTHORIZATION");
      },
    };
  });
  const first = new AbortController();
  const second = new AbortController();
  try {
    await client.exec(`
      CREATE ROLE lane_owner NOSUPERUSER NOBYPASSRLS;
      CREATE TABLE lane_probe (id int);
      ALTER TABLE lane_probe ENABLE ROW LEVEL SECURITY;
      ALTER TABLE lane_probe OWNER TO lane_owner;
    `);
    const settings = async () =>
      (await client.query("SHOW application_name")).rows;
    const baseline = await settings();
    await session.run(first.signal, async () => {
      expect(checks()).toBe(1);
      await client.exec(
        "SET application_name = 'lane_test'; SELECT pg_advisory_lock(123)",
      );
      expect(await settings()).not.toEqual(baseline);
    });
    first.abort();
    const failure = new DOMException("entry stopped", "AbortError");
    const result = await rejectionOf(
      session.run(second.signal, async ({ signal }) => {
        expect(signal.aborted).toBe(false);
        expect(opens).toBe(1);
        expect(checks()).toBe(1);
        expect(await settings()).toEqual(baseline);
        expect(
          (await client.query("SELECT pg_advisory_unlock(123) AS held")).rows,
        ).toEqual([{ held: false }]);
        second.abort(failure);
        expect(signal.aborted).toBe(true);
      }),
    );
    expect(result).toBe(failure);
    expect(closes).toBe(1);
    const next = new AbortController().signal;
    await session.run(next, async ({ signal }) => {
      expect(signal.aborted).toBe(false);
      expect(opens).toBe(2);
      expect(checks()).toBe(2);
    });
    await session.close();
    expect(closes).toBe(2);
    expect(
      await rejectionOf(session.run(next, async () => "unexpected")),
    ).toBeInstanceOf(Error);
    expect(opens).toBe(2);
  } finally {
    logs.restore();
    await session.close();
    await client.close();
  }
});
