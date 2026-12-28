import { afterAll, expect, test } from "bun:test";
import { desc, eq, inArray } from "drizzle-orm";
import * as v from "valibot";

import { createTestState } from "@stll/test-state";

import type { SafeDb } from "@/api/db/safe-db";
import {
  agentSkillComments,
  agentSkillDrafts,
  agentSkillGrants,
  agentSkillProposals,
  agentSkills,
} from "@/api/db/schema";
import { createSafeDb, createScopedDb } from "@/api/db/scoped";
import { registerMockAI } from "@/api/dev/register-mock-ai";
import { env } from "@/api/env";
import { customerCompletionDeps } from "@/api/lib/ai-execution/customer-completion";
import { type SafeId, toSafeId } from "@/api/lib/branded-types";
import {
  authorizedMemberRole,
  sessionMemberRole,
} from "@/api/lib/permission-authorization";
import { admitFixtureModelDispatch } from "@/api/lib/rate-limit/model-dispatch-admission";
import { MANAGED_MODEL_TIER } from "@/api/lib/usage/managed-model-tier";
import {
  handlerFailure,
  insertTestSkill,
  latestTestSkillRevisionId,
  skillBase,
  skillHandlerContext,
} from "@/api/tests/helpers/agent-skill-db";
import { auditRecorderDouble } from "@/api/tests/helpers/audit-recorder-double";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import { createCreateProposalFromComments } from "../proposals/from-comments/create";
import getSkillRevision from "../revisions/get";
import listSkillRevisions from "../revisions/list";
import updateSkill from "../update";
import createSkillComment from "./create";
import listSkillComments from "./list";
import updateSkillComment from "./update";

/** The notes of a skill, as its page writes, lists and hands them on. */

const PUBLISHED = "Check the lease. Ask about rent.";

let testDb: TestDatabase;
let ids: TestIds;
const created: SafeId<"agentSkill">[] = [];

const testState = createTestState({ file: import.meta.path, config: env });

testState.beforeAll(async () => {
  // The handler checks for a model first; the test answers in its place.
  testState.setConfig("USE_MOCK_AI", true);
  registerMockAI();
  const fixture = await getRlsFixture();
  testDb = fixture.testDb;
  ids = fixture.ids;
});

afterAll(async () => {
  if (created.length > 0) {
    await testDb.delete(agentSkills).where(inArray(agentSkills.id, created));
  }
  await releaseRlsFixture();
});

const seedTeamSkill = async () => {
  const skillId = await insertTestSkill(testDb, {
    body: PUBLISHED,
    organizationId: ids.orgA,
    scope: "team",
    userId: ids.userAdmin,
  });
  await testDb.insert(agentSkillGrants).values({
    organizationId: ids.orgA,
    skillId,
    granteeType: "user",
    granteeUserId: ids.userA2,
    tier: "edit",
    createdBy: ids.userAdmin,
  });
  created.push(skillId);
  return skillId;
};

// oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- the type parameter IS the API: callers pin the handler's own context type per call
const asPerson = <TContext>(
  fields: Partial<Parameters<typeof skillHandlerContext<TContext>>[0]>,
) =>
  skillHandlerContext<TContext>({
    organizationId: ids.orgA,
    testDb,
    userId: ids.userAdmin,
    ...fields,
  });

type ListedNote = { anchorText: string; body: string; resolvedAt: unknown };

const listNotes = async (
  skillId: SafeId<"agentSkill">,
  reader: Pick<
    Parameters<typeof skillHandlerContext>[0],
    "organizationId" | "role" | "userId"
  >,
) =>
  await listSkillComments.handler(
    asPerson<Parameters<typeof listSkillComments.handler>[0]>({
      ...reader,
      params: { skillId },
      query: {},
    }),
  );

const writeNote = async (
  skillId: SafeId<"agentSkill">,
  passage: string,
  body: string,
) => {
  const start = PUBLISHED.indexOf(passage);
  const result = await createSkillComment.handler(
    asPerson<Parameters<typeof createSkillComment.handler>[0]>({
      body: {
        body,
        rangeEnd: start + passage.length,
        rangeStart: start,
        revisionId: await latestTestSkillRevisionId(testDb, skillId),
      },
      params: { skillId },
      role: "member",
      userId: ids.userA2,
    }),
  );
  expect(handlerFailure(result)).toBeNull();
  const [note] = await testDb
    .select({ id: agentSkillComments.id })
    .from(agentSkillComments)
    .where(eq(agentSkillComments.skillId, skillId))
    .orderBy(desc(agentSkillComments.id))
    .limit(1);
  if (note === undefined) {
    throw new TypeError("expected the note to be stored");
  }
  return note.id;
};

