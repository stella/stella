import { panic, Result } from "better-result";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { and, eq, sql } from "drizzle-orm";
import * as fc from "fast-check";

import { ORGANIZATION_ROLE_NAMES } from "@stll/auth-model";
import { assertProperty } from "@stll/property-testing";

import createSkill from "@/api/handlers/skills/create";
import { canManageSkill } from "@/api/lib/agent-skills/access";
import { INSTALLED_SKILL_USE } from "@/api/lib/agent-skills/skill-publication";
import { skillTier } from "@/api/lib/agent-skills/skill-tier";
import { createSafeId } from "@/api/lib/branded-types";
import {
  authorizedMemberRole,
  sessionMemberRole,
} from "@/api/lib/permission-authorization";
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
  SKILL_TIERS,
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

const access = async (after: boolean, authorRole: Role = "member") => {
  const members = [
    { userId: ids.userAdmin, role: "owner", reach: [ids.wsA1, ids.wsA2] },
    { userId: ids.userA1, role: authorRole, reach: [ids.wsA1, ids.wsA2] },
    { userId: ids.userA2, role: "member", reach: [ids.wsA2] },
  ] as const;
  const matrix = [];
  for (const { userId, role, reach } of members) {
    const memberRole = sessionMemberRole(role);
    const scoped = createScopedDb(db, [...reach], organizationId, userId);
    const visible = await scoped(
      async (tx) => await tx.select({ id: agentSkills.id }).from(agentSkills),
    );
    const rows = await scoped(
      async (tx) => await tx.select().from(agentSkillGrants),
    );
    for (const skill of skills) {
      const current = visible.some((s) => s.id === skill.id);
      const oldWrite =
        current &&
        canManageSkill({ skill, userId, memberRole, spends: "update" });
      if (!after || skill.scope === "private") {
        matrix.push([userId, skill.id, current, oldWrite]);
        continue;
      }
      const tier = skillTier({
        organizationId,
        skillId: skill.id,
        userId,
        memberRole,
        groupIds: new Set(),
        grants: rows,
      });
      const reachable =
        skill.boundWorkspaceId === null ||
        reach.some((id) => id === skill.boundWorkspaceId);
      matrix.push([
        userId,
        skill.id,
        reachable && tier !== null,
        reachable && (tier === "edit" || tier === "admin"),
      ]);
    }
  }
  return matrix;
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
  "default grants give an author with the role %s exactly the access they have, once",
  async (role) => {
    await setAuthorRole(role);
    await clearGrants();
    const before = await access(false, role);
    await runDefaultGrants();
    expect(await access(true, role)).toEqual(before);
    const once = await targets();
    expect(once).toHaveLength(4);
    await runDefaultGrants();
    expect(await targets()).toEqual(once);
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
    expect((await defaultGrants.readCompletion(connection)).type).not.toBe(
      "complete",
    );
    await runDefaultGrants();
    expect(await access(true, role)).toEqual(await access(false, role));

    await setAuthorRole("member");
    const promoted = await access(true);
    expect(promoted).toEqual(await access(false));
    expect(promoted).toContainEqual([ids.userA1, matter.id, true, true]);
  },
);

