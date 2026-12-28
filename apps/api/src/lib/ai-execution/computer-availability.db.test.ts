import { Result } from "better-result";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import "@/api/tests/setup-env";

import type { DesktopAIActionPolicy } from "@stll/api-contract/desktop-ai-actions";
import {
  DESKTOP_RUNNER_FEATURE_ID,
  type DesktopRunnerHarnessReport,
} from "@stll/api-contract/desktop-runner";

import { user } from "@/api/db/auth-schema";
import type { SafeDb } from "@/api/db/safe-db";
import { featureEnrolments } from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import { loadOrgSettingsForAuth } from "@/api/lib/ai-config-loader";
import {
  ORG_AI_CONFIG_STATUS,
  type OrgAIConfigStatus,
} from "@/api/lib/ai-config-loader-core";
import { actionPlaceDeps } from "@/api/lib/ai-execution/action-place-deps";
import {
  readComputerAvailability,
  reportedAvailability,
} from "@/api/lib/ai-execution/computer-availability";
import {
  type RequestComputerFacts,
  updateDesktopAIActionPolicy,
} from "@/api/lib/ai-execution/desktop-ai-actions";
import { resolveFeatureAccessSnapshot } from "@/api/lib/auth/feature-access/context";
import type { SafeId } from "@/api/lib/branded-types";
import type { MemberRunner } from "@/api/lib/desktop-runner/store";
import { DatabaseError } from "@/api/lib/errors/tagged-errors";
import { auditRecorderDouble } from "@/api/tests/helpers/audit-recorder-double";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

const RESETS_AT = "2099-01-01T00:00:00.000Z";

const READY: DesktopRunnerHarnessReport = {
  id: "claude-code",
  state: "ready",
  version: "1.0.0",
  capabilities: ["completion"],
  approvalModes: ["ask"],
  models: [{ id: "small", label: "Small", reasoningEfforts: [] }],
};

const computer = (
  report: DesktopRunnerHarnessReport,
  connected = true,
): MemberRunner => ({
  desktopId: "desktop-1",
  appVersion: "1.0.0",
  connected,
  lastSeenAt: new Date(0),
  harnesses: [report],
  linkedFolders: [],
  approvedFolderIds: [],
});

describe("what the member's computers report", () => {
  test.each([
    [[computer(READY)], { status: "ready" }],
    [[computer(READY, false)], { status: "offline" }],
    [[], { status: "none" }],
    [
      [
        computer({
          id: "claude-code",
          state: "needs_login",
          version: "1.0.0",
        }),
      ],
      { status: "needs_login" },
    ],
    [
      [
        computer({
          id: "claude-code",
          state: "limit_until",
          version: "1.0.0",
          resetsAt: RESETS_AT,
        }),
      ],
      { status: "limited", resetsAt: RESETS_AT },
    ],
    // Connected, with an agent that takes no completions.
    [
      [computer({ ...READY, capabilities: [] })],
      { status: "harness_unavailable" },
    ],
  ] as const)("%j is %j", (runners, expected) => {
    expect(reportedAvailability(runners)).toEqual(expected);
  });
});

