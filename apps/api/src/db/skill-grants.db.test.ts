import { Result } from "better-result";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import { skillTier } from "@/api/lib/agent-skills/skill-tier";
import { createSafeId } from "@/api/lib/branded-types";
import {
  authorizedMemberRole,
  sessionMemberRole,
} from "@/api/lib/permission-authorization";
import { getPgErrorCode, PG_ERROR } from "@/api/lib/pg-error";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import {
  getTestDb,
  releaseTestDb,
  type TestDatabase,
} from "@/api/tests/security/test-utils";

import { member } from "./auth-schema";
import {
  agentSkillGrants,
  agentSkills,
  organizationGroupMembers,
  organizationGroups,
  SKILL_TIERS,
} from "./schema";
import { createScopedDb } from "./scoped";

const ids = createTestIds();
const organizationId = ids.orgA;
const groupId = createSafeId<"organizationGroup">();
const row = (
  scope: "team" | "private",
  boundWorkspaceId: typeof ids.wsA1 | null,
  userId = ids.userA1,
) => ({
  id: createSafeId<"agentSkill">(),
  organizationId,
  userId,
  scope,
  boundWorkspaceId,
  boundClientId: null,
  origin: "authored" as const,
  slug: Bun.randomUUIDv7(),
  name: "Review",
  description: "Review terms",
  contentHash: "a".repeat(64),
  body: "Read the agreement.",
});
const team = row("team", null);
const matter = row("team", ids.wsA1);
const personal = row("private", null);
const departed = row("team", ids.wsA2, ids.userB1);
const skills = [team, matter, personal, departed];
let db: TestDatabase;
beforeAll(async () => {
  db = await getTestDb();
  await setupRlsTestData(db, ids);
  await db.insert(organizationGroups).values({
    id: groupId,
    organizationId,
    name: "Reviewers",
    nameKey: "reviewers",
  });
  await db
    .insert(organizationGroupMembers)
    .values({ organizationId, groupId, userId: ids.userA1 });
});

beforeEach(async () => {
  await db
    .update(member)
    .set({ role: "member" })
    .where(eq(member.id, ids.memberA1org));
  await clearGrants();
  await db
    .delete(agentSkills)
    .where(eq(agentSkills.organizationId, organizationId));
  await db.insert(agentSkills).values(skills);
});
afterAll(releaseTestDb);

const grants = async () =>
  await db
    .select()
    .from(agentSkillGrants)
    .where(eq(agentSkillGrants.organizationId, organizationId));
const clearGrants = async () => {
  await db
    .delete(agentSkillGrants)
    .where(eq(agentSkillGrants.organizationId, organizationId));
};
const targets = async () =>
  (await grants())
    .map((g) => [g.skillId, g.granteeType, g.granteeUserId, g.tier].join("/"))
    .toSorted();

test("every team insert seeds access atomically, including new writers and batched inserts", async () => {
  expect(await targets()).toEqual(
    [
      ...[team, matter, departed].map((s) =>
        [s.id, "organization", null, "view"].join("/"),
      ),
      [matter.id, "user", ids.userA1, "admin"].join("/"),
    ].toSorted(),
  );
  const added = row("team", ids.wsA1);
  await createScopedDb(
    db,
    [ids.wsA1],
    organizationId,
    ids.userA1,
  )(async (tx) => {
    await tx.insert(agentSkills).values(added);
    expect(
      await tx.$count(agentSkillGrants, eq(agentSkillGrants.skillId, added.id)),
    ).toBe(2);
    await tx.delete(agentSkills).where(eq(agentSkills.id, added.id));
  });
  expect(
    await db.$count(agentSkillGrants, eq(agentSkillGrants.skillId, added.id)),
  ).toBe(0);
});

test("only team skills retain grants when scope changes", async () => {
  await db
    .update(agentSkills)
    .set({ scope: "private" })
    .where(eq(agentSkills.id, matter.id));
  expect(
    await db.$count(agentSkillGrants, eq(agentSkillGrants.skillId, matter.id)),
  ).toBe(0);
  await db
    .update(agentSkills)
    .set({ scope: "team" })
    .where(eq(agentSkills.id, matter.id));
  expect(
    await db.$count(agentSkillGrants, eq(agentSkillGrants.skillId, matter.id)),
  ).toBe(2);
});

