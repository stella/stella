import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import * as v from "valibot";

import { stella, stellaPublicLawReader } from "@/api/db/rls";
import { rootDb } from "@/api/db/root";
import { toSafeId } from "@/api/lib/branded-types";
import { executedRows } from "@/api/lib/db/executed-rows";
import { runWithPublicReadScope } from "@/api/lib/legal-search/public-read-timeout-context";
import { getPgErrorCode } from "@/api/lib/pg-error";
import {
  configureReadTransaction,
  PUBLIC_LAW_READER_ROLE_GUARD,
  publicLawReadDb,
  SHARED_PUBLIC_LAW_READ_GUARDS,
} from "@/api/lib/public-law-read-db";
import { withMcpPublicReadAdmission } from "@/api/lib/rate-limit/mcp-public-read-admission";
import { withGatedTestClients } from "@/api/tests/gated-test-database";

const sessionRows = (value: unknown) =>
  v.parse(
    v.tuple([v.object({ role: v.string(), pid: v.number() })]),
    executedRows(value),
  );

const enabled = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

describe.skipIf(!enabled)("public-law reader transaction role", () => {
  test.each(["read-committed", "repeatable-read"] as const)(
    "%s reads use the reader and restore the shared pool role",
    async (isolation) => {
      const before = sessionRows(
        await rootDb.execute(
          sql`SELECT current_user AS role, pg_backend_pid() AS pid`,
        ),
      );
      const during = await publicLawReadDb(
        async (tx) =>
          executedRows(
            await tx.execute(
              sql`SELECT current_user AS role, pg_backend_pid() AS pid`,
            ),
          ),
        { isolation },
      );
      const after = sessionRows(
        await rootDb.execute(
          sql`SELECT current_user AS role, pg_backend_pid() AS pid`,
        ),
      );
      expect(sessionRows(during).map(({ role }) => role)).toEqual([
        stellaPublicLawReader.name,
      ]);
      expect(after.map(({ role }) => role)).toEqual(
        before.map(({ role }) => role),
      );
    },
  );

  test.each(["read-committed", "repeatable-read"] as const)(
    "%s role setup does not leak into the next transaction on the same pooled backend",
    async (isolation) => {
      const url =
        process.env["DATABASE_URL"] ?? panic("PostgreSQL URL required");
      await withGatedTestClients(url, async ({ openClient }) => {
        const { db } = openClient({ max: 1 });
        const before = sessionRows(
          await db.execute(
            sql`SELECT current_user AS role, pg_backend_pid() AS pid`,
          ),
        );
        const during = await db.transaction(async (tx) => {
          await configureReadTransaction(
            tx,
            isolation,
            SHARED_PUBLIC_LAW_READ_GUARDS,
          );
          return sessionRows(
            await tx.execute(
              sql`SELECT current_user AS role, pg_backend_pid() AS pid`,
            ),
          );
        });
        const after = await db.transaction(async (tx) =>
          sessionRows(
            await tx.execute(
              sql`SELECT current_user AS role, pg_backend_pid() AS pid`,
            ),
          ),
        );
        expect(during).toEqual([
          { role: stellaPublicLawReader.name, pid: before[0].pid },
        ]);
        expect(after).toEqual(before);
      });
    },
  );

  test.each([
    {
      case: "a role that does not exist",
      role: "stella_public_law_reader_absent",
      sessionAs: null,
      // invalid_parameter_value
      sqlState: "22023",
    },
    {
      case: "a role the session is not a member of",
      role: stella.name,
      sessionAs: stellaPublicLawReader.name,
      // insufficient_privilege
      sqlState: "42501",
    },
  ])(
    "a guard statement naming $case fails the read before it runs",
    async ({ role, sessionAs, sqlState }) => {
      const url =
        process.env["DATABASE_URL"] ?? panic("PostgreSQL URL required");
      await withGatedTestClients(url, async ({ openClient }) => {
        const { db } = openClient({ max: 1 });
        const before = sessionRows(
          await db.execute(
            sql`SELECT current_user AS role, pg_backend_pid() AS pid`,
          ),
        );
        let readRan = false;
        const read = await db
          .transaction(async (tx) => {
            if (sessionAs !== null) {
              // The membership check is the session user's, so the session
              // becomes a login without the role for this transaction only.
              await tx.execute(
                sql`SET LOCAL SESSION AUTHORIZATION ${sql.identifier(sessionAs)}`,
              );
            }
            await configureReadTransaction(tx, "read-committed", [
              ["role", role],
              ...SHARED_PUBLIC_LAW_READ_GUARDS.filter(
                ([setting]) => setting !== PUBLIC_LAW_READER_ROLE_GUARD[0],
              ),
            ]);
            readRan = true;
          })
          .then(() => Result.ok(undefined))
          .catch((error: unknown) => Result.err(error));
        const after = sessionRows(
          await db.execute(
            sql`SELECT current_user AS role, pg_backend_pid() AS pid`,
          ),
        );
        if (Result.isOk(read)) {
          panic("The guard statement must refuse the role");
        }
        expect(getPgErrorCode(read.error)).toBe(sqlState);
        expect(readRan).toBe(false);
        expect(after).toEqual(before);
      });
    },
  );

  test("cancelled and denied admission never enter the reader transaction", async () => {
    let entered = 0;
    const read = async () =>
      await publicLawReadDb(async () => {
        entered += 1;
      });
    const controller = new AbortController();
    controller.abort(new DOMException("Read cancelled", "AbortError"));
    const cancelled = await runWithPublicReadScope(
      { budgetMs: 1000, signal: controller.signal },
      read,
    );
    expect(Result.isError(cancelled)).toBe(true);
    const denied = await withMcpPublicReadAdmission({
      caller: {
        organizationId: toSafeId<"organization">("reader_role_org"),
        userId: toSafeId<"user">("reader_role_user"),
        clientId: "reader_role_client",
      },
      limit: 1,
      redis: { send: async () => [0, 1000] },
      run: read,
    });
    if (Result.isOk(denied)) {
      panic("Admission must refuse the occupied slot");
    }
    expect(entered).toBe(0);
  });
});
