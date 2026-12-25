import { Result } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import * as v from "valibot";

import type { SafeDb } from "@/api/db/safe-db-types";
import {
  agentSkillResources,
  agentSkills,
  billingGuidelineFiles,
} from "@/api/db/schema";
import {
  createRewriteDeadline,
  type FileChange,
  requestSkillChanges,
  reviewedChangesSchema,
} from "@/api/lib/agent-skills/file-changes";
import {
  readSkillSnapshot,
  validateSkillPreview,
} from "@/api/lib/agent-skills/skill-snapshot";
import type { AuditEvent } from "@/api/lib/audit-log";
import { LIMITS } from "@/api/lib/limits";
import { REQUEST_WORK_LIMIT_MS } from "@/api/lib/request-time-limits";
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

import apply from "./changes/create";

let testDb: TestDatabase;
let ids: TestIds;
beforeAll(async () => {
  ({ testDb, ids } = await getRlsFixture());
});
afterAll(async () => await releaseRlsFixture());

const path = "references/days.md";
const to = "references/notice.md";
const body = "Read [notice](references/days.md) and `references/term.md`.";
const files = [
  { path, content: "Days" },
  { path: "references/term.md", content: "Term" },
];
const preview = async (copyVersion: string) => {
  const prompts: string[] = [];
  const result = await requestSkillChanges({
    files: [...files, { path: "SKILL.md", content: body }].map((file) => ({
      ...file,
      originalMediaType: null,
    })),
    path,
    instruction: "Merge terms and move the notice",
    copyVersion,
    generate: async (prompt) => {
      prompts.push(prompt);
      return Result.ok({
        text: JSON.stringify(
          prompts.length === 1
            ? { readFiles: ["references/term.md"] }
            : {
                changes: [
                  { type: "move", path, to, content: "Days and term" },
                  {
                    type: "delete",
                    path: "references/term.md",
                    redirectTo: to,
                  },
                ],
              },
        ),
      });
    },
  });
  expect(prompts[0]).not.toContain('"Term"');
  expect(prompts[1]).toContain('"Term"');
  if (Result.isError(result)) {
    throw result.error;
  }
  return result.value;
};

