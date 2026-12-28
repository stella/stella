import { panic, Result } from "better-result";
/**
 * A library item records the person who last changed it, and each library
 * list returns that person as a member of the listing organization: a person
 * from another organization, or one without a membership here, lists as
 * no one.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq, getTableColumns, inArray, sql } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";

import { user } from "@/api/db/auth-schema";
import type { SafeDb } from "@/api/db/safe-db-types";
import {
  agentSkillDrafts,
  agentSkills,
  clauses,
  playbookDefinitions,
  styleSets,
  templates,
} from "@/api/db/schema";
import type { entities } from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import { createClauseHandler } from "@/api/handlers/clauses/create";
import { listClausesHandler } from "@/api/handlers/clauses/read";
import { updateClauseHandler } from "@/api/handlers/clauses/update";
import { listPlaybookDefinitionsPage } from "@/api/handlers/playbooks/read";
import listSkills from "@/api/handlers/skills/list";
import updateSkill from "@/api/handlers/skills/update";
import listStyleSets from "@/api/handlers/style-sets/list";
import updateStyleSet from "@/api/handlers/style-sets/update";
import { listTemplatesHandler } from "@/api/handlers/templates/list";
import updateTemplate from "@/api/handlers/templates/update";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import type { NonLibraryTable } from "@/api/lib/library/last-editor";
import {
  insertTestSkill,
  skillBase,
  skillHandlerContext,
} from "@/api/tests/helpers/agent-skill-db";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

let testDb: TestDatabase;
let ids: TestIds;
const created = {
  templates: [] as SafeId<"template">[],
  clauses: [] as SafeId<"clause">[],
  styleSets: [] as SafeId<"styleSet">[],
  playbooks: [] as SafeId<"playbookDefinition">[],
  skills: [] as SafeId<"agentSkill">[],
};

beforeAll(async () => {
  ({ testDb, ids } = await getRlsFixture());
});

afterAll(async () => {
  await testDb
    .delete(templates)
    .where(inArray(templates.id, created.templates));
  await testDb.delete(clauses).where(inArray(clauses.id, created.clauses));
  await testDb
    .delete(styleSets)
    .where(inArray(styleSets.id, created.styleSets));
  await testDb
    .delete(playbookDefinitions)
    .where(inArray(playbookDefinitions.id, created.playbooks));
  await testDb
    .delete(agentSkills)
    .where(inArray(agentSkills.id, created.skills));
  await releaseRlsFixture();
});

const safeDbFor = (
  organizationId: SafeId<"organization">,
  userId: SafeId<"user">,
): SafeDb =>
  asTestRaw<SafeDb>(createSafeDb(testDb, [], organizationId, userId));

/** A context for `handler`, typed as the handler takes it. */
const contextFor = <THandler extends (context: never) => unknown>(
  _handler: THandler,
  userId: SafeId<"user">,
  fields: { body?: unknown; params?: unknown; query?: unknown },
) =>
  skillHandlerContext<Parameters<THandler>[0]>({
    testDb,
    organizationId: ids.orgA,
    userId,
    ...fields,
  });

const summaryOf = async (userId: SafeId<"user">) => {
  const [row] = await testDb
    .select({ id: user.id, name: user.name, image: user.image })
    .from(user)
    .where(eq(user.id, userId));
  return row;
};

const seedTemplate = async (updatedBy: SafeId<"user"> | null) => {
  const id = createSafeId<"template">();
  created.templates.push(id);
  await testDb.insert(templates).values({
    id,
    organizationId: ids.orgA,
    name: "Engagement letter",
    fileName: "engagement.docx",
    s3Key: `${ids.orgA}/templates/${id}`,
    sizeBytes: 16,
    createdBy: ids.userA1,
    updatedBy,
  });
  return id;
};

const seedClause = async (updatedBy: SafeId<"user"> | null) => {
  const id = createSafeId<"clause">();
  created.clauses.push(id);
  await testDb.insert(clauses).values({
    id,
    organizationId: ids.orgA,
    title: "Governing law",
    body: [{ text: "This agreement is governed by Czech law." }],
    createdBy: ids.userA1,
    updatedBy,
  });
  return id;
};

const seedStyleSet = async (updatedBy: SafeId<"user"> | null) => {
  const id = createSafeId<"styleSet">();
  created.styleSets.push(id);
  await testDb.insert(styleSets).values({
    id,
    organizationId: ids.orgA,
    name: "House style",
    fileName: "house.dotx",
    s3Key: `${ids.orgA}/style-sets/${id}`,
    sizeBytes: 16,
    createdBy: ids.userA1,
    updatedBy,
  });
  return id;
};

const seedPlaybook = async (updatedBy: SafeId<"user"> | null) => {
  const id = createSafeId<"playbookDefinition">();
  created.playbooks.push(id);
  await testDb.insert(playbookDefinitions).values({
    id,
    organizationId: ids.orgA,
    name: "NDA review",
    positions: { version: 3, items: [] },
    updatedBy,
  });
  return id;
};

