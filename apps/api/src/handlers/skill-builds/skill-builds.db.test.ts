import { panic } from "better-result";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { and, eq, sql } from "drizzle-orm";

import type { SkillBuildCheck } from "@stll/api-contract/skill-build";
import { rejectionOf } from "@stll/property-testing/rejection";

import {
  agentSkillGrants,
  agentSkills,
  chatThreads,
  organizationSettings,
  skillBuilds,
} from "@/api/db/schema";
import getSkillCitationCheck from "@/api/handlers/skill-builds/citation-check";
import createSkillBuild from "@/api/handlers/skill-builds/create";
import getSkillBuildByThread from "@/api/handlers/skill-builds/get-by-thread";
import decideCitation, {
  readCitationReview,
} from "@/api/handlers/skill-builds/review";
import updateSkillBuild from "@/api/handlers/skill-builds/update";
import type { AuditEvent, AuditRecorder } from "@/api/lib/audit-log";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { VERSION_CONFLICT_ERROR_CODE } from "@/api/lib/optimistic-concurrency";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import type { SkillBuildResponse } from "@/api/lib/skill-builds/response";
import {
  createSkillBuild as storeSkillBuild,
  updateSkillBuild as writeBuild,
} from "@/api/lib/skill-builds/store";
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
  skillCitationDecisionScalingScenario,
  skillCitationReviewScalingScenario,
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

type PracticeJurisdiction =
  (typeof organizationSettings.$inferSelect)["practiceJurisdictions"][number];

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

const isSuccess = <T>(result: T): result is Exclude<T, { code: number }> =>
  handlerFailure(result) === null;

const succeeded = <T>(result: T): Exclude<T, { code: number }> =>
  isSuccess(result)
    ? result
    : panic(`Expected success, got ${JSON.stringify(handlerFailure(result))}`);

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

const open = async (
  threadId: SafeId<"chatThread">,
  caller = author(),
  language = "en",
) =>
  succeeded(
    await getSkillBuildByThread.handler({
      ...skillHandlerContext(contextFor(caller, { params: { threadId } })),
      request: requestIn(language),
    }),
  );

const read = async (threadId: SafeId<"chatThread">, caller = author()) =>
  (await open(threadId, caller)).build;

const requestIn = (language: string) =>
  new Request("https://example.test/skill-builds", {
    headers: { "Accept-Language": language },
  });

