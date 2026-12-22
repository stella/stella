import { panic } from "better-result";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";

import type { SkillBuildCheck } from "@stll/api-contract/skill-build";
import { rejectionOf } from "@stll/property-testing/rejection";

import { agentSkills, chatThreads, skillBuilds } from "@/api/db/schema";
import getSkillCitationCheck from "@/api/handlers/skill-builds/citation-check";
import createSkillBuild from "@/api/handlers/skill-builds/create";
import getSkillBuildByThread from "@/api/handlers/skill-builds/get-by-thread";
import updateSkillBuild from "@/api/handlers/skill-builds/update";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { VERSION_CONFLICT_ERROR_CODE } from "@/api/lib/optimistic-concurrency";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import type { SkillBuildResponse } from "@/api/lib/skill-builds/response";
import { createSkillBuild as storeSkillBuild } from "@/api/lib/skill-builds/store";
import {
  handlerFailure,
  insertTestSkill,
  skillHandlerContext,
} from "@/api/tests/helpers/agent-skill-db";
import { createOrganizationScopedTestDb } from "@/api/tests/helpers/handler-context";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import {
  skillBuildReadScalingScenario,
  skillCitationCheckScalingScenario,
} from "@/api/tests/read-scaling/skill-builds";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type {
  createScopedQuery,
  TestDatabase,
} from "@/api/tests/security/test-utils";

let testDb: TestDatabase;
let ids: TestIds;
let scopedQuery: ReturnType<typeof createScopedQuery>;

beforeAll(async () => {
  const fixture = await getRlsFixture();
  testDb = fixture.testDb;
  ids = fixture.ids;
  scopedQuery = fixture.scopedQuery;
});

afterAll(async () => {
  await testDb.delete(skillBuilds);
  await releaseRlsFixture();
});

type Caller = {
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
};
const author = (): Caller => ({ organizationId: ids.orgA, userId: ids.userA1 });
const colleague = (): Caller => ({
  organizationId: ids.orgA,
  userId: ids.userA2,
});

const contextFor = (
  caller: Caller,
  fields: { body?: unknown; params?: unknown },
) => ({
  testDb,
  ...caller,
  ...fields,
});

const scopedDbOf = (caller: Caller) =>
  createOrganizationScopedTestDb(testDb, caller);

const succeeded = <T>(result: T): Exclude<T, { code: number }> => {
  const failure = handlerFailure(result);
  if (failure !== null) {
    return panic(`Expected success, got ${JSON.stringify(failure)}`);
  }
  // SAFETY: a result that is not a failure is the handler's success value.
  return result as Exclude<T, { code: number }>;
};

const start = async (threadId: SafeId<"chatThread">, caller = author()) =>
  succeeded(
    await createSkillBuild.handler(
      skillHandlerContext(
        contextFor(caller, {
          body: { mode: "stella", threadId, country: "CZE", language: "cs" },
        }),
      ),
    ),
  ).build;

const read = async (threadId: SafeId<"chatThread">, caller = author()) =>
  succeeded(
    await getSkillBuildByThread.handler(
      skillHandlerContext(contextFor(caller, { params: { threadId } })),
    ),
  ).build;

const patch = async (
  build: Pick<SkillBuildResponse, "id" | "updatedAt">,
  changes: Record<string, unknown>,
  caller = author(),
) =>
  await updateSkillBuild.handler(
    skillHandlerContext(
      contextFor(caller, {
        params: { skillBuildId: build.id },
        body: { expectedUpdatedAt: build.updatedAt, ...changes },
      }),
    ),
  );

const citationState = async (
  skillId: SafeId<"agentSkill">,
  caller = colleague(),
) =>
  await getSkillCitationCheck.handler(
    skillHandlerContext(contextFor(caller, { params: { skillId } })),
  );

const check = (
  state: "checked" | "unverified",
  citation = "§ 118 zákona č. 99/1963 Sb.",
): SkillBuildCheck => ({ state, path: "references/lhuty.md", citation });

const storeChecks = async (
  buildId: SafeId<"skillBuild">,
  fields: Partial<typeof skillBuilds.$inferInsert>,
) => {
  await testDb
    .update(skillBuilds)
    .set(fields)
    .where(eq(skillBuilds.id, buildId));
};

