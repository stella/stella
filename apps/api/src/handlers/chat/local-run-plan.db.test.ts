import { Result } from "better-result";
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
} from "@stll/api-contract/desktop-runner";

import type { SafeDb } from "@/api/db/safe-db";
import { organizationSettings } from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import { resolveChatLocalRun } from "@/api/handlers/chat/local-run-plan";
import {
  readDesktopAIActionPolicy,
  updateDesktopAIActionPolicy,
} from "@/api/lib/ai-execution/desktop-ai-actions";
import { toSafeId } from "@/api/lib/branded-types";
import {
  readLocalRunApprovalCeiling,
  updateLocalRunApprovalCeiling,
} from "@/api/lib/chat/local-run-approval-ceiling";
import { readLocalRunNetworkPolicy } from "@/api/lib/chat/local-run-network-policy";
import type { DesktopRunnerControl } from "@/api/lib/desktop-runner/control";
import { createLocalRunBell } from "@/api/lib/desktop-runner/doorbell";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import {
  createFeatureAccessSnapshot,
  decideFeatureAccess,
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

const snapshot = () =>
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
          enrolments: [
            {
              featureId: DESKTOP_RUNNER_FEATURE_ID,
              organizationId: ids.orgA,
              userId: ids.userA1,
            },
          ],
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
  { resumesPausedRun = false }: { resumesPausedRun?: boolean } = {},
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
    featureAccessSnapshot: snapshot(),
    userId: ids.userA1,
    organizationId: ids.orgA,
    chatThreadId: toSafeId<"chatThread">(Bun.randomUUIDv7()),
    workspaceIds: [],
    readApprovalCeiling: async () =>
      await readLocalRunApprovalCeiling(safeDb(), ids.orgA),
    readDesktopAIActionPolicy: async () =>
      await readDesktopAIActionPolicy(safeDb(), ids.orgA),
    readBrowserSiteGrants: async () => await Promise.resolve(Result.ok([])),
    readNetworkPolicy: async () =>
      await readLocalRunNetworkPolicy(safeDb(), ids.orgA),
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