const setup = async () => {
  const organizationId = ids.orgA;
  const skillId = await insertTestSkill(testDb, {
    organizationId,
    userId: ids.userAdmin,
    scope: "team",
    publication: "unpublished",
    body,
  });
  await testDb.insert(agentSkillResources).values(
    files.map((file) => ({
      ...file,
      organizationId,
      skillId,
      sizeBytes: file.content.length,
    })),
  );
  const expectedCopyVersion = await skillBase(testDb, skillId);
  const changes = await preview(expectedCopyVersion);
  const events: AuditEvent[] = [];
  const save = async (
    input: FileChange[],
    role: "owner" | "member" = "owner",
  ) =>
    await apply.handler(
      skillHandlerContext<Parameters<typeof apply.handler>[0]>({
        testDb,
        organizationId,
        userId: role === "owner" ? ids.userAdmin : ids.userA2,
        role,
        auditEvents: events,
        params: { skillId },
        body: { changes: input, expectedCopyVersion },
      }),
    );
  const read = async () =>
    await testDb
      .select({
        path: agentSkillResources.path,
        content: agentSkillResources.content,
      })
      .from(agentSkillResources)
      .where(eq(agentSkillResources.skillId, skillId))
      .orderBy(agentSkillResources.path);
  return { changes, events, save, read, skillId };
};
test("move and merge update links in the same audited package write", async () => {
  const { changes, events, save, read, skillId } = await setup();
  expect(changes).toHaveLength(3);
  const [original] = await testDb
    .select({ id: agentSkillResources.id })
    .from(agentSkillResources)
    .where(eq(agentSkillResources.skillId, skillId))
    .orderBy(agentSkillResources.path);
  if (!original) {
    throw new Error("Missing file");
  }
  await testDb
    .insert(billingGuidelineFiles)
    .values({ organizationId: ids.orgA, resourceId: original.id });
  expect(handlerFailure(await save(changes))).toBeNull();
  expect(await read()).toEqual([{ path: to, content: "Days and term" }]);
  const attached = await testDb
    .select({ path: agentSkillResources.path })
    .from(billingGuidelineFiles)
    .innerJoin(
      agentSkillResources,
      eq(billingGuidelineFiles.resourceId, agentSkillResources.id),
    )
    .where(eq(billingGuidelineFiles.resourceId, original.id));
  expect(attached).toEqual([{ path: to }]);
  const [saved] = await testDb
    .select({ body: agentSkills.body })
    .from(agentSkills)
    .where(eq(agentSkills.id, skillId));
  expect(saved?.body.trim()).toBe(
    "Read [notice](references/notice.md) and `references/notice.md`.",
  );
  expect(events.slice(1)).toMatchObject(
    ["move", "delete", "edit"].map((operation) => ({
      resourceId: skillId,
      metadata: { operation },
    })),
  );
  expect(handlerFailure(await save(changes))?.code).toBe(409);
});
test("a viewer, a stale file, and a conflicting destination leave every file intact", async () => {
  const { changes, events, save, read } = await setup();
  expect(handlerFailure(await save(changes, "member"))?.code).toBe(403);
  expect(
    handlerFailure(
      await save(
        changes.map((change, i) =>
          i === 1 ? { ...change, expectedCopyVersion: "working-9.9" } : change,
        ),
      ),
    )?.code,
  ).toBe(409);
  expect(
    handlerFailure(
      await save(
        changes.map((change) =>
          change.path === path
            ? { ...change, to: "references/term.md" }
            : change,
        ),
      ),
    )?.code,
  ).toBe(400);
  expect(await read()).toEqual(files);
  expect(events).toEqual([]);
});
test("an oversized snapshot refuses the whole write instead of dropping unlisted files", async () => {
  const { skillId, changes, events, save, read } = await setup();
  const extra = LIMITS.agentSkillResourcesPerSkill + 1 - files.length;
  await testDb.insert(agentSkillResources).values(
    Array.from({ length: extra }, (_, index) => ({
      skillId,
      organizationId: ids.orgA,
      path: `references/appendix-${String(index)}.md`,
      content: "a",
      sizeBytes: 1,
    })),
  );
  expect(handlerFailure(await save(changes))?.code).toBe(413);
  const stored = await read();
  expect(stored).toHaveLength(LIMITS.agentSkillResourcesPerSkill + 1);
  expect(stored).toContainEqual({ path, content: "Days" });
  expect(events).toEqual([]);
});

test("the read tool refuses paths outside the open skill", async () => {
  let calls = 0;
  const result = await requestSkillChanges({
    path,
    files: [{ path, content: "Days", originalMediaType: null }],
    instruction: "Read",
    copyVersion: "working-1.0",
    generate: async () => {
      calls += 1;
      return Result.ok({ text: JSON.stringify({ readFiles: ["other.md"] }) });
    },
  });
  expect(Result.isError(result)).toBe(true);
  expect(calls).toBe(1);
});

test("splitting a file rebases encoded links in new files and preserves adjacent references", async () => {
  const oldPath = "references/český text.md";
  const linked = "[text](references/%C4%8Desk%C3%BD%20text.md#days)";
  const read: string[] = [];
  const result = await requestSkillChanges({
    files: [
      { path: "SKILL.md", content: linked, originalMediaType: null },
      { path: oldPath, content: "Days and terms", originalMediaType: null },
    ],
    path: oldPath,
    copyVersion: "working-1.0",
    instruction: "Split by topic",
    onRead: (name) => {
      read.push(name);
    },
    generate: async () =>
      Result.ok({
        text: JSON.stringify({
          changes: [
            { type: "move", path: oldPath, to, content: "Days" },
            {
              type: "create",
              path: "other.md",
              content: `${linked} \`x\` and \`references/český text.md\``,
            },
          ],
        }),
      }),
  });
  expect(read).toEqual([oldPath]);
  if (Result.isError(result)) {
    throw result.error;
  }
  expect(result.value).toMatchObject([
    { path: oldPath, to, content: "Days" },
    {
      path: "other.md",
      content:
        "[text](references/notice.md#days) `x` and `references/notice.md`",
    },
    { path: "SKILL.md", content: "[text](references/notice.md#days)" },
  ]);
});

