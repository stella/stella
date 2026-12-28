import { panic, Result } from "better-result";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { and, eq, inArray, sql } from "drizzle-orm";
import * as fc from "fast-check";
import { readdirSync, readFileSync } from "node:fs";
import nodePath from "node:path";

import { ORGANIZATION_ROLE_NAMES } from "@stll/auth-model";
import { assertProperty } from "@stll/property-testing";

import { canReadActiveSkillBody } from "@/api/lib/agent-skills/access";
import {
  callerSkillTier,
  mayWriteSkill,
  skillWriteCondition,
} from "@/api/lib/agent-skills/skill-tier";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { getPgErrorCode, PG_ERROR } from "@/api/lib/pg-error";
import { skillAccessWithoutGrants } from "@/api/tests/helpers/skill-access-without-grants";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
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
import {
  agentSkillDraftFiles,
  agentSkillDrafts,
  agentSkillGrants,
  agentSkills,
  organizationGroupMembers,
  organizationGroups,
  SKILL_TIERS,
  type SkillTier,
} from "./schema";
import { createScopedDb } from "./scoped";
import { defaultSkillGrantsOwed } from "./skill-grant-backfill";
import type { Transaction } from "./types";

type Role = (typeof ORGANIZATION_ROLE_NAMES)[number];

const ids = createTestIds();
const organizationId = ids.orgA;
const groupId = createSafeId<"organizationGroup">();
/** The person whose access is asked about, and a colleague. */
const person = { id: ids.userA1, membership: ids.memberA1org };
const colleague = { id: ids.userA2, membership: ids.memberA2org };
// The person reaches wsA1, a matter of contactA; wsA2 and contactA2 are not
// theirs to reach.
const REACH = [ids.wsA1];

const BINDINGS = [
  { binding: "none", reached: true, matter: null, client: null },
  { binding: "matter", reached: true, matter: ids.wsA1, client: null },
  { binding: "matter", reached: false, matter: ids.wsA2, client: null },
  { binding: "client", reached: true, matter: null, client: ids.contactA },
  { binding: "client", reached: false, matter: null, client: ids.contactA2 },
] as const;

const newSkill = (
  options: Partial<typeof agentSkills.$inferInsert> = {},
): typeof agentSkills.$inferInsert & { id: SafeId<"agentSkill"> } => ({
  organizationId,
  userId: colleague.id,
  scope: "team",
  origin: "authored",
  slug: Bun.randomUUIDv7(),
  name: "Review",
  description: "Review terms",
  contentHash: "a".repeat(64),
  body: "Read the agreement.",
  ...options,
  id: createSafeId<"agentSkill">(),
});

const EVERY_SKILL = BINDINGS.flatMap((bound) =>
  (["private", "team"] as const).flatMap((scope) =>
    [true, false].flatMap((isAuthor) =>
      [true, false].flatMap((enabled) =>
        (["authored", "bundled"] as const).map((origin) => ({
          facts: {
            binding: bound.binding,
            editableOrigin: origin === "authored",
            enabled,
            isAuthor,
            reached: bound.reached,
            scope,
          },
          row: newSkill({
            boundClientId: bound.client,
            boundWorkspaceId: bound.matter,
            enabled,
            origin,
            scope,
            userId: isAuthor ? person.id : colleague.id,
          }),
        })),
      ),
    ),
  ),
);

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
    .values({ organizationId, groupId, userId: person.id });
});
beforeEach(async () => {
  await setRole("member");
  await db
    .delete(agentSkillGrants)
    .where(eq(agentSkillGrants.organizationId, organizationId));
  await db
    .delete(agentSkills)
    .where(eq(agentSkills.organizationId, organizationId));
});
afterAll(releaseTestDb);

const setRole = async (role: Role) => {
  await db.update(member).set({ role }).where(eq(member.id, person.membership));
};
const as = (userId: SafeId<"user">) =>
  createScopedDb(db, REACH, organizationId, userId);

/** Runs a write as the person and takes it back. */
const undone = async <T>(tx: Transaction, run: () => Promise<T>) => {
  await tx.execute(sql`SAVEPOINT attempt`);
  const result = await run();
  await tx.execute(sql`ROLLBACK TO SAVEPOINT attempt`);
  return result;
};

