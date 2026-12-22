import { panic } from "better-result";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { and, eq, inArray } from "drizzle-orm";
import fc from "fast-check";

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
    files: {
      change: string;
      path: string;
      publishedPath: string | null;
      textChanged: boolean;
    }[];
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
        body: { expectedUpdatedAt: await base(skillId) },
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
    for (const path of ["Thumbs.db", "references/scan.pdf"]) {
      expect(
        handlerFailure(await addFile(skillId, path, "Text.")),
      ).toMatchObject(refusal);
      expect(
        handlerFailure(
          await call(renameSkillResource.handler, {
            body: {
              expectedUpdatedAt: await base(skillId),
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
    const publishedVersion = (
      await view(skillId, "published")
    ).updatedAt.toISOString();
    // A SKILL.md saved to the draft carries its own invocation.
    await testDb.insert(agentSkillDrafts).values({
      contentHash: "1".repeat(64),
      fields: { invocation: "manual" },
      organizationId: ids.orgA,
      skillId,
    });
    const setInvocation = async (expectedUpdatedAt: string) =>
      handlerFailure(
        await call(updateSkill.handler, {
          body: { expectedUpdatedAt, invocation: "auto" },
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
      body: { enabled: false, expectedUpdatedAt: await base(skillId) },
      params: { skillId },
    });
    expectOk(setting);
    const published = (
      await view(skillId, "published")
    ).updatedAt.toISOString();
    const listed = asTestRaw<{
      installed: { id: string; updatedAt: Date }[];
    }>(await call(listSkills.handler, { query: { limit: 100 } }))
      .installed.find(({ id }) => id === skillId)
      ?.updatedAt.toISOString();
    expect(listed).toBe(published);
    expect(published < (await base(skillId))).toBe(true);
    const save = async (expectedUpdatedAt: string) =>
      handlerFailure(
        await call(updateSkill.handler, {
          body: { body: "From the published copy.", expectedUpdatedAt },
          params: { skillId },
        }),
      );
    const conflict = { code: 409, refusal: API_VERSION_CONFLICT_ERROR_CODE };
    expect(await save(published)).toMatchObject(conflict);

    // A setting needs no look at the draft, and gives no leave to replace it.
    const switched = asTestRaw<{ updatedAt: Date }>(
      await call(updateSkill.handler, {
        body: { enabled: true, expectedUpdatedAt: published },
        params: { skillId },
      }),
    );
    expect(await save(switched.updatedAt.toISOString())).toMatchObject(
      conflict,
    );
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
      version: "2",
    } as const satisfies Omit<Required<SkillDraftFields>, "slug">;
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
          expectedUpdatedAt: await base(skillId),
          path: "edited.md",
        },
        params: { skillId },
      }),
    );
    expectOk(
      await call(renameSkillResource.handler, {
        body: {
          expectedUpdatedAt: await base(skillId),
          newPath: "notes/moved.md",
          oldPath: "moved.md",
        },
        params: { skillId },
      }),
    );
    expectOk(
      await call(deleteSkillResource.handler, {
        body: { expectedUpdatedAt: await base(skillId), path: "dropped.md" },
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
      updatedAt: Date;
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
    expect(reviewed.updatedAt.toISOString()).toBe(await base(skillId));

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

test("any run of edits, publications and discards keeps both folders exact", async () => {
  await assertProperty(
    "any run of edits, publications and discards keeps both folders exact",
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

test("no write to the published files removes what the draft holds", async () => {
  await assertProperty(
    "no write to the published files removes what the draft holds",
    fc.asyncProperty(
      fc.array(textOf, { minLength: 1, maxLength: PATHS.length }),
      fc.array(fc.oneof(editStep, publishedWrite), { maxLength: 10 }),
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
          const expectedUpdatedAt = before.updatedAt.toISOString();
          const row = and(
            eq(agentSkillResources.skillId, skillId),
            eq(agentSkillResources.path, path),
          );
          switch (kind) {
            case "write":
              expectOk(
                path in draft
                  ? await call(updateSkillResource.handler, {
                      body: { content: text, expectedUpdatedAt, path },
                      params: { skillId },
                    })
                  : await addFile(skillId, path, text),
              );
              continue;
            case "delete":
              if (path in draft) {
                expectOk(
                  await call(deleteSkillResource.handler, {
                    body: { expectedUpdatedAt, path },
                    params: { skillId },
                  }),
                );
              }
              continue;
            case "move":
              if (path in draft && !(to in draft)) {
                expectOk(
                  await call(renameSkillResource.handler, {
                    body: { expectedUpdatedAt, newPath: to, oldPath: path },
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
    { numRuns: 12 },
  );
});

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
        expectedUpdatedAt: await base(skillId),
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
      body: { expectedUpdatedAt: await base(skillId) },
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