describe("whether the member's computers may be used at all", () => {
  let testDb: TestDatabase;
  let ids: TestIds;

  // timeout: booting the full PGlite schema can exceed the default hook budget.
  beforeAll(async () => {
    testDb = await getTestDb();
    ids = createTestIds();
    await setupRlsTestData(testDb, ids);
    // Beta features are decided only for a member with a verified address.
    await testDb
      .update(user)
      .set({ emailVerified: true })
      .where(eq(user.id, ids.userA1));
  }, 60_000);

  afterAll(releaseTestDb);

  const memberDb = (): SafeDb =>
    asTestRaw<SafeDb>(createSafeDb(testDb, [], ids.orgA, ids.userA1));

  const turnAgentsOn = async () => {
    await testDb
      .insert(featureEnrolments)
      .values({
        organizationId: ids.orgA,
        userId: ids.userA1,
        featureId: DESKTOP_RUNNER_FEATURE_ID,
      })
      .onConflictDoNothing();
  };

  const setPolicy = async (policy: DesktopAIActionPolicy) => {
    (
      await memberDb()(
        async (tx) =>
          await updateDesktopAIActionPolicy(tx, {
            organizationId: ids.orgA,
            policy,
            recordAuditEvent: auditRecorderDouble(),
          }),
      )
    ).unwrap();
  };

  /** What a request of this member has read before its handler runs. */
  const requestFacts = async (
    userId: SafeId<"user">,
  ): Promise<RequestComputerFacts> => {
    const [settings, featureAccessSnapshot] = await Promise.all([
      loadOrgSettingsForAuth(testDb, { organizationId: ids.orgA, userId }),
      resolveFeatureAccessSnapshot({
        tx: testDb,
        organizationId: ids.orgA,
        userId,
      }),
    ]);
    return {
      desktopAIActions: settings.desktopAIActions,
      featureAccessSnapshot,
    };
  };

  /** The answer, with how many times it went to the database for it. */
  const read = async ({
    facts,
    orgAIConfigStatus = ORG_AI_CONFIG_STATUS.ok,
    runners = Result.ok([computer(READY)]),
    userId = ids.userA1,
  }: {
    facts?: RequestComputerFacts;
    orgAIConfigStatus?: OrgAIConfigStatus;
    userId?: SafeId<"user">;
    runners?: Result<MemberRunner[], DatabaseError>;
  } = {}) => {
    let reads = 0;
    const base = memberDb();
    const counting: SafeDb = async (run, options) => {
      reads += 1;
      return await base(run, options);
    };
    const answer = await readComputerAvailability({
      safeDb: counting,
      owner: { userId, organizationId: ids.orgA },
      orgAIConfigStatus,
      requestFacts: facts ?? (await requestFacts(userId)),
      placeDeps: (safeDb) => ({
        control: {
          readMemberRunners: async () => {
            reads += 1;
            return await Promise.resolve(runners);
          },
        },
        readAccess: actionPlaceDeps(safeDb).readAccess,
      }),
    });
    return { answer, reads };
  };

  test("reads nothing until the member's computers may be used, then only their rows", async () => {
    expect(await read()).toEqual({
      answer: { status: "feature_off" },
      reads: 0,
    });
    await turnAgentsOn();
    expect(await read()).toEqual({ answer: { status: "ready" }, reads: 1 });
    await setPolicy("off");
    expect(await read()).toEqual({
      answer: { status: "organization_off" },
      reads: 0,
    });
    await setPolicy("preferred");
    expect(
      await read({
        orgAIConfigStatus: ORG_AI_CONFIG_STATUS.memberAssignmentRequired,
      }),
    ).toEqual({ answer: { status: "not_permitted" }, reads: 0 });
  });

  test("a request that does not know the switches has them read", async () => {
    await turnAgentsOn();
    const known = await requestFacts(ids.userA1);
    for (const facts of [
      { ...known, desktopAIActions: null },
      { desktopAIActions: known.desktopAIActions },
      // Another member's decisions say nothing about this one.
      await requestFacts(ids.userA2),
    ]) {
      expect(await read({ facts })).toEqual({
        answer: { status: "ready" },
        reads: 2,
      });
    }
  });

  test("settings that cannot be read leave the member's seat to decide", async () => {
    await turnAgentsOn();
    const unreadable = {
      facts: { ...(await requestFacts(ids.userA1)), desktopAIActions: null },
      orgAIConfigStatus: ORG_AI_CONFIG_STATUS.unreadable,
    };
    expect(await read(unreadable)).toEqual({
      answer: { status: "ready" },
      reads: 3,
    });
    expect(await read({ ...unreadable, userId: ids.userB1 })).toEqual({
      answer: { status: "not_permitted" },
      reads: 1,
    });
  });

  test("an organization that may use only its own key still has its members' computers", async () => {
    await turnAgentsOn();
    expect(
      (await read({ orgAIConfigStatus: ORG_AI_CONFIG_STATUS.ownKeyRequired }))
        .answer,
    ).toEqual({ status: "ready" });
  });

  test("the organization's switch wins over a ready computer", async () => {
    await turnAgentsOn();
    await setPolicy("off");
    expect((await read()).answer).toEqual({ status: "organization_off" });
    await setPolicy("preferred");
    expect((await read()).answer).toEqual({ status: "ready" });
  });

  test("a failed read is told apart from having no computer", async () => {
    await turnAgentsOn();
    expect(
      (
        await read({
          runners: Result.err(new DatabaseError({ message: "unavailable" })),
        })
      ).answer,
    ).toEqual({ status: "unreadable" });
  });
});
