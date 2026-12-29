import { expect, test } from "bun:test";
import type { SQLWrapper } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";

import { rejectionOf } from "@stll/property-testing/rejection";

import { createDedicatedSession } from "@/api/db/long-running-connection";
import { installRecordingLogger } from "@/api/tests/helpers/recording-telemetry";
import { createTestPglite } from "@/api/tests/pglite-test-db";

const openFixture = async ({ closeFailure }: { closeFailure?: Error } = {}) => {
  const client = await createTestPglite();
  const dialect = new PgDialect();
  const logs = installRecordingLogger();
  const checks = () =>
    logs.records.filter(
      ({ message }) => message === "startup.database_login_posture",
    ).length;
  const batches: string[] = [];
  let opens = 0;
  let closes = 0;
  let releaseError = closeFailure;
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
      batch: async (statement) => {
        batches.push(statement);
        return await client.exec(statement);
      },
      close: async () => {
        closes++;
        await client.exec("ROLLBACK; RESET SESSION AUTHORIZATION");
        if (releaseError !== undefined) {
          throw releaseError;
        }
      },
    };
  });
  await client.exec(`
      CREATE ROLE lane_owner NOSUPERUSER NOBYPASSRLS;
      CREATE TABLE lane_probe (id int);
      ALTER TABLE lane_probe ENABLE ROW LEVEL SECURITY;
      ALTER TABLE lane_probe OWNER TO lane_owner;
    `);
  return {
    client,
    session,
    checks,
    batches,
    opens: () => opens,
    closes: () => closes,
    healRelease: () => {
      releaseError = undefined;
    },
    dispose: async () => {
      logs.restore();
      await session.close();
      await client.close();
    },
  };
};

test("each reservation checks the login, releases locks, restores settings and retires on abort", async () => {
  const { client, session, checks, opens, closes, dispose } =
    await openFixture();
  const first = new AbortController();
  const second = new AbortController();
  try {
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
        expect(opens()).toBe(1);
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
    expect(closes()).toBe(1);
    const next = new AbortController().signal;
    await session.run(next, async ({ signal }) => {
      expect(signal.aborted).toBe(false);
      expect(opens()).toBe(2);
      expect(checks()).toBe(2);
    });
    await session.close();
    expect(closes()).toBe(2);
    expect(
      await rejectionOf(session.run(next, async () => "unexpected")),
    ).toMatchObject({ message: "Dedicated session closed or in use" });
    expect(opens()).toBe(2);
  } finally {
    await dispose();
  }
});

test("reuse clears temporary tables with a standalone discard and closes held cursors and listeners", async () => {
  const { client, session, batches, dispose } = await openFixture();
  const signal = new AbortController().signal;
  try {
    await session.run(signal, async () => {
      await client.exec(
        "CREATE TEMP TABLE scratch (id int); DECLARE retained CURSOR WITH HOLD FOR SELECT 1; LISTEN updates",
      );
    });
    await session.run(signal, async (_, entry) => {
      expect(entry.state).toBe("reused");
      expect(
        (
          await client.query(`SELECT to_regclass('pg_temp.scratch') AS scratch,
        EXISTS (SELECT FROM pg_cursors WHERE name = 'retained') AS cursor_open,
        EXISTS (SELECT FROM pg_listening_channels()) AS listening`)
        ).rows,
      ).toEqual([{ scratch: null, cursor_open: false, listening: false }]);
      expect(batches).toContain("DISCARD TEMP");
    });
  } finally {
    await dispose();
  }
});

test("an open transaction fails reset and forces a freshly checked reservation", async () => {
  const { client, session, checks, closes, dispose } = await openFixture();
  const signal = new AbortController().signal;
  try {
    const failure = await rejectionOf(
      session.run(signal, async () => {
        await client.exec("BEGIN");
      }),
    );
    expect(failure).toMatchObject({ code: "2D000" });
    expect(closes()).toBe(1);
    await session.run(signal, async (_, entry) => {
      expect(entry.state).toBe("fresh");
      expect(checks()).toBe(2);
    });
  } finally {
    await dispose();
  }
});

test("a work error retires the reservation and concurrent closes share completion", async () => {
  const { session, checks, closes, dispose } = await openFixture();
  const signal = new AbortController().signal;
  try {
    const failure = new RangeError("outside range");
    expect(
      await rejectionOf(
        session.run(signal, async () => {
          throw failure;
        }),
      ),
    ).toBe(failure);
    expect(closes()).toBe(1);
    await session.run(signal, async (_, entry) => {
      expect(entry.state).toBe("fresh");
      expect(checks()).toBe(2);
    });
    // A second close settles only once the first has released the backend.
    const first = session.close();
    const second = session.close().then(() => closes());
    await first;
    expect(await second).toBe(2);
  } finally {
    await dispose();
  }
});

test("a close after a settled run still reports the backend it did not release", async () => {
  const failure = new Error("backend kept");
  const { client, session, closes, healRelease } = await openFixture({
    closeFailure: failure,
  });
  const signal = new AbortController().signal;
  try {
    const failed = session.run(signal, async () => {
      throw new RangeError("outside range");
    });
    expect(await rejectionOf(failed)).toBe(failure);
    // The same object, so a caller can tell the release from the work.
    expect(session.releaseFailure()).toBe(failure);
    healRelease();
    // A later healthy borrow neither hides the failure nor is left open.
    await session.run(signal, async (_, entry) => {
      expect(entry.state).toBe("fresh");
    });
    expect(closes()).toBe(1);
    expect(await rejectionOf(session.close())).toBe(failure);
    expect(closes()).toBe(2);
  } finally {
    await client.close();
  }
});

test("a close waiting on a run reports the backend release, not the work", async () => {
  const failure = new Error("backend kept");
  const failing = await openFixture({ closeFailure: failure });
  const signal = new AbortController().signal;
  try {
    const gate = Promise.withResolvers<undefined>();
    const running = failing.session.run(signal, async () => await gate.promise);
    const closing = failing.session.close();
    gate.resolve(undefined);
    expect(await rejectionOf(running)).toBe(failure);
    expect(await rejectionOf(closing)).toBe(failure);
    // Every later close shares that completion rather than starting another.
    expect(await rejectionOf(failing.session.close())).toBe(failure);
    expect(failing.closes()).toBe(1);
  } finally {
    await failing.client.close();
  }
  const healthy = await openFixture();
  try {
    const gate = Promise.withResolvers<undefined>();
    const workError = new RangeError("outside range");
    const running = healthy.session.run(signal, async () => {
      await gate.promise;
      throw workError;
    });
    const closing = healthy.session.close();
    gate.resolve(undefined);
    expect(await rejectionOf(running)).toBe(workError);
    // Resolves: the work's own error never fails the close.
    await closing;
    expect(healthy.closes()).toBe(1);
  } finally {
    await healthy.dispose();
  }
});
