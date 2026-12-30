import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { and, eq, isNull } from "drizzle-orm";
import * as v from "valibot";

import {
  BILLING_GUIDELINE_RESTRICTED_SKILL_CODE,
  reducesSkillAccess,
  SKILL_ACCESS_ERROR,
} from "@stll/api-contract/skill-access";
import { STARTER_SKILLS } from "@stll/skills/starter-skills";

import { member } from "@/api/db/auth-schema";
import {
  agentSkillComments,
  agentSkillDraftFiles,
  agentSkillDrafts,
  agentSkillGrants,
  agentSkillProposals,
  agentSkillResources,
  agentSkillRevisions,
  agentSkills,
  billingGuidelineFiles,
  organizationGroupMembers,
  organizationGroups,
  organizationSettings,
  SKILL_TIERS,
  type SkillTier,
} from "@/api/db/schema";
import { createSafeDb, createScopedDb } from "@/api/db/scoped";
import updateBillingDrafts from "@/api/handlers/organization-settings/billing-drafts/update";
import addGroupMember from "@/api/handlers/organization-settings/groups/members/add";
import { canReadActiveSkillBody } from "@/api/lib/agent-skills/access";
import { seedDefaultSkills } from "@/api/lib/agent-skills/default-skills";
import {
  callerSkillTier,
  skillWriteCondition,
} from "@/api/lib/agent-skills/skill-tier";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  type AuditEvent,
  type AuditRecorder,
} from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { LIMITS } from "@/api/lib/limits";
import {
  authorizedMemberRole,
  hasMemberPermission,
  sessionMemberRole,
} from "@/api/lib/permission-authorization";
import { skillCapacity } from "@/api/lib/skills/capacity";
import { actBeforeStatement } from "@/api/tests/helpers/act-before-statement";
import {
  handlerFailure,
  insertTestSkill,
  latestTestSkillRevisionId,
} from "@/api/tests/helpers/agent-skill-db";
import { auditRecorderDouble } from "@/api/tests/helpers/audit-recorder-double";
import { callerTierOf } from "@/api/tests/helpers/caller-skill-tier";
import {
  createTestHandlerContext,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import { enrolledTimeBillingSnapshot } from "@/api/tests/helpers/time-billing-enrolment";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import {
  getTestDb,
  releaseTestDb,
  type TestDatabase,
} from "@/api/tests/security/test-utils";

import discardDraft from "../draft/delete";
import getDraft from "../draft/get";
import getSkill from "../get";
import listSkills from "../list";
import previewShare from "../preview-share";
import getProposal from "../proposals/get";
import listProposals from "../proposals/list";
import reviewProposal from "../proposals/review";
import shareSkill from "../share";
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
type Actor = typeof owner & { workspaces?: (typeof ids.wsA1)[] };
type SkillId = typeof agentSkills.$inferSelect.id;
let db: TestDatabase;
let skillId: SkillId;
const recorded: { events: AuditEvent[]; recorder: AuditRecorder } = {
  events: [],
  recorder: auditRecorderDouble((events) => {
    recorded.events.push(...events);
  }),
};

// timeout: booting the full PGlite schema can exceed the default hook budget.
beforeAll(async () => {
  db = await getTestDb();
  await setupRlsTestData(db, ids);
  await db
    .update(member)
    .set({ role: "admin" })
    .where(eq(member.id, ids.memberA2org));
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

const context = ({ userId, memberRole, workspaces = [] }: Actor) => ({
  user: { id: userId },
  session: { activeOrganizationId: organizationId },
  memberRole,
  safeDb: createSafeDb(db, workspaces, organizationId, userId),
  scopedDb: NO_DB,
  audit: recorded.recorder,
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

const setAccessDirect = async (actor: Actor, target: Target, tier: SkillTier) =>
  await setAccess.handler(
    createTestHandlerContext<Parameters<typeof setAccess.handler>[0]>({
      ...context(actor),
      body: v.parse(setAccess.config.body, { ...target, tier }),
    }),
  );

const set = async (actor: Actor, target: Target, tier: SkillTier) => {
  const { skillId: id, ...recipient } = target;
  if (id === null) {
    return await setAccessDirect(actor, target, tier);
  }
  const access = await list(actor, { skillId: id });
  if (!("grants" in access) || !access.canAdmin) {
    return await setAccessDirect(actor, target, tier);
  }
  const previous =
    access.grants.find(
      (g) =>
        g.skillId === id &&
        g.granteeType === target.granteeType &&
        g.granteeUserId === target.granteeUserId &&
        g.granteeGroupId === target.granteeGroupId,
    )?.tier ?? null;
  if (previous === tier || reducesSkillAccess({ previous, tier })) {
    return await setAccessDirect(actor, target, tier);
  }
  const { reviewId, files } = await review(id, actor);
  return await share(actor, id, {
    reviewId,
    acknowledged: files.map((file) => file.path),
    changes: [{ ...recipient, tier, previous }],
  });
};
const remove = async (actor: Actor, target: Target) =>
  await removeAccess.handler(
    createTestHandlerContext<Parameters<typeof removeAccess.handler>[0]>({
      ...context(actor),
      body: v.parse(removeAccess.config.body, target),
    }),
  );

const list = async (
  actor: Actor,
  query: { skillId: SkillId; sharing?: "yes" } | { groupId: typeof groupId },
) =>
  await listAccess.handler(
    createTestHandlerContext<Parameters<typeof listAccess.handler>[0]>({
      ...context(actor),
      query: v.parse(listAccess.config.query, query),
    }),
  );

const reviewerDb = () =>
  createScopedDb(db, [], organizationId, reviewer.userId);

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
          canEdit: skillWriteCondition(reviewer.memberRole, "edit"),
          tier: callerSkillTier,
          scope: agentSkills.scope,
          origin: agentSkills.origin,
          userId: agentSkills.userId,
          boundClientId: agentSkills.boundClientId,
          boundWorkspaceId: agentSkills.boundWorkspaceId,
        })
        .from(agentSkills)
        .where(match);
      if (!skill) {
        throw new TypeError("Expected the group to see the skill");
      }
      expect(skill.tier).toBe(callerTierOf(tier));
      expect(skill.canEdit).toBe(tier !== "view");
      expect(
        canReadActiveSkillBody({
          ...reviewer,
          skill: { ...skill, enabled: true },
        }),
      ).toBe(true);
      expect(
        canReadActiveSkillBody({
          ...reviewer,
          skill: { ...skill, enabled: false },
        }),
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
    // A visible skill that the caller cannot edit is forbidden.
    expect(handlerFailure(await review())?.code).toBe(403);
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

test("losing group edit access leaves only the published text and the reader's current suggestions", async () => {
  const baseRevisionId = await latestTestSkillRevisionId(db, skillId);
  await db.insert(agentSkillComments).values({
    organizationId,
    skillId,
    revisionId: baseRevisionId,
    authorId: owner.userId,
    rangeStart: 0,
    rangeEnd: 6,
    anchorText: "Follow",
    body: "Discuss wording.",
  });
  const published = "Read the notice.";
  await db
    .update(agentSkills)
    .set({ body: published, contentHash: "a".repeat(64) })
    .where(eq(agentSkills.id, skillId));
  const current = await latestTestSkillRevisionId(db, skillId);
  expect(current).not.toBe(baseRevisionId);
  await db.insert(agentSkillDrafts).values({
    organizationId,
    skillId,
    body: "Draft notice.",
    baseBodySha256: "b".repeat(64),
  });
  await db.insert(agentSkillDraftFiles).values({
    organizationId,
    skillId,
    path: "references/draft.md",
    content: "Draft",
    sizeBytes: 5,
  });
  await db.insert(agentSkillProposals).values([
    {
      organizationId,
      skillId,
      authorId: reviewer.userId,
      baseRevisionId,
      body: "Previous suggestion.",
    },
    {
      organizationId,
      skillId,
      authorId: owner.userId,
      baseRevisionId: current,
      body: "Another suggestion.",
    },
    {
      organizationId,
      skillId,
      authorId: reviewer.userId,
      baseRevisionId: current,
      body: "My suggestion.",
    },
  ]);
  const target = { ...committee, skillId };
  expect(
    handlerFailure(await set(owner, { ...person, skillId }, "view")),
  ).toBeNull();
  expect(handlerFailure(await set(owner, target, "edit"))).toBeNull();
  const read = async () =>
    await reviewerDb()(async (tx) => ({
      drafts: await tx.$count(
        agentSkillDrafts,
        eq(agentSkillDrafts.skillId, skillId),
      ),
      files: await tx.$count(
        agentSkillDraftFiles,
        eq(agentSkillDraftFiles.skillId, skillId),
      ),
      notes: await tx.$count(
        agentSkillComments,
        eq(agentSkillComments.skillId, skillId),
      ),
      history: await tx
        .select({ body: agentSkillRevisions.body })
        .from(agentSkillRevisions)
        .where(eq(agentSkillRevisions.skillId, skillId)),
      proposals: await tx
        .select({ body: agentSkillProposals.body })
        .from(agentSkillProposals)
        .where(eq(agentSkillProposals.skillId, skillId)),
    }));
  const editor = await read();
  expect(editor).toMatchObject({ drafts: 1, files: 1, notes: 1 });
  expect(editor.history).toHaveLength(2);
  expect(editor.proposals).toHaveLength(3);
  expect(handlerFailure(await remove(owner, target))).toBeNull();
  expect(await read()).toEqual({
    drafts: 0,
    files: 0,
    notes: 0,
    history: [{ body: published }],
    proposals: [{ body: "My suggestion." }],
  });
});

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

test("only organization managers grant all skills and add group members without file review", async () => {
  const target = { ...committee, skillId: null };
  for (const role of ["member", "intern", "external"] as const) {
    const actor = { ...reviewer, memberRole: sessionMemberRole(role) };
    expect(
      handlerFailure(await setAccessDirect(actor, target, "edit"))?.code,
    ).toBe(403);
    expect(
      hasMemberPermission(actor.memberRole, addGroupMember.config.permissions),
    ).toBe(false);
  }
  for (const actor of [owner, admin]) {
    expect(
      handlerFailure(await setAccessDirect(actor, target, "edit")),
    ).toBeNull();
    expect(
      hasMemberPermission(actor.memberRole, addGroupMember.config.permissions),
    ).toBe(true);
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
    handlerFailure(await remove(owner, { ...person, skillId })),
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
  for (const refused of [
    await list(owner, { skillId: personal }),
    await set(owner, { ...person, skillId: personal }, "view"),
  ]) {
    expect(handlerFailure(refused)).toMatchObject({
      code: 400,
      refusal: SKILL_ACCESS_ERROR.privateSkill,
    });
  }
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
          .select({ tier: callerSkillTier })
          .from(agentSkills)
          .where(match),
      ).toEqual([{ tier: callerTierOf("view") }]);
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

const refused409 = (refusal: string) => ({ code: 409, refusal });

test("a member keeps the last grant that administers a skill, and an owner may take it", async () => {
  const mine = { ...person, skillId };
  const colleague = { ...person, granteeUserId: ids.userA2, skillId };
  expect(handlerFailure(await set(owner, mine, "admin"))).toBeNull();
  for (const refused of [
    await remove(reviewer, mine),
    await set(reviewer, mine, "edit"),
  ]) {
    expect(handlerFailure(refused)).toMatchObject(
      refused409(SKILL_ACCESS_ERROR.lastAdmin),
    );
  }
  // An intern reads whatever the grant says, so theirs is no other Admin.
  await db
    .update(member)
    .set({ role: "intern" })
    .where(eq(member.id, ids.memberA2org));
  try {
    expect(handlerFailure(await set(reviewer, colleague, "admin"))).toBeNull();
    expect(handlerFailure(await remove(reviewer, mine))).toMatchObject(
      refused409(SKILL_ACCESS_ERROR.lastAdmin),
    );
  } finally {
    await db
      .update(member)
      .set({ role: "admin" })
      .where(eq(member.id, ids.memberA2org));
  }
  // Their own Admin on all skills administers this one as well.
  const all = { ...person, skillId: null };
  expect(handlerFailure(await set(owner, all, "admin"))).toBeNull();
  expect(handlerFailure(await remove(owner, colleague))).toBeNull();
  expect(handlerFailure(await remove(reviewer, mine))).toBeNull();
  expect(await list(reviewer, { skillId })).toMatchObject({ canAdmin: true });
  expect(handlerFailure(await remove(owner, all))).toBeNull();
  expect(handlerFailure(await set(owner, mine, "admin"))).toBeNull();
  expect(handlerFailure(await set(owner, colleague, "admin"))).toBeNull();
  expect(handlerFailure(await remove(reviewer, mine))).toBeNull();
  expect(await list(reviewer, { skillId })).toMatchObject({ canAdmin: false });
  expect(handlerFailure(await remove(owner, colleague))).toBeNull();
  expect(await list(owner, { skillId })).toMatchObject({
    grants: [{ ...organization, tier: "view" }],
  });
});

test("an administering group counts as another Admin while somebody is in it", async () => {
  const mine = { ...person, granteeUserId: ids.userA2, skillId };
  const memberAdmin = {
    userId: ids.userA2,
    memberRole: sessionMemberRole("member"),
  };
  await db
    .update(member)
    .set({ role: "member" })
    .where(eq(member.id, ids.memberA2org));
  try {
    expect(handlerFailure(await set(owner, mine, "admin"))).toBeNull();
    const all = { ...committee, skillId: null };
    expect(handlerFailure(await set(owner, all, "admin"))).toBeNull();
    await db
      .delete(organizationGroupMembers)
      .where(eq(organizationGroupMembers.groupId, groupId));
    expect(handlerFailure(await remove(memberAdmin, mine))).toMatchObject(
      refused409(SKILL_ACCESS_ERROR.lastAdmin),
    );
    await db
      .insert(organizationGroupMembers)
      .values({ organizationId, groupId, userId: reviewer.userId });
    expect(handlerFailure(await remove(memberAdmin, mine))).toBeNull();
  } finally {
    await db
      .update(member)
      .set({ role: "admin" })
      .where(eq(member.id, ids.memberA2org));
  }
});

const guidelineFile = async (skill: SkillId) => {
  const id = createSafeId<"agentSkillResource">();
  await db.insert(agentSkillResources).values({
    id,
    organizationId,
    skillId: skill,
    path: "references/billing.md",
    content: "# Descriptions",
    sizeBytes: 14,
  });
  return id;
};
const chooseGuideline = async (
  resourceIds: (typeof agentSkillResources.$inferSelect)["id"][],
) => {
  const [settings] = await db
    .select({ updatedAt: organizationSettings.updatedAt })
    .from(organizationSettings)
    .where(eq(organizationSettings.organizationId, organizationId));
  return await updateBillingDrafts.handler(
    createTestHandlerContext<Parameters<typeof updateBillingDrafts.handler>[0]>(
      {
        ...context(owner),
        featureAccessSnapshot: enrolledTimeBillingSnapshot({
          organizationId,
          userId: owner.userId,
        }),
        body: {
          expectedUpdatedAt: (settings?.updatedAt ?? new Date(0)).toISOString(),
          resourceIds,
        },
      },
    ),
  );
};

test("a skill that holds the billing guideline stays open to everyone, in either order", async () => {
  const everyone = { ...organization, skillId };
  const all = { ...organization, skillId: null };
  const file = await guidelineFile(skillId);

  // Restricted first: its file is no guideline until everyone has the skill.
  expect(handlerFailure(await remove(owner, everyone))).toBeNull();
  expect(handlerFailure(await chooseGuideline([file]))).toMatchObject(
    refused409(BILLING_GUIDELINE_RESTRICTED_SKILL_CODE),
  );
  expect(await db.$count(billingGuidelineFiles)).toBe(0);

  // Open by a grant on all skills, which then is the one that may not go.
  expect(handlerFailure(await set(owner, all, "view"))).toBeNull();
  expect(handlerFailure(await chooseGuideline([file]))).toBeNull();
  const refused = handlerFailure(await remove(owner, all));
  expect(refused).toMatchObject(
    refused409(SKILL_ACCESS_ERROR.billingGuideline),
  );
  expect(refused?.message).toContain("references/billing.md");
  expect(refused?.message).toContain("Review draft");

  // With its own grant beside it, either one may go, but not both.
  expect(handlerFailure(await set(owner, everyone, "view"))).toBeNull();
  expect(handlerFailure(await remove(owner, all))).toBeNull();
  expect(handlerFailure(await remove(owner, everyone))).toMatchObject(
    refused409(SKILL_ACCESS_ERROR.billingGuideline),
  );
  // Another recipient and another skill are nobody's guideline.
  expect(
    handlerFailure(await set(owner, { ...person, skillId }, "edit")),
  ).toBeNull();
  expect(
    handlerFailure(await remove(owner, { ...person, skillId })),
  ).toBeNull();
  const other = await teamSkill();
  expect(
    handlerFailure(await remove(owner, { ...organization, skillId: other })),
  ).toBeNull();

  // Unbound, it can be restricted.
  expect(handlerFailure(await chooseGuideline([]))).toBeNull();
  expect(handlerFailure(await remove(owner, everyone))).toBeNull();
});

test("a guideline in a skill the caller cannot open is counted and not named", async () => {
  const hidden = await teamSkill();
  const file = await guidelineFile(hidden);
  await db
    .insert(billingGuidelineFiles)
    .values({ organizationId, resourceId: file, clientId: null });
  await db
    .update(agentSkills)
    .set({ boundWorkspaceId: ids.wsA1 })
    .where(eq(agentSkills.id, hidden));
  await db.delete(agentSkillGrants).where(eq(agentSkillGrants.skillId, hidden));
  const all = { ...organization, skillId: null };
  expect(handlerFailure(await set(owner, all, "view"))).toBeNull();
  const refused = handlerFailure(await remove(owner, all));
  expect(refused).toMatchObject(
    refused409(SKILL_ACCESS_ERROR.billingGuideline),
  );
  expect(refused?.message).not.toContain("billing.md");
});

test("each change is recorded once with the tier before and after", async () => {
  const target = { ...committee, skillId };
  const all = { ...committee, skillId: null };
  recorded.events.length = 0;
  await set(owner, target, "view");
  await set(owner, target, "view");
  await set(owner, target, "edit");
  await remove(owner, target);
  await remove(owner, target);
  await set(admin, all, "admin");
  await set(reviewer, all, "edit");
  const recipient = {
    granteeType: "group",
    granteeGroupId: groupId,
    granteeUserId: null,
  };
  const change = (old: SkillTier | null, next: SkillTier | null) => ({
    action: AUDIT_ACTION.UPDATE,
    resourceType: AUDIT_RESOURCE_TYPE.AGENT_SKILL,
    resourceId: skillId,
    changes: { skillAccess: { old, new: next } },
    metadata: recipient,
  });
  expect(recorded.events).toEqual([
    change(null, "view"),
    change("view", "edit"),
    change("edit", null),
    {
      ...change(null, "admin"),
      resourceType: AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
      resourceId: organizationId,
    },
  ]);
});

const preview = async (actor: Actor, id: SkillId) =>
  await previewShare.handler(
    createTestHandlerContext<Parameters<typeof previewShare.handler>[0]>({
      ...context(actor),
      params: { skillId: id },
    }),
  );
const share = async (actor: Actor, id: SkillId, body: unknown) =>
  await shareSkill.handler(
    createTestHandlerContext<Parameters<typeof shareSkill.handler>[0]>({
      ...context(actor),
      params: { skillId: id },
      body: v.parse(shareSkill.config.body, body),
    }),
  );
const review = async (id: SkillId, actor: Actor = owner) => {
  const response = await preview(actor, id);
  if (!("reviewId" in response)) {
    throw new TypeError("Expected the current publication");
  }
  return response;
};

test("a single save checks all outgoing administrators and installs their successor first", async () => {
  await set(owner, { ...person, skillId }, "admin");
  await set(owner, { ...committee, skillId }, "admin");
  const { reviewId } = await review(skillId, reviewer);
  const reductions = [
    { ...person, previous: "admin", tier: "edit" },
    { ...committee, previous: "admin", tier: null },
  ];
  const submit = async (changes: unknown[]) =>
    await share(reviewer, skillId, { reviewId, acknowledged: [], changes });
  const before = await list(owner, { skillId });
  recorded.events.length = 0;
  expect(handlerFailure(await submit(reductions))).toMatchObject(
    refused409(SKILL_ACCESS_ERROR.lastAdmin),
  );
  expect(await list(owner, { skillId })).toEqual(before);
  expect(recorded.events).toHaveLength(0);
  const successor = { ...person, granteeUserId: admin.userId };
  expect(
    handlerFailure(
      await submit([
        ...reductions,
        { ...successor, previous: null, tier: "admin" },
      ]),
    ),
  ).toBeNull();
  expect(recorded.events).toHaveLength(3);
  const after = await list(owner, { skillId });
  expect(after).toMatchObject({
    grants: expect.arrayContaining([
      expect.objectContaining({ ...successor, tier: "admin" }),
      expect.objectContaining({ ...person, tier: "edit" }),
    ]),
  });
  expect(after).not.toMatchObject({
    grants: expect.arrayContaining([expect.objectContaining(committee)]),
  });
});
test("a manager shares one published skill with the named group, retaining administration", async () => {
  const id = await insertTestSkill(db, {
    organizationId,
    userId: owner.userId,
  });
  const { reviewId, copyVersion } = await review(id);
  const choice = {
    reviewId,
    acknowledged: [],
    changes: [{ ...committee, tier: "view", previous: null }],
  };
  expect(handlerFailure(await share(owner, id, choice))).toBeNull();
  expect((await review(id)).copyVersion).not.toBe(copyVersion);
  const after = await list(owner, { skillId: id });
  expect(after).toMatchObject({
    grants: expect.arrayContaining([
      expect.objectContaining({ ...committee, tier: "view" }),
      expect.objectContaining({ granteeUserId: owner.userId, tier: "admin" }),
    ]),
  });
  expect(
    await db.$count(agentSkillGrants, eq(agentSkillGrants.skillId, id)),
  ).toBe(2);
  expect(
    await reviewerDb()(
      async (tx) => await tx.$count(agentSkills, eq(agentSkills.id, id)),
    ),
  ).toBe(1);
  expect(handlerFailure(await share(owner, id, choice))?.code).toBe(409);
  expect(
    await db.$count(agentSkillGrants, eq(agentSkillGrants.skillId, id)),
  ).toBe(2);
});

test("a member may share their publication with everyone until a manager withdraws access", async () => {
  const id = await insertTestSkill(db, {
    organizationId,
    userId: reviewer.userId,
  });
  expect(handlerFailure(await preview(owner, id))?.code).toBe(404);
  expect(await list(reviewer, { skillId: id, sharing: "yes" })).toMatchObject({
    canAdmin: true,
  });
  const { reviewId } = await review(id, reviewer);
  recorded.events.length = 0;
  expect(
    handlerFailure(
      await share(reviewer, id, {
        reviewId,
        acknowledged: [],
        changes: [{ ...organization, tier: "view", previous: null }],
      }),
    ),
  ).toBeNull();
  expect(recorded.events).toContainEqual(
    expect.objectContaining({
      resourceId: id,
      metadata: organization,
      changes: { skillAccess: { old: null, new: "view" } },
    }),
  );
  expect(await list(reviewer, { skillId: id })).toMatchObject({
    canAdmin: true,
  });
  expect(
    handlerFailure(await set(admin, { ...person, skillId: id }, "edit")),
  ).toBeNull();
  expect(handlerFailure(await preview(reviewer, id))?.code).toBe(403);
  expect(
    handlerFailure(await remove(owner, { ...organization, skillId: id })),
  ).toBeNull();
  expect(
    handlerFailure(await remove(admin, { ...person, skillId: id })),
  ).toBeNull();
  expect(handlerFailure(await preview(reviewer, id))?.code).toBe(404);
});
test("a member shares with a named group without granting everyone access", async () => {
  const id = await insertTestSkill(db, {
    organizationId,
    userId: reviewer.userId,
  });
  const { reviewId } = await review(id, reviewer);
  expect(
    handlerFailure(
      await share(reviewer, id, {
        reviewId,
        acknowledged: [],
        changes: [{ ...committee, tier: "edit", previous: null }],
      }),
    ),
  ).toBeNull();
  expect(await list(owner, { skillId: id })).toMatchObject({
    grants: expect.arrayContaining([
      expect.objectContaining({ ...committee, tier: "edit" }),
      expect.objectContaining({ ...person, tier: "admin" }),
    ]),
  });
  expect(
    await db.$count(agentSkillGrants, eq(agentSkillGrants.skillId, id)),
  ).toBe(2);
});
test("a first publication must precede sharing", async () => {
  const unpublished = await insertTestSkill(db, {
    organizationId,
    userId: owner.userId,
    publication: "unpublished",
  });
  expect(handlerFailure(await preview(owner, unpublished))).not.toBeNull();
});

test("the entire publication and its grants roll back when a recipient has left", async () => {
  const id = await insertTestSkill(db, {
    organizationId,
    userId: owner.userId,
  });
  const { reviewId } = await review(id);
  const response = await share(owner, id, {
    reviewId,
    acknowledged: [],
    changes: [
      { ...committee, tier: "edit", previous: null },
      { ...person, granteeUserId: ids.userB1, tier: "view", previous: null },
    ],
  });
  expect(handlerFailure(response)?.code).toBe(404);
  expect(
    await db.$count(agentSkillGrants, eq(agentSkillGrants.skillId, id)),
  ).toBe(0);
  expect(
    await db.$count(
      agentSkills,
      and(eq(agentSkills.id, id), eq(agentSkills.scope, "private")),
    ),
  ).toBe(1);
});

test("a changed file requires another review even when the name stays the same", async () => {
  const id = await insertTestSkill(db, {
    organizationId,
    userId: owner.userId,
  });
  const path = "references/terms.md";
  await db.insert(agentSkillResources).values({
    organizationId,
    skillId: id,
    path,
    content: "<!-- note -->",
    sizeBytes: 13,
  });
  const first = await review(id);
  expect(first.files).toMatchObject([{ path, status: "unchecked" }]);
  const choice = {
    reviewId: first.reviewId,
    acknowledged: [],
    changes: [{ ...person, tier: "view", previous: null }],
  };
  expect(handlerFailure(await share(owner, id, choice))?.code).toBe(409);
  await db
    .update(agentSkillResources)
    .set({ content: "<!-- memo -->" })
    .where(eq(agentSkillResources.skillId, id));
  expect(
    handlerFailure(await share(owner, id, { ...choice, acknowledged: [path] }))
      ?.code,
  ).toBe(409);
  const next = await review(id);
  expect(next.reviewId).not.toBe(first.reviewId);
  expect(
    handlerFailure(
      await share(owner, id, {
        ...choice,
        reviewId: next.reviewId,
        acknowledged: [path],
      }),
    ),
  ).toBeNull();
  const reduction = {
    reviewId: null,
    acknowledged: [],
    changes: [{ ...person, previous: "view", tier: null }],
  };
  expect(handlerFailure(await share(owner, id, reduction))).toBeNull();
  expect(
    handlerFailure(
      await share(owner, id, {
        ...reduction,
        changes: [{ ...person, previous: "admin", tier: "edit" }],
      }),
    )?.code,
  ).toBe(409);
  expect(
    handlerFailure(
      await share(owner, id, {
        ...reduction,
        changes: [{ ...person, previous: null, tier: "view" }],
      }),
    )?.code,
  ).toBe(409);
  expect(
    await db.$count(agentSkillGrants, eq(agentSkillGrants.skillId, id)),
  ).toBe(1);
});

test.each(["direct", "group"] as const)(
  "a %s administrator can hand off and withdraw another grant in one save",
  async (kind) => {
    const mine = kind === "direct" ? person : committee;
    const colleague = { ...person, granteeUserId: admin.userId };
    for (const target of [mine, colleague]) {
      expect(
        handlerFailure(await set(owner, { ...target, skillId }, "admin")),
      ).toBeNull();
    }
    const { reviewId } = await review(skillId, reviewer);
    const result = await share(reviewer, skillId, {
      reviewId,
      acknowledged: [],
      changes: [
        { ...mine, previous: "admin", tier: null },
        { ...colleague, previous: "admin", tier: null },
        {
          ...person,
          granteeUserId: owner.userId,
          previous: null,
          tier: "admin",
        },
      ],
    });
    expect(handlerFailure(result)).toBeNull();
    const rows = await db
      .select({ userId: agentSkillGrants.granteeUserId })
      .from(agentSkillGrants)
      .where(
        and(
          eq(agentSkillGrants.skillId, skillId),
          eq(agentSkillGrants.tier, "admin"),
        ),
      );
    expect(rows).toEqual([{ userId: owner.userId }]);
  },
);

test("sharing checks team names even when a member cannot see the earlier skill", async () => {
  const slug = "sample-terms";
  const existing = await insertTestSkill(db, {
    organizationId,
    userId: owner.userId,
    scope: "team",
    slug,
  });
  expect(
    handlerFailure(await remove(owner, { ...organization, skillId: existing })),
  ).toBeNull();
  expect(
    handlerFailure(await list(reviewer, { skillId: existing }))?.code,
  ).toBe(404);
  const id = await insertTestSkill(db, {
    organizationId,
    userId: reviewer.userId,
    slug,
  });
  const { reviewId } = await review(id, reviewer);
  const result = await share(reviewer, id, {
    reviewId,
    acknowledged: [],
    changes: [{ ...organization, previous: null, tier: "view" }],
  });
  expect(handlerFailure(result)?.code).toBe(409);
  expect((await review(id, reviewer)).reviewId).toBe(reviewId);
});

test("starter places count even private skills hidden by matter scope", async () => {
  const identity = { organizationId, userId: reviewer.userId };
  const rows = Array.from(
    { length: LIMITS.agentSkillsPerUser - 1 },
    (_, index) => ({
      ...identity,
      id: createSafeId<"agentSkill">(),
      scope: "private" as const,
      origin: "authored" as const,
      slug: index === 0 ? STARTER_SKILLS[0].slug : `terms-${index}`,
      name: "Terms",
      description: "Review terms",
      body: "Check terms",
      contentHash: "0".repeat(64),
      boundWorkspaceId: ids.wsA1,
    }),
  );
  await db.insert(agentSkills).values(rows);
  await reviewerDb()(async (tx) => {
    expect(
      await tx.$count(agentSkills, eq(agentSkills.userId, reviewer.userId)),
    ).toBe(0);
    await seedDefaultSkills({ ...identity, tx: testTransaction(tx) });
  });
  const selected = await db
    .select({ slug: agentSkills.slug })
    .from(agentSkills)
    .where(eq(agentSkills.userId, reviewer.userId));
  expect(selected.map((row) => row.slug).toSorted()).toEqual(
    [...rows.map((row) => row.slug), STARTER_SKILLS[1].slug].toSorted(),
  );
});

test("the team limit includes skills outside the caller's grants", async () => {
  expect(
    handlerFailure(await remove(owner, { ...organization, skillId })),
  ).toBeNull();
  for (let i = 1; i < LIMITS.agentSkillsTeamPerOrganization; i++) {
    await insertTestSkill(db, {
      organizationId,
      userId: owner.userId,
      scope: "team",
      slug: `terms-${i}`,
    });
  }
  await reviewerDb()(async (tx) => {
    expect(await tx.$count(agentSkills)).toBe(
      LIMITS.agentSkillsTeamPerOrganization - 1,
    );
    expect((await skillCapacity(testTransaction(tx), "team")).team_full).toBe(
      true,
    );
  });
});

test.each(["matter", "client"] as const)(
  "a remaining administrator must be able to open the %s",
  async (kind) => {
    const binding =
      kind === "matter"
        ? { boundWorkspaceId: ids.wsA1, boundClientId: null }
        : { boundWorkspaceId: null, boundClientId: ids.contactA };
    const id = await insertTestSkill(db, {
      organizationId,
      userId: reviewer.userId,
      scope: "team",
      binding,
    });
    const mine = { ...person, skillId: id };
    const workspaces = [ids.wsA1];
    await db
      .update(member)
      .set({ role: "member" })
      .where(eq(member.id, ids.memberA2org));
    try {
      expect(
        handlerFailure(await set({ ...owner, workspaces }, mine, "admin")),
      ).toBeNull();
      expect(
        handlerFailure(
          await set(
            { ...owner, workspaces },
            { ...mine, granteeUserId: ids.userA2 },
            "admin",
          ),
        ),
      ).toBeNull();
      expect(
        handlerFailure(await remove({ ...reviewer, workspaces }, mine)),
      ).toMatchObject(refused409(SKILL_ACCESS_ERROR.lastAdmin));
    } finally {
      await db
        .update(member)
        .set({ role: "admin" })
        .where(eq(member.id, ids.memberA2org));
    }
  },
);

test("a chat-only credential reads the publication without the owner's draft", async () => {
  const restricted = {
    ...owner,
    memberRole: authorizedMemberRole({
      role: "owner",
      credential: { type: "attenuated", permissions: { chat: ["create"] } },
    }),
  };
  await db.insert(agentSkillDrafts).values({
    organizationId,
    skillId,
    body: "New wording.",
    baseBodySha256: "b".repeat(64),
  });
  await db.insert(agentSkillDraftFiles).values({
    organizationId,
    skillId,
    path: "references/draft.md",
    content: "Draft",
    sizeBytes: 5,
  });
  const [published] = await db
    .select({ body: agentSkills.body })
    .from(agentSkills)
    .where(eq(agentSkills.id, skillId));
  const read = async (actor: Actor) =>
    await getSkill.handler(
      createTestHandlerContext<Parameters<typeof getSkill.handler>[0]>({
        ...context(actor),
        params: { skillId },
        query: { state: "draft" },
      }),
    );
  expect(await read(owner)).toMatchObject({ body: "New wording." });
  expect(await read(restricted)).toMatchObject({
    body: published?.body,
    draft: null,
    resources: [],
    editAccess: "none",
  });
  expect(
    handlerFailure(
      await getDraft.handler(
        createTestHandlerContext<Parameters<typeof getDraft.handler>[0]>({
          ...context(restricted),
          params: { skillId },
        }),
      ),
    )?.code,
  ).toBe(404);
});

const firstShare = async (id: SkillId, reviewId: string) =>
  await share(owner, id, {
    reviewId,
    acknowledged: [],
    changes: [{ ...organization, tier: "edit", previous: null }],
  });

test.each(["text", "fields"] as const)(
  "first sharing requires publishing or discarding draft %s",
  async (kind) => {
    const id = await insertTestSkill(db, {
      organizationId,
      userId: owner.userId,
    });
    const { reviewId } = await review(id);
    const draft =
      kind === "text"
        ? { body: "Unpublished lease terms.", baseBodySha256: "a".repeat(64) }
        : {
            fields: { name: "New review", description: "Unpublished summary" },
          };
    await db
      .insert(agentSkillDrafts)
      .values({ organizationId, skillId: id, ...draft });
    const read = await preview(owner, id);
    const write = await firstShare(id, reviewId);
    expect([handlerFailure(read)?.code, handlerFailure(write)?.code]).toEqual([
      409, 409,
    ]);
    expect(
      await db
        .select({ scope: agentSkills.scope })
        .from(agentSkills)
        .where(eq(agentSkills.id, id)),
    ).toEqual([{ scope: "private" }]);
  },
);

test("a discarded draft leaves an empty row and permits first sharing", async () => {
  const id = await insertTestSkill(db, {
    organizationId,
    userId: owner.userId,
  });
  await db.insert(agentSkillDrafts).values({
    organizationId,
    skillId: id,
    fields: { description: "Not shared" },
  });
  const caller = { ...context(owner), params: { skillId: id } };
  const draft = await getDraft.handler(
    createTestHandlerContext<Parameters<typeof getDraft.handler>[0]>(caller),
  );
  if (!("copyVersion" in draft)) {
    throw new TypeError("Expected a draft");
  }
  const result = await discardDraft.handler(
    createTestHandlerContext<Parameters<typeof discardDraft.handler>[0]>({
      ...caller,
      body: { expectedCopyVersion: draft.copyVersion },
    }),
  );
  expect(handlerFailure(result)).toBeNull();
  expect(
    await db.$count(agentSkillDrafts, eq(agentSkillDrafts.skillId, id)),
  ).toBe(1);
  const { reviewId } = await review(id);
  expect(handlerFailure(await firstShare(id, reviewId))).toBeNull();
});

test("first sharing rechecks draft files when an inherited group can edit", async () => {
  expect(
    handlerFailure(await set(owner, { ...committee, skillId: null }, "edit")),
  ).toBeNull();
  const id = await insertTestSkill(db, {
    organizationId,
    userId: owner.userId,
  });
  const { reviewId } = await review(id);
  await db.insert(agentSkillDrafts).values({
    organizationId,
    skillId: id,
  });
  await db.insert(agentSkillDraftFiles).values({
    organizationId,
    skillId: id,
    path: "references/draft.md",
    content: "Draft",
    sizeBytes: 5,
  });
  const result = await share(owner, id, {
    reviewId,
    acknowledged: [],
    changes: [{ ...organization, tier: "view", previous: null }],
  });
  expect(handlerFailure(result)).toMatchObject(
    refused409(SKILL_ACCESS_ERROR.pendingDraft),
  );
  expect(handlerFailure(await preview(owner, id))).toMatchObject(
    refused409(SKILL_ACCESS_ERROR.pendingDraft),
  );
  expect(
    await db
      .select({ scope: agentSkills.scope })
      .from(agentSkills)
      .where(eq(agentSkills.id, id)),
  ).toEqual([{ scope: "private" }]);
});

test("listing proposals reports a skill deleted just before the revision read", async () => {
  const raced = actBeforeStatement(db, {
    matches: (statement) => statement.includes('"agent_skill_revisions"'),
    act: async (connection) =>
      await connection.delete(agentSkills).where(eq(agentSkills.id, skillId)),
  });
  const result = await listProposals.handler(
    createTestHandlerContext<Parameters<typeof listProposals.handler>[0]>({
      ...context(owner),
      safeDb: createSafeDb(raced.database, [], organizationId, owner.userId),
      params: { skillId },
    }),
  );
  expect(raced.acted()).toBe(true);
  expect(handlerFailure(result)).toMatchObject({
    code: 404,
    message: "Skill not found",
  });
});

test("listing proposals still fails for a visible skill without a revision", async () => {
  await db
    .delete(agentSkillRevisions)
    .where(eq(agentSkillRevisions.skillId, skillId));
  const result = await listProposals.handler(
    createTestHandlerContext<Parameters<typeof listProposals.handler>[0]>({
      ...context(owner),
      params: { skillId },
    }),
  );
  expect(handlerFailure(result)?.code).toBe(500);
});

test.each(["get", "list"] as const)(
  "a chat-only owner can only %s personal proposals on the current publication",
  async (method) => {
    const restricted = {
      ...owner,
      memberRole: authorizedMemberRole({
        role: "owner",
        credential: { type: "attenuated", permissions: { chat: ["create"] } },
      }),
    };
    const previous = await latestTestSkillRevisionId(db, skillId);
    await db
      .update(agentSkills)
      .set({ body: "Read the notice.", contentHash: "a".repeat(64) })
      .where(eq(agentSkills.id, skillId));
    const current = await latestTestSkillRevisionId(db, skillId);
    expect(current).not.toBe(previous);
    const propose = async (
      authorId: Actor["userId"],
      baseRevisionId: typeof current,
    ) => {
      const [row] = await db
        .insert(agentSkillProposals)
        .values({
          organizationId,
          skillId,
          authorId,
          baseRevisionId,
          body: "Consider this.",
        })
        .returning({ id: agentSkillProposals.id });
      if (!row) {
        throw new TypeError("Expected a proposal");
      }
      return row.id;
    };
    const old = await propose(owner.userId, previous);
    const other = await propose(reviewer.userId, current);
    const own = await propose(owner.userId, current);
    if (method === "list") {
      const response = await listProposals.handler(
        createTestHandlerContext<Parameters<typeof listProposals.handler>[0]>({
          ...context(restricted),
          params: { skillId },
        }),
      );
      expect(response).toMatchObject({ items: [{ id: own }] });
      return;
    }
    const get = async (proposalId: typeof own) =>
      await getProposal.handler(
        createTestHandlerContext<Parameters<typeof getProposal.handler>[0]>({
          ...context(restricted),
          params: { skillId, proposalId },
        }),
      );
    expect(await get(own)).toMatchObject({ id: own });
    expect([
      handlerFailure(await get(old))?.code,
      handlerFailure(await get(other))?.code,
    ]).toEqual([404, 404]);
  },
);

test("a credential without edit cannot list unpublished team skills", async () => {
  const id = await insertTestSkill(db, {
    organizationId,
    userId: owner.userId,
    scope: "team",
    publication: "unpublished",
  });
  const listed = async (actor: Actor) => {
    const result = await listSkills.handler(
      createTestHandlerContext<Parameters<typeof listSkills.handler>[0]>({
        ...context(actor),
        query: {},
      }),
    );
    if (!("installed" in result)) {
      throw new TypeError("Expected a skill list");
    }
    return result.installed.map((item) => item.id);
  };
  expect(await listed(owner)).toContain(id);
  const restricted = await listed({
    ...owner,
    memberRole: authorizedMemberRole({
      role: "owner",
      credential: { type: "attenuated", permissions: { chat: ["create"] } },
    }),
  });
  expect(restricted).toContain(skillId);
  expect(restricted).not.toContain(id);
});

test("sharing a team skill names the pending draft and requires a fresh review after each change", async () => {
  const before = await review(skillId);
  const grant = async (reviewId: string) =>
    await share(owner, skillId, {
      reviewId,
      acknowledged: [],
      changes: [{ ...committee, previous: null, tier: "edit" }],
    });
  await db
    .insert(agentSkillDrafts)
    .values({ organizationId, skillId, fields: { description: "New review" } });
  const pending = await review(skillId);
  const first = await grant(before.reviewId);
  expect(handlerFailure(first)?.code).toBe(409);
  expect(pending).toMatchObject({ hasDraft: true });
  expect(before).toMatchObject({ hasDraft: false });
  await db
    .update(agentSkillDrafts)
    .set({ fields: { description: "Another review" } })
    .where(eq(agentSkillDrafts.skillId, skillId));
  expect(handlerFailure(await grant(pending.reviewId))?.code).toBe(409);
  const current = await review(skillId);
  expect(handlerFailure(await grant(current.reviewId))).toBeNull();
});

test("a direct increase points to the Share window", async () => {
  const result = await setAccessDirect(
    owner,
    { ...committee, skillId },
    "edit",
  );
  expect(handlerFailure(result)).toMatchObject({
    code: 409,
    message: expect.stringContaining("Share window"),
  });
});

test("per-skill grants require review to add or raise access", async () => {
  const target = { ...committee, skillId };
  expect(
    handlerFailure(await setAccessDirect(owner, target, "edit"))?.code,
  ).toBe(409);
  expect(
    handlerFailure(
      await setAccessDirect(owner, { ...organization, skillId }, "admin"),
    )?.code,
  ).toBe(409);
  expect(handlerFailure(await set(owner, target, "edit"))).toBeNull();
  expect(
    handlerFailure(await setAccessDirect(owner, target, "admin"))?.code,
  ).toBe(409);
  expect(
    handlerFailure(await setAccessDirect(owner, target, "view")),
  ).toBeNull();
  expect(handlerFailure(await remove(owner, target))).toBeNull();
});

test("an existing scope loses private skills and their children upon departure", async () => {
  const id = await insertTestSkill(db, {
    organizationId,
    userId: reviewer.userId,
  });
  await db.insert(agentSkillResources).values({
    organizationId,
    skillId: id,
    path: "references/terms.md",
    content: "Terms",
    sizeBytes: 5,
  });
  const scoped = reviewerDb();
  const visible = async () =>
    await scoped(async (tx) => [
      await tx.$count(agentSkills, eq(agentSkills.id, id)),
      await tx.$count(agentSkillResources, eq(agentSkillResources.skillId, id)),
      await tx.$count(agentSkillRevisions, eq(agentSkillRevisions.skillId, id)),
      (
        await tx
          .update(agentSkills)
          .set({ enabled: false })
          .where(eq(agentSkills.id, id))
          .returning({ id: agentSkills.id })
      ).length,
    ]);
  expect(await visible()).toEqual([1, 1, 1, 1]);
  const departed = await db
    .delete(member)
    .where(eq(member.id, ids.memberA1org))
    .returning();
  try {
    expect(await visible()).toEqual([0, 0, 0, 0]);
  } finally {
    await db.insert(member).values(departed);
    // Removing the member also cascades to the review committee roster.
    await db
      .insert(organizationGroupMembers)
      .values({ organizationId, groupId, userId: reviewer.userId });
  }
});
