import { panic, Result } from "better-result";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import { EMAIL_SKILL_REFUSAL_CODE } from "@stll/api-contract/outlook-ai-codes";

import { agentSkillResources, agentSkills } from "@/api/db/schema";
import { createAskEmail } from "@/api/handlers/ai/ask-email";
import { loadEmailSkill } from "@/api/handlers/ai/email-skill";
import listEmailSkills from "@/api/handlers/ai/email-skills";
import { ACTIVE_SKILL_BODY_PROMPT_MAX_CHARS } from "@/api/lib/agent-skills/skills";
import { AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditEvent } from "@/api/lib/audit-log";
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { LIMITS } from "@/api/lib/limits";
import {
  insertTestSkill,
  skillHandlerContext,
} from "@/api/tests/helpers/agent-skill-db";
import { cloudOnlyCompletionDeps } from "@/api/tests/helpers/cloud-completion-deps";
import { testModelAdmission } from "@/api/tests/helpers/model-dispatch-admission";
import { emailSkillsScalingScenario } from "@/api/tests/read-scaling/email-skills";
import { readScalingViolations } from "@/api/tests/read-scaling/measurement";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

type ListContext = Parameters<typeof listEmailSkills.handler>[0];

let testDb: TestDatabase;
let ids: TestIds;

beforeAll(async () => {
  const fixture = await getRlsFixture();
  testDb = fixture.testDb;
  ids = fixture.ids;

  const mine = { organizationId: ids.orgA, userId: ids.userA1 };
  const plain = await insertTestSkill(testDb, { ...mine, slug: "plain" });
  await testDb
    .update(agentSkills)
    .set({ icon: "contract" })
    .where(eq(agentSkills.id, plain));
  await insertTestSkill(testDb, {
    ...mine,
    body: "x".repeat(ACTIVE_SKILL_BODY_PROMPT_MAX_CHARS + 1),
    slug: "long",
  });
  await insertTestSkill(testDb, {
    ...mine,
    body: `${"x".repeat(ACTIVE_SKILL_BODY_PROMPT_MAX_CHARS - 1)}📄`,
    slug: "over-by-one",
  });
  await insertTestSkill(testDb, {
    ...mine,
    slug: "unpublished",
    publication: "unpublished",
  });
  await testDb.insert(agentSkillResources).values({
    content: "x",
    organizationId: ids.orgA,
    path: "references/terms.md",
    sizeBytes: 1,
    skillId: await insertTestSkill(testDb, { ...mine, slug: "with-files" }),
  });
  await insertTestSkill(testDb, {
    ...mine,
    binding: { boundClientId: null, boundWorkspaceId: ids.wsA1 },
    slug: "of-the-matter",
  });
  await insertTestSkill(testDb, {
    ...mine,
    binding: { boundClientId: null, boundWorkspaceId: ids.wsA1 },
    slug: "skill-builder",
  });
  await insertTestSkill(testDb, {
    organizationId: ids.orgA,
    slug: "of-a-colleague",
    userId: ids.userA2,
  });
});

afterAll(async () => {
  await releaseRlsFixture();
});

const context = (auditEvents: AuditEvent[] = []) =>
  skillHandlerContext<ListContext>({
    auditEvents,
    organizationId: ids.orgA,
    query: {},
    testDb,
    userId: ids.userA1,
    workspaceIds: [ids.wsA1],
  });

const listed = async (workspaceId?: SafeId<"workspace">) => {
  const result = await listEmailSkills.handler({
    ...context(),
    getWorkspaceAccess: async (id) =>
      id === ids.wsA1 ? { id, status: "active" } : null,
    query: workspaceId === undefined ? {} : { workspaceId },
  });
  return "skills" in result
    ? new Map(result.skills.map(({ needs, slug }) => [slug, needs]))
    : null;
};

const load = async (
  slug: string,
  workspaceId: SafeId<"workspace"> | null = null,
) => {
  const events: AuditEvent[] = [];
  const { recordAuditEvent, safeDb } = context(events);
  const menu = await listEmailSkills.handler({
    ...context(),
    getWorkspaceAccess: async (id) =>
      id === ids.wsA1 ? { id, status: "active" } : null,
    query: workspaceId === null ? {} : { workspaceId },
  });
  const selected =
    "skills" in menu
      ? menu.skills.find((item) => item.slug === slug)
      : undefined;
  const result = await loadEmailSkill({
    organizationId: ids.orgA,
    recordAuditEvent,
    safeDb,
    selectionId: selected?.chat.id ?? "0".repeat(64),
    userId: ids.userA1,
    workspaceId,
  });
  return { events, result };
};