test("skill grants reject private skills, cross-organization targets and duplicate all-skill grants", async () => {
  const base = {
    organizationId,
    granteeType: "organization",
    tier: "view",
  } as const;
  const errorCode = async (value: typeof agentSkillGrants.$inferInsert) => {
    const result = await Result.tryPromise(
      async () => await db.insert(agentSkillGrants).values(value),
    );
    return result.isErr() ? getPgErrorCode(result.error) : null;
  };
  expect(await errorCode({ ...base, skillId: personal.id })).toBe(
    PG_ERROR.CHECK_VIOLATION,
  );
  expect(
    await errorCode({ ...base, organizationId: ids.orgB, skillId: team.id }),
  ).toBe(PG_ERROR.CHECK_VIOLATION);
  expect(await errorCode({ ...base, granteeUserId: ids.userA1 })).toBe(
    PG_ERROR.CHECK_VIOLATION,
  );
  expect(
    await errorCode({
      ...base,
      granteeType: "group",
      organizationId: ids.orgB,
      granteeGroupId: groupId,
    }),
  ).toBe(PG_ERROR.FOREIGN_KEY_VIOLATION);
  expect(
    await errorCode({
      ...base,
      granteeType: "user",
      granteeUserId: ids.userB1,
    }),
  ).toBe(PG_ERROR.FOREIGN_KEY_VIOLATION);
  await db.insert(agentSkillGrants).values(base);
  expect(await errorCode(base)).toBe(PG_ERROR.UNIQUE_VIOLATION);
  expect(
    await createScopedDb(
      db,
      [],
      ids.orgB,
      ids.userB1,
    )(async (tx) => await tx.$count(agentSkillGrants)),
  ).toBe(0);
});

const members = [
  { userId: ids.userAdmin, role: "owner", reach: [ids.wsA1, ids.wsA2] },
  { userId: ids.userA1, role: "member", reach: [ids.wsA1, ids.wsA2] },
  { userId: ids.userA2, role: "member", reach: [ids.wsA2] },
] as const;

test("the grant switch preserves visibility and write access for every seeded member and skill", async () => {
  for (const { userId, role, reach } of members) {
    await createScopedDb(
      db,
      [...reach],
      organizationId,
      userId,
    )(async (tx) => {
      const visible = await tx.select({ id: agentSkills.id }).from(agentSkills);
      const writable = await tx
        .select({ id: agentSkills.id })
        .from(agentSkills)
        .for("update");
      for (const skill of skills) {
        const reached =
          skill.boundWorkspaceId === null ||
          reach.some((id) => id === skill.boundWorkspaceId);
        const author = skill.userId === userId;
        const oldRead = reached && (skill.scope === "team" || author);
        const oldWrite =
          oldRead &&
          (skill.scope === "private"
            ? author
            : role === "owner" || (author && skill.boundWorkspaceId !== null));
        expect(visible.some((s) => s.id === skill.id)).toBe(oldRead);
        expect(writable.some((s) => s.id === skill.id)).toBe(oldWrite);
      }
    });
  }
});

test("SQL and TypeScript agree on generated team grant sets", async () => {
  await assertProperty(
    "SQL and TypeScript agree on generated team grant sets",
    fc.asyncProperty(
      fc.constantFrom("owner", "admin", "member", "intern", "external"),
      fc.uniqueArray(
        fc.record({
          skillId: fc.constantFrom(null, team.id, matter.id),
          target: fc.constantFrom("organization", "group", "user", "other"),
          tier: fc.constantFrom(...SKILL_TIERS),
        }),
        { selector: (g) => [g.skillId, g.target].join("/"), maxLength: 9 },
      ),
      async (role, entries) => {
        await db
          .update(member)
          .set({ role })
          .where(eq(member.id, ids.memberA1org));
        await clearGrants();
        for (const { skillId, target, tier } of entries) {
          const granteeUserId = target === "other" ? ids.userA2 : ids.userA1;
          await db.insert(agentSkillGrants).values({
            organizationId,
            skillId,
            tier,
            granteeType: target === "other" ? "user" : target,
            granteeGroupId: target === "group" ? groupId : null,
            granteeUserId:
              target === "other" || target === "user" ? granteeUserId : null,
          });
        }
        await createScopedDb(
          db,
          [],
          organizationId,
          ids.userA1,
        )(async (tx) => {
          const rows = await tx.select().from(agentSkillGrants);
          const tier = skillTier({
            organizationId,
            skillId: team.id,
            userId: ids.userA1,
            memberRole: sessionMemberRole(role),
            groupIds: new Set([groupId]),
            grants: rows,
          });
          const found =
            await tx.execute(sql`SELECT agent_skill_has_tier(${organizationId},${team.id},'view') AS can_view,
          agent_skill_has_tier(${organizationId},${team.id},'edit') AS can_edit,
          agent_skill_has_tier(${organizationId},${team.id},'admin') AS can_admin`);
          expect(found.rows[0]).toEqual({
            can_view: tier !== null,
            can_edit: tier === "admin" || tier === "edit",
            can_admin: tier === "admin",
          });
        });
      },
    ),
    { numRuns: 40 },
  );
});

test("a credential without skill write permissions caps even implicit administration at view", () => {
  expect(
    skillTier({
      organizationId,
      skillId: team.id,
      userId: ids.userAdmin,
      memberRole: authorizedMemberRole({
        role: "owner",
        credential: {
          type: "attenuated",
          permissions: { workspace: ["read"] },
        },
      }),
      groupIds: new Set(),
      grants: [],
    }),
  ).toBe("view");
});