/** What the person can do with each skill, asked of the application and tried. */
const measured = async (
  role: Role,
  skillIds: readonly SafeId<"agentSkill">[],
) =>
  await as(person.id)(async (tx) => {
    const memberRole = sessionMemberRole(role);
    const visible = await tx
      .select({
        id: agentSkills.id,
        enabled: agentSkills.enabled,
        origin: agentSkills.origin,
        scope: agentSkills.scope,
        userId: agentSkills.userId,
        tier: callerSkillTier,
        // The same decision as a condition of a list.
        mayDelete: skillWriteCondition(memberRole, "delete"),
        mayEdit: skillWriteCondition(memberRole, "edit"),
      })
      .from(agentSkills)
      .where(inArray(agentSkills.id, [...skillIds]));
    const written = async (
      run: () => Promise<{ id: SafeId<"agentSkill"> }[]>,
    ) =>
      new Set(
        (await undone(testTransaction(tx), run)).map(({ id }): string => id),
      );
    const updated = await written(
      async () =>
        await tx
          .update(agentSkills)
          .set({ license: "changed", updatedBy: person.id })
          .where(inArray(agentSkills.id, [...skillIds]))
          .returning({ id: agentSkills.id }),
    );
    const deleted = await written(
      async () =>
        await tx
          .delete(agentSkills)
          .where(inArray(agentSkills.id, [...skillIds]))
          .returning({ id: agentSkills.id }),
    );
    return new Map(
      visible.map((skill) => {
        const edit = mayWriteSkill({ memberRole, skill, write: "edit" });
        const remove = mayWriteSkill({ memberRole, skill, write: "delete" });
        expect(skill.mayEdit).toBe(edit);
        expect(skill.mayDelete).toBe(remove);
        // Nothing is offered that the row policies would then refuse.
        expect(!edit || updated.has(skill.id)).toBe(true);
        expect(!remove || deleted.has(skill.id)).toBe(true);
        return [
          skill.id,
          {
            see: true,
            use: canReadActiveSkillBody({
              memberRole,
              skill,
              userId: person.id,
            }),
            edit,
            delete: remove,
          },
        ] as const;
      }),
    );
  });
const NOTHING = { see: false, use: false, edit: false, delete: false };

test.each(ORGANIZATION_ROLE_NAMES)(
  "default grants give the role %s on every kind of skill what it had without them",
  async (role) => {
    // The author holds the role when the skill is written, as in use.
    await setRole(role);
    const skillIds = EVERY_SKILL.map(({ row }) => row.id);
    await db.insert(agentSkills).values(EVERY_SKILL.map(({ row }) => row));
    const after = await measured(role, skillIds);
    for (const { facts, row } of EVERY_SKILL) {
      expect({ facts, access: after.get(row.id) ?? NOTHING }).toEqual({
        facts,
        access: skillAccessWithoutGrants(role, facts),
      });
    }
  },
);

const TIER_RANK = {
  view: 0,
  edit: 1,
  admin: 2,
} as const satisfies Record<SkillTier, number>;

