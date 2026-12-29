import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq, inArray, sql } from "drizzle-orm";

import {
  API_VERSION_CONFLICT_ERROR_CODE,
  SKILL_PROPOSAL_REVIEW_REFUSAL_CODE,
  SKILL_PROPOSAL_SELF_REVIEW_CODE,
} from "@stll/api-contract";
import type { roles } from "@stll/permissions";
import { createTestClock } from "@stll/test-kit";

import { member, user } from "@/api/db/auth-schema";
import {
  agentSkillGrants,
  agentSkillProposals,
  agentSkills,
} from "@/api/db/schema";
import type { AgentSkillProposalStatus } from "@/api/db/schema";
import type { AuditEvent } from "@/api/lib/audit-log";
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  handlerFailure,
  insertTestSkill,
  latestTestSkillRevisionId,
  proposalBase,
  skillHandlerContext,
} from "@/api/tests/helpers/agent-skill-db";
import {
  mintAuthProviderId,
  mintAuthProviderIdValue,
} from "@/api/tests/helpers/auth-provider-id";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import updateSkillProposalBase from "./base/update";
import getSkillProposal from "./get";
import reviewSkillProposal from "./review";

type ReviewContext = Parameters<typeof reviewSkillProposal.handler>[0];
type BaseContext = Parameters<typeof updateSkillProposalBase.handler>[0];
type GetContext = Parameters<typeof getSkillProposal.handler>[0];

/**
 * A team skill owned by the organization owner. Its managers are the owner
 * and a second admin; the fixture's members propose but cannot manage it.
 */
let testDb: TestDatabase;
let ids: TestIds;
const skillIds: SafeId<"agentSkill">[] = [];
const secondAdminId = mintAuthProviderId<"user">();
const secondAdminMembershipId = mintAuthProviderIdValue();
const clock = createTestClock();

beforeAll(async () => {
  const fixture = await getRlsFixture();
  testDb = fixture.testDb;
  ids = fixture.ids;
  await testDb.insert(user).values({
    id: secondAdminId,
    name: "Second Manager",
    email: `${secondAdminId}@example.test`,
  });
  await testDb.insert(member).values({
    id: secondAdminMembershipId,
    organizationId: ids.orgA,
    userId: secondAdminId,
    role: "admin",
    createdAt: new Date(clock.now()),
  });
});

afterAll(async () => {
  if (skillIds.length > 0) {
    await testDb.delete(agentSkills).where(inArray(agentSkills.id, skillIds));
  }
  await testDb.delete(member).where(eq(member.id, secondAdminMembershipId));
  await testDb.delete(user).where(eq(user.id, secondAdminId));
  await releaseRlsFixture();
});

type Actor = { userId: SafeId<"user">; role: keyof typeof roles };

const owner = (): Actor => ({ userId: ids.userAdmin, role: "owner" });
const secondAdmin = (): Actor => ({ userId: secondAdminId, role: "admin" });
const author = (): Actor => ({ userId: ids.userA1, role: "member" });
const otherMember = (): Actor => ({ userId: ids.userA2, role: "member" });

type ProposalRef = {
  proposalId: SafeId<"agentSkillProposal">;
  skillId: SafeId<"agentSkill">;
};

const seedProposal = async (
  status: AgentSkillProposalStatus,
  authorId: SafeId<"user"> = ids.userA1,
): Promise<ProposalRef> => {
  const skillId = await insertTestSkill(testDb, {
    organizationId: ids.orgA,
    userId: ids.userAdmin,
    scope: "team",
    body: "Original instructions.",
  });
  skillIds.push(skillId);
  const proposalId = toSafeId<"agentSkillProposal">(Bun.randomUUIDv7());
  await testDb.insert(agentSkillProposals).values({
    id: proposalId,
    organizationId: ids.orgA,
    skillId,
    baseRevisionId: await latestTestSkillRevisionId(testDb, skillId),
    body: "Proposed instructions.",
    status,
    authorId,
  });
  return { proposalId, skillId };
};

