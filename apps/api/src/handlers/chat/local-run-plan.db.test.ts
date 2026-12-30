import { panic, Result } from "better-result";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import "@/api/tests/setup-env";

import {
  CHAT_LOCAL_RUN_REFUSAL,
  type ChatLocalRunApprovalCeiling,
  type ChatLocalRunTarget,
} from "@stll/api-contract/chat-run-target";
import type { DesktopAIActionPolicy } from "@stll/api-contract/desktop-ai-actions";
import {
  DESKTOP_RUNNER_APPROVAL_MODES,
  DESKTOP_RUNNER_FEATURE_ID,
  type DesktopRunnerApprovalMode,
  type DesktopRunnerHarnessReport,
} from "@stll/api-contract/desktop-runner";
import {
  CHAT_TURN_ON_COMPUTER,
  type ComputerAIAvailability,
} from "@stll/api-contract/organization-ai-availability";

import type { SafeDb } from "@/api/db/safe-db";
import { organizationSettings } from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import { resolveChatLocalRun } from "@/api/handlers/chat/local-run-plan";
import {
  ORG_AI_CONFIG_STATUS,
  type OrgAIConfigStatus,
} from "@/api/lib/ai-config-loader-core";
import { actionPlaceDeps } from "@/api/lib/ai-execution/action-place-deps";
import { readComputerAvailability } from "@/api/lib/ai-execution/computer-availability";
import { updateDesktopAIActionPolicy } from "@/api/lib/ai-execution/desktop-ai-actions";
import { requireMemberAIAccess } from "@/api/lib/ai-execution/member-ai-access";
import { toSafeId } from "@/api/lib/branded-types";
import {
  readLocalRunApprovalCeiling,
  updateLocalRunApprovalCeiling,
} from "@/api/lib/chat/local-run-approval-ceiling";
import { readLocalRunSettings } from "@/api/lib/chat/local-run-settings";
import type { DesktopRunnerControl } from "@/api/lib/desktop-runner/control";
import { createLocalRunBell } from "@/api/lib/desktop-runner/doorbell";
import type { MemberRunner } from "@/api/lib/desktop-runner/store";
import { DatabaseError, HandlerError } from "@/api/lib/errors/tagged-errors";
import {
  createFeatureAccessSnapshot,
  decideFeatureAccess,
  type FeatureAccessSnapshot,
} from "@/api/lib/feature-access/policy";
import { FEATURE_REGISTRY } from "@/api/lib/feature-access/registry";
import { auditRecorderDouble } from "@/api/tests/helpers/audit-recorder-double";
import { unqueuedSteers } from "@/api/tests/helpers/steered-queue";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

const MODEL = "sonnet";

let testDb: TestDatabase;
let ids: TestIds;

// timeout: booting the full PGlite schema can exceed the default hook budget.
beforeAll(async () => {
  testDb = await getTestDb();
  ids = createTestIds();
  await setupRlsTestData(testDb, ids);
}, 60_000);

afterAll(releaseTestDb);

const safeDb = (): SafeDb =>
  asTestRaw<SafeDb>(createSafeDb(testDb, [], ids.orgA, ids.userA1));

/** An administrator saves the ceiling, as the settings endpoint does. */
const setCeiling = async (maxApprovals: ChatLocalRunApprovalCeiling) =>
  (
    await safeDb()(
      async (tx) =>
        await updateLocalRunApprovalCeiling(tx, {
          organizationId: ids.orgA,
          maxApprovals,
          recordAuditEvent: auditRecorderDouble(),
        }),
    )
  ).unwrap();

const setDesktopAIActions = async (policy: DesktopAIActionPolicy) =>
  (
    await safeDb()(
      async (tx) =>
        await updateDesktopAIActionPolicy(tx, {
          organizationId: ids.orgA,
          policy,
          recordAuditEvent: auditRecorderDouble(),
        }),
    )
  ).unwrap();

const snapshot = ({ agents = "on" }: { agents?: "on" | "off" } = {}) =>
  createFeatureAccessSnapshot({
    organizationId: ids.orgA,
    userId: ids.userA1,
    decisions: new Map([
      [
        DESKTOP_RUNNER_FEATURE_ID,
        decideFeatureAccess({
          registry: FEATURE_REGISTRY,
          featureId: DESKTOP_RUNNER_FEATURE_ID,
          organizationId: ids.orgA,
          userId: ids.userA1,
          membership: true,
          user: { email: "member@example.test", emailVerified: true },
          enrolments:
            agents === "on"
              ? [
                  {
                    featureId: DESKTOP_RUNNER_FEATURE_ID,
                    organizationId: ids.orgA,
                    userId: ids.userA1,
                  },
                ]
              : [],
          grants: {
            [DESKTOP_RUNNER_FEATURE_ID]: [
              { type: "organization", organizationId: ids.orgA },
            ],
          },
        }),
      ],
    ]),
  });