test("a team skill is seen, edited and deleted as its grants say", async () => {
  await assertProperty(
    "a team skill is seen, edited and deleted as its grants say",
    fc.asyncProperty(
      fc.constantFrom(...ORGANIZATION_ROLE_NAMES),
      fc.constantFrom(...BINDINGS),
      fc.boolean(),
      fc.uniqueArray(
        fc.record({
          on: fc.constantFrom("this", "all", "another"),
          to: fc.constantFrom("organization", "group", "person", "colleague"),
          tier: fc.constantFrom(...SKILL_TIERS),
        }),
        { selector: ({ on, to }) => [on, to].join("/"), maxLength: 12 },
      ),
      async (role, bound, isAuthor, grants) => {
        await setRole(role);
        await db
          .delete(agentSkills)
          .where(eq(agentSkills.organizationId, organizationId));
        const bindings = {
          boundClientId: bound.client,
          boundWorkspaceId: bound.matter,
          userId: isAuthor ? person.id : colleague.id,
        };
        const skill = newSkill(bindings);
        const another = newSkill(bindings);
        await db.insert(agentSkills).values([skill, another]);
        await db
          .delete(agentSkillGrants)
          .where(eq(agentSkillGrants.organizationId, organizationId));
        const skillOf = { this: skill.id, all: null, another: another.id };
        if (grants.length > 0) {
          await db.insert(agentSkillGrants).values(
            grants.map(({ on, tier, to }) => ({
              organizationId,
              skillId: skillOf[on],
              tier,
              granteeType:
                to === "person" || to === "colleague" ? ("user" as const) : to,
              granteeGroupId: to === "group" ? groupId : null,
              granteeUserId:
                to === "person" || to === "colleague"
                  ? { person, colleague }[to].id
                  : null,
            })),
          );
        }
        const manages = role === "owner" || role === "admin";
        const held = Math.max(
          manages ? TIER_RANK.admin : -1,
          ...grants
            .filter(({ on, to }) => on !== "another" && to !== "colleague")
            .map(({ tier }) => TIER_RANK[tier]),
        );
        const see = bound.reached && held >= TIER_RANK.view;
        const writes = see && (manages || role === "member");
        const access =
          (await measured(role, [skill.id])).get(skill.id) ?? NOTHING;
        expect(access).toEqual({
          see,
          use: see,
          edit: writes && held >= TIER_RANK.edit,
          delete: writes && held >= TIER_RANK.admin,
        });
      },
    ),
    { numRuns: 60 },
  );
});

test("view reads only the publication, group edit also reads the draft and its files", async () => {
  const skill = newSkill();
  const firstDraft = newSkill({ publication: "unpublished", enabled: false });
  await db.insert(agentSkills).values([skill, firstDraft]);
  const skillId = skill.id;
  await db.insert(agentSkillDrafts).values({
    organizationId,
    skillId,
    body: "New terms",
    baseBodySha256: "a".repeat(64),
  });
  await db.insert(agentSkillDraftFiles).values({
    organizationId,
    skillId,
    id: createSafeId<"agentSkillResource">(),
    path: "terms.md",
    content: "Terms",
    sizeBytes: 5,
  });
  const read = async () =>
    await as(person.id)(async (tx) => ({
      skills: await tx.$count(agentSkills),
      drafts: await tx.$count(agentSkillDrafts),
      files: await tx.$count(agentSkillDraftFiles),
    }));
  const published = { skills: 1, drafts: 0, files: 0 };
  expect(await read()).toEqual(published);
  await db.insert(agentSkillGrants).values({
    organizationId,
    skillId: null,
    granteeType: "group",
    granteeGroupId: groupId,
    tier: "edit",
  });
  expect(await read()).toEqual({ skills: 2, drafts: 1, files: 1 });
  await db
    .delete(agentSkillGrants)
    .where(eq(agentSkillGrants.granteeGroupId, groupId));
  expect(await read()).toEqual(published);
});