const seedSkill = async (
  updatedBy: SafeId<"user"> | null,
  scope: "team" | "private" = "team",
) => {
  const id = await insertTestSkill(testDb, {
    organizationId: ids.orgA,
    userId: ids.userA1,
    scope,
  });
  created.skills.push(id);
  await testDb
    .update(agentSkills)
    .set({ updatedBy })
    .where(eq(agentSkills.id, id));
  return id;
};

const editorOf = async (
  table:
    typeof templates | typeof clauses | typeof styleSets | typeof agentSkills,
  id: string,
) => {
  const [row] = await testDb
    .select({ updatedBy: table.updatedBy, updatedAt: table.updatedAt })
    .from(table)
    .where(sql`${table.id} = ${id}`);
  return row;
};

describe("a person's change records them as the last editor", () => {
  test("creating and updating a clause", async () => {
    const createdClause = await Result.gen(() =>
      createClauseHandler({
        safeDb: safeDbFor(ids.orgA, ids.userA1),
        organizationId: ids.orgA,
        userId: ids.userA1,
        body: { title: "Notices", body: [{ text: "Notices go in writing." }] },
        recordAuditEvent: async () => undefined,
      }),
    );
    const clauseId = createdClause.unwrap().id;
    created.clauses.push(clauseId);
    const before = await editorOf(clauses, clauseId);
    expect(before?.updatedBy).toBe(ids.userA1);

    const updated = await Result.gen(() =>
      updateClauseHandler({
        safeDb: safeDbFor(ids.orgA, ids.userA2),
        organizationId: ids.orgA,
        clauseId,
        body: {
          title: "Notices and service",
          expectedUpdatedAt:
            before?.updatedAt.toISOString() ?? panic("Missing clause"),
        },
        editorId: ids.userA2,
        recordAuditEvent: async () => undefined,
      }),
    );
    expect(Result.isOk(updated)).toBe(true);
    const after = await editorOf(clauses, clauseId);
    expect(after?.updatedBy).toBe(ids.userA2);
    expect(after?.updatedAt.getTime()).toBeGreaterThan(
      before?.updatedAt.getTime() ?? Number.POSITIVE_INFINITY,
    );
  });

  test("renaming a template, a style set and a skill", async () => {
    const templateId = await seedTemplate(ids.userA1);
    await updateTemplate.handler(
      contextFor(updateTemplate.handler, ids.userA2, {
        params: { templateId },
        body: {
          name: "Engagement letter (2026)",
          expectedUpdatedAt:
            (await editorOf(templates, templateId))?.updatedAt.toISOString() ??
            panic("Missing template"),
        },
      }),
    );
    expect((await editorOf(templates, templateId))?.updatedBy).toBe(ids.userA2);

    const styleSetId = await seedStyleSet(ids.userA1);
    await updateStyleSet.handler(
      contextFor(updateStyleSet.handler, ids.userA2, {
        params: { styleSetId },
        body: { name: "House style 2026" },
      }),
    );
    expect((await editorOf(styleSets, styleSetId))?.updatedBy).toBe(ids.userA2);

    // A member edits their own private skill; a team skill's write policy
    // reads a management role the fixture session does not carry.
    const skillId = await seedSkill(ids.userA2, "private");
    await updateSkill.handler(
      contextFor(updateSkill.handler, ids.userA1, {
        params: { skillId },
        body: {
          expectedCopyVersion: await skillBase(testDb, skillId),
          description: "Edited by its owner",
        },
      }),
    );
    // An unpublished change names its editor on the draft; the list keeps
    // showing who last changed what everybody gets.
    expect((await editorOf(agentSkills, skillId))?.updatedBy).toBe(ids.userA2);
    const [draft] = await testDb
      .select({ textUpdatedBy: agentSkillDrafts.textUpdatedBy })
      .from(agentSkillDrafts)
      .where(eq(agentSkillDrafts.skillId, skillId));
    expect(draft?.textUpdatedBy).toBe(ids.userA1);
  });
});

/** Whether `NonLibraryTable` refuses `T`; decided by the compiler. */
type Refused<T extends PgTable> = [NonLibraryTable<T>] extends [never]
  ? true
  : false;

test("raw SQL may name a state table, never a library table, as no library table", () => {
  const refused: [
    Refused<typeof templates>,
    Refused<typeof agentSkills>,
    Refused<PgTable>,
    Refused<typeof entities>,
  ] = [true, true, true, false];
  expect(refused).toEqual([true, true, true, false]);
});