describe("the skills the add-in lists", () => {
  test("the menu carries the icon chosen for the skill", async () => {
    const menu = await listEmailSkills.handler(context());
    expect(
      "skills" in menu &&
        menu.skills.find(({ slug }) => slug === "plain")?.icon,
    ).toBe("contract");
  });

  test("are the person's own, each with what it needs", async () => {
    const skills = (await listed()) ?? panic("expected the skills to load");

    expect(skills.get("plain")).toBeNull();
    expect(skills.get("long")).toBe("files");
    expect(skills.get("over-by-one")).toBe("files");
    expect(skills.has("unpublished")).toBe(false);
    expect(skills.get("with-files")).toBe("files");
    expect(skills.get("playbook-builder")).toBe("tools");
    expect(skills.has("of-a-colleague")).toBe(false);
    expect(skills.has("of-the-matter")).toBe(false);
  });

  test("the same person in another organization cannot reuse a skill link", async () => {
    const linkIn = async (organizationId: TestIds["orgA"]) => {
      const result = await listEmailSkills.handler(
        skillHandlerContext<ListContext>({
          organizationId,
          query: {},
          testDb,
          userId: ids.userA1,
        }),
      );
      if (!("skills" in result)) {
        return panic("expected a skill menu");
      }
      return (
        result.skills.find((skill) => skill.slug === "playbook-builder")?.chat
          .id ?? panic("expected a built-in")
      );
    };
    expect(await linkIn(ids.orgA)).not.toBe(await linkIn(ids.orgB));
  });

  test("include a matter's skill with that matter open", async () => {
    expect((await listed(ids.wsA1))?.has("of-the-matter")).toBe(true);
  });

  test("a built-in hidden by a matter-bound installation cannot start a different chat", async () => {
    const read = async (workspaceId?: SafeId<"workspace">) => {
      const result = await listEmailSkills.handler({
        ...context(),
        getWorkspaceAccess: async (id) =>
          id === ids.wsA1 ? { id, status: "active" } : null,
        query: { purpose: "chat", ...(workspaceId ? { workspaceId } : {}) },
      });
      if (!("skills" in result)) {
        return panic("expected a chat menu");
      }
      return result.skills.find((item) => item.slug === "skill-builder");
    };
    expect((await listed())?.has("skill-builder")).toBe(true);
    expect(await read()).toBeUndefined();
    expect((await read(ids.wsA1))?.installedId).toBeString();
  });

  test("archived matters allow email reads but cannot start a chat", async () => {
    const read = async (purpose?: "chat") => {
      const result = await listEmailSkills.handler({
        ...context(),
        getWorkspaceAccess: async (id) => ({ id, status: "archived" }),
        query: { workspaceId: ids.wsA1, ...(purpose ? { purpose } : {}) },
      });
      return "skills" in result;
    };
    expect(await read()).toBe(true);
    expect(await read("chat")).toBe(false);
  });

  test("do not open for a matter the person cannot open", async () => {
    expect(await listed(ids.wsB1)).toBeNull();
    expect(await listed(toSafeId<"workspace">(Bun.randomUUIDv7()))).toBeNull();
  });
});

