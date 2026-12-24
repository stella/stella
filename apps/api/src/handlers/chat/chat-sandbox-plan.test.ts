import { Result } from "better-result";
import { expect, expectTypeOf, test } from "bun:test";

import type { DesktopRunnerApprovalMode } from "@stll/api-contract/desktop-runner";
import { createTestState } from "@stll/test-state";

import { env } from "@/api/env";
import { resolveChatSandboxPlan } from "@/api/handlers/chat/chat-sandbox-plan";
import { toSafeId } from "@/api/lib/branded-types";
import { MANAGED_PROVIDER_UNAVAILABLE_CODE } from "@/api/lib/chat/provider-data-policy";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

const testState = createTestState({ file: import.meta.path, config: env });

test.each(["eu", "us"] as const)(
  "reports unavailable managed sandbox requests for %s",
  async (managedAIResidency) => {
    testState.setConfig("AGENT_SANDBOX_RUNS_ENABLED", true);

    const request = await Result.tryPromise({
      try: async () =>
        await resolveChatSandboxPlan({
          approvals: "ask",
          dataClass: "customer",
          managedAIResidency,
          userId: toSafeId<"user">("user_request_policy"),
          organizationId: toSafeId<"organization">("org_request_policy"),
          runId: "run-request-policy",
          workspaceIds: [],
        }),
      catch: (error) => error,
    });
    expect(Result.isError(request)).toBe(true);
    if (Result.isError(request)) {
      expect(request.error).toBeInstanceOf(HandlerError);
      expect(request.error).toMatchObject({
        status: 503,
        code: MANAGED_PROVIDER_UNAVAILABLE_CODE,
      });
    }
  },
);

test("a sandbox run states its level, and none runs at Plan", () => {
  type SandboxLevel = Parameters<typeof resolveChatSandboxPlan>[0]["approvals"];
  expectTypeOf<
    Exclude<DesktopRunnerApprovalMode, SandboxLevel>
  >().toEqualTypeOf<"plan">();
});
