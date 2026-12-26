import { afterAll, beforeAll, beforeEach, expect, mock, test } from "bun:test";
import { eq } from "drizzle-orm";

import {
  API_VERSION_CONFLICT_ERROR_CODE,
  RESOURCE_TYPE,
} from "@stll/api-contract";
import { DESKTOP_RUNNER_FEATURE_ID } from "@stll/api-contract/desktop-runner";

import { user } from "@/api/db/auth-schema";
import {
  agentSkillLawMemberSettings,
  featureEnrolments,
  organizationSettings,
} from "@/api/db/schema";
import { createScopedDb } from "@/api/db/scoped";
import { createReadAIAvailability } from "@/api/handlers/organization-settings/ai-availability/get";
import updateLawSuggestions from "@/api/handlers/organization-settings/law-suggestions/update";
import getMyLawSuggestions from "@/api/handlers/organization-settings/my-law-suggestions/get";
import stopMyLawSuggestions from "@/api/handlers/organization-settings/my-law-suggestions/stop/create";
import updateMyLawSuggestions from "@/api/handlers/organization-settings/my-law-suggestions/update";
import {
  endOrganizationLawRuns,
  readLawComputer,
  readLawRun,
} from "@/api/lib/agent-skills/law-member-computers";
import { createSafeId, type SafeId, toSafeId } from "@/api/lib/branded-types";
import type { SchedulerDb } from "@/api/lib/scheduler/types";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";
import { toSafeDbMock } from "@/api/tests/scoped-db-mock";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

let testDb: TestDatabase;
let ids: TestIds;
const audit = mock(async (_tx: unknown, _event: unknown) => {});

// timeout: PGlite database bootstrap and tenant fixture seeding
beforeAll(
  async () => {
    const fixture = await getRlsFixture();
    testDb = fixture.testDb;
    ids = fixture.ids;
  },
  { timeout: 30_000 },
);

afterAll(async () => {
  await releaseRlsFixture();
});

beforeEach(async () => {
  audit.mockClear();
  await testDb
    .delete(agentSkillLawMemberSettings)
    .where(eq(agentSkillLawMemberSettings.organizationId, ids.orgA));
});

const contextOf = (userId: SafeId<"user">) => {
  const scopedDb = driverScopedDb(createScopedDb(testDb, [], ids.orgA, userId));
  return {
    audit,
    scopedDb,
    safeDb: toSafeDbMock(scopedDb),
    session: { activeOrganizationId: ids.orgA },
    user: { id: userId },
  };
};

type UpdateContext = Parameters<typeof updateMyLawSuggestions.handler>[0];

const answer = async (userId: SafeId<"user">, body: UpdateContext["body"]) =>
  await updateMyLawSuggestions.handler(
    createTestHandlerContext<UpdateContext>({ ...contextOf(userId), body }),
  );

const read = async (userId: SafeId<"user">) =>
  await getMyLawSuggestions.handler(
    createTestHandlerContext<Parameters<typeof getMyLawSuggestions.handler>[0]>(
      contextOf(userId),
    ),
  );

const stop = async (userId: SafeId<"user">) =>
  await stopMyLawSuggestions.handler(
    createTestHandlerContext<
      Parameters<typeof stopMyLawSuggestions.handler>[0]
    >(contextOf(userId)),
  );

const CONFLICT = {
  code: 409,
  response: { code: API_VERSION_CONFLICT_ERROR_CODE },
};

test("nobody is agreed until they say so, and a member reads their own answer alone", async () => {
  expect(await read(ids.userA1)).toEqual({
    organization: "off",
    agentsOnComputer: "off",
    answer: "never_asked",
    pausedUntil: null,
    running: "idle",
    revision: null,
  });
  expect(
    await answer(ids.userA1, { answer: "agreed", revision: null }),
  ).toMatchObject({ answer: "agreed" });
  expect(await read(ids.userA1)).toMatchObject({ answer: "agreed" });
  expect(await read(ids.userA2)).toMatchObject({ answer: "never_asked" });
  expect(
    await contextOf(ids.userA2).scopedDb(
      async (tx) =>
        await readLawComputer(
          tx,
          { organizationId: ids.orgA, userId: ids.userA1 },
          new Date("2026-01-01T00:00:00Z"),
        ),
    ),
  ).toMatchObject({ answer: "never_asked" });
});