test("an author who left the matter is granted nothing until they reach it again", async () => {
  const assignment = and(
    eq(workspaceMembers.workspaceId, ids.wsA1),
    eq(workspaceMembers.userId, ids.userA1),
  );
  const authorGrant = [matter.id, "user", ids.userA1, "admin"].join("/");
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

test("a grant removed once grants can be managed stays removed", async () => {
  // The state the repair reads: grants have a delete policy. It lets nobody
  // delete here, so the owner removes the rows.
  await db.execute(
    sql`CREATE POLICY skill_grant_delete ON agent_skill_grants FOR DELETE TO CURRENT_USER USING (false)`,
  );
  try {
    await clearGrants();
    await runDefaultGrants();
    expect(await targets()).toEqual([]);
  } finally {
    await db.execute(sql`DROP POLICY skill_grant_delete ON agent_skill_grants`);
  }
  // Without the policy the same rows are owed, so the policy decided it.
  await runDefaultGrants();
  expect(await targets()).toHaveLength(4);
});

type TieredPolicy = {
  table: string;
  policy: string;
  skill: "own" | "parent";
  tier: "view" | "edit";
};
// Every policy a new skill's rows pass, held to the grants on top of what it
// already asks.
const TIERED_POLICIES: readonly TieredPolicy[] = [
  {
    table: "agent_skills",
    policy: "agent_skill_select",
    skill: "own",
    tier: "view",
  },
  {
    table: "agent_skills",
    policy: "agent_skill_update",
    skill: "own",
    tier: "edit",
  },
  {
    table: "agent_skill_resources",
    policy: "agent_skill_resource_select",
    skill: "parent",
    tier: "view",
  },
  {
    table: "agent_skill_resources",
    policy: "agent_skill_resource_insert",
    skill: "parent",
    tier: "edit",
  },
  {
    table: "agent_skill_citations",
    policy: "agent_skill_citation_select",
    skill: "parent",
    tier: "view",
  },
  {
    table: "agent_skill_citations",
    policy: "agent_skill_citation_insert",
    skill: "parent",
    tier: "edit",
  },
];

const withGrantPolicies = async (run: () => Promise<void>) => {
  const alter = async (
    { policy, table }: TieredPolicy,
    using: string | null,
    check: string | null,
  ) => {
    await db.$client.query(
      `ALTER POLICY ${policy} ON ${table}${using === null ? "" : ` USING (${using})`}${check === null ? "" : ` WITH CHECK (${check})`}`,
    );
  };
  const stated = await Promise.all(
    TIERED_POLICIES.map(async (entry) => {
      const { rows } = await db.$client.query<{
        qual: string | null;
        with_check: string | null;
      }>(
        "SELECT qual, with_check FROM pg_policies WHERE schemaname = 'public' AND tablename = $1 AND policyname = $2",
        [entry.table, entry.policy],
      );
      return {
        entry,
        rule: rows.at(0) ?? panic(`${entry.policy} is not a policy`),
      };
    }),
  );
  try {
    for (const { entry, rule } of stated) {
      const id =
        entry.skill === "own" ? "agent_skills.id" : `${entry.table}.skill_id`;
      const tiered =
        entry.skill === "own"
          ? `(scope = 'private' OR agent_skill_has_tier(organization_id, ${id}, '${entry.tier}'))`
          : `agent_skill_has_tier(organization_id, ${id}, '${entry.tier}')`;
      const held = (text: string | null) =>
        text === null ? null : `(${text}) AND ${tiered}`;
      await alter(entry, held(rule.qual), held(rule.with_check));
    }
    await run();
  } finally {
    for (const { entry, rule } of stated) {
      await alter(entry, rule.qual, rule.with_check);
    }
  }
};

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

test.each([
  {
    policies: "current",
    within: async (run: () => Promise<void>) => await run(),
  },
  { policies: "grant", within: withGrantPolicies },
])(
  "a member creates and installs a skill for their matter under the $policies policies",
  async ({ within }) => {
    await within(async () => {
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
              .select({ id: agentSkills.id })
              .from(agentSkills)
              .where(eq(agentSkills.name, name)),
        );
        const id = created?.id ?? panic(`${name} was not stored`);
        expect(await targets()).toEqual(
          expect.arrayContaining([
            [id, "organization", null, "view"].join("/"),
            [id, "user", ids.userA1, "admin"].join("/"),
          ]),
        );
      }
    });
  },
);

test("SQL and TypeScript agree on generated team grant sets", async () => {
  await assertProperty(
    "SQL and TypeScript agree on generated team grant sets",
    fc.asyncProperty(
      fc.constantFrom(...ORGANIZATION_ROLE_NAMES),
      fc.uniqueArray(
        fc.record({
          skillId: fc.constantFrom(null, team.id, matter.id),
          target: fc.constantFrom("organization", "group", "user", "other"),
          tier: fc.constantFrom(...SKILL_TIERS),
        }),
        { selector: (g) => [g.skillId, g.target].join("/"), maxLength: 9 },
      ),
      async (role, entries) => {
        await setAuthorRole(role);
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
