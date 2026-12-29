import {
  afterAll,
  afterEach,
  beforeAll,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { eq } from "drizzle-orm";

import { MATTER_VISIBILITIES } from "@stll/api-contract/matter-visibility";
import { WORKSPACE_STATUS } from "@stll/api-contract/workspace-status";
import { ORGANIZATION_ROLE_NAMES } from "@stll/auth-model";

import { member, user } from "@/api/db/auth-schema";
import {
  chatThreads,
  chatThreadShares,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import { createMembershipSafeDb, markRlsDatabase } from "@/api/db/scoped";
import { resolveMemberAuthorization } from "@/api/lib/auth";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { readChatSenderAccess } from "@/api/lib/chat/chat-sender-access";
import type { MemberRole } from "@/api/lib/member-roles";
import { executeRowsDatabase } from "@/api/tests/helpers/pglite-rows-scoped-db";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

// timeout: every combination of a member's standing on a migrated embedded PostgreSQL.
setDefaultTimeout(60_000);

let testDb: TestDatabase;
let ids: TestIds;
let assignment: SafeId<"workspaceMember">;
const threadId = createSafeId<"chatThread">();

beforeAll(async () => {
  const fixture = await getRlsFixture();
  testDb = fixture.testDb;
  ids = fixture.ids;
  assignment = createSafeId<"workspaceMember">();
  // Somebody else's chat of the matter, which A2 may write in.
  await testDb.insert(chatThreads).values({
    id: threadId,
    organizationId: ids.orgA,
    title: "Shared",
    userId: ids.userA1,
    workspaceId: ids.wsA1,
  });
  await testDb.insert(chatThreadShares).values({
    invitedByUserId: ids.userA1,
    organizationId: ids.orgA,
    role: "cowork",
    targetKind: "member",
    threadId,
    userId: ids.userA2,
  });
});

afterEach(async () => {
  await testDb
    .delete(workspaceMembers)
    .where(eq(workspaceMembers.id, assignment));
  await testDb
    .update(member)
    .set({ role: "member" })
    .where(eq(member.id, ids.memberA2org));
  await testDb
    .update(user)
    .set({ accessPauseId: null })
    .where(eq(user.id, ids.userA2));
  await testDb
    .update(workspaces)
    .set({ status: WORKSPACE_STATUS.active, visibility: null })
    .where(eq(workspaces.id, ids.wsA1));
});

afterAll(async () => {
  await testDb.delete(chatThreads).where(eq(chatThreads.id, threadId));
  await releaseRlsFixture();
});

type Standing = {
  account: "open" | "paused";
  assigned: "assigned" | "not-assigned";
  role: MemberRole;
  status: "active" | "archived";
  visibility: (typeof MATTER_VISIBILITIES)[number] | null;
};

const STANDINGS: Standing[] = ORGANIZATION_ROLE_NAMES.flatMap((role) =>
  [...MATTER_VISIBILITIES, null].flatMap((visibility) =>
    (["assigned", "not-assigned"] as const).flatMap((assigned) =>
      (["active", "archived"] as const).flatMap((status) =>
        (["open", "paused"] as const).map((account) => ({
          account,
          assigned,
          role,
          status,
          visibility,
        })),
      ),
    ),
  ),
);

const give = async (standing: Standing) => {
  await testDb
    .update(member)
    .set({ role: standing.role })
    .where(eq(member.id, ids.memberA2org));
  await testDb
    .update(user)
    .set({ accessPauseId: standing.account === "paused" ? "pause" : null })
    .where(eq(user.id, ids.userA2));
  await testDb
    .update(workspaces)
    .set({ status: standing.status, visibility: standing.visibility })
    .where(eq(workspaces.id, ids.wsA1));
  await testDb
    .delete(workspaceMembers)
    .where(eq(workspaceMembers.id, assignment));
  if (standing.assigned === "assigned") {
    await testDb.insert(workspaceMembers).values({
      id: assignment,
      userId: ids.userA2,
      workspaceId: ids.wsA1,
    });
  }
};

test("a turn that may start keeps its sender's access while nothing changes", async () => {
  const who = { organizationId: ids.orgA, userId: ids.userA2 };
  const safeDb = createMembershipSafeDb(
    markRlsDatabase(executeRowsDatabase(testDb)),
    { ...who, serverValidatedWorkspaceIds: [] },
  );
  const startingRoles = new Set<string>();
  let sharedChatsOpened = 0;
  for (const standing of STANDINGS) {
    await give(standing);
    // The lookup a request's membership and matter access come from.
    const authorization = await resolveMemberAuthorization(
      {
        ...who,
        authentication: { kind: "credential" },
        workspaceId: ids.wsA1,
      },
      testDb,
    );
    const startsIn = {
      global: authorization !== null,
      matter: authorization !== null && authorization.workspace !== null,
    };
    const sharedChat = await safeDb(
      async (tx) =>
        await tx
          .select({ id: chatThreads.id })
          .from(chatThreads)
          .where(eq(chatThreads.id, threadId)),
    );
    const lookup = {
      safeDb,
      sender: { organizationId: ids.orgA, role: standing.role },
      userId: ids.userA2,
    };
    const inGlobal = await readChatSenderAccess({
      ...lookup,
      workspaceId: null,
    });
    const inMatter = await readChatSenderAccess({
      ...lookup,
      workspaceId: ids.wsA1,
    });

    expect({
      global: inGlobal.unwrapOr("unread"),
      matter: inMatter.unwrapOr("unread"),
      standing,
    }).toEqual({
      global: startsIn.global ? "kept" : "ended",
      matter: startsIn.matter ? "kept" : "ended",
      standing,
    });
    // A share opens a matter's chat only to who reaches the matter.
    const opensSharedChat = sharedChat.unwrapOr([]).length > 0;
    if (opensSharedChat && startsIn.global) {
      expect({ matter: startsIn.matter, standing }).toEqual({
        matter: true,
        standing,
      });
      sharedChatsOpened += 1;
    }
    if (startsIn.matter) {
      startingRoles.add(standing.role);
    }
  }
  expect([...startingRoles].toSorted()).toEqual(
    [...ORGANIZATION_ROLE_NAMES].toSorted(),
  );
  expect(sharedChatsOpened).toBeGreaterThan(0);
});
