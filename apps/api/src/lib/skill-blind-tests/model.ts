import { Result } from "better-result";
import type * as v from "valibot";

import type {
  SkillBlindTestComparison,
  SkillBlindTestPoint,
} from "@stll/api-contract/skill-blind-test";

import {
  runSubagent,
  SUBAGENT_STEP_ALLOWANCE,
} from "@/api/handlers/chat/subagent-runner";
import type { OrgAIConfig } from "@/api/lib/ai-config";
import { resolveCaching } from "@/api/lib/ai-config";
import { createTanStackAIAnalyticsCallbacks } from "@/api/lib/analytics/tanstack-ai";
import type { ManagedAIResidency } from "@/api/lib/chat/ai-data-policy";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import type { ModelDispatchAdmission } from "@/api/lib/rate-limit/model-dispatch-admission";
import type { RootRunActor } from "@/api/lib/root-scoped-db";
import {
  causesSchema,
  labelAnswers,
  listedPointsSchema,
  matchingSchema,
  pointsNeedingCause,
  settleCauses,
  settleMatching,
  settlePoints,
} from "@/api/lib/skill-blind-tests/comparison";
import type {
  SkillFileText,
  SkillReading,
} from "@/api/lib/skill-blind-tests/comparison";
import {
  ANSWER_OUTPUT_TOKENS,
  BLIND_TEST_MODEL_TASK,
  BLIND_TEST_USAGE_ACTION,
  COMPARISON_OUTPUT_TOKENS,
  SKILL_ANSWER_MAX_STEPS,
  SKILL_READING_CHARS,
  tokensForChars,
} from "@/api/lib/skill-blind-tests/contract";
import type {
  BlindInput,
  BlindStepEnd,
  FrozenSkill,
  StoredAnswer,
} from "@/api/lib/skill-blind-tests/contract";
import {
  answerSystemPrompt,
  CAUSES_PROMPT,
  causesText,
  documentsText,
  LIST_POINTS_PROMPT,
  MATCHING_PROMPT,
  matchingText,
  outcomeText,
} from "@/api/lib/skill-blind-tests/prompts";
import { frozenSkillTools } from "@/api/lib/skill-blind-tests/skill-answer-tools";
import type { SkillReads } from "@/api/lib/skill-blind-tests/skill-answer-tools";
import { generateTanStackObjectForTask } from "@/api/lib/tanstack-ai-generate";
import type { resolveTanStackTextModel } from "@/api/lib/tanstack-ai-generate";

const SERVICE_TIER = "standard" as const;
const CALL_TIMEOUT_MS = 180_000;
const FEATURE = "skill-blind-test";
const ANSWER_FAILED = failureSink({
  event: "skillblindtest.answer_failed",
  expected: [],
});

export type BlindTestModelDeps = {
  abortSignal: AbortSignal;
  actor: RootRunActor<"skillBlindTest">;
  admission: ModelDispatchAdmission;
  orgAIConfig: OrgAIConfig | null;
  managedAIResidency: ManagedAIResidency;
  /** Sets tokens aside against the test's ceiling; false when none are left. */
  reserveTokens: (tokens: number) => boolean;
  /**
   * Asked before every model call and before every file handed to one: the
   * author may have stopped the test or lost the matter since the last.
   */
  mayContinue: () => Promise<Result<void, BlindStepEnd>>;
  resolveTextModel: typeof resolveTanStackTextModel;
};

const reserveCall = async (
  deps: BlindTestModelDeps,
  { chars, outputTokens }: { chars: number; outputTokens: number },
): Promise<Result<void, BlindStepEnd>> => {
  const allowed = await deps.mayContinue();
  if (Result.isError(allowed)) {
    return allowed;
  }
  return deps.reserveTokens(tokensForChars(chars) + outputTokens)
    ? Result.ok()
    : Result.err("token_limit");
};

/**
 * One answer to the fixed task, from the packet alone. The input type has no
 * room for the outcome, and the run has no tool but the skill's own two.
 */