/** One send of a turn bound for the member's computer. */
const send = async (
  approvals: DesktopRunnerApprovalMode,
  {
    featureAccessSnapshot = snapshot(),
    resumesPausedRun = false,
  }: {
    featureAccessSnapshot?: FeatureAccessSnapshot;
    resumesPausedRun?: boolean;
  } = {},
) => {
  const runTarget: ChatLocalRunTarget = {
    kind: "local",
    harness: "claude-code",
    model: MODEL,
    approvals,
    reasoningEffort: null,
  };
  // The send picks no computer; its turn's run does once it is stored.
  const control = asTestRaw<DesktopRunnerControl>({});
  const resolved = await resolveChatLocalRun({
    runTarget,
    agentSandboxRequested: false,
    resumesPausedRun,
    featureAccessSnapshot,
    userId: ids.userA1,
    organizationId: ids.orgA,
    chatThreadId: toSafeId<"chatThread">(Bun.randomUUIDv7()),
    workspaceIds: [],
    readApprovalCeiling: async () =>
      await readLocalRunApprovalCeiling(safeDb(), ids.orgA),
    readLocalRunSettings: async () =>
      await readLocalRunSettings(safeDb(), ids.orgA),
    readBrowserSiteGrants: async () => await Promise.resolve(Result.ok([])),
    readAgentPermissions: async () => await Promise.resolve(Result.ok([])),
    auditNetworkRefusal: async () => {
      await Promise.resolve();
    },
    steeredQueue: unqueuedSteers,
    runtime: { control, runBell: createLocalRunBell() },
  });
  if (resolved.isOk()) {
    return resolved.value === undefined ? "cloud" : "accepted";
  }
  return HandlerError.is(resolved.error) ? resolved.error.code : "failed";
};

describe("a turn on the member's computer under the organization's ceiling", () => {
  test("every mode runs while the organization never lowered the ceiling", async () => {
    await testDb
      .delete(organizationSettings)
      .where(eq(organizationSettings.organizationId, ids.orgA));
    for (const mode of DESKTOP_RUNNER_APPROVAL_MODES) {
      expect(await send(mode)).toBe("accepted");
    }
  });

  test("a mode above the ceiling is refused with its own code, one at or below it runs", async () => {
    await setCeiling("auto");
    expect(await send("full_auto")).toBe(
      CHAT_LOCAL_RUN_REFUSAL.approvalsAboveLimit,
    );
    expect(await send("auto")).toBe("accepted");
    expect(await send("ask")).toBe("accepted");
    expect(await send("plan")).toBe("accepted");
  });

  test("a lowered ceiling holds the next turn, and a resume of a run on the computer is refused", async () => {
    await setCeiling("full_auto");
    expect(await send("full_auto")).toBe("accepted");
    await setCeiling("ask");
    expect(await send("full_auto")).toBe(
      CHAT_LOCAL_RUN_REFUSAL.approvalsAboveLimit,
    );
    expect(await send("auto")).toBe(CHAT_LOCAL_RUN_REFUSAL.approvalsAboveLimit);
    // A run on the computer is never resumed: its requests are answered
    // beside its running turn.
    expect(await send("full_auto", { resumesPausedRun: true })).toBe(
      CHAT_LOCAL_RUN_REFUSAL.conflictingRunMode,
    );
    // Raised again, the same mode runs on the next turn.
    await setCeiling("full_auto");
    expect(await send("full_auto")).toBe("accepted");
  });
});

describe("a turn on the member's computer under the organization's AI policy", () => {
  test("turning AI off members' computers refuses the next turn there, and turning it back on runs it", async () => {
    await setCeiling("full_auto");
    await setDesktopAIActions("preferred");
    expect(await send("ask")).toBe("accepted");
    await setDesktopAIActions("off");
    expect(await send("ask")).toBe(CHAT_LOCAL_RUN_REFUSAL.organizationOff);
    expect(await send("plan")).toBe(CHAT_LOCAL_RUN_REFUSAL.organizationOff);
    await setDesktopAIActions("preferred");
    expect(await send("ask")).toBe("accepted");
  });
});