/** The organization's switch, as an administrator left it. */
const turn = async (lawSuggestionsEnabledAt: Date | null) => {
  await testDb
    .insert(organizationSettings)
    .values({
      id: toSafeId<"organizationSettings">(Bun.randomUUIDv7()),
      organizationId: ids.orgA,
      lawSuggestionsEnabledAt,
    })
    .onConflictDoUpdate({
      target: organizationSettings.organizationId,
      set: { lawSuggestionsEnabledAt },
    });
};

test("turning suggestions off ends the runs, unless they are on again by then", async () => {
  await answer(ids.userA1, { answer: "agreed", revision: null });
  const runId = Bun.randomUUIDv7();
  await testDb
    .update(agentSkillLawMemberSettings)
    .set({
      runningRunId: runId,
      runningUntil: new Date("2098-01-01T00:00:00Z"),
    })
    .where(eq(agentSkillLawMemberSettings.userId, ids.userA1));
  const ownerDb = asTestRaw<SchedulerDb>(testDb);
  try {
    await turn(new Date("2026-01-01T00:00:00Z"));
    expect(await endOrganizationLawRuns(ownerDb, ids.orgA)).toEqual([]);
    expect(await read(ids.userA1)).toMatchObject({ running: "running" });
    await turn(null);
    expect(await endOrganizationLawRuns(ownerDb, ids.orgA)).toEqual([
      { member: { organizationId: ids.orgA, userId: ids.userA1 }, runId },
    ]);
    expect(await read(ids.userA1)).toMatchObject({ running: "idle" });
  } finally {
    await turn(null);
  }
});

const readAvailability = createReadAIAvailability(
  async () => await Promise.resolve({ status: "ready" }),
);

test("AI availability says a running suggestion to its own member only, until its time is over", async () => {
  const runOf = async (userId: SafeId<"user">) => {
    const availability = await readAvailability.handler(
      createTestHandlerContext<Parameters<typeof readAvailability.handler>[0]>({
        ...contextOf(userId),
        lawSuggestions: "on",
      }),
    );
    return "lawSuggestionRun" in availability
      ? availability.lawSuggestionRun
      : undefined;
  };
  const runUntil = async (runningUntil: Date) => {
    await testDb
      .update(agentSkillLawMemberSettings)
      .set({ runningRunId: Bun.randomUUIDv7(), runningUntil })
      .where(eq(agentSkillLawMemberSettings.userId, ids.userA1));
  };
  expect(await runOf(ids.userA1)).toBe("idle");
  await answer(ids.userA1, { answer: "agreed", revision: null });
  expect(await runOf(ids.userA1)).toBe("idle");
  await runUntil(new Date("2098-01-01T00:00:00Z"));
  expect(await runOf(ids.userA1)).toBe("running");
  expect(await runOf(ids.userA2)).toBe("idle");
  expect(
    await contextOf(ids.userA2).scopedDb(
      async (tx) =>
        await readLawRun(
          tx,
          { organizationId: ids.orgA, userId: ids.userA1 },
          new Date("2026-01-01T00:00:00Z"),
        ),
    ),
  ).toBe("idle");
  // The process that wrote it is gone and never said that it ended.
  await runUntil(new Date("2026-01-01T00:00:00Z"));
  expect(await runOf(ids.userA1)).toBe("idle");
});

test("every member reads the organization's switch, before and after their own answer", async () => {
  try {
    await turn(new Date("2026-01-01T00:00:00Z"));
    expect(await read(ids.userA1)).toMatchObject({
      answer: "never_asked",
      organization: "on",
    });
    expect(
      await answer(ids.userA1, { answer: "agreed", revision: null }),
    ).toMatchObject({ answer: "agreed", organization: "on" });
    expect(await read(ids.userA2)).toMatchObject({ organization: "on" });
    await turn(null);
    expect(await read(ids.userA1)).toMatchObject({
      answer: "agreed",
      organization: "off",
    });
    expect(await stop(ids.userA1)).toMatchObject({ organization: "off" });
    expect(updateLawSuggestions.config.realtime).toEqual({
      scope: "organization",
      resourceTypes: RESOURCE_TYPE.ORGANIZATION,
    });
  } finally {
    await turn(null);
  }
});

