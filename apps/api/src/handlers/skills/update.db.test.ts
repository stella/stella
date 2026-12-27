import { Result } from "better-result";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq, inArray, sql } from "drizzle-orm";

import { SKILL_ICONS } from "@stll/api-contract/skill-icon";
import { STARTER_SKILLS } from "@stll/skills/starter-skills";

import { agentSkills } from "@/api/db/schema";
import { hashSkillPackageContent } from "@/api/lib/agent-skills/content-hash";
import type { SafeId } from "@/api/lib/branded-types";
import {
  handlerFailure,
  insertTestSkill,
  skillBase,
  skillHandlerContext,
} from "@/api/tests/helpers/agent-skill-db";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import updateSkill from "./update";

type UpdateContext = Parameters<typeof updateSkill.handler>[0];
type UpdateBody = Omit<UpdateContext["body"], "expectedCopyVersion">;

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

type SeedSkillOptions = {
  publication: "published" | "unpublished";
  updatedAt?: Date;
};

const seedSkill = async ({ publication, updatedAt }: SeedSkillOptions) => {
  const skillId = await insertTestSkill(testDb, {
    organizationId: ids.orgA,
    userId: ids.userAdmin,
    scope: "team",
    publication,
    edit: updatedAt ? { updatedAt, updatedBy: ids.userAdmin } : undefined,
  });
  skillIds.push(skillId);
  return skillId;
};

const update = async (
  skillId: SafeId<"agentSkill">,
  body: UpdateBody,
  base?: string,
) =>
  await updateSkill.handler(
    skillHandlerContext<UpdateContext>({
      testDb,
      organizationId: ids.orgA,
      userId: ids.userAdmin,
      body: {
        ...body,
        expectedCopyVersion: base ?? (await skillBase(testDb, skillId)),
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
  const start = new Date("2026-01-01T00:00:00.000Z");
  const skillId = await seedSkill({
    publication: "published",
    updatedAt: start,
  });
  const before = await skillBase(testDb, skillId);
  expect(await update(skillId, { enabled: false }, before)).toMatchObject({
    copyVersion: before,
  });
  expect(await skillBase(testDb, skillId)).toBe(before);
  const [row] = await testDb
    .select({
      updatedBy: agentSkills.updatedBy,
      updatedAt: agentSkills.updatedAt,
    })
    .from(agentSkills)
    .where(eq(agentSkills.id, skillId));
  expect(row?.updatedBy).toBe(ids.userAdmin);
  expect(row?.updatedAt.getTime()).toBeGreaterThan(start.getTime());
});

describe("a skill's icon", () => {
  const storedIcon = async (skillId: SafeId<"agentSkill">) => {
    const [row] = await testDb
      .select({ icon: agentSkills.icon })
      .from(agentSkills)
      .where(eq(agentSkills.id, skillId));
    return row?.icon;
  };

  test("a skill starts with none picked and keeps its text when another is picked", async () => {
    const skillId = await seedSkill({ publication: "published" });
    expect(await storedIcon(skillId)).toBeNull();
    const before = await skillBase(testDb, skillId);
    expect(await update(skillId, { icon: "lease" }, before)).toMatchObject({
      copyVersion: before,
    });
    expect(await storedIcon(skillId)).toBe("lease");
    expect(await skillBase(testDb, skillId)).toBe(before);
  });

  test("a renamed starter skill keeps the sign it came with", async () => {
    const [starter] = STARTER_SKILLS;
    const skillId = await seedSkill({ publication: "published" });
    await testDb
      .update(agentSkills)
      .set({ origin: "default", slug: starter.slug })
      .where(eq(agentSkills.id, skillId));
    await update(
      skillId,
      { name: "Our summary" },
      await skillBase(testDb, skillId),
    );
    expect(await storedIcon(skillId)).toBe(starter.icon);
  });

  test("the database accepts every icon of the set and nothing else", async () => {
    const skillId = await seedSkill({ publication: "published" });
    for (const icon of SKILL_ICONS) {
      await testDb
        .update(agentSkills)
        .set({ icon })
        .where(eq(agentSkills.id, skillId));
    }
    const written = await Result.tryPromise(
      async () =>
        await testDb
          .update(agentSkills)
          .set({ icon: sql`'matter'` })
          .where(eq(agentSkills.id, skillId)),
    );
    expect(written.isErr()).toBe(true);
    expect(await storedIcon(skillId)).toBe(SKILL_ICONS.at(-1));
  });
});

describe("renaming a skill", () => {
  test("derives a valid slug from the new name", async () => {
    const skillId = await seedSkill({ publication: "unpublished" });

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
    const first = await seedSkill({ publication: "unpublished" });
    const second = await seedSkill({ publication: "unpublished" });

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
  test("every database write of the text makes another copy, whatever the clock says", async () => {
    // Ahead of the clock: neither the order nor the distance of dates counts.
    const start = new Date("2099-01-01T00:00:00.000Z");
    const skillId = await seedSkill({
      publication: "unpublished",
      updatedAt: start,
    });
    const versions = [await skillBase(testDb, skillId)];
    for (const body of ["First text.", "Second text.", "First text."]) {
      await testDb
        .update(agentSkills)
        .set({ body, updatedAt: start })
        .where(eq(agentSkills.id, skillId));
      versions.push(await skillBase(testDb, skillId));
    }
    expect(new Set(versions).size).toBe(versions.length);
    for (const stale of versions.slice(0, -1)) {
      expect(
        handlerFailure(await update(skillId, { body: "Stale." }, stale)),
      ).toMatchObject({
        code: 409,
        refusal: "version_conflict",
      });
    }
    expect(
      handlerFailure(
        await update(skillId, { body: "Current." }, versions.at(-1)),
      ),
    ).toBeNull();
  });

  test("two writers sharing a base cannot replace each other's instructions", async () => {
    const skillId = await seedSkill({ publication: "unpublished" });
    const base = await skillBase(testDb, skillId);
    const first = await update(
      skillId,
      { body: "Concurrently edited instructions." },
      base,
    );
    expect(handlerFailure(first)).toBeNull();
    expect(first).toMatchObject({
      copyVersion: await skillBase(testDb, skillId),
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
    const skillId = await seedSkill({ publication: "unpublished" });

    const result = await updateSkill.handler(
      skillHandlerContext<UpdateContext>({
        testDb,
        organizationId: ids.orgA,
        userId: ids.userA2,
        role: "member",
        body: {
          expectedCopyVersion: await skillBase(testDb, skillId),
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
