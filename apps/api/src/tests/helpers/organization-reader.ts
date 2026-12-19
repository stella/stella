import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";

import { SETTING_ORGANIZATION_ID, stella } from "@/api/db/rls";
import type { SafeId } from "@/api/lib/branded-types";
import { executedRows } from "@/api/lib/db/executed-rows";
import type { TestDatabase } from "@/api/tests/security/test-utils";

type Reader =
  /** The scheduler, an account deletion, a teardown: no organization named. */
  | { type: "owner" }
  /** A member's request, in the organization it is signed in to. */
  | { type: "request"; organizationId: SafeId<"organization"> }
  /** The request role before any organization is known, as a token lookup. */
  | { type: "tenantless" };

/** The rows `query` returns to that reader. */
export const readAs = async (
  database: TestDatabase,
  reader: Reader,
  query: SQL,
): Promise<readonly unknown[]> =>
  await database.transaction(async (tx) => {
    if (reader.type !== "owner") {
      const organizationId =
        reader.type === "request" ? reader.organizationId : "";
      await tx.execute(
        sql`SELECT set_config('role', ${stella.name}, true), set_config(${SETTING_ORGANIZATION_ID}, ${organizationId}, true)`,
      );
    }
    return executedRows(await tx.execute(query));
  });