export const answerBlind = async (
  { documents, skill }: BlindInput,
  deps: BlindTestModelDeps,
): Promise<Result<StoredAnswer, BlindStepEnd>> => {
  const system = answerSystemPrompt(skill);
  const packet = documentsText(documents);
  const baseChars = system.length + packet.length;
  const first = await reserveCall(deps, {
    chars: baseChars,
    outputTokens: ANSWER_OUTPUT_TOKENS,
  });
  if (Result.isError(first)) {
    return first;
  }
  const reads: SkillReads = { opened: new Set(), servedChars: 0, end: null };
  const run = await Result.tryPromise({
    try: async () =>
      await runSubagent(
        {
          abortSignal: AbortSignal.any([
            deps.abortSignal,
            AbortSignal.timeout(CALL_TIMEOUT_MS * 2),
          ]),
          admission: deps.admission,
          organizationId: deps.actor.organizationId,
          orgAIConfig: deps.orgAIConfig,
          managedAIResidency: deps.managedAIResidency,
          task: BLIND_TEST_MODEL_TASK,
          systemSafe: system,
          systemUntrusted: "",
          messages: [
            {
              id: Bun.randomUUIDv7(),
              role: "user",
              parts: [{ type: "text", content: packet }],
            },
          ],
          tenantWorkspaceIds: [deps.actor.workspaceId],
          tools:
            skill === null
              ? {}
              : frozenSkillTools(skill, {
                  mayContinue: deps.mayContinue,
                  reads,
                }),
          maxSteps: skill === null ? 1 : SKILL_ANSWER_MAX_STEPS,
          stopRequested: () => reads.end !== null,
          nextStepAllowance: () => {
            if (
              deps.reserveTokens(
                tokensForChars(baseChars + reads.servedChars) +
                  ANSWER_OUTPUT_TOKENS,
              )
            ) {
              return SUBAGENT_STEP_ALLOWANCE.allowed;
            }
            reads.end = "token_limit";
            return SUBAGENT_STEP_ALLOWANCE.usageExhausted;
          },
          delegationDepth: 1,
          metering: {
            feature: FEATURE,
            safeDb: deps.actor.writeSafeDb,
            serviceTier: SERVICE_TIER,
            sessionId: deps.actor.runId,
            traceId: Bun.randomUUIDv7(),
            userId: deps.actor.userId,
            workspaceId: deps.actor.workspaceId,
          },
          thirdPartyBoundary: { type: "raw" },
        },
        { resolveModel: deps.resolveTextModel },
      ),
    catch: (cause) => cause,
  });
  if (reads.end !== null) {
    return Result.err(reads.end);
  }
  if (Result.isError(run)) {
    observeFailure(run.error, {
      sink: ANSWER_FAILED,
      ctx: { runId: deps.actor.runId, workspaceId: deps.actor.workspaceId },
    });
    return Result.err("answer_failed");
  }
  return run.value.outcome === "completed" && run.value.text.trim().length > 0
    ? Result.ok({ text: run.value.text, filesOpened: [...reads.opened] })
    : Result.err("answer_failed");
};

type StructuredStep<TSchema extends v.GenericSchema> = {
  system: string;
  content: string;
  outputSchema: TSchema;
};

