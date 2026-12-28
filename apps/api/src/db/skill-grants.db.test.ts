import { panic, Result } from "better-result";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { and, eq, sql } from "drizzle-orm";

import { ORGANIZATION_ROLE_NAMES } from "@stll/auth-model";

import createSkill from "@/api/handlers/skills/create";
import { INSTALLED_SKILL_USE } from "@/api/lib/agent-skills/skill-publication";
import { callerSkillTier } from "@/api/lib/agent-skills/skill-tier";
import { createSafeId } from "@/api/lib/branded-types";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { getPgErrorCode, PG_ERROR } from "@/api/lib/pg-error";
import { installSkill } from "@/api/lib/skills/install";
import {
  handlerFailure,
  skillHandlerContext,
} from "@/api/tests/helpers/agent-skill-db";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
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
import type { OnlineMigrationConnection } from "./online-migration-connection";
import type { SafeDb } from "./safe-db-types";
import {
  agentSkillGrants,
  agentSkills,
  organizationGroupMembers,
  organizationGroups,
  workspaceMembers,
} from "./schema";
import { createSafeDb, createScopedDb } from "./scoped";
import { createSkillGrantBackfill } from "./skill-grant-backfill";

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

type Role = (typeof ORGANIZATION_ROLE_NAMES)[number];

const setAuthorRole = async (role: Role) => {
  await db.update(member).set({ role }).where(eq(member.id, ids.memberA1org));
};

/** The tier each member holds on each skill, null where they see none. */
const access = async (): Promise<(string | null)[][]> => {
  const members = [
    { userId: ids.userAdmin, reach: [ids.wsA1, ids.wsA2] },
    { userId: ids.userA1, reach: [ids.wsA1, ids.wsA2] },
    { userId: ids.userA2, reach: [ids.wsA2] },
  ] as const;
  const matrix: (string | null)[][] = [];
  for (const { userId, reach } of members) {
    const visible = await createScopedDb(
      db,
      [...reach],
      organizationId,
      userId,
    )(
      async (tx) =>
        await tx
          .select({ id: agentSkills.id, tier: callerSkillTier })
          .from(agentSkills),
    );
    for (const skill of skills) {
      const tier = visible.find(({ id }) => id === skill.id)?.tier ?? null;
      matrix.push([userId, skill.id, tier]);
    }
  }
  return matrix;
};

/**
 * Runs in the state the repair works in: a release whose application cannot
 * remove a grant yet, so the grants have no delete policy.
 */
const beforeGrantsAreManaged = async (run: () => Promise<void>) => {
  const { rows } = await db.execute<{ qual: string }>(
    sql`SELECT qual FROM pg_policies WHERE policyname = 'skill_grant_delete'`,
  );
  const { qual } = rows.at(0) ?? panic("grants have no delete policy");
  await db.execute(sql`DROP POLICY skill_grant_delete ON agent_skill_grants`);
  try {
    await run();
  } finally {
    await db.execute(
      sql`CREATE POLICY skill_grant_delete ON agent_skill_grants FOR DELETE TO stella USING (${sql.raw(qual)})`,
    );
  }
};

const connection: OnlineMigrationConnection = {
  query: async (statement, params = []) =>
    (await db.$client.query(statement, [...params])).rows,
  execute: async (statement, params = []) => {
    await db.$client.query(statement, [...params]);
  },
  release: () => undefined,
};
const defaultGrants = createSkillGrantBackfill({
  batchSize: 1,
  readVerdict: async () => ({ kind: "normal", signals: [] }),
  sleep: async () => {},
  log: () => undefined,
});
const runDefaultGrants = async () => {
  expect((await defaultGrants.repair(connection)).type).toBe("complete");
  expect((await defaultGrants.readCompletion(connection)).type).toBe(
    "complete",
  );
};

test.each(ORGANIZATION_ROLE_NAMES)(
  "the repair gives an author with the role %s what a new skill gives them, once",
  async (role) => {
    await setAuthorRole(role);
    await db
      .delete(agentSkills)
      .where(eq(agentSkills.organizationId, organizationId));
    await db.insert(agentSkills).values(skills);
    const asInserted = await access();
    await clearGrants();
    await beforeGrantsAreManaged(async () => {
      await runDefaultGrants();
      expect(await access()).toEqual(asInserted);
      const once = await targets();
      expect(once).toHaveLength(4);
      await runDefaultGrants();
      expect(await targets()).toEqual(once);
    });
  },
);

