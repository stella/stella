import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq, inArray, sql } from "drizzle-orm";

import {
  SKILL_PROPOSAL_REVIEW_REFUSAL_CODE,
  SKILL_PROPOSAL_SELF_REVIEW_CODE,
  SKILL_PROPOSAL_TAKE_OVER_REFUSAL_CODE,
} from "@stll/api-contract";
import type { roles } from "@stll/permissions";

import {
  agentSkillDrafts,
  agentSkillGrants,
  agentSkillProposals,
  agentSkills,
} from "@/api/db/schema";
import type { AgentSkillProposalStatus } from "@/api/db/schema";
import { auditedSkillBody } from "@/api/lib/agent-skills/audited-body";
import type { AuditEvent } from "@/api/lib/audit-log";
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  handlerFailure,
  insertTestSkill,
  latestTestSkillRevisionId,
  proposalBase,
  skillBase,
  skillHandlerContext,
} from "@/api/tests/helpers/agent-skill-db";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import discardSkillDraft from "./draft/delete";
import getSkillProposal from "./proposals/get";
import reviewSkillProposal from "./proposals/review";
import updateSkill from "./update";

type UpdateContext = Parameters<typeof updateSkill.handler>[0];
type GetContext = Parameters<typeof getSkillProposal.handler>[0];
type ReviewContext = Parameters<typeof reviewSkillProposal.handler>[0];
type DiscardContext = Parameters<typeof discardSkillDraft.handler>[0];

const PUBLISHED = "Original instructions.";
const PROPOSED = "Proposed instructions.";

let testDb: TestDatabase;
let ids: TestIds;
const skillIds: SafeId<"agentSkill">[] = [];

beforeAll(async () => {
  const fixture = await getRlsFixture();
  testDb = fixture.testDb;
  ids = fixture.ids;
});

afterAll(async () => {
  if (skillIds.length > 0) {
    await testDb.delete(agentSkills).where(inArray(agentSkills.id, skillIds));
  }
  await releaseRlsFixture();
});

type Actor = {
  organizationId?: SafeId<"organization">;
  role: keyof typeof roles;
  userId: SafeId<"user">;
};
const owner = (): Actor => ({ userId: ids.userAdmin, role: "owner" });
const member = (): Actor => ({ userId: ids.userA1, role: "member" });
const stranger = (): Actor => ({
  organizationId: ids.orgB,
  userId: ids.userB1,
  role: "owner",
});

type ProposalRef = {
  proposalId: SafeId<"agentSkillProposal">;
  skillId: SafeId<"agentSkill">;
};

type SeedOptions = {
  authorId?: SafeId<"user">;
  body?: string;
  origin?: "authored" | "bundled";
  publication?: "published" | "unpublished";
  status?: AgentSkillProposalStatus;
};

const seedProposal = async ({
  authorId = ids.userAdmin,
  body = PROPOSED,
  origin = "authored",
  publication = "published",
  status = "draft",
}: SeedOptions = {}): Promise<ProposalRef> => {
  const skillId = await insertTestSkill(testDb, {
    organizationId: ids.orgA,
    userId: ids.userAdmin,
    scope: "team",
    body: PUBLISHED,
    origin,
    publication,
  });
  skillIds.push(skillId);
  const proposalId = toSafeId<"agentSkillProposal">(Bun.randomUUIDv7());
  await testDb.insert(agentSkillProposals).values({
    id: proposalId,
    organizationId: ids.orgA,
    skillId,
    baseRevisionId: await latestTestSkillRevisionId(testDb, skillId),
    body,
    status,
    authorId,
    ...(status === "rejected"
      ? { decidedAt: new Date("2026-01-01T00:00:00.000Z") }
      : {}),
  });
  return { proposalId, skillId };
};

type TakeOverOptions = {
  actor?: Actor;
  auditEvents?: AuditEvent[];
  extra?: { body?: string; enabled?: boolean };
  /** The versions the caller read, when others wrote since. */
  read?: { copyVersion: string; updatedAt: string };
};

const readVersions = async ({ proposalId, skillId }: ProposalRef) => ({
  copyVersion: await skillBase(testDb, skillId),
  updatedAt: await proposalBase(testDb, proposalId),
});

