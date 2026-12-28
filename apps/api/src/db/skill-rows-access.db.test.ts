import { panic } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq, is, sql } from "drizzle-orm";
import { getTableConfig, PgTable } from "drizzle-orm/pg-core";

import { createSafeId } from "@/api/lib/branded-types";
import { latestTestSkillRevisionId } from "@/api/tests/helpers/agent-skill-db";
import { planLines } from "@/api/tests/helpers/explain-plan";
import { skillBlindTestStateFields } from "@/api/tests/helpers/skill-blind-test-state-fields";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import {
  getTestDb,
  releaseTestDb,
  type TestDatabase,
} from "@/api/tests/security/test-utils";

import * as schema from "./schema";
import { createScopedDb } from "./scoped";

const ids = createTestIds();
const organizationId = ids.orgA;
const userId = ids.userA1;
const HASH = "a".repeat(64);
const SEALED = Buffer.from("sealed");

let db: TestDatabase;
beforeAll(async () => {
  db = await getTestDb();
  await setupRlsTestData(db, ids);
});
afterAll(releaseTestDb);

const schemaExports: Record<string, unknown> = { ...schema };

/** Every table with a foreign key to a skill, as the schema declares them. */
const TABLES_OF_A_SKILL = Object.values(schemaExports)
  .filter((value): value is PgTable => is(value, PgTable))
  .filter((table) =>
    getTableConfig(table).foreignKeys.some(
      (key) => key.reference().foreignTable === schema.agentSkills,
    ),
  );

/** Tables that answer whoever lost the skill as before, with why they may. */
const READ_WITHOUT_THE_SKILL: Readonly<Record<string, string>> = {
  agent_skill_grants:
    "the level is computed from these rows as the caller; they name people and groups, never the skill's text",
  library_usage_items:
    "counts under an id; the lists that show them start from the skill",
};
/** Tables no application role reads at all. */
const OWNER_ONLY: Readonly<Record<string, string>> = {
  agent_skill_law_jobs: "the worker's own queue",
};

const newTest = (skillId: typeof schema.agentSkills.$inferSelect.id) => ({
  organizationId,
  userId,
  workspaceId: ids.wsA1,
  skillId,
  skillContentHash: HASH,
  status: "completed" as const,
  ...skillBlindTestStateFields("completed"),
  documentCount: 1,
  promptVersion: 1,
  confirmedUnits: 1,
  packetCiphertext: SEALED,
  packetIv: SEALED,
  outcomeCiphertext: SEALED,
  outcomeIv: SEALED,
  expiresAt: new Date("2099-01-01T00:00:00.000Z"),
});

const insertSkills = async (count: number) =>
  await db
    .insert(schema.agentSkills)
    .values(
      Array.from({ length: count }, () => ({
        organizationId,
        userId: ids.userA2,
        scope: "team" as const,
        origin: "authored" as const,
        slug: Bun.randomUUIDv7(),
        name: "Review",
        description: "Review terms",
        contentHash: HASH,
        body: "Read the agreement.",
      })),
    )
    .returning({ id: schema.agentSkills.id });

const grantEdit = async (
  skillId: typeof schema.agentSkills.$inferSelect.id,
) => {
  await db.insert(schema.agentSkillGrants).values({
    organizationId,
    skillId,
    granteeType: "user",
    granteeUserId: userId,
    tier: "edit",
    createdBy: ids.userAdmin,
  });
};

/** One row of the skill in each table a person reads, as the owner. */
const insertRows = async (testId = createSafeId<"skillBlindTest">()) => {
  const { id: skillId } =
    (await insertSkills(1)).at(0) ?? panic("The skill was not stored");
  // Storing a skill writes its first revision.
  const revisionId = await latestTestSkillRevisionId(db, skillId);
  await db.insert(schema.agentSkillResources).values({
    organizationId,
    skillId,
    path: "references/notes.md",
    content: "Notes",
    sizeBytes: 5,
  });
  await db.insert(schema.agentSkillDrafts).values({
    organizationId,
    skillId,
    fields: { description: "Another summary" },
  });
  await db.insert(schema.agentSkillProposals).values({
    organizationId,
    skillId,
    baseRevisionId: revisionId,
    body: "Read the agreement twice.",
  });
  await db.insert(schema.agentSkillComments).values({
    organizationId,
    skillId,
    revisionId,
    rangeStart: 0,
    rangeEnd: 4,
    anchorText: "Read",
    body: "Why?",
  });
  await db.insert(schema.agentSkillCitations).values({
    organizationId,
    skillId,
    revisionId,
    country: "CZE",
    eli: "/eli/cz/sb/2012/89",
    anchor: "par_1",
    provision: "§ 1",
    passage: "§ 1",
    documentId: createSafeId<"legislationDocument">(),
    kind: "dated",
    appliedVersion: "2026-01-01",
  });
  await db.insert(schema.libraryUsageItems).values({
    organizationId,
    itemKind: "skill",
    itemId: skillId,
    skillId,
  });
  await db
    .insert(schema.skillBuilds)
    .values({ organizationId, userId, skillId, mode: "own_files" });
  await db
    .insert(schema.skillBlindTests)
    .values({ ...newTest(skillId), id: testId });
  return skillId;
};

