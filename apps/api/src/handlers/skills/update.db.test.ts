import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq, inArray } from "drizzle-orm";

import {
  agentSkillGrants,
  agentSkillProposals,
  agentSkills,
} from "@/api/db/schema";
import { hashSkillPackageContent } from "@/api/lib/agent-skills/content-hash";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  type AuditEvent,
} from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import {
  handlerFailure,
  insertTestSkill,
  skillBase,
  skillHandlerContext,
} from "@/api/tests/helpers/agent-skill-db";
import { proposedSkillSaveId } from "@/api/tests/helpers/skill-file-proposal";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import reviewProposal from "./proposals/review";
import updateSkill from "./update";

type UpdateContext = Parameters<typeof updateSkill.handler>[0];
type UpdateBody = Omit<UpdateContext["body"], "expectedUpdatedAt">;

// The slug is also the MCP tool name suffix (`skill__<slug>`).
const SKILL_SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;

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

const seedSkill = async (updatedAt?: Date) => {
  const skillId = await insertTestSkill(testDb, {
    organizationId: ids.orgA,
    userId: ids.userAdmin,
    scope: "team",
    edit: updatedAt ? { updatedAt, updatedBy: ids.userAdmin } : undefined,
  });
  skillIds.push(skillId);
  return skillId;
};

const update = async (
  skillId: SafeId<"agentSkill">,
  body: UpdateBody,
  base?: string,
  auditEvents: AuditEvent[] = [],
) =>
  await updateSkill.handler(
    skillHandlerContext<UpdateContext>({
      testDb,
      organizationId: ids.orgA,
      userId: ids.userAdmin,
      auditEvents,
      body: {
        ...body,
        expectedUpdatedAt: base ?? (await skillBase(testDb, skillId)),
      },
      params: { skillId },
    }),
  );

const readSkill = async (skillId: SafeId<"agentSkill">) => {
  const [row] = await testDb
    .select({ name: agentSkills.name, slug: agentSkills.slug })
    .from(agentSkills)
    .where(eq(agentSkills.id, skillId));
  return row;
};

test("settings changes pair the new timestamp with the acting member", async () => {
  const skillId = await seedSkill();
  const before = await skillBase(testDb, skillId);
  expect(
    handlerFailure(await update(skillId, { enabled: false }, before)),
  ).toBeNull();
  const [row] = await testDb
    .select({
      updatedBy: agentSkills.updatedBy,
      updatedAt: agentSkills.updatedAt,
    })
    .from(agentSkills)
    .where(eq(agentSkills.id, skillId));
  expect(row?.updatedBy).toBe(ids.userAdmin);
  expect(row?.updatedAt.toISOString()).not.toBe(before);
});

describe("renaming a skill", () => {
  test("derives a valid slug from the new name", async () => {
    const skillId = await seedSkill();

    const result = await update(skillId, {
      name: "Contract Review: Žluťoučký",
    });

    expect(handlerFailure(result)).toBeNull();
    const row = await readSkill(skillId);
    expect(row?.name).toBe("Contract Review: Žluťoučký");
    expect(row?.slug).toMatch(SKILL_SLUG_PATTERN);
    expect(row?.slug.startsWith("contract-review-")).toBe(true);
  });

  test("two skills renamed to the same name keep distinct slugs", async () => {
    const first = await seedSkill();
    const second = await seedSkill();

    const results = [
      await update(first, { name: "Shared name" }),
      await update(second, { name: "Shared name" }),
    ];

    expect(results.map(handlerFailure)).toEqual([null, null]);
    const [firstRow, secondRow] = [
      await readSkill(first),
      await readSkill(second),
    ];
    expect(firstRow?.slug).toMatch(SKILL_SLUG_PATTERN);
    expect(secondRow?.slug).toMatch(SKILL_SLUG_PATTERN);
    expect(firstRow?.slug).not.toBe(secondRow?.slug);
  });
});

