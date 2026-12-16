import { sql, type SQLWrapper } from "drizzle-orm";

import {
  type DatabaseLoginPosture,
  databaseLoginPostureNotes,
  databaseLoginPostureResult,
} from "@/api/lib/db/rls-role-posture";
import { failureSink } from "@/api/lib/observability/failure";
import { runtimeMode } from "@/api/runtime-mode";

const DATABASE_LOGIN_REFUSED_SINK = failureSink({
  event: "startup.database_login_refused",
  expected: [],
});

type DatabaseLoginPostureDatabase = {
  execute: <TRow extends Record<string, unknown>>(
    query: SQLWrapper | string,
  ) => PromiseLike<readonly TRow[]>;
};

/** Inspect the authenticated login, independently of transaction-local role changes. */
export const readDatabaseLoginPosture = async (
  database: DatabaseLoginPostureDatabase,
  expectedLogin?: string,
): Promise<DatabaseLoginPosture | undefined> => {
  // Check all memberships, including roles available only through SET ROLE.
  const runtimeChecks =
    expectedLogin === undefined
      ? sql``
      : sql`
    , NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_database db
      WHERE db.datname = current_database()
        AND pg_catalog.pg_has_role(login.oid, db.datdba, 'MEMBER')
    )
    AND NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_namespace ns
      WHERE ns.nspname IN ('public', 'drizzle')
        AND pg_catalog.pg_has_role(login.oid, ns.nspowner, 'MEMBER')
    )
    AND NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_roles candidate
      WHERE pg_catalog.pg_has_role(login.oid, candidate.oid, 'MEMBER')
        AND (candidate.rolsuper OR candidate.rolbypassrls OR candidate.rolcreaterole
          OR candidate.rolcreatedb OR candidate.rolreplication
          OR pg_catalog.has_database_privilege(candidate.oid, current_database(), 'CREATE'))
    )
    AND NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_roles candidate
      CROSS JOIN pg_catalog.pg_namespace ns
      WHERE ns.nspname IN ('public', 'drizzle')
        AND pg_catalog.pg_has_role(login.oid, candidate.oid, 'MEMBER')
        AND pg_catalog.has_schema_privilege(candidate.oid, ns.oid, 'CREATE')
    )
    AND NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_class relation
      JOIN pg_catalog.pg_namespace ns ON ns.oid = relation.relnamespace
      WHERE ns.nspname IN ('public', 'drizzle')
        AND pg_catalog.pg_has_role(login.oid, relation.relowner, 'MEMBER')
    )
    AND NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc routine
      JOIN pg_catalog.pg_namespace ns ON ns.oid = routine.pronamespace
      WHERE ns.nspname IN ('public', 'drizzle')
        AND pg_catalog.pg_has_role(login.oid, routine.proowner, 'MEMBER')
    ) AS "runtimePrivilegesOk"
  `;
  const rows = await database.execute<DatabaseLoginPosture>(sql`
    SELECT login.rolname AS "loginName",
      login.rolbypassrls AS "bypassesRls",
      login.rolsuper AS "isSuperuser",
      (SELECT count(*)::int FROM pg_catalog.pg_class relation
        WHERE relation.relowner = login.oid
          AND relation.relkind IN ('r', 'p')
          AND relation.relrowsecurity) AS "ownedPolicyTables"
    ${runtimeChecks}
    FROM pg_catalog.pg_roles login
    WHERE login.rolname = SESSION_USER
  `);
  return rows.at(0);
};

/** Owner-connection hosts call this before accepting work. */
export const assertDatabaseLoginPosture = async (
  database: DatabaseLoginPostureDatabase,
  login?: string,
): Promise<void> => {
  const { logger } = await import("@/api/lib/observability/logger");
  const { envBase } = await import("@/api/env-base");
  const expectedLogin = login ?? envBase.DATABASE_RUNTIME_LOGIN;
  const posture = await readDatabaseLoginPosture(database, expectedLogin);
  if (posture !== undefined) {
    const notes = databaseLoginPostureNotes(posture);
    if (notes.length > 0) {
      const attributes = { login: posture.loginName, notes: notes.join("; ") };
      if (posture.isSuperuser || posture.bypassesRls) {
        logger.warn("startup.database_login_posture", attributes);
      } else {
        logger.info("startup.database_login_posture", attributes);
      }
    }
  }
  const outcome = databaseLoginPostureResult({
    posture,
    expectedLogin,
    runtimeMode: runtimeMode(),
    unsafeLocalDevOptIn: envBase.STELLA_ALLOW_PRIVILEGED_DB_LOGIN_FOR_LOCAL_DEV,
  });
  if (outcome.isErr()) {
    const { observeFailure } =
      await import("@/api/lib/observability/observe-failure");
    observeFailure(outcome.error, { sink: DATABASE_LOGIN_REFUSED_SINK });
    throw outcome.error;
  }
};
