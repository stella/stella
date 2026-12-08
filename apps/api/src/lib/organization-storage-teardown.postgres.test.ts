import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import { WORKSPACE_STATUS } from "@stll/api-contract/workspace-status";
import { createTestClock } from "@stll/test-kit";

import { organization } from "@/api/db/auth-schema";
import { workspaces } from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import { recordOrganizationStorageTeardown } from "@/api/lib/organization-storage-teardown";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { withInterleaving } from "@/api/tests/helpers/transaction-interleaving";

const databaseUrl = process.env["DATABASE_URL"];
const enabled = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";
const clock = createTestClock();

if (!databaseUrl || !enabled) {
  describe.skip("organization storage teardown locks (postgres)", () => {
    test("requires STELLA_RUN_POSTGRES_TESTS=true and DATABASE_URL", () => {});
  });
} else {
  describe("organization storage teardown locks (postgres)", () => {
    test("sealing the matters waits out a writer holding a matter row", async () => {
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const { db } = openClient();
        const organizationId = mintAuthProviderId<"organization">();
        const workspaceId = createSafeId<"workspace">();
        try {
          await db.insert(organization).values({
            id: organizationId,
            name: "Teardown lock fixture",
            slug: `teardown-lock-${organizationId}`,
            createdAt: new Date(clock.now()),
          });
          await db.insert(workspaces).values({
            id: workspaceId,
            organizationId,
            name: "Teardown lock fixture",
            reference: workspaceId,
          });
          await withInterleaving({
            databaseUrl,
            schedules: [["a.write", "b.teardown", "a.commit", "b.commit"]],
            a: {
              steps: [
                {
                  // The lock a writer holds on its matter: a status read
                  // under lock, or the foreign-key check of a row it inserts.
                  name: "write",
                  run: async (tx) => {
                    expect(
                      await tx
                        .select({ status: workspaces.status })
                        .from(workspaces)
                        .where(eq(workspaces.id, workspaceId))
                        .for("key share"),
                    ).toEqual([{ status: WORKSPACE_STATUS.active }]);
                  },
                },
              ],
            },
            b: {
              steps: [
                {
                  name: "teardown",
                  run: async (tx) => {
                    await recordOrganizationStorageTeardown({
                      organizationId,
                      tx,
                    });
                  },
                },
              ],
            },
            reset: async () => {
              await db
                .update(workspaces)
                .set({ status: WORKSPACE_STATUS.active })
                .where(eq(workspaces.id, workspaceId));
            },
            readState: async () =>
              await db
                .select({ status: workspaces.status })
                .from(workspaces)
                .where(eq(workspaces.id, workspaceId)),
            invariant: ({ blocked, outcomes, state }) => {
              expect(blocked).toEqual(["b.teardown"]);
              expect(outcomes.a).toEqual({ status: "committed" });
              expect(outcomes.b).toEqual({ status: "committed" });
              expect(state).toEqual([{ status: WORKSPACE_STATUS.deleting }]);
            },
          });
        } finally {
          await deleteOrganizationsForTest(db, [organizationId]);
        }
      });
    });
  });
}
