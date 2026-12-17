import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { and, eq, isNull } from "drizzle-orm";
import * as v from "valibot";

import { member } from "@/api/db/auth-schema";
import {
  agentSkillGrants,
  agentSkillProposals,
  agentSkillResources,
  agentSkillRevisions,
  agentSkills,
  organizationGroupMembers,
  organizationGroups,
  SKILL_TIERS,
  type SkillTier,
} from "@/api/db/schema";
import { createSafeDb, createScopedDb } from "@/api/db/scoped";
import deleteGroup from "@/api/handlers/organization-settings/groups/delete";
import removeGroupMember from "@/api/handlers/organization-settings/groups/members/remove";
import { canReadActiveSkillBody } from "@/api/lib/agent-skills/access";
import {
  mayEditSkillQuery,
  visibleSkillTier,
} from "@/api/lib/agent-skills/skill-tier";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  type AuditEvent,
} from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import {
  authorizedMemberRole,
  sessionMemberRole,
} from "@/api/lib/permission-authorization";
import {
  handlerFailure,
  insertTestSkill,
  latestTestSkillRevisionId,
} from "@/api/tests/helpers/agent-skill-db";
import { auditRecorderDouble } from "@/api/tests/helpers/audit-recorder-double";
import {
  createTestHandlerContext,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import {
  getTestDb,
  releaseTestDb,
  type TestDatabase,
} from "@/api/tests/security/test-utils";

import getSkill from "../get";
import reviewProposal from "../proposals/review";
import listAccess from "./list";
import removeAccess from "./remove";
import setAccess from "./update";

const ids = createTestIds();
const organizationId = ids.orgA;
const groupId = createSafeId<"organizationGroup">();
const owner = { userId: ids.userAdmin, memberRole: sessionMemberRole("owner") };
const admin = { userId: ids.userA2, memberRole: sessionMemberRole("admin") };
const reviewer = {
  userId: ids.userA1,
  memberRole: sessionMemberRole("member"),
};
type Actor = typeof owner;
type SkillId = typeof agentSkills.$inferSelect.id;
let db: TestDatabase;
let skillId: SkillId;

// timeout: booting the full PGlite schema can exceed the default hook budget.
beforeAll(async () => {
  db = await getTestDb();
  await setupRlsTestData(db, ids);
  await db.insert(organizationGroups).values({
    id: groupId,
    organizationId,
    name: "Review committee",
    nameKey: "review committee",
  });
  await db.insert(organizationGroupMembers).values({
    organizationId,
    groupId,
    userId: reviewer.userId,
  });
}, 60_000);

afterAll(releaseTestDb);

const teamSkill = async () =>
  await insertTestSkill(db, {
    organizationId,
    userId: owner.userId,
    name: "Review draft",
    scope: "team",
  });

beforeEach(async () => {
  await db
    .update(member)
    .set({ role: "admin" })
    .where(eq(member.id, ids.memberA2org));
  await db
    .update(member)
    .set({ role: "member" })
    .where(eq(member.id, ids.memberA1org));
  await db
    .delete(agentSkillGrants)
    .where(eq(agentSkillGrants.organizationId, organizationId));
  await db
    .delete(agentSkills)
    .where(eq(agentSkills.organizationId, organizationId));
  skillId = await teamSkill();
});

const context = ({ userId, memberRole }: Actor) => ({
  user: { id: userId },
  session: { activeOrganizationId: organizationId },
  memberRole,
  safeDb: createSafeDb(db, [], organizationId, userId),
  scopedDb: NO_DB,
  audit: auditRecorderDouble(),
});

const organization = {
  granteeType: "organization",
  granteeGroupId: null,
  granteeUserId: null,
} as const;
const committee = {
  granteeType: "group",
  granteeGroupId: groupId,
  granteeUserId: null,
} as const;
const person = {
  granteeType: "user",
  granteeGroupId: null,
  granteeUserId: reviewer.userId,
} as const;

type Target = (typeof organization | typeof committee | typeof person) & {
  skillId: SkillId | null;
};

const set = async (actor: Actor, target: Target, tier: SkillTier) =>
  await setAccess.handler(
    createTestHandlerContext<Parameters<typeof setAccess.handler>[0]>({
      ...context(actor),
      body: v.parse(setAccess.config.body, { ...target, tier }),
    }),
  );

const remove = async (actor: Actor, target: Target) =>
  await removeAccess.handler(
    createTestHandlerContext<Parameters<typeof removeAccess.handler>[0]>({
      ...context(actor),
      body: v.parse(removeAccess.config.body, target),
    }),
  );

const list = async (
  actor: Actor,
  query: { skillId: SkillId } | { groupId: typeof groupId },
) =>
  await listAccess.handler(
    createTestHandlerContext<Parameters<typeof listAccess.handler>[0]>({
      ...context(actor),
      query: v.parse(listAccess.config.query, query),
    }),
  );

const reviewerDb = () =>
  createScopedDb(db, [], organizationId, reviewer.userId);

const changePolicy = async (
  actor: Actor,
  reviewPolicy: (typeof agentSkills.$inferSelect)["reviewPolicy"],
  { id = skillId, events = [] }: { id?: SkillId; events?: AuditEvent[] } = {},
) =>
  handlerFailure(
    await setAccess.handler(
      createTestHandlerContext<Parameters<typeof setAccess.handler>[0]>({
        ...context(actor),
        body: v.parse(setAccess.config.body, { skillId: id, reviewPolicy }),
        audit: auditRecorderDouble((recorded) => {
          events.push(...recorded);
        }),
      }),
    ),
  );

const onlyImplicitOwner = async () => {
  await db
    .update(member)
    .set({ role: "member" })
    .where(eq(member.id, ids.memberA2org));
};

const needsAdmins = { code: 409, refusal: "skill_review_needs_admins" };
const keepAdmins = { code: 409, refusal: "skill_review_keep_admins" };

test("grant names come from the scoped group, member and skill even outside the picker page", async () => {
  expect(
    handlerFailure(await set(owner, { ...committee, skillId }, "edit")),
  ).toBeNull();
  expect(
    handlerFailure(await set(owner, { ...person, skillId }, "admin")),
  ).toBeNull();
  expect(await list(reviewer, { skillId })).toMatchObject({
    grants: expect.arrayContaining([
      expect.objectContaining({
        granteeType: "organization",
        granteeName: "Org A",
      }),
      expect.objectContaining({ granteeType: "user", granteeName: "User A1" }),
      expect.objectContaining({
        granteeType: "group",
        granteeName: "Review committee",
        skillName: "Review draft",
      }),
    ]),
  });
  expect(await list(owner, { groupId })).toMatchObject({
    grants: [{ skillName: "Review draft", granteeName: "Review committee" }],
  });
});

test("a grant targets one recipient and a list selects one scope", () => {
  expect(v.is(listAccess.config.query, {})).toBe(false);
  expect(v.is(listAccess.config.query, { groupId, skillId })).toBe(false);
  expect(
    v.is(setAccess.config.body, {
      ...committee,
      skillId,
      tier: "edit",
      granteeUserId: reviewer.userId,
    }),
  ).toBe(false);
  expect(
    v.is(removeAccess.config.body, { ...person, skillId, tier: "view" }),
  ).toBe(false);
});

test.each(SKILL_TIERS)(
  "group %s governs skill, resource and access writes",
  async (tier) => {
    const target = { ...committee, skillId };
    if (tier === "view") {
      expect(
        handlerFailure(await remove(owner, { ...organization, skillId })),
      ).toBeNull();
    }
    expect(handlerFailure(await set(owner, target, tier))).toBeNull();
    await db.insert(agentSkillResources).values({
      organizationId,
      skillId,
      path: "references/rules.md",
      content: "VAT",
      sizeBytes: 3,
    });
    expect(await list(reviewer, { skillId })).toMatchObject({
      canAdmin: tier === "admin",
      grants: expect.arrayContaining([
        expect.objectContaining({ ...target, tier }),
      ]),
    });
    const direct = { ...person, skillId };
    const grant = await set(reviewer, direct, "view");
    if (tier === "admin") {
      expect(handlerFailure(grant)).toBeNull();
      expect(handlerFailure(await remove(reviewer, direct))).toBeNull();
    } else {
      expect(handlerFailure(grant)?.code).toBe(403);
      expect(handlerFailure(await remove(reviewer, target))?.code).toBe(403);
    }
    await reviewerDb()(async (tx) => {
      const match = eq(agentSkills.id, skillId);
      const [skill] = await tx
        .select({
          canEdit: mayEditSkillQuery(reviewer.memberRole),
          databaseTier: visibleSkillTier,
          scope: agentSkills.scope,
          origin: agentSkills.origin,
          skillUserId: agentSkills.userId,
          boundClientId: agentSkills.boundClientId,
          boundWorkspaceId: agentSkills.boundWorkspaceId,
        })
        .from(agentSkills)
        .where(match);
      if (!skill) {
        throw new TypeError("Expected the group to see the skill");
      }
      expect(skill.databaseTier).toBe(tier);
      expect(skill.canEdit).toBe(tier !== "view");
      expect(
        canReadActiveSkillBody({ ...skill, ...reviewer, enabled: true }),
      ).toBe(true);
      expect(
        canReadActiveSkillBody({ ...skill, ...reviewer, enabled: false }),
      ).toBe(tier !== "view");
      expect(
        await tx.$count(
          agentSkillResources,
          eq(agentSkillResources.skillId, skillId),
        ),
      ).toBe(1);
      expect(
        await tx.$count(
          agentSkillRevisions,
          eq(agentSkillRevisions.skillId, skillId),
        ),
      ).toBeGreaterThan(0);
      const changed = await tx
        .update(agentSkills)
        .set({ enabled: false })
        .where(match)
        .returning({ id: agentSkills.id });
      expect(changed).toHaveLength(tier === "view" ? 0 : 1);
      const files = await tx
        .update(agentSkillResources)
        .set({ content: "Tax" })
        .where(eq(agentSkillResources.skillId, skillId))
        .returning({ id: agentSkillResources.id });
      expect(files).toHaveLength(tier === "view" ? 0 : 1);
      const grants = await tx
        .delete(agentSkillGrants)
        .where(
          and(
            eq(agentSkillGrants.skillId, skillId),
            eq(agentSkillGrants.granteeType, "organization"),
          ),
        )
        .returning();
      expect(grants).toHaveLength(tier === "admin" ? 1 : 0);
      const deleted = await tx
        .delete(agentSkills)
        .where(match)
        .returning({ id: agentSkills.id });
      expect(deleted).toHaveLength(tier === "admin" ? 1 : 0);
    });
  },
);

test.each(["edit", "admin"] as const)(
  "a group with %s can decide another member's proposal",
  async (tier) => {
    const proposalId = createSafeId<"agentSkillProposal">();
    await db.insert(agentSkillProposals).values({
      id: proposalId,
      skillId,
      organizationId,
      authorId: owner.userId,
      baseRevisionId: await latestTestSkillRevisionId(db, skillId),
      status: "proposed",
      body: "Cite the governing law clause.",
    });
    const decision = tier === "edit" ? "accepted" : "rejected";
    const review = async () =>
      await reviewProposal.handler(
        createTestHandlerContext<Parameters<typeof reviewProposal.handler>[0]>({
          ...context(reviewer),
          params: { skillId, proposalId },
          body: { decision },
        }),
      );
    // A view-only row can be hidden by the write lock or refused by the handler.
    expect(handlerFailure(await review())?.code).toBe(404);
    expect(
      handlerFailure(await set(owner, { ...committee, skillId }, tier)),
    ).toBeNull();
    expect(await review()).toMatchObject({ id: proposalId, status: decision });
    const [proposal] = await db
      .select({
        status: agentSkillProposals.status,
        reviewerId: agentSkillProposals.reviewerId,
      })
      .from(agentSkillProposals)
      .where(eq(agentSkillProposals.id, proposalId));
    expect(proposal).toEqual({ status: decision, reviewerId: reviewer.userId });
  },
);

test("revoking the last grant hides the skill and its history but managers can restore access", async () => {
  const target = { ...organization, skillId };
  expect(handlerFailure(await remove(owner, target))).toBeNull();
  expect(handlerFailure(await remove(owner, target))).toBeNull();
  expect(handlerFailure(await list(reviewer, { skillId }))?.code).toBe(404);
  await reviewerDb()(async (tx) => {
    expect(await tx.$count(agentSkills, eq(agentSkills.id, skillId))).toBe(0);
    expect(
      await tx.$count(
        agentSkillRevisions,
        eq(agentSkillRevisions.skillId, skillId),
      ),
    ).toBe(0);
  });
  for (const actor of [admin, owner]) {
    expect(await list(actor, { skillId })).toMatchObject({
      canAdmin: true,
      grants: [],
    });
    expect(handlerFailure(await set(actor, target, "view"))).toBeNull();
    expect(await list(reviewer, { skillId })).toMatchObject({
      canAdmin: false,
    });
    expect(handlerFailure(await remove(actor, target))).toBeNull();
  }
});

test("inherited group administration spans team skills without granting organization management", async () => {
  const all = { ...committee, skillId: null };
  const direct = { ...person, skillId };
  const other = await teamSkill();
  expect(handlerFailure(await set(admin, all, "admin"))).toBeNull();
  expect(handlerFailure(await set(owner, direct, "view"))).toBeNull();
  expect(await list(owner, { groupId })).toMatchObject({
    grants: [{ ...all, tier: "admin" }],
    canAdmin: true,
  });
  for (const id of [skillId, other]) {
    expect(await list(reviewer, { skillId: id })).toMatchObject({
      canAdmin: true,
      grants: expect.arrayContaining([
        expect.objectContaining({ ...all, tier: "admin" }),
      ]),
    });
  }
  expect(handlerFailure(await list(reviewer, { groupId }))?.code).toBe(403);
  expect(handlerFailure(await set(reviewer, all, "edit"))?.code).toBe(403);
  expect(handlerFailure(await remove(reviewer, all))?.code).toBe(403);
  await reviewerDb()(async (tx) => {
    const deleted = await tx
      .delete(agentSkillGrants)
      .where(isNull(agentSkillGrants.skillId))
      .returning();
    expect(deleted).toHaveLength(0);
  });
  expect(handlerFailure(await set(owner, all, "edit"))).toBeNull();
  expect(await list(owner, { groupId })).toMatchObject({
    grants: [{ ...all, tier: "edit" }],
  });
  expect(await list(reviewer, { skillId })).toMatchObject({ canAdmin: false });
  const editOther = async () =>
    await reviewerDb()(
      async (tx) =>
        await tx
          .update(agentSkills)
          .set({ enabled: false })
          .where(eq(agentSkills.id, other))
          .returning({ id: agentSkills.id }),
    );
  expect(await editOther()).toEqual([{ id: other }]);
  expect(handlerFailure(await remove(admin, all))).toBeNull();
  expect(await editOther()).toEqual([]);
  expect(await list(owner, { groupId })).toMatchObject({ grants: [] });
});

test("direct access is specific to its recipient and skill", async () => {
  const other = await teamSkill();
  expect(
    handlerFailure(await set(owner, { ...person, skillId }, "admin")),
  ).toBeNull();
  expect(await list(reviewer, { skillId })).toMatchObject({ canAdmin: true });
  expect(await list(reviewer, { skillId: other })).toMatchObject({
    canAdmin: false,
  });
  const foreign = { ...person, skillId, granteeUserId: ids.userB1 };
  expect(handlerFailure(await set(owner, foreign, "view"))?.code).toBe(404);
  expect(
    handlerFailure(await remove(reviewer, { ...person, skillId })),
  ).toBeNull();
  expect(await list(reviewer, { skillId })).toMatchObject({ canAdmin: false });
});

test("all-skills administration respects private ownership and both binding kinds", async () => {
  expect(
    handlerFailure(await set(owner, { ...committee, skillId: null }, "admin")),
  ).toBeNull();
  const personal = await insertTestSkill(db, {
    organizationId,
    userId: owner.userId,
  });
  expect(handlerFailure(await list(owner, { skillId: personal }))?.code).toBe(
    404,
  );
  expect(
    handlerFailure(await set(owner, { ...person, skillId: personal }, "view"))
      ?.code,
  ).toBe(404);
  const matter = await teamSkill();
  const client = await teamSkill();
  await db
    .update(agentSkills)
    .set({ boundWorkspaceId: ids.wsA1 })
    .where(eq(agentSkills.id, matter));
  await db
    .update(agentSkills)
    .set({ boundClientId: ids.contactA })
    .where(eq(agentSkills.id, client));
  for (const id of [personal, matter, client]) {
    expect(handlerFailure(await list(reviewer, { skillId: id }))?.code).toBe(
      404,
    );
    expect(
      handlerFailure(await set(reviewer, { ...person, skillId: id }, "edit"))
        ?.code,
    ).toBe(404);
  }
  await createScopedDb(
    db,
    [ids.wsA1],
    organizationId,
    reviewer.userId,
  )(async (tx) => {
    for (const id of [matter, client]) {
      expect(await tx.$count(agentSkills, eq(agentSkills.id, id))).toBe(1);
    }
    expect(await tx.$count(agentSkills, eq(agentSkills.id, personal))).toBe(0);
  });
});

test.each(["intern", "external"] as const)(
  "a group admin grant does not let an %s write",
  async (role) => {
    await db.update(member).set({ role }).where(eq(member.id, ids.memberA1org));
    const actor = {
      userId: reviewer.userId,
      memberRole: sessionMemberRole(role),
    };
    const target = { ...committee, skillId };
    expect(handlerFailure(await set(owner, target, "admin"))).toBeNull();
    const listed = await list(actor, { skillId });
    if (role === "external") {
      // External memberships lack the chat permission to open skill details.
      expect(handlerFailure(listed)?.code).toBe(403);
    } else {
      expect(listed).toMatchObject({ canAdmin: false });
    }
    expect(handlerFailure(await remove(actor, target))?.code).toBe(403);
    await reviewerDb()(async (tx) => {
      const match = eq(agentSkills.id, skillId);
      expect(
        await tx
          .select({ tier: visibleSkillTier })
          .from(agentSkills)
          .where(match),
      ).toEqual([{ tier: "view" }]);
      expect(
        await tx
          .update(agentSkills)
          .set({ enabled: false })
          .where(match)
          .returning(),
      ).toEqual([]);
      expect(await tx.delete(agentSkills).where(match).returning()).toEqual([]);
      expect(
        await tx
          .delete(agentSkillGrants)
          .where(eq(agentSkillGrants.skillId, skillId))
          .returning(),
      ).toEqual([]);
    });
  },
);

test("an edit-only credential cannot spend the owner's implicit administration", async () => {
  const restricted = {
    userId: owner.userId,
    memberRole: authorizedMemberRole({
      role: "owner",
      credential: {
        type: "attenuated",
        permissions: { chat: ["create"], agentSkill: ["update"] },
      },
    }),
  };
  expect((await changePolicy(restricted, "second_admin"))?.code).toBe(403);
  expect(await list(restricted, { skillId })).toMatchObject({
    canAdmin: false,
  });
  expect(
    handlerFailure(await set(restricted, { ...committee, skillId }, "admin"))
      ?.code,
  ).toBe(403);
  expect(
    handlerFailure(await remove(restricted, { ...organization, skillId }))
      ?.code,
  ).toBe(403);
  expect(await list(owner, { skillId })).toMatchObject({
    grants: [{ ...organization, skillId, tier: "view" }],
  });
});

test("policy and grant updates are separate commands for a single skill", () => {
  for (const body of [
    { skillId, reviewPolicy: "automatic" },
    { skillId: null, reviewPolicy: "second_admin" },
    { skillId, reviewPolicy: "direct", ...committee, tier: "admin" },
  ]) {
    expect(v.is(setAccess.config.body, body)).toBe(false);
  }
});

test("implicit admins can opt into and out of a second decision with both changes audited", async () => {
  const events: AuditEvent[] = [];
  const read = async () =>
    await getSkill.handler(
      createTestHandlerContext<Parameters<typeof getSkill.handler>[0]>({
        ...context(reviewer),
        params: { skillId },
      }),
    );
  expect(await read()).toMatchObject({ reviewPolicy: "direct" });
  expect(await list(admin, { skillId })).toMatchObject({
    reviewPolicy: "direct",
  });
  expect(await changePolicy(owner, "second_admin", { events })).toBeNull();
  expect(await read()).toMatchObject({ reviewPolicy: "second_admin" });
  expect(await list(admin, { skillId })).toMatchObject({
    reviewPolicy: "second_admin",
  });
  expect(await changePolicy(admin, "direct", { events })).toBeNull();
  expect(await read()).toMatchObject({ reviewPolicy: "direct" });
  const audit = {
    action: AUDIT_ACTION.UPDATE,
    resourceType: AUDIT_RESOURCE_TYPE.AGENT_SKILL,
    resourceId: skillId,
  };
  expect(events).toMatchObject([
    {
      ...audit,
      changes: { reviewPolicy: { old: "direct", new: "second_admin" } },
    },
    {
      ...audit,
      changes: { reviewPolicy: { old: "second_admin", new: "direct" } },
    },
  ]);
});

test("policy writes require administration of that team skill in the active organization", async () => {
  const events: AuditEvent[] = [];
  const target = { ...person, skillId };
  expect(handlerFailure(await set(owner, target, "edit"))).toBeNull();
  expect((await changePolicy(reviewer, "second_admin", { events }))?.code).toBe(
    403,
  );
  const other = await insertTestSkill(db, {
    organizationId: ids.orgB,
    userId: ids.userB1,
    scope: "team",
  });
  const personal = await insertTestSkill(db, {
    organizationId,
    userId: owner.userId,
  });
  const bound = await teamSkill();
  await db
    .update(agentSkills)
    .set({ boundWorkspaceId: ids.wsA1 })
    .where(eq(agentSkills.id, bound));
  for (const id of [other, personal, bound]) {
    expect(
      (await changePolicy(owner, "second_admin", { id, events }))?.code,
    ).toBe(404);
  }
  expect(events).toEqual([]);
  expect(await list(owner, { skillId })).toMatchObject({
    reviewPolicy: "direct",
  });
  expect(handlerFailure(await set(owner, target, "admin"))).toBeNull();
  expect(await changePolicy(reviewer, "second_admin")).toBeNull();
});

test.each(["member", "intern", "external"] as const)(
  "a %s with overlapping grants counts only when eligible to administer",
  async (role) => {
    await onlyImplicitOwner();
    await db.update(member).set({ role }).where(eq(member.id, ids.memberA1org));
    const events: AuditEvent[] = [];
    // The owner appears implicitly and through a grant, but is one person.
    expect(
      handlerFailure(
        await set(
          owner,
          { ...person, granteeUserId: owner.userId, skillId },
          "admin",
        ),
      ),
    ).toBeNull();
    expect(await changePolicy(owner, "second_admin", { events })).toMatchObject(
      needsAdmins,
    );
    expect(events).toEqual([]);
    expect(
      handlerFailure(
        await set(owner, { ...committee, skillId: null }, "admin"),
      ),
    ).toBeNull();
    expect(
      handlerFailure(await set(owner, { ...person, skillId }, "admin")),
    ).toBeNull();
    const result = await changePolicy(owner, "second_admin", { events });
    if (role === "member") {
      expect(result).toBeNull();
    } else {
      expect(result).toMatchObject(needsAdmins);
      expect(events).toEqual([]);
      expect(await list(owner, { skillId })).toMatchObject({
        reviewPolicy: "direct",
      });
    }
  },
);

test.each(["skill", "all"] as const)(
  "a %s grant cannot be removed or downgraded while any protected skill needs its admin",
  async (scope) => {
    await onlyImplicitOwner();
    const target = { ...person, skillId: scope === "skill" ? skillId : null };
    expect(handlerFailure(await set(owner, target, "admin"))).toBeNull();
    expect(await changePolicy(owner, "second_admin")).toBeNull();
    if (scope === "all") {
      const covered = await teamSkill();
      expect(
        handlerFailure(
          await set(owner, { ...person, skillId: covered }, "admin"),
        ),
      ).toBeNull();
      expect(
        await changePolicy(owner, "second_admin", { id: covered }),
      ).toBeNull();
    }
    expect(handlerFailure(await remove(owner, target))).toMatchObject(
      keepAdmins,
    );
    expect(handlerFailure(await set(owner, target, "edit"))).toMatchObject(
      keepAdmins,
    );
    expect(await list(reviewer, { skillId })).toMatchObject({ canAdmin: true });
    // Another path to the same user's admin tier still supplies the second person.
    expect(
      handlerFailure(await set(owner, { ...committee, skillId }, "admin")),
    ).toBeNull();
    expect(handlerFailure(await remove(owner, target))).toBeNull();
    expect(await changePolicy(owner, "direct")).toBeNull();
    expect(
      handlerFailure(await set(owner, { ...committee, skillId }, "view")),
    ).toBeNull();
  },
);

test.each(["group", "membership"] as const)(
  "deleting a %s cannot strand a skill with one admin",
  async (operation) => {
    await onlyImplicitOwner();
    const id = createSafeId<"organizationGroup">();
    await db.insert(organizationGroups).values({
      id,
      organizationId,
      name: id,
      nameKey: id,
    });
    await db.insert(organizationGroupMembers).values({
      organizationId,
      groupId: id,
      userId: reviewer.userId,
    });
    const target = { ...committee, granteeGroupId: id, skillId: null };
    expect(handlerFailure(await set(owner, target, "admin"))).toBeNull();
    expect(await changePolicy(owner, "second_admin")).toBeNull();
    const drop = async () =>
      operation === "group"
        ? await deleteGroup.handler(
            createTestHandlerContext<Parameters<typeof deleteGroup.handler>[0]>(
              {
                ...context(owner),
                params: { groupId: id },
              },
            ),
          )
        : await removeGroupMember.handler(
            createTestHandlerContext<
              Parameters<typeof removeGroupMember.handler>[0]
            >({
              ...context(owner),
              params: { groupId: id, userId: reviewer.userId },
            }),
          );
    expect(handlerFailure(await drop())).toMatchObject(keepAdmins);
    expect(await list(reviewer, { skillId })).toMatchObject({ canAdmin: true });
    expect(
      handlerFailure(await set(owner, { ...person, skillId }, "admin")),
    ).toBeNull();
    expect(handlerFailure(await drop())).toBeNull();
    expect(await list(reviewer, { skillId })).toMatchObject({ canAdmin: true });
  },
);

// Exhaust the pair of tiers. The second eligible person can reach the same
// skill directly, through a committee covering every team skill, or both.
test.each(
  SKILL_TIERS.flatMap((direct) =>
    SKILL_TIERS.map((inherited) => ({ direct, inherited })),
  ),
)(
  "a second decider requires effective admin, direct $direct and inherited $inherited",
  async ({ direct, inherited }) => {
    await onlyImplicitOwner();
    expect(
      handlerFailure(await set(owner, { ...person, skillId }, direct)),
    ).toBeNull();
    expect(
      handlerFailure(
        await set(owner, { ...committee, skillId: null }, inherited),
      ),
    ).toBeNull();
    const result = await changePolicy(owner, "second_admin");
    if (direct === "admin" || inherited === "admin") {
      expect(result).toBeNull();
    } else {
      expect(result).toMatchObject(needsAdmins);
    }
  },
);
