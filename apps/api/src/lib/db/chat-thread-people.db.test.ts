import { afterAll, beforeAll, expect, test } from "bun:test";
import { and, eq, inArray, sql } from "drizzle-orm";

import {
  CHAT_THREAD_PARTICIPANT_ROLE,
  CHAT_THREAD_PARTICIPANT_ROLES,
} from "@stll/api-contract/chat-thread-shares";
import type { ChatThreadParticipantRole } from "@stll/api-contract/chat-thread-shares";
import { WORKSPACE_STATUS } from "@stll/api-contract/workspace-status";
import type { OrganizationRoleName } from "@stll/auth-model";

import { member, organization, user } from "@/api/db/auth-schema";
import {
  chatThreads,
  chatThreadShares,
  ORGANIZATION_ACCESS_STATE,
  organizationAccessStates,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { readChatQueueAudienceOnTx } from "@/api/lib/db/chat-queue-system";
import {
  memberReadsChatThreadSql,
  readChatThreadPeopleOnTx,
  readChatThreadReadersOnTx,
} from "@/api/lib/db/chat-thread-people";
import { createRootMembershipScopedDb } from "@/api/lib/root-scoped-db";
import {
  mintAuthProviderId,
  mintAuthProviderIdValue,
} from "@/api/tests/helpers/auth-provider-id";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import {
  applicationRoleDatabase,
  testTransaction,
} from "@/api/tests/helpers/test-transaction";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

// Who reads a chat, asked about a named member, and who hears of its queue,
// against what each member's own row policy shows them, over every way a chat
// is shared and scoped.

const organizationId = mintAuthProviderId<"organization">();
const people = {
  owner: { id: mintAuthProviderId<"user">(), role: "member" },
  /** On the chat's matter and on the one being deleted. */
  colleague: { id: mintAuthProviderId<"user">(), role: "member" },
  /** On no matter, but named by the member shares. */
  bystander: { id: mintAuthProviderId<"user">(), role: "member" },
  /** An outside collaborator on the chat's matter. */
  external: { id: mintAuthProviderId<"user">(), role: "external" },
} satisfies Record<string, { id: SafeId<"user">; role: OrganizationRoleName }>;
const userIds = Object.values(people).map(({ id }) => id);
const createdAt = new Date("2026-11-02T08:30:00.000Z");
const matters = {
  home: createSafeId<"workspace">(),
  /** Only the owner is on it. */
  other: createSafeId<"workspace">(),
  deleting: createSafeId<"workspace">(),
};

let db: TestDatabase;

beforeAll(async () => {
  db = await getTestDb();
  await db.insert(organization).values({
    id: organizationId,
    name: "Dvořáková Kalina advokáti",
    slug: organizationId,
    createdAt,
  });
  await db.insert(organizationAccessStates).values({
    organizationId,
    state: ORGANIZATION_ACCESS_STATE.selfManagedKeys,
  });
  await db.insert(user).values(
    userIds.map((id) => ({
      id,
      name: "Olga Dvořáková",
      email: `${id}@kancelar-dvorakova.example`,
    })),
  );
  await db.insert(member).values(
    Object.values(people).map(({ id, role }) => ({
      id: mintAuthProviderIdValue(),
      organizationId,
      userId: id,
      role,
      createdAt,
    })),
  );
  await db.insert(workspaces).values(
    Object.entries(matters).map(([name, id]) => ({
      id,
      organizationId,
      name: "Novák v. Stavby Brno",
      reference: `SP-${id}`,
      status:
        name === "deleting"
          ? WORKSPACE_STATUS.deleting
          : WORKSPACE_STATUS.active,
    })),
  );
  const { bystander: _, ...assigned } = people;
  await db.insert(workspaceMembers).values([
    ...Object.values(assigned).flatMap(({ id }) => [
      { workspaceId: matters.home, userId: id },
      { workspaceId: matters.deleting, userId: id },
    ]),
    { workspaceId: matters.other, userId: people.owner.id },
  ]);
});

afterAll(async () => {
  await db
    .delete(chatThreads)
    .where(eq(chatThreads.organizationId, organizationId));
  await db
    .delete(workspaces)
    .where(inArray(workspaces.id, Object.values(matters)));
  await deleteOrganizationsForTest(db, [organizationId]);
  await db.delete(user).where(inArray(user.id, userIds));
  await releaseTestDb();
});

// A list may hold a null, which reaches nothing.
const DRAWS_ON = [[], ["home"], ["other"], ["deleting"], [null]] as const;
const matterList = (names: (typeof DRAWS_ON)[number]) => {
  const ids = names.map((name) => (name === null ? "NULL" : matters[name]));
  return sql`${`{${ids.join(",")}}`}::uuid[]`;
};
const SHARES = ["none", "member", "matter", "other-matter"] as const;
const CASES = ([null, "home", "deleting"] as const).flatMap((matter) =>
  DRAWS_ON.flatMap((data) =>
    DRAWS_ON.flatMap((pinned) =>
      SHARES.flatMap((shared) =>
        shared === "matter" && matter === null
          ? []
          : [{ data, matter, pinned, shared }],
      ),
    ),
  ),
);

const seedThread = async ({
  data,
  matter,
  pinned,
  shared,
}: (typeof CASES)[number]) => {
  const id = createSafeId<"chatThread">();
  const workspaceId = matter === null ? null : matters[matter];
  await db.insert(chatThreads).values({
    id,
    organizationId,
    userId: people.owner.id,
    workspaceId: shared === "other-matter" ? matters.other : workspaceId,
    dataWorkspaceIds: matterList(data),
    contextMatterIds: matterList(pinned),
    title: "Vady díla: promlčení",
  });
  const share = {
    threadId: id,
    organizationId,
    role: "view" as const,
    invitedByUserId: people.owner.id,
  };
  if (shared === "member") {
    await db.insert(chatThreadShares).values(
      [people.colleague, people.bystander].map((person) => ({
        ...share,
        targetKind: "member" as const,
        userId: person.id,
      })),
    );
  } else if (shared === "matter") {
    await db
      .insert(chatThreadShares)
      .values({ ...share, targetKind: "matter" as const, workspaceId });
  } else if (shared === "other-matter") {
    // One left from before the chat moved to where it is now.
    await db.insert(chatThreadShares).values({
      ...share,
      targetKind: "matter" as const,
      workspaceId: matters.other,
    });
    await db
      .update(chatThreads)
      .set({ workspaceId })
      .where(eq(chatThreads.id, id));
  }
  return id;
};

const audienceOf = async (
  threadId: SafeId<"chatThread">,
  roles: readonly ChatThreadParticipantRole[],
) => {
  const audience = await db.transaction(
    async (tx) =>
      await readChatQueueAudienceOnTx({
        organizationId,
        roles,
        threadIds: [threadId],
        tx: testTransaction(tx),
      }),
  );
  return audience.toSorted();
};

test("who reads a chat, asked about a member, is who their own row policy shows it", async () => {
  for (const given of CASES) {
    const threadId = await seedThread(given);
    const asked = await db
      .select({ userId: member.userId })
      .from(chatThreads)
      .innerJoin(member, eq(member.organizationId, organizationId))
      .where(
        and(
          eq(chatThreads.id, threadId),
          memberReadsChatThreadSql({ organizationId, userId: member.userId }),
        ),
      );
    const shown: SafeId<"user">[] = [];
    for (const userId of userIds) {
      const seen = await createRootMembershipScopedDb(
        { organizationId, userId },
        applicationRoleDatabase(db),
      )(
        async (tx) =>
          await tx
            .select({ id: chatThreads.id })
            .from(chatThreads)
            .where(eq(chatThreads.id, threadId))
            .limit(1),
      );
      if (seen.length > 0) {
        shown.push(userId);
      }
    }
    expect({
      ...given,
      readers: asked.map((row) => row.userId).toSorted(),
    }).toEqual({ ...given, readers: shown.toSorted() });
    expect({
      ...given,
      audience: await audienceOf(threadId, CHAT_THREAD_PARTICIPANT_ROLES),
    }).toEqual({ ...given, audience: shown.toSorted() });
    // A share of a role that does not read the queue adds nobody.
    expect({
      ...given,
      audience: await audienceOf(threadId, [
        CHAT_THREAD_PARTICIPANT_ROLE.cowork,
      ]),
    }).toEqual({
      ...given,
      audience: shown.filter((id) => id === people.owner.id),
    });
    // Told of a comment and offered to name: the same readers, but for those
    // whose role opens no chats.
    const opens = shown.filter((id) => id !== people.external.id).toSorted();
    const told = await db.transaction(
      async (tx) =>
        await readChatThreadReadersOnTx({
          organizationId,
          threadId,
          tx: testTransaction(tx),
        }),
    );
    expect({ ...given, told: told.toSorted() }).toEqual({
      ...given,
      told: opens,
    });
    const offered = await db.transaction(
      async (tx) =>
        await readChatThreadPeopleOnTx({
          organizationId,
          threadId,
          tx: testTransaction(tx),
          viewerId: people.owner.id,
        }),
    );
    expect(offered.map(({ userId }) => userId)).not.toContain(
      people.external.id,
    );
    expect(
      offered
        .flatMap(({ readsThread, userId }) => (readsThread ? [userId] : []))
        .toSorted(),
    ).toEqual(opens.includes(people.owner.id) ? opens : []);
  }
});
