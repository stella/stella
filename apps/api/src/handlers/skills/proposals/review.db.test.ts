import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq, inArray, sql } from "drizzle-orm";

import { SKILL_PROPOSAL_REVIEW_REFUSAL_CODE } from "@stll/api-contract";

import { agentSkillProposals, agentSkills } from "@/api/db/schema";
import type { AgentSkillProposalStatus } from "@/api/db/schema";
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  handlerFailure,
  insertTestSkill,
  latestTestSkillRevisionId,
  skillHandlerContext,
} from "@/api/tests/helpers/agent-skill-db";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import reviewSkillProposal from "./review";

type ReviewContext = Parameters<typeof reviewSkillProposal.handler>[0];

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

const seedProposal = async (status: AgentSkillProposalStatus) => {
  const skillId = await insertTestSkill(testDb, {
    organizationId: ids.orgA,
    userId: ids.userA1,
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
    authorId: ids.userA1,
  });
  return { proposalId, skillId };
};

const review = async ({
  allowStale,
  decision,
  proposalId,
  skillId,
}: {
  allowStale?: boolean;
  decision: "accepted" | "rejected";
  proposalId: SafeId<"agentSkillProposal">;
  skillId: SafeId<"agentSkill">;
}) =>
  await reviewSkillProposal.handler(
    skillHandlerContext<ReviewContext>({
      testDb,
      organizationId: ids.orgA,
      userId: ids.userA1,
      body: allowStale === undefined ? { decision } : { decision, allowStale },
      params: { skillId, proposalId },
    }),
  );

const readState = async ({
  proposalId,
  skillId,
}: {
  proposalId: SafeId<"agentSkillProposal">;
  skillId: SafeId<"agentSkill">;
}) => {
  const [skill] = await testDb
    .select({ body: agentSkills.body })
    .from(agentSkills)
    .where(eq(agentSkills.id, skillId));
  const [proposal] = await testDb
    .select({ status: agentSkillProposals.status })
    .from(agentSkillProposals)
    .where(eq(agentSkillProposals.id, proposalId));
  return { body: skill?.body, status: proposal?.status };
};

describe("skill proposal review", () => {
  test("only a proposal up for review can be decided", async () => {
    for (const decision of ["accepted", "rejected"] as const) {
      const draft = await seedProposal("draft");

      const result = await review({ decision, ...draft });

      expect(handlerFailure(result)).toMatchObject({
        code: 409,
        refusal: SKILL_PROPOSAL_REVIEW_REFUSAL_CODE.notSubmitted,
      });
      expect(await readState(draft)).toEqual({
        body: "Original instructions.",
        status: "draft",
      });
    }
  });

  test("a proposal another reviewer decided cannot be decided again", async () => {
    for (const first of ["accepted", "rejected"] as const) {
      for (const second of ["accepted", "rejected"] as const) {
        const proposed = await seedProposal("proposed");
        expect(
          handlerFailure(await review({ decision: first, ...proposed })),
        ).toBeNull();
        const decided = await readState(proposed);

        const result = await review({ decision: second, ...proposed });

        expect(handlerFailure(result)).toMatchObject({
          code: 409,
          refusal: SKILL_PROPOSAL_REVIEW_REFUSAL_CODE.alreadyDecided,
        });
        expect(await readState(proposed)).toEqual(decided);
        expect(decided.status).toBe(first);
      }
    }
  });

  test("a proposal whose skill moved on is accepted only when stale is allowed", async () => {
    const proposed = await seedProposal("proposed");
    const baseRevisionId = await latestTestSkillRevisionId(
      testDb,
      proposed.skillId,
    );
    await testDb.transaction(async (tx) => {
      // Lands as its own revision, as a save by another member does.
      await tx.execute(
        sql`SET LOCAL app.agent_skill_revision_mode = 'isolated'`,
      );
      await tx
        .update(agentSkills)
        .set({ body: "Edited instructions." })
        .where(eq(agentSkills.id, proposed.skillId));
    });
    expect(await latestTestSkillRevisionId(testDb, proposed.skillId)).not.toBe(
      baseRevisionId,
    );

    const refused = await review({ decision: "accepted", ...proposed });

    expect(handlerFailure(refused)).toMatchObject({
      code: 409,
      refusal: SKILL_PROPOSAL_REVIEW_REFUSAL_CODE.baseChanged,
    });
    expect(await readState(proposed)).toEqual({
      body: "Edited instructions.",
      status: "proposed",
    });

    const accepted = await review({
      decision: "accepted",
      allowStale: true,
      ...proposed,
    });

    expect(handlerFailure(accepted)).toBeNull();
    expect(await readState(proposed)).toEqual({
      body: "Proposed instructions.",
      status: "accepted",
    });
  });

  test("accepting a proposed change writes its body to the skill", async () => {
    const proposed = await seedProposal("proposed");

    const result = await review({ decision: "accepted", ...proposed });

    expect(handlerFailure(result)).toBeNull();
    expect(await readState(proposed)).toEqual({
      body: "Proposed instructions.",
      status: "accepted",
    });
  });
});