test("grants on a skill are managed by whoever administers it", async () => {
  const skill = newSkill();
  await db.insert(agentSkills).values(skill);
  const forColleague = {
    organizationId,
    skillId: skill.id,
    granteeType: "user",
    granteeUserId: colleague.id,
    tier: "edit",
    createdBy: person.id,
  } as const;
  const attempt = async (
    run: (tx: Transaction) => Promise<{ skillId: string | null }[]>,
  ) => {
    const result = await Result.tryPromise(
      async () =>
        await as(person.id)(async (scoped) => {
          const tx = testTransaction(scoped);
          return await undone(tx, async () => await run(tx));
        }),
    );
    if (result.isOk()) {
      return result.value.length;
    }
    const code = getPgErrorCode(result.error);
    // Without edit access the scope trigger cannot lock the skill and refuses
    // first; with it, the policy does.
    return code === PG_ERROR.INSUFFICIENT_PRIVILEGE ||
      code === PG_ERROR.CHECK_VIOLATION
      ? "refused"
      : panic("not a refusal of the grant", { code });
  };
  const insert = async (values: typeof agentSkillGrants.$inferInsert) =>
    await attempt(
      async (tx) =>
        await tx
          .insert(agentSkillGrants)
          .values(values)
          .returning({ skillId: agentSkillGrants.skillId }),
    );
  const onSkill = and(
    eq(agentSkillGrants.organizationId, organizationId),
    eq(agentSkillGrants.skillId, skill.id),
    eq(agentSkillGrants.granteeType, "organization"),
  );
  const remove = async () =>
    await attempt(
      async (tx) =>
        await tx
          .delete(agentSkillGrants)
          .where(onSkill)
          .returning({ skillId: agentSkillGrants.skillId }),
    );
  const raise = async () =>
    await attempt(
      async (tx) =>
        await tx
          .update(agentSkillGrants)
          .set({ tier: "edit" })
          .where(onSkill)
          .returning({ skillId: agentSkillGrants.skillId }),
    );
  const forAllSkills = { ...forColleague, skillId: null };

  for (const tier of [null, "view", "edit"] as const) {
    await db
      .delete(agentSkillGrants)
      .where(eq(agentSkillGrants.granteeUserId, person.id));
    if (tier !== null) {
      await db.insert(agentSkillGrants).values({
        ...forColleague,
        createdBy: null,
        granteeUserId: person.id,
        tier,
      });
    }
    expect(await insert(forColleague)).toBe("refused");
    expect(await raise()).toBe(0);
    expect(await remove()).toBe(0);
  }

  await db
    .update(agentSkillGrants)
    .set({ tier: "admin" })
    .where(eq(agentSkillGrants.granteeUserId, person.id));
  expect(await insert(forColleague)).toBe(1);
  expect(await raise()).toBe(1);
  expect(await remove()).toBe(1);
  // A grant names who gave it, and all skills are the managers' to share.
  expect(await insert({ ...forColleague, createdBy: colleague.id })).toBe(
    "refused",
  );
  expect(await insert(forAllSkills)).toBe("refused");
  await setRole("admin");
  expect(await insert(forAllSkills)).toBe(1);
  // The administrator of a skill whose matter they do not reach has no say.
  const elsewhere = newSkill({ boundWorkspaceId: ids.wsA2 });
  await db.insert(agentSkills).values(elsewhere);
  expect(await insert({ ...forColleague, skillId: elsewhere.id })).toBe(
    "refused",
  );
});

/**
 * Policies on rows of a skill that do not ask for a tier themselves, with why
 * they need not.
 */
const POLICIES_WITHOUT_TIER: Readonly<Record<string, string>> = {
  agent_skill_insert: "a new skill has no grants; its trigger writes them",
  library_usage_items_organization_select: "counts under an id, no name",
  library_usage_items_organization_insert: "counts under an id, no name",
  library_usage_items_organization_update: "counts under an id, no name",
  skill_grant_select: "names who has access, for every member",
};

test("every policy on a skill or its rows asks for a tier, or says why not", async () => {
  const { rows } = await db.execute<{
    policy: string;
    tiered: boolean;
  }>(sql`
    SELECT DISTINCT policy.policyname AS policy,
      (coalesce(policy.qual, '') || coalesce(policy.with_check, ''))
        LIKE '%agent_skill_has_tier%' AS tiered
    FROM pg_policies policy
    WHERE policy.schemaname = 'public'
      AND 'stella' = ANY (policy.roles)
      AND policy.permissive = 'PERMISSIVE'
      AND (policy.tablename = 'agent_skills' OR EXISTS (
        SELECT 1 FROM pg_constraint key
        WHERE key.contype = 'f'
          AND key.confrelid = 'public.agent_skills'::regclass
          AND key.conrelid = format('public.%I', policy.tablename)::regclass
      ))
    ORDER BY 1`);
  expect(rows.length).toBeGreaterThan(20);
  expect(
    rows.flatMap(({ policy, tiered }) => (tiered ? [] : [policy])),
  ).toEqual(Object.keys(POLICIES_WITHOUT_TIER).toSorted());
});

const DRIZZLE = nodePath.resolve(import.meta.dir, "../../drizzle");
const SKILL_ACCESS = "20261228154041_skill_access";
const migrationSql = (name: string) =>
  readFileSync(nodePath.join(DRIZZLE, name, "migration.sql"), "utf-8");