const generateStep = async <TSchema extends v.GenericSchema>(
  { content, outputSchema, system }: StructuredStep<TSchema>,
  deps: BlindTestModelDeps,
): Promise<Result<v.InferOutput<TSchema>, BlindStepEnd>> => {
  const reserved = await reserveCall(deps, {
    chars: system.length + content.length,
    outputTokens: COMPARISON_OUTPUT_TOKENS,
  });
  if (Result.isError(reserved)) {
    return Result.err(reserved.error);
  }
  const { actor, admission } = deps;
  const analytics = createTanStackAIAnalyticsCallbacks({
    dataClass: "customer",
    feature: FEATURE,
    modelTask: BLIND_TEST_MODEL_TASK,
    orgAIConfig: deps.orgAIConfig,
    modelTier: admission.modelTier,
    properties: {
      organization_id: actor.organizationId,
      workspace_id: actor.workspaceId,
    },
    traceId: Bun.randomUUIDv7(),
    usageMetering: {
      actionType: BLIND_TEST_USAGE_ACTION,
      organizationId: actor.organizationId,
      safeDb: actor.writeSafeDb,
      serviceTier: SERVICE_TIER,
      userId: actor.userId,
      workspaceId: actor.workspaceId,
    },
  });
  const generated = await Result.tryPromise({
    try: async () =>
      await generateTanStackObjectForTask({
        userId: admission.userId,
        dataClass: "customer",
        task: BLIND_TEST_MODEL_TASK,
        orgAIConfig: deps.orgAIConfig,
        managedAIResidency: deps.managedAIResidency,
        organizationId: actor.organizationId,
        admission,
        analytics,
        caching: resolveCaching({
          promptCachingEnabled: false,
          task: BLIND_TEST_MODEL_TASK,
          scopeKey: null,
        }),
        serviceTier: SERVICE_TIER,
        tenantWorkspaceIds: [actor.workspaceId],
        system,
        messages: [{ role: "user", content }],
        abortSignal: deps.abortSignal,
        deadlineMs: CALL_TIMEOUT_MS,
        outputTokenBudget: COMPARISON_OUTPUT_TOKENS,
        outputSchema,
        resolveTextModel: deps.resolveTextModel,
      }),
    catch: (cause) => cause,
  });
  if (Result.isError(generated)) {
    analytics.captureError(generated.error);
    return Result.err("answer_failed");
  }
  return Result.ok(generated.value);
};

export const listOutcomePoints = async (
  outcome: string,
  deps: BlindTestModelDeps,
): Promise<Result<SkillBlindTestPoint[], BlindStepEnd>> => {
  const listed = await generateStep(
    {
      system: LIST_POINTS_PROMPT,
      content: outcomeText(outcome),
      outputSchema: listedPointsSchema,
    },
    deps,
  );
  if (Result.isError(listed)) {
    return Result.err(listed.error);
  }
  const points = settlePoints(listed.value, outcome);
  return points.length === 0 ? Result.err("no_points") : Result.ok(points);
};

/** The skill's files up to the reading limit, whole files only. */
const readSkill = ({ files }: FrozenSkill): SkillReading => {
  const read: SkillFileText[] = [];
  let chars = 0;
  for (const file of files) {
    if (chars + file.content.length <= SKILL_READING_CHARS) {
      read.push(file);
      chars += file.content.length;
    }
  }
  return { files: read, complete: read.length === files.length };
};

export type CompareAnswersArgs = {
  documents: readonly string[];
  outcome: string;
  points: readonly SkillBlindTestPoint[];
  skill: FrozenSkill;
  skillAnswer: StoredAnswer;
  plainAnswer: StoredAnswer | null;
  random: () => number;
};

export const compareAnswers = async (
  {
    documents,
    outcome,
    plainAnswer,
    points,
    random,
    skill,
    skillAnswer,
  }: CompareAnswersArgs,
  deps: BlindTestModelDeps,
): Promise<Result<SkillBlindTestComparison, BlindStepEnd>> => {
  const answers = labelAnswers(
    { withSkill: skillAnswer.text, withoutSkill: plainAnswer?.text ?? null },
    random,
  );
  const matched = await generateStep(
    {
      system: MATCHING_PROMPT,
      content: matchingText({ answers, outcome, points }),
      outputSchema: matchingSchema,
    },
    deps,
  );
  if (Result.isError(matched)) {
    return Result.err(matched.error);
  }
  const comparison = settleMatching({
    answers,
    matching: matched.value,
    outcome,
    points,
  });
  const missed = pointsNeedingCause(comparison).map(({ point }) => point);
  if (missed.length === 0) {
    return Result.ok(comparison);
  }
  const reading = readSkill(skill);
  const causes = await generateStep(
    {
      system: CAUSES_PROMPT,
      content: causesText({ documents, files: reading.files, points: missed }),
      outputSchema: causesSchema,
    },
    deps,
  );
  return Result.isError(causes)
    ? Result.err(causes.error)
    : Result.ok(
        settleCauses({
          causes: causes.value,
          comparison,
          documents,
          filesOpened: skillAnswer.filesOpened,
          skill: reading,
        }),
      );
};