const takeOver = async (
  ref: ProposalRef,
  { actor = owner(), auditEvents = [], extra = {}, read }: TakeOverOptions = {},
) => {
  const { copyVersion, updatedAt } = read ?? (await readVersions(ref));
  return await updateSkill.handler(
    skillHandlerContext<UpdateContext>({
      testDb,
      organizationId: ids.orgA,
      ...actor,
      auditEvents,
      body: {
        ...extra,
        expectedCopyVersion: copyVersion,
        proposal: { id: ref.proposalId, expectedUpdatedAt: updatedAt },
      },
      params: { skillId: ref.skillId },
    }),
  );
};

const editDraft = async (skillId: SafeId<"agentSkill">, body: string) => {
  const result = await updateSkill.handler(
    skillHandlerContext<UpdateContext>({
      testDb,
      organizationId: ids.orgA,
      ...owner(),
      body: { body, expectedCopyVersion: await skillBase(testDb, skillId) },
      params: { skillId },
    }),
  );
  expect(handlerFailure(result)).toBeNull();
};

const publishText = async (skillId: SafeId<"agentSkill">, body: string) => {
  await testDb.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL app.agent_skill_revision_mode = 'isolated'`);
    await tx
      .update(agentSkills)
      .set({ body })
      .where(eq(agentSkills.id, skillId));
  });
};

const readState = async ({ proposalId, skillId }: ProposalRef) => {
  const [skill] = await testDb
    .select({
      draft: agentSkillDrafts.body,
      enabled: agentSkills.enabled,
      publication: agentSkills.publication,
      published: agentSkills.body,
    })
    .from(agentSkills)
    .leftJoin(agentSkillDrafts, eq(agentSkillDrafts.skillId, agentSkills.id))
    .where(eq(agentSkills.id, skillId));
  const [proposal] = await testDb
    .select({ status: agentSkillProposals.status })
    .from(agentSkillProposals)
    .where(eq(agentSkillProposals.id, proposalId));
  return {
    ...skill,
    revisionId: await latestTestSkillRevisionId(testDb, skillId),
    status: proposal?.status,
  };
};

const shownTakeOver = async (ref: ProposalRef, actor: Actor = owner()) => {
  const proposal = await getSkillProposal.handler(
    skillHandlerContext<GetContext>({
      testDb,
      organizationId: ids.orgA,
      ...actor,
      params: ref,
    }),
  );
  expect(handlerFailure(proposal)).toBeNull();
  return "takeOver" in proposal ? proposal.takeOver : undefined;
};

test("the proposed text goes into the draft and nothing is published", async () => {
  for (const status of ["draft", "proposed"] as const) {
    const ref = await seedProposal({ status });
    const before = await readState(ref);
    const auditEvents: AuditEvent[] = [];
    expect(await shownTakeOver(ref)).toBe("available");

    expect(handlerFailure(await takeOver(ref, { auditEvents }))).toBeNull();

    expect(await readState(ref)).toEqual({ ...before, draft: PROPOSED });
    expect(await shownTakeOver(ref)).toBe("taken");
    expect(auditEvents).toHaveLength(1);
    expect(auditEvents.at(0)).toMatchObject({
      resourceId: ref.skillId,
      changes: {
        body: {
          old: auditedSkillBody(PUBLISHED),
          new: auditedSkillBody(PROPOSED),
        },
      },
      metadata: { proposalId: ref.proposalId },
    });

    // Asking again changes nothing and leaves no second record.
    expect(handlerFailure(await takeOver(ref, { auditEvents }))).toBeNull();
    expect(auditEvents).toHaveLength(1);
  }
});

test("an author still cannot accept their own proposal after taking it over", async () => {
  const ref = await seedProposal({ status: "proposed" });
  expect(handlerFailure(await takeOver(ref))).toBeNull();
  const taken = await readState(ref);

  const accepted = await reviewSkillProposal.handler(
    skillHandlerContext<ReviewContext>({
      testDb,
      organizationId: ids.orgA,
      ...owner(),
      body: { decision: "accepted" },
      params: ref,
    }),
  );

  expect(handlerFailure(accepted)).toMatchObject({
    code: 403,
    refusal: SKILL_PROPOSAL_SELF_REVIEW_CODE,
  });
  expect(await readState(ref)).toEqual(taken);
  expect(taken).toMatchObject({ published: PUBLISHED, status: "proposed" });
});

test("taking over never publishes a skill nobody has published", async () => {
  const ref = await seedProposal({ publication: "unpublished" });
  const before = await readState(ref);

  const combined = await takeOver(ref, { extra: { enabled: true } });
  expect(handlerFailure(combined)).toMatchObject({ code: 400 });
  expect(await readState(ref)).toEqual(before);

  expect(handlerFailure(await takeOver(ref))).toBeNull();
  expect(await readState(ref)).toMatchObject({
    enabled: false,
    publication: "unpublished",
    published: PROPOSED,
    status: "draft",
  });
});

test("a caller cannot send another text along with the proposal", async () => {
  const ref = await seedProposal();
  const before = await readState(ref);
  expect(
    handlerFailure(await takeOver(ref, { extra: { body: "Something else." } })),
  ).toMatchObject({ code: 400 });
  expect(await readState(ref)).toEqual(before);
});

test("a member who may not edit the skill can neither take over nor learn of the draft", async () => {
  const ref = await seedProposal({ authorId: ids.userA1 });
  await editDraft(ref.skillId, "Somebody's unfinished text.");
  const before = await readState(ref);

  expect(await shownTakeOver(ref, member())).toBeNull();
  expect(
    handlerFailure(await takeOver(ref, { actor: member() })),
  ).toMatchObject({ code: 403 });
  expect(await readState(ref)).toEqual(before);
});

test("a member granted editing sees whether the draft takes the text and takes it over", async () => {
  const ref = await seedProposal();
  const hidden = await getSkillProposal.handler(
    skillHandlerContext<GetContext>({
      testDb,
      organizationId: ids.orgA,
      ...member(),
      params: ref,
    }),
  );
  expect(handlerFailure(hidden)).toMatchObject({ code: 404 });
  await testDb.insert(agentSkillGrants).values({
    organizationId: ids.orgA,
    skillId: ref.skillId,
    tier: "edit",
    granteeType: "user",
    granteeUserId: member().userId,
  });
  const before = await readState(ref);

  expect(await shownTakeOver(ref, member())).toBe("available");
  expect(handlerFailure(await takeOver(ref, { actor: member() }))).toBeNull();
  expect(await readState(ref)).toEqual({ ...before, draft: PROPOSED });
});

test("an author who lost access to the skill reaches their proposal no more", async () => {
  const ref = await seedProposal({ authorId: member().userId });
  await testDb
    .delete(agentSkillGrants)
    .where(eq(agentSkillGrants.skillId, ref.skillId));
  const before = await readState(ref);

  const read = await getSkillProposal.handler(
    skillHandlerContext<GetContext>({
      testDb,
      organizationId: ids.orgA,
      ...member(),
      params: ref,
    }),
  );
  expect(handlerFailure(read)).toMatchObject({ code: 404 });
  expect(
    handlerFailure(await takeOver(ref, { actor: member() })),
  ).toMatchObject({ code: 404 });
  expect(await readState(ref)).toEqual(before);
});

test("another organization reaches neither the proposal nor the skill", async () => {
  const ref = await seedProposal();
  const before = await readState(ref);

  const read = await getSkillProposal.handler(
    skillHandlerContext<GetContext>({
      testDb,
      organizationId: ids.orgB,
      userId: ids.userB1,
      params: ref,
    }),
  );
  expect(handlerFailure(read)).toMatchObject({ code: 404 });
  expect(
    handlerFailure(await takeOver(ref, { actor: stranger() })),
  ).toMatchObject({ code: 404 });
  expect(await readState(ref)).toEqual(before);
});

test("a skill shipped with stella takes no text over", async () => {
  const ref = await seedProposal({ origin: "bundled" });
  const before = await readState(ref);

  expect(await shownTakeOver(ref)).toBeNull();
  expect(handlerFailure(await takeOver(ref))).toMatchObject({ code: 403 });
  expect(await readState(ref)).toEqual(before);
});

test("a draft with other instructions is kept", async () => {
  // Also when the proposal itself changes nothing.
  for (const { body, refusal, shown } of [
    {
      body: PROPOSED,
      refusal: SKILL_PROPOSAL_REVIEW_REFUSAL_CODE.draftChanged,
      shown: "draft_changed",
    },
    {
      body: PUBLISHED,
      refusal: SKILL_PROPOSAL_TAKE_OVER_REFUSAL_CODE.unchanged,
      shown: "unchanged",
    },
  ] as const) {
    const ref = await seedProposal({ body });
    await editDraft(ref.skillId, "Somebody's unfinished text.");
    const before = await readState(ref);
    expect(await shownTakeOver(ref)).toBe(shown);

    const refused = handlerFailure(await takeOver(ref));

    expect(refused?.code).toBe(409);
    expect(refused?.refusal).toBe(refusal);
    expect(await readState(ref)).toEqual(before);
    expect(before.draft).toBe("Somebody's unfinished text.");
  }
});

test("a draft saved after the caller read the skill is kept", async () => {
  const ref = await seedProposal();
  const read = await readVersions(ref);
  await editDraft(ref.skillId, "Saved a moment earlier.");
  const before = await readState(ref);

  expect(handlerFailure(await takeOver(ref, { read }))).toMatchObject({
    code: 409,
    refusal: "version_conflict",
  });
  expect(await readState(ref)).toEqual(before);
});

test("a proposal edited since the caller read it is not taken over", async () => {
  const ref = await seedProposal();
  const read = await readVersions(ref);
  await testDb
    .update(agentSkillProposals)
    .set({ body: "Reworded." })
    .where(eq(agentSkillProposals.id, ref.proposalId));

  expect(handlerFailure(await takeOver(ref, { read }))).toMatchObject({
    code: 409,
    refusal: "version_conflict",
  });
  expect((await readState(ref)).draft).toBeNull();
});

test("instructions published since are not replaced", async () => {
  const ref = await seedProposal();
  await publishText(ref.skillId, "Published meanwhile.");
  const before = await readState(ref);
  expect(await shownTakeOver(ref)).toBe("base_changed");

  expect(handlerFailure(await takeOver(ref))).toMatchObject({
    code: 409,
    refusal: SKILL_PROPOSAL_REVIEW_REFUSAL_CODE.baseChanged,
  });
  expect(await readState(ref)).toEqual(before);
});

test("a decided proposal is not taken over", async () => {
  const ref = await seedProposal({ status: "rejected" });
  const before = await readState(ref);
  expect(await shownTakeOver(ref)).toBe("decided");

  expect(handlerFailure(await takeOver(ref))).toMatchObject({
    code: 409,
    refusal: SKILL_PROPOSAL_REVIEW_REFUSAL_CODE.alreadyDecided,
  });
  expect(await readState(ref)).toEqual(before);
});

test("a proposal of another skill is not found", async () => {
  const ref = await seedProposal();
  const other = await seedProposal();
  const before = await readState(ref);

  expect(
    handlerFailure(
      await takeOver({ proposalId: other.proposalId, skillId: ref.skillId }),
    ),
  ).toMatchObject({ code: 404 });
  expect(await readState(ref)).toEqual(before);
});

test("discarding the draft undoes it and the proposal can be taken over again", async () => {
  const ref = await seedProposal();
  expect(handlerFailure(await takeOver(ref))).toBeNull();

  const discarded = await discardSkillDraft.handler(
    skillHandlerContext<DiscardContext>({
      testDb,
      organizationId: ids.orgA,
      ...owner(),
      body: { expectedCopyVersion: await skillBase(testDb, ref.skillId) },
      params: { skillId: ref.skillId },
    }),
  );

  expect(handlerFailure(discarded)).toBeNull();
  expect(await readState(ref)).toMatchObject({
    published: PUBLISHED,
    status: "draft",
  });
  expect(await shownTakeOver(ref)).toBe("available");
});
