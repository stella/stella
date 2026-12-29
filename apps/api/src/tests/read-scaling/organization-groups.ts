import { panic } from "better-result";
import * as v from "valibot";

import { organizationGroupMembers, organizationGroups } from "@/api/db/schema";
import { createSafeDb, createScopedDb, markRlsDatabase } from "@/api/db/scoped";
import createGroup from "@/api/handlers/organization-settings/groups/create";
import deleteGroup from "@/api/handlers/organization-settings/groups/delete";
import listGroups from "@/api/handlers/organization-settings/groups/list";
import addMember from "@/api/handlers/organization-settings/groups/members/add";
import removeMember from "@/api/handlers/organization-settings/groups/members/remove";
import updateGroup from "@/api/handlers/organization-settings/groups/update";
import { isHttpStatusResponse } from "@/api/http/status";
import { createSafeId } from "@/api/lib/branded-types";
import { runWithMeasuredQueryCounter } from "@/api/lib/db-query-counter";
import { auditRecorderDouble } from "@/api/tests/helpers/audit-recorder-double";
import {
  createTestHandlerContext,
  NO_DB,
} from "@/api/tests/helpers/handler-context";

import type { seedMemberBillingScaling } from "./member-billing-access";

type OrganizationFixture = Awaited<ReturnType<typeof seedMemberBillingScaling>>;

/** One empty group and a growing set with one member each. */
export const seedGroupScaling = async (
  { db, organizationId, actorUserId }: OrganizationFixture,
  size: number,
) => {
  const database = markRlsDatabase(db);
  const scopedDb = createScopedDb(database, [], organizationId, actorUserId);
  const groups = Array.from({ length: size }, (_, index) => {
    const name = `Department ${String(index).padStart(3, "0")}`;
    return {
      id: createSafeId<"organizationGroup">(),
      name,
      nameKey: name.toLowerCase(),
      organizationId,
      createdBy: actorUserId,
    };
  });
  const [empty, populated, renamed, deleted] = groups;
  if (!empty || !populated || !renamed || !deleted) {
    return panic("Group scaling needs four independent write targets");
  }
  await scopedDb(async (tx) => {
    await tx.insert(organizationGroups).values(groups);
    await tx.insert(organizationGroupMembers).values(
      groups.slice(1).map(({ id }) => ({
        groupId: id,
        organizationId,
        userId: actorUserId,
        addedBy: actorUserId,
      })),
    );
  });
  return {
    size,
    scopedDb,
    add: { groupId: empty.id, userId: actorUserId },
    remove: { groupId: populated.id, userId: actorUserId },
    update: { groupId: renamed.id },
    delete: { groupId: deleted.id },
    context: {
      audit: auditRecorderDouble(),
      safeDb: createSafeDb(database, [], organizationId, actorUserId),
      scopedDb: NO_DB,
      user: { id: actorUserId },
      session: { activeOrganizationId: organizationId },
    },
  };
};

type Fixture = Awaited<ReturnType<typeof seedGroupScaling>>;

export const measureWrite = async (call: () => Promise<unknown>) =>
  await runWithMeasuredQueryCounter(async (counter) => {
    const response = await call();
    if (isHttpStatusResponse(response)) {
      return panic("Scaling requires a successful write");
    }
    return {
      statements: counter.count,
      transactionRoundTrips: counter.transactions,
      responseBytes: Buffer.byteLength(JSON.stringify(response)),
      rows: 1,
    };
  });

export const organizationGroupScalingScenarios = [
  {
    name: "list organization groups and their memberships",
    definition: listGroups,
    measure: async ({ context, size }: Fixture) =>
      await runWithMeasuredQueryCounter(async (counter) => {
        const response = await listGroups.handler(
          createTestHandlerContext<Parameters<typeof listGroups.handler>[0]>({
            ...context,
            query: v.parse(listGroups.config.query, {}),
          }),
        );
        if (
          isHttpStatusResponse(response) ||
          response.groups.length !== size ||
          response.groups.flatMap((group) => group.userIds).length !== size - 1
        ) {
          return panic("Group scaling requires the seeded roster");
        }
        return {
          statements: counter.count,
          transactionRoundTrips: counter.transactions,
          responseBytes: Buffer.byteLength(JSON.stringify(response)),
          rows: response.groups.length,
        };
      }),
  },
  {
    name: "create organization group",
    definition: createGroup,
    measure: async ({ context }: Fixture) =>
      await measureWrite(
        async () =>
          await createGroup.handler(
            createTestHandlerContext<Parameters<typeof createGroup.handler>[0]>(
              {
                ...context,
                body: v.parse(createGroup.config.body, { name: "Litigation" }),
              },
            ),
          ),
      ),
  },
  {
    name: "rename organization group",
    definition: updateGroup,
    measure: async ({ context, update }: Fixture) =>
      await measureWrite(
        async () =>
          await updateGroup.handler(
            createTestHandlerContext<Parameters<typeof updateGroup.handler>[0]>(
              {
                ...context,
                params: v.parse(updateGroup.config.params, update),
                body: v.parse(updateGroup.config.body, { name: "Corporate" }),
              },
            ),
          ),
      ),
  },
  {
    name: "add organization group member",
    definition: addMember,
    measure: async ({ context, add }: Fixture) =>
      await measureWrite(
        async () =>
          await addMember.handler(
            createTestHandlerContext<Parameters<typeof addMember.handler>[0]>({
              ...context,
              params: v.parse(addMember.config.params, add),
            }),
          ),
      ),
  },
  {
    name: "remove organization group member",
    definition: removeMember,
    measure: async ({ context, remove }: Fixture) =>
      await measureWrite(
        async () =>
          await removeMember.handler(
            createTestHandlerContext<
              Parameters<typeof removeMember.handler>[0]
            >({
              ...context,
              params: v.parse(removeMember.config.params, remove),
            }),
          ),
      ),
  },
  {
    name: "delete organization group",
    definition: deleteGroup,
    measure: async ({ context, delete: params }: Fixture) =>
      await measureWrite(
        async () =>
          await deleteGroup.handler(
            createTestHandlerContext<Parameters<typeof deleteGroup.handler>[0]>(
              {
                ...context,
                params: v.parse(deleteGroup.config.params, params),
              },
            ),
          ),
      ),
  },
];