const recordOwnFiles = async (body: Record<string, unknown>) =>
  succeeded(
    await createSkillBuild.handler(
      skillHandlerContext({
        ...contextFor(author(), { body: { mode: "own_files", ...body } }),
        scopedDb: scopedDbOf(author()),
      }),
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

  test("the build of a skill its author may no longer open is closed to them until they may edit again", async () => {
    const skillId = await insertTestSkill(testDb, {
      ...colleague(),
      scope: "team",
    });
    const threadId = createSafeId<"chatThread">();
    const created = await start(threadId);
    await storeChecks(created.id, { skillId });
    const grants = await testDb
      .delete(agentSkillGrants)
      .where(eq(agentSkillGrants.skillId, skillId))
      .returning();
    expect(await read(threadId)).toBeNull();
    expect(handlerFailure(await patch(created, { country: "SVK" }))?.code).toBe(
      404,
    );
    // The chat keeps its one build, so a second one is refused, with why.
    const again = await createSkillBuild.handler(
      skillHandlerContext(
        contextFor(author(), { body: { mode: "stella", threadId } }),
      ),
    );
    expect(handlerFailure(again)).toMatchObject({
      code: 404,
      message: expect.stringContaining("no longer available"),
    });
    expect(await buildCount(created.id)).toBe(1);
    await testDb.insert(agentSkillGrants).values(grants);
    expect(await read(threadId)).toBeNull();
    await testDb.insert(agentSkillGrants).values({
      organizationId: ids.orgA,
      skillId,
      granteeType: "user",
      granteeUserId: author().userId,
      tier: "edit",
    });
    expect(await read(threadId)).toMatchObject({ id: created.id, skillId });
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

describe("before anything is recorded", () => {
  const withPrimary = async (
    practiceJurisdictions: PracticeJurisdiction[],
    run: () => Promise<void>,
  ) => {
    await testDb
      .insert(organizationSettings)
      .values({ organizationId: ids.orgA, practiceJurisdictions })
      .onConflictDoUpdate({
        target: organizationSettings.organizationId,
        set: { practiceJurisdictions },
      });
    await run();
    await testDb
      .update(organizationSettings)
      .set({ practiceJurisdictions: [] })
      .where(eq(organizationSettings.organizationId, ids.orgA));
  };
  const PRACTICE: PracticeJurisdiction[] = [
    { countryCode: "DE", isPrimary: false },
    { countryCode: "SK", isPrimary: true },
  ];

  test("opening shows the defaults and records nothing", async () => {
    const threadId = createSafeId<"chatThread">();
    await withPrimary(PRACTICE, async () => {
      expect(await open(threadId, author(), "cs")).toEqual({
        build: null,
        chat: "missing",
        defaults: { country: "SVK", language: "cs" },
      });
    });
    expect(await open(threadId, author(), "cs")).toMatchObject({
      defaults: { country: null, language: "cs" },
    });
    expect(
      await testDb.$count(skillBuilds, eq(skillBuilds.threadId, threadId)),
    ).toBe(0);
  });

  test("the first write stores the defaults it does not set or clear", async () => {
    const create = async (fields: Record<string, unknown>) =>
      succeeded(
        await createSkillBuild.handler({
          ...skillHandlerContext(
            contextFor(author(), {
              body: {
                mode: "stella",
                threadId: createSafeId<"chatThread">(),
                ...fields,
              },
            }),
          ),
          request: requestIn("cs"),
        }),
      ).build;
    await withPrimary(PRACTICE, async () => {
      expect(await create({ language: "sk" })).toMatchObject({
        country: "SVK",
        language: "sk",
      });
      expect(await create({ country: null })).toMatchObject({
        country: null,
        language: "cs",
      });
    });
  });

  test("a chat is told apart from another conversation and from one the caller has not", async () => {
    const insertThread = async (skillName: string | null) => {
      const id = createSafeId<"chatThread">();
      await testDb.insert(chatThreads).values({
        id,
        ...author(),
        title: "Thread",
        activeSkill: skillName === null ? null : { skillName },
      });
      return id;
    };
    const buildChat = await insertThread("skill-builder");
    expect(await open(buildChat)).toMatchObject({ chat: "build" });
    expect(await open(buildChat, colleague())).toMatchObject({
      chat: "missing",
    });
    for (const other of ["playbook-builder", null]) {
      expect(await open(await insertThread(other))).toMatchObject({
        chat: "other",
      });
    }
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

  test("a renamed file keeps its note and takes its checks along", async () => {
    const threadId = createSafeId<"chatThread">();
    const { id } = await start(threadId);
    await storeChecks(id, {
      folders: [
        { path: "references", type: "folder", note: null },
        { path: "references/lhuty.md", type: "file", note: "Lhůty" },
        { path: "references/vzory.md", type: "file", note: null },
      ],
      checks: [
        check("checked"),
        { ...check("unverified"), path: "references/vzory.md" },
      ],
    });
    const stored = (await read(threadId)) ?? panic("Expected the build");
    const relocate = async (to: string) =>
      await patch(stored, { relocation: { from: "references/lhuty.md", to } });
    expect(handlerFailure(await relocate("references/vzory.md"))?.code).toBe(
      422,
    );
    expect(await read(threadId)).toEqual(stored);

    const renamed = succeeded(await relocate("references/terminy.md"));
    expect(renamed.folders.at(1)).toEqual({
      path: "references/terminy.md",
      type: "file",
      note: "Lhůty",
    });
    expect(renamed.checks.map(({ path }) => path)).toEqual([
      "references/terminy.md",
      "references/vzory.md",
    ]);
    expect(renamed.country).toBe("CZE");
  });

  test("two writes from one state: exactly one wins", async () => {
    const created = await start(createSafeId<"chatThread">());
    const results = await Promise.all([
      patch(created, { country: "SVK" }),
      patch(created, { language: "sk" }),
    ]);
    expect(
      results
        .map((result) => handlerFailure(result)?.code ?? 200)
        .toSorted((a, b) => a - b),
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
    expect(await citationState(skillId)).toEqual({
      state: "checked",
      check: null,
    });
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
  test("the build author confirms one matching sentence, other readers see its attribution", async () => {
    const editor = author();
    const basis = "b".repeat(64);
    const sentence = "The notice period in clause 8.2 is six months.";
    const body = `${sentence} See clause 9 for rent.`;
    const skillId = await insertTestSkill(testDb, {
      ...editor,
      scope: "team",
      body,
      contentHash: basis,
    });
    const editGrant = {
      organizationId: ids.orgA,
      skillId,
      granteeType: "user" as const,
      granteeUserId: editor.userId,
      tier: "edit" as const,
    };
    await testDb.insert(agentSkillGrants).values(editGrant);
    const build = await start(createSafeId<"chatThread">(), editor);
    await storeChecks(build.id, { skillId, checkBasis: basis });
    const checks = [
      {
        path: "SKILL.md",
        citation: "clause 8.2",
        state: "unverified" as const,
      },
      { path: "SKILL.md", citation: "clause 8.3", state: "checked" as const },
    ];
    const updated = await scopedQuery(
      [],
      ids.orgA,
      async (tx) =>
        await writeBuild(testTransaction(tx), {
          changes: { checks },
          id: build.id,
          owner: editor,
          expectedUpdatedAt: build.updatedAt,
          interfaceLanguage: "en",
          recordAuditEvent: async () => undefined,
        }),
      editor.userId,
    );
    expect(updated.isOk()).toBe(true);
    const readReview = async (caller: Caller) =>
      succeeded(
        await readCitationReview.handler(
          skillHandlerContext({
            ...contextFor(caller, { params: { skillId } }),
            role: "member",
          }),
        ),
      ).review;
    const events: AuditEvent[] = [];
    const decide = async (
      caller: Caller,
      key: string,
      checked: boolean,
      expectedCopyVersion: string,
    ) =>
      await decideCitation.handler(
        skillHandlerContext({
          ...contextFor(caller, {
            params: { skillId },
            body: { key, checked, expectedCopyVersion },
          }),
          role: "member",
          auditEvents: events,
        }),
      );
    const current = await readReview(editor);
    expect(current?.canCheck).toBe(true);
    // Before any decision the checks still belong to the private build.
    const withdrawEdit = async () => {
      await testDb
        .delete(agentSkillGrants)
        .where(
          and(
            eq(agentSkillGrants.skillId, skillId),
            eq(agentSkillGrants.granteeUserId, editor.userId),
          ),
        );
    };
    await withdrawEdit();
    expect(await readReview(editor)).toBeNull();
    const item = current?.items.at(0) ?? panic("Expected an open citation");
    expect(current?.files).toEqual([{ path: "SKILL.md", content: body }]);
    expect(item.wording).toBeNull();
    expect(item).toMatchObject({
      sentence,
      checkedAt: null,
      citation: "clause 8.2",
    });
    const version =
      current?.copyVersion ?? panic("Expected the published copy");
    expect(
      handlerFailure(await decide(colleague(), item.key, true, version))?.code,
    ).toBe(404);
    const declined = await decideCitation.handler(
      skillHandlerContext({
        ...contextFor(editor, {
          params: { skillId },
          body: { key: item.key, checked: true, expectedCopyVersion: version },
        }),
        role: "member",
        auditEvents: events,
      }),
    );
    expect(handlerFailure(declined)?.code).toBe(404);
    expect(events).toHaveLength(0);
    await testDb.insert(agentSkillGrants).values(editGrant);
    const measureRead = async () =>
      await skillCitationReviewScalingScenario.measure(
        skillHandlerContext(contextFor(colleague(), { params: { skillId } })),
      );
    const measureCheck = async (key: string) =>
      await skillCitationDecisionScalingScenario.measure(
        skillHandlerContext({
          ...contextFor(editor, {
            params: { skillId },
            body: { key, checked: true, expectedCopyVersion: version },
          }),
          role: "member",
          auditEvents: events,
        }),
      );
    const firstWrite = await measureCheck(item.key);
    const firstRead = await measureRead();
    await withdrawEdit();
    expect(await readReview(editor)).toMatchObject({
      checked: 1,
      canCheck: false,
    });
    await testDb.insert(agentSkillGrants).values(editGrant);
    expect(events).toHaveLength(1);
    expect(JSON.stringify(events)).not.toContain(sentence);
    const other = await readReview(colleague());
    expect(other).toMatchObject({
      checked: 1,
      open: 0,
      stella: 1,
      canCheck: false,
      reviewer: expect.any(String),
    });
    const repeat = async (stamp: Date, partial: boolean) =>
      (
        await scopedQuery(
          [],
          ids.orgA,
          async (tx) =>
            await writeBuild(testTransaction(tx), {
              changes: {
                checks: partial
                  ? [
                      ...checks,
                      {
                        path: "SKILL.md",
                        citation: "clause 9",
                        state: "unverified",
                      },
                    ]
                  : checks,
              },
              keepsEarlierChecks: partial,
              id: build.id,
              owner: editor,
              expectedUpdatedAt: stamp.toISOString(),
              interfaceLanguage: "en",
              recordAuditEvent: async () => undefined,
            }),
          editor.userId,
        )
      ).unwrap();
    const partial = await repeat(updated.unwrap().updatedAt, true);
    expect((await measureRead()).statements).toBe(firstRead.statements);
    expect(await readReview(colleague())).toMatchObject({
      checked: 1,
      open: 1,
      stella: 1,
    });
    expect(
      (await readReview(colleague()))?.items.map((entry) => entry.citation),
    ).toEqual(["clause 8.2", "clause 9"]);
    const extra =
      (await readReview(editor))?.items.find(
        (entry) => entry.citation === "clause 9",
      ) ?? panic("Expected the additional citation");
    expect((await measureCheck(extra.key)).statements).toBe(
      firstWrite.statements,
    );
    expect(events).toHaveLength(2);
    expect(await readReview(colleague())).toMatchObject({
      checked: 2,
      open: 0,
      stella: 1,
    });
    await repeat(partial.updatedAt, false);
    const rechecked = await readReview(colleague());
    expect(rechecked).toMatchObject({ checked: 1, open: 0, stella: 1 });
    const checked =
      rechecked?.items.at(0) ?? panic("Expected attributed citation");
    expect(checked.checkedAt).toBe(
      other?.items.at(0)?.checkedAt ??
        panic("Expected the first confirmation date"),
    );
    expect(checked.checkedAt).toEqual(expect.any(String));
    expect(
      handlerFailure(await decide(editor, item.key, true, version))?.code,
    ).toBe(409);
    succeeded(await decide(editor, checked.key, false, version));
    expect(events).toHaveLength(3);
    expect(await readReview(colleague())).toMatchObject({
      checked: 0,
      open: 1,
      stella: 1,
    });
    const reopened =
      (await readReview(editor))?.items.at(0) ??
      panic("Expected an open citation");
    expect(reopened.key).not.toBe(item.key);
    succeeded(await decide(editor, reopened.key, true, version));
    await testDb
      .update(agentSkills)
      .set({
        body: sentence.replace("six", "nine"),
        contentHash: "c".repeat(64),
      })
      .where(eq(agentSkills.id, skillId));
    expect(await readReview(colleague())).toMatchObject({
      checked: 0,
      open: 2,
      stella: 0,
      items: [],
    });
  });

  test("a check stays with the copy it covered, even after a later build edit", async () => {
    const editor = { organizationId: ids.orgA, userId: ids.userAdmin };
    const basis = "a".repeat(64);
    const skillId = await insertTestSkill(testDb, {
      ...editor,
      scope: "team",
      contentHash: basis,
    });
    const build = await start(createSafeId<"chatThread">(), editor);
    await storeChecks(build.id, { skillId, checkBasis: basis });
    const updated = (
      await scopedQuery(
        [],
        ids.orgA,
        async (tx) =>
          await writeBuild(testTransaction(tx), {
            changes: { checks: [check("checked")] },
            id: build.id,
            owner: editor,
            expectedUpdatedAt: build.updatedAt,
            interfaceLanguage: "cs",
            recordAuditEvent: async () => undefined,
          }),
        editor.userId,
      )
    ).unwrap();
    const readCheck = async () => succeeded(await citationState(skillId)).check;
    const before =
      (await readCheck()) ?? panic("Expected a dated citation check");
    expect(before.currentContentHash).toBe(basis);
    expect(before.checkedAt).toEqual(expect.any(String));
    succeeded(
      await patch(
        { id: build.id, updatedAt: updated.updatedAt.toISOString() },
        { country: "SVK" },
        editor,
      ),
    );
    expect(await readCheck()).toEqual(before);
    await testDb
      .update(agentSkills)
      .set({ contentHash: "e".repeat(64) })
      .where(eq(agentSkills.id, skillId));
    expect(await readCheck()).toEqual({
      checkedAt: before.checkedAt,
      currentContentHash: null,
    });
  });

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
    // Old builds have no check date. No source, citation, chat or author.
    expect(await citationState(skillId)).toEqual({ state, check: null });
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
    expect(await citationState(skillId)).toEqual({
      state: "partly_checked",
      check: null,
    });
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
      body: "Podklady pro společnost Stavby Lhotecký s.r.o. se ukládají zvlášť.",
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
          value: expect.stringContaining("Stavby Lhotecký s.r.o."),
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
      check: null,
    });
  });

  test("sent again are recorded once, with what the last request says", async () => {
    const skillId = await insertTestSkill(testDb, author());
    const first = await recordOwnFiles({
      skillId,
      threadId: null,
      country: "CZE",
      language: "cs",
    });
    const threadId = createSafeId<"chatThread">();
    const second = await recordOwnFiles({
      skillId,
      threadId,
      country: "SVK",
      language: null,
    });
    expect(second).toEqual({
      ...first,
      country: "SVK",
      language: null,
      threadId,
      updatedAt: expect.any(String),
    });
    expect(second.updatedAt).not.toBe(first.updatedAt);
    expect(await open(threadId)).toMatchObject({ chat: "build" });

    // The linked chat stays, and a field left out keeps its value.
    const third = await recordOwnFiles({
      skillId,
      threadId: createSafeId<"chatThread">(),
    });
    expect(third).toEqual(second);
    expect(
      await testDb.$count(skillBuilds, eq(skillBuilds.skillId, skillId)),
    ).toBe(1);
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
    expect(await citationState(skillId)).toEqual({
      state: "checked",
      check: null,
    });
  });

  test("a request overtaken by the same one changes the first record", async () => {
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
            build: {
              mode: "own_files",
              skillId,
              threadId,
              changes: { country: "SVK" },
            },
            interfaceLanguage: "cs",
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
    expect(overtaken).toMatchObject({ country: "SVK", threadId });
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