test.each(["intern", "external"] as const)(
  "an author who was %s when the grants were written edits once promoted",
  async (role) => {
    await setAuthorRole(role);
    await clearGrants();
    // The defaults as an earlier run left them: only the organization's.
    await db.insert(agentSkillGrants).values(
      [team, matter, departed].map(({ id }) => ({
        organizationId,
        skillId: id,
        granteeType: "organization" as const,
        tier: "view" as const,
      })),
    );
    await beforeGrantsAreManaged(async () => {
      expect((await defaultGrants.readCompletion(connection)).type).not.toBe(
        "complete",
      );
      await runDefaultGrants();
    });
    expect(await access()).toContainEqual([ids.userA1, matter.id, "view"]);
    await setAuthorRole("member");
    expect(await access()).toContainEqual([ids.userA1, matter.id, "admin"]);
  },
);

test("an author who left the matter is granted nothing until they reach it again", async () => {
  const assignment = and(
    eq(workspaceMembers.workspaceId, ids.wsA1),
    eq(workspaceMembers.userId, ids.userA1),
  );
  const authorGrant = [matter.id, "user", ids.userA1, "admin"].join("/");
  await beforeGrantsAreManaged(async () => {
    await db.delete(workspaceMembers).where(assignment);
    try {
      await clearGrants();
      await runDefaultGrants();
      expect(await targets()).not.toContain(authorGrant);
      expect(await targets()).toHaveLength(3);
    } finally {
      await db.insert(workspaceMembers).values({
        id: ids.memberA1wsA1,
        workspaceId: ids.wsA1,
        userId: ids.userA1,
      });
    }
    await runDefaultGrants();
    expect(await targets()).toContain(authorGrant);
  });
});

test("a grant removed once grants can be managed stays removed", async () => {
  await clearGrants();
  await runDefaultGrants();
  expect(await targets()).toEqual([]);
  // Without the delete policy the same rows are owed, so it decided it.
  await beforeGrantsAreManaged(async () => {
    await runDefaultGrants();
    expect(await targets()).toHaveLength(4);
  });
});

const createMatterSkill = async () => {
  const name = `Matter ${Bun.randomUUIDv7()}`;
  const created = await createSkill.handler(
    skillHandlerContext<Parameters<typeof createSkill.handler>[0]>({
      testDb: db,
      organizationId,
      userId: ids.userA1,
      role: "member",
      workspaceIds: [ids.wsA1],
      body: {
        scope: "team",
        boundWorkspaceId: ids.wsA1,
        name,
        description: "Review the terms",
        body: "Apply § 1 of the agreement.",
      },
    }),
  );
  expect(handlerFailure(created)).toBeNull();
  return name;
};
const installMatterSkill = async (origin: "upload" | "url") => {
  const name = `matter-${Bun.randomUUIDv7()}`;
  const content = "Fixture terms";
  const parsed = {
    body: "Follow the steps.",
    compatibility: null,
    description: "Installed for a matter",
    entrypointHash: "c".repeat(64),
    binaryFiles: [],
    skippedFiles: [],
    identity: null,
    invocation: "auto" as const,
    license: null,
    metadata: {},
    name,
    resources: [
      { content, path: "references/terms.md", sizeBytes: content.length },
    ],
    sourceUrl: null,
    version: null,
  };
  const options = {
    binding: { boundClientId: null, boundWorkspaceId: ids.wsA1 },
    memberRole: sessionMemberRole("member"),
    recordAuditEvent: async () => undefined,
    safeDb: asTestRaw<SafeDb>(
      createSafeDb(db, [ids.wsA1], organizationId, ids.userA1),
    ),
    scope: "team",
    session: { activeOrganizationId: organizationId },
    use: INSTALLED_SKILL_USE,
    user: { id: ids.userA1 },
  } as const;
  const installed = await installSkill(
    origin === "url"
      ? {
          ...options,
          origin,
          parsed: { ...parsed, urlReplayIdentity: "content-hash" },
        }
      : { ...options, origin, parsed },
  );
  if (Result.isError(installed)) {
    throw installed.error;
  }
  return name;
};

test("a member creates and installs a skill for their matter and administers it", async () => {
  const names = [
    await createMatterSkill(),
    await installMatterSkill("upload"),
    await installMatterSkill("url"),
  ];
  for (const name of names) {
    const [created] = await createScopedDb(
      db,
      [ids.wsA1],
      organizationId,
      ids.userA1,
    )(
      async (tx) =>
        await tx
          .select({ id: agentSkills.id, tier: callerSkillTier })
          .from(agentSkills)
          .where(eq(agentSkills.name, name)),
    );
    const { id, tier } = created ?? panic(`${name} was not stored`);
    expect<string>(tier).toBe("admin");
    expect(await targets()).toEqual(
      expect.arrayContaining([
        [id, "organization", null, "view"].join("/"),
        [id, "user", ids.userA1, "admin"].join("/"),
      ]),
    );
  }
});