test("the skill access migration leaves every policy as the schema declares it", async () => {
  const statements = migrationSql(SKILL_ACCESS).split(
    "--> statement-breakpoint",
  );
  const named = statements.flatMap((statement) => {
    const match = /^(ALTER|CREATE) POLICY (\w+) ON (\w+)/mu.exec(statement);
    return match === null
      ? []
      : [
          {
            action: match[1],
            policy: match[2] ?? panic("a policy has a name"),
            table: match[3] ?? panic("a policy has a table"),
          },
        ];
  });
  expect(named.length).toBeGreaterThan(20);
  await db.transaction(async (tx) => {
    const policies = async () =>
      (
        await tx.execute(sql`
          SELECT polname, polrelid::regclass::text AS relation, polcmd,
            pg_get_expr(polqual, polrelid) AS using,
            pg_get_expr(polwithcheck, polrelid) AS check
          FROM pg_policy
          WHERE polname IN (${sql.join(
            named.map(({ policy }) => sql`${policy}`),
            sql`, `,
          )})
          ORDER BY polname`)
      ).rows;
    const declared = await policies();
    expect(declared).toHaveLength(named.length);
    for (const { action, policy, table } of named) {
      if (action === "CREATE") {
        await tx.execute(sql.raw(`DROP POLICY ${policy} ON ${table}`));
        continue;
      }
      // What the release before it left: no policy asks for a tier.
      const isInsert = declared.some(
        ({ polcmd, polname }) => polname === policy && polcmd === "a",
      );
      await tx.execute(
        sql.raw(
          `ALTER POLICY ${policy} ON ${table} ${isInsert ? "WITH CHECK" : "USING"} (false)`,
        ),
      );
    }
    for (const statement of statements) {
      await tx.execute(sql.raw(statement));
    }
    expect(await policies()).toEqual(declared);
    await tx.execute(sql`RESET lock_timeout`);
    await tx.execute(sql`RESET statement_timeout`);
  });
});

test("grants get their delete policy in the skill access migration and in no other", () => {
  // The default-grant repair adds a missing default grant only while the
  // grants have no delete policy: from then on a missing grant is somebody's
  // decision. Added in an earlier release, the policy would stop that repair
  // before it gave people the access they have; added again in a later one, it
  // would hide which release made the switch.
  const deletePolicy =
    /CREATE POLICY\s+\S+\s+ON\s+(?:public\.)?"?agent_skill_grants"?\s+(?:AS \w+\s+)?FOR (?:DELETE|ALL)\s+TO\s+"?stella"?/iu;
  const found = readdirSync(DRIZZLE, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map(({ name }) => name)
    .filter((name) => deletePolicy.test(migrationSql(name)));
  expect(found).toEqual([SKILL_ACCESS]);
});

test("the skill access migration starts only once every default grant exists", async () => {
  const flat = (text: string) => text.replaceAll(/\s+/gu, " ").trim();
  const check =
    migrationSql(SKILL_ACCESS)
      .split("--> statement-breakpoint")
      .find((statement) => statement.includes("DO $check$")) ??
    panic("the migration has no check");
  // The check and the repair must mean the same grants.
  expect(flat(check)).toContain(flat(defaultSkillGrantsOwed("agent_skills")));
  const run = async () =>
    await Result.tryPromise(async () => {
      await db.execute(sql.raw(check));
    });

  const matter = newSkill({
    boundWorkspaceId: ids.wsA1,
    userId: person.id,
  });
  await db.insert(agentSkills).values(matter);
  expect((await run()).isOk()).toBe(true);
  for (const granteeType of ["organization", "user"] as const) {
    await db.transaction(async (tx) => {
      await tx.execute(sql`SAVEPOINT before`);
      await tx
        .delete(agentSkillGrants)
        .where(
          and(
            eq(agentSkillGrants.skillId, matter.id),
            eq(agentSkillGrants.granteeType, granteeType),
          ),
        );
      const refused = await Result.tryPromise(async () => {
        await tx.execute(sql.raw(check));
      });
      await tx.execute(sql`ROLLBACK TO SAVEPOINT before`);
      expect(refused.isErr() ? getPgErrorCode(refused.error) : null).toBe(
        "55000",
      );
    });
  }
});
