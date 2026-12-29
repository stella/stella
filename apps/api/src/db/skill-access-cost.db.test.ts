import { panic } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { asc, desc, eq, sql } from "drizzle-orm";

import { planLines } from "@/api/tests/helpers/explain-plan";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import {
  getTestDb,
  releaseTestDb,
  type TestDatabase,
} from "@/api/tests/security/test-utils";

import { agentSkillGrants, agentSkills, organizationGroups } from "./schema";
import { createScopedDb } from "./scoped";

const ids = createTestIds();
const organizationId = ids.orgA;
const GROUPS = 4;

let db: TestDatabase;
beforeAll(async () => {
  db = await getTestDb();
  await setupRlsTestData(db, ids);
  await db.insert(organizationGroups).values(
    Array.from({ length: GROUPS }, (_, index) => ({
      organizationId,
      name: `Reviewers ${String(index)}`,
      nameKey: `reviewers ${String(index)}`,
    })),
  );
});
afterAll(releaseTestDb);

/** Pages an ordinary member's list of `count` skills reads, 5 grants each. */
const pagesForList = async (count: number) => {
  await db
    .delete(agentSkills)
    .where(eq(agentSkills.organizationId, organizationId));
  await db.insert(agentSkills).values(
    Array.from({ length: count }, (_, index) => ({
      organizationId,
      userId: ids.userA2,
      scope: "team" as const,
      origin: "authored" as const,
      slug: `listed-${String(index)}`,
      name: `Listed ${String(index)}`,
      description: "Review terms",
      contentHash: "a".repeat(64),
      body: "Read the agreement.",
    })),
  );
  // Each skill has its default grant for everyone already.
  await db.execute(sql`
    INSERT INTO agent_skill_grants
      (organization_id, skill_id, grantee_type, grantee_group_id, tier)
    SELECT s.organization_id, s.id, 'group', g.id, 'edit'
    FROM agent_skills s
    JOIN organization_groups g ON g.organization_id = s.organization_id
    WHERE s.organization_id = ${organizationId}
  `);
  expect(
    await db.$count(
      agentSkillGrants,
      eq(agentSkillGrants.organizationId, organizationId),
    ),
  ).toBe(count * (GROUPS + 1));
  await db.execute(sql`ANALYZE agent_skills, agent_skill_grants, member`);
  const asMember = createScopedDb(db, [], organizationId, ids.userA1);
  return await asMember(async (tx) => {
    const list = tx
      .select({ id: agentSkills.id })
      .from(agentSkills)
      .where(eq(agentSkills.organizationId, organizationId))
      .orderBy(desc(agentSkills.enabled), asc(agentSkills.name));
    expect(await list).toHaveLength(count);
    const plan = planLines(
      await tx.execute(
        sql`EXPLAIN (ANALYZE, BUFFERS, COSTS OFF, TIMING OFF) ${list.getSQL()}`,
      ),
    );
    const pages = plan
      .map((line) => /Buffers: shared hit=(\d+)(?: read=(\d+))?/u.exec(line))
      .find((match) => match !== null);
    return pages
      ? Number(pages[1]) + Number(pages[2] ?? 0)
      : panic("The plan states no pages");
  });
};

test("listing skills reads a few pages for each, however many there are", async () => {
  const PAGES_PER_SKILL = 12;
  const some = await pagesForList(125);
  const many = await pagesForList(500);
  expect(many).toBeLessThanOrEqual(500 * PAGES_PER_SKILL);
  // Four times the skills: a read of all grants for each would be sixteen.
  expect(many).toBeLessThanOrEqual(some * 5);
});
