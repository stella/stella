import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";

import { BYOK_DEFAULT_MODELS } from "@stll/ai-catalog";
import { createTestState } from "@stll/test-state";

import { safeDbFromScoped } from "@/api/db/safe-db";
import type { flowDefinitions } from "@/api/db/schema";
import { env } from "@/api/env";
import startFlowRunHandler from "@/api/handlers/flows/runs/start";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import { createHttpApp } from "@/api/http/app";
import { routes } from "@/api/http/route";
import type { RouteDefinition } from "@/api/http/route";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { ActionAdmissionError } from "@/api/lib/errors/action-admission-error";
import * as handlerErrorResolution from "@/api/lib/errors/handler-error-resolution";
import { errorBoundary } from "@/api/lib/observability/request-lifecycle";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import * as queuedActionAdmission from "@/api/lib/rate-limit/queued-action-admission";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { createTestOrgAISettingsGetter } from "@/api/tests/helpers/handler-context";
import { serveForTest } from "@/api/tests/helpers/test-server";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { transactionDouble } from "@/api/tests/helpers/test-transaction";

const testState = createTestState({ file: import.meta.path, config: env });

// Spies created in a test stay attached if it fails before restoring them.
afterEach(() => {
  mock.restore();
});

describe("manual flow start admission response", () => {
  test.each([
    "busy",
    "period_exhausted",
    "not_enabled",
    "store_unavailable",
    "configuration_unavailable",
  ] as const)(
    "%s reaches shared resolution and returns its HTTP refusal without inserting or auditing",
    async (reason) => {
      const organizationId = mintAuthProviderId<"organization">();
      const userId = mintAuthProviderId<"user">();
      const workspaceId = createSafeId<"workspace">();
      const definitionId = createSafeId<"flowDefinition">();
      const definition = {
        id: definitionId,
        name: "Review document",
        enabled: true,
        createdByUserId: userId,
        steps: [
          {
            kind: "review-gate",
            name: "Review",
            instructions: "Review the document.",
          },
        ],
      } satisfies Pick<
        typeof flowDefinitions.$inferSelect,
        "id" | "name" | "enabled" | "createdByUserId" | "steps"
      >;
      let inserted = false;
      let audited = false;
      const safeDb = safeDbFromScoped(
        async (run) =>
          await run(
            transactionDouble({
              query: { flowDefinitions: { findFirst: async () => definition } },
              insert: () => ({
                values: async () => {
                  inserted = true;
                },
              }),
            }),
          ),
      );
      const recordAuditEvent: AuditRecorder = async () => {
        audited = true;
      };
      const model = {
        provider: "openai",
        modelId: BYOK_DEFAULT_MODELS.openai.chat.modelId,
      } as const;
      const refusal = new ActionAdmissionError({
        reason:
          reason === "configuration_unavailable"
            ? "configuration_incomplete"
            : reason,
        message: "Private admission detail",
      });
      const contactUrl = "https://example.test/contact";
      const expected = handlerErrorResolution.resolveHandlerError(
        refusal,
        contactUrl,
      );
      expect(expected).not.toBeNull();
      if (expected === null) {
        throw new TypeError(
          "Shared resolver must recognize an admission refusal",
        );
      }
      const kickoff =
        reason === "configuration_unavailable"
          ? null
          : spyOn(queuedActionAdmission, "runQueuedKickoff").mockRejectedValue(
              refusal,
            );
      const resolve = spyOn(handlerErrorResolution, "resolveHandlerError");
      const previousContactUrl = env.ACTION_LIMIT_CONTACT_URL;
      testState.setConfig("ACTION_LIMIT_CONTACT_URL", contactUrl);
      const previousEnabled = env.FEATURE_ACTION_ADMISSION;
      const previousPeriodMs = env.ACTION_ADMISSION_PERIOD_MS;
      const previousPeriodActions = env.ACTION_ADMISSION_PERIOD_ACTIONS;
      testState.setConfig("FEATURE_ACTION_ADMISSION", true);
      testState.setConfig("ACTION_ADMISSION_PERIOD_MS", undefined);
      testState.setConfig("ACTION_ADMISSION_PERIOD_ACTIONS", undefined);
      try {
        // The handler core under a member context the test builds, answered
        // through the HTTP layer so the refusal is read off the wire.
        const flowStart: RouteDefinition = {
          access: "public",
          config: { effect: "read" },
          run: async ({ ctx: { set, request } }) =>
            await startFlowRunHandler.handler(
              asTestRaw({
                set,
                request,
                route:
                  "/v1/workspaces/:workspaceId/flows/runs" satisfies ApiRoutePath,
                workspaceId,
                user: { id: userId },
                session: { activeOrganizationId: organizationId },
                memberRole: sessionMemberRole("owner"),
                safeDb,
                body: { definitionId, inputEntityIds: [] },
                getOrgAISettings: createTestOrgAISettingsGetter({
                  orgAIConfig: {
                    providers: [{ provider: "openai", apiKey: "test-key" }],
                    overrideModels: {
                      chat: model,
                      fast: model,
                      pdf: model,
                      reasoning: model,
                    },
                    decision: null,
                  },
                }),
                recordAuditEvent,
                createAuditRecorder: () => recordAuditEvent,
              }),
            ),
        };
        await using server = serveForTest(
          createHttpApp({
            routes: routes({ "/flow-start": { POST: flowStart } }),
            middleware: [errorBoundary],
          }),
        );
        const response = await server.fetch(
          new Request("http://localhost/flow-start", { method: "POST" }),
        );
        if (kickoff !== null) {
          expect(kickoff).toHaveBeenCalledTimes(1);
          expect(resolve).toHaveBeenCalledWith(refusal, contactUrl);
        }
        expect(response.status).toBe(expected.status);
        expect(await response.json()).toEqual({
          code: expected.code,
          message: expected.message,
          hint: expected.hint,
          retryable: expected.retryable,
          ...(expected.contactUrl === undefined
            ? {}
            : { contactUrl: expected.contactUrl }),
        });
        expect(inserted).toBe(false);
        expect(audited).toBe(false);
      } finally {
        kickoff?.mockRestore();
        resolve.mockRestore();
        testState.setConfig("ACTION_LIMIT_CONTACT_URL", previousContactUrl);
        testState.setConfig("FEATURE_ACTION_ADMISSION", previousEnabled);
        testState.setConfig("ACTION_ADMISSION_PERIOD_MS", previousPeriodMs);
        testState.setConfig(
          "ACTION_ADMISSION_PERIOD_ACTIONS",
          previousPeriodActions,
        );
      }
    },
  );
});
