/**
 * The judge's model call: resolves a model name from the provider keys in
 * `.env` and asks it for one structured answer.
 */
import { Result } from "better-result";

import { getServerAnalytics } from "@/api/lib/analytics/client";
import type { ServerAnalytics } from "@/api/lib/analytics/server-analytics";
import { createTanStackAIAnalyticsCallbacks } from "@/api/lib/analytics/tanstack-ai";
import { toSafeId } from "@/api/lib/branded-types";
import { admitFixtureModelDispatch } from "@/api/lib/rate-limit/model-dispatch-admission";
import { generateTanStackObjectForTask } from "@/api/lib/tanstack-ai-generate";
import { MANAGED_MODEL_TIER } from "@/api/lib/usage/managed-model-tier";

import { EvalUsageError } from "./harness";
import type { EvalJudge } from "./harness";
import { askJudge, JudgeError } from "./judge";
import type { JudgeGenerate } from "./judge";
import { JUDGE_CRITERIA } from "./judge-criteria";
import { collectJudgeGenerations } from "./judge-generations";
import { resolveModelTargets } from "./org-model-targets";
import type { OrgModel } from "./org-model-targets";

export const DEFAULT_JUDGE_MODEL = "gpt-5.6-luna";

const EVAL_ORGANIZATION_ID = toSafeId<"organization">("eval-org");
const JUDGE_OUTPUT_TOKENS = 1000;

export const generateJudgeAnswer: JudgeGenerate<OrgModel> = async ({
  model: { orgAIConfig },
  system,
  prompt,
  outputSchema,
  deadlineMs,
}) => {
  const generations = collectJudgeGenerations();
  const analytics: ServerAnalytics = {
    ...getServerAnalytics(),
    capture: generations.capture,
  };
  const generated = await Result.tryPromise({
    try: async (): Promise<unknown> =>
      await generateTanStackObjectForTask({
        dataClass: "customer",
        // An offline evaluation runs no admission: it mints the proof itself.
        admission: admitFixtureModelDispatch({
          userId: null,
          organizationId: EVAL_ORGANIZATION_ID,
          actionKind: "workflow.background",
          modelTier: MANAGED_MODEL_TIER.standard,
        }),
        analytics: createTanStackAIAnalyticsCallbacks({
          analytics,
          dataClass: "customer",
          feature: "eval-judge",
          usageMetering: "no_member",
          modelTask: "classify",
          modelTier: MANAGED_MODEL_TIER.standard,
          orgAIConfig,
          properties: {},
          traceId: Bun.randomUUIDv7(),
        }),
        userId: null,
        organizationId: EVAL_ORGANIZATION_ID,
        orgAIConfig,
        managedAIResidency: "eu",
        task: "classify",
        serviceTier: "standard",
        caching: { enabled: false, reason: "org-disabled" },
        tenantWorkspaceIds: [],
        deadlineMs,
        systemPromptOrigin: "server-built",
        system,
        prompt,
        outputSchema,
        outputTokenBudget: JUDGE_OUTPUT_TOKENS,
        temperature: 0,
      }),
    catch: (error) =>
      new JudgeError({
        message: error instanceof Error ? error.message : String(error),
        usage: generations.usage(),
      }),
  });
  if (Result.isError(generated)) {
    throw generated.error;
  }
  // A valid answer from a fallback model would be credited to the judge
  // model, so the judge refuses it.
  const answeredBy = generations.modelIds();
  if (answeredBy.length > 1) {
    throw new JudgeError({
      message: `more than one model answered (${answeredBy.join(", ")}); the judge does not change model`,
      usage: generations.usage(),
    });
  }
  return { output: generated.value, usage: generations.usage() };
};

/** The `judge` option of an eval that asks the judge. */
export const EVAL_JUDGE: EvalJudge = {
  defaultModel: DEFAULT_JUDGE_MODEL,
  bind: (spec) => {
    const target = resolveModelTargets([spec]).at(0);
    if (target === undefined || target.type === "resolution-error") {
      return Result.err(
        new EvalUsageError({
          message: `--judge-model "${spec}" does not resolve: ${target?.message ?? "no model"}`,
        }),
      );
    }
    return Result.ok({
      modelId: target.id,
      ask: async (criterionId, text) =>
        await askJudge({
          generate: generateJudgeAnswer,
          model: target.model,
          statement: JUDGE_CRITERIA[criterionId],
          text,
        }),
    });
  },
};
