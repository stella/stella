import { eq, sql } from "drizzle-orm";
import * as v from "valibot";

import {
  agentSkillGrants,
  agentSkillProposals,
  agentSkillRevisions,
  agentSkills,
} from "@/api/db/schema";
import listComments from "@/api/handlers/skills/comments/list";
import getSkill from "@/api/handlers/skills/get";
import getProposal from "@/api/handlers/skills/proposals/get";
import listProposals from "@/api/handlers/skills/proposals/list";
import type { AUDIT_ACTION } from "@/api/lib/audit-log";
import { AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import {
  insertTestSkill,
  latestTestSkillRevisionId,
  proposalBase,
} from "@/api/tests/helpers/agent-skill-db";
import type { rlsActors } from "@/api/tests/helpers/rls-actors";
import { shownBy } from "@/api/tests/helpers/rls-actors";

type Actors = Awaited<ReturnType<typeof rlsActors>>;
type Colleague = "lawyer" | "owner";
type Action = Extract<
  (typeof AUDIT_ACTION)[keyof typeof AUDIT_ACTION],
  "create" | "review" | "update"
>;

export const SKILL_BODY = "Check the notice period.";

const shownProposal = v.object({
  id: v.string(),
  baseBody: v.string(),
  baseIsCurrent: v.boolean(),
  body: v.string(),
  summary: v.string(),
  status: v.string(),
  authorId: v.nullable(v.string()),
  reviewerId: v.nullable(v.string()),
});
const shownComments = v.object({
  items: v.array(
    v.object({
      id: v.string(),
      revisionId: v.string(),
      proposalId: v.nullable(v.string()),
      anchorText: v.string(),
      body: v.string(),
      authorId: v.nullable(v.string()),
    }),
  ),
});

/** A skill the first firm shares, its proposals and its comments, as the
 *  people who may open it see them. */
export const teamSkill = async (actors: Actors) => {
  const { people, request, eventsAbout, testDb } = actors;
  const { organizationId, userId: ownerId } = people.owner;
  const skillId = await insertTestSkill(testDb, {
    organizationId,
    userId: ownerId,
    scope: "team",
    body: SKILL_BODY,
  });
  const revisionId = await latestTestSkillRevisionId(testDb, skillId);

  const propose = async (
    by: Colleague,
    status: "draft" | "proposed",
    body = `${SKILL_BODY} Then the address.`,
  ) => {
    const id = createSafeId<"agentSkillProposal">();
    await testDb.insert(agentSkillProposals).values({
      id,
      organizationId,
      skillId,
      baseRevisionId: revisionId,
      body,
      summary: "Address",
      status,
      authorId: people[by].userId,
    });
    return id;
  };
  /** The proposal as it stands before anybody decides it. */
  const proposal = (
    id: string,
    by: Colleague,
    status: "draft" | "proposed",
    body = `${SKILL_BODY} Then the address.`,
  ) => ({
    id,
    baseBody: SKILL_BODY,
    baseIsCurrent: true,
    body,
    summary: "Address",
    status,
    authorId: people[by].userId,
    reviewerId: null,
  });
  /** Someone else saves the skill, which gives it a newer revision. */
  const editSkill = async (body: string) => {
    await testDb.transaction(async (tx) => {
      await tx.execute(
        sql`SET LOCAL app.agent_skill_revision_mode = 'isolated'`,
      );
      await tx
        .update(agentSkills)
        .set({ body })
        .where(eq(agentSkills.id, skillId));
    });
    return await latestTestSkillRevisionId(testDb, skillId);
  };

  const opened = async (proposalId: string) =>
    await shownBy(
      getProposal,
      shownProposal,
      request(getProposal, {
        by: "owner",
        method: "GET",
        route: "/v1/skills/:skillId/proposals/:proposalId",
        params: {
          skillId,
          proposalId: toSafeId<"agentSkillProposal">(proposalId),
        },
      }),
    );
  const proposals = async () => {
    const { items } = await shownBy(
      listProposals,
      v.object({ items: v.array(v.object({ id: v.string() })) }),
      request(listProposals, {
        by: "owner",
        method: "GET",
        route: "/v1/skills/:skillId/proposals",
        params: { skillId },
      }),
    );
    return new Set(
      await Promise.all(items.map(async ({ id }) => await opened(id))),
    );
  };
  const comments = async () => {
    const { items } = await shownBy(
      listComments,
      shownComments,
      request(listComments, {
        by: "owner",
        method: "GET",
        route: "/v1/skills/:skillId/comments",
        params: { skillId },
        query: {},
      }),
    );
    return new Set(items);
  };
  const read = async () => {
    const { body } = await shownBy(
      getSkill,
      v.object({ body: v.string() }),
      request(getSkill, {
        by: "lawyer",
        method: "GET",
        route: "/v1/skills/:skillId",
        params: { skillId },
        query: { state: "published" },
      }),
    );
    return {
      body,
      proposals: await proposals(),
      comments: await comments(),
      revisions: await testDb.$count(
        agentSkillRevisions,
        eq(agentSkillRevisions.skillId, skillId),
      ),
      events: await eventsAbout(
        AUDIT_RESOURCE_TYPE.AGENT_SKILL,
        AUDIT_RESOURCE_TYPE.AGENT_SKILL_COMMENT,
        AUDIT_RESOURCE_TYPE.AGENT_SKILL_PROPOSAL,
      ),
    };
  };
  const recorded = (by: Colleague, action: Action, proposalId: string) => ({
    userId: people[by].userId,
    action,
    resourceType: AUDIT_RESOURCE_TYPE.AGENT_SKILL_PROPOSAL,
    resourceId: proposalId,
  });

  return {
    skillId,
    revisionId,
    grantLawyerEdit: async () => {
      await testDb.insert(agentSkillGrants).values({
        organizationId,
        skillId,
        granteeType: "user",
        granteeUserId: people.lawyer.userId,
        tier: "edit",
        createdBy: ownerId,
      });
    },
    propose,
    proposal,
    editSkill,
    opened,
    read,
    recorded,
    version: async (id: Parameters<typeof proposalBase>[1]) =>
      await proposalBase(testDb, id),
    latest: async () => await latestTestSkillRevisionId(testDb, skillId),
    before: {
      body: SKILL_BODY,
      proposals: new Set(),
      comments: new Set(),
      revisions: 1,
      events: new Set(),
    },
  };
};

/** The answer to a person of another firm, who cannot open the skill. */
export const PROPOSAL_NOT_FOUND = {
  code: 404,
  response: {
    code: "skill_proposal_not_found",
    message: "Proposal not found",
  },
} as const;