describe("library timestamps and editor attribution", () => {
  test.each([
    ["templates", templates],
    ["clauses", clauses],
    ["style sets", styleSets],
    ["playbooks", playbookDefinitions],
    ["agent skills", agentSkills],
  ] as const)("%s stamp no update time of their own", (_name, table) => {
    expect(getTableColumns(table).updatedAt.onUpdateFn).toBeUndefined();
  });

  test("a system write advances the skill base without changing its editor", async () => {
    const skillId = await seedSkill(ids.userA1, "private");
    const before = await editorOf(agentSkills, skillId);
    await testDb
      .update(agentSkills)
      .set({ enabled: false })
      .where(eq(agentSkills.id, skillId));
    const after = await editorOf(agentSkills, skillId);
    expect(after?.updatedBy).toBe(before?.updatedBy);
    expect(after?.updatedAt.getTime()).toBeGreaterThan(
      before?.updatedAt.getTime() ?? Number.POSITIVE_INFINITY,
    );
  });

  test("skill settings and content changes each record the acting member", async () => {
    const skillId = await seedSkill(ids.userA2, "private");
    const before = await editorOf(agentSkills, skillId);
    await updateSkill.handler(
      contextFor(updateSkill.handler, ids.userA1, {
        params: { skillId },
        body: {
          expectedCopyVersion: await skillBase(testDb, skillId),
          enabled: false,
          invocation: "manual",
        },
      }),
    );
    const [setting] = await testDb
      .select({
        enabled: agentSkills.enabled,
        invocation: agentSkills.invocation,
      })
      .from(agentSkills)
      .where(eq(agentSkills.id, skillId));
    expect(setting).toEqual({ enabled: false, invocation: "manual" });
    const configured = await editorOf(agentSkills, skillId);
    expect(before?.updatedBy).toBe(ids.userA2);
    expect(configured?.updatedBy).toBe(ids.userA1);
    expect(configured?.updatedAt.getTime()).toBeGreaterThan(
      before?.updatedAt.getTime() ?? Number.POSITIVE_INFINITY,
    );

    await updateSkill.handler(
      contextFor(updateSkill.handler, ids.userA1, {
        params: { skillId },
        body: {
          expectedCopyVersion: await skillBase(testDb, skillId),
          enabled: true,
          description: "Edited by its owner",
        },
      }),
    );
    const edited = await editorOf(agentSkills, skillId);
    expect(edited?.updatedBy).toBe(ids.userA1);
    expect(edited?.updatedAt.getTime()).toBeGreaterThan(
      configured?.updatedAt.getTime() ?? Number.POSITIVE_INFINITY,
    );
  });
});

describe("each library list returns the last editor as a member here", () => {
  test("a member here, a person from another organization, and no one", async () => {
    const member = await summaryOf(ids.userA2);
    // userB1 belongs to organization B only.
    const outsider = ids.userB1;

    const templateIds = [
      await seedTemplate(ids.userA2),
      await seedTemplate(outsider),
      await seedTemplate(null),
    ];
    const clauseIds = [
      await seedClause(ids.userA2),
      await seedClause(outsider),
      await seedClause(null),
    ];
    const styleSetIds = [
      await seedStyleSet(ids.userA2),
      await seedStyleSet(outsider),
      await seedStyleSet(null),
    ];
    const playbookIds = [
      await seedPlaybook(ids.userA2),
      await seedPlaybook(outsider),
      await seedPlaybook(null),
    ];
    const skillIds = [
      await seedSkill(ids.userA2),
      await seedSkill(outsider),
      await seedSkill(null),
    ];
    const expected = [member, null, null];
    const editorsIn = (
      items: readonly { id: string; updatedBy: unknown }[],
      wanted: readonly string[],
    ) =>
      wanted.map((id) => {
        const item = items.find((listed) => listed.id === id);
        return item === undefined ? "missing" : item.updatedBy;
      });

    const safeDb = safeDbFor(ids.orgA, ids.userA1);
    const templatePage = (
      await Result.gen(() =>
        listTemplatesHandler({
          safeDb,
          organizationId: ids.orgA,
          query: { limit: 100 },
        }),
      )
    ).unwrap();
    expect(editorsIn(templatePage.items, templateIds)).toEqual(expected);

    const clausePage = (
      await Result.gen(() =>
        listClausesHandler({
          safeDb,
          organizationId: ids.orgA,
          query: {},
          ids: clauseIds,
        }),
      )
    ).unwrap();
    expect(editorsIn(clausePage.items, clauseIds)).toEqual(expected);

    const playbookPage = (
      await Result.gen(() =>
        listPlaybookDefinitionsPage({
          safeDb,
          organizationId: ids.orgA,
          query: {},
          ids: playbookIds,
        }),
      )
    ).unwrap();
    expect(editorsIn(playbookPage.items, playbookIds)).toEqual(expected);

    const styleSetPage = await listStyleSets.handler(
      contextFor(listStyleSets.handler, ids.userA1, {
        query: { limit: 100 },
      }),
    );
    if (!("items" in styleSetPage)) {
      throw new Error("expected the style set list to succeed");
    }
    expect(editorsIn(styleSetPage.items, styleSetIds)).toEqual(expected);

    const skillPage = await listSkills.handler(
      contextFor(listSkills.handler, ids.userA1, {
        query: { limit: 100 },
      }),
    );
    if (!("installed" in skillPage)) {
      throw new Error("expected the skills list to succeed");
    }
    expect(editorsIn(skillPage.installed, skillIds)).toEqual(expected);
  });
});
