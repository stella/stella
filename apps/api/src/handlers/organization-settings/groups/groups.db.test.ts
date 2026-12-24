import { panic } from "better-result";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import "@/api/tests/setup-env";
import { RESOURCE_TYPE, SKILL_ACCESS_RESOURCE_TYPES } from "@stll/api-contract";
import { ORGANIZATION_GROUP_ERROR } from "@stll/api-contract/organization-groups";

import { member } from "@/api/db/auth-schema";
import {
  auditLogs,
  organizationGroupMembers,
  organizationGroups,
} from "@/api/db/schema";
import { createSafeDb, createScopedDb } from "@/api/db/scoped";
import { isHttpStatusResponse } from "@/api/http/status";
import { createBackgroundAuditRecorder } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import {
  hasMemberPermission,
  sessionMemberRole,
} from "@/api/lib/permission-authorization";
import { getPgErrorCode, PG_ERROR } from "@/api/lib/pg-error";
import {
  createTestHandlerContext,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import setSkillAccess from "../../skills/access/update";
import createGroup from "./create";
import deleteGroup from "./delete";
import listGroups from "./list";
import addMember from "./members/add";
import removeMember from "./members/remove";
import updateGroup from "./update";

let db: TestDatabase;
const ids = createTestIds();

// timeout: booting the full PGlite schema can exceed the default hook budget.
beforeAll(async () => {
  db = await getTestDb();
  await setupRlsTestData(db, ids);
  await db
    .update(member)
    .set({ role: "admin" })
    .where(eq(member.id, ids.memberB1org));
}, 60_000);

afterAll(releaseTestDb);

const ownerDb = () => createScopedDb(db, [], ids.orgA, ids.userAdmin);
const adminDb = () => createScopedDb(db, [], ids.orgB, ids.userB1);

beforeEach(async () => {
  for (const [scope, org] of [
    [ownerDb(), ids.orgA],
    [adminDb(), ids.orgB],
  ] as const) {
    await scope(
      async (tx) =>
        await tx
          .delete(organizationGroups)
          .where(eq(organizationGroups.organizationId, org)),
    );
  }
});

const context = (userId = ids.userAdmin) => ({
  audit: createBackgroundAuditRecorder({
    organizationId: ids.orgA,
    userId,
    workspaceId: null,
    execution: {
      performer: { type: "user", id: userId },
      trigger: { type: "system", source: "organization_groups_test" },
    },
  }),
  scopedDb: NO_DB,
  safeDb: createSafeDb(db, [], ids.orgA, userId),
  session: { activeOrganizationId: ids.orgA },
  user: { id: userId },
  memberRole: sessionMemberRole(userId === ids.userAdmin ? "owner" : "member"),
});

type GroupId = SafeId<"organizationGroup">;

const create = async (name: string) =>
  await createGroup.handler(
    createTestHandlerContext<Parameters<typeof createGroup.handler>[0]>({
      ...context(),
      body: v.parse(createGroup.config.body, { name }),
    }),
  );

const createId = async (name: string) => {
  const result = await create(name);
  if (isHttpStatusResponse(result)) {
    return panic(`Could not create group: ${result.code}`);
  }
  return result.id;
};

const list = async (cursor?: string) =>
  await listGroups.handler(
    createTestHandlerContext<Parameters<typeof listGroups.handler>[0]>({
      ...context(ids.userA1),
      query: v.parse(listGroups.config.query, { cursor }),
    }),
  );

const rename = async (groupId: GroupId, name: string) =>
  await updateGroup.handler(
    createTestHandlerContext<Parameters<typeof updateGroup.handler>[0]>({
      ...context(),
      params: v.parse(updateGroup.config.params, { groupId }),
      body: v.parse(updateGroup.config.body, { name }),
    }),
  );

const add = async (groupId: GroupId, userId: SafeId<"user">) =>
  await addMember.handler(
    createTestHandlerContext<Parameters<typeof addMember.handler>[0]>({
      ...context(),
      params: v.parse(addMember.config.params, { groupId, userId }),
    }),
  );

test("every organization role can list groups and only management can change them", () => {
  for (const role of [
    "owner",
    "admin",
    "member",
    "intern",
    "external",
  ] as const) {
    const principal = sessionMemberRole(role);
    expect(hasMemberPermission(principal, listGroups.config.permissions)).toBe(
      true,
    );
    for (const { config } of [
      createGroup,
      updateGroup,
      deleteGroup,
      addMember,
      removeMember,
    ]) {
      expect(hasMemberPermission(principal, config.permissions)).toBe(
        role === "owner" || role === "admin",
      );
    }
  }
});

test("group names are nonblank and the organization is taken from the session", () => {
  for (const { config } of [createGroup, updateGroup]) {
    expect(v.is(config.body, { name: "   " })).toBe(false);
    expect(
      v.is(config.body, { name: "Litigation", organizationId: ids.orgB }),
    ).toBe(false);
  }
});

test("a member sees each audited change to the group's name and roster", async () => {
  const audits = async () =>
    await db
      .select({ id: auditLogs.id })
      .from(auditLogs)
      .where(
        and(
          eq(auditLogs.organizationId, ids.orgA),
          eq(auditLogs.userId, ids.userAdmin),
        ),
      );
  const before = (await audits()).length;
  const groupId = await createId("Arbitration");
  expect(await rename(groupId, "Dispute resolution")).toMatchObject({
    success: true,
  });
  const params = { groupId, userId: ids.userA2 };
  expect(await add(groupId, ids.userA2)).toMatchObject({ success: true });
  expect(await add(groupId, ids.userA2)).toMatchObject({ success: true });
  const group = { id: groupId, name: "Dispute resolution", description: null };
  expect(await list()).toMatchObject({
    groups: [{ ...group, userIds: [ids.userA2] }],
  });
  expect(
    await removeMember.handler(
      createTestHandlerContext<Parameters<typeof removeMember.handler>[0]>({
        ...context(),
        params: v.parse(removeMember.config.params, params),
      }),
    ),
  ).toMatchObject({ success: true });
  expect(await list()).toMatchObject({ groups: [{ ...group, userIds: [] }] });
  expect(
    await deleteGroup.handler(
      createTestHandlerContext<Parameters<typeof deleteGroup.handler>[0]>({
        ...context(),
        params: v.parse(deleteGroup.config.params, { groupId }),
      }),
    ),
  ).toMatchObject({ success: true });
  expect(await list()).toMatchObject({ groups: [] });
  expect(await rename(groupId, "Litigation")).toMatchObject({ code: 404 });
  expect(await audits()).toHaveLength(before + 5);
});

test("create and rename enforce name uniqueness within the active organization", async () => {
  await createId("Corporate");
  expect(await create("  CORPORATE  ")).toMatchObject({
    code: 409,
    response: { code: ORGANIZATION_GROUP_ERROR.nameTaken },
  });
  const other = await createId("Contracts");
  expect(await rename(other, "corporate")).toMatchObject({
    code: 409,
    response: { code: ORGANIZATION_GROUP_ERROR.nameTaken },
  });
  expect(await add(other, ids.userB1)).toMatchObject({ code: 404 });
});

test("a member of two organizations sees only the active organization's groups and memberships", async () => {
  const groupId = await createId("Real estate");
  expect(await add(groupId, ids.userA1)).toMatchObject({ success: true });
  const foreign = await adminDb()(async (tx) => {
    const [group] = await tx
      .insert(organizationGroups)
      .values({
        organizationId: ids.orgB,
        name: "Real estate",
        nameKey: "real estate",
        createdBy: ids.userB1,
      })
      .returning();
    if (!group) {
      return panic("Expected a second organization group");
    }
    await tx.insert(organizationGroupMembers).values({
      organizationId: ids.orgB,
      groupId: group.id,
      userId: ids.userA1,
      addedBy: ids.userB1,
    });
    return group.id;
  });
  expect(await rename(foreign, "Leases")).toMatchObject({ code: 404 });
  const run = createSafeDb(db, [], ids.orgA, ids.userAdmin);
  for (const membership of [
    { groupId: foreign, userId: ids.userA2 },
    { groupId, userId: ids.userB1 },
  ]) {
    const result = await run(
      async (tx) =>
        await tx.insert(organizationGroupMembers).values({
          ...membership,
          organizationId: ids.orgA,
          addedBy: ids.userAdmin,
        }),
    );
    expect(result.isErr() && getPgErrorCode(result.error)).toBe(
      PG_ERROR.FOREIGN_KEY_VIOLATION,
    );
  }
  for (const [org, expected] of [
    [ids.orgA, groupId],
    [ids.orgB, foreign],
  ] as const) {
    await createScopedDb(
      db,
      [],
      org,
      ids.userA1,
    )(async (tx) => {
      expect(
        await tx.select({ id: organizationGroups.id }).from(organizationGroups),
      ).toEqual([{ id: expected }]);
      expect(
        await tx
          .select({ id: organizationGroupMembers.groupId })
          .from(organizationGroupMembers),
      ).toEqual([{ id: expected }]);
    });
  }
});

test("members can read but cannot change a group or its roster through the database", async () => {
  const groupId = await createId("Tax");
  expect(await add(groupId, ids.userA2)).toMatchObject({ success: true });
  const run = createSafeDb(db, [], ids.orgA, ids.userA1);
  const groupInsert = await run(
    async (tx) =>
      await tx.insert(organizationGroups).values({
        organizationId: ids.orgA,
        name: "VAT",
        nameKey: "vat",
        createdBy: ids.userA1,
      }),
  );
  const rosterInsert = await run(
    async (tx) =>
      await tx.insert(organizationGroupMembers).values({
        organizationId: ids.orgA,
        groupId,
        userId: ids.userA1,
        addedBy: ids.userA1,
      }),
  );
  for (const result of [groupInsert, rosterInsert]) {
    expect(result.isErr() && getPgErrorCode(result.error)).toBe(
      PG_ERROR.INSUFFICIENT_PRIVILEGE,
    );
  }
  await createScopedDb(
    db,
    [],
    ids.orgA,
    ids.userA1,
  )(async (tx) => {
    expect(
      await tx
        .update(organizationGroups)
        .set({ name: "VAT", nameKey: "vat" })
        .where(eq(organizationGroups.id, groupId))
        .returning(),
    ).toEqual([]);
    expect(
      await tx
        .delete(organizationGroupMembers)
        .where(eq(organizationGroupMembers.groupId, groupId))
        .returning(),
    ).toEqual([]);
    expect(
      await tx
        .delete(organizationGroups)
        .where(eq(organizationGroups.id, groupId))
        .returning(),
    ).toEqual([]);
  });
  expect(await list()).toMatchObject({
    groups: [{ id: groupId, name: "Tax", userIds: [ids.userA2] }],
  });
});

test("leaving the organization removes all group memberships and keeps the groups", async () => {
  const groupIds = [await createId("Finance"), await createId("Banking")];
  for (const id of groupIds) {
    expect(await add(id, ids.userA2)).toMatchObject({ success: true });
  }
  const roster = async () =>
    await ownerDb()(
      async (tx) =>
        await tx
          .select()
          .from(organizationGroupMembers)
          .where(eq(organizationGroupMembers.userId, ids.userA2)),
    );
  expect(await roster()).toHaveLength(2);
  const removed = await db
    .delete(member)
    .where(eq(member.id, ids.memberA2org))
    .returning();
  try {
    expect(await roster()).toEqual([]);
    expect(
      await ownerDb()(async (tx) => await tx.select().from(organizationGroups)),
    ).toHaveLength(2);
    await createScopedDb(
      db,
      [],
      ids.orgA,
      ids.userA2,
    )(async (tx) => {
      expect(await tx.select().from(organizationGroups)).toEqual([]);
    });
  } finally {
    await db.insert(member).values(removed);
  }
});

test("group cursors round-trip at the page boundary and reject invalid keys", async () => {
  await ownerDb()(async (tx) => {
    await tx.insert(organizationGroups).values(
      Array.from({ length: 201 }, (_, index) => {
        const name = String(index).padStart(3, "0") + "\u0001".repeat(97);
        return {
          organizationId: ids.orgA,
          name,
          nameKey: name,
          createdBy: ids.userAdmin,
        };
      }),
    );
  });
  const first = await list();
  if (isHttpStatusResponse(first) || first.nextCursor === null) {
    panic("Expected another group page");
  }
  expect(first.groups).toHaveLength(200);
  const second = await list(first.nextCursor);
  if (isHttpStatusResponse(second)) {
    panic("The emitted cursor must continue the list");
  }
  expect(second.nextCursor).toBeNull();
  expect(second.groups).toHaveLength(1);
  expect(
    new Set([...first.groups, ...second.groups].map(({ id }) => id)).size,
  ).toBe(201);
  expect(await list("W10")).toMatchObject({
    code: 400,
    response: { code: ORGANIZATION_GROUP_ERROR.invalidCursor },
  });
});

test("whoever joins or leaves a group has their skills refreshed as by a grant", () => {
  expect(setSkillAccess.config.realtime).toEqual({
    scope: "organization",
    resourceTypes: SKILL_ACCESS_RESOURCE_TYPES,
  });
  for (const { config } of [addMember, removeMember, deleteGroup]) {
    expect(config.realtime).toEqual({
      scope: "organization",
      resourceTypes: [
        RESOURCE_TYPE.ORGANIZATION,
        ...SKILL_ACCESS_RESOURCE_TYPES,
      ],
    });
  }
});
