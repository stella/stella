import { spyOn } from "bun:test";
import { eq } from "drizzle-orm";

import { AI_FAILURE_CODES } from "@stll/api-contract/ai-errors";
import { DESKTOP_RUNNER_FEATURE_ID } from "@stll/api-contract/desktop-runner";
import { createTestClock } from "@stll/test-kit";
import { withTestConfig } from "@stll/test-state";

import { user as authUser } from "@/api/db/auth-schema";
import type { SafeDb } from "@/api/db/safe-db";
import { featureEnrolments } from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import { env } from "@/api/env";
import { ORG_AI_CONFIG_STATUS } from "@/api/lib/ai-config-loader-core";
import { createLocalRunBell } from "@/api/lib/desktop-runner/doorbell";
import * as runnerRuntime from "@/api/lib/desktop-runner/runtime";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import type { ActionKind } from "@/api/lib/rate-limit/action-kinds";
import { admitFixtureModelDispatch } from "@/api/lib/rate-limit/model-dispatch-admission";
import { MANAGED_MODEL_TIER } from "@/api/lib/usage/managed-model-tier";
import {
  connectCompletionComputer,
  createComputerBell,
  createComputerControl,
  serveCompletions,
} from "@/api/tests/helpers/completion-computer";
import { NO_AUDIT, NO_DB } from "@/api/tests/helpers/handler-context";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { installWatchedCloudModels } from "@/api/tests/helpers/watched-cloud-models";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

/** The answer to a member without a cloud model and without a computer. */
export const NO_COMPUTER_REFUSAL = {
  code: 409,
  response: {
    code: AI_FAILURE_CODES.local_runner_no_computer,
    message:
      "None of your computers is connected. Open stella desktop on your " +
      "computer, check that Agents on your computer is on in Settings, then " +
      "try again.",
  },
};

/** Where an answer of the stand-in computer says it ran. */
export const RAN_ON_COMPUTER = { target: "desktop", harness: "claude-code" };

type ComputerActionOptions = {
  fixture: { ids: TestIds; testDb: TestDatabase };
  actionKind: ActionKind;
  /** What the harness on the member's computer answers. */
  answer: string;
};

/**
 * An AI action of a member whose organization has no usable cloud model: the
 * running service's own completion owner, over the fixture's runner store. The
 * member's computer connects with `openDesktop`, the way out of the refusal.
 */
export const withComputerAction = async (
  { fixture: { ids, testDb }, actionKind, answer }: ComputerActionOptions,
  run: (action: {
    context: ReturnType<typeof actionContext>;
    openDesktop: () => Promise<void>;
    /** The requests the computer was handed, as its wire messages hold them. */
    asked: () => string[];
    /** The cloud models a request reached. */
    cloudCalls: readonly string[];
  }) => Promise<void>,
) =>
  await withTestConfig(env, async (testState) => {
    const member = { organizationId: ids.orgA, userId: ids.userA1 };
    // Agents on your computer is on, which only a verified member can turn on.
    await testDb
      .update(authUser)
      .set({ emailVerified: true })
      .where(eq(authUser.id, ids.userA1));
    await testDb
      .insert(featureEnrolments)
      .values({ ...member, featureId: DESKTOP_RUNNER_FEATURE_ID })
      .onConflictDoNothing();
    const store = { db: testDb, now: createTestClock().now };
    const bell = createComputerBell();
    const runBell = createLocalRunBell();
    const computers: ReturnType<typeof serveCompletions>[] = [];
    const cloud = installWatchedCloudModels(testState);
    const runtime = spyOn(
      runnerRuntime,
      "getDesktopRunnerControl",
    ).mockReturnValue({
      control: createComputerControl(store, bell),
      runBell,
    });
    try {
      await run({
        context: actionContext({ actionKind, ids, testDb }),
        openDesktop: async () => {
          const binding = await connectCompletionComputer(store, member);
          computers.push(
            serveCompletions(store, {
              binding,
              behaviours: { type: "answer", text: answer },
              runBell,
              bell,
            }),
          );
        },
        asked: () =>
          computers
            .flatMap(({ received }) => received)
            .map((message) => JSON.stringify(message)),
        cloudCalls: cloud.called,
      });
    } finally {
      await Promise.all(computers.map(async ({ stop }) => await stop()));
      runtime.mockRestore();
      cloud.restore();
    }
  });

/** The member's request, from an organization that needs a key of its own. */
const actionContext = ({
  actionKind,
  ids,
  testDb,
}: {
  actionKind: ActionKind;
  ids: TestIds;
  testDb: TestDatabase;
}) => ({
  audit: NO_AUDIT,
  memberRole: sessionMemberRole("owner"),
  modelAdmission: admitFixtureModelDispatch({
    userId: ids.userA1,
    organizationId: ids.orgA,
    actionKind,
    modelTier: MANAGED_MODEL_TIER.standard,
  }),
  orgAIConfigStatus: ORG_AI_CONFIG_STATUS.ownKeyRequired,
  safeDb: asTestRaw<SafeDb>(
    createSafeDb(testDb, [ids.wsA1], ids.orgA, ids.userA1),
  ),
  scopedDb: NO_DB,
  session: { activeOrganizationId: ids.orgA },
  user: { id: ids.userA1 },
  workspaceId: ids.wsA1,
});
