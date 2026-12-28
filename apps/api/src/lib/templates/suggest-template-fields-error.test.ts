/**
 * Pins the failure path of `suggestTemplateFields`: a model-call failure
 * (BYOK misconfiguration, provider outage, timeout) must reject instead of
 * being swallowed into an empty list, so callers can distinguish "the model
 * found nothing" from "the call failed" (see the module doc comment on
 * suggest-template-fields.ts). Split into its own file — mock.module must run
 * before the module under test is first imported anywhere in this file's
 * module graph, and suggest-template-fields.test.ts already imports it
 * statically for the schema tests.
 */

import { describe, expect, test } from "bun:test";

import { unwrapUntrustedContentFence } from "@stll/api-contract/untrusted-content-fence";

import { SERVER_ANALYTICS_EVENTS } from "@/api/lib/analytics/server-analytics";
import type { ServerAnalyticsCaptureParams } from "@/api/lib/analytics/server-analytics";
import { toSafeId } from "@/api/lib/branded-types";
import {
  suggestTemplateFields,
  suggestTemplateFieldsOrEmpty,
} from "@/api/lib/templates/suggest-template-fields";
import { MANAGED_MODEL_TIER } from "@/api/lib/usage/managed-model-tier";
import { cloudOnlyCompletionDeps } from "@/api/tests/helpers/cloud-completion-deps";
import { testModelAdmission } from "@/api/tests/helpers/model-dispatch-admission";

const FAILURE = new Error("provider unavailable");

const { createTanStackAIAnalyticsCallbacks } =
  await import("@/api/lib/analytics/tanstack-ai");

const organizationId = toSafeId<"organization">("org_test");

describe("suggestTemplateFields", () => {
  test("rejects (does not swallow to []) when the model call fails", async () => {
    // A no-op analytics sink: this test only pins that the helper itself
    // propagates the failure. Callers (suggest-fields.ts, prepare.ts,
    // template-tools.ts) are responsible for calling captureError.
    const aiAnalytics = createTanStackAIAnalyticsCallbacks({
      usageMetering: "no_organization",
      dataClass: "customer",
      analytics: {
        capture: () => undefined,
        flush: async () => undefined,
        identifyOrganizationGroup: () => undefined,
      },
      feature: "templates.test",
      modelTier: MANAGED_MODEL_TIER.standard,
      traceId: "trace_test",
    });

    // .rejects.toThrow trips type-aware lint (bun-types declares it void) and
    // can report a spurious unhandled-rejection warning; capture explicitly.
    const documentText = "Registered name: شرکت نرم\u200cافزار";
    let sent = "";
    const rejection: unknown = await Promise.allSettled([
      suggestTemplateFields({
        completion: cloudOnlyCompletionDeps(),
        deadlineMs: 45_000,
        documentText,
        orgAIConfig: null,
        managedAIResidency: "eu" as const,
        organizationId,
        admission: testModelAdmission(organizationId),
        aiAnalytics,
        generateObjectForTask: async ({ prompt }) => {
          sent = prompt ?? "";
          throw FAILURE;
        },
      }),
    ]).then(([settlement]): unknown =>
      settlement.status === "fulfilled" ? null : settlement.reason,
    );

    expect(rejection).toBe(FAILURE);
    expect(unwrapUntrustedContentFence(sent)?.trim()).toBe(
      String.raw`"Registered name: شرکت نرم\u200cافزار"`,
    );
  });
});

describe("suggestTemplateFieldsOrEmpty", () => {
  test("degrades to [] and captures the failure instead of rejecting", async () => {
    const captured: ServerAnalyticsCaptureParams[] = [];
    const aiAnalytics = createTanStackAIAnalyticsCallbacks({
      usageMetering: "no_organization",
      dataClass: "customer",
      analytics: {
        capture: (params) => {
          captured.push(params);
        },
        flush: async () => undefined,
        identifyOrganizationGroup: () => undefined,
      },
      feature: "templates.test",
      modelTier: MANAGED_MODEL_TIER.standard,
      traceId: "trace_test",
    });

    const suggestions = await suggestTemplateFieldsOrEmpty({
      completion: cloudOnlyCompletionDeps(),
      deadlineMs: 45_000,
      documentText: "Granted by MODRZEW INWESTYCJE Sp. z o.o.",
      orgAIConfig: null,
      managedAIResidency: "eu" as const,
      organizationId,
      admission: testModelAdmission(organizationId),
      aiAnalytics,
      generateObjectForTask: async () => {
        throw FAILURE;
      },
    });

    expect(suggestions).toEqual({ status: "failed" });
    // The failure was captured rather than thrown: its request ended failed
    // before any model call, so it records its failure and no call.
    expect(
      captured.map((params) =>
        params.event === SERVER_ANALYTICS_EVENTS.aiGenerationFailed
          ? { event: params.event, origin: params.properties.failure_origin }
          : { event: params.event },
      ),
    ).toEqual([
      {
        event: SERVER_ANALYTICS_EVENTS.aiGenerationFailed,
        origin: "outside_run",
      },
    ]);
  });
});