const grantAuthorEdit = async (skillId: ProposalRef["skillId"]) => {
  await testDb.insert(agentSkillGrants).values({
    organizationId: ids.orgA,
    skillId,
    granteeType: "user",
    granteeUserId: ids.userA1,
    tier: "edit",
    createdBy: ids.userAdmin,
  });
};
/** Saves the skill as its own revision, as an edit by another member does. */
const editSkill = async (skillId: SafeId<"agentSkill">, body: string) => {
  const before = await latestTestSkillRevisionId(testDb, skillId);
  await testDb.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL app.agent_skill_revision_mode = 'isolated'`);
    await tx
      .update(agentSkills)
      .set({ body })
      .where(eq(agentSkills.id, skillId));
  });
  expect(await latestTestSkillRevisionId(testDb, skillId)).not.toBe(before);
};

const review = async (
  { proposalId, skillId }: ProposalRef,
  decision: "accepted" | "rejected" | "scheduled",
  { userId, role }: Actor = owner(),
  expectedUpdatedAt?: string,
) =>
  await reviewSkillProposal.handler(
    skillHandlerContext<ReviewContext>({
      testDb,
      organizationId: ids.orgA,
      userId,
      role,
      body:
        expectedUpdatedAt === undefined
          ? { decision }
          : { decision, expectedUpdatedAt },
      params: { skillId, proposalId },
    }),
  );

const updateBase = async (
  { proposalId, skillId }: ProposalRef,
  { userId, role }: Actor,
  {
    organizationId = ids.orgA,
    expectedUpdatedAt,
    auditEvents = [],
  }: {
    organizationId?: SafeId<"organization">;
    expectedUpdatedAt?: string;
    auditEvents?: AuditEvent[];
  } = {},
) =>
  await updateSkillProposalBase.handler(
    skillHandlerContext<BaseContext>({
      testDb,
      organizationId,
      userId,
      role,
      auditEvents,
      body: {
        expectedUpdatedAt:
          expectedUpdatedAt ?? (await proposalBase(testDb, proposalId)),
      },
      params: { skillId, proposalId },
    }),
  );

const readState = async ({ proposalId, skillId }: ProposalRef) => {
  const [skill] = await testDb
    .select({ body: agentSkills.body })
    .from(agentSkills)
    .where(eq(agentSkills.id, skillId));
  const [proposal] = await testDb
    .select({
      status: agentSkillProposals.status,
      baseRevisionId: agentSkillProposals.baseRevisionId,
    })
    .from(agentSkillProposals)
    .where(eq(agentSkillProposals.id, proposalId));
  return {
    body: skill?.body,
    status: proposal?.status,
    baseRevisionId: proposal?.baseRevisionId,
  };
};

describe("skill proposal review", () => {
  test("only a proposal up for review can be decided", async () => {
    for (const decision of ["accepted", "rejected"] as const) {
      const draft = await seedProposal("draft");
      const before = await readState(draft);

      const result = await review(draft, decision);

      expect(handlerFailure(result)).toMatchObject({
        code: 409,
        refusal: SKILL_PROPOSAL_REVIEW_REFUSAL_CODE.notSubmitted,
      });
      expect(await readState(draft)).toEqual(before);
      expect(before).toMatchObject({
        body: "Original instructions.",
        status: "draft",
      });
    }
  });

  test("a proposal another reviewer decided cannot be decided again", async () => {
    for (const first of ["accepted", "rejected"] as const) {
      for (const second of ["accepted", "rejected"] as const) {
        const proposed = await seedProposal("proposed");
        expect(handlerFailure(await review(proposed, first))).toBeNull();
        const decided = await readState(proposed);

        const result = await review(proposed, second, secondAdmin());

        expect(handlerFailure(result)).toMatchObject({
          code: 409,
          refusal: SKILL_PROPOSAL_REVIEW_REFUSAL_CODE.alreadyDecided,
        });
        expect(await readState(proposed)).toEqual(decided);
        expect(decided.status).toBe(first);
      }
    }
  });

  test("the author of a proposal cannot accept it, another manager can", async () => {
    const proposed = await seedProposal("proposed", ids.userAdmin);
    const before = await readState(proposed);

    const refused = await review(proposed, "accepted", owner());

    expect(handlerFailure(refused)).toMatchObject({
      code: 403,
      refusal: SKILL_PROPOSAL_SELF_REVIEW_CODE,
    });
    expect(await readState(proposed)).toEqual(before);

    const accepted = await review(proposed, "accepted", secondAdmin());

    expect(handlerFailure(accepted)).toBeNull();
    expect(await readState(proposed)).toMatchObject({
      body: "Proposed instructions.",
      status: "accepted",
    });
  });

  test("a member who may read the skill but not manage it cannot decide a proposal", async () => {
    const proposed = await seedProposal("proposed");
    const before = await readState(proposed);

    for (const decision of ["accepted", "rejected", "scheduled"] as const) {
      const refused = await review(proposed, decision, otherMember());

      expect(handlerFailure(refused)).toMatchObject({
        code: 403,
        message: "Forbidden",
      });
    }
    expect(await readState(proposed)).toEqual(before);
  });

  test("an author who manages the skill may still reject their own proposal", async () => {
    const proposed = await seedProposal("proposed", ids.userAdmin);

    const rejected = await review(proposed, "rejected", owner());

    expect(handlerFailure(rejected)).toBeNull();
    expect(await readState(proposed)).toMatchObject({
      body: "Original instructions.",
      status: "rejected",
    });
  });

  test("a proposal whose skill moved on is accepted only after it is updated to the current version", async () => {
    const proposed = await seedProposal("proposed");
    await editSkill(proposed.skillId, "Edited instructions.");
    const stale = await readState(proposed);

    const refused = await review(proposed, "accepted");

    expect(handlerFailure(refused)).toMatchObject({
      code: 409,
      refusal: SKILL_PROPOSAL_REVIEW_REFUSAL_CODE.baseChanged,
    });
    expect(await readState(proposed)).toEqual(stale);
    expect(stale).toMatchObject({
      body: "Edited instructions.",
      status: "proposed",
    });

    expect(handlerFailure(await updateBase(proposed, author()))).toMatchObject({
      code: 404,
    });
    expect(await readState(proposed)).toEqual(stale);
    await grantAuthorEdit(proposed.skillId);
    const auditEvents: AuditEvent[] = [];
    const expectedUpdatedAt = await proposalBase(testDb, proposed.proposalId);
    const updated = await updateBase(proposed, author(), {
      auditEvents,
      expectedUpdatedAt,
    });
    const updatedAt = await proposalBase(testDb, proposed.proposalId);
    expect(updated).toMatchObject({ updatedAt: expect.any(Date) });
    expect(
      handlerFailure(
        await updateBase(proposed, author(), { expectedUpdatedAt }),
      ),
    ).toMatchObject({ code: 409 });
    expect(
      await updateBase(proposed, author(), { expectedUpdatedAt: updatedAt }),
    ).toEqual(updated);

    expect(handlerFailure(updated)).toBeNull();
    const current = await latestTestSkillRevisionId(testDb, proposed.skillId);
    expect(current).not.toBe(stale.baseRevisionId);
    expect(await readState(proposed)).toEqual({
      ...stale,
      baseRevisionId: current,
    });
    expect(auditEvents).toMatchObject([
      {
        resourceId: proposed.proposalId,
        changes: {
          baseRevisionId: { old: stale.baseRevisionId, new: current },
        },
      },
    ]);

    // The reviewer's diff now runs against the edited body, so the newer
    // edit the proposal would undo shows before anyone accepts it.
    const read = await getSkillProposal.handler(
      skillHandlerContext<GetContext>({
        testDb,
        organizationId: ids.orgA,
        userId: ids.userAdmin,
        params: proposed,
      }),
    );
    expect(read).toMatchObject({
      baseBody: "Edited instructions.",
      baseIsCurrent: true,
      body: "Proposed instructions.",
    });

    const accepted = await review(proposed, "accepted");

    expect(handlerFailure(accepted)).toBeNull();
    expect(await readState(proposed)).toMatchObject({
      body: "Proposed instructions.",
      status: "accepted",
    });
  });

  test("a manager may update someone else's proposal to the current version", async () => {
    const proposed = await seedProposal("draft");
    await editSkill(proposed.skillId, "Edited instructions.");

    const updated = await updateBase(proposed, secondAdmin());

    expect(handlerFailure(updated)).toBeNull();
    expect((await readState(proposed)).baseRevisionId).toBe(
      await latestTestSkillRevisionId(testDb, proposed.skillId),
    );
  });

  test("a decided proposal cannot be updated to the current version", async () => {
    for (const decision of ["accepted", "rejected"] as const) {
      const proposed = await seedProposal("proposed");
      expect(handlerFailure(await review(proposed, decision))).toBeNull();
      await editSkill(proposed.skillId, `Edited after ${decision}.`);
      await grantAuthorEdit(proposed.skillId);
      const decided = await readState(proposed);

      const result = await updateBase(proposed, author());

      expect(handlerFailure(result)).toMatchObject({
        code: 409,
        refusal: SKILL_PROPOSAL_REVIEW_REFUSAL_CODE.alreadyDecided,
      });
      expect(await readState(proposed)).toEqual(decided);
    }
  });

  test("a stale proposal is hidden from other readers and organizations", async () => {
    const proposed = await seedProposal("proposed");
    await editSkill(proposed.skillId, "Edited instructions.");
    const stale = await readState(proposed);

    const forbidden = await updateBase(proposed, otherMember());
    const otherOrganization = await updateBase(
      proposed,
      { userId: ids.userB1, role: "owner" },
      { organizationId: ids.orgB },
    );

    expect(handlerFailure(forbidden)).toMatchObject({ code: 404 });
    expect(handlerFailure(otherOrganization)).toMatchObject({ code: 404 });
    expect(await readState(proposed)).toEqual(stale);
  });

  test("accepting refuses a stale proposal timestamp after another user updates its base", async () => {
    const proposed = await seedProposal("proposed");
    const seenAt = await proposalBase(testDb, proposed.proposalId);
    await editSkill(proposed.skillId, "Edited instructions.");
    expect(
      handlerFailure(await updateBase(proposed, secondAdmin())),
    ).toBeNull();
    const afterBaseUpdate = await readState(proposed);

    const refused = await review(proposed, "accepted", owner(), seenAt);

    expect(handlerFailure(refused)).toMatchObject({
      code: 409,
      refusal: API_VERSION_CONFLICT_ERROR_CODE,
    });
    expect(await readState(proposed)).toEqual(afterBaseUpdate);
  });

  test("scheduling a current ordinary proposal refuses without recommending a base update", async () => {
    const proposed = await seedProposal("proposed");
    const before = await readState(proposed);

    const refused = await review(proposed, "scheduled", owner());

    const failure = handlerFailure(refused);
    expect(failure).toMatchObject({
      code: 409,
      refusal: SKILL_PROPOSAL_REVIEW_REFUSAL_CODE.baseChanged,
    });
    expect(failure?.message).not.toContain("Update the proposal");
    expect(await readState(proposed)).toEqual(before);
  });
});
