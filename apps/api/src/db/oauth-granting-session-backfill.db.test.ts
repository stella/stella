/**
 * The granting session backfill fills each owed grant with the session its
 * newest session-bearing refresh token names, and nothing else: a grant that
 * recorded its session keeps it, a grant whose refresh tokens name none and a
 * grant of no organization stay without one. It walks in governed batches,
 * resumes after an interrupted pass, and changes nothing when run again.
 */

import { Result } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { sql, type SQLChunk, TransactionRollbackError } from "drizzle-orm";

import type { Verdict } from "@stll/db-load-gate/health";

import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  getTestDb,
  releaseTestDb,
  type TestDatabase,
  type TestDatabaseTransaction,
} from "@/api/tests/security/test-utils";

import { READ_COMMITTED_BEGIN } from "../lib/db/read-committed-unit";
import { createOAuthGrantingSessionBackfill } from "./oauth-granting-session-backfill";

let database: TestDatabase;
beforeAll(async () => {
  database = await getTestDb();
});
afterAll(async () => {
  await releaseTestDb();
});

const NORMAL = { kind: "normal", signals: [] } satisfies Verdict;

// Repairs own transactions; savepoints preserve their commit/rollback
// semantics while the surrounding test rolls the fixture back.
const translateTransactionControl = (query: string) => {
  switch (query) {
    case "BEGIN":
    case READ_COMMITTED_BEGIN:
      return "SAVEPOINT granting_session_backfill";
    case "COMMIT":
      return "RELEASE SAVEPOINT granting_session_backfill";
    case "ROLLBACK":
      return "ROLLBACK TO SAVEPOINT granting_session_backfill";
    default:
      return query;
  }
};

type Connection = {
  query: (query: string, params?: readonly unknown[]) => Promise<unknown[]>;
  execute: (query: string, params?: readonly unknown[]) => Promise<void>;
  release: () => undefined;
};

const onlineConnection = (
  transaction: TestDatabaseTransaction,
  /** Fails the statement it is given, to interrupt a pass. */
  failOn: (query: string) => boolean = () => false,
): Connection => {
  const run = async (query: string, params: readonly unknown[]) => {
    if (failOn(query)) {
      throw new Error("Interrupted");
    }
    const statement = translateTransactionControl(query);
    const chunks: SQLChunk[] = [];
    for (const [index, segment] of statement.split(/\$(\d+)/gu).entries()) {
      chunks.push(
        index % 2 === 0
          ? sql.raw(segment)
          : sql`${params[Number(segment) - 1]}`,
      );
    }
    return (await transaction.execute(sql.join(chunks))).rows;
  };
  return {
    query: async (query, params = []) => await run(query, params),
    execute: async (query, params = []) => {
      await run(query, params);
    },
    release: () => undefined,
  };
};

const id = () => Bun.randomUUIDv7();

const seed = async (transaction: TestDatabaseTransaction) => {
  const userId = id();
  await transaction.execute(
    sql`INSERT INTO "user" (id, name, email) VALUES (${userId}, 'Grant fixture', ${`grant-${userId}@stella.dev`})`,
  );
  const clientId = `client-${id()}`;
  await transaction.execute(
    sql`INSERT INTO oauth_client (id, client_id, redirect_uris) VALUES (${id()}, ${clientId}, ARRAY[]::text[])`,
  );
  const session = async () => {
    const sessionId = id();
    await transaction.execute(
      sql`INSERT INTO "session" (id, user_id, token, expires_at, updated_at)
          VALUES (${sessionId}, ${userId}, ${`token-${sessionId}`}, now() - interval '1 day', now())`,
    );
    return sessionId;
  };
  const consent = async (
    referenceId: string | null,
    grantingSessionId: string | null,
  ) => {
    const consentId = id();
    await transaction.execute(
      sql`INSERT INTO oauth_consent (id, client_id, user_id, reference_id, scopes, granting_session_id)
          VALUES (${consentId}, ${clientId}, ${userId}, ${referenceId}, ARRAY['openid'], ${grantingSessionId})`,
    );
    return consentId;
  };
  const refresh = async (
    referenceId: string | null,
    sessionId: string | null,
    createdAt: string,
  ) => {
    const refreshId = id();
    await transaction.execute(
      sql`INSERT INTO oauth_refresh_token
            (id, token, client_id, user_id, reference_id, session_id, expires_at, scopes, created_at)
          VALUES (${refreshId}, ${`refresh-${refreshId}`}, ${clientId}, ${userId}, ${referenceId}, ${sessionId},
            now() + interval '30 days', ARRAY['offline_access'], ${createdAt}::timestamptz)`,
    );
  };
  return { session, consent, refresh };
};

