import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { eq, inArray } from "drizzle-orm";

import { rejectionOf } from "@stll/property-testing/rejection";
import { createTestClock } from "@stll/test-kit";

import { member, organization, user } from "@/api/db/auth-schema";
import {
  entities,
  taskAssignees,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import { reassignActiveTaskAssignmentsAndDropMemberships } from "@/api/lib/account-deletion-steps";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { TASK_ASSIGNEE_ROLE } from "@/api/lib/entity-constants";
import {
  ASSIGNEE_WITHOUT_ACCESS_MESSAGE,
  lockAssignablePeople,
  writeTaskAssignments,
} from "@/api/lib/tasks/assignment-membership";
import {
  oweTaskAssigned,
  taskAssignedNotifications,
} from "@/api/lib/tasks/assignment-notifications";
import { recordNewOrganizationAccessState } from "@/api/lib/usage/organization-access-state";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { testTransaction } from "@/api/tests/helpers/test-transaction";

// timeout: each test opens gated clients on a shared database and seeds an organization first.
setDefaultTimeout(60_000);
const clock = createTestClock();
const databaseUrl = process.env["DATABASE_URL"];
const runPostgresTests = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

if (!databaseUrl || !runPostgresTests) {
  describe.skip("whom a task can go to (postgres)", () => {
    test("requires STELLA_RUN_POSTGRES_TESTS=true and DATABASE_URL", () => {
      expect(runPostgresTests).toBe(true);
    });
  });
} else {
  test("a task goes to whoever can open the matter, and is news to them only while they can", async () => {
    await withGatedTestClients(databaseUrl, async ({ openClient }) => {
      const { db } = openClient();
      const { db: otherDb } = openClient();
      const organizationId = mintAuthProviderId<"organization">();
      const workspaceId = createSafeId<"workspace">();
      const taskId = createSafeId<"entity">();
      const people = {
        onTeam: mintAuthProviderId<"user">(),
        admin: mintAuthProviderId<"user">(),
        colleague: mintAuthProviderId<"user">(),
        external: mintAuthProviderId<"user">(),
        stranger: mintAuthProviderId<"user">(),
      };
      const everyone = Object.values(people);
      await db.insert(user).values(
        everyone.map((id) => ({
          id,
          name: "Assignment person",
          email: `${id}@example.test`,
        })),
      );
      const assignable = async () =>
        new Set(
          await db.transaction(
            async (tx) =>
              await lockAssignablePeople({
                tx: testTransaction(tx),
                workspaceId,
                userIds: everyone,
              }),
          ),
        );
      const setVisibility = async (
        visibility: "assigned_only" | "admins_and_assigned" | "all_members",
      ) =>
        await db
          .update(workspaces)
          .set({ visibility })
          .where(eq(workspaces.id, workspaceId));
      try {
        await db.insert(organization).values({
          id: organizationId,
          name: "Assignment organization",
          slug: organizationId,
          createdAt: new Date(clock.now()),
        });
        await recordNewOrganizationAccessState(db, {
          organizationId,
          now: new Date(clock.now()),
        });
        const roles: [SafeId<"user">, string][] = [
          [people.onTeam, "member"],
          [people.admin, "admin"],
          [people.colleague, "member"],
          [people.external, "external"],
        ];
        await db.insert(member).values(
          roles.map(([userId, role]) => ({
            id: Bun.randomUUIDv7(),
            organizationId,
            userId,
            role,
            createdAt: new Date(clock.now()),
          })),
        );
        await db.insert(workspaces).values({
          id: workspaceId,
          organizationId,
          name: "Assignment matter",
          reference: workspaceId,
          visibility: "all_members",
        });
        await db
          .insert(workspaceMembers)
          .values({ workspaceId, userId: people.onTeam });
        // Only a matter with someone on its team can close to everyone else.
        await setVisibility("assigned_only");
        await db.insert(entities).values({
          id: taskId,
          workspaceId,
          kind: "task",
          name: "Review the lease",
        });

        expect(await assignable()).toEqual(new Set([people.onTeam]));
        await setVisibility("admins_and_assigned");
        expect(await assignable()).toEqual(
          new Set([people.onTeam, people.admin]),
        );
        await setVisibility("all_members");
        expect(await assignable()).toEqual(
          new Set([people.onTeam, people.admin, people.colleague]),
        );

        const owed = await db.transaction(async (raw) => {
          const tx = testTransaction(raw);
          const written = await writeTaskAssignments({
            tx,
            assignable: await lockAssignablePeople({
              tx,
              workspaceId,
              userIds: [people.colleague],
            }),
            assignments: [
              {
                entityId: taskId,
                userId: people.colleague,
                role: TASK_ASSIGNEE_ROLE.ASSIGNEE,
              },
            ],
          });
          return await oweTaskAssigned(tx, {
            actorUserId: people.onTeam,
            workspaceId,
            written,
          });
        });
        if (owed === null) {
          return expect.unreachable("the assignment owes its news");
        }
        const told = async () =>
          await db.transaction(async (tx) =>
            (await taskAssignedNotifications(testTransaction(tx), owed)).map(
              ({ userId }) => userId,
            ),
          );
        expect(await told()).toEqual([people.colleague]);

        // The matter closes to the firm: the task stays theirs, unannounced.
        await setVisibility("assigned_only");
        expect(await told()).toEqual([]);
        expect(
          await db
            .select({ userId: taskAssignees.userId })
            .from(taskAssignees)
            .where(eq(taskAssignees.entityId, taskId)),
        ).toEqual([{ userId: people.colleague }]);

        // Someone deleting their account hands the task over by the same rule.
        await setVisibility("all_members");
        const handOver = async (reassignedUserId: SafeId<"user">) =>
          await db.transaction(
            async (tx) =>
              await reassignActiveTaskAssignmentsAndDropMemberships({
                tx: testTransaction(tx),
                currentUserId: people.colleague,
                deletionRequestId: createSafeId<"accountDeletionRequest">(),
                reassignments: [{ entityId: taskId, reassignedUserId }],
              }),
          );
        const refusal = await rejectionOf(handOver(people.external));
        expect(refusal).toMatchObject({
          message: ASSIGNEE_WITHOUT_ACCESS_MESSAGE,
        });

        // A membership being changed elsewhere refuses the hand-over at once.
        await otherDb.transaction(async (other) => {
          await other
            .select({ id: member.id })
            .from(member)
            .where(eq(member.userId, people.admin))
            .for("update");
          expect(await rejectionOf(handOver(people.admin))).toMatchObject({
            status: 409,
            retryable: true,
          });
        });

        expect(await handOver(people.admin)).toBe(1);
        expect(
          await db
            .select({ userId: taskAssignees.userId })
            .from(taskAssignees)
            .where(eq(taskAssignees.entityId, taskId)),
        ).toEqual([{ userId: people.admin }]);
      } finally {
        await deleteOrganizationsForTest(db, [organizationId]);
        await db.delete(user).where(inArray(user.id, everyone));
      }
      return undefined;
    });
  });
}
