import { panic } from "better-result";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import * as v from "valibot";

import { rejectionOf } from "@stll/property-testing/rejection";

import type { SafeDb } from "@/api/db/safe-db";
import { agentSkills, skillBuilds } from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import { workingCopyVersion } from "@/api/lib/agent-skills/copy-version";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { ChatToolError } from "@/api/lib/errors/tagged-errors";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { linkSavedSkillToBuild } from "@/api/lib/skill-builds/store";
import { insertTestSkill } from "@/api/tests/helpers/agent-skill-db";
import { asTestExecutable, asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import {
  createSkillBuildTool,
  SKILL_BUILD_TOOL_NAME,
} from "./skill-build-tool";

let testDb: TestDatabase;
let ids: TestIds;

beforeAll(async () => {
  const fixture = await getRlsFixture();
  testDb = fixture.testDb;
  ids = fixture.ids;
});

afterAll(async () => {
  await testDb.delete(skillBuilds);
  await releaseRlsFixture();
});

const outputSchema = v.object({
  status: v.picklist(["read", "updated", "stale"]),
  build: v.nullable(
    v.looseObject({
      updatedAt: v.string(),
      country: v.nullable(v.string()),
      sources: v.array(v.looseObject({ title: v.string() })),
      checks: v.array(v.record(v.string(), v.unknown())),
      unverified: v.array(v.record(v.string(), v.unknown())),
    }),
  ),
  defaults: v.optional(
    v.object({
      country: v.nullable(v.string()),
      language: v.nullable(v.string()),
    }),
  ),
});

/** The fixture organization names no primary practice jurisdiction. */
const DEFAULTS = { country: null, language: "cs" };

const turn = (
  threadId: SafeId<"chatThread">,
  userId: SafeId<"user"> = ids.userA1,
) => {
  const recordAuditEvent: AuditRecorder = async () => undefined;
  return {
    owner: { organizationId: ids.orgA, userId },
    interfaceLanguage: "cs" as const,
    recordAuditEvent,
    safeDb: asTestRaw<SafeDb>(createSafeDb(testDb, [], ids.orgA, userId)),
    threadId,
  };
};

const call = async (
  threadId: SafeId<"chatThread">,
  input: Record<string, unknown> = {},
  userId?: SafeId<"user">,
) => {
  const tool =
    asTestExecutable(
      createSkillBuildTool({
        ...turn(threadId, userId),
        memberRole: sessionMemberRole("member"),
      })[SKILL_BUILD_TOOL_NAME],
    ) ?? panic("Expected the build tool");
  return v.parse(
    outputSchema,
    await (tool.execute ?? panic("Expected an executable tool"))(input),
  );
};

const built = (output: v.InferOutput<typeof outputSchema>) =>
  output.build ?? panic("Expected a build");

const STATUTE = {
  kind: "statute",
  title: "Občanský soudní řád",
  referenceType: "eli",
  reference: "/eli/cz/sb/1963/99",
};

describe("skill_build", () => {
  test("reads nothing before a build exists, then what it wrote", async () => {
    const threadId = createSafeId<"chatThread">();
    expect(await call(threadId)).toEqual({
      status: "read",
      build: null,
      defaults: DEFAULTS,
    });
    const written = await call(threadId, {
      country: "CZE",
      sources: [STATUTE],
    });
    expect(written.status).toBe("updated");
    expect(written.build).toMatchObject({ country: "CZE", language: "cs" });
    expect(await call(threadId)).toEqual({ ...written, status: "read" });
  });

  test("a change without the last read, or from an old one, writes nothing and returns the build", async () => {
    const threadId = createSafeId<"chatThread">();
    const first = built(await call(threadId, { country: "CZE" }));
    const second = built(
      await call(threadId, { basedOn: first.updatedAt, country: "SVK" }),
    );
    for (const basedOn of [undefined, first.updatedAt]) {
      expect(
        await call(threadId, {
          ...(basedOn === undefined ? {} : { basedOn }),
          sources: [STATUTE],
        }),
      ).toEqual({ status: "stale", build: second });
    }
    expect(built(await call(threadId)).sources).toEqual([]);
  });

  test("a change to a build that is gone does not start a new one", async () => {
    const threadId = createSafeId<"chatThread">();
    const { updatedAt } = built(await call(threadId, { country: "CZE" }));
    await testDb.delete(skillBuilds).where(eq(skillBuilds.threadId, threadId));
    expect(
      await call(threadId, { basedOn: updatedAt, country: "SVK" }),
    ).toEqual({ status: "stale", build: null, defaults: DEFAULTS });
    expect((await call(threadId)).build).toBeNull();
  });

  test("checks of one file leave the other files' checks and are answered as counts", async () => {
    const threadId = createSafeId<"chatThread">();
    const first = built(
      await call(threadId, {
        checks: [
          {
            path: "references/lhuty.md",
            citations: [
              { state: "checked", citation: "§ 57" },
              { state: "unverified", citation: "21 Cdo 1190/2024" },
            ],
          },
          {
            path: "references/odvolani.md",
            citations: [{ state: "checked", citation: "§ 201" }],
          },
        ],
      }),
    );
    const skillId = await insertTestSkill(testDb, turn(threadId).owner);
    await linkSavedSkillToBuild({
      ...turn(threadId),
      skillId,
      copyVersion: workingCopyVersion({ skillWrites: 1, draftWrites: 0 }),
    });
    const readSummary = async () =>
      (
        await testDb
          .select({
            at: agentSkills.citationsCheckedAt,
            basis: agentSkills.citationsCheckedHash,
          })
          .from(agentSkills)
          .where(eq(agentSkills.id, skillId))
      ).at(0);
    const summary = await readSummary();
    expect(summary?.at).toEqual(expect.any(Date));
    expect(summary?.basis).toBe("0".repeat(64));
    await testDb
      .update(agentSkills)
      .set({ contentHash: "a".repeat(64) })
      .where(eq(agentSkills.id, skillId));
    const second = built(
      await call(threadId, {
        basedOn: first.updatedAt,
        checks: [
          {
            path: "references/lhuty.md",
            citations: [
              {
                state: "corrected",
                citation: "§ 57 odst. 1",
                before: "§ 57",
                after: "§ 57 odst. 1",
              },
            ],
          },
        ],
      }),
    );
    expect(second.checks).toEqual([
      {
        path: "references/odvolani.md",
        checked: 1,
        corrected: 0,
        unverified: 0,
      },
      { path: "references/lhuty.md", checked: 0, corrected: 1, unverified: 0 },
    ]);
    expect(second.unverified).toEqual([]);
    expect(await readSummary()).toEqual(summary);
    const unchanged = built(
      await call(threadId, { basedOn: second.updatedAt, checks: [] }),
    );
    expect(await readSummary()).toEqual(summary);
    await call(threadId, {
      basedOn: unchanged.updatedAt,
      checks: [
        { path: "references/lhuty.md", citations: [] },
        { path: "references/odvolani.md", citations: [] },
      ],
    });
    expect(await readSummary()).toEqual({ at: null, basis: null });
  });

  test("a row that does not fit its kind is refused by name and writes nothing", async () => {
    const threadId = createSafeId<"chatThread">();
    const rejection = await rejectionOf(
      call(threadId, {
        country: "CZE",
        sources: [{ ...STATUTE, referenceType: "library_edition" }],
      }),
    );
    expect(ChatToolError.is(rejection)).toBe(true);
    expect(String(rejection)).toContain("sources.0.reference");
    expect((await call(threadId)).build).toBeNull();
  });

  test("another member's chat is refused", async () => {
    const threadId = createSafeId<"chatThread">();
    await call(threadId, { country: "CZE" });
    expect(
      ChatToolError.is(
        await rejectionOf(call(threadId, { country: "SVK" }, ids.userA2)),
      ),
    ).toBe(true);
    expect((await call(threadId, {}, ids.userA2)).build).toBeNull();
    expect(built(await call(threadId)).country).toBe("CZE");
  });
});

describe("a saved skill joins its chat's build", () => {
  const linkedSkill = async (threadId: SafeId<"chatThread">) =>
    (
      await testDb
        .select({ skillId: skillBuilds.skillId })
        .from(skillBuilds)
        .where(eq(skillBuilds.threadId, threadId))
    ).at(0)?.skillId;

  test("the first save names the skill and keeps the write base; a second skill does not replace it", async () => {
    const threadId = createSafeId<"chatThread">();
    const before = built(await call(threadId, { country: "CZE" }));
    const owner = { organizationId: ids.orgA, userId: ids.userA1 };
    const [first, second] = [
      await insertTestSkill(testDb, owner),
      await insertTestSkill(testDb, owner),
    ];
    await linkSavedSkillToBuild({ ...turn(threadId), skillId: first });
    await linkSavedSkillToBuild({ ...turn(threadId), skillId: second });
    expect(await linkedSkill(threadId)).toBe(first);
    expect(built(await call(threadId)).updatedAt).toBe(before.updatedAt);
    await testDb.delete(agentSkills).where(eq(agentSkills.id, second));
  });

  test("a build the page starts during the save still gets its skill", async () => {
    const threadId = createSafeId<"chatThread">();
    const owner = { organizationId: ids.orgA, userId: ids.userA1 };
    const skillId = await insertTestSkill(testDb, owner);
    // Storing the chat is audited between the read and the write.
    const recordAuditEvent: AuditRecorder = async (tx) => {
      await tx
        .insert(skillBuilds)
        .values({ ...owner, mode: "stella", threadId, country: "CZE" })
        .onConflictDoNothing();
    };
    await linkSavedSkillToBuild({
      ...turn(threadId),
      recordAuditEvent,
      skillId,
    });
    expect(await linkedSkill(threadId)).toBe(skillId);
    expect(built(await call(threadId)).country).toBe("CZE");
  });

  test("two chats that save one skill each keep their own build", async () => {
    const skillId = await insertTestSkill(testDb, {
      organizationId: ids.orgA,
      userId: ids.userA1,
    });
    const threads = [
      createSafeId<"chatThread">(),
      createSafeId<"chatThread">(),
    ];
    for (const threadId of threads) {
      await linkSavedSkillToBuild({ ...turn(threadId), skillId });
      expect(await linkedSkill(threadId)).toBe(skillId);
    }
  });

  test("a chat that recorded nothing gets an unchecked build for the skill", async () => {
    const threadId = createSafeId<"chatThread">();
    const skillId = await insertTestSkill(testDb, {
      organizationId: ids.orgA,
      userId: ids.userA1,
    });
    await linkSavedSkillToBuild({ ...turn(threadId), skillId });
    expect(await linkedSkill(threadId)).toBe(skillId);
    expect(built(await call(threadId)).checks).toEqual([]);
  });
});