test("a screen that did not see the member decline cannot agree again for them", async () => {
  const agreed = await answer(ids.userA1, { answer: "agreed", revision: null });
  expect(await answer(ids.userA1, { answer: "declined" })).toMatchObject({
    answer: "declined",
  });
  const seen = "revision" in agreed ? agreed.revision : null;
  expect(seen).toBeString();
  for (const revision of [seen, null]) {
    // db-await-in-loop: two attempts against the same stored answer
    expect(
      await answer(ids.userA1, { answer: "agreed", revision }),
    ).toMatchObject(CONFLICT);
  }
  expect(await read(ids.userA1)).toMatchObject({ answer: "declined" });
});

test("a stop lasts until the next day, needs an agreement, and ends the run", async () => {
  expect(await stop(ids.userA1)).toMatchObject(CONFLICT);
  await answer(ids.userA1, { answer: "agreed", revision: null });
  await testDb
    .update(agentSkillLawMemberSettings)
    .set({
      runningRunId: Bun.randomUUIDv7(),
      runningUntil: new Date("2098-01-01T00:00:00Z"),
    })
    .where(eq(agentSkillLawMemberSettings.userId, ids.userA1));
  expect(await read(ids.userA1)).toMatchObject({ running: "running" });
  expect(await stop(ids.userA1)).toMatchObject({
    answer: "agreed",
    running: "idle",
    pausedUntil: expect.stringMatching(/T00:00:00\.000Z$/u),
  });
  await answer(ids.userA1, { answer: "declined" });
  expect(await stop(ids.userA1)).toMatchObject(CONFLICT);
  expect(audit.mock.calls.map(([, event]) => event)).toEqual(
    ["agreed", "stopped_for_today", "declined"].map((change): unknown =>
      expect.objectContaining({
        resourceId: ids.userA1,
        metadata: { settings: "law-suggestions-on-own-computer", change },
      }),
    ),
  );
});

test("the answer says whether the member's computer takes AI actions, by their own setting and the organization's", async () => {
  const agents = {
    organizationId: ids.orgA,
    userId: ids.userA1,
    featureId: DESKTOP_RUNNER_FEATURE_ID,
  };
  const verifyEmail = async (emailVerified: boolean) => {
    await testDb
      .update(user)
      .set({ emailVerified })
      .where(eq(user.id, ids.userA1));
  };
  const allow = async (desktopAIActions: "off" | "preferred") => {
    await testDb
      .update(organizationSettings)
      .set({ desktopAIActions })
      .where(eq(organizationSettings.organizationId, ids.orgA));
  };
  await testDb
    .insert(organizationSettings)
    .values({
      id: createSafeId<"organizationSettings">(),
      organizationId: ids.orgA,
    })
    .onConflictDoNothing();
  await verifyEmail(true);
  try {
    expect(await read(ids.userA1)).toMatchObject({ agentsOnComputer: "off" });
    await testDb.insert(featureEnrolments).values(agents);
    expect(await read(ids.userA1)).toMatchObject({ agentsOnComputer: "on" });
    expect(await read(ids.userA2)).toMatchObject({ agentsOnComputer: "off" });
    expect(
      await answer(ids.userA1, { answer: "agreed", revision: null }),
    ).toMatchObject({ agentsOnComputer: "on" });
    await allow("off");
    // Nothing the member can turn on themselves.
    for (const userId of [ids.userA1, ids.userA2]) {
      // db-await-in-loop: two members of one fixture
      expect(await read(userId)).toMatchObject({
        agentsOnComputer: "organization_off",
      });
    }
    expect(await stop(ids.userA1)).toMatchObject({
      agentsOnComputer: "organization_off",
    });
    expect(await answer(ids.userA1, { answer: "declined" })).toMatchObject({
      agentsOnComputer: "organization_off",
    });
  } finally {
    await allow("preferred");
    await verifyEmail(false);
    await testDb
      .delete(featureEnrolments)
      .where(eq(featureEnrolments.userId, ids.userA1));
  }
});
