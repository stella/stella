import { Result } from "better-result";
import type { ReservedSQL } from "bun";

import { DAY_IN_MS } from "@stll/time";

import { holdWorkerParent, withIdleWorkerParent } from "./dev-postgres-lock";

const parentPattern = /^stella_test_[a-f0-9]{24}$/u;
const clonePattern =
  /^(stella_test_[a-f0-9]{24})_test_w[1-9][0-9]*_[a-f0-9]{12}$/u;

export const isSharedWorker = (url: URL) =>
  url.hostname === "127.0.0.1" &&
  url.port === "15432" &&
  url.username === "stella_test_owner" &&
  parentPattern.test(url.pathname.slice(1));

// The worktree registry identifies a path, not an individual incarnation of a clone.
export const initializeCloneRegistry = async (session: ReservedSQL) => {
  await session`CREATE TABLE IF NOT EXISTS stella_shared_test.clones (
    database_name text PRIMARY KEY,
    database_oid oid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp()
  )`;
};

// Hold the shared lock on a dedicated session until the runner closes it.
// The native server and older installations need not have this registry.
export const trackClones = async (session: ReservedSQL, parent: string) => {
  if (!parentPattern.test(parent)) {
    return undefined;
  }
  const [registry] =
    await session`SELECT to_regclass('stella_shared_test.clones') IS NOT NULL AS ready`;
  if (!registry?.ready) {
    return undefined;
  }
  const [registered] = await session`SELECT 1
    FROM stella_shared_test.worktrees WHERE database_name = ${parent}`;
  if (!registered || !(await holdWorkerParent(session, parent))) {
    return undefined;
  }
  return async (name: string) => {
    if (clonePattern.exec(name)?.[1] !== parent) {
      return;
    }
    await session`INSERT INTO stella_shared_test.clones (database_name, database_oid)
      SELECT datname, oid FROM pg_database
      WHERE datname = ${name} AND datdba = current_user::regrole
      ON CONFLICT (database_name) DO UPDATE SET
        database_oid = excluded.database_oid, created_at = excluded.created_at`;
  };
};

// Called under the shared provisioning lock. Never infer ownership from a name alone.
export const collectUnusedClones = async (
  session: ReservedSQL,
  pageSize = 100,
) => {
  await session`DELETE FROM stella_shared_test.clones c WHERE NOT EXISTS (
    SELECT 1 FROM pg_database d WHERE d.oid = c.database_oid AND d.datname = c.database_name
  )`;
  // Keep the server timestamp as text. JS Date would lose microseconds
  // and a busy clone could keep returning at the start of the next page.
  let afterTime = "-infinity";
  let afterName = "";
  while (true) {
    const expired =
      await session`SELECT database_name, created_at::text AS stamp FROM stella_shared_test.clones
      WHERE created_at < now() - ${DAY_IN_MS} * interval '1 millisecond'
        AND (created_at, database_name) > (${afterTime}::timestamptz, ${afterName})
      ORDER BY created_at, database_name LIMIT ${pageSize}`;
    if (expired.length === 0) {
      return;
    }
    for (const row of expired) {
      const name: string = row.database_name;
      afterTime = row.stamp;
      afterName = name;
      const parent = clonePattern.exec(name)?.[1];
      if (!parent) {
        continue;
      }
      await withIdleWorkerParent(session, parent, async () => {
        const [idle] = await session`SELECT 1 FROM stella_shared_test.clones c
        JOIN pg_database d ON d.oid = c.database_oid AND d.datname = c.database_name
        WHERE c.database_name = ${name} AND d.datdba = current_user::regrole
          AND c.created_at < now() - ${DAY_IN_MS} * interval '1 millisecond'
          AND NOT EXISTS (SELECT 1 FROM pg_stat_activity WHERE datid = d.oid)`;
        if (!idle) {
          return;
        }
        // A connection can arrive after the check. Let Postgres refuse the drop.
        const dropped = await Result.tryPromise(async () => {
          await session.unsafe(`DROP DATABASE "${name}"`);
        });
        if (dropped.isOk()) {
          await session`DELETE FROM stella_shared_test.clones WHERE database_name = ${name}`;
        }
      });
    }
  }
};
