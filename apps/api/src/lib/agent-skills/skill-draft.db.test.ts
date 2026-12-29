import { panic } from "better-result";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { and, eq, inArray } from "drizzle-orm";
import * as fc from "fast-check";

import {
  API_VERSION_CONFLICT_ERROR_CODE,
  SKILL_DRAFT_CONFLICT_CODE,
  SKILL_NOTHING_TO_PUBLISH_CODE,
  SKILL_RESOURCE_REFUSAL_CODE,
  type SkillState,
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
  type SkillDraftFields,
} from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import createSkill from "@/api/handlers/skills/create";
import discardSkillDraft from "@/api/handlers/skills/draft/delete";
import getSkillDraftFile from "@/api/handlers/skills/draft/files/get";
import reviewSkillDraft from "@/api/handlers/skills/draft/get";
import getSkill from "@/api/handlers/skills/get";
import listSkills from "@/api/handlers/skills/list";
import publishSkill from "@/api/handlers/skills/publish";
import createSkillResource from "@/api/handlers/skills/resources/create";
import deleteSkillResource from "@/api/handlers/skills/resources/delete";
import renameSkillResource from "@/api/handlers/skills/resources/rename";
import updateSkillResource from "@/api/handlers/skills/resources/update";
import updateSkill from "@/api/handlers/skills/update";
import {
  loadReadableChatSkillBindings,
  resolveActiveSkillContext,
} from "@/api/lib/agent-skills/skills";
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

const call = async (
  handler: (context: never) => unknown,
  fields: Fields,
  userId = ids.userA1,
): Promise<unknown> =>
  await handler(
    skillHandlerContext<never>({
      organizationId: ids.orgA,
      testDb,
      userId,
      ...fields,
    }),
  );

const expectOk = (result: unknown) => {
  expect(handlerFailure(result)).toBeNull();
};

const seed = async (
  body = "Published text.",
  publication: "published" | "unpublished" = "published",
) => {
  const skillId = await insertTestSkill(testDb, {
    body,
    organizationId: ids.orgA,
    publication,
    userId: ids.userA1,
  });
  created.push(skillId);
  return skillId;
};