type ProposeFromNotesOptions = {
  commentIds?: SafeId<"agentSkillComment">[];
  proposeOnly?: boolean;
  /** Collects what the model is asked. */
  prompts: string[];
  revised: string;
  role: Parameters<typeof sessionMemberRole>[0];
  skillId: SafeId<"agentSkill">;
  userId: SafeId<"user">;
};

const proposeFromNotes = async ({
  commentIds,
  proposeOnly,
  prompts,
  revised,
  role,
  skillId,
  userId,
}: ProposeFromNotesOptions) => {
  const handler = createCreateProposalFromComments((safeDb) => ({
    ...customerCompletionDeps(safeDb),
    generateObject: async ({ outputSchema, prompt = "" }) => {
      prompts.push(prompt);
      return await Promise.resolve(
        v.parse(outputSchema, { markdown: revised, summary: "Names it." }),
      );
    },
  }));
  return await handler.handler(
    createTestHandlerContext<Parameters<typeof handler.handler>[0]>({
      audit: auditRecorderDouble(),
      body: commentIds ? { commentIds } : {},
      memberRole: proposeOnly
        ? authorizedMemberRole({
            role,
            credential: {
              type: "attenuated",
              permissions: { agentSkill: ["propose"] },
            },
          })
        : sessionMemberRole(role),
      modelAdmission: admitFixtureModelDispatch({
        userId,
        organizationId: ids.orgA,
        actionKind: "skills.propose-from-comments",
        modelTier: MANAGED_MODEL_TIER.standard,
      }),
      params: { skillId },
      safeDb: asTestRaw<SafeDb>(createSafeDb(testDb, [], ids.orgA, userId)),
      scopedDb: driverScopedDb(createScopedDb(testDb, [], ids.orgA, userId)),
      session: { activeOrganizationId: ids.orgA },
      user: { id: userId },
    }),
  );
};

test.each(["owner", "member"] as const)(
  "a propose-only credential cannot use open comments (%s)",
  async (role) => {
    const skillId = await seedTeamSkill();
    await writeNote(skillId, "lease", "Which lease?");
    const prompts: string[] = [];
    const result = await proposeFromNotes({
      proposeOnly: true,
      prompts,
      role,
      userId: role === "owner" ? ids.userAdmin : ids.userA2,
      skillId,
      revised: "Check the signed lease.",
    });
    expect({
      code: handlerFailure(result)?.code,
      prompts: prompts.length,
    }).toEqual({ code: 403, prompts: 0 });
    expect(
      await testDb.$count(
        agentSkillProposals,
        eq(agentSkillProposals.skillId, skillId),
      ),
    ).toBe(0);
  },
);

test("a reader cannot open the notes or history of a published skill", async () => {
  const skillId = await seedTeamSkill();
  await writeNote(skillId, "lease", "Ask about the lease.");
  const reader = {
    userId: ids.userA1,
    organizationId: ids.orgA,
    role: "member",
  } as const;
  const revisionId = await latestTestSkillRevisionId(testDb, skillId);
  const responses = [
    await listNotes(skillId, reader),
    await listSkillRevisions.handler(
      asPerson<Parameters<typeof listSkillRevisions.handler>[0]>({
        ...reader,
        params: { skillId },
      }),
    ),
    await getSkillRevision.handler(
      asPerson<Parameters<typeof getSkillRevision.handler>[0]>({
        ...reader,
        params: { skillId, revisionId },
      }),
    ),
    await createSkillComment.handler(
      asPerson<Parameters<typeof createSkillComment.handler>[0]>({
        ...reader,
        params: { skillId },
        body: { revisionId, body: "Which term?", rangeStart: 10, rangeEnd: 15 },
      }),
    ),
  ];
  expect(responses.map((response) => handlerFailure(response)?.code)).toEqual([
    403, 403, 403, 403,
  ]);
});

test("a colleague who edits the skill proposes from its notes, and one who lost access reaches none of them", async () => {
  const skillId = await seedTeamSkill();
  const note = await writeNote(skillId, "lease", "Which lease?");
  const colleague = { role: "member", userId: ids.userA2 } as const;
  const prompts: string[] = [];
  const propose = async () =>
    await proposeFromNotes({
      ...colleague,
      commentIds: [note],
      prompts,
      revised: "Check the signed lease.",
      skillId,
    });
  expect(handlerFailure(await propose())).toBeNull();
  expect(prompts).toHaveLength(1);

  await testDb
    .delete(agentSkillGrants)
    .where(eq(agentSkillGrants.skillId, skillId));

  const refused = [
    await listNotes(skillId, { ...colleague, organizationId: ids.orgA }),
    await updateSkillComment.handler(
      asPerson<Parameters<typeof updateSkillComment.handler>[0]>({
        ...colleague,
        body: { resolved: true },
        params: { skillId, commentId: note },
      }),
    ),
    await propose(),
  ];
  expect(refused.map((result) => handlerFailure(result)?.code)).toEqual([
    404, 404, 404,
  ]);
  // Nothing of the skill reached the model.
  expect(prompts).toHaveLength(1);
  expect(
    await testDb
      .select({ resolvedAt: agentSkillComments.resolvedAt })
      .from(agentSkillComments)
      .where(eq(agentSkillComments.id, note)),
  ).toEqual([{ resolvedAt: null }]);
});