const buildCount = async (buildId: SafeId<"skillBuild">) =>
  await testDb.$count(skillBuilds, eq(skillBuilds.id, buildId));

describe("one build per chat", () => {
  test("a chat without a build reads as none, then holds what its author filled in", async () => {
    const threadId = createSafeId<"chatThread">();
    expect(await read(threadId)).toBeNull();
    const created = await start(threadId);
    expect(created).toMatchObject({
      threadId,
      skillId: null,
      mode: "stella",
      country: "CZE",
      language: "cs",
      bookUse: null,
      sources: [],
      folders: [],
      checks: [],
    });
    expect(await read(threadId)).toEqual(created);
  });

  test("a second start is a conflict and keeps the first build", async () => {
    const threadId = createSafeId<"chatThread">();
    const created = await start(threadId);
    const second = await createSkillBuild.handler(
      skillHandlerContext(
        contextFor(author(), {
          body: { mode: "stella", threadId, country: "SVK" },
        }),
      ),
    );
    expect(handlerFailure(second)).toMatchObject({
      code: 409,
      refusal: VERSION_CONFLICT_ERROR_CODE,
    });
    expect(await read(threadId)).toEqual(created);
  });

  test("another member's chat takes no build and its build is not theirs to read or change", async () => {
    const threadId = createSafeId<"chatThread">();
    const created = await start(threadId);
    const onTheirChat = await createSkillBuild.handler(
      skillHandlerContext(
        contextFor(colleague(), { body: { mode: "stella", threadId } }),
      ),
    );
    expect(handlerFailure(onTheirChat)?.code).toBe(404);
    expect(await read(threadId, colleague())).toBeNull();
    expect(
      handlerFailure(await patch(created, { country: "SVK" }, colleague()))
        ?.code,
    ).toBe(404);
    expect(await read(threadId)).toEqual(created);
  });
});

describe("page and chat write the same build", () => {
  test("a write from a state already changed is refused and loses nothing", async () => {
    const threadId = createSafeId<"chatThread">();
    const created = await start(threadId);
    const fromChat = succeeded(
      await patch(created, {
        sources: [
          {
            kind: "statute",
            title: "Občanský soudní řád",
            lawAsOf: "2026-01-01",
            note: null,
            reference: { type: "eli", eli: "/eli/cz/sb/1963/99" },
          },
        ],
      }),
    );
    expect(fromChat.updatedAt).not.toBe(created.updatedAt);
    expect(handlerFailure(await patch(created, { sources: [] }))).toMatchObject(
      { code: 409, refusal: VERSION_CONFLICT_ERROR_CODE },
    );
    const country = succeeded(await patch(fromChat, { country: "SVK" }));
    expect(country.sources).toEqual(fromChat.sources);
    expect(country.country).toBe("SVK");
  });

  test("files moved on the page keep their notes", async () => {
    const created = await start(createSafeId<"chatThread">());
    const folders = [
      { path: "references", type: "folder", note: null },
      { path: "references/lhuty.md", type: "file", note: "Lhůty" },
    ];
    const moved = succeeded(await patch(created, { folders }));
    expect(moved.folders).toEqual(folders);
    expect(moved.country).toBe("CZE");
  });

  test("two writes from one state: exactly one wins", async () => {
    const created = await start(createSafeId<"chatThread">());
    const results = await Promise.all([
      patch(created, { country: "SVK" }),
      patch(created, { language: "sk" }),
    ]);
    expect(
      results.map((result) => handlerFailure(result)?.code ?? 200).toSorted(),
    ).toEqual([200, 409]);
  });
});