type SkillView = {
  body: string;
  copyVersion: string;
  draft: null | {
    conflict: boolean;
    files: {
      change: string;
      editorId: string | null;
      path: string;
      publishedPath: string | null;
      textChanged: boolean;
    }[];
    instructionsChanged: boolean;
    textEditorId: string | null;
  };
  name: string;
  resources: { content: string; id: string; path: string }[];
  updatedBy: { id: string } | null;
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
  (await view(skillId, "draft")).copyVersion;

/** How often the skill and its draft were written. */
const writesOf = async (skillId: SafeId<"agentSkill">) => {
  const [row] = await testDb
    .select({
      draft: agentSkillDrafts.copyWrites,
      skill: agentSkills.copyWrites,
    })
    .from(agentSkills)
    .leftJoin(agentSkillDrafts, eq(agentSkillDrafts.skillId, agentSkills.id))
    .where(eq(agentSkills.id, skillId));
  return row === undefined
    ? panic("Missing skill")
    : { draft: row.draft ?? 0, skill: row.skill };
};

const saveBody = async (skillId: SafeId<"agentSkill">, body: string) =>
  await call(updateSkill.handler, {
    body: { body, expectedCopyVersion: await base(skillId) },
    params: { skillId },
  });

const publish = async (
  skillId: SafeId<"agentSkill">,
  conflict: "keep_draft" | "refuse" = "refuse",
) =>
  await call(publishSkill.handler, {
    body: { conflict, expectedCopyVersion: await base(skillId) },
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
    body: { content, expectedCopyVersion: await base(skillId), path },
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
      files: [
        {
          change: "added",
          editorId: ids.userA1,
          path: "references/new.md",
        },
      ],
      instructionsChanged: true,
      textEditorId: ids.userA1,
    });

    const draftFileId = await fileIdAt(skillId, "references/new.md");
    expectOk(await publish(skillId));
    const after = await view(skillId, "published");
    expect(after.body).toBe("Draft text.");
    expect(after.draft).toBeNull();
    expect(after.updatedBy?.id).toBe(ids.userA1);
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
        body: { expectedCopyVersion: stale },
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
          body: { body: "Draft text again.", expectedCopyVersion: stale },
          params: { skillId },
        }),
      ),
    ).toMatchObject({ code: 409, refusal: API_VERSION_CONFLICT_ERROR_CODE });
  });

  test("moving and deleting several files is one change of the draft until published, and discarding returns them", async () => {
    const published = {
      "guides/a.md": "Read [b](b.md).",
      "guides/b.md": "Terms.",
      "old/c.md": "Old.",
      "old/d.md": "Older.",
    };
    const seedFiles = async () => {
      const skillId = await seed("Read [a](guides/a.md).");
      await testDb.insert(agentSkillResources).values(
        Object.entries(published).map(([path, content]) => ({
          content,
          organizationId: ids.orgA,
          path,
          sizeBytes: content.length,
          skillId,
        })),
      );
      return skillId;
    };
    const edit = async (skillId: SafeId<"agentSkill">) => {
      const before = await writesOf(skillId);
      const moved = await call(renameSkillResource.handler, {
        body: {
          expectedCopyVersion: await base(skillId),
          moves: [
            { newPath: "texts/a.md", oldPath: "guides/a.md" },
            { newPath: "b.md", oldPath: "guides/b.md" },
          ],
        },
        params: { skillId },
      });
      expectOk(moved);
      expect(await writesOf(skillId)).toEqual({
        ...before,
        draft: before.draft + 1,
      });
      const deleted = await call(deleteSkillResource.handler, {
        body: {
          expectedCopyVersion: await base(skillId),
          paths: ["old/c.md", "old/d.md"],
        },
        params: { skillId },
      });
      expectOk(deleted);
      expect(await writesOf(skillId)).toEqual({
        ...before,
        draft: before.draft + 2,
      });
    };
    const edited = { "b.md": "Terms.", "texts/a.md": "Read [b](../b.md)." };

    const skillId = await seedFiles();
    await edit(skillId);
    const open = await view(skillId, "published");
    expect(open.body).toBe("Read [a](guides/a.md).");
    expect(textsOf(open)).toEqual(published);
    expect(textsOf(await view(skillId, "draft"))).toEqual(edited);
    expect(
      Object.fromEntries(
        open.draft?.files.map(({ change, path, publishedPath }) => [
          path,
          [change, publishedPath],
        ]) ?? panic("The draft is open"),
      ),
    ).toEqual({
      "b.md": ["renamed", "guides/b.md"],
      "old/c.md": ["deleted", null],
      "old/d.md": ["deleted", null],
      "texts/a.md": ["renamed", "guides/a.md"],
    });

    expectOk(await publish(skillId));
    const after = await view(skillId, "published");
    expect(after.body).toBe("Read [a](texts/a.md).");
    expect(textsOf(after)).toEqual(edited);
    expect(after.draft).toBeNull();

    const discarded = await seedFiles();
    await edit(discarded);
    expectOk(
      await call(discardSkillDraft.handler, {
        body: { expectedCopyVersion: await base(discarded) },
        params: { skillId: discarded },
      }),
    );
    const back = await view(discarded, "draft");
    expect(back.draft).toBeNull();
    expect(back.body).toBe("Read [a](guides/a.md).");
    expect(textsOf(back)).toEqual(published);
  });

  test("a chat stops trusting the draft's text once it is discarded", async () => {
    const skillId = await seed();
    const hashes = async () =>
      (
        await loadReadableChatSkillBindings({
          organizationId: ids.orgA,
          safeDb: asTestRaw<SafeDb>(
            createSafeDb(testDb, [], ids.orgA, ids.userA1),
          ),
          skillIds: [skillId],
          userId: ids.userA1,
        })
      )
        .unwrap()
        .get(skillId)?.contentHashes;
    const published = await hashes();
    expectOk(await saveBody(skillId, "Draft text."));
    expect(await hashes()).toHaveLength(2);
    expectOk(
      await call(discardSkillDraft.handler, {
        body: { expectedCopyVersion: await base(skillId) },
        params: { skillId },
      }),
    );
    expect(await hashes()).toEqual(published);
  });

  test("a file no package carries is refused, whichever way it is placed", async () => {
    const skillId = await seed();
    expectOk(await addFile(skillId, "notes.md", "Notes."));
    const refusal = {
      code: 400,
      refusal: SKILL_RESOURCE_REFUSAL_CODE.pathInvalid,
    };
    for (const path of [
      "Thumbs.db",
      "__MACOSX/notes.md",
      "references/._notes.md",
      "references/scan.pdf",
    ]) {
      expect(
        handlerFailure(await addFile(skillId, path, "Text.")),
      ).toMatchObject(refusal);
      expect(
        handlerFailure(
          await call(renameSkillResource.handler, {
            body: {
              expectedCopyVersion: await base(skillId),
              newPath: path,
              oldPath: "notes.md",
            },
            params: { skillId },
          }),
        ),
      ).toMatchObject(refusal);
    }
    expect(textsOf(await view(skillId, "draft"))).toEqual({
      "notes.md": "Notes.",
    });
  });

  test("a setting never replaces a changed one its caller has not seen", async () => {
    const skillId = await seed();
    const { copyVersion: publishedVersion } = await view(skillId, "published");
    // A SKILL.md saved to the draft carries its own invocation.
    await testDb.insert(agentSkillDrafts).values({
      contentHash: "1".repeat(64),
      fields: { invocation: "manual" },
      organizationId: ids.orgA,
      skillId,
    });
    const setInvocation = async (expectedCopyVersion: string) =>
      handlerFailure(
        await call(updateSkill.handler, {
          body: { expectedCopyVersion, invocation: "auto" },
          params: { skillId },
        }),
      );
    const invocationOf = async () =>
      asTestRaw<{ invocation: string }>(await view(skillId, "draft"))
        .invocation;
    expect(await setInvocation(publishedVersion)).toMatchObject({
      code: 409,
      refusal: API_VERSION_CONFLICT_ERROR_CODE,
    });
    expect(await invocationOf()).toBe("manual");
    expect(await setInvocation(await base(skillId))).toBeNull();
    expect(await invocationOf()).toBe("auto");
  });

  test("the version of the published copy never saves over unpublished changes", async () => {
    const skillId = await seed();
    expectOk(await saveBody(skillId, "Draft text."));
    // A setting moves the skill's own row past its draft.
    const setting = await call(updateSkill.handler, {
      body: { enabled: false, expectedCopyVersion: await base(skillId) },
      params: { skillId },
    });
    expectOk(setting);
    const { copyVersion: published } = await view(skillId, "published");
    const listed = asTestRaw<{
      installed: { copyVersion: string; id: string }[];
    }>(
      await call(listSkills.handler, { query: { limit: 100 } }),
    ).installed.find(({ id }) => id === skillId)?.copyVersion;
    expect(listed).toBe(published);
    expect(published).not.toBe(await base(skillId));
    const save = async (expectedCopyVersion: string) =>
      handlerFailure(
        await call(updateSkill.handler, {
          body: { body: "From the published copy.", expectedCopyVersion },
          params: { skillId },
        }),
      );
    const conflict = { code: 409, refusal: API_VERSION_CONFLICT_ERROR_CODE };
    expect(await save(published)).toMatchObject(conflict);

    // A setting needs no look at the draft, and gives no leave to replace it.
    const switched = asTestRaw<{ copyVersion: string }>(
      await call(updateSkill.handler, {
        body: { enabled: true, expectedCopyVersion: published },
        params: { skillId },
      }),
    );
    expect(switched.copyVersion).toBe(published);
    expect(await save(switched.copyVersion)).toMatchObject(conflict);
    expect((await view(skillId, "draft")).body).toBe("Draft text.");
  });

  test("a review names the old and new value of every detail a publish changes", async () => {
    const skillId = await seed();
    const fields = {
      command: "check-lease",
      compatibility: "stella",
      description: "Checks a lease.",
      invocation: "manual",
      license: "MIT",
      metadata: { author: "Harbrook" },
      name: "Lease check",
      slug: "lease-check",
      version: "2",
    } as const satisfies Required<SkillDraftFields>;
    const before = await view(skillId, "published");
    await testDb.insert(agentSkillDrafts).values({
      contentHash: "1".repeat(64),
      fields,
      organizationId: ids.orgA,
      skillId,
    });
    const { details } = asTestRaw<{
      changes: {
        details: {
          after: Record<string, unknown>;
          before: Record<string, unknown>;
          fields: string[];
        };
      };
    }>(await call(reviewSkillDraft.handler, { params: { skillId } })).changes;
    expect(details.fields.toSorted()).toEqual(Object.keys(fields).toSorted());
    expect(details.after).toEqual(fields);
    expect(details.before).toMatchObject({ license: null, name: before.name });
    expect(Object.keys(details.before).toSorted()).toEqual(
      Object.keys(fields).toSorted(),
    );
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

  test("a review shows each change with its lines, and both texts of a file", async () => {
    const skillId = await seed("Read.\nWrite.");
    for (const [path, content] of [
      ["edited.md", "one\ntwo"],
      ["moved.md", "same"],
      ["dropped.md", "gone"],
    ] as const) {
      expectOk(await addFile(skillId, path, content));
    }
    expectOk(await publish(skillId));
    const review = async (userId = ids.userA1) =>
      await call(reviewSkillDraft.handler, { params: { skillId } }, userId);
    expect(await review()).toMatchObject({ changes: null });

    expectOk(await saveBody(skillId, "Read.\nCheck.\nWrite."));
    expectOk(
      await call(updateSkillResource.handler, {
        body: {
          content: "one\n2\nthree",
          expectedCopyVersion: await base(skillId),
          path: "edited.md",
        },
        params: { skillId },
      }),
    );
    expectOk(
      await call(renameSkillResource.handler, {
        body: {
          expectedCopyVersion: await base(skillId),
          newPath: "notes/moved.md",
          oldPath: "moved.md",
        },
        params: { skillId },
      }),
    );
    expectOk(
      await call(deleteSkillResource.handler, {
        body: { expectedCopyVersion: await base(skillId), path: "dropped.md" },
        params: { skillId },
      }),
    );
    expectOk(await addFile(skillId, "added.md", "new"));

    const result = await review();
    expectOk(result);
    const reviewed = asTestRaw<{
      changes: {
        files: { id: SafeId<"agentSkillResource">; path: string }[];
      };
      copyVersion: string;
    }>(result);
    expect(reviewed).toMatchObject({
      changes: {
        conflict: false,
        files: [
          { change: "added", changedLines: { additions: 1, deletions: 0 } },
          { change: "deleted", changedLines: { additions: 0, deletions: 1 } },
          { change: "changed", changedLines: { additions: 2, deletions: 1 } },
          {
            change: "renamed",
            changedLines: { additions: 0, deletions: 0 },
            publishedPath: "moved.md",
          },
        ],
        instructions: { changedLines: { additions: 1, deletions: 0 } },
      },
    });
    expect(reviewed.changes.files.map(({ path }) => path)).toEqual([
      "added.md",
      "dropped.md",
      "edited.md",
      "notes/moved.md",
    ]);
    expect(reviewed.copyVersion).toBe(await base(skillId));

    const texts = [];
    for (const { id: fileId } of reviewed.changes.files) {
      texts.push(
        await call(getSkillDraftFile.handler, { params: { fileId, skillId } }),
      );
    }
    expect(texts).toMatchObject([
      { after: "new", before: "" },
      { after: "", before: "gone" },
      { after: "one\n2\nthree", before: "one\ntwo" },
      { after: "same", before: "same" },
    ]);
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

/**
 * Every step is several requests against a real database, so each property
 * divides its runs by length: together the parts cover every length once, and
 * each has a test's time to itself.
 */
const UP_TO_TEN_STEPS = [
  { minLength: 0, maxLength: 2 },
  { minLength: 3, maxLength: 5 },
  { minLength: 6, maxLength: 8 },
  { minLength: 9, maxLength: 9 },
  { minLength: 10, maxLength: 10 },
] as const;

/** The two longest lengths have a test each and share one part's runs. */
const runsOfPart = (
  { minLength, maxLength }: (typeof UP_TO_TEN_STEPS)[number],
  runs: number,
) => (minLength === maxLength ? Math.ceil(runs / 2) : runs);

test.each(UP_TO_TEN_STEPS)(
  "any run of $minLength to $maxLength edits, publications and discards keeps both folders exact",
  async (lengths) => {
    await assertProperty(
      "any run of $minLength to $maxLength edits, publications and discards keeps both folders exact",
      fc.property(fc.array(step, lengths), async (steps) => {
        const skillId = await seed();
        let live = new Map<string, string>();
        let draft = new Map<string, string>();
        for (const action of steps) {
          const expectedCopyVersion = await base(skillId);
          switch (action.type) {
            case "write": {
              if (draft.has(action.path)) {
                expectOk(
                  await call(updateSkillResource.handler, {
                    body: {
                      content: action.text,
                      expectedCopyVersion,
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
                  body: { expectedCopyVersion, path: action.path },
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
                    expectedCopyVersion,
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
                  body: { expectedCopyVersion },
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
      { numRuns: runsOfPart(lengths, 2) },
    );
  },
);

const editStep = fc.record({
  kind: fc.constantFrom("write" as const, "delete" as const, "move" as const),
  path: pathOf,
  text: textOf,
  to: pathOf,
});
/** A write to the published rows by something that knows of no draft. */
const publishedWrite = fc.record({
  kind: fc.constantFrom(
    "published-insert" as const,
    "published-delete" as const,
    "published-rename" as const,
    "published-text" as const,
  ),
  path: pathOf,
  text: textOf,
  to: pathOf,
});

test.each(UP_TO_TEN_STEPS)(
  "none of $minLength to $maxLength writes to the published files removes what the draft holds",
  async (lengths) => {
    await assertProperty(
      "none of $minLength to $maxLength writes to the published files removes what the draft holds",
      fc.property(
        fc.array(textOf, { minLength: 1, maxLength: PATHS.length }),
        fc.array(fc.oneof(editStep, publishedWrite), lengths),
        async (texts, steps) => {
          const skillId = await seed();
          const insertPublished = async (path: string, content: string) => {
            await testDb.insert(agentSkillResources).values({
              content,
              id: toSafeId<"agentSkillResource">(Bun.randomUUIDv7()),
              organizationId: ids.orgA,
              path,
              sizeBytes: content.length,
              skillId,
            });
          };
          for (const [index, text] of texts.entries()) {
            await insertPublished(PATHS[index] ?? panic("No such path"), text);
          }
          for (const { kind, path, text, to } of steps) {
            const published = textsOf(await view(skillId, "published"));
            const before = await view(skillId, "draft");
            const draft = textsOf(before);
            const expectedCopyVersion = before.copyVersion;
            const row = and(
              eq(agentSkillResources.skillId, skillId),
              eq(agentSkillResources.path, path),
            );
            switch (kind) {
              case "write":
                expectOk(
                  path in draft
                    ? await call(updateSkillResource.handler, {
                        body: { content: text, expectedCopyVersion, path },
                        params: { skillId },
                      })
                    : await addFile(skillId, path, text),
                );
                continue;
              case "delete":
                if (path in draft) {
                  expectOk(
                    await call(deleteSkillResource.handler, {
                      body: { expectedCopyVersion, path },
                      params: { skillId },
                    }),
                  );
                }
                continue;
              case "move":
                if (path in draft && !(to in draft)) {
                  expectOk(
                    await call(renameSkillResource.handler, {
                      body: { expectedCopyVersion, newPath: to, oldPath: path },
                      params: { skillId },
                    }),
                  );
                }
                continue;
              case "published-insert":
                if (!(path in published)) {
                  await insertPublished(path, text);
                }
                break;
              case "published-delete":
                await testDb.delete(agentSkillResources).where(row);
                break;
              case "published-rename":
                if (!(to in published)) {
                  await testDb
                    .update(agentSkillResources)
                    .set({ path: to })
                    .where(row);
                }
                break;
              case "published-text":
                await testDb
                  .update(agentSkillResources)
                  .set({ content: text, sizeBytes: text.length })
                  .where(row);
                break;
              default:
                kind satisfies never;
            }
            const after = textsOf(await view(skillId, "draft"));
            for (const file of before.draft?.files ?? []) {
              if (file.change === "deleted") {
                continue;
              }
              // A file the draft only moved keeps following the published text.
              const follows =
                kind === "published-text" &&
                !file.textChanged &&
                file.publishedPath === path;
              expect(after[file.path]).toBe(follows ? text : draft[file.path]);
            }
          }
          const pending = await view(skillId, "draft");
          if ((pending.draft?.files ?? []).length > 0) {
            expectOk(await publish(skillId, "keep_draft"));
            expect(textsOf(await view(skillId, "published"))).toEqual(
              textsOf(pending),
            );
          }
        },
      ),
      { numRuns: runsOfPart(lengths, 3) },
    );
  },
);

const PEOPLE = 2;
const person = fc.nat({ max: PEOPLE - 1 });
const twoPersonStep = fc.oneof(
  {
    arbitrary: fc.record({
      kind: fc.constant("read" as const),
      state: fc.constantFrom("draft" as const, "published" as const),
      who: person,
    }),
    weight: 3,
  },
  {
    arbitrary: fc.record({
      kind: fc.constantFrom("body" as const, "file" as const),
      text: textOf,
      who: person,
    }),
    weight: 5,
  },
  {
    arbitrary: fc.record({
      enabled: fc.boolean(),
      invocation: fc.constantFrom("auto" as const, "manual" as const),
      kind: fc.constant("settings" as const),
      who: person,
    }),
    weight: 2,
  },
  {
    arbitrary: fc.record({
      kind: fc.constantFrom("publish" as const, "discard" as const),
      who: person,
    }),
    weight: 2,
  },
);

const UP_TO_FOURTEEN_STEPS = [
  { minLength: 0, maxLength: 4, numRuns: 2 },
  { minLength: 5, maxLength: 9, numRuns: 2 },
  // The longest runs take a test each: every step is several handler calls.
  { minLength: 10, maxLength: 12, numRuns: 1 },
  { minLength: 13, maxLength: 14, numRuns: 1 },
] as const;

test.each(
  (["published", "unpublished"] as const).flatMap((publication) =>
    UP_TO_FOURTEEN_STEPS.map((lengths) => ({ ...lengths, publication })),
  ),
)(
  "in $minLength to $maxLength steps on a skill that starts $publication, nobody saves over text they have not read, and a fresh read can always save",
  async ({ publication, numRuns, ...lengths }) => {
    await assertProperty(
      "in $minLength to $maxLength steps on a skill that starts $publication, nobody saves over text they have not read, and a fresh read can always save",
      fc.property(fc.array(twoPersonStep, lengths), async (steps) => {
        const skillId = await seed(undefined, publication);
        /** What the two of them work on: the text, and one file. */
        const working = async () => {
          const { body, copyVersion, resources } = await view(skillId, "draft");
          return {
            copyVersion,
            text: JSON.stringify([
              body,
              resources.map(({ content, path }) => [path, content]),
            ]),
          };
        };
        let current = await working();
        /** Each person's last look: the version they hold and what it said. */
        const held = Array.from({ length: PEOPLE }, () => ({ ...current }));
        const params = { skillId };
        for (const action of steps) {
          const mine = held[action.who] ?? panic("No such person");
          const before = current;
          const expectedCopyVersion = mine.copyVersion;
          switch (action.kind) {
            case "read": {
              const result = await call(getSkill.handler, {
                params,
                query: { state: action.state },
              });
              if (handlerFailure(result) !== null) {
                // Only a skill nobody has published has nothing to read.
                expect(action.state).toBe("published");
                continue;
              }
              const seen = asTestRaw<SkillView>(result);
              mine.copyVersion = seen.copyVersion;
              mine.text = JSON.stringify([
                seen.body,
                seen.resources.map(({ content, path }) => [path, content]),
              ]);
              continue;
            }
            case "settings": {
              const result = await call(updateSkill.handler, {
                body: {
                  enabled: action.enabled,
                  expectedCopyVersion,
                  invocation: action.invocation,
                },
                params,
              });
              // It changes no text, and leaves its caller where they were,
              // except when it publishes the skill for the first time.
              current = await working();
              expect(current.text).toBe(before.text);
              if (handlerFailure(result) === null) {
                const answered = asTestRaw<{ copyVersion: string }>(result);
                if (answered.copyVersion !== expectedCopyVersion) {
                  expect(mine.text).toBe(before.text);
                }
                mine.copyVersion = answered.copyVersion;
              }
              continue;
            }
            case "body":
            case "file":
            case "publish":
            case "discard":
              break;
            default:
              action satisfies never;
              continue;
          }
          const result = await (async () => {
            switch (action.kind) {
              case "body":
                return await call(updateSkill.handler, {
                  body: { body: action.text, expectedCopyVersion },
                  params,
                });
              case "file":
                return "a.md" in textsOf(await view(skillId, "draft"))
                  ? await call(updateSkillResource.handler, {
                      body: {
                        content: action.text,
                        expectedCopyVersion,
                        path: "a.md",
                      },
                      params,
                    })
                  : await call(createSkillResource.handler, {
                      body: {
                        content: action.text,
                        expectedCopyVersion,
                        path: "a.md",
                      },
                      params,
                    });
              case "publish":
                return await call(publishSkill.handler, {
                  body: { conflict: "refuse", expectedCopyVersion },
                  params,
                });
              case "discard":
                return await call(discardSkillDraft.handler, {
                  body: { expectedCopyVersion },
                  params,
                });
              default:
                action satisfies never;
                return panic("Every write is listed");
            }
          })();
          const failure = handlerFailure(result);
          current = await working();
          const after = current;
          if (failure === null) {
            expect(mine.text).toBe(before.text);
            const answered = asTestRaw<{ copyVersion: string }>(result);
            expect(answered.copyVersion).toBe(after.copyVersion);
            mine.copyVersion = answered.copyVersion;
            mine.text = after.text;
          } else {
            expect(after).toEqual(before);
          }
        }
        // Whatever happened, an editor or a chat that reads now can save.
        for (const state of ["draft", "published"] as const) {
          const read = await call(getSkill.handler, {
            params,
            query: { state },
          });
          if (handlerFailure(read) !== null) {
            expect(state).toBe("published");
            continue;
          }
          const { copyVersion, draft } = asTestRaw<SkillView>(read);
          const failure = handlerFailure(
            await call(updateSkill.handler, {
              body: {
                body: `Saved from ${state}.`,
                expectedCopyVersion: copyVersion,
              },
              params,
            }),
          );
          // What everybody gets is not the working copy while changes wait.
          expect(failure === null).toBe(state === "draft" || draft === null);
        }
        expectOk(await publish(skillId, "keep_draft"));
        const { copyVersion } = await view(skillId, "published");
        expectOk(
          await call(updateSkill.handler, {
            body: {
              body: "Saved after the publication.",
              expectedCopyVersion: copyVersion,
            },
            params,
          }),
        );
      }),
      { numRuns },
    );
  },
);

test("an original the draft still names outlives its published file", async () => {
  const skillId = await seed();
  const originalS3Key = `skills/${skillId}/moved`;
  await testDb.insert(agentSkillResources).values({
    content: "Text.",
    id: toSafeId<"agentSkillResource">(Bun.randomUUIDv7()),
    organizationId: ids.orgA,
    originalMediaType: "application/pdf",
    originalS3Key,
    originalSha256: "c".repeat(64),
    originalSizeBytes: 10,
    path: "references/file.pdf",
    sizeBytes: 5,
    skillId,
  });
  expectOk(
    await call(renameSkillResource.handler, {
      body: {
        expectedCopyVersion: await base(skillId),
        newPath: "references/moved.pdf",
        oldPath: "references/file.pdf",
      },
      params: { skillId },
    }),
  );
  const isQueued = async () =>
    JSON.stringify(
      await testDb.select().from(agentSkillOriginalCleanupRequests),
    ).includes(originalS3Key);
  await testDb
    .delete(agentSkillResources)
    .where(eq(agentSkillResources.skillId, skillId));
  expect(await isQueued()).toBe(false);
  expectOk(
    await call(discardSkillDraft.handler, {
      body: { expectedCopyVersion: await base(skillId) },
      params: { skillId },
    }),
  );
  expect(await isQueued()).toBe(true);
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
        body: { enabled: true, expectedCopyVersion: await base(skillId) },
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
        copyVersion: await base(skillId),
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