describe("concurrent skill edits", () => {
  test("every database update advances the wire base even when the clock is behind", async () => {
    // Start ahead of the clock to exercise the one-millisecond floor deterministically.
    const start = new Date("2099-01-01T00:00:00.000Z");
    const skillId = await seedSkill(start);
    const first = await testDb.transaction(async (tx) => {
      const write = async (enabled: boolean) => {
        const [row] = await tx
          .update(agentSkills)
          .set({ enabled, updatedAt: start })
          .where(eq(agentSkills.id, skillId))
          .returning({ updatedAt: agentSkills.updatedAt });
        if (!row) {
          throw new TypeError("Expected a skill");
        }
        return row.updatedAt;
      };
      const one = await write(false);
      const two = await write(true);
      expect(one.getTime()).toBe(start.getTime() + 1);
      expect(two.getTime()).toBe(one.getTime() + 1);
      return one;
    });
    const stale = await update(
      skillId,
      { enabled: false },
      first.toISOString(),
    );
    expect(handlerFailure(stale)).toMatchObject({
      code: 409,
      refusal: "version_conflict",
    });
    expect(await skillBase(testDb, skillId)).toBe("2099-01-01T00:00:00.002Z");
  });

  test("two writers sharing a base cannot replace each other's instructions", async () => {
    const skillId = await seedSkill();
    const base = await skillBase(testDb, skillId);
    const first = await update(
      skillId,
      { body: "Concurrently edited instructions." },
      base,
    );
    expect(handlerFailure(first)).toBeNull();
    expect(first).toMatchObject({
      updatedAt: new Date(await skillBase(testDb, skillId)),
    });
    const second = await update(skillId, { body: "Another draft." }, base);
    expect(handlerFailure(second)).toMatchObject({
      code: 409,
      refusal: "version_conflict",
      message: expect.stringContaining(
        "Keep a copy of your edits, reload the latest version",
      ),
    });
    const [row] = await testDb
      .select({
        body: agentSkills.body,
        compatibility: agentSkills.compatibility,
        contentHash: agentSkills.contentHash,
        description: agentSkills.description,
        license: agentSkills.license,
        metadata: agentSkills.metadata,
        name: agentSkills.name,
        version: agentSkills.version,
      })
      .from(agentSkills)
      .where(eq(agentSkills.id, skillId));
    expect(row?.body).toBe("Concurrently edited instructions.");

    expect(row?.contentHash).toBe(
      row ? hashSkillPackageContent({ ...row, resources: [] }) : undefined,
    );
  });

  test("a member who may not manage the skill is refused before anything is written", async () => {
    const skillId = await seedSkill();

    const result = await updateSkill.handler(
      skillHandlerContext<UpdateContext>({
        testDb,
        organizationId: ids.orgA,
        userId: ids.userA2,
        role: "member",
        body: {
          expectedUpdatedAt: await skillBase(testDb, skillId),
          description: "Unauthorised edit.",
        },
        params: { skillId },
      }),
    );

    expect(handlerFailure(result)?.code).toBe(403);
    const [row] = await testDb
      .select({ description: agentSkills.description })
      .from(agentSkills)
      .where(eq(agentSkills.id, skillId));
    expect(row?.description).toBe("Agent skill test fixture");
  });
});