describe("what a build outlives", () => {
  test("an unsaved build goes with its chat", async () => {
    const threadId = createSafeId<"chatThread">();
    const { id } = await start(threadId);
    await testDb.delete(chatThreads).where(eq(chatThreads.id, threadId));
    expect(await buildCount(id)).toBe(0);
  });

  test("a saved skill keeps its check state after the chat is deleted by its author", async () => {
    const skillId = await insertTestSkill(testDb, {
      ...author(),
      scope: "team",
    });
    const threadId = createSafeId<"chatThread">();
    const { id } = await start(threadId);
    await storeChecks(id, { skillId, checks: [check("checked")] });
    await scopedQuery(
      [],
      ids.orgA,
      (tx) => tx.delete(chatThreads).where(eq(chatThreads.id, threadId)),
      ids.userA1,
    );
    expect(await buildCount(id)).toBe(1);
    expect(await citationState(skillId)).toEqual({ state: "checked" });
  });

  test("a build goes with its skill", async () => {
    const skillId = await insertTestSkill(testDb, author());
    const { id } = await start(createSafeId<"chatThread">());
    await storeChecks(id, { skillId });
    await testDb.delete(agentSkills).where(eq(agentSkills.id, skillId));
    expect(await buildCount(id)).toBe(0);
  });
});

describe("what a skill's readers learn", () => {
  const cases = [
    { checks: [], state: "not_checked" },
    { checks: [check("checked")], state: "checked" },
    {
      checks: [check("checked"), check("unverified", "21 Cdo 1190/2024")],
      state: "partly_checked",
    },
  ] as const;

  test.each(cases)("$state", async ({ checks, state }) => {
    const skillId = await insertTestSkill(testDb, {
      ...author(),
      scope: "team",
    });
    const { id } = await start(createSafeId<"chatThread">());
    await storeChecks(id, { skillId, checks: [...checks] });
    // Exactly the state: no source, citation, chat or author beside it.
    expect(await citationState(skillId)).toEqual({ state });
    expect(
      await scopedQuery(
        [],
        ids.orgA,
        (tx) => tx.$count(skillBuilds, eq(skillBuilds.skillId, skillId)),
        ids.userA2,
      ),
    ).toBe(0);
  });

  test("a second build without checks lowers a checked skill to partly checked", async () => {
    const skillId = await insertTestSkill(testDb, {
      ...author(),
      scope: "team",
    });
    const first = await start(createSafeId<"chatThread">());
    await storeChecks(first.id, { skillId, checks: [check("checked")] });
    const second = await start(createSafeId<"chatThread">(), colleague());
    await storeChecks(second.id, { skillId });
    expect(await citationState(skillId)).toEqual({ state: "partly_checked" });
  });

  test("a skill the caller cannot read answers as missing", async () => {
    const skillId = await insertTestSkill(testDb, author());
    const { id } = await start(createSafeId<"chatThread">());
    await storeChecks(id, { skillId });
    expect(handlerFailure(await citationState(skillId))?.code).toBe(404);
  });

  test("the state function answers only inside the caller's organization", async () => {
    const skillId = await insertTestSkill(testDb, {
      ...author(),
      scope: "team",
    });
    const { id } = await start(createSafeId<"chatThread">());
    await storeChecks(id, { skillId });
    const direct = async (caller: Caller) =>
      (
        await scopedQuery(
          [],
          caller.organizationId,
          (tx) =>
            tx.execute<{ state: string | null }>(
              sql`SELECT public.stella_skill_citation_check_state(${skillId}) AS state`,
            ),
          caller.userId,
        )
      ).rows.at(0)?.state;
    expect(await direct(colleague())).toBe("not_checked");
    expect(
      await direct({ organizationId: ids.orgB, userId: ids.userB1 }),
    ).toBeNull();
  });
});

