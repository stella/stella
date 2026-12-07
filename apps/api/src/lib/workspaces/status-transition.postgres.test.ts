import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import { WORKSPACE_STATUS } from "@stll/api-contract/workspace-status";
import type { WorkspaceStatus } from "@stll/api-contract/workspace-status";
import { createTestClock } from "@stll/test-kit";

import { organization } from "@/api/db/auth-schema";
import { workspaces } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  archiveMatter,
  lockMatterForArchive,
  lockMattersForSealing,
  sealMattersForDeletion,
} from "@/api/lib/workspaces/status-transition";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { withInterleaving } from "@/api/tests/helpers/transaction-interleaving";

const databaseUrl = process.env["DATABASE_URL"];
const enabled = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";
const clock = createTestClock();

type ClosingMove = {
  name: string;
  from: WorkspaceStatus;
  to: WorkspaceStatus;
  move: (args: {
    tx: Transaction;
    organizationId: SafeId<"organization">;
    workspaceId: SafeId<"workspace">;
  }) => Promise<unknown>;
};

// Every move that closes a matter to writers, as its callers make it.
const CLOSING_MOVES: readonly ClosingMove[] = [
  {
    name: "archiving",
    from: WORKSPACE_STATUS.active,
    to: WORKSPACE_STATUS.archived,
    move: async ({ tx, organizationId, workspaceId }) =>
      await archiveMatter({
        lock: (await lockMatterForArchive({ tx, organizationId, workspaceId }))
          .lock,
        recordTransitionAuditEvent: () => undefined,
      }),
  },
  {
    name: "deleting one matter",
    from: WORKSPACE_STATUS.active,
    to: WORKSPACE_STATUS.deleting,
    move: async ({ tx, organizationId, workspaceId }) =>
      await sealMattersForDeletion({
        lock: await lockMattersForSealing({
          tx,
          organizationId,
          workspaceIds: [workspaceId],
        }),
        from: [WORKSPACE_STATUS.active],
      }),
  },
  {
    name: "deleting the organization's archived matter",
    from: WORKSPACE_STATUS.archived,
    to: WORKSPACE_STATUS.deleting,
    move: async ({ tx, organizationId, workspaceId }) =>
      await sealMattersForDeletion({
        lock: await lockMattersForSealing({
          tx,
          organizationId,
          workspaceIds: [workspaceId],
        }),
        from: [
          WORKSPACE_STATUS.active,
          WORKSPACE_STATUS.archived,
          WORKSPACE_STATUS.deleting,
        ],
      }),
  },
];

if (!databaseUrl || !enabled) {
  describe.skip("matter status transitions (postgres)", () => {
    test("requires STELLA_RUN_POSTGRES_TESTS=true and DATABASE_URL", () => {});
  });
} else {
  describe("matter status transitions (postgres)", () => {
    for (const { name, from, to, move } of CLOSING_MOVES) {
      test(`${name} waits out a writer holding the matter row`, async () => {
        await withGatedTestClients(databaseUrl, async ({ openClient }) => {
          const { db } = openClient();
          const organizationId = mintAuthProviderId<"organization">();
          const workspaceId = createSafeId<"workspace">();
          try {
            await db.insert(organization).values({
              id: organizationId,
              name: "Matter status fixture",
              slug: `matter-status-${organizationId}`,
              createdAt: new Date(clock.now()),
            });
            await db.insert(workspaces).values({
              id: workspaceId,
              organizationId,
              name: "Matter status fixture",
              reference: workspaceId,
              status: from,
            });
            await withInterleaving({
              databaseUrl,
              schedules: [["a.write", "b.move", "a.commit", "b.commit"]],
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
                      ).toEqual([{ status: from }]);
                    },
                  },
                ],
              },
              b: {
                steps: [
                  {
                    name: "move",
                    run: async (tx) => {
                      await move({ tx, organizationId, workspaceId });
                    },
                  },
                ],
              },
              reset: async () => {
                await db
                  .update(workspaces)
                  .set({ status: from })
                  .where(eq(workspaces.id, workspaceId));
              },
              readState: async () =>
                await db
                  .select({ status: workspaces.status })
                  .from(workspaces)
                  .where(eq(workspaces.id, workspaceId)),
              invariant: ({ blocked, outcomes, state }) => {
                expect(blocked).toEqual(["b.move"]);
                expect(outcomes.a).toEqual({ status: "committed" });
                expect(outcomes.b).toEqual({ status: "committed" });
                expect(state).toEqual([{ status: to }]);
              },
            });
          } finally {
            await deleteOrganizationsForTest(db, [organizationId]);
          }
        });
      });
    }
  });
}