/** The tables in which the person reads a row of the skill. */
const readableOf = async (
  skillId: typeof schema.agentSkills.$inferSelect.id,
): Promise<string[]> => {
  const asMember = createScopedDb(db, [ids.wsA1], organizationId, userId);
  const found: string[] = [];
  for (const table of TABLES_OF_A_SKILL) {
    const { name } = getTableConfig(table);
    if (Object.hasOwn(OWNER_ONLY, name)) {
      continue;
    }
    const rows = await asMember(
      async (tx) =>
        await tx
          .select({ one: sql`1` })
          .from(table)
          .where(sql`${sql.identifier("skill_id")} = ${skillId}`),
    );
    if (rows.length > 0) {
      found.push(name);
    }
  }
  return found.toSorted();
};

test("whoever loses a skill reads no row of it in any table", async () => {
  const names = TABLES_OF_A_SKILL.map((table) => getTableConfig(table).name);
  const skillId = await insertRows();
  // A reader sees the current publication, even when they wrote the test.
  expect(await readableOf(skillId)).toEqual([
    "agent_skill_citations",
    "agent_skill_grants",
    "agent_skill_resources",
    "agent_skill_revisions",
    "library_usage_items",
  ]);
  await grantEdit(skillId);
  // Every table is tried: a new one needs its row above, or a reason not to.
  expect(await readableOf(skillId)).toEqual(
    names.filter((name) => !Object.hasOwn(OWNER_ONLY, name)).toSorted(),
  );

  await db
    .delete(schema.agentSkillGrants)
    .where(eq(schema.agentSkillGrants.skillId, skillId));
  await db.insert(schema.agentSkillGrants).values({
    organizationId,
    skillId,
    granteeType: "user",
    granteeUserId: ids.userA2,
    tier: "admin",
  });
  expect(await readableOf(skillId)).toEqual(
    Object.keys(READ_WITHOUT_THE_SKILL).toSorted(),
  );
});

test("a table no application role reads has only its owner's policy", () => {
  for (const name of Object.keys(OWNER_ONLY)) {
    const table =
      TABLES_OF_A_SKILL.find((item) => getTableConfig(item).name === name) ??
      panic(`${name} no longer names a skill`);
    expect(
      getTableConfig(table).policies.map(({ name: policy, to }) => ({
        policy,
        to,
      })),
    ).toEqual([{ policy: "agent_skill_law_jobs_owner", to: "public" }]);
  }
});

test("a deleted skill's tests are read by nobody", async () => {
  const id = createSafeId<"skillBlindTest">();
  const skillId = await insertRows(id);
  await grantEdit(skillId);
  const asAuthor = createScopedDb(db, [ids.wsA1], organizationId, userId);
  // Deletion clears the skill reference. Follow this test by its own id.
  const read = async () =>
    await asAuthor(
      async (tx) =>
        await tx
          .select({ id: schema.skillBlindTests.id })
          .from(schema.skillBlindTests)
          .where(eq(schema.skillBlindTests.id, id)),
    );
  expect(await read()).toEqual([{ id }]);
  await db.delete(schema.agentSkills).where(eq(schema.agentSkills.id, skillId));
  expect(await read()).toEqual([]);
});

test("the author's list of a skill's tests asks for the skill once, however many there are", async () => {
  const pagesFor = async (count: number) => {
    const { id: skillId } =
      (await insertSkills(1)).at(0) ?? panic("The skill was not stored");
    await grantEdit(skillId);
    await db
      .insert(schema.skillBlindTests)
      .values(Array.from({ length: count }, () => newTest(skillId)));
    await db.execute(sql`ANALYZE skill_blind_tests, agent_skills, member`);
    const asAuthor = createScopedDb(db, [ids.wsA1], organizationId, userId);
    return await asAuthor(async (tx) => {
      const list = tx
        .select({ id: schema.skillBlindTests.id })
        .from(schema.skillBlindTests)
        .where(eq(schema.skillBlindTests.skillId, skillId));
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
  // Tests of one skill fit on a few pages; the skill itself is read once.
  const PAGES = 60;
  expect(await pagesFor(5)).toBeLessThanOrEqual(PAGES);
  expect(await pagesFor(50)).toBeLessThanOrEqual(PAGES);
});