test("a move rewrites a balanced Markdown destination and preserves its anchor and title", async () => {
  const source = "references/notice(v1).md";
  const result = await requestSkillChanges({
    files: [
      {
        path: "SKILL.md",
        content:
          '[notice](references/notice(v1).md#terms "Notice") [![image](references/notice(v1).md)](references/notice\\(v1\\).md)',
        originalMediaType: null,
      },
      { path: source, content: "Days", originalMediaType: null },
    ],
    path: source,
    copyVersion: "working-1.0",
    instruction: "Move notice",
    generate: async () =>
      Result.ok({
        text: JSON.stringify({ changes: [{ type: "move", path: source, to }] }),
      }),
  });
  if (Result.isError(result)) {
    throw result.error;
  }
  expect(result.value).toContainEqual(
    expect.objectContaining({
      path: "SKILL.md",
      content:
        '[notice](references/notice.md#terms "Notice") [![image](references/notice.md)](references/notice.md)',
    }),
  );
});

test("snapshot scope and final package limits are independent of review row count", async () => {
  const { skillId } = await setup();
  const access = { organizationId: ids.orgA, userId: ids.userAdmin };
  const { safeDb } = skillHandlerContext<{ safeDb: SafeDb }>({
    testDb,
    ...access,
  });
  const single = await readSkillSnapshot(safeDb, {
    ...access,
    skillId,
    resourcePath: path,
    state: "draft",
  });
  if (Result.isError(single)) {
    throw single.error;
  }
  expect(single.value.files.map((file) => file.path)).toEqual([
    "SKILL.md",
    path,
  ]);
  const full = await readSkillSnapshot(safeDb, {
    ...access,
    skillId,
    state: "draft",
  });
  if (Result.isError(full)) {
    throw full.error;
  }
  const snapshot = full.value;
  const expectedCopyVersion = snapshot.copyVersion;
  const created = {
    path: "references/new.md",
    to: "references/new.md",
    content: "New",
    expectedCopyVersion,
  };
  for (
    let index = files.length;
    index < LIMITS.agentSkillResourcesPerSkill;
    index++
  ) {
    snapshot.files.push({
      path: `references/appendix-${String(index)}.md`,
      content: "a",
      sizeBytes: 1,
      originalMediaType: null,
    });
  }
  const overflow = validateSkillPreview(snapshot, [created]);
  if (Result.isOk(overflow)) {
    throw new Error("Expected file count limit");
  }
  expect(overflow.error.status).toBe(413);
  const batch = [
    ...snapshot.files.map((file) => ({
      path: file.path,
      to: file.path === path ? to : file.path,
      content: file.content,
      expectedCopyVersion,
    })),
    created,
  ].map((change) =>
    change.path === "references/term.md"
      ? { ...change, to: null, content: null }
      : change,
  );
  expect(batch).toHaveLength(LIMITS.agentSkillResourcesPerSkill + 2);
  expect(v.safeParse(reviewedChangesSchema, batch).success).toBe(true);
  const accepted = validateSkillPreview(snapshot, batch);
  if (Result.isError(accepted)) {
    throw accepted.error;
  }
  expect(accepted.value).toEqual(batch);
});

test("file review turns share one deadline and stop before the HTTP idle timeout", () => {
  let elapsed = 0;
  const remaining = createRewriteDeadline(() => elapsed);
  expect(remaining()).toEqual(Result.ok(REQUEST_WORK_LIMIT_MS));
  elapsed = 40_000;
  expect(remaining()).toEqual(Result.ok(20_000));
  elapsed = REQUEST_WORK_LIMIT_MS;
  const expired = remaining();
  if (Result.isOk(expired)) {
    throw new Error("Expected timeout");
  }
  expect(expired.error.code).toBe("ai_deadline_exceeded");
});
