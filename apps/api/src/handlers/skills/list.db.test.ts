import { panic } from "better-result";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import { listSkillMetadata } from "@stll/skills";
import { readSkillDisplayName } from "@stll/skills/frontmatter";

import { member, user } from "@/api/db/auth-schema";
import { agentSkills } from "@/api/db/schema";
import type { AgentSkillOrigin } from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import { LIMITS } from "@/api/lib/limits";
import {
  insertTestSkill,
  skillHandlerContext,
} from "@/api/tests/helpers/agent-skill-db";
import {
  mintAuthProviderId,
  mintAuthProviderIdValue,
} from "@/api/tests/helpers/auth-provider-id";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import listSkills from "./list";

type ListContext = Parameters<typeof listSkills.handler>[0];

let testDb: TestDatabase;
let ids: TestIds;

beforeAll(async () => {
  const fixture = await getRlsFixture();
  testDb = fixture.testDb;
  ids = fixture.ids;
});

afterAll(async () => {
  await releaseRlsFixture();
});

describe("listing skills", () => {
  test("returns every shipped built-in skill beside the installed page", async () => {
    const result = await listSkills.handler(
      skillHandlerContext<ListContext>({
        testDb,
        organizationId: ids.orgB,
        userId: ids.userB1,
        query: {},
      }),
    );
    if (!("builtIn" in result)) {
      throw new Error("expected the skills list to succeed");
    }

    expect(result.builtIn.map(({ slug }) => slug)).toEqual(
      listSkillMetadata().map(({ name }) => name),
    );
    // A built-in is shown under its title; its slug stays the identifier.
    expect(result.builtIn.map(({ name }) => name)).toEqual(
      listSkillMetadata().map(readSkillDisplayName),
    );
    for (const skill of result.builtIn) {
      expect(skill).toMatchObject({
        enabled: true,
        id: skill.slug,
        origin: "built-in",
        scope: "built-in",
      });
    }
    expect(result.builtIn.length).toBeGreaterThan(0);
  });
});

const insertListedSkill = async (
  origin: AgentSkillOrigin,
  edit?: { updatedBy: string; updatedAt: Date },
) => {
  const skillId = await insertTestSkill(testDb, {
    organizationId: ids.orgB,
    userId: ids.userB1,
    origin,
  });
  if (edit !== undefined) {
    await testDb
      .update(agentSkills)
      .set(edit)
      .where(eq(agentSkills.id, skillId));
  }
  return skillId;
};

const listedSkill = async (skillId: SafeId<"agentSkill">) => {
  const result = await listSkills.handler(
    skillHandlerContext<ListContext>({
      testDb,
      organizationId: ids.orgB,
      userId: ids.userB1,
      query: { limit: LIMITS.agentSkillsPageSizeMax },
    }),
  );
  if (!("installed" in result)) {
    return panic("expected the skills list to succeed");
  }
  const skill = result.installed.find(({ id }) => id === skillId);
  if (!skill) {
    return panic("expected the fixture skill on the first page");
  }
  return skill;
};

describe("a listed skill's last change", () => {
  test("names the member who made it, and when", async () => {
    const at = new Date("2026-09-01T10:00:00.000Z");
    const skillId = await insertListedSkill("authored", {
      updatedBy: ids.userB1,
      updatedAt: at,
    });

    expect(await listedSkill(skillId)).toMatchObject({
      updatedBy: { id: ids.userB1, name: "User B1", image: null },
      updatedAt: at,
    });
  });

  test("does not name an editor outside the organization", async () => {
    // userA2 belongs to orgA only.
    const skillId = await insertListedSkill("authored", {
      updatedBy: ids.userA2,
      updatedAt: new Date("2026-09-01T10:00:00.000Z"),
    });

    expect((await listedSkill(skillId)).updatedBy).toBeNull();
  });

  test("names no one once the editor has left the organization", async () => {
    const editorId = mintAuthProviderId<"user">();
    await testDb.insert(user).values({
      id: editorId,
      name: "Former Member",
      email: `${editorId}@test.local`,
    });
    const membershipId = mintAuthProviderIdValue();
    await testDb.insert(member).values({
      id: membershipId,
      organizationId: ids.orgB,
      userId: editorId,
      role: "member",
      createdAt: new Date(),
    });
    const skillId = await insertListedSkill("default", {
      updatedBy: editorId,
      updatedAt: new Date("2026-09-01T10:00:00.000Z"),
    });
    await testDb.delete(member).where(eq(member.id, membershipId));

    expect((await listedSkill(skillId)).updatedBy).toBeNull();
  });

  test("a starter skill no one has changed keeps the time it was seeded", async () => {
    const skill = await listedSkill(await insertListedSkill("default"));

    expect(skill.updatedBy).toBeNull();
    expect(skill.updatedAt).toEqual(skill.createdAt);
  });
});