test("a colleague with edit rights writes and settles notes, another organization sees none", async () => {
  const skillId = await seedTeamSkill();
  await writeNote(skillId, "lease", "Which lease?");
  const settled = await writeNote(skillId, "rent", "Say what rent covers.");
  const proposalId = toSafeId<"agentSkillProposal">(Bun.randomUUIDv7());
  const revisionId = await latestTestSkillRevisionId(testDb, skillId);
  await testDb.insert(agentSkillProposals).values({
    id: proposalId,
    organizationId: ids.orgA,
    skillId,
    baseRevisionId: revisionId,
    body: "Check the deposit.",
    authorId: ids.userA1,
  });
  await testDb.insert(agentSkillComments).values({
    organizationId: ids.orgA,
    skillId,
    revisionId,
    proposalId,
    rangeStart: 10,
    rangeEnd: 17,
    anchorText: "deposit",
    body: "Good.",
    authorId: ids.userA1,
  });
  expect(
    handlerFailure(
      await updateSkillComment.handler(
        asPerson<Parameters<typeof updateSkillComment.handler>[0]>({
          body: { resolved: true },
          params: { skillId, commentId: settled },
          role: "member",
          userId: ids.userA2,
        }),
      ),
    ),
  ).toBeNull();

  const reader = {
    organizationId: ids.orgA,
    role: "member",
    userId: ids.userA2,
  } as const;
  const { items } = asTestRaw<{ items: ListedNote[] }>(
    await listNotes(skillId, reader),
  );
  expect(
    items.map(({ anchorText, body, resolvedAt }) => [
      anchorText,
      body,
      resolvedAt !== null,
    ]),
  ).toEqual([
    ["lease", "Which lease?", false],
    ["rent", "Say what rent covers.", true],
    ["deposit", "Good.", false],
  ]);

  expect(
    handlerFailure(
      await listNotes(skillId, {
        organizationId: ids.orgB,
        role: "owner",
        userId: ids.userB1,
      }),
    ),
  ).toMatchObject({ code: 404 });
});

test("a proposal takes up notes of every revision and leaves the draft and the published text", async () => {
  const skillId = await seedTeamSkill();
  const older = await writeNote(skillId, "lease", "Which lease?");
  await testDb
    .update(agentSkills)
    .set({ body: `${PUBLISHED} Then stop.` })
    .where(eq(agentSkills.id, skillId));
  const newer = await writeNote(skillId, "rent", "Say what rent covers.");
  const saved = await updateSkill.handler(
    asPerson<Parameters<typeof updateSkill.handler>[0]>({
      body: {
        body: "My own unpublished text.",
        expectedCopyVersion: await skillBase(testDb, skillId),
      },
      params: { skillId },
    }),
  );
  expect(handlerFailure(saved)).toBeNull();
  const copies = async () =>
    await testDb
      .select({ draft: agentSkillDrafts.body, published: agentSkills.body })
      .from(agentSkills)
      .leftJoin(agentSkillDrafts, eq(agentSkillDrafts.skillId, agentSkills.id))
      .where(eq(agentSkills.id, skillId));
  const before = await copies();
  expect(before).toEqual([
    {
      draft: "My own unpublished text.",
      published: `${PUBLISHED} Then stop.`,
    },
  ]);

  const prompts: string[] = [];
  const revised = "Check the lease the client signed.";
  const result = await proposeFromNotes({
    commentIds: [older, newer],
    prompts,
    revised,
    role: "owner",
    skillId,
    userId: ids.userAdmin,
  });

  expect(handlerFailure(result)).toBeNull();
  expect(prompts).toHaveLength(1);
  expect(prompts[0]).toContain("Which lease?");
  expect(prompts[0]).toContain("Say what rent covers.");
  expect(await copies()).toEqual(before);
  expect(
    await testDb
      .select({
        body: agentSkillProposals.body,
        summary: agentSkillProposals.summary,
      })
      .from(agentSkillProposals)
      .where(eq(agentSkillProposals.skillId, skillId)),
  ).toEqual([{ body: revised, summary: "Names it." }]);
  // The notes stay open until someone settles them.
  expect(
    await testDb
      .select({ resolvedAt: agentSkillComments.resolvedAt })
      .from(agentSkillComments)
      .where(inArray(agentSkillComments.id, [older, newer])),
  ).toEqual([{ resolvedAt: null }, { resolvedAt: null }]);
});
