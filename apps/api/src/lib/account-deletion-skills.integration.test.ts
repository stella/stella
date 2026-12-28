import { afterAll, beforeAll, expect, test } from "bun:test";
import { arrayOverlaps, eq, inArray } from "drizzle-orm";

import { createTestClock } from "@stll/test-kit";

import { member, user } from "@/api/db/auth-schema";
import {
  agentSkillDraftFiles,
  agentSkillDrafts,
  agentSkillOriginalCleanupRequests,
  agentSkillResources,
  agentSkills,
  workspaceMembers,
} from "@/api/db/schema";
import { resolveSkillBindingScope } from "@/api/lib/agent-skills/binding";
import { readAvailableChatSkillResource } from "@/api/lib/agent-skills/skills";
import { createSafeId } from "@/api/lib/branded-types";
import { createConfirmationOtp } from "@/api/lib/confirmation-otp";
import { verifyAndDeleteUser } from "@/api/lib/delete-account";
import {
  insertTestSkill,
  latestTestSkillRevisionId,
} from "@/api/tests/helpers/agent-skill-db";
import {
  memberSafeDb,
  memberScopedDb,
} from "@/api/tests/helpers/application-role-db";
import {
  mintAuthProviderId,
  mintAuthProviderIdValue,
} from "@/api/tests/helpers/auth-provider-id";
import {
  connectOwner,
  disconnectOwner,
  ownerDatabaseOf,
} from "@/api/tests/helpers/owner-connection";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";

let fixture: Awaited<ReturnType<typeof getRlsFixture>>;
// timeout: the first integration test migrates the PGlite schema.
beforeAll(async () => {
  fixture = await getRlsFixture();
}, 120_000);
afterAll(async () => await releaseRlsFixture());

test("account cleanup keeps a team skill in its matter and queues only private originals", async () => {
  const { testDb: db, ids } = fixture;
  const { orgA: organizationId, wsA1: workspaceId } = ids;
  const userId = mintAuthProviderId<"user">();
  const email = `${userId.toLowerCase()}@offboarding.test`;
  await db
    .insert(user)
    .values({ id: userId, email, emailVerified: true, name: "Departing" });
  await db.insert(member).values({
    id: mintAuthProviderIdValue(),
    organizationId,
    userId,
    role: "member",
    createdAt: new Date(createTestClock().now()),
  });
  await db
    .insert(workspaceMembers)
    .values({ id: createSafeId<"workspaceMember">(), workspaceId, userId });
  const slug = `matter-${Bun.randomUUIDv7()}`;
  const team = await insertTestSkill(db, {
    organizationId,
    userId,
    scope: "team",
    slug,
    binding: { boundWorkspaceId: workspaceId, boundClientId: null },
  });
  const personal = await insertTestSkill(db, { organizationId, userId });
  const revision = await latestTestSkillRevisionId(db, team);
  const path = "references/terms.pdf";
  const key = (id: typeof team) => `skills/${id}/terms`;
  const draftKey = (id: typeof team) => `skills/${id}/draft`;
  const originals = [team, personal].map((skillId) => ({
    organizationId,
    skillId,
    originalMediaType: "application/pdf",
    originalSha256: "a".repeat(64),
    originalSizeBytes: 10,
  }));
  await db.insert(agentSkillResources).values(
    originals.map((file) => ({
      ...file,
      path,
      content: "Terms",
      sizeBytes: 5,
      originalS3Key: key(file.skillId),
    })),
  );
  await db.insert(agentSkillDrafts).values(
    [team, personal].map((skillId) => ({
      organizationId,
      skillId,
      fields: { description: "New terms" },
    })),
  );
  await db.insert(agentSkillDraftFiles).values(
    originals.map((file) => ({
      ...file,
      path: "references/draft.pdf",
      content: "Draft",
      sizeBytes: 5,
      originalS3Key: draftKey(file.skillId),
    })),
  );
  const safeDb = memberSafeDb(db, {
    organizationId,
    userId: ids.userA1,
    workspaceIds: [workspaceId],
  });
  const bindingScope = (
    await resolveSkillBindingScope({
      homeWorkspaceId: workspaceId,
      otherWorkspaceIds: [],
      safeDb,
    })
  ).unwrap();
  const read = async () =>
    (
      await readAvailableChatSkillResource({
        safeDb,
        bindingScope,
        organizationId,
        userId: ids.userA1,
        skillName: slug,
        path,
      })
    ).unwrap();
  const before = await read();
  expect(before).toMatchObject({
    status: "found",
    content: "Terms",
    skill: { id: team },
  });
  connectOwner(ownerDatabaseOf(db));
  try {
    const code = await createConfirmationOtp({
      purpose: "delete-account",
      email,
    });
    (await verifyAndDeleteUser(userId, email, code.unwrap())).unwrap();
  } finally {
    disconnectOwner();
  }
  expect(
    await db
      .select({ id: agentSkills.id, author: agentSkills.userId })
      .from(agentSkills)
      .where(inArray(agentSkills.id, [personal, team])),
  ).toEqual([{ id: team, author: userId }]);
  expect(
    await db
      .select({ deletedAt: user.deletedAt })
      .from(user)
      .where(eq(user.id, userId)),
  ).toEqual([{ deletedAt: expect.any(Date) }]);
  expect(await read()).toEqual(before);
  expect(await latestTestSkillRevisionId(db, team)).toBe(revision);
  const cleanup = await db
    .select({ keys: agentSkillOriginalCleanupRequests.s3Keys })
    .from(agentSkillOriginalCleanupRequests)
    .where(
      arrayOverlaps(agentSkillOriginalCleanupRequests.s3Keys, [
        key(personal),
        key(team),
        draftKey(personal),
        draftKey(team),
      ]),
    );
  expect(cleanup.flatMap((row) => row.keys).toSorted()).toEqual([
    draftKey(personal),
    key(personal),
  ]);
  const manage = memberScopedDb(db, {
    organizationId,
    userId: ids.userAdmin,
    workspaceIds: [workspaceId],
  });
  expect(
    await manage(
      async (tx) =>
        await tx
          .update(agentSkills)
          .set({ description: "Updated terms" })
          .where(eq(agentSkills.id, team))
          .returning({ id: agentSkills.id }),
    ),
  ).toEqual([{ id: team }]);
});