describe("files the author brought", () => {
  test("are recorded against the saved skill, without a chat", async () => {
    const skillId = await insertTestSkill(testDb, {
      ...author(),
      body: "Podklady pro společnost Vzorová Stavba s.r.o. se ukládají zvlášť.",
    });
    const { build: created, names } = succeeded(
      await createSkillBuild.handler(
        skillHandlerContext({
          ...contextFor(author(), {
            body: { mode: "own_files", skillId, threadId: null },
          }),
          scopedDb: scopedDbOf(author()),
        }),
      ),
    );
    expect(names).toEqual({
      status: "scanned",
      names: [
        {
          kind: "organization",
          value: expect.stringContaining("Vzorová Stavba s.r.o."),
        },
      ],
    });
    expect(created).toMatchObject({
      mode: "own_files",
      skillId,
      threadId: null,
      country: null,
    });
    expect(await citationState(skillId, author())).toEqual({
      state: "not_checked",
    });
  });

  test("sent twice are recorded once, in the first chat", async () => {
    const skillId = await insertTestSkill(testDb, author());
    const send = async () =>
      succeeded(
        await createSkillBuild.handler(
          skillHandlerContext({
            ...contextFor(author(), {
              body: {
                mode: "own_files",
                skillId,
                threadId: createSafeId<"chatThread">(),
              },
            }),
            scopedDb: scopedDbOf(author()),
          }),
        ),
      ).build;
    const first = await send();
    const second = await send();
    expect(first.threadId).not.toBeNull();
    expect(second).toEqual(first);
  });

  test("cannot lower the check state of a skill the caller may not edit", async () => {
    const skillId = await insertTestSkill(testDb, {
      ...author(),
      scope: "team",
    });
    const { id } = await start(createSafeId<"chatThread">());
    await storeChecks(id, { skillId, checks: [check("checked")] });
    const refused = await createSkillBuild.handler(
      skillHandlerContext({
        ...contextFor(colleague(), {
          body: { mode: "own_files", skillId, threadId: null },
        }),
        role: "member",
        scopedDb: scopedDbOf(colleague()),
      }),
    );
    expect(handlerFailure(refused)?.code).toBe(403);
    // The policy refuses it too, whatever the handler decided.
    const direct = await rejectionOf(
      scopedQuery(
        [],
        ids.orgA,
        (tx) =>
          tx
            .insert(skillBuilds)
            .values({ ...colleague(), mode: "own_files", skillId }),
        ids.userA2,
      ),
    );
    expect(Bun.inspect(direct)).toContain("row-level security");
    expect(await citationState(skillId)).toEqual({ state: "checked" });
  });

  test("a request overtaken by the same one answers with the first record", async () => {
    const skillId = await insertTestSkill(testDb, author());
    const threadId = createSafeId<"chatThread">();
    // Storing the chat is audited between the lookup and the insert.
    const recordAuditEvent: AuditRecorder = async (tx) => {
      await tx
        .insert(skillBuilds)
        .values({ ...author(), mode: "own_files", skillId })
        .onConflictDoNothing();
    };
    const overtaken = (
      await scopedQuery(
        [],
        ids.orgA,
        async (tx) =>
          await storeSkillBuild(testTransaction(tx), {
            build: { mode: "own_files", skillId, threadId, changes: {} },
            memberRole: sessionMemberRole("member"),
            owner: author(),
            recordAuditEvent,
          }),
        ids.userA1,
      )
    ).unwrap();
    const stored = await testDb
      .select({ id: skillBuilds.id })
      .from(skillBuilds)
      .where(eq(skillBuilds.skillId, skillId));
    expect(stored).toEqual([{ id: overtaken.id }]);
    expect(overtaken.threadId).toBeNull();
  });

  test("have one record per author and skill in the schema", async () => {
    const skillId = await insertTestSkill(testDb, author());
    const insert = async () =>
      await testDb
        .insert(skillBuilds)
        .values({ ...author(), mode: "own_files", skillId });
    await insert();
    expect(Bun.inspect(await rejectionOf(insert()))).toContain(
      "skill_builds_own_files_uidx",
    );
  });

  test("cannot name a skill the caller cannot read", async () => {
    const skillId = await insertTestSkill(testDb, colleague());
    const refused = await createSkillBuild.handler(
      skillHandlerContext(
        contextFor(author(), {
          body: { mode: "own_files", skillId, threadId: null },
        }),
      ),
    );
    expect(handlerFailure(refused)?.code).toBe(404);
  });
});

test("both reads stay one statement whatever the build holds", async () => {
  const skillId = await insertTestSkill(testDb, author());
  const threadId = createSafeId<"chatThread">();
  const { id } = await start(threadId);
  const measure = async () => ({
    build: (
      await skillBuildReadScalingScenario.measure(
        skillHandlerContext(contextFor(author(), { params: { threadId } })),
      )
    ).statements,
    state: (
      await skillCitationCheckScalingScenario.measure(
        skillHandlerContext(contextFor(author(), { params: { skillId } })),
      )
    ).statements,
  });
  const small = await measure();
  await storeChecks(id, {
    skillId,
    checks: Array.from({ length: 500 }, (_, index) =>
      check("checked", `§ ${String(index)}`),
    ),
  });
  expect(await measure()).toEqual(small);
});