const withFixture = async (
  work: (transaction: TestDatabaseTransaction) => Promise<void>,
) => {
  const result = await Result.tryPromise({
    try: async () =>
      await database.transaction(async (transaction) => {
        await transaction.execute(sql`RESET ROLE`);
        await transaction.execute(
          sql`TRUNCATE database_backfill_states CASCADE`,
        );
        await work(transaction);
        transaction.rollback();
      }),
    catch: (error) => error,
  });
  if (result.isErr() && !(result.error instanceof TransactionRollbackError)) {
    throw result.error;
  }
};

type Grant = { id: string; granting_session_id: string | null };

const grantingSessions = async (
  transaction: TestDatabaseTransaction,
  consentIds: readonly string[],
) =>
  (
    await transaction.execute(
      sql`SELECT id, granting_session_id FROM oauth_consent
          WHERE id IN (${sql.join(
            consentIds.map((consentId) => sql`${consentId}`),
            sql`, `,
          )}) ORDER BY id`,
    )
  ).rows.map((row) => asTestRaw<Grant>(row));

const byId = (grants: readonly Grant[]) =>
  grants.toSorted((left, right) => (left.id < right.id ? -1 : 1));

const backfill = (batchSize: number) =>
  createOAuthGrantingSessionBackfill({
    readVerdict: async () => NORMAL,
    sleep: async () => {},
    log: () => undefined,
    batchSize,
  });

test("gives each grant the session its newest refresh token records, never replaces a recorded one, and converges", async () => {
  await withFixture(async (transaction) => {
    const { session, consent, refresh } = await seed(transaction);
    const older = await session();
    const newer = await session();
    const recorded = await session();

    const fromRefresh = await consent("org_refreshed", null);
    await refresh("org_refreshed", older, "2026-01-01T00:00:00Z");
    await refresh("org_refreshed", newer, "2026-02-01T00:00:00Z");
    // A newer refresh token naming no session does not hide the newest that does.
    await refresh("org_refreshed", null, "2026-03-01T00:00:00Z");
    const second = await consent("org_second", null);
    await refresh("org_second", older, "2026-01-01T00:00:00Z");
    // A refresh token that names no session leaves its grant without one.
    const sessionless = await consent("org_sessionless", null);
    await refresh("org_sessionless", null, "2026-02-01T00:00:00Z");
    // A grant that recorded its session keeps it.
    const kept = await consent("org_kept", recorded);
    await refresh("org_kept", older, "2026-03-01T00:00:00Z");
    // A grant of no organization is not decided by an organization's policy.
    const unscoped = await consent(null, null);
    await refresh(null, older, "2026-03-01T00:00:00Z");
    const consents = [fromRefresh, second, sessionless, kept, unscoped];

    const connection = onlineConnection(transaction);
    expect((await backfill(1).readCompletion(connection)).type).toBe(
      "incomplete",
    );
    // One grant per batch, so the walk crosses batches through its cursor.
    expect(await backfill(1).repair(connection)).toEqual({ type: "complete" });
    expect(await backfill(1).readCompletion(connection)).toEqual({
      type: "complete",
    });
    const expected = byId([
      { id: fromRefresh, granting_session_id: newer },
      { id: second, granting_session_id: older },
      { id: sessionless, granting_session_id: null },
      { id: kept, granting_session_id: recorded },
      { id: unscoped, granting_session_id: null },
    ]);
    expect(await grantingSessions(transaction, consents)).toEqual(expected);

    // A retried run changes nothing.
    expect(await backfill(1).repair(connection)).toEqual({ type: "complete" });
    expect(await grantingSessions(transaction, consents)).toEqual(expected);
  });
});

test("an interrupted pass resumes where it stopped", async () => {
  await withFixture(async (transaction) => {
    const { session, consent, refresh } = await seed(transaction);
    const granting = await session();
    const owed = [
      await consent("org_a", null),
      await consent("org_b", null),
      await consent("org_c", null),
    ];
    for (const reference of ["org_a", "org_b", "org_c"]) {
      await refresh(reference, granting, "2026-01-01T00:00:00Z");
    }

    let batches = 0;
    const interrupted = onlineConnection(transaction, (query) => {
      if (!query.includes("UPDATE public.oauth_consent AS target")) {
        return false;
      }
      batches += 1;
      return batches > 1;
    });
    expect(
      await backfill(1)
        .repair(interrupted)
        .then(
          () => "finished",
          () => "interrupted",
        ),
    ).toBe("interrupted");
    const partial = await grantingSessions(transaction, owed);
    const filled = partial.filter(
      (grant) => grant.granting_session_id !== null,
    );
    expect(filled).toHaveLength(1);

    expect(await backfill(1).repair(onlineConnection(transaction))).toEqual({
      type: "complete",
    });
    expect(await grantingSessions(transaction, owed)).toEqual(
      byId(owed.map((grant) => ({ id: grant, granting_session_id: granting }))),
    );
  });
});
