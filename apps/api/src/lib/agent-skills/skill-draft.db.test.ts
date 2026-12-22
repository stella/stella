import { panic } from "better-result";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq, inArray } from "drizzle-orm";
import fc from "fast-check";

import {
  API_VERSION_CONFLICT_ERROR_CODE,
  SKILL_DRAFT_CONFLICT_CODE,
  SKILL_NOTHING_TO_PUBLISH_CODE,
  SKILL_RESOURCE_REFUSAL_CODE,
} from "@stll/api-contract";
import { assertProperty } from "@stll/property-testing";

import type { SafeDb } from "@/api/db/safe-db";
import {
  agentSkillDraftFiles,
  agentSkillDrafts,
  agentSkillOriginalCleanupRequests,
  agentSkillResources,
  agentSkillRevisions,
  agentSkills,
} from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import createSkill from "@/api/handlers/skills/create";
import discardSkillDraft from "@/api/handlers/skills/draft/delete";
import getSkill from "@/api/handlers/skills/get";
import publishSkill from "@/api/handlers/skills/publish";
import createSkillResource from "@/api/handlers/skills/resources/create";
import deleteSkillResource from "@/api/handlers/skills/resources/delete";
import renameSkillResource from "@/api/handlers/skills/resources/rename";
import updateSkillResource from "@/api/handlers/skills/resources/update";
import updateSkill from "@/api/handlers/skills/update";
import type { SkillState } from "@/api/lib/agent-skills/skill-folder";
import { resolveActiveSkillContext } from "@/api/lib/agent-skills/skills";
import type { SafeId } from "@/api/lib/branded-types";
import { toSafeId } from "@/api/lib/branded-types";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import {
  handlerFailure,
  insertTestSkill,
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
const created: SafeId<"agentSkill">[] = [];

beforeAll(async () => {
  const fixture = await getRlsFixture();
  testDb = fixture.testDb;
  ids = fixture.ids;
});

afterAll(async () => {
  if (created.length > 0) {
    await testDb.delete(agentSkills).where(inArray(agentSkills.id, created));
  }
  await releaseRlsFixture();
});

type Fields = { body?: unknown; params?: unknown; query?: unknown };

const call = async <TContext>(
  handler: (context: TContext) => unknown,
  fields: Fields,
  userId = ids.userA1,
): Promise<unknown> =>
  await handler(
    skillHandlerContext<TContext>({
      organizationId: ids.orgA,
      testDb,
      userId,
      ...fields,
    }),
  );

const expectOk = (result: unknown) => {
  expect(handlerFailure(result)).toBeNull();
};

const seed = async (body = "Published text.") => {
  const skillId = await insertTestSkill(testDb, {
    body,
    organizationId: ids.orgA,
    userId: ids.userA1,
  });
  created.push(skillId);
  return skillId;
};

type SkillView = {
  body: string;
  draft: null | {
    conflict: boolean;
    files: { change: string; path: string; publishedPath: string | null }[];
    instructionsChanged: boolean;
  };
  name: string;
  resources: { content: string; id: string; path: string }[];
  updatedAt: Date;
};

const view = async (
  skillId: SafeId<"agentSkill">,
  state: SkillState,
): Promise<SkillView> => {
  const result = await call(getSkill.handler, {
    params: { skillId },
    query: { state },
  });
  expectOk(result);
  return asTestRaw<SkillView>(result);
};

const textsOf = ({ resources }: SkillView) =>
  Object.fromEntries(resources.map(({ content, path }) => [path, content]));

const base = async (skillId: SafeId<"agentSkill">) =>
  (await view(skillId, "draft")).updatedAt.toISOString();

const saveBody = async (skillId: SafeId<"agentSkill">, body: string) =>
  await call(updateSkill.handler, {
    body: { body, expectedUpdatedAt: await base(skillId) },
    params: { skillId },
  });

const publish = async (
  skillId: SafeId<"agentSkill">,
  conflict: "keep_draft" | "refuse" = "refuse",
) =>
  await call(publishSkill.handler, {
    body: { conflict, expectedUpdatedAt: await base(skillId) },
    params: { skillId },
  });

const fileIdAt = async (skillId: SafeId<"agentSkill">, path: string) =>
  toSafeId<"agentSkillResource">(
    (await view(skillId, "draft")).resources.find((file) => file.path === path)
      ?.id ?? panic(`No file at ${path}`),
  );

const addFile = async (
  skillId: SafeId<"agentSkill">,
  path: string,
  content: string,
) =>
  await call(createSkillResource.handler, {
    body: { content, expectedUpdatedAt: await base(skillId), path },
    params: { skillId },
  });

const activeSkill = async (
  skillId: SafeId<"agentSkill">,
  state: SkillState,
  userId = ids.userA1,
) =>
  await resolveActiveSkillContext({
    activeSkill: { skillId, skillName: "fixture", state },
    memberRole: sessionMemberRole("member"),
    organizationId: ids.orgA,
    safeDb: asTestRaw<SafeDb>(createSafeDb(testDb, [], ids.orgA, userId)),
    userId,
  });

describe("a published skill's draft", () => {
  test("edits stay with the editors until published, then replace the skill", async () => {
    const skillId = await seed();
    expectOk(await saveBody(skillId, "Draft text."));
    expectOk(await addFile(skillId, "references/new.md", "New file."));

    const published = await view(skillId, "published");
    expect(published.body).toBe("Published text.");
    expect(textsOf(published)).toEqual({});
    expect(published.draft).toMatchObject({
      conflict: false,
      files: [{ change: "added", path: "references/new.md" }],
      instructionsChanged: true,
    });

    const draftFileId = await fileIdAt(skillId, "references/new.md");
    expectOk(await publish(skillId));
    const after = await view(skillId, "published");
    expect(after.body).toBe("Draft text.");
    expect(after.draft).toBeNull();
    expect(after.resources).toMatchObject([
      { content: "New file.", id: draftFileId, path: "references/new.md" },
    ]);
    const revisions = await testDb
      .select({ body: agentSkillRevisions.body })
      .from(agentSkillRevisions)
      .where(eq(agentSkillRevisions.skillId, skillId));
    expect(revisions.map(({ body }) => body).toSorted()).toEqual([
      "Draft text.",
      "Published text.",
    ]);
  });

  test("discarding restores the published folder and ends open editors", async () => {
    const skillId = await seed();
    expectOk(await saveBody(skillId, "Draft text."));
    const stale = await base(skillId);
    expectOk(
      await call(discardSkillDraft.handler, {
        body: { expectedUpdatedAt: stale },
        params: { skillId },
      }),
    );
    expect(await view(skillId, "draft")).toMatchObject({
      body: "Published text.",
      draft: null,
    });
    expect(
      handlerFailure(
        await call(updateSkill.handler, {
          body: { body: "Draft text again.", expectedUpdatedAt: stale },
          params: { skillId },
        }),
      ),
    ).toMatchObject({ code: 409, refusal: API_VERSION_CONFLICT_ERROR_CODE });
  });

  test("a file no package carries is refused, whichever way it is placed", async () => {
    const skillId = await seed();
    expectOk(await addFile(skillId, "notes.md", "Notes."));
    const refusal = {
      code: 400,
      refusal: SKILL_RESOURCE_REFUSAL_CODE.pathInvalid,
    };
    for (const path of ["Thumbs.db", "references/scan.pdf"]) {
      expect(
        handlerFailure(await addFile(skillId, path, "Text.")),
      ).toMatchObject(refusal);
      expect(
        handlerFailure(
          await call(renameSkillResource.handler, {
            body: { expectedUpdatedAt: await base(skillId), path },
            params: {
              resourceId: await fileIdAt(skillId, "notes.md"),
              skillId,
            },
          }),
        ),
      ).toMatchObject(refusal);
    }
    expect(textsOf(await view(skillId, "draft"))).toEqual({
      "notes.md": "Notes.",
    });
  });

  test("nothing to publish is refused", async () => {
    const skillId = await seed();
    expect(handlerFailure(await publish(skillId))).toMatchObject({
      code: 409,
      refusal: SKILL_NOTHING_TO_PUBLISH_CODE,
    });
  });

  test("published text that moved under the draft needs a choice", async () => {
    const skillId = await seed();
    expectOk(await saveBody(skillId, "Draft text."));
    await testDb
      .update(agentSkills)
      .set({ body: "Accepted proposal." })
      .where(eq(agentSkills.id, skillId));
    expect((await view(skillId, "draft")).draft?.conflict).toBe(true);
    expect(handlerFailure(await publish(skillId))).toMatchObject({
      code: 409,
      refusal: SKILL_DRAFT_CONFLICT_CODE,
    });
    expect((await view(skillId, "published")).body).toBe("Accepted proposal.");
    expectOk(await publish(skillId, "keep_draft"));
    expect((await view(skillId, "published")).body).toBe("Draft text.");
  });

  test("another organization reads and writes none of it", async () => {
    const skillId = await seed();
    expectOk(await saveBody(skillId, "Draft text."));
    expectOk(await addFile(skillId, "references/new.md", "New file."));
    const foreign = asTestRaw<SafeDb>(
      createSafeDb(testDb, [], ids.orgB, ids.userB1),
    );
    const seen = await foreign(async (tx) => ({
      drafts: await tx.$count(
        agentSkillDrafts,
        eq(agentSkillDrafts.skillId, skillId),
      ),
      files: await tx.$count(
        agentSkillDraftFiles,
        eq(agentSkillDraftFiles.skillId, skillId),
      ),
      emptied: (
        await tx
          .update(agentSkillDrafts)
          .set({ body: "Foreign text." })
          .where(eq(agentSkillDrafts.skillId, skillId))
          .returning({ skillId: agentSkillDrafts.skillId })
      ).length,
    }));
    expect(seen.unwrap()).toEqual({ drafts: 0, emptied: 0, files: 0 });
  });
});

const PATHS = ["a.md", "b.md", "c.md"] as const;
const pathOf = fc.constantFrom(...PATHS);
const textOf = fc.constantFrom("one", "two", "three");
const step = fc.oneof(
  {
    arbitrary: fc.record({
      type: fc.constant("write" as const),
      path: pathOf,
      text: textOf,
    }),
    weight: 4,
  },
  {
    arbitrary: fc.record({
      type: fc.constant("delete" as const),
      path: pathOf,
    }),
    weight: 2,
  },
  {
    arbitrary: fc.record({
      type: fc.constant("move" as const),
      from: pathOf,
      to: pathOf,
    }),
    weight: 2,
  },
  {
    arbitrary: fc.record({ type: fc.constant("publish" as const) }),
    weight: 1,
  },
  {
    arbitrary: fc.record({ type: fc.constant("discard" as const) }),
    weight: 1,
  },
);

test("any run of edits, publications and discards keeps both folders exact", async () => {
  await assertProperty(
    "agent-skills/skill-draft/folders-stay-exact",
    fc.asyncProperty(fc.array(step, { maxLength: 10 }), async (steps) => {
      const skillId = await seed();
      let live = new Map<string, string>();
      let draft = new Map<string, string>();
      for (const action of steps) {
        const expectedUpdatedAt = await base(skillId);
        switch (action.type) {
          case "write": {
            if (draft.has(action.path)) {
              expectOk(
                await call(updateSkillResource.handler, {
                  body: {
                    content: action.text,
                    expectedUpdatedAt,
                    path: action.path,
                  },
                  params: { skillId },
                }),
              );
            } else {
              expectOk(await addFile(skillId, action.path, action.text));
            }
            draft.set(action.path, action.text);
            break;
          }
          case "delete": {
            if (!draft.delete(action.path)) {
              break;
            }
            expectOk(
              await call(deleteSkillResource.handler, {
                body: { expectedUpdatedAt, path: action.path },
                params: { skillId },
              }),
            );
            break;
          }
          case "move": {
            const text = draft.get(action.from);
            if (text === undefined || draft.has(action.to)) {
              break;
            }
            expectOk(
              await call(renameSkillResource.handler, {
                body: {
                  expectedUpdatedAt,
                  newPath: action.to,
                  oldPath: action.from,
                },
                params: { skillId },
              }),
            );
            draft.delete(action.from);
            draft.set(action.to, text);
            break;
          }
          case "publish": {
            const pending = (await view(skillId, "draft")).draft !== null;
            const result = await publish(skillId);
            if (pending) {
              expectOk(result);
              live = new Map(draft);
            } else {
              expect(handlerFailure(result)?.refusal).toBe(
                SKILL_NOTHING_TO_PUBLISH_CODE,
              );
            }
            break;
          }
          case "discard":
            expectOk(
              await call(discardSkillDraft.handler, {
                body: { expectedUpdatedAt },
                params: { skillId },
              }),
            );
            draft = new Map(live);
            break;
          default:
            action satisfies never;
        }
        expect(textsOf(await view(skillId, "published"))).toEqual(
          Object.fromEntries(live),
        );
        expect(textsOf(await view(skillId, "draft"))).toEqual(
          Object.fromEntries(draft),
        );
      }
    }),
    { numRuns: 8 },
  );
});

describe("a new skill", () => {
  const start = async () => {
    const result = await call(createSkill.handler, {
      body: {
        body: "First text.",
        description: "A new skill.",
        name: `New ${Bun.randomUUIDv7()}`,
        scope: "private",
      },
    });
    expectOk(result);
    const skillId = toSafeId<"agentSkill">(
      asTestRaw<{ id: string }>(result).id,
    );
    created.push(skillId);
    return skillId;
  };
  const useOf = async (skillId: SafeId<"agentSkill">) =>
    (
      await testDb
        .select({
          enabled: agentSkills.enabled,
          publication: agentSkills.publication,
        })
        .from(agentSkills)
        .where(eq(agentSkills.id, skillId))
    ).at(0);

  test("starts unpublished, and its first publication turns it on", async () => {
    const skillId = await start();
    expect(await useOf(skillId)).toEqual({
      enabled: false,
      publication: "unpublished",
    });
    expectOk(await publish(skillId));
    expect(await useOf(skillId)).toEqual({
      enabled: true,
      publication: "published",
    });
  });

  test("turning it on publishes it", async () => {
    const skillId = await start();
    expectOk(
      await call(updateSkill.handler, {
        body: { enabled: true, expectedUpdatedAt: await base(skillId) },
        params: { skillId },
      }),
    );
    expect(await useOf(skillId)).toEqual({
      enabled: true,
      publication: "published",
    });
  });

  test("its author can run it in a chat before publishing, nobody else can", async () => {
    const skillId = await start();
    expectOk(await saveBody(skillId, "Second text."));
    const own = (await activeSkill(skillId, "draft")).unwrap();
    expect(own).toMatchObject({ body: "Second text.", editable: true });
    expect((await activeSkill(skillId, "draft", ids.userA2)).isErr()).toBe(
      true,
    );
  });
});

describe("a chat opened from a skill", () => {
  test("reads the draft only when it asks for it", async () => {
    const skillId = await seed();
    expectOk(await saveBody(skillId, "Draft text."));
    expect((await activeSkill(skillId, "draft")).unwrap()).toMatchObject({
      body: "Draft text.",
      editable: true,
      state: "draft",
      unpublishedChanges: true,
    });
    expect((await activeSkill(skillId, "published")).unwrap()).toMatchObject({
      body: "Published text.",
      editable: false,
      unpublishedChanges: false,
    });
  });

  test("holds a version it can save with after a publication", async () => {
    const skillId = await seed();
    expectOk(await saveBody(skillId, "Draft text."));
    expectOk(await publish(skillId));
    for (const state of ["draft", "published"] as const) {
      expect((await activeSkill(skillId, state)).unwrap()).toMatchObject({
        editable: true,
        updatedAt: await base(skillId),
      });
    }
  });
});

test("publishing a replaced original queues only the one it replaced", async () => {
  const skillId = await seed();
  const original = (key: string) => ({
    originalMediaType: "application/pdf",
    originalS3Key: `skills/${skillId}/${key}`,
    originalSha256: key.repeat(64).slice(0, 64),
    originalSizeBytes: 10,
  });
  const resourceId = toSafeId<"agentSkillResource">(Bun.randomUUIDv7());
  await testDb.insert(agentSkillResources).values({
    ...original("a"),
    content: "Old text.",
    id: resourceId,
    organizationId: ids.orgA,
    path: "references/file.pdf",
    sizeBytes: 9,
    skillId,
  });
  expectOk(await saveBody(skillId, "Draft text."));
  await testDb.insert(agentSkillDraftFiles).values({
    ...original("b"),
    content: "New text.",
    id: toSafeId<"agentSkillResource">(Bun.randomUUIDv7()),
    organizationId: ids.orgA,
    path: "references/file.pdf",
    resourceId,
    sizeBytes: 9,
    skillId,
  });
  expectOk(await publish(skillId));
  const queued = await testDb.select().from(agentSkillOriginalCleanupRequests);
  const keys = JSON.stringify(queued);
  expect(keys).toContain(original("a").originalS3Key);
  expect(keys).not.toContain(original("b").originalS3Key);
});
