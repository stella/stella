import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import { safeDbFromScoped } from "@/api/db/safe-db";
import { bufferObjectCleanupIntents } from "@/api/db/schema";
import { createSafeDb, markRlsDatabase } from "@/api/db/scoped";
import { createSafeId } from "@/api/lib/branded-types";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";

import { openPublication } from "./publication";

const databaseUrl = process.env["DATABASE_URL"];
const runPostgresTests = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";
if (!databaseUrl || !runPostgresTests) {
  describe.skip("file publication and recovery", () => {
    test("requires the local Postgres test runner", () => {});
  });
} else {
  test.each(["abandon", "uncertain"] as const)(
    "recovery restarted during a final sweep after %s keeps its own quarantine",
    async (operation) => {
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const { db } = openClient();
        const organizationId = mintAuthProviderId<"organization">();
        const workspaceId = createSafeId<"workspace">();
        const userId = mintAuthProviderId<"user">();
        const writer = createSafeDb(
          markRlsDatabase(openClient().db),
          [workspaceId],
          organizationId,
          userId,
        );
        try {
          const run = await openPublication(
            writer,
            { workspaceId, organizationId },
            safeDbFromScoped(async (work) => await db.transaction(work)),
          );
          await run(operation);
          expect(await run("restart")).toEqual({
            owner: "recovering",
            deletes: 3,
            originalPresent: false,
            replacementPresent: false,
          });
          expect(await run("late")).toEqual({
            owner: "recovering",
            deletes: 3,
            originalPresent: true,
            replacementPresent: true,
          });
          const settled = {
            owner: "retired" as const,
            deletes: 4,
            originalPresent: false,
            replacementPresent: true,
          };
          expect(await run("sweep")).toEqual(settled);
          expect(await run("sweep")).toEqual(settled);
        } finally {
          await db
            .delete(bufferObjectCleanupIntents)
            .where(
              eq(bufferObjectCleanupIntents.organizationId, organizationId),
            );
        }
      });
    },
  );
}