describe("a skill picked for an email", () => {
  test("a matter skill searches documents only for a typed question", async () => {
    const workspaceId = ids.wsA1;
    const getWorkspaceAccess: ListContext["getWorkspaceAccess"] = async (id) =>
      id === workspaceId ? { id, status: "active" } : null;
    const menu = await listEmailSkills.handler({
      ...context(),
      getWorkspaceAccess,
      query: { workspaceId },
    });
    const skill =
      "skills" in menu
        ? menu.skills.find((row) => row.slug === "of-the-matter")?.chat.id
        : undefined;
    if (!skill) {
      return panic("Expected a selectable matter skill");
    }
    const queries: string[] = [];
    const ask = createAskEmail(
      () => ({
        ...cloudOnlyCompletionDeps(),
        generateText: async () => await Promise.resolve("Reviewed."),
      }),
      async ({ query }) => {
        queries.push(query);
        return await Promise.resolve(Result.ok([]));
      },
    );
    const run = async (question: string) =>
      await ask.handler({
        ...skillHandlerContext<Parameters<typeof ask.handler>[0]>({
          organizationId: ids.orgA,
          testDb,
          userId: ids.userA1,
          workspaceIds: [workspaceId],
          body: { question, originalBody: "Can we sign?", skill, workspaceId },
        }),
        getWorkspaceAccess,
        modelAdmission: testModelAdmission(ids.orgA, "email.ask"),
      });
    expect(await run("")).toMatchObject({ answer: "Reviewed." });
    expect(queries).toEqual([]);
    expect(await run("When can we sign?")).toMatchObject({
      answer: "Reviewed.",
    });
    expect(queries).toEqual(["When can we sign?"]);
  });

  test("loads and is recorded as read", async () => {
    const { events, result } = await load("plain");

    expect(result.unwrap()?.body).toBe("Follow the fixture instructions.");
    expect(events.map(({ resourceType }) => resourceType)).toEqual([
      AUDIT_RESOURCE_TYPE.AGENT_SKILL,
    ]);
  });

  test.each(["long", "over-by-one", "with-files", "playbook-builder"])(
    "%s is sent to the chat",
    async (slug) => {
      expect((await load(slug)).result).toMatchObject({
        error: { code: EMAIL_SKILL_REFUSAL_CODE.needsChat, status: 422 },
      });
    },
  );

  test("a selection from another member, organization or matter cannot be used", async () => {
    const selections = [
      { organizationId: ids.orgA, userId: ids.userA2, slug: "of-a-colleague" },
      {
        organizationId: ids.orgB,
        userId: ids.userA1,
        slug: "playbook-builder",
      },
      {
        organizationId: ids.orgA,
        userId: ids.userA1,
        slug: "of-the-matter",
        workspaceId: ids.wsA1,
      },
    ];
    for (const { organizationId, userId, slug, workspaceId } of selections) {
      const menu = await listEmailSkills.handler({
        ...skillHandlerContext<ListContext>({
          organizationId,
          userId,
          testDb,
          query: workspaceId ? { workspaceId } : {},
          workspaceIds: workspaceId ? [workspaceId] : [],
        }),
        getWorkspaceAccess: async (id) =>
          id === workspaceId ? { id, status: "active" } : null,
      });
      const choices =
        "skills" in menu ? menu.skills : panic("expected the original menu");
      const selectionId =
        choices.find((item) => item.slug === slug)?.chat.id ??
        panic("expected a real selection");
      const events: AuditEvent[] = [];
      const { recordAuditEvent, safeDb } = context(events);
      const result = await loadEmailSkill({
        organizationId: ids.orgA,
        userId: ids.userA1,
        workspaceId: null,
        selectionId,
        recordAuditEvent,
        safeDb,
      });
      expect(result).toMatchObject({
        error: { code: EMAIL_SKILL_REFUSAL_CODE.notFound, status: 404 },
      });
      expect(events).toHaveLength(0);
    }
  });

  test("an unknown selection has the same refusal", async () => {
    expect((await load("never-made")).result).toMatchObject({
      error: { code: EMAIL_SKILL_REFUSAL_CODE.notFound, status: 404 },
    });
  });

  test("a matter's skill loads with that matter open", async () => {
    expect((await load("of-the-matter", ids.wsA1)).result.isOk()).toBe(true);
  });
});

test("the list costs the same reads however many skills there are", async () => {
  // Another person's skills, so the lists above stay as they are.
  const caller = { organizationId: ids.orgB, userId: ids.userB1 };
  const measureWith = async (added: number) => {
    await Promise.all(
      Array.from({ length: added }, async (_, index) => {
        await insertTestSkill(testDb, {
          ...caller,
          slug: `many-${String(added)}-${String(index).padStart(3, "0")}`,
        });
      }),
    );
    return await emailSkillsScalingScenario.measure(
      skillHandlerContext({ ...caller, query: {}, testDb }),
    );
  };
  const small = await measureWith(10);
  const large = await measureWith(60);

  expect(large.rows).toBe(small.rows + 60);
  // A member rejoining can regain starter skills after filling their quota.
  // Their existing chat and the picker still get the same bounded catalog.
  const atCap = await measureWith(LIMITS.agentSkillsChatMetadataMax - 70);
  const overCap = await measureWith(1);
  expect(atCap.rows).toBe(large.rows + LIMITS.agentSkillsChatMetadataMax - 70);
  expect(overCap.rows).toBe(atCap.rows);
  expect(
    readScalingViolations({
      small,
      large,
      // The menu and the skills with files, each in one read,
      // beside the RLS setup of their transactions.
      budget: { maxStatements: 6, maxTransactionRoundTrips: 3 },
    }),
  ).toEqual([]);
});
