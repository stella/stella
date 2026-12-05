/**
 * The judge's model call: resolves a model name from the provider keys in
 * `.env` and asks it for one structured answer.
 */
import type { TokenUsage } from "@tanstack/ai";
import { Result } from "better-result";

import { getServerAnalytics } from "@/api/lib/analytics/client";
import { SERVER_ANALYTICS_EVENTS } from "@/api/lib/analytics/server-analytics";
import type { ServerAnalytics } from "@/api/lib/analytics/server-analytics";
import { createTanStackAIAnalyticsCallbacks } from "@/api/lib/analytics/tanstack-ai";
import { toSafeId } from "@/api/lib/branded-types";
import { admitFixtureModelDispatch } from "@/api/lib/rate-limit/model-dispatch-admission";
import { generateTanStackObjectForTask } from "@/api/lib/tanstack-ai-generate";
import { MANAGED_MODEL_TIER } from "@/api/lib/usage/managed-model-tier";

import { EvalUsageError } from "./harness";
import type { EvalJudge } from "./harness";
import { askJudge } from "./judge";
import type { JudgeGenerate } from "./judge";
import { JUDGE_CRITERIA } from "./judge-criteria";
import { resolveModelTargets } from "./org-model-targets";
import type { OrgModel } from "./org-model-targets";

export const DEFAULT_JUDGE_MODEL = "gpt-5.6-luna";

const EVAL_ORGANIZATION_ID = toSafeId<"organization">("eval-org");
const JUDGE_OUTPUT_TOKENS = 1000;

const readTokenCount = (value: unknown): number =>
  typeof value === "number" ? value : 0;

export const generateJudgeAnswer: JudgeGenerate<OrgModel> = async ({
  model: { orgAIConfig },
  system,
  prompt,
  outputSchema,
  deadlineMs,
}) => {
  let usage: TokenUsage | null = null;
  // A model call reports its tokens through analytics, so they are read where
  // production reads them; this collector belongs to the one call.
  const analytics: ServerAnalytics = {
    ...getServerAnalytics(),
    capture: ({ event, properties }) => {
      if (event !== SERVER_ANALYTICS_EVENTS.aiGeneration) {
        return;
      }
      const promptTokens =
        (usage?.promptTokens ?? 0) +
        readTokenCount(properties["$ai_input_tokens"]);
      const completionTokens =
        (usage?.completionTokens ?? 0) +
        readTokenCount(properties["$ai_output_tokens"]);
      usage = {
        promptTokens,
        completionTokens,
        totalTokens: promptTokens + completionTokens,
      };
    },
  };
  const output: unknown = await generateTanStackObjectForTask({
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
  });
  return { output, usage };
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