/** One of the member's computers, as its last report left it. */
const computerWith = (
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

const READY_REPORT: DesktopRunnerHarnessReport = {
  id: "claude-code",
  state: "ready",
  version: "1.0.0",
  capabilities: ["completion"],
  approvalModes: ["ask"],
  models: [{ id: MODEL, label: "Sonnet", reasoningEfforts: [] }],
};

type ComputerScenario = {
  status: ComputerAIAvailability["status"];
  agents?: "on" | "off";
  policy?: DesktopAIActionPolicy;
  orgAIConfigStatus?: OrgAIConfigStatus;
  runners?: Result<MemberRunner[], DatabaseError>;
};

/** What puts the member's computer in each state the availability names. */
const COMPUTER_SCENARIOS = {
  ready: { status: "ready" },
  needs_login: {
    status: "needs_login",
    runners: Result.ok([
      computerWith({
        id: "claude-code",
        state: "needs_login",
        version: "1.0.0",
      }),
    ]),
  },
  limited: {
    status: "limited",
    runners: Result.ok([
      computerWith({
        id: "claude-code",
        state: "limit_until",
        version: "1.0.0",
        resetsAt: "2099-01-01T00:00:00.000Z",
      }),
    ]),
  },
  harness_unavailable: {
    status: "harness_unavailable",
    runners: Result.ok([computerWith({ ...READY_REPORT, capabilities: [] })]),
  },
  offline: {
    status: "offline",
    runners: Result.ok([computerWith(READY_REPORT, false)]),
  },
  none: { status: "none", runners: Result.ok([]) },
  organization_off: { status: "organization_off", policy: "off" },
  feature_off: { status: "feature_off", agents: "off" },
  not_permitted: {
    status: "not_permitted",
    orgAIConfigStatus: ORG_AI_CONFIG_STATUS.memberAssignmentRequired,
  },
  unreadable: {
    status: "unreadable",
    runners: Result.err(new DatabaseError({ message: "unavailable" })),
  },
} satisfies {
  [TStatus in ComputerAIAvailability["status"]]: ComputerScenario & {
    status: TStatus;
  };
};

/** The scenario's availability, and that the server does what it says of a turn. */
const expectTurnAsPromised = async ({
  status,
  agents = "on",
  policy = "preferred",
  orgAIConfigStatus = ORG_AI_CONFIG_STATUS.ok,
  runners = Result.ok([computerWith(READY_REPORT)]),
}: ComputerScenario): Promise<void> => {
  await setCeiling("full_auto");
  await setDesktopAIActions(policy);
  const featureAccessSnapshot = snapshot({ agents });
  const available = await readComputerAvailability({
    safeDb: safeDb(),
    owner: { userId: ids.userA1, organizationId: ids.orgA },
    orgAIConfigStatus,
    requestFacts: { desktopAIActions: policy, featureAccessSnapshot },
    placeDeps: (db) => ({
      control: {
        readMemberRunners: async () => await Promise.resolve(runners),
      },
      readAccess: actionPlaceDeps(db).readAccess,
    }),
  });
  expect(available.status).toBe(status);

  // Every turn is held to the member's seat first (`decideChatTurnPlace`).
  const seat = await requireMemberAIAccess({
    orgAIConfigStatus,
    organizationId: ids.orgA,
    safeDb: safeDb(),
    userId: ids.userA1,
  });
  const taken =
    seat.isOk() &&
    (await send("ask", { featureAccessSnapshot })) === "accepted";
  switch (CHAT_TURN_ON_COMPUTER[status]) {
    case "taken":
      expect(taken).toBe(true);
      return;
    case "refused":
      expect(taken).toBe(false);
      return;
    case "unknown":
      // The read failed; it says nothing about a turn.
      return;
    default:
      CHAT_TURN_ON_COMPUTER[status] satisfies never;
      panic("Unknown fate of a chat turn");
  }
};

describe("what the availability of the member's computer says of a chat turn", () => {
  for (const scenario of Object.values(COMPUTER_SCENARIOS)) {
    test(`a turn there while it is ${scenario.status}: ${CHAT_TURN_ON_COMPUTER[scenario.status]}`, async () => {
      await expectTurnAsPromised(scenario);
    });
  }
});