describe("second admin review", () => {
  const protectedSkill = async () => {
    const skillId = await seedSkill();
    await testDb.insert(agentSkillGrants).values({
      skillId,
      organizationId: ids.orgA,
      granteeType: "user",
      granteeUserId: ids.userA1,
      tier: "admin",
      createdBy: ids.userAdmin,
    });
    await testDb
      .update(agentSkills)
      .set({ reviewPolicy: "second_admin" })
      .where(eq(agentSkills.id, skillId));
    return skillId;
  };

  test("an admin's content edit waits for a different admin while operational changes take effect and are audited", async () => {
    const skillId = await protectedSkill();
    const before = await skillBase(testDb, skillId);
    const events: AuditEvent[] = [];
    const result = await update(
      skillId,
      {
        name: "Approved name",
        description: "Approved description.",
        body: "Approved instructions.",
        enabled: false,
        invocation: "manual",
        version: "2.0",
      },
      before,
      events,
    );
    const proposalId = proposedSkillSaveId(result);
    const read = async () =>
      (
        await testDb
          .select()
          .from(agentSkills)
          .where(eq(agentSkills.id, skillId))
      ).at(0);
    const pending = await read();
    expect(pending).toMatchObject({
      description: "Agent skill test fixture",
      body: "Follow the fixture instructions.",
      version: null,
      enabled: false,
      invocation: "manual",
      updatedBy: ids.userAdmin,
    });
    expect(pending?.name).not.toBe("Approved name");
    expect(pending?.updatedAt.toISOString()).not.toBe(before);
    expect(result).toMatchObject({ updatedAt: pending?.updatedAt });
    expect(events).toMatchObject([
      {
        action: AUDIT_ACTION.UPDATE,
        resourceType: AUDIT_RESOURCE_TYPE.AGENT_SKILL,
        changes: {
          enabled: { old: true, new: false },
          invocation: { old: "auto", new: "manual" },
        },
      },
      {
        action: AUDIT_ACTION.CREATE,
        resourceType: AUDIT_RESOURCE_TYPE.AGENT_SKILL_PROPOSAL,
        resourceId: proposalId,
      },
    ]);
    const [proposal] = await testDb
      .select()
      .from(agentSkillProposals)
      .where(eq(agentSkillProposals.id, proposalId));
    expect(proposal).toMatchObject({
      authorId: ids.userAdmin,
      status: "proposed",
      baseSkillUpdatedAt: pending?.updatedAt,
      body: "Approved instructions.",
      fields: {
        name: "Approved name",
        description: "Approved description.",
        version: "2.0",
      },
    });
    expect(proposal?.fields).not.toHaveProperty("enabled");
    expect(proposal?.fields).not.toHaveProperty("invocation");
    const decide = async (userId: typeof ids.userAdmin) =>
      await reviewProposal.handler(
        skillHandlerContext<Parameters<typeof reviewProposal.handler>[0]>({
          testDb,
          organizationId: ids.orgA,
          userId,
          role: userId === ids.userAdmin ? "owner" : "member",
          params: { skillId, proposalId },
          body: { decision: "accepted" },
        }),
      );
    expect(handlerFailure(await decide(ids.userAdmin))?.code).toBe(403);
    expect(await decide(ids.userA1)).toMatchObject({ status: "accepted" });
    const published = await read();
    expect(published).toMatchObject({
      name: "Approved name",
      description: "Approved description.",
      version: "2.0",
      body: "Approved instructions.",
      enabled: false,
      invocation: "manual",
      updatedBy: ids.userA1,
    });
    expect(published?.slug.startsWith("approved-name-")).toBe(true);
    expect(published?.contentHash).toBe(
      published
        ? hashSkillPackageContent({ ...published, resources: [] })
        : undefined,
    );
  });

  test("only changing availability and invocation leaves no proposal, even when resending unchanged content", async () => {
    const skillId = await protectedSkill();
    const events: AuditEvent[] = [];
    const result = await update(
      skillId,
      {
        enabled: false,
        invocation: "manual",
        body: "Follow the fixture instructions.",
      },
      undefined,
      events,
    );
    expect(handlerFailure(result)).toBeNull();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      action: AUDIT_ACTION.UPDATE,
      resourceId: skillId,
    });
    expect(
      await testDb.$count(
        agentSkillProposals,
        eq(agentSkillProposals.skillId, skillId),
      ),
    ).toBe(0);
    const [skill] = await testDb
      .select()
      .from(agentSkills)
      .where(eq(agentSkills.id, skillId));
    expect(skill).toMatchObject({ enabled: false, invocation: "manual" });
  });

  test("an editor cannot accept another person's proposal and a command taken during review keeps the proposal pending", async () => {
    const skillId = await protectedSkill();
    await testDb.insert(agentSkillGrants).values({
      skillId,
      organizationId: ids.orgA,
      granteeType: "user",
      granteeUserId: ids.userA2,
      tier: "edit",
      createdBy: ids.userAdmin,
    });
    const command = "reviewfixture";
    const proposalId = proposedSkillSaveId(
      await update(skillId, { command, body: "Changed during review." }),
    );
    const accept = async (userId: SafeId<"user">) =>
      handlerFailure(
        await reviewProposal.handler(
          skillHandlerContext<Parameters<typeof reviewProposal.handler>[0]>({
            testDb,
            organizationId: ids.orgA,
            userId,
            role: "member",
            params: { skillId, proposalId },
            body: { decision: "accepted" },
          }),
        ),
      );
    expect(await accept(ids.userA2)).toMatchObject({ code: 403 });
    const other = await seedSkill();
    expect(handlerFailure(await update(other, { command }))).toBeNull();
    expect(await accept(ids.userA1)).toMatchObject({
      code: 409,
      refusal: "skill_name_conflict",
    });
    const [pending] = await testDb
      .select({ status: agentSkillProposals.status })
      .from(agentSkillProposals)
      .where(eq(agentSkillProposals.id, proposalId));
    expect(pending?.status).toBe("proposed");
    expect(handlerFailure(await update(other, { command: null }))).toBeNull();
    expect(await accept(ids.userA1)).toBeNull();
  });

  test("a metadata-only save leaves the current body and timestamp intact for review", async () => {
    const skillId = await protectedSkill();
    const base = await skillBase(testDb, skillId);
    const result = await update(
      skillId,
      { description: "Proposed description." },
      base,
    );
    const proposalId = proposedSkillSaveId(result);
    expect(await skillBase(testDb, skillId)).toBe(base);
    const [proposal] = await testDb
      .select()
      .from(agentSkillProposals)
      .where(eq(agentSkillProposals.id, proposalId));
    expect(proposal).toMatchObject({
      body: "Follow the fixture instructions.",
      fields: { description: "Proposed description." },
    });
  });
});
